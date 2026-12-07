import { useEffect, useRef } from "react";
import type { ChatMessage, Session } from "../types";
import { btnStyle } from "../styles";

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
  editAndResend: (idx: number) => void;
  approvePendingDelete: (agentId: string, msgIndex: number, command: string) => void;
  approvePendingInstall: (agentId: string, msgIndex: number, command: string) => void;
  manualSaveClue: (agentId: string, content: string) => void;
  rejectPendingInstall: (agentId: string, msgIndex: number, command: string) => void;
  rejectPendingDelete: (agentId: string, msgIndex: number, command: string) => void;
  sandboxBusy: boolean;
  displayName: (id?: string) => string;
  reasonKey: (sessionId: string, tab: string, idx: number) => string;
};

export default function MessageList(props: Props) {
  const { activeTab, activeSession, messages: visibleMessages, activeAgentName, copiedKey, openReasonKeys, copyText, toggleReason, deleteMessage, editAndResend, approvePendingDelete, rejectPendingDelete, approvePendingInstall, rejectPendingInstall, manualSaveClue, sandboxBusy, displayName, reasonKey } = props;

  const containerRef = useRef<HTMLDivElement>(null);
  const isAtBottomRef = useRef(true);

  const handleScroll = () => {
    if (!containerRef.current) return;
    const { scrollTop, scrollHeight, clientHeight } = containerRef.current;
    // 允许 50px 的误差判定为用户在底部
    isAtBottomRef.current = scrollHeight - scrollTop - clientHeight < 50;
  };

  // 当切换 Tab / 切换会话时，强制滚到底部
  useEffect(() => {
    if (containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
      isAtBottomRef.current = true;
    }
  }, [activeTab, activeSession?.id]);

  // 当消息内容更新（流式打字或新消息）时，如果用户原本在底部，自动跟随
  useEffect(() => {
    if (isAtBottomRef.current && containerRef.current) {
      containerRef.current.scrollTop = containerRef.current.scrollHeight;
    }
  }, [visibleMessages]);
  
  return (
          <div ref={containerRef} onScroll={handleScroll} style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: 12, borderRadius: 12, background: "rgba(0,0,0,0.28)", border: "1px solid rgba(255,255,255,0.06)" }}>
            {visibleMessages.map((msg, idx) => {
              const isUser = msg.role === "user";
              const isTool = msg.kind === "tool";
              const fromId = msg.from || (isUser ? "user" : (activeTab === "group_chat" ? "system" : activeTab));
              const fromName = displayName(fromId);
              const toName = msg.to ? displayName(msg.to) : "";
              const title = isTool
                ? "工具日志"
                : (isUser
                  ? (fromId === "user" ? "你" : fromName)
                  : (msg.from ? `${fromName}${toName ? ` → ${toName}` : ""}` : (activeTab === "group_chat" ? "系统" : activeAgentName)));
              const isCommander = fromId === "leader" || (!msg.from && activeTab === "leader" && !isUser && !isTool);
              const isAgentMsg = !!msg.from && msg.from.startsWith("agent");
              const alignRight = activeTab === "group_chat" ? (isAgentMsg || (isUser && fromId === "user")) : (isUser && fromId === "user");
              const bubbleBg = isUser
                ? "rgba(90,140,255,0.22)"
                : isTool
                  ? "rgba(255,190,90,0.08)"
                  : isCommander
                    ? "rgba(80,200,140,0.10)"
                    : "rgba(255,255,255,0.06)";
              const bubbleBorder = isCommander ? "1px solid rgba(80,200,140,0.28)" : "1px solid rgba(255,255,255,0.08)";
              const rKey = reasonKey(activeSession?.id || "none", activeTab, idx);
              const reasonOpen = !!openReasonKeys[rKey];
              return (
                <div key={idx} style={{ marginBottom: 10, display: "flex", justifyContent: alignRight ? "flex-end" : "flex-start" }}>
                  <div style={{ maxWidth: "92%", padding: "10px 12px", borderRadius: 12, whiteSpace: "pre-wrap", lineHeight: 1.5, background: bubbleBg, border: bubbleBorder }}>
                    <div style={{ fontSize: 11, color: "#a8a8b3", marginBottom: 6, display: "flex", justifyContent: "space-between", gap: 8 }}>
                      <span>{title}{msg.meta ? ` · ${msg.meta}` : ""}</span>
                      <span style={{ display: "flex", gap: 8, alignItems: "center" }}>
                        {msg.reason ? <button onClick={() => toggleReason(rKey)} style={{ ...btnStyle, padding: "2px 6px", fontSize: 11 }}>{reasonOpen ? "收起思考" : "展开思考"}</button> : null}
                        <button onClick={() => void copyText(msg.content || "", `${activeSession?.id || "none"}::${activeTab}::${idx}`)} style={{ ...btnStyle, padding: "2px 6px", fontSize: 11 }}>{copiedKey === `${activeSession?.id || "none"}::${activeTab}::${idx}` ? "已复制" : "复制"}</button>
                        {isTool && (
                          <button onClick={() => manualSaveClue(fromId, msg.content || "")} style={{ ...btnStyle, padding: "2px 6px", fontSize: 11, background: "rgba(80,220,140,0.18)" }}>存入情报池</button>
                        )}
                        {isUser && activeTab !== "group_chat" && <button onClick={() => void editAndResend(idx)} style={{ ...btnStyle, padding: "2px 6px", fontSize: 11 }}>编辑重发</button>}
                        {activeTab !== "group_chat" && <button onClick={() => deleteMessage(idx)} style={{ ...btnStyle, padding: "2px 6px", fontSize: 11 }}>删除</button>}
                      </span>
                    </div>
                    {msg.reason && reasonOpen ? <div style={{ fontSize: 12, color: "#c9c2a3", marginBottom: 6, padding: "8px", borderRadius: 8, background: "rgba(0,0,0,0.2)", border: "1px solid rgba(255,255,255,0.06)" }}>思考：{msg.reason}</div> : null}
                    <div>{msg.content || (msg.streaming ? "..." : "")}</div>
                    {msg.pendingAction?.type === "delete-confirm" && (
                      <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
                        <button style={{ ...btnStyle, background: "rgba(255,90,90,0.18)" }} disabled={sandboxBusy} onClick={() => void approvePendingDelete(activeTab, idx, msg.pendingAction!.command)}>确认执行删除</button>
                        <button style={btnStyle} disabled={sandboxBusy} onClick={() => void rejectPendingDelete(activeTab, idx, msg.pendingAction!.command)}>拒绝</button>
                      </div>
                    )}
                    {msg.pendingAction?.type === "install-confirm" && (
                      <div style={{ marginTop: 10, display: "flex", gap: 8 }}>
                        <button style={{ ...btnStyle, background: "rgba(80,220,140,0.18)" }} disabled={sandboxBusy} onClick={() => void approvePendingInstall(activeTab, idx, msg.pendingAction!.command)}>同意安装</button>
                        <button style={btnStyle} disabled={sandboxBusy} onClick={() => void rejectPendingInstall(activeTab, idx, msg.pendingAction!.command)}>拒绝</button>
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
  );
}
