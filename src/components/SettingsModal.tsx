import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ensureLessonsLoaded, loadPendingLessons, rejectPendingLessons, confirmPendingLessons, type Lesson } from "../utils/lessons";
import type { Agent, ExecMode, DockerNetwork, WorkspaceMount } from "../types";
import { LEADER_PROMPT, WORKER_PROMPT } from "../prompts";
import { cardStyle, btnStyle, inputStyle } from "../styles";
import { splitKeys } from "../utils/keyPool";
import {
  PROVIDER_PRESETS,
  providerForBaseUrl,
  modelBelongsToProvider,
  keyProviderWarning,
  modelRetirementWarning,
  retiredModelInfo,
  MODEL_ROLE_HINT,
  resolveBackupKey,
  type ProviderPreset,
} from "../utils/providers";

const chipStyle = { ...btnStyle, padding: "3px 8px", fontSize: 11, lineHeight: 1.2 };
const hintStyle = { fontSize: 11, color: "#8f8f9a", lineHeight: 1.5 };

type Props = {
  isSettingsOpen: boolean;
  setIsSettingsOpen: (v: boolean) => void;
  agents: Agent[];
  setAgents: React.Dispatch<React.SetStateAction<Agent[]>>;
  execMode: ExecMode;
  setExecMode: (m: ExecMode) => void;
  dockerNetwork: DockerNetwork;
  setDockerNetwork: (n: DockerNetwork) => void;
  workspaceMount: WorkspaceMount;
  setWorkspaceMount: React.Dispatch<React.SetStateAction<WorkspaceMount>>;
  backupKeys: string[];
  setBackupKeys: React.Dispatch<React.SetStateAction<string[]>>;
  allowUnsandboxed: boolean;
  setAllowUnsandboxed: React.Dispatch<React.SetStateAction<boolean>>;
  handleSaveConfig: () => Promise<void>;
};

