import { IconSend, IconTask, cardStyle, btnStyle } from "../styles";
import type { Session } from "../types";
import Sidebar from "./Sidebar";
import MessageList from "./MessageList";
import SettingsModal from "./SettingsModal";
import DialogBox from "./Dialog";
import KeyPoolBadge from "./KeyPoolBadge";

export default function MainView(props: any) {
  const setSessions: React.Dispatch<React.SetStateAction<Session[]>> = props.setSessions;
  const {
    sessions, activeSessionId, setActiveSessionId, openSessionMenu, createNewSession,
    sandboxSessionId, execMode, dockerNetwork, workspaceMount, setIsSettingsOpen, addAgent,
    activeSession, activeTab, setActiveTab, agents, loadingAgents, openAgentMenu, displayName,
    visibleMessages, copiedKey, openReasonKeys, copyText, toggleReason, deleteMessage,
    handleSendPrefill, approvePendingDelete, rejectPendingDelete, approvePendingInstall,
    rejectPendingInstall, manualSaveClue, sandboxBusy, reasonKey, inputText, setInputText,
    isCurrentLoading, handleSend, stopAgentOutput, sessionMenu, setSessionMenu,
    renameSessionById, requestDeleteSession, agentMenu, setAgentMenu, requestDeleteAgent,
    dialog, setDialog, setAgents, persistConfig, confirmDeleteSession,
    isSettingsOpen, setExecMode, setDockerNetwork, setWorkspaceMount, handleSaveConfig,
    allowUnsandboxed, setAllowUnsandboxed,
    backupKeys, setBackupKeys,
    appWindow, isMaximized, setIsMaximized
  } = props;

  const activeClues = activeSession?.clues || [];
  // done 用灰色 + 排最后，避免完成任务刷屏；其余保持原色。
  const taskColor = (st: string) => st === "in_progress" ? "#4d6bfe" : st === "done" ? "#5a5a64" : "#ff5c5c";
  const taskBg = (st: string) => st === "in_progress" ? "rgba(77, 107, 254, 0.15)" : st === "done" ? "rgba(90, 90, 100, 0.2)" : "rgba(255, 92, 92, 0.15)";
  const taskWeight = (st: string) => st === "in_progress" ? 0 : st === "blocked" ? 1 : st === "pending" ? 2 : 3;
  const sortedTasks = [...(activeSession?.tasks || [])].sort((a: any, b: any) => taskWeight(a.status) - taskWeight(b.status));

  return (
    <div style={{ height: "100vh", display: "flex", flexDirection: "column", overflow: "hidden", background: "#212124", color: "#ececf0", boxSizing: "border-box", fontFamily: "ui-sans-serif, system-ui, -apple-system, Segoe UI, sans-serif" }}>
      
      <style>{`
        ::-webkit-scrollbar { width: 6px; height: 6px; }
        ::-webkit-scrollbar-track { background: transparent; }
        ::-webkit-scrollbar-thumb { background: rgba(255,255,255,0.1); border-radius: 10px; }
        ::-webkit-scrollbar-thumb:hover { background: rgba(255,255,255,0.2); }
        .hide-scrollbar::-webkit-scrollbar { display: none; }
        .hide-scrollbar { -ms-overflow-style: none; scrollbar-width: none; }
        
        /* 任务图标悬停特效 */
        .task-hover-container { position: relative; display: inline-block; }
        .task-hover-content { 
          display: none; position: absolute; top: 100%; left: 50%; transform: translateX(-50%);
          margin-top: 12px; background: rgba(20,20,25,0.85); backdrop-filter: blur(20px); 
          border: 1px solid rgba(77,107,254,0.4); border-radius: 12px; padding: 16px; 
          z-index: 1000; width: 280px; box-shadow: 0 10px 30px rgba(0,0,0,0.8), 0 0 15px rgba(77, 107, 254, 0.2); 
          cursor: default; 
        }
        .task-hover-container:hover .task-hover-content { display: block; animation: fadeIn 0.15s ease-out; }
        
        /* 群星风图标悬停放大 */
        .task-item-icon { transition: all 0.2s ease; }
        .task-hover-container:hover .task-item-icon { transform: scale(1.15); box-shadow: 0 0 20px rgba(77, 107, 254, 0.8) !important; }
        .task-hover-container .task-close-btn { display: none; position: absolute; top: -4px; right: -4px; z-index: 10; width: 16px; height: 16px; background: #ff5c5c; color: white; border-radius: 50%; align-items: center; justify-content: center; font-size: 10px; cursor: pointer; box-shadow: 0 2px 6px rgba(255,92,92,0.4); border: 1px solid rgba(255,255,255,0.2); }
        .task-hover-container:hover .task-close-btn { display: flex; }
        
        @keyframes fadeIn { from { opacity: 0; transform: translate(-50%, -5px); } to { opacity: 1; transform: translate(-50%, 0); } }
        @keyframes pulse { 0% { opacity: 1; } 50% { opacity: 0.5; } 100% { opacity: 1; } }
      `}</style>

      {/* 顶部标题栏 */}
      <div data-tauri-drag-region style={{ display: "flex", justifyContent: "space-between", alignItems: "center", height: 36, background: "#1a1a1c", padding: "0 16px", WebkitUserSelect: "none", userSelect: "none", flexShrink: 0 }}>
        <div data-tauri-drag-region style={{ fontSize: 13, color: "#ececf0", fontWeight: 600, flex: 1, height: "100%", display: "flex", alignItems: "center", paddingLeft: 8, pointerEvents: "none", letterSpacing: 1 }}>CTF Agent</div>
        <div style={{ display: "flex", gap: 16 }}>
          <button onClick={() => appWindow.minimize()} style={{ background: "transparent", border: "none", color: "#9a9aa6", cursor: "pointer", fontSize: 14 }}>—</button>
          <button onClick={async () => { await appWindow.toggleMaximize(); setIsMaximized(await appWindow.isMaximized()); }} style={{ background: "transparent", border: "none", color: "#9a9aa6", cursor: "pointer", fontSize: 14 }}>{isMaximized ? "❐" : "□"}</button>
          <button onClick={() => appWindow.close()} style={{ background: "transparent", border: "none", color: "#ff5c5c", cursor: "pointer", fontSize: 14 }}>✕</button>
        </div>
      </div>

      <div style={{ display: "flex", flex: 1, minHeight: 0 }}>
        <Sidebar 
          sessions={sessions} activeSessionId={activeSessionId} setActiveSessionId={setActiveSessionId} 
          openSessionMenu={openSessionMenu} createNewSession={createNewSession} 
          sandboxSessionId={sandboxSessionId} execMode={execMode} dockerNetwork={dockerNetwork} workspaceMount={workspaceMount} 
          setIsSettingsOpen={setIsSettingsOpen} addAgent={addAgent} 
        />

        <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0, background: "#212124" }}>
          
          {/* 1. 任务日志卡片区域 (类似群星) */}
          <div style={{ padding: "12px 20px", background: "#1a1a1c", borderBottom: "1px solid rgba(255,255,255,0.06)", display: "flex", alignItems: "center", gap: 16, minHeight: 64, flexShrink: 0 }}>
            <div style={{ fontSize: 12, color: "#6a6a75", display: "flex", alignItems: "center", gap: 6, marginRight: 8, flexShrink: 0 }}>
              <IconTask />
              <span>星区任务</span>
            </div>

            <div style={{ display: "flex", gap: 16, flexWrap: "wrap", flex: 1, alignItems: "center" }}>
              {sortedTasks.length === 0 ? (
                <div style={{ fontSize: 13, color: "#5a5a64", fontStyle: "italic", padding: "8px 0" }}>
                  暂无任务 (输入 /plan 让指挥官生成)
                </div>
              ) : (
                sortedTasks.map((t: any) => (
                  <div key={t.id} className="task-hover-container">
                    {/* 悬浮 X 按钮 */}
                    <div className="task-close-btn" onClick={(e) => {
                      e.stopPropagation();
                      setSessions(prev => prev.map(s => s.id === activeSession?.id ? { ...s, tasks: (s.tasks || []).filter(x => x.id !== t.id) } : s));
                    }}>✕</div>
                    {/* 类似群星的发光圆形图标 */}
                    <div className="task-item-icon" style={{ 
                      width: 36, height: 36, borderRadius: "50%",
                      display: "flex", alignItems: "center", justifyContent: "center",
                      background: taskBg(t.status), 
                      border: `2px solid ${taskColor(t.status)}`,
                      boxShadow: t.status === "in_progress" ? "0 0 12px rgba(77, 107, 254, 0.4)" : "none",
                      cursor: "pointer", color: taskColor(t.status)
                    }}>
                      <IconTask />
                    </div>

                    {/* 悬停毛玻璃弹窗 */}
                    <div className="task-hover-content">
                      <div style={{ fontSize: 13, fontWeight: 600, color: taskColor(t.status), marginBottom: 10, borderBottom: "1px solid rgba(255,255,255,0.1)", paddingBottom: 8, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <IconTask /> 任务详情
      </div>
      <button onClick={(e) => { 
        e.stopPropagation(); 
        // 默认提供前端状态移除逻辑，若已有具体 deleteTask 方法请替换此段
        setSessions(prev => prev.map(s => s.id === activeSession?.id ? { ...s, tasks: (s.tasks || []).filter(x => x.id !== t.id) } : s));
      }} style={{ background: "transparent", border: "none", color: "#9a9aa6", cursor: "pointer", fontSize: 14, padding: 0, display: "flex", transition: "color 0.2s" }} onMouseEnter={(e) => e.currentTarget.style.color = "#ff5c5c"} onMouseLeave={(e) => e.currentTarget.style.color = "#9a9aa6"}>✕</button>
    </div>
                      <div style={{ fontSize: 13, color: "#ececf0", marginBottom: 10, lineHeight: 1.5 }}>{t.title}</div>
                      <div style={{ display: "flex", justifyContent: "space-between", color: "#9a9aa6", fontSize: 12 }}>
                        <span>状态: {t.status}</span>
                        <span>执行者: @{displayName(t.assignee)}</span>
                      </div>
                      {t.notes && <div style={{ fontSize: 12, color: "#6a6a75", marginTop: 10, background: "rgba(0,0,0,0.2)", padding: 8, borderRadius: 6 }}>备注: {t.notes}</div>}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* 2. Tab 栏 */}
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid rgba(255,255,255,0.06)", background: "#212124", paddingRight: 20 }}>
            <div className="hide-scrollbar" style={{ display: "flex", flex: 1, minWidth: 0, gap: 20, padding: "0 20px", overflowX: "auto", whiteSpace: "nowrap", height: 48 }}>
              {(() => {
                const leader = agents.find((a: any) => a.id === "leader");
                const workers = agents.filter((a: any) => a.id !== "leader").sort((a: any, b: any) => {
                  const getNum = (agent: any) => { const m = (agent.name || agent.id).match(/\d+/); return m ? parseInt(m[0], 10) : 999; };
                  return getNum(a) - getNum(b);
                });
                const baseOrder = [
                  ...(leader ? [leader] : []),
                  { id: "group_chat", name: "群聊" },
                  { id: "info", name: "情报" },
                  ...workers,
                ];
                const ordered = Array.from(new Map(baseOrder.map(item => [item.name, item])).values());
                
                return ordered.map((a: any) => {
                  const isLoading = !!loadingAgents[a.id];
                  const isActive = activeTab === a.id;
                  return (
                    <button key={a.id} onClick={() => setActiveTab(a.id)} onContextMenu={(e) => { if (a.id !== "group_chat" && a.id !== "leader" && a.id !== "info") openAgentMenu(e, a.id); }} style={{ background: "transparent", border: "none", borderBottom: isActive ? "2px solid #4d6bfe" : "2px solid transparent", color: isActive ? "#4d6bfe" : (isLoading ? "#80e0a0" : "#8a8a95"), padding: "0 4px", height: "100%", cursor: "pointer", fontSize: 14, fontWeight: isActive ? 600 : 400, display: "flex", alignItems: "center", gap: 6, outline: "none", flexShrink: 0 }}>
                      {a.id === "leader" ? "指挥官" : a.name}
                      {isLoading && <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#80e0a0", animation: "pulse 1.5s infinite" }} />}
                      {a.baseUrl && <KeyPoolBadge agentId={a.id} baseUrl={a.baseUrl} />}
                    </button>
                  );
                });
              })()}
            </div>
          </div>

          {/* 3. 聊天区 / 情报区 */}
          {activeTab === "info" ? (
            <div style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: 24, background: "#212124", display: "flex", flexDirection: "column", gap: 12 }}>
              <div style={{ fontSize: 13, color: "#a8a8b3", marginBottom: 8 }}><b>情报共享池</b>：执行前请先查阅，避免重复劳动。</div>
              {(!activeClues || activeClues.length === 0) ? (
                <div style={{ fontSize: 13, color: "#9a9aa6", textAlign: "center", padding: 40, background: "rgba(255,255,255,0.02)", borderRadius: 12 }}>暂无收集到的线索。</div>
              ) : (
                activeClues.map((clue: any) => (
                  <div key={clue.id} style={{ padding: 16, borderRadius: 12, background: "rgba(120,180,255,0.04)", border: "1px solid rgba(120,180,255,0.1)" }}>
                    <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 8 }}>
                      <div style={{ fontWeight: 600, color: "#e0e0ff", fontSize: 14 }}>{clue.title}</div>
                      <div style={{ fontSize: 12, color: "#9a9aa6" }}>{new Date(clue.createdAt).toLocaleTimeString()} | 来源: {displayName(clue.source)}</div>
                    </div>
                    <pre style={{ margin: 0, whiteSpace: "pre-wrap", fontSize: 13, color: "#c0c0d0", fontFamily: "monospace", lineHeight: 1.6 }}>{clue.detail}</pre>
                  </div>
                ))
              )}
            </div>
          ) : (
            <MessageList 
              activeTab={activeTab} activeSession={activeSession} messages={visibleMessages}
              activeAgentName={agents.find((a: any) => a.id === activeTab)?.name || activeTab} copiedKey={copiedKey} openReasonKeys={openReasonKeys}
              copyText={copyText} toggleReason={toggleReason} deleteMessage={deleteMessage}
              saveAndResend={handleSendPrefill} approvePendingDelete={approvePendingDelete}
              rejectPendingDelete={rejectPendingDelete} approvePendingInstall={approvePendingInstall} rejectPendingInstall={rejectPendingInstall} manualSaveClue={manualSaveClue} sandboxBusy={sandboxBusy}
              displayName={displayName} reasonKey={reasonKey}
            />
          )}

          {/* 4. 输入区 */}
          <div style={{ padding: "16px 20px", background: "#212124", borderTop: "1px solid rgba(255,255,255,0.04)", flexShrink: 0 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "flex-end", background: "#2c2c2e", borderRadius: 24, padding: "8px 8px 8px 16px", border: "1px solid rgba(255,255,255,0.08)" }}>
              <textarea
                value={inputText}
                onChange={(e: any) => { setInputText(e.target.value); e.target.style.height = "auto"; e.target.style.height = Math.min(e.target.scrollHeight, 120) + "px"; }}
                onKeyDown={(e: any) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); void handleSend(); e.currentTarget.style.height = "auto"; } }}
                placeholder={activeTab === "group_chat" ? "群聊为协作记录区（只读）。" : activeTab === "info" ? "在此输入外部情报，回车即可存入情报池..." : "输入目标给总指挥官，或输入 /run <命令>..."}
                disabled={activeTab === "group_chat" || isCurrentLoading || sandboxBusy}
                style={{ background: "transparent", border: "none", color: "#f2f2f3", flex: 1, minHeight: 24, maxHeight: 120, resize: "none", outline: "none", padding: "8px 0", fontSize: 14, overflowY: "auto" }}
              />
              {isCurrentLoading ? (
                <button style={{ background: "rgba(255,120,120,0.18)", color: "#ff6b6b", border: "none", borderRadius: "50%", width: 36, height: 36, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flexShrink: 0 }} onClick={() => stopAgentOutput(activeTab)}>■</button>
              ) : (
                <button style={{ background: inputText.trim() && activeTab !== "group_chat" && !sandboxBusy ? "#4d6bfe" : "transparent", color: inputText.trim() && activeTab !== "group_chat" && !sandboxBusy ? "#fff" : "#5a5a64", border: "none", borderRadius: "50%", width: 36, height: 36, display: "flex", alignItems: "center", justifyContent: "center", cursor: inputText.trim() && activeTab !== "group_chat" && !sandboxBusy ? "pointer" : "not-allowed", transition: "all 0.2s", flexShrink: 0 }} onClick={() => void handleSend()} disabled={activeTab === "group_chat" || sandboxBusy || !inputText.trim()}><IconSend /></button>
              )}
            </div>
          </div>
        </div>
      </div>

      {/* 悬浮菜单与弹窗 */}
      {sessionMenu && (
        <div style={{ position: "fixed", top: sessionMenu.y, left: sessionMenu.x, ...cardStyle, padding: 6, zIndex: 50, minWidth: 140 }} onClick={(e) => e.stopPropagation()}>
          <button style={{ ...btnStyle, width: "100%", textAlign: "left", marginBottom: 6 }} onClick={() => { const id = sessionMenu.sessionId; setSessionMenu(null); renameSessionById(id); }}>重命名会话</button>
          <button style={{ ...btnStyle, width: "100%", textAlign: "left", background: "rgba(255,90,90,0.12)" }} onClick={() => { const id = sessionMenu.sessionId; setSessionMenu(null); requestDeleteSession(id); }}>删除会话</button>
        </div>
      )}
      {agentMenu && (
        <div style={{ position: "fixed", top: agentMenu.y, left: agentMenu.x, ...cardStyle, padding: 6, zIndex: 50, minWidth: 160 }} onClick={(e) => e.stopPropagation()}>
          <button style={{ ...btnStyle, width: "100%", textAlign: "left", marginBottom: 6 }} onClick={() => { const id = agentMenu.agentId; const a = agents.find((x: any) => x.id === id); setAgentMenu(null); if (a) setDialog({ type: "rename-agent", agentId: id, value: a.name }); }}>重命名 Agent</button>
          <button style={{ ...btnStyle, width: "100%", textAlign: "left", background: "rgba(255,90,90,0.12)" }} onClick={() => { const id = agentMenu.agentId; setAgentMenu(null); requestDeleteAgent(id); }}>删除 Agent</button>
        </div>
      )}

      <DialogBox dialog={dialog} setDialog={setDialog} sessions={sessions} setSessions={setSessions} agents={agents} setAgents={setAgents} activeSessionId={activeSessionId} workspaceMount={workspaceMount} execMode={execMode} dockerNetwork={dockerNetwork} persistConfig={persistConfig} confirmDeleteSession={confirmDeleteSession} />
      <SettingsModal isSettingsOpen={isSettingsOpen} setIsSettingsOpen={setIsSettingsOpen} agents={agents} setAgents={setAgents} execMode={execMode} setExecMode={setExecMode} dockerNetwork={dockerNetwork} setDockerNetwork={setDockerNetwork} workspaceMount={workspaceMount} setWorkspaceMount={setWorkspaceMount} backupKeys={backupKeys} setBackupKeys={setBackupKeys} allowUnsandboxed={allowUnsandboxed} setAllowUnsandboxed={setAllowUnsandboxed} handleSaveConfig={handleSaveConfig} setDialog={setDialog} />
    </div>
  );
}
