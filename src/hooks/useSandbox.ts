import { invoke } from "@tauri-apps/api/core";
import type { Session, WorkspaceMount, ExecMode, DockerNetwork } from "../types";
import { buildFailureHint, needsDeleteConfirmation } from "../utils/command";

export function useSandbox(props: any) {
  const { activeSession, activeSessionIdRef, workspaceMountRef, execModeRef, dockerNetworkRef, sandboxBusy, setSandboxBusy, sandboxBusyRef, setLoadingAgents, appendMessage, updateMessageAt, postGroup, displayName, getAgent, startAgentRun } = props;

  const runSandboxCommand = async (agentId: string, command: string, allowDelete = false, sessionIdOverride?: string) => {
    const sessionId = sessionIdOverride || activeSession?.id || activeSessionIdRef.current; if (!sessionId) return;
    sandboxBusyRef.current = true; setSandboxBusy(true);
    setLoadingAgents((prev: any) => ({ ...prev, [agentId]: true }));
    appendMessage(sessionId, agentId, { role: "assistant", content: `[sandbox:${sessionId}] 准备执行...\n`, kind: "tool", streaming: true });
    try {
      await invoke("sandbox_exec", {
        agentId, sessionId, command, timeoutSecs: 120,
        workspaceHostPath: workspaceMountRef.current.enabled && workspaceMountRef.current.hostPath.trim() ? workspaceMountRef.current.hostPath.trim() : null,
        allowDelete, execMode: execModeRef.current, dockerNetwork: dockerNetworkRef.current,
      });
    } catch (error) {
      sandboxBusyRef.current = false; setSandboxBusy(false);
      setLoadingAgents((prev: any) => ({ ...prev, [agentId]: false }));
      const errText = String(error);
      appendMessage(sessionId, agentId, { role: "assistant", kind: "tool", content: `❌ 沙盒执行失败: ${errText}\n` });
      const hint = buildFailureHint(errText, command, execModeRef.current);
      postGroup(sessionId, "system", `沙盒执行失败（${displayName(agentId)} / ${agentId}）：${errText}\n${hint}`, "error");
      const agent = getAgent(agentId);
      if (agent?.role === "worker") {
        const clippedLog = errText.length > 3000 ? errText.slice(-3000) : errText;
        void startAgentRun(sessionId, agentId, `[TOOL_RESULT]\nexit_code=error\ncommand=${command}\nlog:\n${clippedLog}\n\n命令执行失败。${hint}\n请输出 report JSON，说明失败原因，并给出下一步建议。不要静默。`, { silentUser: true });
      }
    }
  };

  const requestOrRunCommand = async (agentId: string, command: string, sessionIdOverride?: string, fromAgent = false) => {
    const sessionId = sessionIdOverride || activeSession?.id || activeSessionIdRef.current; if (!sessionId) return;
    if (!fromAgent) appendMessage(sessionId, agentId, { role: "user", content: `/run ${command}`, kind: "chat" });
    else postGroup(sessionId, agentId, `请求执行命令：\`${command}\``, "tool_request");
    if (needsDeleteConfirmation(command)) {
      appendMessage(sessionId, agentId, { role: "assistant", kind: "tool", content: `⚠️ 检测到删除类命令，需要你的确认后才会执行。\n命令：${command}\n`, pendingAction: { type: "delete-confirm", command, requestedBy: agentId } });
      postGroup(sessionId, "system", `命令待确认（${agentId}）：${command}`, "approval");
      return;
    }
    await runSandboxCommand(agentId, command, false, sessionId);
  };

  const approvePendingDelete = async (agentId: string, msgIndex: number, command: string) => {
    if (sandboxBusy || !activeSession) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m: any) => ({ ...m, content: (m.content || "") + "\n已确认，开始执行...\n", pendingAction: undefined }));
    postGroup(activeSession.id, "user", `已批准删除命令：${command}`, "approval", agentId);
    await runSandboxCommand(agentId, command, true, activeSession.id);
  };

  const rejectPendingDelete = async (agentId: string, msgIndex: number, command: string) => {
    if (!activeSession) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m: any) => ({ ...m, content: (m.content || "") + `\n已拒绝执行删除命令。\n命令：${command}\n`, pendingAction: undefined }));
    postGroup(activeSession.id, "user", `已拒绝删除命令：${command}`, "approval", agentId);
    const agent = getAgent(agentId);
    if (agent?.role === "worker") await startAgentRun(activeSession.id, agentId, `[SYSTEM] 用户拒绝了删除命令：${command}。请改用不删除的方案，完成后 report。`, { silentUser: true });
  };

  const approvePendingInstall = async (agentId: string, msgIndex: number, command: string) => {
    if (sandboxBusy || !activeSession) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m: any) => ({ ...m, content: (m.content || "") + "\n已确认，开始执行安装...\n", pendingAction: undefined }));
    postGroup(activeSession.id, "user", `已批准安装工具：${command}`, "approval", agentId);
    await runSandboxCommand(agentId, command, true, activeSession.id);
    setTimeout(() => {
      void startAgentRun(activeSession.id, "leader", `[SYSTEM] 用户已同意执行安装命令：${command}。请检查安装结果并继续推进任务。`, { silentUser: true });
    }, 2000);
  };

  const rejectPendingInstall = async (agentId: string, msgIndex: number, command: string) => {
    if (!activeSession) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m: any) => ({ ...m, content: (m.content || "") + `\n已拒绝执行安装。\n`, pendingAction: undefined }));
    postGroup(activeSession.id, "user", `已拒绝安装工具：${command}`, "approval", agentId);
    const agent = getAgent(agentId);
    if (agent?.role === "worker") await startAgentRun(activeSession.id, agentId, `[SYSTEM] 用户拒绝了安装命令：${command}。请尝试使用已有工具（如 python3 或 nc）绕过，或执行其他命令。`, { silentUser: true });
  };

  return { runSandboxCommand, requestOrRunCommand, approvePendingDelete, rejectPendingDelete, approvePendingInstall, rejectPendingInstall };
}
