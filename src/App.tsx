import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";

import type { Agent, WorkspaceMount, ExecMode, DockerNetwork, PendingAction, ChatMessage, TaskItem, Session } from "./types";
import { LEADER_PROMPT, WORKER_PROMPT } from "./prompts";
import SettingsModal from "./components/SettingsModal";
import DialogBox from "./components/Dialog";
import Sidebar from "./components/Sidebar";
import MainView from "./components/MainView";
import { DEFAULT_AGENTS, DEFAULT_WORKSPACE_MOUNT } from "./constants";
import { useAgentState } from "./hooks/useAgentState";
import { useSessionState } from "./hooks/useSessionState";
import { useAppConfig } from "./hooks/useAppConfig";
import { useTasksAndClues } from "./hooks/useTasksAndClues";
import { useSandbox } from "./hooks/useSandbox";
import { useAgentRunner } from "./hooks/useAgentRunner";
import { useListeners } from "./hooks/useListeners";
import { useAgentSessionManager } from "./hooks/useAgentSessionManager";
import { useUserActions } from "./hooks/useUserActions";
import { cardStyle, btnStyle, inputStyle } from "./styles";
import MessageList from "./components/MessageList";
import { nowId } from "./utils/id";
import { makeSession } from "./utils/session";
import { needsDeleteConfirmation, buildFailureHint } from "./utils/command";
import { parseAction } from "./utils/parse";

