import type { Agent, ExecMode, DockerNetwork, WorkspaceMount } from "../types";
import { LEADER_PROMPT, WORKER_PROMPT } from "../prompts";
import { cardStyle, btnStyle, inputStyle } from "../styles";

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
  handleSaveConfig: () => Promise<void>;
};

export default function SettingsModal(props: Props) {
  const { isSettingsOpen, setIsSettingsOpen, agents, setAgents, execMode, setExecMode, dockerNetwork, setDockerNetwork, workspaceMount, setWorkspaceMount, handleSaveConfig } = props;
  if (!isSettingsOpen) return null;
  const updateAgentField = (id: string, field: keyof Agent, value: string) => {
    setAgents(prev => prev.map(a => (a.id === id ? { ...a, [field]: value } : a)));
  };
  const uniqueAgents = Array.from(new Map(agents.map((a: any) => [a.id, a])).values()) as Agent[];
  return (
    <>
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.6)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 70 }} onClick={() => setIsSettingsOpen(false)}>
          <div style={{ width: 860, maxWidth: "calc(100vw - 32px)", maxHeight: "calc(100vh - 32px)", overflowY: "auto", ...cardStyle, padding: 18 }} onClick={(e) => e.stopPropagation()}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 14 }}>
              <div>
                <div style={{ fontSize: 20, fontWeight: 700 }}>设置</div>
                <div style={{ fontSize: 12, color: "#a8a8b3", marginTop: 4 }}>API Key 明文显示（本地自用）。配置会持久化保存。</div>
              </div>
              <button style={btnStyle} onClick={() => setIsSettingsOpen(false)}>关闭</button>
            </div>

            <div style={{ ...cardStyle, padding: 14, marginBottom: 14, background: "rgba(255,255,255,0.03)" }}>
              <div style={{ fontWeight: 600, marginBottom: 8 }}>执行环境 / 沙盒模式</div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div>
                  <label style={{ fontSize: 12, color: "#a8a8b3" }}>命令执行模式</label>
                  <select style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginTop: 4 }} value={execMode} onChange={(e) => setExecMode(e.target.value as ExecMode)}>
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
              <div style={{ fontSize: 12, color: "#9a9aa6", marginTop: 8, lineHeight: 1.6 }}>
                建议：你的 CTF 工具主要在 WSL，且 HTB VPN 在宿主机 OpenVPN Connect 时，可优先试 <b>wsl</b> 模式；若必须用容器再试 <b>docker + host</b>。<br/>
                注意：Windows 上 Docker Desktop 的网络与宿主机 VPN 路由不一定互通；不同模式的工具可见性也不同。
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

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
              {uniqueAgents.map((agent) => (
                <div key={agent.id} style={{ ...cardStyle, padding: 14, background: "rgba(255,255,255,0.03)" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}>
                    <div style={{ fontWeight: 700 }}>{agent.name}</div>
                    <div style={{ fontSize: 12, color: "#a8a8b3" }}>{agent.role === "leader" ? "指挥官（可联网搜索/规划监督）" : "Worker（无外网/执行）"}</div>
                  </div>
                  <label style={{ fontSize: 12, color: "#a8a8b3" }}>显示名称</label>
                  <input style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 8 }} value={agent.name} onChange={(e) => updateAgentField(agent.id, "name", e.target.value)} />
                  <label style={{ fontSize: 12, color: "#a8a8b3" }}>Base URL</label>
                  <input style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 8 }} value={agent.baseUrl} onChange={(e) => updateAgentField(agent.id, "baseUrl", e.target.value)} />
                  <label style={{ fontSize: 12, color: "#a8a8b3" }}>Model</label>
                  <input style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 8 }} value={agent.model} onChange={(e) => updateAgentField(agent.id, "model", e.target.value)} />
                  <label style={{ fontSize: 12, color: "#a8a8b3" }}>API Key（明文）</label>
                  <input style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 8 }} type="text" value={agent.apiKey} onChange={(e) => updateAgentField(agent.id, "apiKey", e.target.value)} placeholder="sk-..." />
                  <label style={{ fontSize: 12, color: "#a8a8b3" }}>System Prompt</label>
                  <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", gap:8 }}>
                    <label style={{ fontSize: 12, color: "#a8a8b3" }}>System Prompt</label>
                    <button style={{ ...btnStyle, padding:"2px 8px", fontSize:11 }} onClick={() => updateAgentField(agent.id, "systemPrompt", agent.role === "leader" ? LEADER_PROMPT : WORKER_PROMPT)}>填充默认</button>
                  </div>
                  <textarea style={{ ...inputStyle, width: "100%", boxSizing: "border-box", minHeight: 140, resize: "vertical", marginTop: 4 }} value={agent.systemPrompt || ""} onChange={(e) => updateAgentField(agent.id, "systemPrompt", e.target.value)} placeholder={agent.role === "leader" ? "建议填充默认指挥官提示词（点“填充默认”）" : "建议填充默认 Worker 提示词（点“填充默认”）"} />
                </div>
              ))}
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
