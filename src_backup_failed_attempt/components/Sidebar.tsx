import { useEffect } from "react";
import type { Session, ExecMode, DockerNetwork, WorkspaceMount } from "../types";
import { IconSettings, IconMore } from "../styles";

export default function Sidebar(props: any) {
  const { 
    sessions, activeSessionId, setActiveSessionId, openSessionMenu, 
    createNewSession, sandboxSessionId, execMode, dockerNetwork, 
    workspaceMount, setIsSettingsOpen, addAgent 
  } = props;

  useEffect(() => {
    const style = document.createElement("style");
    style.innerHTML = `.session-item:hover .session-more-btn { opacity: 1 !important; }`;
    document.head.appendChild(style);
  }, []);

  // 测试有没有传进来
  console.log("Sidebar 渲染，addAgent 是否存在:", !!addAgent);

  return (
    <div style={{ width: 260, padding: 14, display: "flex", flexDirection: "column", height: "100%", minHeight: 0, overflow: "hidden", background: "#1a1a1c", borderRight: "1px solid rgba(255,255,255,0.04)" }}>
      
      <div style={{ marginTop: 16 }}>
        <button style={{ width: "100%", background: "rgba(255,255,255,0.06)", color: "#e8e8ea", border: "1px solid rgba(255,255,255,0.1)", borderRadius: 8, padding: "10px", cursor: "pointer", fontSize: 13, marginBottom: 16 }} onClick={createNewSession}>+ 新建会话</button>
      </div>

      <div style={{ fontSize: 12, color: "#9a9aa6", marginBottom: 8, paddingLeft: 4 }}>历史会话</div>
      
      <div style={{ display: "flex", flexDirection: "column", gap: 4, overflowY: "auto", flex: 1 }}>
        {sessions.map((s: any) => (
          <div key={s.id}
            onClick={() => setActiveSessionId(s.id)}
            onContextMenu={(e) => openSessionMenu(e, s.id)}
            className="session-item"
            style={{ padding: "10px 12px", borderRadius: 8, cursor: "pointer", background: s.id === activeSessionId ? "rgba(255,255,255,0.08)" : "transparent", transition: "background 0.2s", display: "flex", justifyContent: "space-between", alignItems: "center", position: "relative" }}>
            <div style={{ overflow: "hidden" }}>
              <div style={{ fontSize: 13, fontWeight: 500, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", color: s.id === activeSessionId ? "#fff" : "#d8d8df" }}>{s.name}</div>
              <div style={{ fontSize: 11, color: "#5a5a64", marginTop: 4 }}>{new Date(s.createdAt).toLocaleString()}</div>
            </div>
            <button className="session-more-btn" onClick={(e) => { e.stopPropagation(); openSessionMenu(e, s.id); }} style={{ background: "transparent", border: "none", color: "#9a9aa6", cursor: "pointer", opacity: 0, transition: "opacity 0.2s", padding: 4 }}>
              <IconMore />
            </button>
          </div>
        ))}
      </div>

      <div style={{ marginTop: "auto", paddingTop: 12 }}>
        <button 
          onClick={() => {
            console.log("点击了添加 Agent！");
            if (typeof addAgent === "function") addAgent();
            else alert("addAgent 函数未传入！请检查 App.tsx");
          }} 
          style={{ width: "100%", padding: "10px", background: "transparent", color: "#8e8e99", border: "1px dashed rgba(255,255,255,0.15)", borderRadius: 8, cursor: "pointer", fontSize: 13, marginBottom: 12, display: "flex", justifyContent: "center", alignItems: "center", gap: 6, transition: "all 0.2s" }}
          onMouseEnter={(e) => e.currentTarget.style.color = "#fff"}
          onMouseLeave={(e) => e.currentTarget.style.color = "#8e8e99"}
        >
          + 添加 Agent
        </button>
        
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end", paddingLeft: 4 }}>
          <div style={{ fontSize: 11, color: "#5a5a64", lineHeight: 1.5 }}>
            <div>沙盒: {sandboxSessionId.slice(0, 8)}...</div>
            <div>模式: {execMode}</div>
          </div>
          <button style={{ background: "transparent", border: "none", color: "#9a9aa6", cursor: "pointer", display: "flex", alignItems: "center", padding: 4, marginBottom: -4 }} onClick={() => setIsSettingsOpen(true)} title="设置"><IconSettings /></button>
        </div>
      </div>
    </div>
  );
}
