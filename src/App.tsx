import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

import type { WorkspaceMount, ExecMode, DockerNetwork } from "./types";
import MainView from "./components/MainView";
import { DEFAULT_WORKSPACE_MOUNT } from "./constants";
import { useAgentState } from "./hooks/useAgentState";
import { useSessionState } from "./hooks/useSessionState";
import { useAppConfig } from "./hooks/useAppConfig";
import { useTasksAndClues } from "./hooks/useTasksAndClues";
import { useSandbox } from "./hooks/useSandbox";
import { useAgentRunner } from "./hooks/useAgentRunner";
import { useListeners } from "./hooks/useListeners";
import { useAgentSessionManager } from "./hooks/useAgentSessionManager";
import { useUserActions } from "./hooks/useUserActions";
import { resolveBackupKey } from "./utils/providers";

function App() {
  const { agents, setAgents, agentsRef, loadingAgents, setLoadingAgents, loadingAgentsRef, getAgent } = useAgentState();
  const { 
    sessions, setSessions, sessionsRef, activeSessionId, setActiveSessionId, activeSessionIdRef,
    activeSession, activeTab, currentMessages, sandboxSessionId, getSession,
    appendMessage, updateLastAssistantMessage, updateMessageAt, updateSessionSummary, setSessionSummary
  } = useSessionState();

  const workspaceMountRef = useRef<WorkspaceMount>(DEFAULT_WORKSPACE_MOUNT);
  const agentRunnerRef = useRef<any>({});
  const cancelledAgentsRef = useRef<Record<string, boolean>>({});
  const handledActionsRef = useRef<Record<string, number>>({});
  const retryCountsRef = useRef<Record<string, number>>({});
  const consecutiveFailuresRef = useRef<Record<string, number>>({});
  const latestAgentTextRef = useRef<Record<string, {content:string; reason:string; toolCalls?: any[]}>>({});
  const handleCompletedAgentMessageRef = useRef<(sessionId:string, agentId:string, content:string, toolCalls?: any[])=>Promise<void>>(async()=>{});

  const [workspaceMount, setWorkspaceMount] = useState<WorkspaceMount>(DEFAULT_WORKSPACE_MOUNT);
  const [execMode, setExecMode] = useState<ExecMode>("docker");
  const execModeRef = useRef<ExecMode>("docker");
  const [allowUnsandboxed, setAllowUnsandboxed] = useState(false);
  const allowUnsandboxedRef = useRef(false);
  const [dockerNetwork, setDockerNetwork] = useState<DockerNetwork>("bridge");
  const dockerNetworkRef = useRef<DockerNetwork>("bridge");
  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const appWindow = (() => { try { return (window as any).__TAURI_INTERNALS__ ? getCurrentWindow() : null; } catch { return null; } })();
  const [isMaximized, setIsMaximized] = useState(false);
  const [inputText, setInputText] = useState("");
  
  // 沙盒锁按 sessionId::agentId 隔离：不同 Agent / 不同会话可以并行执行命令。
  const [sandboxBusyMap, setSandboxBusyMap] = useState<Record<string, boolean>>({});
  const sandboxBusyMapRef = useRef<Record<string, boolean>>({});
  const sandboxBusyKey = (sessionId: string, agentId: string) => `${sessionId}::${agentId}`;
  const setSandboxBusyFor = (sessionId: string, agentId: string, busy: boolean) => {
    const key = sandboxBusyKey(sessionId, agentId);
    const next = { ...sandboxBusyMapRef.current };
    if (busy) next[key] = true; else delete next[key];
    sandboxBusyMapRef.current = next;
    setSandboxBusyMap(next);
  };
  const isSandboxBusy = (sessionId: string, agentId: string) => !!sandboxBusyMapRef.current[sandboxBusyKey(sessionId, agentId)];
  // 备用 API Key 池：额度用尽时按顺序取用，取用后自动移除并替换对应 Agent 的 Key / Base URL / Model。
  const [backupKeys, setBackupKeys] = useState<string[]>([]);
  const backupKeysRef = useRef<string[]>([]);
  useEffect(() => { backupKeysRef.current = backupKeys; }, [backupKeys]);
  const [sessionMenu, setSessionMenu] = useState<{ x: number; y: number; sessionId: string } | null>(null);
  const [agentMenu, setAgentMenu] = useState<{ x: number; y: number; agentId: string } | null>(null);
  const [dialog, setDialog] = useState<null | { type: "notice"; title: string; message: string } | { type: "confirm"; title?: string; message: string; okText?: string; resolve: (v: boolean) => void } | { type: "delete-session"; sessionId: string; name: string; cleanupContainer: boolean } | { type: "rename-session"; sessionId: string; value: string } | { type: "rename-agent"; agentId: string; value: string }>(null);

  const [openReasonKeys, setOpenReasonKeys] = useState<Record<string, boolean>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => { workspaceMountRef.current = workspaceMount; }, [workspaceMount]);
  useEffect(() => { execModeRef.current = execMode; }, [execMode]);
  useEffect(() => { allowUnsandboxedRef.current = allowUnsandboxed; }, [allowUnsandboxed]);
  useEffect(() => { dockerNetworkRef.current = dockerNetwork; }, [dockerNetwork]);
  // UI 禁用态：只代表“当前激活会话 + 当前 Tab 的 Agent”是否在跑沙盒命令。
  const sandboxBusy = !!(activeSession && activeTab && sandboxBusyMap[sandboxBusyKey(activeSession.id, activeTab)]);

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
    workspaceMount, setWorkspaceMount, execMode, setExecMode, dockerNetwork, setDockerNetwork,
    backupKeys, setBackupKeys, allowUnsandboxed, setAllowUnsandboxed
  });

  // 额度用尽时尝试从备用池取一个可解析的 Key：
  // - 成功：立刻替换该 Agent 的 apiKey / baseUrl / model，并持久化配置。
  // - 失败：返回 ok=false，由调用方在该 Agent 窗口明确报告“额度用完且无备用 Key”。
  const claimBackupKey = (agentId: string): { ok: boolean; providerLabel?: string } => {
    const queue = backupKeysRef.current;
    for (let i = 0; i < queue.length; i++) {
      const resolved = resolveBackupKey(queue[i]);
      if (!resolved.ok) continue;
      const rest = queue.slice(0, i).concat(queue.slice(i + 1));
      backupKeysRef.current = rest;
      setBackupKeys(rest);
      const nextAgents = agentsRef.current.map((a) =>
        a.id === agentId ? { ...a, apiKey: resolved.key, baseUrl: resolved.baseUrl, model: resolved.model } : a
      );
      // 同步更新 ref：若两个 Agent 几乎同时额度用尽，第二次取 Key 必须看到第一次已写入的新配置。
      agentsRef.current = nextAgents;
      setAgents(nextAgents);
      // 用 ref 取最新会话/环境，避免旧闭包把配置回写成初始状态。
      void persistConfig(
        nextAgents,
        sessionsRef.current,
        activeSessionIdRef.current,
        workspaceMountRef.current,
        execModeRef.current,
        dockerNetworkRef.current,
        rest,
        allowUnsandboxedRef.current
      ).catch(console.warn);
      return { ok: true, providerLabel: resolved.providerLabel };
    }
    return { ok: false };
  };

  
  const handleSaveConfig = async () => { 
    try { 
      await persistConfig(agents, sessions, activeSessionId, workspaceMount, execMode, dockerNetwork); 
      setIsSettingsOpen(false); 
    } catch (e) { 
      alert("保存配置失败: " + e); 
    } 
  };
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







  const { updateTasks, upsertTask, upsertClue, upsertAttempt, extractCluesFromLog } = useTasksAndClues(setSessions);

  const manualSaveClue = (agentId: string, content: string) => {
    if (!activeSession) return;
    const title = `手动提取日志情报`;
    upsertClue(activeSession.id, { title, detail: content, source: agentId });
    postGroup(activeSession.id, "user", `已将日志手动存入情报池。`, "notice");
  };

  const { runSandboxCommand, requestOrRunCommand, approvePendingDelete, rejectPendingDelete, approvePendingInstall, rejectPendingInstall } = useSandbox({
    activeSession, activeSessionIdRef, workspaceMountRef, execModeRef, dockerNetworkRef, allowUnsandboxedRef, setSandboxBusyFor, isSandboxBusy,
    setLoadingAgents, appendMessage, updateMessageAt, postGroup, displayName, getAgent, upsertAttempt,
    startAgentRun: (...args: any[]) => agentRunnerRef.current.startAgentRun(...args)
  });

  const { startAgentRun, handleCompletedAgentMessage, compactSummary, reflectOnOutcome } = useAgentRunner({
    agentsRef, loadingAgents, setLoadingAgents, loadingAgentsRef, getAgent,
    sessions, setSessions, activeSessionId, setActiveSessionId, getSession,
    appendMessage, updateLastAssistantMessage, updateMessageAt, updateSessionSummary, setSessionSummary, postGroup,
    updateTasks, upsertTask, upsertClue, upsertAttempt, extractCluesFromLog, requestOrRunCommand, runSandboxCommand,
    handledActionsRef, retryCountsRef, consecutiveFailuresRef, isSandboxBusy, cancelledAgentsRef,
    claimBackupKey,
    execModeRef
  });

  agentRunnerRef.current = { startAgentRun };
  handleCompletedAgentMessageRef.current = handleCompletedAgentMessage;

  const {
    handleSend, stopAgentOutput, deleteMessage, handleSendPrefill
  } = useUserActions({
    inputText, setInputText, loadingAgents, sandboxBusy, activeTab, activeSession, agents,
    upsertClue, postGroup, requestOrRunCommand, appendMessage, setSessions, updateSessionSummary, compactSummary,
    startAgentRun, cancelledAgentsRef, setLoadingAgents, setActiveSessionId, retryCountsRef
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
    updateLastAssistantMessage, postGroup, handleCompletedAgentMessageRef, setSandboxBusyFor,
    isSandboxBusy, getSession, getAgent, extractCluesFromLog, upsertClue, upsertAttempt, execModeRef,
    consecutiveFailuresRef, agentsRef, loadingAgentsRef, startAgentRun, retryCountsRef, reflectOnOutcome
  });

  const isCurrentLoading = loadingAgents[activeTab] || false;
  const visibleMessages = currentMessages;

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
      allowUnsandboxed={allowUnsandboxed} setAllowUnsandboxed={setAllowUnsandboxed}
      backupKeys={backupKeys} setBackupKeys={setBackupKeys}
      appWindow={appWindow} isMaximized={isMaximized} setIsMaximized={setIsMaximized}
    />
  );
}

export default App;
