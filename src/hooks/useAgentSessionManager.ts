import { invoke } from "@tauri-apps/api/core";
import type { Agent } from "../types";
import { makeSession } from "../utils/session";
import { WORKER_PROMPT } from "../prompts";

export function useAgentSessionManager(props: any) {
  const {
    sessions, sessionsRef, setSessions, setActiveSessionId, persistConfig,
    agents, agentsRef, setAgents, setDialog, dialog, activeSessionId,
    workspaceMount, workspaceMountRef, execMode, execModeRef, dockerNetwork, dockerNetworkRef,
    setSessionMenu, setAgentMenu
  } = props;

  const createNewSession = async () => {
    const existing = sessionsRef.current;
    const first = existing[0];
    const firstMsgs = first ? Object.values(first.chats || {}).flat().filter((m: any) => m.kind !== 'tool') : [];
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
    const target = sessions.find((s: any) => s.id === sessionId);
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
    const nextSessions = sessions.filter((s: any) => s.id !== sessionId);
    const nextActive = activeSessionId === sessionId ? (nextSessions[0]?.id || "") : activeSessionId;
    setSessions(nextSessions);
    setActiveSessionId(nextActive);
    try { await persistConfig(agents, nextSessions, nextActive, workspaceMount, execMode, dockerNetwork); } catch (e) { console.warn("删除会话后保存失败", e); }
  };

  const renameSessionById = (sessionId: string) => {
    const target = sessions.find((s: any) => s.id === sessionId);
    if (!target) return;
    setDialog({ type: "rename-session", sessionId, value: target.name });
  };

  const addAgent = async () => {
    const currentAgents = agentsRef.current;
    const currentSessions = sessionsRef.current;
    
    // 提取所有既有 Agent 的名字数字（忽略 ID，只看名字里的数字）
    const existingNums = currentAgents
      .filter((a: any) => a.role === "worker")
      .map((a: any) => {
        const nameMatch = (a.name || "").match(/\d+/);
        if (nameMatch) return parseInt(nameMatch[0], 10);
        return 0;
      })
      .filter((n: any) => n > 0);
    
    // 寻找最小的空缺编号
    let n = 1;
    while (existingNums.includes(n)) n++;
    
    const newId = `agent-${Date.now()}`; // 使用带时间戳的 ID 绝对防冲突
    const newAgent: Agent = { id: newId, name: `Agent ${n}`, role: "worker", apiKey: "", baseUrl: "https://integrate.api.nvidia.com/v1", model: "openai/gpt-oss-120b", systemPrompt: WORKER_PROMPT };
    
    const nextAgents = [...currentAgents, newAgent];
    const nextSessions = currentSessions.map((session: any) => {
      const chats = { ...(session.chats || {}) };
      chats[newId] = [{ role: "assistant", content: `我是 Agent ${n}，待命中。`, kind: "chat" as const }];
      return { ...session, chats };
    });
    
    setAgents(nextAgents);
    setSessions(nextSessions);
    try { await persistConfig(nextAgents, nextSessions, activeSessionId, workspaceMount, execMode, dockerNetwork); } catch (e) { console.warn(e); }
  };

  const requestDeleteAgent = async (agentId: string) => {
    const target = agents.find((a: any) => a.id === agentId);
    if (!target || target.role !== "worker") return;
    const ok = await new Promise<boolean>(resolve => props.setDialog({ type: "confirm", message: `删除 ${target.name}？该 Agent 的配置和聊天记录将被彻底移除。`, resolve }));
  if (!ok) return;
    
    const nextAgents = agents.filter((a: any) => a.id !== agentId);
    const nextSessions = sessions.map((session: any) => {
      const chats = { ...(session.chats || {}) };
      delete chats[agentId];
      // 把活跃的 Tab 切回 leader
      return { ...session, chats, activeTab: session.activeTab === agentId ? "leader" : session.activeTab };
    });
    
    setAgents(nextAgents);
    setSessions(nextSessions);
    void persistConfig(nextAgents, nextSessions, activeSessionId, workspaceMount, execMode, dockerNetwork).catch(console.warn);
  };

  const openAgentMenu = (e: React.MouseEvent, agentId: string) => {
    e.preventDefault();
    e.stopPropagation();
    const agent = agents.find((a: any) => a.id === agentId);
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



  return {
    createNewSession, requestDeleteSession, confirmDeleteSession, renameSessionById,
    addAgent, requestDeleteAgent, openAgentMenu, openSessionMenu
  };
}