function App() {
  console.log("=== 🚀 环境自检 ===");
  console.log("1. window.__TAURI_INTERNALS__ 是否存在:", !!(window as any).__TAURI_INTERNALS__);
  console.log("2. window.__TAURI__ 是否存在:", !!(window as any).__TAURI__);
  console.log("3. 当前 URL:", window.location.href);
  console.log("====================");
  const { agents, setAgents, agentsRef, loadingAgents, setLoadingAgents, loadingAgentsRef, getAgent } = useAgentState();
  const { 
    sessions, setSessions, sessionsRef, activeSessionId, setActiveSessionId, activeSessionIdRef,
    activeSession, activeTab, currentMessages, sandboxSessionId, getSession,
    appendMessage, updateLastAssistantMessage, updateMessageAt, updateSessionSummary
  } = useSessionState();

  const workspaceMountRef = useRef<WorkspaceMount>(DEFAULT_WORKSPACE_MOUNT);
  const sandboxRef = useRef<any>({});
  const agentRunnerRef = useRef<any>({});
  const cancelledAgentsRef = useRef<Record<string, boolean>>({});
  const handledActionsRef = useRef<Record<string, number>>({});
  const consecutiveFailuresRef = useRef<Record<string, number>>({});
  const latestAgentTextRef = useRef<Record<string, {content:string; reason:string}>>({});
  const handleCompletedAgentMessageRef = useRef<(sessionId:string, agentId:string, content:string)=>Promise<void>>(async()=>{});

  const [workspaceMount, setWorkspaceMount] = useState<WorkspaceMount>(DEFAULT_WORKSPACE_MOUNT);
  const [execMode, setExecMode] = useState<ExecMode>("wsl");
  const execModeRef = useRef<ExecMode>("wsl");
  const [dockerNetwork, setDockerNetwork] = useState<DockerNetwork>("bridge");
  const dockerNetworkRef = useRef<DockerNetwork>("bridge");
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const appWindow = (() => { try { return (window as any).__TAURI_INTERNALS__ ? getCurrentWindow() : null; } catch { return null; } })();
  const [isMaximized, setIsMaximized] = useState(false);
  const [inputText, setInputText] = useState("");
  
  const [sandboxBusy, setSandboxBusy] = useState(false);
  const sandboxBusyRef = useRef(false);
  const [sessionMenu, setSessionMenu] = useState<{ x: number; y: number; sessionId: string } | null>(null);
  const [agentMenu, setAgentMenu] = useState<{ x: number; y: number; agentId: string } | null>(null);
  const [dialog, setDialog] = useState<null | { type: "notice"; title: string; message: string } | { type: "delete-session"; sessionId: string; name: string; cleanupContainer: boolean } | { type: "rename-session"; sessionId: string; value: string } | { type: "rename-agent"; agentId: string; value: string }>(null);

  const [openReasonKeys, setOpenReasonKeys] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => { workspaceMountRef.current = workspaceMount; }, [workspaceMount]);
  useEffect(() => { execModeRef.current = execMode; }, [execMode]);
  useEffect(() => { dockerNetworkRef.current = dockerNetwork; }, [dockerNetwork]);
  useEffect(() => { sandboxBusyRef.current = sandboxBusy; }, [sandboxBusy]);

  const reasonKey = (sessionId: string, tab: string, idx: number) => `${sessionId}::${tab}::${idx}`;
  const toggleReason = (key: string) => setOpenReasonKeys(prev => ({ ...prev, [key]: !prev[key] }));
  const copyText = async (text: string, key: string) => {
    const value = text || "";
    try { await navigator.clipboard.writeText(value); } catch {
      const ta = document.createElement("textarea"); ta.value = value; ta.style.position = "fixed"; ta.style.opacity = "0";
      document.body.appendChild(ta); ta.select(); try { document.execCommand("copy"); } catch {} document.body.removeChild(ta);
    }
    setCopiedKey(key);
    window.setTimeout(() => setCopiedKey(prev => (prev === key ? null : prev)), 1200);
  };

  const { persistConfig } = useAppConfig({
    agents, setAgents, sessions, setSessions, activeSessionId, setActiveSessionId,
    workspaceMount, setWorkspaceMount, execMode, setExecMode, dockerNetwork, setDockerNetwork
  });

  
  const handleSaveConfig = async () => { 
    try { 
      await persistConfig(agents, sessions, activeSessionId, workspaceMount, execMode, dockerNetwork); 
      setIsSettingsOpen(false); 
    } catch (e) { 
      alert("保存配置失败: " + e); 
    } 
  };
  const updateAgentField = (id: string, field: keyof Agent, value: string) => { setAgents(prev => prev.map(a => (a.id === id ? { ...a, [field]: value } : a))); };
  const setActiveTab = (tabId: string) => { if (!activeSession) return; setSessions(prev => prev.map(s => s.id === activeSession.id ? { ...s, activeTab: tabId } : s)); };

  const displayName = (id?: string) => {
    if (!id) return "";
    if (id === "leader") return "指挥官";
    if (id === "group_chat") return "群聊";
    if (id === "user") return "你";
    if (id === "system") return "系统";
    const a = agentsRef.current.find(x => x.id === id);
    return a?.name || id;
  };
  const postGroup = (sessionId: string, from: string, content: string, meta?: string, to?: string) => { appendMessage(sessionId, "group_chat", { role: "assistant", kind: "chat", from, to, meta, content }); };







  const { updateTasks, upsertTask, upsertClue, extractCluesFromLog } = useTasksAndClues(sessions, setSessions);

  const manualSaveClue = (agentId: string, content: string) => {
    if (!activeSession) return;
    const title = `手动提取日志情报`;
    upsertClue(activeSession.id, { title, detail: content, source: agentId });
    postGroup(activeSession.id, "user", `已将日志手动存入情报池。`, "notice");
  };

  const { runSandboxCommand, requestOrRunCommand, approvePendingDelete, rejectPendingDelete, approvePendingInstall, rejectPendingInstall } = useSandbox({
    activeSession, activeSessionIdRef, workspaceMountRef, execModeRef, dockerNetworkRef, sandboxBusy, setSandboxBusy, sandboxBusyRef,
    setLoadingAgents, appendMessage, updateMessageAt, postGroup, displayName, getAgent,
    startAgentRun: (...args: any[]) => agentRunnerRef.current.startAgentRun(...args)
  });

  const { startAgentRun, handleCompletedAgentMessage } = useAgentRunner({
    agentsRef, loadingAgents, setLoadingAgents, loadingAgentsRef, getAgent,
    sessions, setSessions, activeSessionId, setActiveSessionId, getSession,
    appendMessage, updateLastAssistantMessage, updateMessageAt, updateSessionSummary, postGroup,
    updateTasks, upsertTask, upsertClue, extractCluesFromLog, requestOrRunCommand, runSandboxCommand,
    handledActionsRef, consecutiveFailuresRef, sandboxBusy, sandboxBusyRef
  });

  agentRunnerRef.current = { startAgentRun };
  handleCompletedAgentMessageRef.current = handleCompletedAgentMessage;

  const {
    handleSend, stopAgentOutput, deleteMessage, editAndResend, handleSendPrefill, redoLast
  } = useUserActions({
    inputText, setInputText, loadingAgents, sandboxBusy, activeTab, activeSession, agents,
    upsertClue, postGroup, requestOrRunCommand, appendMessage, setSessions, updateSessionSummary,
    startAgentRun, cancelledAgentsRef, setLoadingAgents, setActiveSessionId
  });

  const {
    createNewSession, requestDeleteSession, confirmDeleteSession, renameSessionById,
    addAgent, requestDeleteAgent, openAgentMenu, openSessionMenu
  } = useAgentSessionManager({
    sessions, sessionsRef, setSessions, setActiveSessionId, persistConfig,
    agents, agentsRef, setAgents, setDialog, dialog, activeSessionId,
    workspaceMount, workspaceMountRef, execMode, execModeRef, dockerNetwork, dockerNetworkRef,
    setSessionMenu, setAgentMenu
  });

  useListeners({
    setSessions, setLoadingAgents, activeSessionIdRef, latestAgentTextRef, cancelledAgentsRef,
    updateLastAssistantMessage, postGroup, handleCompletedAgentMessageRef, sandboxBusyRef,
    setSandboxBusy, getSession, getAgent, extractCluesFromLog, upsertClue, execModeRef,
    consecutiveFailuresRef, agentsRef, loadingAgentsRef, startAgentRun
  });

  const leaderName = agents.find(a => a.id === "leader")?.name || "指挥官";
  const activeAgentName = agents.find(a => a.id === activeTab)?.name || activeTab;
  const isCurrentLoading = loadingAgents[activeTab] || false;
  const visibleMessages = currentMessages;
  const activeClues = activeSession?.clues || [];

  return (
    <MainView
      sessions={sessions} activeSessionId={activeSessionId} setActiveSessionId={setActiveSessionId}
      openSessionMenu={openSessionMenu} createNewSession={createNewSession} sandboxSessionId={sandboxSessionId}
      execMode={execMode} dockerNetwork={dockerNetwork} workspaceMount={workspaceMount}
      setIsSettingsOpen={setIsSettingsOpen} addAgent={addAgent} activeSession={activeSession}
      activeTab={activeTab} setActiveTab={setActiveTab} agents={agents} loadingAgents={loadingAgents}
      openAgentMenu={openAgentMenu} displayName={displayName} visibleMessages={visibleMessages}
      copiedKey={copiedKey} openReasonKeys={openReasonKeys} copyText={copyText} toggleReason={toggleReason}
      deleteMessage={deleteMessage} handleSendPrefill={handleSendPrefill} approvePendingDelete={approvePendingDelete}
      rejectPendingDelete={rejectPendingDelete} approvePendingInstall={approvePendingInstall}
      rejectPendingInstall={rejectPendingInstall} manualSaveClue={manualSaveClue} sandboxBusy={sandboxBusy}
      reasonKey={reasonKey} inputText={inputText} setInputText={setInputText} isCurrentLoading={isCurrentLoading}
      handleSend={handleSend} stopAgentOutput={stopAgentOutput} sessionMenu={sessionMenu} setSessionMenu={setSessionMenu}
      renameSessionById={renameSessionById} requestDeleteSession={requestDeleteSession} agentMenu={agentMenu}
      setAgentMenu={setAgentMenu} requestDeleteAgent={requestDeleteAgent} dialog={dialog} setDialog={setDialog}
      setSessions={setSessions} setAgents={setAgents} persistConfig={persistConfig}
      confirmDeleteSession={confirmDeleteSession} isSettingsOpen={isSettingsOpen} setExecMode={setExecMode}
      setDockerNetwork={setDockerNetwork} setWorkspaceMount={setWorkspaceMount} handleSaveConfig={handleSaveConfig}
      appWindow={appWindow} isMaximized={isMaximized} setIsMaximized={setIsMaximized}
    />
  );
}

export default App;
