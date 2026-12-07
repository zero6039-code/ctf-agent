import type { Session, ExecMode, DockerNetwork, WorkspaceMount } from "../types";
import { cardStyle, btnStyle } from "../styles";

type Props = {
  sessions: Session[];
  activeSessionId: string;
  setActiveSessionId: (id: string) => void;
  openSessionMenu: (e: React.MouseEvent, id: string) => void;
  createNewSession: () => void;
  sandboxSessionId: string;
  execMode: ExecMode;
  dockerNetwork: DockerNetwork;
  workspaceMount: WorkspaceMount;
  setIsSettingsOpen: (v: boolean) => void;
};

export default function Sidebar(props: Props) {
  const { sessions, activeSessionId, setActiveSessionId, openSessionMenu, createNewSession, sandboxSessionId, execMode, dockerNetwork, workspaceMount, setIsSettingsOpen } = props;
  return (
        <div style={{ width: 280, ...cardStyle, padding: 14, display: "flex", flexDirection: "column", height: "100%", minHeight: 0, overflow: "hidden", background: "rgba(14,14,18,0.92)" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 10 }}>
            <div>
              <div style={{ fontSize: 18, fontWeight: 700 }}>ctf-agent-app</div>
              <div style={{ fontSize: 12, color: "#a7a7b2" }}>多 Agent 协作控制台</div>
            </div>
            <button style={btnStyle} onClick={() => setIsSettingsOpen(true)}>设置</button>
          </div>

          <button style={{ ...btnStyle, marginBottom: 12, background: "rgba(120,180,255,0.12)" }} onClick={createNewSession}>+ 添加新会话</button>

          <div style={{ fontSize: 12, color: "#9a9aa6", marginBottom: 8 }}>历史会话</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8, overflowY: "auto" }}>
            {sessions.map((s) => (
              <div key={s.id}
                onClick={() => setActiveSessionId(s.id)}
                onContextMenu={(e) => openSessionMenu(e, s.id)}
                style={{ padding: "10px 10px", borderRadius: 10, cursor: "pointer", border: "1px solid rgba(255,255,255,0.08)", background: s.id === activeSessionId ? "rgba(120,180,255,0.16)" : "rgba(255,255,255,0.03)" }}>
                <div style={{ fontSize: 13, fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{s.name}</div>
                <div style={{ fontSize: 11, color: "#9a9aa6", marginTop: 4 }}>{new Date(s.createdAt).toLocaleString()}</div>
              </div>
            ))}
          </div>

          <div style={{ marginTop: "auto", paddingTop: 12, fontSize: 11, color: "#8e8e99", lineHeight: 1.5 }}>
            沙盒: ctf-{sandboxSessionId.slice(0, 8)}...<br/>
            执行模式: {execMode}{execMode === "docker" ? ` / ${dockerNetwork}` : ""}<br/>
            共享目录: {workspaceMount.enabled ? workspaceMount.hostPath : "未挂载"}
          </div>
        </div>


  );
}
