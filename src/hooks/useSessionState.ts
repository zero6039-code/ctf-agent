import { useState, useRef, useEffect } from "react";
import type { Session, ChatMessage } from "../types";
import { makeSession } from "../utils/session";

export function useSessionState() {
  const [sessions, _setSessions] = useState<Session[]>([makeSession("HTB: Lame")]);
  const sessionsRef = useRef<Session[]>(sessions);
  const [activeSessionId, setActiveSessionId] = useState<string>("");
  const activeSessionIdRef = useRef<string>("");

  const setSessions = (updater: React.SetStateAction<Session[]>) => {
    _setSessions((prev) => {
      const next = typeof updater === "function" ? (updater as (p: Session[]) => Session[])(prev) : updater;
      sessionsRef.current = next;
      return next;
    });
  };

  useEffect(() => { sessionsRef.current = sessions; }, [sessions]);
  useEffect(() => { activeSessionIdRef.current = activeSessionId; }, [activeSessionId]);
  useEffect(() => { if (!activeSessionId && sessions.length > 0) setActiveSessionId(sessions[0].id); }, [activeSessionId, sessions]);

  const activeSession = sessions.find(s => s.id === activeSessionId) || sessions[0];
  const activeTab = activeSession?.activeTab || "leader";
  const currentMessages = activeSession?.chats?.[activeTab] || [];
  const sandboxSessionId = activeSession?.id || "default";

  const getSession = (sessionId: string) => sessionsRef.current.find(s => s.id === sessionId);

  const appendMessage = (sessionId: string, agentId: string, msg: ChatMessage) => {
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      const chats = { ...(s.chats || {}) };
      const arr = [...(chats[agentId] || [])]; arr.push({ timestamp: Date.now(), ...msg });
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
      if (s.id !== sessionId) return s;
      const chats = { ...(s.chats || {}) };
      const arr = [...(chats[agentId] || [])];
      if (arr[index]) arr[index] = updater({ ...arr[index] });
      chats[agentId] = arr; return { ...s, chats };
    }));
  };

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

  // 语义压缩结果：整体替换而不是继续追加，避免摘要无限增长。
  const setSessionSummary = (sessionId: string, agentId: string, content: string) => {
    const text = (content || "").replace(/\s+/g, " ").trim();
    if (!text) return;
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      return { ...s, summaries: { ...(s.summaries || {}), [agentId]: text } };
    }));
  };

  return {
    sessions, setSessions, sessionsRef,
    activeSessionId, setActiveSessionId, activeSessionIdRef,
    activeSession, activeTab, currentMessages, sandboxSessionId,
    getSession, appendMessage, updateLastAssistantMessage, updateMessageAt, updateSessionSummary, setSessionSummary
  };
}
