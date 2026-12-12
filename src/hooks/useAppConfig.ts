import { useEffect, useMemo, useRef } from "react";
import { debounce } from "../utils/debounce";
import { invoke } from "@tauri-apps/api/core";
import type { Agent, Session, WorkspaceMount, ExecMode, DockerNetwork } from "../types";
import { LEADER_PROMPT, WORKER_PROMPT, PROMPT_VERSION } from "../prompts";
import { normalizeSessions, makeSession } from "../utils/session";
import { providerForBaseUrl, retiredModelInfo } from "../utils/providers";

type ConfigProps = {
  agents: Agent[]; setAgents: React.Dispatch<React.SetStateAction<Agent[]>>;
  sessions: Session[]; setSessions: (updater: React.SetStateAction<Session[]>) => void;
  activeSessionId: string; setActiveSessionId: (v: string) => void;
  workspaceMount: WorkspaceMount; setWorkspaceMount: React.Dispatch<React.SetStateAction<WorkspaceMount>>;
  execMode: ExecMode; setExecMode: (v: ExecMode) => void;
  dockerNetwork: DockerNetwork; setDockerNetwork: (v: DockerNetwork) => void;
  backupKeys: string[]; setBackupKeys: React.Dispatch<React.SetStateAction<string[]>>;
  allowUnsandboxed: boolean; setAllowUnsandboxed: React.Dispatch<React.SetStateAction<boolean>>;
};

