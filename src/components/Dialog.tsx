import type { Agent, ExecMode, DockerNetwork, WorkspaceMount, Session } from "../types";
import { cardStyle, btnStyle, inputStyle } from "../styles";

type Props = {
  dialog: any;
  setDialog: any;
  sessions: Session[];
  setSessions: any;
  agents: Agent[];
  setAgents: any;
  activeSessionId: string;
  workspaceMount: WorkspaceMount;
  execMode: ExecMode;
  dockerNetwork: DockerNetwork;
  persistConfig: any;
  confirmDeleteSession: () => Promise<void>;
};

export default function DialogBox(props: Props) {
  const { dialog, setDialog, sessions, setSessions, agents, setAgents, activeSessionId, workspaceMount, execMode, dockerNetwork, persistConfig, confirmDeleteSession } = props;
  if (!dialog) return null;
  return (
    <>
        <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.55)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 60 }} onClick={() => setDialog(null)}>
          <div style={{ width: 520, maxWidth: "calc(100vw - 32px)", ...cardStyle, padding: 18 }} onClick={(e) => e.stopPropagation()}>
            {dialog.type === "confirm" && (<>
              <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>{dialog.title || "确认"}</div>
              <div style={{ color: "#cfcfd6", marginBottom: 14, whiteSpace: "pre-wrap" }}>{dialog.message}</div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button style={btnStyle} onClick={() => { dialog.resolve(false); setDialog(null); }}>取消</button>
                <button style={{ ...btnStyle, background: "rgba(120,180,255,0.18)" }} onClick={() => { dialog.resolve(true); setDialog(null); }}>{dialog.okText || "确定"}</button>
              </div>
            </>)}

            {dialog.type === "notice" && (<>
              <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>{dialog.title}</div>
              <div style={{ color: "#cfcfd6", marginBottom: 14 }}>{dialog.message}</div>
              <div style={{ display: "flex", justifyContent: "flex-end" }}><button style={btnStyle} onClick={() => setDialog(null)}>知道了</button></div>
            </>)}

            {dialog.type === "delete-session" && (<>
              <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>删除会话</div>
              <div style={{ color: "#cfcfd6", marginBottom: 12 }}>确认删除「{dialog.name}」？</div>
              <label style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 14, color: "#d8d8df" }}>
                <input type="checkbox" checked={dialog.cleanupContainer} onChange={(e) => setDialog({ ...dialog, cleanupContainer: e.target.checked })} />
                同时清理对应沙盒容器（推荐）
              </label>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button style={btnStyle} onClick={() => setDialog(null)}>取消</button>
                <button style={{ ...btnStyle, background: "rgba(255,90,90,0.18)" }} onClick={() => void confirmDeleteSession()}>删除</button>
              </div>
            </>)}

            {dialog.type === "rename-session" && (<>
              <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>重命名会话</div>
              <input style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 14 }} value={dialog.value} onChange={(e) => setDialog({ ...dialog, value: e.target.value })} />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button style={btnStyle} onClick={() => setDialog(null)}>取消</button>
                <button style={{ ...btnStyle, background: "rgba(120,180,255,0.18)" }} onClick={async () => {
                  const name = dialog.value.trim(); if (!name) return;
                  const next = sessions.map(s => s.id === dialog.sessionId ? { ...s, name } : s);
                  setSessions(next); setDialog(null);
                  try { await persistConfig(agents, next, activeSessionId, workspaceMount, execMode, dockerNetwork); } catch (e) { console.warn(e); }
                }}>保存</button>
              </div>
            </>)}

            {dialog.type === "rename-agent" && (<>
              <div style={{ fontSize: 18, fontWeight: 700, marginBottom: 8 }}>重命名 Agent</div>
              <input style={{ ...inputStyle, width: "100%", boxSizing: "border-box", marginBottom: 14 }} value={dialog.value} onChange={(e) => setDialog({ ...dialog, value: e.target.value })} />
              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
                <button style={btnStyle} onClick={() => setDialog(null)}>取消</button>
                <button style={{ ...btnStyle, background: "rgba(120,180,255,0.18)" }} onClick={async () => {
                  const name = dialog.value.trim(); if (!name) return;
                  const nextAgents = agents.map(a => a.id === dialog.agentId ? { ...a, name } : a);
                  setAgents(nextAgents); setDialog(null);
                  try { await persistConfig(nextAgents, sessions, activeSessionId, workspaceMount, execMode, dockerNetwork); } catch (e) { console.warn(e); }
                }}>保存</button>
              </div>
            </>)}
          </div>
        </div>
    </>


  );
}
