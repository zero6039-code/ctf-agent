import { useEffect, useRef, useState } from "react";
import type { ChatMessage, Session } from "../types";
import { IconCopy, IconEdit, IconTrash, IconChevronDown, IconChevronUp, IconBrain } from "../styles";

type Props = {
  activeTab: string;
  activeSession: Session | undefined;
  messages: ChatMessage[];
  activeAgentName: string;
  copiedKey: string | null;
  openReasonKeys: Record<string, boolean>;
  copyText: (text: string, key: string) => void;
  toggleReason: (key: string) => void;
  deleteMessage: (idx: number) => void;
  saveAndResend: (text: string) => void;
  approvePendingDelete: (agentId: string, msgIndex: number, command: string) => void;
  rejectPendingDelete: (agentId: string, msgIndex: number, command: string) => void;
  approvePendingInstall: (agentId: string, msgIndex: number, command: string) => void;
  rejectPendingInstall: (agentId: string, msgIndex: number, command: string) => void;
  manualSaveClue: (agentId: string, content: string) => void;
  sandboxBusy: boolean;
  displayName: (id?: string) => string;
  reasonKey: (sessionId: string, tab: string, idx: number) => string;
};

export default function MessageList(props: Props) {
  const {
    activeTab, activeSession, messages: visibleMessages, activeAgentName, copiedKey,
    openReasonKeys, copyText, toggleReason, deleteMessage, saveAndResend,
    approvePendingDelete, rejectPendingDelete, approvePendingInstall, rejectPendingInstall,
    manualSaveClue, sandboxBusy, displayName, reasonKey
  } = props;

  const [editingIdx, setEditingIdx] = useState<number | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [nowTick, setNowTick] = useState(() => Date.now());
  const msgTimeCache = useRef<Record<string, number>>({});
  const hasStreaming = visibleMessages.some((m: any) => m.startedAt && !m.finishedAt && !m.content?.includes("无可见回复") && !m.content?.includes("失败"));
  useEffect(() => {
    if (!hasStreaming) return;
    const t = window.setInterval(() => setNowTick(Date.now()), 500);
    return () => window.clearInterval(t);
  }, [hasStreaming]);

  const formatElapsed = (ms: number) => {
    const sec = Math.max(1, Math.round(ms / 1000));
    if (sec < 60) return `${sec}秒`;
    const m = Math.floor(sec / 60), r = sec % 60;
    return r ? `${m}分${r}秒` : `${m}分`;
  };


  const containerRef = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);

  const handleScroll = () => {
    if (!containerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = containerRef.current;
    isAtBottomRef.current = scrollHeight - scrollTop - clientHeight < 50;
  };

  useEffect(() => {
    if (containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
      isAtBottomRef.current = true;
    }
  }, [activeTab, activeSession?.id]);

  useEffect(() => {
    if (isAtBottomRef.current && containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [visibleMessages]);

  // 注入悬浮样式 (DeepSeek 风格)
  useEffect(() => {
    const styleTag = document.createElement("style");
    styleTag.innerHTML = `
      .msg-actions { opacity: 0.3; transition: opacity 0.2s; }
      .msg-bubble-wrapper:hover .msg-actions { opacity: 1; }
    `;
    if (!document.getElementById("msg-style")) {
      styleTag.id = "msg-style";
      document.head.appendChild(styleTag);
    }
  }, []);

  return (
    <div ref={containerRef} onScroll={handleScroll} style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "24px 10%", background: "#212124" }}>
      {visibleMessages.map((msg, idx) => {
        const isUser = msg.role === "user";
        const isTool = msg.kind === "tool";
        const fromId = msg.from || (isUser ? "user" : (activeTab === "group_chat" ? "system" : activeTab));
        // 统一转换为大写的 Agent 名字（比如 agent1 -> Agent 1）
        const fromName = displayName(fromId).replace(/^agent(\d+)$/i, "Agent $1");
        const toName = msg.to ? displayName(msg.to) : "";
        
        const isAgentMsg = !!msg.from && msg.from.startsWith("agent");
        const alignRight = activeTab === "group_chat" ? (isAgentMsg || (isUser && fromId === "user")) : (isUser && fromId === "user");
        
        const rKey = reasonKey(activeSession?.id || "none", activeTab, idx);
        const reasonOpen = !!openReasonKeys[rKey];
        const isEditing = editingIdx === idx;

        const title = isTool ? "工具日志" : (isUser ? fromName : (msg.from ? `${fromName}${toName ? ` → ${toName}` : ""}` : (activeTab === "group_chat" ? "系统" : activeAgentName)));
          const cacheKey = `${activeTab}-${idx}-${msg.content?.slice(0, 20)}-${msg.from}`;
          if (!msgTimeCache.current[cacheKey]) {
            msgTimeCache.current[cacheKey] = Date.now();
          }
          const msgTime = (msg as any).finishedAt || (msg as any).startedAt || (msg as any).timestamp || msgTimeCache.current[cacheKey];
          const timeStr = msgTime ? new Date(msgTime).toLocaleTimeString('zh-CN', { hour12: false }) : "";

        return (
          <div key={idx} style={{ marginBottom: 20, display: "flex", justifyContent: alignRight ? "flex-end" : "flex-start" }}>
            <div className="msg-bubble-wrapper" style={{ maxWidth: "85%", display: "flex", flexDirection: "column", alignItems: alignRight ? "flex-end" : "flex-start" }}>
              
              {isEditing ? (
                /* 内联编辑模式 */
                <div style={{ width: 600, maxWidth: "100%", background: "#2c2c2e", borderRadius: 12, border: "1px solid #4d6bfe", padding: 12, boxShadow: "0 4px 12px rgba(0,0,0,0.3)" }}>
                  <textarea
                    value={editDraft}
                    onChange={(e) => setEditDraft(e.target.value)}
                    style={{ width: "100%", background: "transparent", border: "none", color: "#fff", outline: "none", resize: "none", minHeight: 60, fontSize: 14, lineHeight: 1.6 }}
                  />
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 8 }}>
                    <button style={{ background: "transparent", color: "#9a9aa6", border: "1px solid rgba(255,255,255,0.2)", padding: "6px 16px", borderRadius: 16, cursor: "pointer", fontSize: 13 }} onClick={() => setEditingIdx(null)}>取消</button>
                    <button style={{ background: "#4d6bfe", color: "#fff", border: "none", padding: "6px 16px", borderRadius: 16, cursor: "pointer", fontSize: 13 }} onClick={() => { saveAndResend(editDraft); setEditingIdx(null); }}>发送</button>
                  </div>
                </div>
              ) : (
                /* 正常气泡模式 */
                <>
                  <div className="msg-bubble" style={{ 
                    padding: isTool ? "12px" : (isUser ? "12px 16px" : "0"), 
                    borderRadius: 12, 
                    whiteSpace: "pre-wrap", 
                    lineHeight: 1.7, 
                    background: isUser ? "rgba(255,255,255,0.08)" : (isTool ? "#2c2c2e" : "transparent"), 
                    border: isTool ? "1px solid rgba(255,255,255,0.08)" : "none", 
                    fontSize: 14, 
                    color: "#ececf0" 
                  }}>
                    {/* 名字/称呼显示在顶部 (DeepSeek 对于 AI 是无背景标题，对于用户是隐藏的) */}
                    {!isUser && (
                      <div style={{ fontSize: 12, color: "#9a9aa6", marginBottom: 6, fontWeight: 600, display: "flex", alignItems: "center", gap: 8 }}>
                        <span>{title}{msg.meta ? ` · ${msg.meta}` : ""}</span>
                        {timeStr && <span style={{ fontSize: 11, color: "#6a6a75", fontWeight: 400 }}>{timeStr}</span>}
                      </div>
                    )}
                    
                    {msg.reason && (
      <div style={{ marginBottom: 12 }}>
        <button onClick={() => toggleReason(rKey)} style={{ display: "flex", alignItems: "center", gap: 6, background: "transparent", border: "none", color: "#7a7a85", cursor: "pointer", fontSize: 13, padding: 0 }}>
          <IconBrain />
          <span>{(() => {
                    const isLatest = idx === visibleMessages.length - 1;
                    const isErrorMsg = msg.content?.includes("无可见回复") || msg.content?.includes("执行失败") || msg.content?.includes("错误");
                    const started = (msg as any).startedAt as number | undefined;
                    const finished = (msg as any).finishedAt as number | undefined;
                    
                    // 1. 老消息或报错消息：直接静态显示
                    if (isErrorMsg || !started) return `已思考`;
                    
                    // 2. 已经收到结束信号：显示总用时
                    if (finished) return `已思考 (用时约 ${formatElapsed(finished - started)})`;
                    
                    // 3. 没有任何结束信号，且是最新一条：动态跳动
                    if (isLatest) return `正在思考... ${formatElapsed(nowTick - started)}`;
                    
                    // 4. 历史遗留的异常死数据
                    return `已思考`;
                  })()}</span>
          {reasonOpen ? <IconChevronUp /> : <IconChevronDown />}
        </button>
        {reasonOpen && (
          <div style={{ fontSize: 13, color: "#8e8e99", marginTop: 8, padding: "10px 12px", borderRadius: 8, borderLeft: "2px solid rgba(255,255,255,0.1)", whiteSpace: "pre-wrap", lineHeight: 1.6 }}>
            {msg.reason}
          </div>
        )}
      </div>
    )}
                    
                    <div style={{ fontFamily: isTool ? "monospace" : "inherit", fontSize: isTool ? 12 : 14, color: isTool ? "#b0b0b8" : "#ececf0", overflowX: "auto" }}>
                      {msg.content || (msg.streaming ? "..." : "")}
                    </div>
                  </div>

                  {/* DeepSeek 风格悬浮操作栏 (放在气泡下方) */}
                  {!isTool && !msg.streaming && (
                    <div style={{ display: "flex", gap: 16, marginTop: 6, color: "#5a5a64", fontSize: 12, justifyContent: alignRight ? "flex-end" : "flex-start" }} className="msg-actions">
                      
                      <button onClick={() => void copyText(msg.content || "", `${activeSession?.id || "none"}::${activeTab}::${idx}`)} style={{ background: "transparent", border: "none", color: "inherit", cursor: "pointer", display: "flex", alignItems: "center", gap: 4 }}>
                        <IconCopy /> {copiedKey === `${activeSession?.id || "none"}::${activeTab}::${idx}` ? "已复制" : "复制"}
                      </button>
                      {isUser && activeTab !== "group_chat" && (
                        <button onClick={() => { setEditingIdx(idx); setEditDraft(msg.content); }} style={{ background: "transparent", border: "none", color: "inherit", cursor: "pointer", display: "flex", alignItems: "center", gap: 4 }}>
                          <IconEdit /> 编辑
                        </button>
                      )}
                      {activeTab !== "group_chat" && (
                        <button onClick={() => deleteMessage(idx)} style={{ background: "transparent", border: "none", color: "inherit", cursor: "pointer", display: "flex", alignItems: "center", gap: 4 }}>
                          <IconTrash /> 删除
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}

              {/* 特殊操作按钮 (确认/安装/存储) */}
              {msg.pendingAction?.type === "delete-confirm" && (
                <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
                  <button style={{ background: "rgba(255,90,90,0.18)", border: "none", color: "#ff6b6b", padding: "6px 12px", borderRadius: 6, cursor: "pointer" }} disabled={sandboxBusy} onClick={() => void approvePendingDelete(activeTab, idx, msg.pendingAction!.command)}>确认执行危险命令</button>
                  <button style={{ background: "rgba(255,255,255,0.08)", border: "none", color: "#fff", padding: "6px 12px", borderRadius: 6, cursor: "pointer" }} disabled={sandboxBusy} onClick={() => void rejectPendingDelete(activeTab, idx, msg.pendingAction!.command)}>拒绝</button>
                </div>
              )}
              {msg.pendingAction?.type === "install-confirm" && (
                <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
                  <button style={{ background: "rgba(80,220,140,0.18)", border: "none", color: "#80e0a0", padding: "6px 12px", borderRadius: 6, cursor: "pointer" }} disabled={sandboxBusy} onClick={() => void approvePendingInstall(activeTab, idx, msg.pendingAction!.command)}>同意安装</button>
                  <button style={{ background: "rgba(255,255,255,0.08)", border: "none", color: "#fff", padding: "6px 12px", borderRadius: 6, cursor: "pointer" }} disabled={sandboxBusy} onClick={() => void rejectPendingInstall(activeTab, idx, msg.pendingAction!.command)}>拒绝</button>
                </div>
              )}
              {isTool && (
                <div style={{ marginTop: 6, display: "flex", justifyContent: alignRight ? "flex-end" : "flex-start" }} className="msg-actions">
                  <button onClick={() => manualSaveClue(fromId, msg.content || "")} style={{ background: "transparent", border: "none", color: "rgba(80,220,140,0.8)", cursor: "pointer", display: "flex", alignItems: "center", gap: 4, fontSize: 12 }}>
                    + 存入情报池
                  </button>
                </div>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