export function useAppConfig(props: ConfigProps) {
  const { agents, setAgents, sessions, setSessions, activeSessionId, setActiveSessionId, workspaceMount, setWorkspaceMount, execMode, setExecMode, dockerNetwork, setDockerNetwork, backupKeys, setBackupKeys, allowUnsandboxed, setAllowUnsandboxed } = props;
  // 幂等落盘：同一份 payload 不重复序列化+加密写盘，避免 React effect 重跑触发 O(n) 写放大
  const lastSavedRef = useRef("");
  const readyRef = useRef(false);
  const persistRef = useRef<any>(null);

  useEffect(() => {
    (async () => {
      let loaded = false;
      if (!(window as any).__TAURI_INTERNALS__) {
        console.warn("⚠️ 当前非 Tauri 环境（缺少 __TAURI_INTERNALS__），将回退到 localStorage。");
      } else {
        try {
          const saved = await invoke<string | null>("load_app_config");
        if (saved) {
          const parsed = JSON.parse(saved);
          if (Array.isArray(parsed?.agents)) {
            const migrated = parsed.agents.map((a: any) => {
              const next = { ...a };
              if (next?.id === "leader") {
                if (typeof next?.name === "string" && (next.name.includes("总控台") || next.name.includes("控制台") || String(next.name).toLowerCase().includes("leader"))) next.name = "指挥官";
                const sp = String(next.systemPrompt || "");
                // 旧默认提示词没有协议标记：自动升级；用户自己写过 v2 的则保留。
                if (!sp.includes(`【协议 ${PROMPT_VERSION}】`)) next.systemPrompt = LEADER_PROMPT;
              } else {
                const sp = String(next.systemPrompt || "");
                if (!sp.includes(`【协议 ${PROMPT_VERSION}】`)) next.systemPrompt = WORKER_PROMPT;
                if (typeof next?.name === "string") next.name = next.name.replace(/Leader/g, "指挥官");
              }
              // NVIDIA 已下线模型：自动迁移到该供应商当前默认模型，避免 410 直接卡死。
              const provider = providerForBaseUrl(next.baseUrl);
              const retired = retiredModelInfo(next.model, provider);
              if (retired) next.model = retired.replacement || provider.defaultModel || next.model;
              return next;
            });
            // 显示与调度顺序统一为：指挥官 → Agent 1 → Agent 2 → Agent 3。
            const byName = (x: any, y: any) => String(x.name || "").localeCompare(String(y.name || ""), undefined, { numeric: true, sensitivity: "base" });
            const leader = migrated.find((a: any) => a.role === "leader");
            const workers = migrated.filter((a: any) => a.role !== "leader").sort(byName);
            setAgents([...(leader ? [leader] : []), ...workers]);
          }
          const ns = normalizeSessions(parsed?.sessions);
          if (ns) {
            const migratedSessions = ns.map(sess => {
              const chats = { ...(sess.chats || {}) };
              const leaderChat = [...(chats.leader || [])];
              if (leaderChat[0] && typeof leaderChat[0].content === "string") {
                const c = leaderChat[0].content;
                if (c.includes("你好，指挥官") || c.includes("我是 Leader") || c.includes("总控台") || c.includes("控制台") || c.toLowerCase().includes("leader")) {
                  leaderChat[0] = { ...leaderChat[0], content: "你好，总指挥官。我是指挥官，负责任务拆解、派单、联网搜索和汇总简报。告诉我目标即可。" };
                  chats.leader = leaderChat;
                }
              }
              const g = [...(chats.group_chat || [])];
              if (g[0] && typeof g[0].content === "string") {
                const gc = g[0].content;
                if (gc.toLowerCase().includes("leader") || gc.includes("派单") || gc.includes("群聊已就绪")) {
                  g[0] = { ...g[0], content: "群聊已就绪。指挥官负责派单/联网搜索/汇总；Worker 负责执行、回报、协作排障。输入 /tools 可看工具建议。" };
                  chats.group_chat = g;
                }
              }
              for (const k of Object.keys(chats)) {
                chats[k] = (chats[k] || []).map((m:any) => {
                  if (m && typeof m.content === "string" && m.content.includes("Leader")) {
                    return { ...m, content: m.content.replace(/Leader/g, "指挥官") };
                  }
                  return m;
                });
              }
              const loadedAgents = Array.isArray(parsed?.agents) ? parsed.agents : [];
              for (const a of loadedAgents) {
                if (a?.id && !chats[a.id]) {
                  chats[a.id] = [{ role: "assistant", kind: "chat", content: a.role === "leader" ? "你好，总指挥官。我是指挥官，负责任务拆解、派单、联网搜索和汇总简报。告诉我目标即可。" : `我是 ${a.name || a.id}，待命中。` }];
                }
              }
              if (!chats["group_chat"]) chats["group_chat"] = [{ role: "assistant", kind: "chat", from: "system", content: "群聊已就绪。指挥官负责派单/联网搜索/汇总；Worker 负责执行、回报、协作排障。输入 /tools 可看工具建议。" }];
              return { ...sess, chats, tasks: Array.isArray((sess as any).tasks) ? (sess as any).tasks : [] };
            });
            setSessions(migratedSessions);
            const savedActive = typeof parsed?.activeSessionId === "string" ? parsed.activeSessionId : "";
            setActiveSessionId(migratedSessions.some((s: Session) => s.id === savedActive) ? savedActive : migratedSessions[0].id);
          } else {
            const legacyChats = parsed?.chats && typeof parsed.chats === "object" ? parsed.chats : null;
            const s = makeSession("HTB: Lame");
            if (legacyChats) s.chats = legacyChats as any;
            setSessions([s]); setActiveSessionId(s.id);
          }
          const wm = parsed?.workspaceMount;
          if (wm && typeof wm === "object") setWorkspaceMount({ enabled: !!wm.enabled, hostPath: typeof wm.hostPath === "string" ? wm.hostPath : "" });
          // 旧配置迁移：没有显式知情同意时，历史 wsl/windows 一律回落到 docker。
          const ack = parsed?.allowUnsandboxed === true;
          setAllowUnsandboxed(ack);
          const em = parsed?.execMode;
          if (em === "docker") setExecMode("docker");
          else if ((em === "wsl" || em === "windows") && ack) setExecMode(em);
          else if (em === "wsl" || em === "windows") setExecMode("docker");
          const dn = parsed?.dockerNetwork;
          if (dn === "bridge" || dn === "host") setDockerNetwork(dn);
          if (Array.isArray(parsed?.backupKeys)) setBackupKeys(parsed.backupKeys.map((k: any) => String(k || "")).filter((k: string) => k.trim()));
          loaded = true;
          // config.json 已成功载入，它才是唯一存档；清掉渲染进程里遗留的明文 Key 副本。
          try { localStorage.removeItem("ctf_agents_config"); } catch {}
        }
        } catch (e) { console.warn("读取本地配置失败，回退 localStorage", e); }
      }
      if (!loaded) {
        const legacy = localStorage.getItem("ctf_agents_config");
        if (legacy) { try { const parsed = JSON.parse(legacy); if (Array.isArray(parsed)) setAgents(parsed.map((a: any) => (a?.id === "leader" ? { ...a, name: "指挥官" } : a))); } catch {} }
      }
    })();
  }, []);

  const persistConfig = async (nextAgents = agents, nextSessions = sessions, nextActive = activeSessionId, nextMount = workspaceMount, nextExecMode = execMode, nextDockerNetwork = dockerNetwork, nextBackupKeys = backupKeys, nextAllowUnsandboxed = allowUnsandboxed) => {
    const payload = JSON.stringify({ agents: nextAgents, sessions: nextSessions, activeSessionId: nextActive, workspaceMount: nextMount, execMode: nextExecMode, dockerNetwork: nextDockerNetwork, backupKeys: nextBackupKeys, allowUnsandboxed: nextAllowUnsandboxed });
    if (payload === lastSavedRef.current) return;
    lastSavedRef.current = payload;
    if ((window as any).__TAURI_INTERNALS__) {
      await invoke("save_app_config", { content: payload });
      // 不再在 localStorage 里保留第二份明文 API Key。
      try { localStorage.removeItem("ctf_agents_config"); } catch {}
    } else {
      // 纯浏览器调试模式没有 config.json，只能继续用 localStorage 持久化。
      try { localStorage.setItem("ctf_agents_config", JSON.stringify(nextAgents)); } catch {}
    }
  };

  // —— 自动保存：agents/sessions 任意变更后防抖落盘；卸载时 flush ——
  persistRef.current = persistConfig;
  const autoSave = useMemo(
    () => debounce((...a: any[]) => (persistRef.current as any)(...a), 800, 5000),
    []
  );
  useEffect(() => {
    if (!readyRef.current) return;
    autoSave(agents, sessions, activeSessionId, workspaceMount, execMode, dockerNetwork, backupKeys, allowUnsandboxed);
  }, [agents, sessions, activeSessionId, workspaceMount, execMode, dockerNetwork, backupKeys, allowUnsandboxed]);
  useEffect(() => () => { autoSave.flush(); }, []);

  return { persistConfig };
}
