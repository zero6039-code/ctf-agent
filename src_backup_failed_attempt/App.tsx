import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

import type { Agent, WorkspaceMount, ExecMode, DockerNetwork, PendingAction, ChatMessage, TaskItem, Session } from "./types";
import { LEADER_PROMPT, WORKER_PROMPT } from "./prompts";
import SettingsModal from "./components/SettingsModal";
import DialogBox from "./components/Dialog";
import Sidebar from "./components/Sidebar";
import { DEFAULT_AGENTS, DEFAULT_WORKSPACE_MOUNT } from "./constants";
import { cardStyle, btnStyle, inputStyle } from "./styles";
import MessageList from "./components/MessageList";
import { nowId } from "./utils/id";
import { makeDefaultChats, makeSession, normalizeSessions } from "./utils/session";
import { needsDeleteConfirmation, buildFailureHint } from "./utils/command";
import { parseAction } from "./utils/parse";

function App() {
  const [agents, setAgents] = useState<Agent[]>(DEFAULT_AGENTS);
  const [sessions, _setSessions] = useState<Session[]>([makeSession("HTB: Lame")]);
  const sessionsRef = useRef<Session[]>(sessions);
  const agentsRef = useRef<Agent[]>(agents);
  const workspaceMountRef = useRef<WorkspaceMount>(DEFAULT_WORKSPACE_MOUNT);
  const activeSessionIdRef = useRef<string>("");
  const cancelledAgentsRef = useRef<Record<string, boolean>>({});
  const handledActionsRef = useRef<Record<string, number>>({});
  const consecutiveFailuresRef = useRef<Record<string, number>>({});
  const latestAgentTextRef = useRef<Record<string, {content:string; reason:string}>>({});
  const handleCompletedAgentMessageRef = useRef<(sessionId:string, agentId:string, content:string)=>Promise<void>>(async()=>{});
  const setSessions = (updater: React.SetStateAction<Session[]>) => { _setSessions((prev) => { const next = typeof updater === "function" ? (updater as (p: Session[]) => Session[])(prev) : updater; sessionsRef.current = next; return next; }); };
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const [workspaceMount, setWorkspaceMount] = useState<WorkspaceMount>(DEFAULT_WORKSPACE_MOUNT);
  const [execMode, setExecMode] = useState<ExecMode>("wsl");
  const execModeRef = useRef<ExecMode>("wsl");
  const [dockerNetwork, setDockerNetwork] = useState<DockerNetwork>("bridge");
  const dockerNetworkRef = useRef<DockerNetwork>("bridge");
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const appWindow = getCurrentWindow();
  const [isMaximized, setIsMaximized] = useState(false);
  const [inputText, setInputText] = useState("");
  const [loadingAgents, setLoadingAgents] = useState<Record<string, boolean>>({});
  const loadingAgentsRef = useRef<Record<string, boolean>>({});
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const sandboxBusyRef = useRef(false);
  const [sessionMenu, setSessionMenu] = useState<{ x: number; y: number; sessionId: string } | null>(null);
  const [agentMenu, setAgentMenu] = useState<{ x: number; y: number; agentId: string } | null>(null);
  const [dialog, setDialog] = useState<null | { type: "notice"; title: string; message: string } | { type: "delete-session"; sessionId: string; name: string; cleanupContainer: boolean } | { type: "rename-session"; sessionId: string; value: string } | { type: "rename-agent"; agentId: string; value: string }>(null);

  const [openReasonKeys, setOpenReasonKeys] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const reasonKey = (sessionId: string, tab: string, idx: number) => `${sessionId}::${tab}::${idx}`;
  const toggleReason = (key: string) => setOpenReasonKeys(prev => ({ ...prev, [key]: !prev[key] }));
  const copyText = async (text: string, key: string) => {
    const value = text || "";
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch {}
      document.body.removeChild(ta);
    }
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1200);
  };

  useEffect(() => { sessionsRef.current = sessions; }, [sessions]);
  useEffect(() => { agentsRef.current = agents; }, [agents]);
  useEffect(() => { workspaceMountRef.current = workspaceMount; }, [workspaceMount]);
  useEffect(() => { loadingAgentsRef.current = loadingAgents; }, [loadingAgents]);
  useEffect(() => { sandboxBusyRef.current = sandboxBusy; }, [sandboxBusy]);
  useEffect(() => { if (!activeSessionId && sessions.length > 0) setActiveSessionId(sessions[0].id); }, [activeSessionId, sessions]);
  useEffect(() => { activeSessionIdRef.current = activeSessionId; }, [activeSessionId]);
  useEffect(() => { const close = () => { setSessionMenu(null); setAgentMenu(null); }; window.addEventListener("click", close); window.addEventListener("scroll", close, true); return () => { window.removeEventListener("click", close); window.removeEventListener("scroll", close, true); }; }, []);
  useEffect(() => {
    const style = document.createElement("style");
    style.innerHTML = `
      ::-webkit-scrollbar { width: 6px; height: 6px; }
      ::-webkit-scrollbar-track { background: transparent; }
      ::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.1); border-radius: 10px; }
      ::-webkit-scrollbar-thumb:hover { background: rgba(255,255,255,0.2); }
      * { scrollbar-width: thin; scrollbar-color: rgba(255,255,255,0.1) transparent; }
      .hide-scrollbar::-webkit-scrollbar { display: none; }
      .hide-scrollbar { -ms-overflow-style: none; scrollbar-width: none; }
    `;
    document.head.appendChild(style);
    document.documentElement.style.background = "#0a0a0c"; document.body.style.background = "#0a0a0c"; const root = document.getElementById("root") as any; if (root) root.style.background = "#0a0a0c"; }, []);


  useEffect(() => {
    // ensure every agent has a chat in every session; create missing agent greeting
    setSessions(prev => prev.map(sess => {
      const chats = { ...(sess.chats || {}) };
      let changed = false;
      for (const a of agents) {
        if (!chats[a.id]) {
          chats[a.id] = [{ role: "assistant", kind: "chat", content: a.role === "leader" ? "你好，总指挥官。我是指挥官，负责任务拆解、派单、联网搜索和汇总简报。告诉我目标即可。" : `我是 ${a.name}，待命中。` }];
          changed = true;
        }
      }
      if (!chats["group_chat"]) { chats["group_chat"] = [{ role: "assistant", kind: "chat", from: "system", content: "群聊已就绪。指挥官负责派单/联网搜索/汇总；Worker 负责执行、回报、协作排障。输入 /tools 可看工具建议。" }]; changed = true; }
      if (!Array.isArray(sess.tasks)) { (sess as any).tasks = []; changed = true; }
      return changed ? { ...sess, chats } : sess;
    }));
  }, [agents.length]);
  const activeSession = sessions.find(s => s.id === activeSessionId) || sessions[0];
  const activeTab = activeSession?.activeTab || "leader";
  const currentMessages = activeSession?.chats?.[activeTab] || [];
  const isCurrentLoading = loadingAgents[activeTab] || false;
  const sandboxSessionId = activeSession?.id || "default";

  useEffect(() => {
    (async () => {
      let loaded = false;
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
                if (!sp || sp.includes("总控台") || String(next.name).toLowerCase().includes("leader") || !sp.includes("禁止用它搜索具体靶机 flag") || !sp.includes("遇到CTF题目不确定答案先 web_search")) next.systemPrompt = LEADER_PROMPT;
              } else {
                const sp = String(next.systemPrompt || "");
                if (!sp || sp.includes("收到 Leader") || sp.toLowerCase().includes("leader") || (!sp.includes("沙盒通常不是 root") && !sp.includes("命令失败/超时/无输出时也必须 report") && sp.includes("你是执行 Agent"))) next.systemPrompt = WORKER_PROMPT;
                if (typeof next?.name === "string") next.name = next.name.replace(/Leader/g, "指挥官");
              }
              return next;
            });
            const uniqueAgents = Array.from(new Map(migrated.map((a: any) => [a.id, a])).values()) as Agent[];
            setAgents(uniqueAgents);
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
              // fix common old leader wording in messages
              for (const k of Object.keys(chats)) {
                chats[k] = (chats[k] || []).map((m:any) => {
                  if (m && typeof m.content === "string" && m.content.includes("Leader")) {
                    return { ...m, content: m.content.replace(/Leader/g, "指挥官") };
                  }
                  return m;
                });
              }
              // ensure chats exist for all known agents in this loaded config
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
          const em = parsed?.execMode;
          if (em === "docker" || em === "wsl" || em === "windows") setExecMode(em);
          const dn = parsed?.dockerNetwork;
          if (dn === "bridge" || dn === "host") setDockerNetwork(dn);
          loaded = true;
        }
      } catch (e) { console.warn("读取本地配置失败，回退 localStorage", e); }
      if (!loaded) {
        const legacy = localStorage.getItem("ctf_agents_config");
        if (legacy) { try { const parsed = JSON.parse(legacy); if (Array.isArray(parsed)) { const unique = Array.from(new Map(parsed.map((a: any) => [a.id, a])).values()); setAgents(unique.map((a: any) => (a?.id === "leader" ? { ...a, name: "指挥官" } : a))); } } catch {} }
      }
    })();
  }, []);

  const persistConfig = async (nextAgents = agents, nextSessions = sessions, nextActive = activeSessionId, nextMount = workspaceMount, nextExecMode = execMode, nextDockerNetwork = dockerNetwork) => {
    const payload = JSON.stringify({ agents: nextAgents, sessions: nextSessions, activeSessionId: nextActive, workspaceMount: nextMount, execMode: nextExecMode, dockerNetwork: nextDockerNetwork });
    await invoke("save_app_config", { content: payload });
    localStorage.setItem("ctf_agents_config", JSON.stringify(nextAgents));
  };
  const handleSaveConfig = async () => { try { await persistConfig(agents, sessions, activeSessionId, workspaceMount, execMode, dockerNetwork); setIsSettingsOpen(false); } catch (e) { alert("保存配置失败: " + e); } };
  const updateAgentField = (id: string, field: keyof Agent, value: string) => { setAgents(prev => prev.map(a => (a.id === id ? { ...a, [field]: value } : a))); };
  const setActiveTab = (tabId: string) => { if (!activeSession) return; setSessions(prev => prev.map(s => s.id === activeSession.id ? { ...s, activeTab: tabId } : s)); };
  const appendMessage = (sessionId: string, agentId: string, msg: ChatMessage) => {
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      const chats = { ...(s.chats || {}) };
      const arr = [...(chats[agentId] || [])]; arr.push(msg);
      const limit = agentId === "group_chat" ? 120 : 80;
      chats[agentId] = arr.length > limit ? arr.slice(-limit) : arr;
      return { ...s, chats };
    }));
  };

  const updateLastAssistantMessage = (sessionId: string, agentId: string, updater: (m: ChatMessage) => ChatMessage) => {
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      const chats = { ...(s.chats || {}) };
      const arr = [...(chats[agentId] || [])];
      for (let i = arr.length - 1; i >= 0; i--) {
        if (arr[i].role === "assistant" && arr[i].kind !== "tool") { arr[i] = updater({ ...arr[i] }); break; }
      }
      chats[agentId] = arr;
      return { ...s, chats };
    }));
  };
  const updateMessageAt = (sessionId: string, agentId: string, index: number, updater: (m: ChatMessage) => ChatMessage) => {
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s; const chats = { ...(s.chats || {}) }; const arr = [...(chats[agentId] || [])];
      if (arr[index]) arr[index] = updater({ ...arr[index] }); chats[agentId] = arr; return { ...s, chats };
    }));
  };
  const displayName = (id?: string) => {
    if (!id) return "";
    if (id === "leader") return "指挥官";
    if (id === "group_chat") return "群聊";
    if (id === "user") return "你";
    if (id === "system") return "系统";
    const a = agentsRef.current.find(x => x.id === id);
    return a?.name || id;
  };
  const postGroup = (sessionId: string, from: string, content: string, meta?: string, to?: string) => { appendMessage(sessionId, "group_chat", { role: "assistant", kind: "chat", from, to, meta, content }); };
  const updateTasks = (sessionId: string, updater: (tasks: TaskItem[]) => TaskItem[]) => {
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      const tasks = updater([...(s.tasks || [])]);
      return { ...s, tasks };
    }));
  };
  const extractCluesFromLog = (command: string, log: string, agentId: string): Partial<ClueItem>[] => {
    const clues: Partial<ClueItem>[] = [];
    const cmdLower = command.toLowerCase();
    const logLower = log.toLowerCase();

    const ipMatch = command.match(/\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/);
    const targetIp = ipMatch ? ipMatch[0] : "目标";

    // 0. 网络连通性 (ping / nc)
    if (cmdLower.includes("ping") && (logLower.includes("0% packet loss") || (logLower.includes("received") && !logLower.includes("100% packet loss")))) {
      clues.push({ title: `网络存活验证 (${targetIp})`, detail: `命令: ${command}\n目标网络可达。`, source: agentId });
    }
    if (cmdLower.includes("nc") && (logLower.includes("succeeded") || logLower.includes("open"))) {
      const match = log.match(/Connection to ([^ ]+) ([^ ]+) port.*succeeded/i) || log.match(/Connected to ([^\n]+)/i);
      clues.push({ title: `端口连通性验证通过`, detail: `命令: ${command}\n${match ? match[0] : "端口成功连通"}`, source: agentId });
    }

    // 1. Nmap 扫描结果
    if (cmdLower.includes("nmap") && logLower.includes("open")) {
      const openPorts = log.match(/(\d+)\/tcp\s+open\s+([^\n]+)/gi);
      if (openPorts) clues.push({ title: `Nmap 端口扫描结果 (${targetIp})`, detail: `命令: ${command}\n发现端口:\n${openPorts.join("\n")}`, source: agentId });
    }

    // 2. Web 目录扫描 (gobuster/dirb/ffuf)
    if (/(gobuster|dirb|ffuf|dirsearch)/i.test(cmdLower)) {
      const found = log.match(/\/[a-zA-Z0-9_\-\.]+\s+\(Status:\s+\d+\)/gi) || log.match(/Status:\s+\d+.*?Size:.*?\n/gi);
      if (found && found.length > 0) {
        clues.push({ title: `Web 隐藏目录扫描结果 (${targetIp})`, detail: `命令: ${command}\n发现路径:\n${found.slice(0, 20).join("\n")}`, source: agentId });
      }
    }

    // 3. Web 漏洞/版本特征 (nikto/curl 版本头/报错)
    if (cmdLower.includes("nikto") && logLower.includes("+ ")) {
      const vulns = log.split("\n").filter(l => l.startsWith("+ ")).slice(0, 10).join("\n");
      if (vulns) clues.push({ title: `Nikto 发现 Web 漏洞 (${targetIp})`, detail: vulns, source: agentId });
    }
    if (logLower.includes("server:") || logLower.includes("x-powered-by:")) {
      const servers = log.match(/(Server|X-Powered-By):[^\n]+/gi);
      if (servers) clues.push({ title: `Web 服务版本信息 (${targetIp})`, detail: servers.join("\n"), source: agentId });
    }

    // 4. 提取敏感信息 (哈希、密码、flag、私钥)
    const sensitiveMatch = log.match(/(flag\{[^\}]+\})|([a-f0-9]{32})|([a-f0-9]{40})|(-----BEGIN [A-Z ]+ PRIVATE KEY-----)|(password:\s*[^\s]+)/i);
    if (sensitiveMatch) {
      clues.push({ title: `发现敏感凭据或 Flag (${targetIp})`, detail: `命令: ${command}\n提取内容: ${sensitiveMatch[0].slice(0, 300)}`, source: agentId });
    }

    // 5. 登录界面/服务提示
    if (logLower.includes("login:") || logLower.includes("password:")) {
      clues.push({ title: `发现交互式登录提示`, detail: `命令: ${command}\n日志片段: ${log.slice(0, 200)}`, source: agentId });
    }

    // 6. 万能兜底：如果是未知工具，且输出了一堆内容，但并没有匹配到上面任何特定格式，则提取错误/特殊输出作为线索
    if (clues.length === 0 && (logLower.includes("error") || logLower.includes("vulnerable") || logLower.includes("exploit"))) {
      clues.push({ title: `命令输出中的异常/关键信息`, detail: `命令: ${command}\n日志片段: ${log.slice(0, 400)}`, source: agentId });
    }

    return clues;
  };

  const manualSaveClue = (agentId: string, content: string) => {
    if (!activeSession) return;
    const title = `手动提取日志情报`;
    upsertClue(activeSession.id, { title, detail: content, source: agentId });
    postGroup(activeSession.id, "user", `已将日志手动存入情报池。`, "notice");
  };
  const upsertClue = (sessionId: string, clue: Partial<ClueItem> & { title: string; detail: string; source: string }) => {
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      const clues = [...(s.clues || [])];
      const isDuplicate = clues.some(c => c.title === clue.title && c.detail === clue.detail);
      if (isDuplicate) return s;
      clues.unshift({ id: nowId("clue"), createdAt: Date.now(), taskId: clue.taskId, ...clue } as ClueItem);
      return { ...s, clues: clues.slice(0, 50) };
    }));
  };
  const upsertTask = (sessionId: string, task: Partial<TaskItem> & { title?: string; id?: string }) => {
    updateTasks(sessionId, (tasks) => {
      const now = Date.now();
      if (task.id) {
        const idx = tasks.findIndex(t => t.id === task.id);
        if (idx >= 0) { tasks[idx] = { ...tasks[idx], ...task, updatedAt: now } as TaskItem; return tasks.filter(t => t.status !== "done"); }
      }
      const id = task.id || nowId("task");
      tasks.unshift({ id, title: task.title || "未命名任务", status: (task.status as any) || "pending", assignee: task.assignee, notes: task.notes, createdAt: now, updatedAt: now });
      return tasks.filter(t => t.status !== "done");
    });
  };

  const getAgent = (agentId: string) => agentsRef.current.find(a => a.id === agentId);
  const getSession = (sessionId: string) => sessionsRef.current.find(s => s.id === sessionId);
  const updateSessionSummary = (sessionId: string, agentId: string, content: string) => {
    const text = (content || "").replace(/\s+/g, " ").trim(); if (!text) return;
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      const prevSummary = (s.summaries && s.summaries[agentId]) || "";
      const merged = (prevSummary ? (prevSummary + " | " + text) : text);
      const clipped = merged.length > 2500 ? merged.slice(-2500) : merged;
      return { ...s, summaries: { ...(s.summaries || {}), [agentId]: clipped } };
    }));
  };
  const buildHistoryForAgent = (sessionId: string, agentId: string, extraUserText?: string) => {
    const session = getSession(sessionId); const agent = getAgent(agentId); if (!session || !agent) return [];
    const prompt = (agent.systemPrompt && agent.systemPrompt.trim()) ? agent.systemPrompt : (agent.role === "leader" ? LEADER_PROMPT : WORKER_PROMPT);
    const summary = ((session.summaries || {})[agentId] || "").trim();
    const msgs: {role:string; content:string}[] = [{ role: "system", content: prompt }];
    if (summary) msgs.push({ role: "system", content: `会话压缩记忆（仅供参考，若与最新用户指令冲突以最新为准）：\n${summary}` });
    const tasks = (session.tasks || []).slice(0, 8);
    if (tasks.length) {
      const taskText = tasks.map(t => `- [${t.status}] ${t.title}${t.assignee ? ` (@${t.assignee})` : ""}${t.notes ? ` // ${t.notes}` : ""} (id:${t.id})`).join("\n");
      msgs.push({ role: "system", content: `当前任务清单（用于规划/监督/领取）：\n${taskText}` });
    }
    
    const clues = (session.clues || []).slice(0, 20);
    if (clues.length) {
      const clueText = clues.map(c => `- 【${c.title}】(来自: ${c.source}): ${c.detail}`).join("\n");
      msgs.push({ role: "system", content: `【已有情报池】（⚠️警告：以下信息已经探明，严禁重复执行相同的扫描/探测，请直接利用或在此基础上深入）：\n${clueText}` });
    }
    if (agent.role === "worker") {
      const recentTool = (session.chats[agentId] || []).filter(m => m.kind === "tool").slice(-2);
      for (const t of recentTool) {
        const clipped = (t.content || "").slice(-1200);
        msgs.push({ role: "user", content: `[最近工具输出]\n${clipped}` });
      }
    }
    const raw = (session.chats[agentId] || []).filter(m => m.kind !== "tool" && (m.role === "user" || m.role === "assistant") && (m.content || "").trim());
    const tail = raw.slice(-30);
    for (const m of tail) {
      let content = m.content.trim();
      if (agentId === "leader" && m.role === "assistant") { const parsed = parseAction(content); if (parsed && typeof parsed === "object") content = JSON.stringify(parsed); }
      if (content.length > 1200) content = content.slice(0, 600) + "\n...[已截断]...\n" + content.slice(-500);
      msgs.push({ role: m.role === "assistant" ? "assistant" : "user", content });
    }
    if (extraUserText && extraUserText.trim()) msgs.push({ role: "user", content: extraUserText.trim() });
    return msgs;
  };
  const startAgentRun = async (sessionId: string, agentId: string, userText: string, opts?: { silentUser?: boolean; meta?: string; from?: string }) => {
    const session = getSession(sessionId); const agent = getAgent(agentId); if (!session || !agent) return;
    if (!agent.apiKey.trim()) { appendMessage(sessionId, agentId, { role: "assistant", kind: "chat", content: `❌ ${agent.name} 未配置 API Key` }); postGroup(sessionId, "system", `${agent.name} 未配置 API Key，无法执行任务。`, "error", agentId); return; }
    updateSessionSummary(sessionId, agentId, (opts?.silentUser ? `[系统] ${userText}` : `[用户] ${userText}`));
    if (!opts?.silentUser) appendMessage(sessionId, agentId, { role: "user", kind: "chat", content: userText, from: opts?.from || "user" });
    appendMessage(sessionId, agentId, { role: "assistant", kind: "chat", content: "", reason: "" });
    setLoadingAgents(prev => ({ ...prev, [agentId]: true }));
    try {
      const extraHint = agent.role === "leader"
        ? "\n\n（重要：思考过程必须全部中文；最终必须输出且只输出一个 JSON 对象，不要 Markdown/纯文本。即使是直接回答用户问题，也必须用 {\"action\":\"summary\",\"content\":\"...\"} 或 {\"action\":\"message\",\"content\":\"...\"}。若用户让你测试流程/派单，请直接输出 delegate/task_update/web_search/request_install 等可执行动作。遇到CTF题目不确定答案先 web_search 或 delegate Worker 核实；用户说答案错误时必须继续尝试，不要只 task_update blocked 就停下。）"
        : "\n\n（重要：思考过程必须全部中文；最终必须输出且只输出一个 JSON 对象，不要 Markdown/纯文本/解释文字。收到 [TOOL_RESULT] 后必须继续下一步：要继续就输出 run_shell；完成就输出 report；缺工具就 request_install；需要联网就 request_web。不要只思考不输出 JSON。）";
      const messages = buildHistoryForAgent(sessionId, agentId, userText + extraHint);
      await invoke("call_ai_agent", { agentId, apiKey: agent.apiKey, baseUrl: agent.baseUrl, model: agent.model, messages });
    } catch (error) {
      const errText = String(error);
      setLoadingAgents(prev => ({ ...prev, [agentId]: false }));
      appendMessage(sessionId, agentId, { role: "assistant", kind: "chat", content: `❌ 错误: ${errText}` });

      // Auto-failover on rate limit / temporary API errors: retry same agent after wait, or hand off to an idle worker.
      const rateLimited = /rate.?limit|429|tokens per minute|quota|too many requests/i.test(errText);
      const transient = /timeout|timed out|fetch|network|connection|5[0-9]{2}|bad gateway|service unavailable|overloaded/i.test(errText);
      if ((rateLimited || transient) && agent.role === "worker") {
        const failKey = `apifail:${sessionId}:${agentId}:${errText.slice(0, 120)}`;
        const nowTs = Date.now();
        const prev = handledActionsRef.current[failKey] || 0;
        const waitMs = rateLimited ? 60000 : 5000; // 限流直接冷却 60 秒，防止连环撞墙
        if (nowTs - prev > waitMs) {
          handledActionsRef.current[failKey] = nowTs;
          
          if (rateLimited) {
             postGroup(sessionId, "system", `API 触发速率限制（TPM），系统全局冷却 60 秒后自动重试...（建议给 Worker 换用 NVIDIA Key）`, "notice");
          }
          
          const others = agentsRef.current.filter(a => a.role === "worker" && a.id !== agentId && !loadingAgentsRef.current[a.id] && a.apiKey.trim());
          if (others.length) {
            const target = others[Math.floor(Math.random() * others.length)];
            postGroup(sessionId, "system", `${agent.name} 遇到 API 错误（${rateLimited ? "速率限制" : "临时错误"}），自动改派给空闲的 ${target.name} 继续任务。`, "notice");
            // 修复僵尸任务
            const st = getSession(sessionId);
            const myTask = st?.tasks?.find(t => t.assignee === agentId && t.status === "in_progress");
            if (myTask) upsertTask(sessionId, { id: myTask.id, assignee: target.id, notes: `自动交接自 ${agent.name}` });
            
            void startAgentRun(sessionId, target.id, `[TASK_HANDOFF]
原任务 Agent（${agent.name}）遇到 API 错误（${rateLimited ? "模型速率限制" : "临时错误"}），请接手继续。
上下文/任务：\n${userText}\n\n请直接继续执行（需要命令就 run_shell；需要联网 request_web；完成就 report）。`, { silentUser: true, meta: `接手自 ${agent.name}` });
          } else {
            postGroup(sessionId, "system", `${agent.name} 遇到 API 错误（${rateLimited ? "速率限制" : "临时错误"}），暂无其他空闲 Worker 可接手，稍后自动重试一次。`, "notice");
            window.setTimeout(() => {
              if (!loadingAgentsRef.current[agentId]) void startAgentRun(sessionId, agentId, `[API_RETRY]\n刚才因 ${rateLimited ? "模型速率限制" : "临时API错误"} 失败。请继续当前任务。\n${userText}`, { silentUser: true, meta: "自动重试" });
            }, waitMs);
          }
          return;
        }
      }
      postGroup(sessionId, agentId, `执行失败：${errText}`, "error");
    }
  };
  const runSandboxCommand = async (agentId: string, command: string, allowDelete = false, sessionIdOverride?: string) => {
    const sessionId = sessionIdOverride || activeSession?.id || activeSessionIdRef.current; if (!sessionId) return;
    sandboxBusyRef.current = true; setSandboxBusy(true);
    setLoadingAgents(prev => ({ ...prev, [agentId]: true }));
    appendMessage(sessionId, agentId, { role: "assistant", content: `[sandbox:${sessionId}] 准备执行...\n`, kind: "tool", streaming: true });
    try {
      await invoke("sandbox_exec", {
        agentId,
        sessionId,
        command,
        timeoutSecs: 120,
        workspaceHostPath: workspaceMountRef.current.enabled && workspaceMountRef.current.hostPath.trim() ? workspaceMountRef.current.hostPath.trim() : null,
        allowDelete,
        execMode: execModeRef.current,
        dockerNetwork: dockerNetworkRef.current,
      });
    } catch (error) {
      sandboxBusyRef.current = false; setSandboxBusy(false);
      setLoadingAgents(prev => ({ ...prev, [agentId]: false }));
      const errText = String(error);
      appendMessage(sessionId, agentId, { role: "assistant", kind: "tool", content: `❌ 沙盒执行失败: ${errText}\n` });
      const hint = buildFailureHint(errText, command, execModeRef.current);
      postGroup(sessionId, "system", `沙盒执行失败（${displayName(agentId)} / ${agentId}）：${errText}\n${hint}`, "error");
      const agent = getAgent(agentId);
      if (agent?.role === "worker") {
        const clippedLog = errText.length > 3000 ? errText.slice(-3000) : errText;
        void startAgentRun(sessionId, agentId, `[TOOL_RESULT]\nexit_code=error\ncommand=${command}\nlog:\n${clippedLog}\n\n命令执行失败。${hint}\n请输出 report JSON，说明失败原因（必须明确写出是命令问题/超时/目标不可达/疑似WSL或VPN网络问题等），并给出下一步建议。不要静默。`, { silentUser: true });
      }
    }
  };
  const requestOrRunCommand = async (agentId: string, command: string, sessionIdOverride?: string, fromAgent = false) => {
    const sessionId = sessionIdOverride || activeSession?.id || activeSessionIdRef.current; if (!sessionId) return;
    if (!fromAgent) appendMessage(sessionId, agentId, { role: "user", content: `/run ${command}`, kind: "chat" });
    else postGroup(sessionId, agentId, `请求执行命令：\`${command}\``, "tool_request");
    if (needsDeleteConfirmation(command)) {
      appendMessage(sessionId, agentId, { role: "assistant", kind: "tool", content: `⚠️ 检测到删除类命令，需要你的确认后才会执行。\n命令：${command}\n`, pendingAction: { type: "delete-confirm", command, requestedBy: agentId } });
      postGroup(sessionId, "system", `命令待确认（${agentId}）：${command}`, "approval");
      return;
    }
    await runSandboxCommand(agentId, command, false, sessionId);
  };


  const approvePendingDelete = async (agentId: string, msgIndex: number, command: string) => {
    if (sandboxBusy || !activeSession) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m) => ({ ...m, content: (m.content || "") + "\n已确认，开始执行...\n", pendingAction: undefined }));
    postGroup(activeSession.id, "user", `已批准删除命令：${command}`, "approval", agentId);
    await runSandboxCommand(agentId, command, true, activeSession.id);
  };
  const approvePendingInstall = async (agentId: string, msgIndex: number, command: string) => {
    if (sandboxBusy || !activeSession) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m) => ({ ...m, content: (m.content || "") + "\n已确认，开始执行安装...\n", pendingAction: undefined }));
    postGroup(activeSession.id, "user", `已批准安装工具：${command}`, "approval", agentId);
    await runSandboxCommand(agentId, command, true, activeSession.id);
    // 执行完后，让指挥官知道安装结果并重新分配任务
    setTimeout(() => {
      void startAgentRun(activeSession.id, "leader", `[SYSTEM] 用户已同意执行安装命令：${command}。请检查安装结果并继续推进任务。`, { silentUser: true });
    }, 2000);
  };
  const rejectPendingInstall = async (agentId: string, msgIndex: number, command: string) => {
    if (!activeSession) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m) => ({ ...m, content: (m.content || "") + `\n已拒绝执行安装。\n`, pendingAction: undefined }));
    postGroup(activeSession.id, "user", `已拒绝安装工具：${command}`, "approval", agentId);
    const agent = getAgent(agentId);
    if (agent?.role === "worker") await startAgentRun(activeSession.id, agentId, `[SYSTEM] 用户拒绝了安装命令：${command}。请尝试使用已有工具（如 python3 或 nc）绕过，或执行其他命令。`, { silentUser: true });
  };

  const rejectPendingDelete = async (agentId: string, msgIndex: number, command: string) => {
    if (!activeSession) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m) => ({ ...m, content: (m.content || "") + `\n已拒绝执行删除命令。\n命令：${command}\n`, pendingAction: undefined }));
    postGroup(activeSession.id, "user", `已拒绝删除命令：${command}`, "approval", agentId);
    const agent = getAgent(agentId);
    if (agent?.role === "worker") await startAgentRun(activeSession.id, agentId, `[SYSTEM] 用户拒绝了删除命令：${command}。请改用不删除的方案，完成后 report。`, { silentUser: true });
  };

  const handleCompletedAgentMessage = async (sessionId: string, agentId: string, content: string) => {
    const action = parseAction(content);
    if (!action || typeof action !== "object") {
      const agent = getAgent(agentId);
      const trimmed = (content || "").trim();
      if (agent?.role === "leader") {
        if (trimmed) {
          updateLastAssistantMessage(sessionId, agentId, (m) => ({ ...m, content: trimmed, rawContent: content }));
          postGroup(sessionId, agentId, trimmed, "message");
          
          // 如果只输出了文字没带 JSON，强制打回让它补发 JSON
          const nudgeKey = `leader-nojson:${sessionId}`;
          const nowTs = Date.now();
          if (nowTs - (handledActionsRef.current[nudgeKey] || 0) > 5000) {
            handledActionsRef.current[nudgeKey] = nowTs;
            postGroup(sessionId, "system", "指挥官只输出了文字，系统正在强制要求它输出 JSON 动作并继续派单...", "notice");
            void startAgentRun(sessionId, "leader", `[FORMAT_RETRY]\n你刚才只输出了思考文字，但忘记附带 JSON 动作块了！\n如果你已经分析完，请立刻输出 {"action":"delegate","to":"any","task":"..."} 让 Agent 去执行。\n如果任务真的彻底完成了，请输出 {"action":"summary","content":"最终结果"}。\n不要只给建议，必须给出动作！`, { silentUser: true });
          }
        } else {
          // Some models emit reasoning but forget the final JSON content. Nudge once to restate as JSON summary.
          const nudgeKey = `leader-empty:${sessionId}`;
          const nowTs = Date.now();
          const prev = handledActionsRef.current[nudgeKey] || 0;
          if (nowTs - prev > 5000) {
            handledActionsRef.current[nudgeKey] = nowTs;
            updateLastAssistantMessage(sessionId, agentId, (m) => ({ ...m, content: "（模型未输出可见JSON回复，正在自动重试格式...）", rawContent: content }));
            void startAgentRun(sessionId, agentId, `[FORMAT_RETRY]\n你刚才没有输出可见的最终 JSON。请把刚才的答案用且仅用一个 JSON 对象重新输出，例如：{"action":"summary","content":"你的答案"}。不要输出 Markdown/纯文本。`, { silentUser: true });
          } else {
            updateLastAssistantMessage(sessionId, agentId, (m) => ({ ...m, content: m.content || "（无可见回复，请重试）", rawContent: content }));
          }
        }
      } else if (agent?.role === "worker") {
        const fallback = trimmed || "";
        if (!fallback) {
          const nudgeKey = `worker-empty:${sessionId}:${agentId}`;
          const nowTs = Date.now();
          const prev = handledActionsRef.current[nudgeKey] || 0;
          
          if (nowTs - prev > 8000 && prev !== 0) {
             // B6: 连续两次空回复，触发自动交接
             handledActionsRef.current[nudgeKey] = 0; // 重置
             const others = agentsRef.current.filter(a => a.role === "worker" && a.id !== agentId && !loadingAgentsRef.current[a.id] && a.apiKey.trim());
             if (others.length) {
               const target = others[0];
               postGroup(sessionId, "system", `${agent?.name || agentId} 连续产生无效回复（卡死），系统自动交接给 ${target.name}。`, "notice");
               void startAgentRun(sessionId, target.id, `[TASK_HANDOFF]\n原 Agent (${agent?.name || agentId}) 连续空回复卡死，请你接手。\n请查阅群聊或情报池，继续推进当前任务。`, { silentUser: true });
               return;
             }
          }

          if (nowTs - prev > 8000 || prev === 0) {
            handledActionsRef.current[nudgeKey] = nowTs || 1;
            const lastTool = [...(getSession(sessionId)?.chats?.[agentId] || [])].reverse().find(m => m.kind === "tool")?.content || "";
            const toolHint = lastTool ? `\n最近工具输出（节选）：\n${lastTool.slice(-1200)}` : "";
            updateLastAssistantMessage(sessionId, agentId, (m) => ({ ...m, content: "（模型未输出可见JSON回复，正在自动重试...）", rawContent: content }));
            void startAgentRun(sessionId, agentId, `[FORMAT_RETRY]\n你刚才没有输出可见的最终 JSON。请根据当前任务和最近工具结果继续执行，不要停。${toolHint}\n\n只输出一个 JSON 对象：\n- 继续执行命令：{"action":"run_shell","command":"..."}\n- 完成汇报：{"action":"report","content":"..."}\n- 缺工具：{"action":"request_install","tool":"...","reason":"...","command":"..."}\n不要输出 Markdown/纯文本。`, { silentUser: true });
          } else {
            updateLastAssistantMessage(sessionId, agentId, (m) => ({ ...m, content: m.content || "（无可见回复，可能该 Agent 未配置 API 或格式崩溃）", rawContent: content }));
            postGroup(sessionId, agentId, "Worker 连续无可见 JSON 回复，请检查模型设置或手动重试。", "error");
            void startAgentRun(sessionId, "leader", `[AGENT_REPORT]\nfrom: ${agent?.name || agentId} (${agentId})\nreport:\nWorker 连续无可见 JSON 回复。请决定下一步（请务必换一个可用 Agent）。`, { silentUser: true });
          }
          return;
        }
        // Worker didn't follow JSON protocol; surface it so the flow doesn't silently stall.
        updateLastAssistantMessage(sessionId, agentId, (m) => ({ ...m, content: fallback, rawContent: content }));
        postGroup(sessionId, agentId, `（非JSON回复）${fallback}`, "report");
        await startAgentRun(sessionId, "leader", `[AGENT_REPORT]\nfrom: ${agent.name} (${agent.id})\nreport:\n${fallback}\n\n注意：该 Worker 未按 JSON 协议回复。请根据结果继续监督/纠正方向，并输出 summary 或下一步 delegate/task_update。`, { silentUser: true });
      }
      return;
    }
    updateSessionSummary(sessionId, agentId, content.slice(0, 500));

    const agent = getAgent(agentId);
    const type = String(action.action || "").toLowerCase();

    // hide JSON protocol from UI; show friendly text instead (keep rawContent for debug if needed)
    if (agent?.role === "leader") {
      // 提取自然语言思考部分（JSON 之前的部分）
      const thought = content.split(/{\s*"action"/)[0].trim();
      let friendly = "";
      if (type === "summary") friendly = String(action.content || action.summary || "").trim();
      else if (type === "message") friendly = String(action.content || "").trim();
      else if (type === "plan") {
        const lines = Array.isArray(action.tasks) ? action.tasks.map((t:any,i:number)=>`${i+1}. ${String(t?.title||"未命名任务")}${t?.assignee?`（${String(t.assignee)}）`:""}`).join("\n") : "";
        friendly = [String(action.content || "已制定任务清单。").trim(), lines].filter(Boolean).join("\n");
      }
      else if (type === "delegate") friendly = `已派单给 ${displayName(String(action.to || "any"))}：${String(action.task || action.content || "").trim()}`;
      else if (type === "web_search") friendly = `正在为你联网搜索：${String(action.query || action.q || action.content || "").trim()}`;
      else if (type === "task_update") friendly = `已更新任务状态：${String(action.task_id || action.id || "")} -> ${String(action.status || "")}${action.note ? `（${String(action.note)}）` : ""}`;
      else if (type === "request_install") friendly = `需要安装工具：${String(action.tool || "")}\n原因：${String(action.reason || action.content || "")}\n建议命令：${String(action.command || action.cmd || "")}\n请你确认是否执行。`;
      if (friendly) { const finalDisplay = (thought ? thought + "\n\n" : "") + friendly; updateLastAssistantMessage(sessionId, agentId, (m) => ({ ...m, content: finalDisplay, rawContent: content })); }
    } else if (agent?.role === "worker") {
      const thought = content.split(/{\s*"action"/)[0].trim();
      let friendly = "";
      if (type === "run_shell") friendly = `收到，准备执行命令：${String(action.command || action.cmd || "").trim()}`;
      else if (type === "report") friendly = String(action.content || action.result || "").trim();
      else if (type === "message") friendly = String(action.content || "").trim();
      else if (type === "request_web") friendly = `我需要联网搜索：${String(action.query || action.content || "").trim()}（已向指挥官申请）`;
      else if (type === "request_install") friendly = `我需要安装工具：${String(action.tool || "").trim()}（已向指挥官申请，等待你确认）`;
      else if (type === "claim_task") friendly = `我来领取这个任务：${String(action.task_id || "").trim()}`;
      else if (type === "clue") friendly = `发现关键线索：[${String(action.title || "").trim()}] - ${String(action.detail || "").trim()}`;
      if (friendly) { const finalDisplay = (thought ? thought + "\n\n" : "") + friendly; updateLastAssistantMessage(sessionId, agentId, (m) => ({ ...m, content: finalDisplay, rawContent: content })); }
    }

    // dedupe execution only (UI already normalized above). Allow same command again after a short window.
    const actionKey = `${sessionId}:${agentId}:${type}:${JSON.stringify(action)}`;
    const nowTs = Date.now();
    const prevTs = handledActionsRef.current[actionKey] || 0;
    const windowMs = type === "run_shell" ? 1500 : 2500;
    if (nowTs - prevTs < windowMs) return;
    handledActionsRef.current[actionKey] = nowTs;

    if (type === "delegate" && agent?.role === "leader") {
      const toRaw = String(action.to || "any").trim();
      const task = String(action.task || action.content || "").trim();
      if (!task) { postGroup(sessionId, "leader", `派单失败：缺少任务内容。原始内容：${content}`, "error"); return; }
      let target = getAgent(toRaw);
      const isAuto = !target || target.role !== "worker" || ["any", "*", "auto", "空闲", "随便"].includes(toRaw.toLowerCase());
      if (isAuto) {
        // 先清理那些分配给了非活跃 Agent 的僵尸任务
        updateTasks(sessionId, (prev) => {
          const activeWorkerIds = new Set(agentsRef.current.filter(a => a.role === "worker" && !loadingAgentsRef.current[a.id] && a.apiKey.trim()).map(a => a.id));
          return prev.map(t => {
            // 如果任务正在进行中，但负责人不是当前活跃的 Worker（说明它挂了/卡了），就把任务打回 pending
            if (t.status === "in_progress" && t.assignee && !activeWorkerIds.has(t.assignee)) {
              return { ...t, status: "pending", assignee: "any", notes: `原负责人 ${t.assignee} 离线，任务已回收` };
            }
            return t;
          });
        });

        const workers = agentsRef.current.filter(a => a.role === "worker");
        const idle = workers.filter(a => !loadingAgents[a.id] && !sandboxBusy);
        target = idle[0] || workers[0];
      }
      if (!target || target.role !== "worker") { postGroup(sessionId, "leader", "派单失败：没有可用的 Worker Agent。", "error"); return; }
      
      // 拦截模糊派单：如果任务里包含 telnet，但没有具体的 python/nc 命令，自动打回让指挥官重新想
      if (task.toLowerCase().includes("telnet") && !task.includes("python3") && !task.includes("nc ")) {
         const nudgeKey = `leader-vague:${sessionId}`;
         const nowTs = Date.now();
         if (nowTs - (handledActionsRef.current[nudgeKey] || 0) > 5000) {
           handledActionsRef.current[nudgeKey] = nowTs;
           postGroup(sessionId, "leader", "检测到模糊派单，系统已拦截。请指挥官给出具体的 python3 或 nc 命令！", "notice");
           void startAgentRun(sessionId, "leader", `[SYSTEM] 你派发的任务太模糊了："${task}"。Worker 拿着这个任务只会继续跑 nmap。请立刻输出具体包含 python3 telnetlib 或 nc 管道的 delegate 动作，让 Agent 直接执行交互获取 Flag！`, { silentUser: true });
           return;
         }
      }

      postGroup(sessionId, "leader", `派单给 ${target.name}${isAuto ? "（自动选择）" : ""}：${task}`, "delegate", target.id);
      postGroup(sessionId, target.id, "已收到任务，开始执行。", "ack", "leader");
      // 1. 在所有未完成的任务中寻找相似的（允许部分匹配）
      const existingTask = (getSession(sessionId)?.tasks || []).find(t => 
        t.status !== "done" && 
        (t.title === task.slice(0, 60) || task.includes(t.title) || t.title.includes(task.slice(0, 20)))
      );
      
      if (existingTask) {
        // 如果已存在，只更新状态和负责人，不新建
        upsertTask(sessionId, { id: existingTask.id, status: "in_progress", assignee: target.id, notes: "重新派发/更新" });
      } else {
        upsertTask(sessionId, { title: task.slice(0, 60), status: "in_progress", assignee: target.id, notes: "派单自动创建" });
      }
      await startAgentRun(sessionId, target.id, `来自指挥官的任务：\n${task}\n\n请执行。需要命令就输出 run_shell JSON；需要联网搜索就 request_web；缺工具就 request_install；遇到问题可在群聊 message 求助其他 Agent；完成后输出 report JSON。`, { from: "leader" });
      return;
    }

    if (type === "run_shell" && agent?.role === "worker") {
      const cmd = String(action.command || action.cmd || "").trim();
      if (!cmd) return;
      postGroup(sessionId, agentId, `收到，准备执行命令：${cmd}`, "run_shell");
      await requestOrRunCommand(agentId, cmd, sessionId, true);
      return;
    }

    if (type === "clue" && agent?.role === "worker") {
      const title = String(action.title || "").trim() || "未知线索";
      const detail = String(action.detail || "").trim();
      if (detail) {
        upsertClue(sessionId, { title, detail, source: agentId });
        postGroup(sessionId, "system", `【情报入库】已记录新线索：${title}`, "notice");
        // 让 worker 继续任务，把 clue 处理完当作一种工具结果喂回去
        await startAgentRun(sessionId, agentId, `[SYSTEM] 你提供的线索已被成功记录入库。请继续执行当前任务（run_shell / report 等）。`, { silentUser: true });
      }
      return;
    }

    if (type === "report" && agent?.role === "worker") {
      const report = String(action.content || action.result || "").trim();
      if (!report) return;

      // 防止复读：如果情报池里已经有极其相似的内容，不再去骚扰指挥官
      const existingClues = getSession(sessionId)?.clues || [];
      const isDuplicate = existingClues.some(c => c.detail.includes(report.slice(0, 50)) || report.includes(c.detail.slice(0, 50)));
      
      if (!isDuplicate) {
        const title = `任务汇报：${report.slice(0, 15)}...`;
        upsertClue(sessionId, { title, detail: report, source: agentId });
      }
      
      postGroup(sessionId, agentId, report, "report", "leader");
      updateSessionSummary(sessionId, "group_chat", `${agent.name}回报: ${report}`);
      const st = getSession(sessionId);
      const myTask = (st?.tasks || []).find(t => t.assignee === agentId && t.status === "in_progress");
      if (myTask) upsertTask(sessionId, { id: myTask.id, status: "done", notes: report.slice(0, 120) });
      // auto-assign next pending task to this idle worker (queue)
      const nextTask = (getSession(sessionId)?.tasks || []).find(t => t.status === "pending" && (!t.assignee || t.assignee === "any" || t.assignee === agentId));
      if (nextTask) {
        upsertTask(sessionId, { id: nextTask.id, status: "in_progress", assignee: agentId, notes: "自动接续队列任务" });
        postGroup(sessionId, "system", `任务队列：${agent.name} 自动接续任务「${nextTask.title}」`, "task_queue", agentId);
        await startAgentRun(sessionId, agentId, `[TASK_QUEUE]\n你已自动接续待办任务：${nextTask.title}\n备注：${nextTask.notes || "无"}\n请继续执行；需要命令 run_shell；需要联网 request_web；完成后 report。`, { from: "system" });
      }
      if (isDuplicate) return; // 重复报告直接吞掉，不惊动指挥官
      await startAgentRun(sessionId, "leader", `[AGENT_REPORT]\nfrom: ${agent.name} (${agent.id})\nreport:\n${report}\n\n请仔细查阅情报池和报告内容：\n1. 如果发现了新端口/漏洞/线索，请立刻 delegate 给空闲 Agent 进行下一步利用。\n2. 如果拿到的不是最终 flag，也请 delegate 继续推进。\n3. 除非任务彻底完成或彻底无解，否则绝不允许停下不派单！\n请直接输出 JSON 动作。`, { silentUser: true });
      return;
    }

    if (type === "summary" && agent?.role === "leader") {
      const sumText = String(action.content || "");
      // 如果总结里没有 flag 标志，且不是明确表示结束，自动催指挥官派单
      if (!sumText.includes("flag{") && !sumText.toLowerCase().includes("失败")) {
        const nudgeKey = `leader-summary:${sessionId}`;
        const nowTs = Date.now();
        if (nowTs - (handledActionsRef.current[nudgeKey] || 0) > 5000) {
          handledActionsRef.current[nudgeKey] = nowTs;
          postGroup(sessionId, "system", "指挥官给出了中间简报但未派发下一步，系统正在催单...", "notice");
          void startAgentRun(sessionId, "leader", `[SYSTEM_NUDGE]\n你刚才输出了 summary，但任务并未完成（未获取到 flag）。请不要停止，立刻根据情报池的进度，输出 {"action":"delegate","to":"any","task":"下一步任务"} 让 Agent 继续推进！`, { silentUser: true });
        }
      }
      return;
    }

    if (type === "request_web" && agent?.role === "worker") {
      const query = String(action.query || action.content || "").trim();
      if (!query) return;
      postGroup(sessionId, agentId, `请求指挥官联网搜索：${query}`, "web_request", "leader");
      await startAgentRun(sessionId, "leader", `[WEB_REQUEST]\nfrom: ${agent.name} (${agent.id})\nquery: ${query}\n\n请使用 web_search 动作联网搜索并把结果发回群聊。`, { silentUser: true });
      return;
    }

    if (type === "web_search" && agent?.role === "leader") {
      const query = String(action.query || action.q || action.content || "").trim();
      if (!query) return;
      const qLower = query.toLowerCase();
      const suspiciousFlagSearch = /\bflag\b|root flag|user flag|\/root\/|proof\.txt|32 hex|ctf flag|htb .*flag|meow .*flag/.test(qLower);
      if (suspiciousFlagSearch) {
        postGroup(sessionId, "leader", `已拦截不合适的联网搜索（疑似直接找靶机 flag）：${query}`, "notice");
        await startAgentRun(sessionId, "leader", `[WEB_SEARCH_BLOCKED]\nquery: ${query}\nreason: 这是靶机题目取证/找 flag 请求，不应通过网页搜索直接找答案。请改为 delegate 给空闲 Worker，在靶机上执行命令获取证据（如 telnet/nc 登录后 ls /root && cat /root/flag.txt），再 summary。`, { silentUser: true });
        return;
      }
      postGroup(sessionId, "leader", `正在联网搜索：${query}`, "web_search");
      try {
        const result = await invoke("web_search", { query, limit: 5 });
        postGroup(sessionId, "leader", `搜索结果（${query}）：\n${String(result)}`, "web_result");
        await startAgentRun(sessionId, "leader", `[WEB_SEARCH_RESULT]\nquery: ${query}\nresult:\n${String(result)}\n\n请根据搜索结果回复群聊/继续派单/输出 summary。若这是靶机 flag/取证任务，不要继续搜索答案，应该 delegate Worker 去靶机执行。`, { silentUser: true });
      } catch (e) {
        postGroup(sessionId, "leader", `联网搜索失败：${String(e)}`, "error");
        await startAgentRun(sessionId, "leader", `[WEB_SEARCH_RESULT]\nquery: ${query}\nerror: ${String(e)}\n\n请告知结果并给出替代建议。`, { silentUser: true });
      }
      return;
    }

    if (type === "plan" && agent?.role === "leader") {
      const tasks = Array.isArray(action.tasks) ? action.tasks : [];
      if (tasks.length > 0) {
        updateTasks(sessionId, (prev) => {
          const next = [...prev];
          for (const t of tasks) {
            const title = String((t as any)?.title || "").trim();
            if (!title) continue;
            // 去重：如果已经存在相似任务，不再新增
            const dup = next.find(x => x.status !== "done" && (x.title === title || x.title.includes(title) || title.includes(x.title)));
            if (!dup) {
              next.unshift({ id: nowId("task"), title, status: "pending", assignee: String((t as any)?.assignee || "any"), notes: String((t as any)?.notes || ""), createdAt: Date.now(), updatedAt: Date.now() });
            }
          }
          return next.slice(0, 50);
        });
        const lines = tasks.map((t: any, i: number) => `${i + 1}. ${String(t?.title || "")}${t?.assignee ? `（${t.assignee}）` : ""}`).join("\n");
        postGroup(sessionId, "leader", `任务清单已更新：\n${lines}`, "plan");
        // auto-dispatch first pending task to idle worker
        const workers = agentsRef.current.filter(a => a.role === "worker");
        const idle = workers.find(a => !loadingAgentsRef.current[a.id] && !sandboxBusyRef.current);
        const first = tasks.find((t: any) => String(t?.assignee || "any") !== "leader");
        if (idle && first?.title) {
          const created = (getSession(sessionId)?.tasks || []).find(t => t.title === String(first.title) && t.status === "pending");
          if (created) upsertTask(sessionId, { id: created.id, status: "in_progress", assignee: idle.id, notes: String(first?.notes || "自动派发") });
          postGroup(sessionId, "leader", `自动派发首个任务给 ${idle.name}：${String(first.title)}`, "delegate", idle.id);
          await startAgentRun(sessionId, idle.id, `来自指挥官的任务（任务清单）：\n${String(first.title)}\n\n${String(first?.notes || "")}\n\n请执行。需要命令就输出 run_shell JSON；需要联网搜索就 request_web；缺工具就 request_install；完成后 report。`, { from: "leader" });
        }
      } else {
        postGroup(sessionId, "leader", "计划已收到，但没有可解析的 tasks。", "notice");
      }
      return;
    }

    if (type === "task_update" && agent?.role === "leader") {
      const taskId = String(action.task_id || action.id || "").trim();
      const status = String(action.status || "pending").trim() as any;
      const note = String(action.note || action.content || "").trim();
      if (taskId) {
        upsertTask(sessionId, { id: taskId, status, notes: note });
        postGroup(sessionId, "leader", `任务状态更新：${taskId} -> ${status}${note ? `（${note}）` : ""}`, "task_update");
        if (String(status).toLowerCase() === "blocked") {
          const recentUser = [...(getSession(sessionId)?.chats?.leader || [])].reverse().find(m => m.role === "user" && m.kind !== "tool")?.content || "";
          const looksWrongAnswer = /incorrect|不对|错了|错误|flag不对|答案不对|wrong/i.test(`${note}\n${recentUser}`);
          if (looksWrongAnswer) {
            void startAgentRun(sessionId, "leader", `[SYSTEM_NUDGE]\n用户反馈答案/flag不正确，且你刚把任务标记为 blocked。不要停下。请继续推进：\n1) 复盘刚才答案为什么可能错；\n2) 给出 1-3 个备选答案或下一步验证动作；\n3) 必要时 web_search 或 delegate 给空闲 Worker 去靶机核验。\n只输出一个 JSON 动作。`, { silentUser: true });
          }
        }
      }
      return;
    }

    if (type === "claim_task" && agent?.role === "worker") {
      const tasks = (getSession(sessionId)?.tasks || []);
      const requestedId = String(action.task_id || "").trim();
      const task = tasks.find(t => t.id === requestedId) || tasks.find(t => t.status === "pending" && (!t.assignee || t.assignee === "any" || t.assignee === agentId));
      if (!task) { postGroup(sessionId, agentId, "没有可领取的待办任务。", "task_claim"); return; }
      upsertTask(sessionId, { id: task.id, status: "in_progress", assignee: agentId, notes: `由 ${agent?.name || agentId} 领取` });
      postGroup(sessionId, agentId, `领取任务：${task.title}`, "task_claim", "leader");
      await startAgentRun(sessionId, agentId, `你已领取任务：${task.title}\n备注：${task.notes || "无"}\n请开始执行。需要命令 run_shell；需要联网 request_web；完成后 report。`, { from: "system" });
      return;
    }

    if (type === "request_install" && (agent?.role === "worker" || agent?.role === "leader")) {
      const tool = String(action.tool || action.name || "").trim();
      const reason = String(action.reason || action.content || "").trim();
      const command = String(action.command || action.cmd || "").trim();
      
      // 防抖：如果 15 秒内同一个工具申请了 2 次，直接打回
      const installRequestKey = `install-req:${sessionId}:${agentId}:${tool}`;
      const nowTs = Date.now();
      const prevReq = handledActionsRef.current[installRequestKey] || 0;
      if (nowTs - prevReq < 15000) {
        postGroup(sessionId, agentId, `拒绝重复申请安装：${tool}。请立刻改用 python3 或 nc 等替代方案。`, "error");
        await startAgentRun(sessionId, agentId, `[SYSTEM] 你正在反复申请安装 ${tool}，这已经被系统拦截。禁止再次申请。立刻使用 python3 编写替代脚本，或直接使用 nc。`, { silentUser: true });
        return;
      }
      handledActionsRef.current[installRequestKey] = nowTs;

      if (agent.role === "worker") {
        // Worker 申请：群聊提示，交由指挥官评估是否真的需要安装
        postGroup(sessionId, agentId, `申请安装工具：${tool}，原因：${reason}，等待指挥官评估。`, "install_request", "leader");
        await startAgentRun(sessionId, "leader", `[INSTALL_REQUEST]\nfrom: ${agent.name} (${agent.id})\ntool: ${tool}\nreason: ${reason}\ncommand: ${command}\n\n请指挥官评估：\n1. 是否真的缺失该工具？是否可以用 python3/socket 或 nc 绕过？\n2. 如果必须安装，请输出 JSON: {"action":"request_install","tool":"${tool}","reason":"${reason}","command":"${command}"}，系统将向用户弹出确认按钮。\n请不要自行执行安装。`, { silentUser: true });
      } else {
        // 指挥官最终申请：在指挥官窗口弹出确认按钮
        appendMessage(sessionId, "leader", { role: "assistant", kind: "tool", content: `⚠️ 申请安装工具：${tool}\n原因：${reason}\n建议命令：${command}\n`, pendingAction: { type: "install-confirm", tool, command, requestedBy: "leader" } });
        postGroup(sessionId, "leader", `已请求安装工具：${tool}，请在【指挥官】窗口点击同意或拒绝。`, "install_request", "user");
      }
      return;
    }

    if (type === "message") {
      const msg = String(action.content || "").trim();
      if (msg) {
        postGroup(sessionId, agentId, msg, "message");
        if (agent?.role === "worker") {
          const looksLikeHelp = /求助|报错|卡住|阻塞|不会|帮忙|协助|失败|error|exception|traceback/i.test(msg);
          if (looksLikeHelp) {
            const peers = agentsRef.current.filter(a => a.role === "worker" && a.id !== agentId);
            for (const p of peers.slice(0, 2)) {
              if (!loadingAgents[p.id]) {
                void startAgentRun(sessionId, p.id, `[GROUP_HELP]\n来自 ${agent.name} 的求助：\n${msg}\n\n如果你有思路，请给出简短建议；若需要可执行命令（run_shell）或向指挥官申请联网（request_web）。`, { silentUser: true });
                postGroup(sessionId, "system", `已提醒 ${p.name} 协助处理 ${agent.name} 的问题。`, "collab", p.id);
                break;
              }
            }
          }
        }
      }
    }
  };
  handleCompletedAgentMessageRef.current = handleCompletedAgentMessage;


  const handleSend = async () => {
    if (!inputText.trim() || loadingAgents[activeTab] || sandboxBusy || activeTab === "group_chat" || !activeSession) return;
    
    // 如果当前在「情报」Tab，直接作为手动线索入库，不发给大模型
    if (activeTab === "info") {
      const raw = inputText.trim();
      setInputText("");
      const title = `手动情报：${raw.length > 20 ? raw.slice(0, 20) + "..." : raw}`;
      upsertClue(activeSession.id, { title, detail: raw, source: "user" });
      postGroup(activeSession.id, "system", `用户手动添加了一条外部情报。`, "notice");
      return;
    }
    const currentAgent = agents.find(a => a.id === activeTab);
    if (!currentAgent) return;
    const raw = inputText.trim();

    if (raw.startsWith("/run ")) {
      const cmd = raw.slice(5).trim();
      setInputText("");
      if (!cmd) return;
      await requestOrRunCommand(activeTab, cmd, activeSession.id, false);
      return;
    }

    if (raw === "/tools" || raw === "/tool") {
      setInputText("");
      const toolText = [
        "本地/沙盒工具建议（按容器实际安装为准）：",
        "- 基础排查：ls, pwd, cat, find, grep, rg, sed, awk, file, strings, hexdump, xxd",
        "- 网络/CTF：curl, wget, nc, nmap, socat, tcpdump, openssl, ssh",
        "- 脚本/利用：python3, node, git, jq, base64, tar, unzip",
        "- 用法：/run <命令> 例如 /run which nmap curl python3 nc rg",
        "- 需要外网资料：Worker 用 request_web 向指挥官申请；只有指挥官可 web_search。",
        "- 需要协作：Worker 在群聊发 message 说明报错/卡点，空闲 Worker 会被提醒接力。"
      ].join("\n");
      appendMessage(activeSession.id, activeTab, { role: "assistant", kind: "chat", content: toolText });
      return;
    }

    if (raw === "/compact") {
      setInputText("");
      const sid = activeSession.id;
      const chats = activeSession.chats[activeTab] || [];
      const text = chats.filter(m=>m.kind!=="tool" && (m.content||"").trim()).slice(-20).map(m=>`${m.role}:${(m.content||"").slice(0,120)}`).join(" | ");
      updateSessionSummary(sid, activeTab, `手动压缩: ${text}`);
      setSessions(prev => prev.map(s => {
        if (s.id !== sid) return s;
        const c = { ...(s.chats||{}) };
        const arr = [...(c[activeTab]||[])];
        c[activeTab] = arr.slice(-8);
        return { ...s, chats: c };
      }));
      appendMessage(sid, activeTab, { role: "assistant", kind: "chat", content: "✅ 已压缩当前会话上下文（保留摘要 + 最近8条消息）。" });
      return;
    }

    if (raw.startsWith("/plan ")) {
      const goal = raw.slice(6).trim();
      setInputText("");
      if (!goal) return;
      appendMessage(activeSession.id, "leader", { role: "user", kind: "chat", content: raw });
      await startAgentRun(activeSession.id, "leader", `请为以下目标制定任务清单（JSON action=plan），并在需要时继续 delegate 给空闲 Agent：\n${goal}`, { silentUser: true });
      return;
    }

    if (raw === "/tasks") {
      setInputText("");
      const tasks = activeSession.tasks || [];
      const text = tasks.length ? tasks.map(t => `- [${t.status}] ${t.title}${t.assignee ? ` (@${t.assignee})` : ""}${t.notes ? ` — ${t.notes}` : ""} (${t.id})`).join("\n") : "当前没有任务。";
      appendMessage(activeSession.id, activeTab, { role: "assistant", kind: "chat", content: `任务清单：\n${text}` });
      return;
    }

    if (raw.startsWith("/delegate ")) {
      const rest = raw.slice(10).trim();
      const [to, ...parts] = rest.split(/\s+/);
      const task = parts.join(" ").trim();
      setInputText("");
      if (!to || !task) { appendMessage(activeSession.id, activeTab, { role: "assistant", kind: "chat", content: "用法：/delegate agent1 <任务描述>（或 /delegate any <任务描述>）" }); return; }
      appendMessage(activeSession.id, activeTab, { role: "user", kind: "chat", content: raw });
      await startAgentRun(activeSession.id, to === "any" ? (agents.find(a=>a.role==="worker" && !loadingAgents[a.id])?.id || "agent1") : to, `来自 ${currentAgent.name} 的任务：\n${task}\n\n请执行。需要命令就输出 run_shell JSON；需要联网搜索就 request_web；遇到问题可在群聊 message 求助其他 Agent；完成后输出 report JSON。`);
      return;
    }

    setInputText("");

    if (activeTab === "leader") {
      appendMessage(activeSession.id, "leader", { role: "user", kind: "chat", content: raw });
      const isWrong = /incorrect|不对|错了|错误|flag不对|答案不对|wrong|不正确/i.test(raw);
      const needsTargetAction = /flag|root|提权|shell|目录|读取|登录|telnet|ssh|ftp|smb|nmap|枚举|漏洞|利用|执行|命令|\bctf\b|靶机/i.test(raw);
      const leaderText = isWrong
        ? `用户反馈上一个答案不正确/任务结果有误。不要停止，也不要只把任务标记 blocked。请复盘原因，给出替代答案或下一步验证动作；必要时 web_search 或 delegate 给空闲 Worker 去靶机核验。\n用户原文：${raw}\n\n请按规则输出 JSON（delegate/web_search/summary/message/plan/task_update/request_install）。`
        : `用户目标：\n${raw}\n\n请按规则输出 JSON（delegate/web_search/summary/message/plan/task_update/request_install）。如果用户未指定 Agent，优先 delegate 给 any。${needsTargetAction ? "这是靶机操作/取证/找flag类任务：必须优先 delegate 给空闲 Worker 去执行命令（不要用 web_search 找 flag）。" : "遇到CTF概念题不确定答案先 web_search/派 Worker 核实，不要猜。"}不要把JSON原样作为给用户的回复内容，JSON仅用于系统执行。`;
      await startAgentRun(activeSession.id, "leader", leaderText, { silentUser: true });
      return;
    }

    appendMessage(activeSession.id, activeTab, { role: "user", kind: "chat", content: raw });
    await startAgentRun(activeSession.id, activeTab, raw, { silentUser: true });
  };

  const stopAgentOutput = (agentId: string) => {
    cancelledAgentsRef.current[agentId] = true;
    setLoadingAgents(prev => ({ ...prev, [agentId]: false }));
  };

  const deleteMessage = (idx: number) => {
    if (!activeSession) return;
    setSessions(prev => prev.map(s => {
      if (s.id !== activeSession.id) return s;
      const chats = { ...(s.chats || {}) };
      const arr = [...(chats[activeTab] || [])];
      arr.splice(idx, 1);
      chats[activeTab] = arr;
      return { ...s, chats };
    }));
  };

  const editAndResend = async (idx: number) => {
    if (!activeSession) return;
    const msg = (activeSession.chats[activeTab] || [])[idx];
    if (!msg || msg.role !== "user") return;
    const next = window.prompt("编辑消息后重发", msg.content || "");
    if (next == null) return;
    const text = next.trim();
    if (!text) return;
    // remove this and subsequent messages in this chat, then resend
    setSessions(prev => prev.map(s => {
      if (s.id !== activeSession.id) return s;
      const chats = { ...(s.chats || {}) };
      chats[activeTab] = (chats[activeTab] || []).slice(0, idx);
      return { ...s, chats };
    }));
    setInputText(text);
    setTimeout(() => { void handleSendPrefill(text); }, 0);
  };

  const handleSendPrefill = async (text: string) => {
    // minimal resend helper
    if (!activeSession) return;
    const currentAgent = agents.find(a => a.id === activeTab);
    if (!currentAgent) return;
    if (activeTab === "leader") {
      appendMessage(activeSession.id, "leader", { role: "user", kind: "chat", content: text });
      await startAgentRun(activeSession.id, "leader", `用户目标：\n${text}\n\n请按规则输出 JSON（delegate/web_search/summary/message/plan/task_update/request_install）。如果用户未指定 Agent，优先 delegate 给 any。不要把JSON原样作为给用户的回复内容，JSON仅用于系统执行。`, { silentUser: true });
    } else {
      appendMessage(activeSession.id, activeTab, { role: "user", kind: "chat", content: text });
      await startAgentRun(activeSession.id, activeTab, text, { silentUser: true });
    }
  };

  const redoLast = async () => {
    if (!activeSession) return;
    const arr = activeSession.chats[activeTab] || [];
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].role === "user" && arr[i].kind !== "tool") {
        await handleSendPrefill(arr[i].content);
        return;
      }
    }
  };

  const createNewSession = async () => {
    const existing = sessionsRef.current;
    const first = existing[0];
    const firstMsgs = first ? Object.values(first.chats || {}).flat().filter(m => m.kind !== 'tool') : [];
    const firstIsEmptyDefault = !!first && first.name.startsWith('新会话') && firstMsgs.length <= (agentsRef.current.length + 1);
    if (firstIsEmptyDefault) {
      setActiveSessionId(first.id);
      return;
    }
    const s = makeSession(`新会话`);
    const nextSessions = [s, ...sessionsRef.current];
    setSessions(nextSessions);
    setActiveSessionId(s.id);
    try { await persistConfig(agentsRef.current, nextSessions, s.id, workspaceMountRef.current, execModeRef.current, dockerNetworkRef.current); } catch (e) { console.warn("自动保存新会话失败", e); }
  };

  const requestDeleteSession = (sessionId: string) => {
    if (sessions.length <= 1) { setDialog({ type: "notice", title: "无法删除", message: "至少保留一个会话。" }); return; }
    const target = sessions.find(s => s.id === sessionId);
    if (!target) return;
    setDialog({ type: "delete-session", sessionId, name: target.name, cleanupContainer: true });
  };

  const confirmDeleteSession = async () => {
    if (!dialog || dialog.type !== "delete-session") return;
    const { sessionId, cleanupContainer } = dialog;
    setDialog(null);
    if (cleanupContainer) {
      try { await invoke("sandbox_destroy", { sessionId }); } catch (e) { console.warn("删除会话前清理容器失败", e); }
    }
    const nextSessions = sessions.filter(s => s.id !== sessionId);
    const nextActive = activeSessionId === sessionId ? (nextSessions[0]?.id || "") : activeSessionId;
    setSessions(nextSessions);
    setActiveSessionId(nextActive);
    try { await persistConfig(agents, nextSessions, nextActive, workspaceMount, execMode, dockerNetwork); } catch (e) { console.warn("删除会话后保存失败", e); }
  };

  const renameSessionById = (sessionId: string) => {
    const target = sessions.find(s => s.id === sessionId);
    if (!target) return;
    setDialog({ type: "rename-session", sessionId, value: target.name });
  };

  const addAgent = async () => {
    // 使用 Ref 获取最新状态，避免闭包陷阱
    const currentAgents = agentsRef.current;
    const currentSessions = sessionsRef.current;

    // 1. 提取现有 Agent 编号 (兼容旧版带时间戳的 ID 和纯数字)
    const existingNums = currentAgents
      .filter(a => a.role === "worker")
      .map(a => {
        const idMatch = a.id.match(/\d+/);
        const nameMatch = (a.name || "").match(/\d+/);
        if (nameMatch) return parseInt(nameMatch[0], 10);
        if (idMatch) return parseInt(idMatch[0], 10);
        return 0;
      })
      .filter(n => n > 0);

    // 2. 寻找最小的空缺编号
    let n = 1;
    while (existingNums.includes(n)) n++;

    const newId = `agent${n}`;
    const newAgent: Agent = { 
      id: newId, 
      name: `Agent ${n}`, 
      role: "worker", 
      apiKey: "", 
      baseUrl: "https://integrate.api.nvidia.com/v1", 
      model: "openai/gpt-oss-120b", 
      systemPrompt: WORKER_PROMPT 
    };

    // 3. 更新 Agents 列表
    const nextAgents = [...currentAgents, newAgent];
    
    // 4. 在所有的 Session 中初始化该 Agent 的聊天记录
    const nextSessions = currentSessions.map(session => {
      const chats = { ...(session.chats || {}) };
      chats[newId] = [{ role: "assistant", content: `我是 Agent ${n}，待命中。`, kind: "chat" as const }];
      return { ...session, chats };
    });

    // 5. 同步更新状态并持久化
    setAgents(nextAgents);
    setSessions(nextSessions);
    try { 
      await persistConfig(nextAgents, nextSessions, activeSessionId, workspaceMount, execMode, dockerNetwork); 
    } catch (e) { 
      console.warn("保存新 Agent 失败", e); 
    }
  };


  const requestDeleteAgent = (agentId: string) => {
    const target = agents.find(a => a.id === agentId);
    if (!target || target.role !== "worker") return;
    if (!window.confirm(`删除 ${target.name}？该 Agent 配置会从列表移除（历史消息保留在会话中）。`)) return;
    const nextAgents = agents.filter(a => a.id !== agentId);
    const nextSessions = sessions.map(s => ({ ...s, activeTab: s.activeTab === agentId ? "leader" : s.activeTab }));
    setAgents(nextAgents);
    setSessions(nextSessions);
    void persistConfig(nextAgents, nextSessions, activeSessionId, workspaceMount).catch(console.warn);
  };

  const openAgentMenu = (e: React.MouseEvent, agentId: string) => {
    e.preventDefault();
    e.stopPropagation();
    const agent = agents.find(a => a.id === agentId);
    if (!agent || agent.role !== "worker") return;
    setSessionMenu(null);
    setAgentMenu({ x: e.clientX, y: e.clientY, agentId });
  };

  const openSessionMenu = (e: React.MouseEvent, sessionId: string) => {
    e.preventDefault();
    e.stopPropagation();
    setAgentMenu(null);
    setSessionMenu({ x: e.clientX, y: e.clientY, sessionId });
  };


  useEffect(() => {
    const unlisten = listen("stream_chunk", (event) => {
      const payload = (event.payload || {}) as any;
      const agent_id = payload.agent_id;
      const content = payload.content || "";
      const reasoning = payload.reasoning || "";
      const done = !!payload.done;
      if (!agent_id) return;
      if (cancelledAgentsRef.current[agent_id]) {
        if (done) { cancelledAgentsRef.current[agent_id] = false; setLoadingAgents(prev => ({ ...prev, [agent_id]: false })); }
        return;
      }

      const sid = activeSessionIdRef.current;
      const streamKey = `${sid}:${agent_id}`;
      if (sid && (content || reasoning)) {
        const prevBuf = latestAgentTextRef.current[streamKey] || { content: "", reason: "" };
        latestAgentTextRef.current[streamKey] = {
          content: prevBuf.content + (content || ""),
          reason: prevBuf.reason + (reasoning || ""),
        };
        setSessions(prev => prev.map(session => {
          if (session.id !== sid) return session;
          const chats = { ...(session.chats || {}) };
          const agentChat = [...(chats[agent_id] || [])];
          if (agentChat.length === 0) return session;
          const lastMsg = { ...agentChat[agentChat.length - 1] };
          if (lastMsg.role === "assistant" && lastMsg.kind !== "tool") {
            if (reasoning) lastMsg.reason = (lastMsg.reason || "") + reasoning;
            if (content) lastMsg.content = (lastMsg.content || "") + content;
            agentChat[agentChat.length - 1] = lastMsg;
          }
          chats[agent_id] = agentChat;
          return { ...session, chats };
        }));
      }

      if (done) {
        setLoadingAgents(prev => ({ ...prev, [agent_id]: false }));
        const doneSid = activeSessionIdRef.current;
        const doneKey = `${doneSid}:${agent_id}`;
        const buf = latestAgentTextRef.current[doneKey] || { content: "", reason: "" };
        delete latestAgentTextRef.current[doneKey];
        if (doneSid) {
          const finalContent = (buf.content || "").trim();
          if (finalContent) {
            void handleCompletedAgentMessageRef.current(doneSid, agent_id, finalContent);
          } else if ((buf.reason || "").trim()) {
            updateLastAssistantMessage(doneSid, agent_id, (m) => ({ ...m, content: m.content || "（无可见回复，请重试或检查模型输出格式）" }));
            if (agent_id !== "group_chat") {
              postGroup(doneSid, agent_id, "模型返回了思考内容但没有可见回复（可能输出格式异常）。", "error");
              void handleCompletedAgentMessageRef.current(doneSid, agent_id, "");
            }
          } else {
            updateLastAssistantMessage(doneSid, agent_id, (m) => ({ ...m, content: m.content || "（无可见回复，请重试）" }));
            if (agent_id !== "group_chat") {
              postGroup(doneSid, agent_id, "模型没有返回可见回复。", "error");
              void handleCompletedAgentMessageRef.current(doneSid, agent_id, "");
            }
          }
        }
        return;
      }
    });
    return () => { unlisten.then((f) => f()); };
  }, []);

  useEffect(() => {
    const unlisten = listen("tool_log", (event) => {
      const payload = (event.payload || {}) as any;
      const agent_id = payload.agent_id;
      const session_id = payload.session_id;
      const stream = payload.stream;
      const chunk = payload.chunk || "";
      const done = !!payload.done;
      const exit_code = payload.exit_code;
      if (!agent_id || !session_id) return;
      setSessions(prev => prev.map(session => {
        if (session.id !== session_id) return session;
        const chats = { ...(session.chats || {}) };
        const agentChat = [...(chats[agent_id] || [])];
        let idx = -1;
        for (let i = agentChat.length - 1; i >= 0; i--) { if (agentChat[i].kind === "tool" && agentChat[i].streaming) { idx = i; break; } }
        if (idx === -1) {
          agentChat.push({ role: "assistant", kind: "tool", streaming: !done, content: `[sandbox:${session_id}] ${chunk}\n` });
        } else {
          const msg = { ...agentChat[idx] };
          const prefix = stream === "stderr" ? "[stderr] " : (stream === "status" ? "[status] " : "");
          msg.content = (msg.content || "") + prefix + chunk + "\n";
          if (done) { msg.streaming = false; if (typeof exit_code === "number") msg.content += `[done] exit_code=${exit_code}\n`; }
          agentChat[idx] = msg;
        }
        chats[agent_id] = agentChat;
        return { ...session, chats };
      }));

      if (done) {
        sandboxBusyRef.current = false; setSandboxBusy(false);
        setLoadingAgents(prev => ({ ...prev, [agent_id]: false }));
        const session = getSession(session_id);
        const agent = getAgent(agent_id);
        if (session && agent && agent.role === "worker") {
          const toolLogs = (session.chats[agent_id] || []).filter(m => m.kind === "tool");
          const last = toolLogs[toolLogs.length - 1]?.content || "";
          const clipped = last.length > 6000 ? last.slice(-6000) : last;
          const exitNum = typeof exit_code === "number" ? exit_code : Number(exit_code);
          const failed = Number.isFinite(exitNum) ? exitNum !== 0 : false;
          
          // 自动提取情报（只要命令成功执行，尝试后台自动捞取线索）
          if (!failed && last) {
            // 直接从工具日志的 bash -lc: 后面提取真实命令（绝不遗漏）
            let executedCmd = "";
            const cmdMatch = last.match(/bash -lc:\s*([^\n]+)/);
            if (cmdMatch) executedCmd = cmdMatch[1];
            
            const autoClues = extractCluesFromLog(executedCmd, last, agent_id);
            if (autoClues.length > 0) {
              autoClues.forEach(c => {
                if (c.title && c.detail && c.source) upsertClue(session_id, c as any);
              });
              postGroup(session_id, "system", `【系统自动提取】从工具输出中发现了 ${autoClues.length} 条新情报，已自动存入情报池。`, "notice");
            }
          }

          const failHint = failed ? buildFailureHint(last, "", execModeRef.current) : "";
          postGroup(session_id, agent_id, `命令执行完成（exit=${exit_code ?? "?"}）${failed ? "，执行失败" : "，已回传结果"}。${failed && failHint ? `\n${failHint}` : ""}`, failed ? "error" : "tool_result");
          
          // B6: 连续失败自动交接
          const failKey = `${session_id}:${agent_id}`;
          if (failed) {
            consecutiveFailuresRef.current[failKey] = (consecutiveFailuresRef.current[failKey] || 0) + 1;
          } else {
            consecutiveFailuresRef.current[failKey] = 0;
          }
          
          if (consecutiveFailuresRef.current[failKey] >= 2) {
            consecutiveFailuresRef.current[failKey] = 0; // 重置
            const others = agentsRef.current.filter(a => a.role === "worker" && a.id !== agent_id && !loadingAgentsRef.current[a.id] && a.apiKey.trim());
            // 不再交接，直接记录失败情报
            upsertClue(session_id, { title: `${agent.name} 连续命令失败`, detail: `失败日志：${clipped.slice(0, 300)}`, source: agent_id });
            postGroup(session_id, "system", `${agent.name} 连续执行失败，失败日志已记录到情报池，交由指挥官重新规划。`, "error");
            void startAgentRun(session_id, "leader", `[SYSTEM_NUDGE]\nWorker ${agent.name} 连续命令执行失败，已记录情报池。请查阅情报池，重新规划下一步。\n最近日志：${clipped}`, { silentUser: true });
            return;
          }

          let followup = failed
            ? `[TOOL_RESULT]\nexit_code=${exit_code ?? "unknown"}\nlog:\n${clipped}\n\n命令执行失败（exit=${exit_code ?? "unknown"}）。${failHint}\n请不要静默。必须输出 report JSON（或下一步 run_shell/request_web JSON），明确失败原因和下一步建议。`
            : `[TOOL_RESULT]\nexit_code=${exit_code ?? "unknown"}\nlog:\n${clipped}\n\n请分析本次执行结果：\n1. 如果发现了新的路径、账号密码、开放端口、漏洞等【重要线索】，必须且只能先输出 {"action":"clue","title":"...","detail":"..."} 将其存入情报池。\n2. 如果无新线索，或者线索已记录，请直接继续下一步（run_shell）或输出 report。`;
            
          // 拦截安装失败死循环
          const lastCmd = (session.chats[agent_id] || []).filter(m => m.kind === "tool").slice(-2)[0]?.content || "";
          if (failed && (lastCmd.includes("apt-get") || lastCmd.includes("install"))) {
            followup = `[TOOL_RESULT]\nexit_code=${exit_code ?? "unknown"}\nlog:\n${clipped}\n\n【安装严重失败】：由于沙盒非 root 权限，无法使用 apt-get 安装工具。\n【终极警告】：禁止再次申请安装该工具，也禁止再次尝试 which 或 apt-get。请立刻改用替代方案（如 python3 telnetlib/socket 或管道 nc）完成任务！`;
          }
          void startAgentRun(session_id, agent_id, followup, { silentUser: true });
        }
      }
    });
    return () => { unlisten.then((f) => f()); };
  }, []);

  const leaderName = agents.find(a => a.id === "leader")?.name || "指挥官";
  const activeAgentName = agents.find(a => a.id === activeTab)?.name || activeTab;
  const visibleMessages = currentMessages;
  const activeClues = activeSession?.clues || [];

  return (
    <div style={{ height: "100vh", display: "flex", flexDirection: "column", overflow: "hidden", background: "#1a1a1c", color: "#ececf0", boxSizing: "border-box", fontFamily: "ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif" }}>
      
      {/* 自定义 Titlebar 与窗口控制 */}
      <div data-tauri-drag-region style={{ display: "flex", justifyContent: "space-between", alignItems: "center", height: 36, background: "#1a1a1c", padding: "0 16px", WebkitUserSelect: "none", userSelect: "none", flexShrink: 0 }}>
        <div data-tauri-drag-region style={{ fontSize: 13, color: "#ececf0", fontWeight: 600, flex: 1, height: "100%", display: "flex", alignItems: "center", paddingLeft: 8, pointerEvents: "none", letterSpacing: 1 }}>CTF Agent</div>
        <div style={{ display: "flex", gap: 16 }}>
          <button onClick={() => appWindow.minimize()} style={{ background: "transparent", border: "none", color: "#9a9aa6", cursor: "pointer", fontSize: 14 }}>—</button>
          <button onClick={async () => { await appWindow.toggleMaximize(); setIsMaximized(await appWindow.isMaximized()); }} style={{ background: "transparent", border: "none", color: "#9a9aa6", cursor: "pointer", fontSize: 14 }}>{isMaximized ? "❐" : "□"}</button>
          <button onClick={() => appWindow.close()} style={{ background: "transparent", border: "none", color: "#ff5c5c", cursor: "pointer", fontSize: 14 }}>✕</button>
        </div>
      </div>

      {/* 原来的主内容，加上滚动和背景 */}
      <div style={{ flex: 1, overflow: "hidden", padding: 16, boxSizing: "border-box", background: "radial-gradient(1200px 700px at 20% -10%, #1a1a22 0%, #0a0a0c 45%, #050506 100%)" }}>
      <div style={{ display: "flex", gap: 16, alignItems: "stretch", height: "100%", minHeight: 0 }}>
        <Sidebar sessions={sessions} activeSessionId={activeSessionId} setActiveSessionId={setActiveSessionId} openSessionMenu={openSessionMenu} createNewSession={createNewSession} sandboxSessionId={sandboxSessionId} execMode={execMode} dockerNetwork={dockerNetwork} workspaceMount={workspaceMount} setIsSettingsOpen={setIsSettingsOpen}  addAgent={addAgent} />
        <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0, background: "#212124" }}>
          <div className="hide-scrollbar" style={{ display: "flex", flex: 1, minWidth: 0, gap: 20, padding: "0 20px", overflowX: "auto", whiteSpace: "nowrap", height: "100%" }}>
            {(() => {
              const leader = agents.find(a => a.id === "leader");
              const workers = agents.filter(a => a.id !== "leader").sort((a, b) => {
                const getNum = (agent: any) => {
                  const match = (agent.name || agent.id).match(/\d+/);
                  return match ? parseInt(match[0], 10) : 999;
                };
                return getNum(a) - getNum(b);
              });
              const ordered = [
                ...(leader ? [leader] : []),
                { id: "group_chat", name: "群聊", role: "worker" as const, apiKey: "", baseUrl: "", model: "" },
                { id: "info", name: "情报", role: "worker" as const, apiKey: "", baseUrl: "", model: "" },
                ...workers,
              ];
              return ordered.map((a: any) => {
                const isLoading = !!loadingAgents[a.id];
                const isActive = activeTab === a.id;
                return (
                  <button key={a.id}
                    onClick={() => setActiveTab(a.id)}
                    onContextMenu={(e) => { if (a.id !== "group_chat" && a.id !== "leader") openAgentMenu(e, a.id); }}
                    style={{
                      background: "transparent",
                      border: "none",
                      borderBottom: isActive ? "2px solid #4d6bfe" : "2px solid transparent",
                      color: isActive ? "#4d6bfe" : (isLoading ? "#80e0a0" : "#8a8a95"),
                      padding: "0 4px",
                      height: "100%",
                      cursor: "pointer",
                      fontSize: 14,
                      fontWeight: isActive ? 600 : 400,
                      display: "flex",
                      alignItems: "center",
                      gap: 6,
                      transition: "all 0.2s",
                      outline: "none",
                      flexShrink: 0
                    }}>
                    {a.id === "leader" ? "指挥官" : a.name}
                    {isLoading && <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#80e0a0", animation: "pulse 1.5s infinite" }} />}
                  </button>
                );
              });
            })()}
            
          </div>

          <div style={{ marginBottom: 10, padding: 10, borderRadius: 10, background: "rgba(255,255,255,0.03)", border: "1px solid rgba(255,255,255,0.06)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginBottom: 6 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>任务清单（可派单/领取/监督）</div>
              <div style={{ fontSize: 11, color: "#9a9aa6" }}>指挥官负责规划与监督；Agent 可协作执行</div>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {(activeSession?.tasks || []).filter(t => t.status !== "done").slice(0, 10).map(t => (
                <div key={t.id} style={{ fontSize: 11, padding: "4px 8px", borderRadius: 999, border: "1px solid rgba(255,255,255,0.08)", background: t.status === "in_progress" ? "rgba(120,180,255,0.12)" : t.status === "blocked" ? "rgba(255,120,120,0.12)" : "rgba(255,255,255,0.04)", color: "#d8d8df", display: "flex", alignItems: "center", gap: 6 }}>
                  <span>[{t.status}] {t.title}{t.assignee ? ` @${displayName(t.assignee)}` : ""}</span>
                  <button 
                    onClick={(e) => { 
                      e.stopPropagation(); 
                      updateTasks(activeSession.id, (ts) => ts.filter(x => x.id !== t.id)); 
                    }} 
                    style={{ background: "transparent", border: "none", color: "#ff6b6b", cursor: "pointer", padding: 0, fontSize: 14, lineHeight: 1, marginLeft: "4px" }}
                    title="清理该任务"
                  >
                    ✕
                  </button>
                </div>
              ))}
              {!((activeSession?.tasks || []).filter(t => t.status !== "done").length) && <div style={{ fontSize: 12, color: "#9a9aa6" }}>暂无进行中任务。可输入 <code>/plan 目标...</code> 让指挥官生成任务清单。</div>}
            </div>
          </div>

          {activeTab === "info" ? (
            <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: 12, borderRadius: 12, background: "rgba(0,0,0,0.28)", border: "1px solid rgba(255,255,255,0.06)", display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 13, color: "#a8a8b3" }}>
                <b>情报共享池</b>：这里汇总了所有 Agent 在任务中发现的线索（端口、目录、漏洞、凭据等），执行前请先查阅，避免重复劳动。
              </div>
              {activeClues.length === 0 ? (
                <div style={{ fontSize: 13, color: "#9a9aa6", textAlign: "center", padding: 20, background: "rgba(255,255,255,0.03)", borderRadius: 8 }}>
                  暂无收集到的线索。Agent 在任务执行中提取的信息会实时显示在这里。
                </div>
              ) : (
                activeClues.map(clue => (
                  <div key={clue.id} style={{ padding: 12, borderRadius: 8, background: "rgba(120,180,255,0.06)", border: "1px solid rgba(120,180,255,0.15)" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
                      <div style={{ fontWeight: 600, color: "#e0e0ff" }}>{clue.title}</div>
                      <div style={{ fontSize: 11, color: "#9a9aa6" }}>{new Date(clue.createdAt).toLocaleTimeString()} | 来源: {displayName(clue.source)}</div>
                    </div>
                    <pre style={{ margin: 0, whiteSpace: "pre-wrap", fontSize: 12, color: "#c0c0d0", fontFamily: "monospace" }}>{clue.detail}</pre>
                  </div>
                ))
              )}
            </div>
          ) : (
            <MessageList 
              activeTab={activeTab} activeSession={activeSession} messages={visibleMessages}
              activeAgentName={activeAgentName} copiedKey={copiedKey} openReasonKeys={openReasonKeys}
              copyText={copyText} toggleReason={toggleReason} deleteMessage={deleteMessage}
              editAndResend={editAndResend} approvePendingDelete={approvePendingDelete}
              rejectPendingDelete={rejectPendingDelete}
              approvePendingInstall={approvePendingInstall}
              manualSaveClue={manualSaveClue}
              rejectPendingInstall={rejectPendingInstall} sandboxBusy={sandboxBusy}
              displayName={displayName} reasonKey={reasonKey}
            />
          )}
          <div style={{ marginTop: 12, display: "flex", gap: 8, alignItems: "center" }}>
            <textarea
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void handleSend(); } }}
              placeholder={activeTab === "group_chat" ? "群聊为协作记录区（只读）。请在指挥官或 Agent 页输入。" : activeTab === "info" ? "在此输入外部情报或手动补充的线索，回车即可存入情报池..." : (activeTab === "leader" ? "输入目标给总指挥官...（/plan 生成任务清单，/tools 查看工具）" : "输入任务或 /run <命令> ...")}
              disabled={activeTab === "group_chat" || isCurrentLoading || sandboxBusy}
              style={{ ...inputStyle, flex: 1, minHeight: 54, resize: "vertical" }}
            />
            {isCurrentLoading ? (
              <button style={{ ...btnStyle, background: "rgba(255,120,120,0.18)" }} onClick={() => stopAgentOutput(activeTab)}>停止</button>
            ) : (
              <button style={{ ...btnStyle, background: "rgba(120,180,255,0.18)" }} onClick={() => void handleSend()} disabled={activeTab === "group_chat" || sandboxBusy || !inputText.trim()}>发送</button>
            )}
          </div>
          <div style={{ marginTop: 8, fontSize: 12, color: "#9a9aa6" }}>
            提示：`/run &lt;命令&gt;` 执行沙盒命令；`/tools` 查看工具；`/plan &lt;目标&gt;` 让指挥官生成任务清单；`/tasks` 查看任务；`/compact` 手动压缩上下文。删除命令会先弹确认。
          </div>
        </div>
      </div>

      {sessionMenu && (
        <div style={{ position: "fixed", top: sessionMenu.y, left: sessionMenu.x, ...cardStyle, padding: 6, zIndex: 50, minWidth: 140 }} onClick={(e) => e.stopPropagation()}>
          <button style={{ ...btnStyle, width: "100%", textAlign: "left", marginBottom: 6 }} onClick={() => { const id = sessionMenu.sessionId; setSessionMenu(null); renameSessionById(id); }}>重命名会话</button>
          <button style={{ ...btnStyle, width: "100%", textAlign: "left", background: "rgba(255,90,90,0.12)" }} onClick={() => { const id = sessionMenu.sessionId; setSessionMenu(null); requestDeleteSession(id); }}>删除会话</button>
        </div>
      )}

      {agentMenu && (
        <div style={{ position: "fixed", top: agentMenu.y, left: agentMenu.x, ...cardStyle, padding: 6, zIndex: 50, minWidth: 160 }} onClick={(e) => e.stopPropagation()}>
          <button style={{ ...btnStyle, width: "100%", textAlign: "left", marginBottom: 6 }} onClick={() => { const id = agentMenu.agentId; const a = agents.find(x=>x.id===id); setAgentMenu(null); if (a) setDialog({ type: "rename-agent", agentId: id, value: a.name }); }}>重命名 Agent</button>
          <button style={{ ...btnStyle, width: "100%", textAlign: "left", background: "rgba(255,90,90,0.12)" }} onClick={() => { const id = agentMenu.agentId; setAgentMenu(null); requestDeleteAgent(id); }}>删除 Agent</button>
        </div>
      )}

      <DialogBox dialog={dialog} setDialog={setDialog} sessions={sessions} setSessions={setSessions} agents={agents} setAgents={setAgents} activeSessionId={activeSessionId} workspaceMount={workspaceMount} execMode={execMode} dockerNetwork={dockerNetwork} persistConfig={persistConfig} confirmDeleteSession={confirmDeleteSession} />
      <SettingsModal isSettingsOpen={isSettingsOpen} setIsSettingsOpen={setIsSettingsOpen} agents={agents} setAgents={setAgents} execMode={execMode} setExecMode={setExecMode} dockerNetwork={dockerNetwork} setDockerNetwork={setDockerNetwork} workspaceMount={workspaceMount} setWorkspaceMount={setWorkspaceMount} handleSaveConfig={handleSaveConfig} />
      </div>
    </div>
  );
}

export default App;