export default function SettingsModal(props: Props) {
  const { isSettingsOpen, setIsSettingsOpen, agents, setAgents, execMode, setExecMode, dockerNetwork, setDockerNetwork, workspaceMount, setWorkspaceMount, backupKeys, setBackupKeys, allowUnsandboxed, setAllowUnsandboxed, handleSaveConfig } = props;
  const [customModelIds, setCustomModelIds] = useState<Record<string, boolean>>({});
  const [testingModels, setTestingModels] = useState<Record<string, boolean>>({});
  const [availableModels, setAvailableModels] = useState<Record<string, string[]>>({});
  const [lessons, setLessons] = useState<Lesson[]>([]);
  const [pendingLessons, setPendingLessons] = useState<Lesson[]>([]);
  const [selectedPendingIds, setSelectedPendingIds] = useState<Set<string>>(new Set());
  useEffect(() => {
    if (!isSettingsOpen) return;
    void ensureLessonsLoaded().then(setLessons);
  setPendingLessons(loadPendingLessons());
  setSelectedPendingIds(new Set());
  }, [isSettingsOpen]);
  if (!isSettingsOpen) return null;

  const handleExecModeChange = (next: ExecMode) => {
    if (next === "docker") { setExecMode(next); return; }
    if (!allowUnsandboxed) {
      const ok = window.confirm(
        "警告：wsl / windows 模式不是沙箱。\n\n命令会以你的用户权限直接在真实宿主机执行：\n- WSL 默认可读写 /mnt/c（Windows 用户目录）\n- 可通过 interop 调用 powershell.exe / cmd.exe\n- LLM 幻觉或被提示注入时可能误删/外泄文件\n\n仍要启用吗？"
      );
      if (!ok) return;
      setAllowUnsandboxed(true);
    }
    setExecMode(next);
  };

  const testModels = async (agent: Agent) => {
    const keys = splitKeys(agent.apiKey);
    if (!keys.length) {
      alert("请先填写 API Key");
      return;
    }
    setTestingModels(prev => ({ ...prev, [agent.id]: true }));
    setAvailableModels(prev => ({ ...prev, [agent.id]: [] }));
    
    const provider = providerForBaseUrl(agent.baseUrl);
    const toTest = Array.from(new Set([...provider.models, agent.model])).filter(Boolean);
    
    // 并发测试单个模型，强制 5 秒超时（防止个别废弃模型卡死）
    const testOne = async (m: string) => {
      const timeoutPromise = new Promise<boolean>((resolve) => {
        setTimeout(() => resolve(false), 5000);
      });
      
      const invokePromise = invoke("summarize_text", {
        agentId: agent.id,
        sessionId: "test",
        apiKey: keys[0],
        baseUrl: agent.baseUrl,
        model: m,
        messages: [{ role: "user", content: "hi" }],
        maxTokens: 1,
      }).then(() => true).catch(() => false);

      const ok = await Promise.race([invokePromise, timeoutPromise]);
      return { model: m, ok };
    };
    
    // 并发请求
    const results = await Promise.all(toTest.map(m => testOne(m)));
    const working = results.filter(r => r.ok).map(r => r.model);
    
    setAvailableModels(prev => ({ ...prev, [agent.id]: working }));
    if (working.length > 0 && !working.includes(agent.model)) {
      updateAgentField(agent.id, "model", working[0]);
    }
    if (working.length === 0) {
      alert("没有任何模型可用（或网络超时），请检查 API Key 或网络。");
    }
    setTestingModels(prev => ({ ...prev, [agent.id]: false }));
  };

  const updateAgentField = (id: string, field: keyof Agent, value: string) => {
    setAgents(prev => prev.map(a => (a.id === id ? { ...a, [field]: value } : a)));
  };

  // Base URL 变化时动态切换供应商：只有“旧模型明确属于旧供应商、且不属于新供应商”时才自动换模型，
  // 用户自己填的自定义模型名不会被覆盖。
  const handleBaseUrlChange = (agent: Agent, value: string) => {
    const prevProvider = providerForBaseUrl(agent.baseUrl);
    const nextProvider = providerForBaseUrl(value);
    setAgents(prev => prev.map(a => {
      if (a.id !== agent.id) return a;
      let model = a.model;
      if (nextProvider.known && nextProvider.defaultModel && nextProvider.id !== prevProvider.id) {
        const fitsNext = modelBelongsToProvider(model, nextProvider);
        const fitsPrev = prevProvider.known && modelBelongsToProvider(model, prevProvider);
        if (!model.trim() || (fitsPrev && !fitsNext)) model = nextProvider.defaultModel;
      }
      return { ...a, baseUrl: value, model };
    }));
  };

  // 点击供应商按钮属于明确选择：Base URL 和推荐模型一起切换。
  const applyProvider = (agent: Agent, provider: ProviderPreset) => {
    setAgents(prev => prev.map(a => {
      if (a.id !== agent.id) return a;
      const model = modelBelongsToProvider(a.model, provider) ? a.model : provider.defaultModel;
      return { ...a, baseUrl: provider.baseUrl, model };
    }));
  };

  const uniqueAgents = (Array.from(new Map(agents.map((a: any) => [a.id, a])).values()) as Agent[]).sort((a, b) => {
    if (a.role !== b.role) return a.role === "leader" ? -1 : 1;
    return String(a.name || "").localeCompare(String(b.name || ""), undefined, { numeric: true, sensitivity: "base" });
  });

  return (
    <>
      <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 70 }} onClick={() => setIsSettingsOpen(false)}>
        <div style={{ width: 900, maxWidth: "calc(100vw - 32px)", maxHeight: "calc(100vh - 32px)", overflowY: "auto", ...cardStyle, padding: 18 }} onClick={(e) => e.stopPropagation()}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
            <div>
              <div style={{ fontSize: 20, fontWeight: 700 }}>设置</div>
              <div style={{ fontSize: 12, color: "#a8a8b3", marginTop: 4 }}>API Key 明文显示（本地自用）。供应商 / 模型推荐 / Key 校验均由 Base URL 实时推导，不需要改配置文件。</div>
            </div>
            <button style={btnStyle} onClick={() => setIsSettingsOpen(false)}>关闭</button>
          </div>

          <div style={{ ...cardStyle, padding: 14, marginBottom: 14, background: "rgba(255,255,255,0.03)" }}>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>🧠 经验库（{lessons.length} 条，仅复盘沉淀，只读）</div>
            {lessons.length === 0
              ? <div style={hintStyle}>暂无经验，完成任务并触发复盘后会出现。</div>
              : <ul style={{ maxHeight: 220, overflowY: "auto", paddingLeft: 18, fontSize: 12, lineHeight: 1.6, margin: 0 }}>
                  {[...lessons].reverse().map((l) => (
                    <li key={l.id} style={{ marginBottom: 6 }}>
                      <b>[{l.category}]</b> {l.lesson}
                      {l.whenToUse ? `（适用：${l.whenToUse}）` : ""}
                      {l.reusablePattern ? `｜模式：${l.reusablePattern}` : ""}
                    </li>
                  ))}
                </ul>}
          </div>

          <div style={{ ...cardStyle, padding: 14, marginBottom: 14, background: "rgba(255,255,255,0.03)" }}>
            {pendingLessons.length > 0 && (
              <div style={{ ...cardStyle, padding: 14, marginBottom: 14, background: "rgba(255,170,60,0.08)", border: "1px solid rgba(255,170,60,0.35)" }}>
                <div style={{ fontWeight: 600, marginBottom: 6, color: "#ffb95a" }}>
                  ⚠️ 待确认经验（{pendingLessons.length} 条，未经人工审核不注入上下文）
                </div>
                <div style={{ fontSize: 11, color: "#a8a8b3", marginBottom: 8, lineHeight: 1.5 }}>
                  新增经验需在此确认后才写入持久化库并参与检索；拒绝的条目从 pending 移除。
                </div>
                <ul style={{ maxHeight: 220, overflowY: "auto", paddingLeft: 0, listStyle: "none", fontSize: 12, lineHeight: 1.6, margin: 0 }}>
                  {pendingLessons.map((l) => (
                    <li key={l.id} style={{ marginBottom: 6, display: "flex", gap: 6, alignItems: "flex-start" }}>
                      <input type="checkbox"
                        checked={selectedPendingIds.has(l.id)}
                        onChange={(ev) => {
                          const next = new Set(selectedPendingIds);
                          if (ev.target.checked) next.add(l.id); else next.delete(l.id);
                          setSelectedPendingIds(next);
                        }}
                        style={{ marginTop: 3 }} />
                      <span><b>[{l.category}]</b> {l.lesson}
                        {l.whenToUse ? `（适用：${l.whenToUse}）` : ""}
                        {l.reusablePattern ? `｜模式：${l.reusablePattern}` : ""}
                      </span>
                    </li>
                  ))}
                </ul>
                <div style={{ display: "flex", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                  <button style={{ ...btnStyle, padding: "3px 10px", fontSize: 11 }}
                    onClick={async () => {
                      const ids = Array.from(selectedPendingIds);
                      if (!ids.length) return;
                      await confirmPendingLessons(ids);
                      setPendingLessons(loadPendingLessons());
                      setSelectedPendingIds(new Set());
                      const fresh = await ensureLessonsLoaded();
                      setLessons([...fresh]);
                    }}
                    disabled={selectedPendingIds.size === 0}>
                    确认选中（{selectedPendingIds.size}）
                  </button>
                  <button style={{ ...btnStyle, padding: "3px 10px", fontSize: 11, background: "rgba(120,220,150,0.18)" }}
                    onClick={async () => {
                      await confirmPendingLessons(pendingLessons.map((l) => l.id));
                      setPendingLessons(loadPendingLessons());
                      setSelectedPendingIds(new Set());
                      const fresh = await ensureLessonsLoaded();
                      setLessons([...fresh]);
                    }}>
                    全部确认（{pendingLessons.length}）
                  </button>
                  <button style={{ ...btnStyle, padding: "3px 10px", fontSize: 11, color: "#ff8a8a" }}
                    onClick={() => {
                      const ids = selectedPendingIds.size ? Array.from(selectedPendingIds) : pendingLessons.map((l) => l.id);
                      if (!ids.length) return;
                      rejectPendingLessons(ids);
                      setPendingLessons(loadPendingLessons());
                      setSelectedPendingIds(new Set());
                    }}>
                    {selectedPendingIds.size ? `拒绝选中（${selectedPendingIds.size}）` : "全部拒绝"}
                  </button>
                </div>
              </div>
            )}
            <div style={{ fontWeight: 600, marginBottom: 8 }}>执行环境 / 沙盒模式</div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div>
                <label style={{ fontSize: 12, color: "#a8a8b3" }}>命令执行模式</label>
                <select style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginTop: 4 }} value={execMode} onChange={(e) => handleExecModeChange(e.target.value as ExecMode)}>
                  <option value="docker">docker（容器沙盒，默认隔离）</option>
                  <option value="wsl">wsl（直接用 WSL Linux 环境）</option>
                  <option value="windows">windows（PowerShell）</option>
                </select>
              </div>
              <div>
                <label style={{ fontSize: 12, color: "#a8a8b3" }}>Docker 网络模式（仅 docker 模式）</label>
                <select style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginTop: 4 }} value={dockerNetwork} onChange={(e) => setDockerNetwork(e.target.value as DockerNetwork)} disabled={execMode !== "docker"}>
                  <option value="bridge">bridge（默认）</option>
                  <option value="host">host（更容易继承宿主机/VPN 路由，Linux 下）</option>
                </select>
              </div>
            </div>
            <div style={{ fontSize: 12, color: execMode === "docker" ? "#9a9aa6" : "#ff8a8a", marginTop: 8, lineHeight: 1.6 }}>
              默认使用 <b>docker</b> 容器隔离。<b>wsl / windows 不是沙箱</b>：命令以你的用户权限直接在宿主机执行，WSL 默认可读写 /mnt/c，并可调用 Windows 程序。<br />
              仅在明确知悉风险时切换（会二次确认）。Docker Desktop 的网络与宿主机 VPN 路由不一定互通，必要时用 <b>docker + host</b>。
            </div>
          </div>

          <div style={{ ...cardStyle, padding: 14, marginBottom: 14, background: "rgba(255,255,255,0.03)" }}>
            <div style={{ fontWeight: 600, marginBottom: 8 }}>共享工作目录（所有 Agent / 所有会话可见）</div>
            <label style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
              <input type="checkbox" checked={workspaceMount.enabled} onChange={(e) => setWorkspaceMount({ ...workspaceMount, enabled: e.target.checked })} />
              启用宿主机目录挂载到沙盒 /work（docker 模式）
            </label>
            <input style={{ ...inputStyle, width: "100%", boxSizing: "border-box" }} value={workspaceMount.hostPath} onChange={(e) => setWorkspaceMount({ ...workspaceMount, hostPath: e.target.value })} placeholder="/home/keane/ctf-shared-workspace" />
            <div style={{ fontSize: 12, color: "#9a9aa6", marginTop: 8 }}>说明：docker 模式下同一会话共享同一个容器与 /work；wsl/windows 模式不会自动挂载这个目录。</div>
          </div>

          <div style={{ ...cardStyle, padding: 14, marginBottom: 14, background: "rgba(255,255,255,0.03)" }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
              <div style={{ fontWeight: 600 }}>备用 API Key 池（额度用尽时自动接替）</div>
              <div style={hintStyle}>{backupKeys.filter((k) => k.trim()).length} 个待用</div>
            </div>
            <textarea
              style={{ ...inputStyle, width: "100%", boxSizing: "border-box", minHeight: 96, resize: "vertical", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}
              value={backupKeys.join("\n")}
              onChange={(e) => setBackupKeys(e.target.value.split("\n"))}
              placeholder={[
                "nvapi-xxxxxxxx（自动识别 NVIDIA）",
                "gsk_xxxxxxxx（自动识别 Groq）",
                "sk-or-xxxxxxxx（自动识别 OpenRouter）",
                "sk-xxxxxxxx|https://api.deepseek.com/v1|deepseek-chat",
              ].join("\n")}
            />
            <div style={{ ...hintStyle, marginTop: 8 }}>
              规则：某个 Agent 的模型确认额度用完时，按从上到下的顺序取第一个可用 Key，<b>自动替换该 Agent 的 API Key / Base URL / Model</b> 后继续重试；用掉的 Key 会从池中移除。
              如果池为空，会在对应 Agent 窗口明确报告“额度已用完”。
            </div>
            <div style={{ ...hintStyle, marginTop: 4 }}>
              nvapi- / gsk_ / sk-or- 前缀可自动推导供应商；sk- 这类通用前缀无法区分供应商，请写成 <code>key|BaseURL|Model</code>。
            </div>
            {backupKeys.some((k) => k.trim()) && (
              <div style={{ display: "grid", gap: 4, marginTop: 8 }}>
                {backupKeys.map((line, i) => {
                  if (!line.trim()) return null;
                  const resolved = resolveBackupKey(line);
                  return (
                    <div key={i} style={{ fontSize: 11, lineHeight: 1.5, color: resolved.ok ? "#7fd1a8" : "#ffb95a" }}>
                      第 {i + 1} 个：{resolved.ok
                        ? `识别为 ${resolved.providerLabel} · ${resolved.baseUrl} · ${resolved.model}`
                        : `不可用：${resolved.error}`}
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
            {uniqueAgents.map((agent) => {
              const provider = providerForBaseUrl(agent.baseUrl);
              const keys = splitKeys(agent.apiKey);
              const warning = keyProviderWarning(agent.baseUrl, keys);
              const retired = retiredModelInfo(agent.model, provider);
              const retiredWarning = modelRetirementWarning(agent.model, provider);
              const showCustomModel = !!customModelIds[agent.id] || provider.models.length === 0;
              const tested = availableModels[agent.id] || [];
  const baseList = tested.length > 0 ? tested : (Array.isArray(provider.models.includes(agent.model) || !agent.model ? provider.models : [agent.model, ...provider.models]) ? provider.models.includes(agent.model) || !agent.model ? provider.models : [agent.model, ...provider.models] : []);
  const modelOptions = Array.from(new Set([...baseList, agent.model])).filter(Boolean);
              return (
                <div key={agent.id} style={{ ...cardStyle, padding: 14, background: "rgba(255,255,255,0.03)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                    <div style={{ fontWeight: 700 }}>{agent.name}</div>
                    <div style={{ fontSize: 12, color: "#a8a8b3" }}>{agent.role === "leader" ? "指挥官（可联网搜索/规划监督）" : "Worker（无外网/执行）"}</div>
                  </div>

                  <label style={{ fontSize: 12, color: "#a8a8b3" }}>显示名称</label>
                  <input style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 8 }} value={agent.name} onChange={(e) => updateAgentField(agent.id, "name", e.target.value)} />

                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                    <label style={{ fontSize: 12, color: "#a8a8b3" }}>Base URL</label>
                    <span style={{ ...hintStyle, color: provider.known ? "#7fd1a8" : "#a8a8b3" }}>
                      识别为：{provider.label}{provider.known ? ` · 建议 Key 前缀 ${provider.keyPrefixes.join(" / ") || "无"}` : ""}
                    </span>
                  </div>
                  <input
                    style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 6 }}
                    value={agent.baseUrl}
                    onChange={(e) => handleBaseUrlChange(agent, e.target.value)}
                    placeholder="https://api.groq.com/openai/v1"
                  />
                  <select
                    style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 8 }}
                    value={PROVIDER_PRESETS.find(p => p.id === provider.id)?.id || ""}
                    onChange={(e) => {
                      const p = PROVIDER_PRESETS.find(x => x.id === e.target.value);
                      if (p) applyProvider(agent, p);
                    }}
                    title="选择供应商预设"
                  >
                    {!PROVIDER_PRESETS.some(p => p.id === provider.id) && (
                      <option value="">自定义 / 当前配置不匹配预设</option>
                    )}
                    {PROVIDER_PRESETS.map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>

                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                    <label style={{ fontSize: 12, color: "#a8a8b3" }}>Model（点击下拉选择）</label>
                    <button style={{ ...btnStyle, padding: "2px 8px", fontSize: 11 }} onClick={() => setCustomModelIds(prev => ({ ...prev, [agent.id]: !prev[agent.id] }))}>
                      {showCustomModel ? "用列表" : "自定义"}
                    </button>
                  </div>
                  {showCustomModel ? (
                    <input
                      style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 4 }}
                      value={agent.model}
                      onChange={(e) => updateAgentField(agent.id, "model", e.target.value)}
                      placeholder={provider.defaultModel || "你的服务商支持的模型 ID"}
                    />
                  ) : (
                    <select
                      style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 4 }}
                      value={agent.model}
                      onChange={(e) => updateAgentField(agent.id, "model", e.target.value)}
                    >
                      {modelOptions.map((m) => <option key={m} value={m}>{m}</option>)}
                    </select>
                  )}
                  <div style={{ ...hintStyle, marginBottom: 6 }}>{MODEL_ROLE_HINT[agent.role]}</div>
                  {retiredWarning && (
                    <div style={{ fontSize: 11, color: "#ff7b72", lineHeight: 1.5, marginBottom: 6 }}>
                      {retiredWarning}
                      <button
                        style={{ ...btnStyle, marginLeft: 8, padding: "2px 8px", fontSize: 11 }}
                        onClick={() => updateAgentField(agent.id, "model", retired?.replacement || provider.defaultModel || agent.model)}
                      >
                        切换到推荐模型
                      </button>
                    </div>
                  )}
                  {provider.known && provider.models.length > 0 && (
                  <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10, alignItems: "center" }}>
                    <button
                      style={{ ...chipStyle, background: "#333", color: "#fff", border: "1px solid #555", cursor: testingModels[agent.id] ? "not-allowed" : "pointer", opacity: testingModels[agent.id] ? 0.5 : 1 }}
                      onClick={() => testModels(agent)}
                      disabled={testingModels[agent.id]}
                    >
                      {testingModels[agent.id] ? "⏳ 正在测试..." : "🔍 测试可用模型"}
                    </button>
                    {availableModels[agent.id]?.length > 0 && (
                      <span style={{ ...hintStyle, color: "#4caf50" }}>✅ 已发现 {availableModels[agent.id].length} 个可用模型</span>
                    )}
                  </div>
                  )}

                  <label style={{ fontSize: 12, color: "#a8a8b3" }}>API Key（明文，可填多个，每行一个）</label>
                  <textarea
                    style={{ ...inputStyle, width: "100%", boxSizing: "border-box", minHeight: 64, resize: "vertical", marginBottom: 4 }}
                    value={agent.apiKey}
                    onChange={(e) => updateAgentField(agent.id, "apiKey", e.target.value)}
                    placeholder={provider.keyHint || "每行一个 Key（同一 Agent 内自动轮转，不同 Agent 互不共享）"}
                  />
                  <div style={{ ...hintStyle, marginBottom: 8 }}>
                    已识别 {keys.length} 个 Key · 该 Agent 只使用自己的 Key，不会与其他 Agent 混用
                  </div>
                  {keys.length === 1 && (
                    <div style={{ fontSize: 11, color: "#ffb95a", lineHeight: 1.5, marginBottom: 8, padding: "6px 10px", background: "rgba(255,170,60,0.1)", border: "1px solid rgba(255,170,60,0.3)", borderRadius: 4 }}>
                      ⚠️ 该 Agent 只有 1 个 Key，频繁出现“等待/交接”是必然现象。建议每个长期工作的 Worker 至少配置 2 个同供应商 Key。
                    </div>
                  )}
                  {warning && (
                    <div style={{ fontSize: 11, color: warning.startsWith("ℹ️") ? "#8fbfe8" : "#ffb95a", lineHeight: 1.5, marginBottom: 8 }}>{warning}</div>
                  )}

                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                    <label style={{ fontSize: 12, color: "#a8a8b3" }}>System Prompt</label>
                    <button style={{ ...btnStyle, padding: "2px 8px", fontSize: 11 }} onClick={() => updateAgentField(agent.id, "systemPrompt", agent.role === "leader" ? LEADER_PROMPT : WORKER_PROMPT)}>填充默认</button>
                  </div>
                  <textarea style={{ ...inputStyle, width: "100%", boxSizing: "border-box", minHeight: 140, resize: "vertical", marginTop: 4 }} value={agent.systemPrompt || ""} onChange={(e) => updateAgentField(agent.id, "systemPrompt", e.target.value)} placeholder={agent.role === "leader" ? "建议填充默认指挥官提示词（点“填充默认”）" : "建议填充默认 Worker 提示词（点“填充默认”）"} />
                </div>
              );
            })}
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 14 }}>
            <button style={btnStyle} onClick={() => setIsSettingsOpen(false)}>取消</button>
            <button style={{ ...btnStyle, background: "rgba(120,180,255,0.18)" }} onClick={() => void handleSaveConfig()}>保存配置</button>
          </div>
        </div>
      </div>
    </>
  );
}
