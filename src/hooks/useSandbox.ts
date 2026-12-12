import { invoke } from "@tauri-apps/api/core";
import { buildFailureHint, guessTimeout } from "../utils/command";

export function useSandbox(props: any) {
  const { activeSession, activeSessionIdRef, workspaceMountRef, execModeRef, dockerNetworkRef, allowUnsandboxedRef, setSandboxBusyFor, isSandboxBusy, setLoadingAgents, appendMessage, updateMessageAt, postGroup, displayName, getAgent, startAgentRun, upsertAttempt } = props;

  const runSandboxCommand = async (agentId: string, command: string, allowDelete = false, sessionIdOverride?: string, timeoutSecs?: number) => {
    const sessionId = sessionIdOverride || activeSession?.id || activeSessionIdRef.current; if (!sessionId) return;
    setSandboxBusyFor(sessionId, agentId, true);
    setLoadingAgents((prev: any) => ({ ...prev, [agentId]: true }));
    appendMessage(sessionId, agentId, { role: "assistant", content: `[sandbox:${sessionId}] 准备执行...\n`, kind: "tool", timestamp: Date.now(), streaming: true });
    try {
      const outcome: any = await invoke("sandbox_exec", {
        agentId, sessionId, command, timeoutSecs: timeoutSecs ?? guessTimeout(command),
        // enabled=true 时始终透传字符串（含空串），由后端决定默认路径；
// enabled=false 时传 null，明确走 tmpfs。
        workspaceHostPath: workspaceMountRef.current.enabled
          ? workspaceMountRef.current.hostPath.trim()
          : null,
        allowDelete, execMode: execModeRef.current, dockerNetwork: dockerNetworkRef.current,
        unsandboxedAck: allowUnsandboxedRef?.current === true,
      });
      if (outcome?.status === "needs_confirm") {
        setSandboxBusyFor(sessionId, agentId, false);
        setLoadingAgents((prev: any) => ({ ...prev, [agentId]: false }));
        appendMessage(sessionId, agentId, { role: "assistant", kind: "tool", timestamp: Date.now(), content: `⚠️ 检测到危险/删除类命令，需要你的确认后才会执行。\n命令：${command}\n`, pendingAction: { type: "delete-confirm", command, requestedBy: agentId } });
        postGroup(sessionId, "system", `危险命令待确认（${agentId}）：${command}`, "approval");
        return;
      }
    } catch (error) {
      setSandboxBusyFor(sessionId, agentId, false);
      setLoadingAgents((prev: any) => ({ ...prev, [agentId]: false }));
      const errText = String(error);
      appendMessage(sessionId, agentId, { role: "assistant", kind: "tool", timestamp: Date.now(), content: `❌ 沙盒执行失败: ${errText}\n` });
      upsertAttempt?.(sessionId, { agentId, command, exitCode: null, ok: false, output: String(errText).slice(-65536) });
      const hint = buildFailureHint(errText, command, execModeRef.current);
      postGroup(sessionId, "system", `沙盒执行失败（${displayName(agentId)} / ${agentId}）：${errText}\n${hint}`, "error");
      const agent = getAgent(agentId);
      if (agent?.role === "worker") {
        const clippedLog = errText.length > 3000 ? errText.slice(-3000) : errText;
        void startAgentRun(sessionId, agentId, `[TOOL_RESULT]\nexit_code=error\ncommand=${command}\nlog:\n${clippedLog}\n\n命令执行失败。${hint}\n先根据错误换一种方法重试（最多 2 次），不要原样重跑同一命令；确实无法推进再输出 {"action":"report","outcome":"blocked","content":"失败原因 + 已试过什么 + 下一步建议"}。`, { silentUser: true });
      }
    }
  };

  const requestOrRunCommand = async (agentId: string, command: string, sessionIdOverride?: string, fromAgent = false, timeoutSecs?: number) => {
    const sessionId = sessionIdOverride || activeSession?.id || activeSessionIdRef.current; if (!sessionId) return;
    if (!fromAgent) appendMessage(sessionId, agentId, { role: "user", content: `/run ${command}`, kind: "chat" });
    else postGroup(sessionId, agentId, `请求执行命令：\`${command}\``, "tool_request");
    let verdict: any = { level: "allow" };
    try { verdict = await invoke("classify_command", { command }); } catch { /* 后端分类不可用时放行，由 sandbox_exec 兜底 needs_confirm */ }
    if (verdict?.level === "confirm" || verdict?.level === "blocked") {
      appendMessage(sessionId, agentId, { role: "assistant", kind: "tool", timestamp: Date.now(), content: `⚠️ 检测到危险/删除类命令，需要你的确认后才会执行。\n命令：${command}\n`, pendingAction: { type: "delete-confirm", command, requestedBy: agentId } });
      postGroup(sessionId, "system", `危险命令待确认（${agentId}）：${command}`, "approval");
      return;
    }
    await runSandboxCommand(agentId, command, false, sessionId, timeoutSecs);
  };

  const approvePendingDelete = async (agentId: string, msgIndex: number, command: string) => {
    if (!activeSession || isSandboxBusy(activeSession.id, agentId)) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m: any) => ({ ...m, content: (m.content || "") + "\n已确认，开始执行...\n", pendingAction: undefined }));
    postGroup(activeSession.id, "user", `已批准危险命令：${command}`, "approval", agentId);
    await runSandboxCommand(agentId, command, true, activeSession.id);
  };

  const rejectPendingDelete = async (agentId: string, msgIndex: number, command: string) => {
    if (!activeSession) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m: any) => ({ ...m, content: (m.content || "") + `\n已拒绝执行危险命令。\n命令：${command}\n`, pendingAction: undefined }));
    postGroup(activeSession.id, "user", `已拒绝危险命令：${command}`, "approval", agentId);
    const agent = getAgent(agentId);
    if (agent?.role === "worker") await startAgentRun(activeSession.id, agentId, `[SYSTEM] 用户拒绝了危险命令：${command}。请改用不删除/不破坏系统的方案，完成后 report。`, { silentUser: true });
  };

  const approvePendingInstall = async (agentId: string, msgIndex: number, command: string) => {
    if (!activeSession) return;
    updateMessageAt(activeSession.id, agentId, msgIndex, (m: any) => ({ ...m, content: (m.content || "") + "\n✅ 用户已手动处理安装，正在重新探测工具...\n", pendingAction: undefined }));
    postGroup(activeSession.id, "user", `用户已手动处理安装请求：${command}`, "approval", agentId);
    // 不执行命令；让 Agent 重新 which 探测，存在则继续，缺失则换路
    await startAgentRun(activeSession.id, "leader",
      `[INSTALL_HANDLED]\n用户已手动处理安装请求：${command}\n系统不会执行安装。请：\n1) 先派 Worker 用 run_shell 执行 "which <tool> || command -v <tool>" 探测；\n2) 存在 → 继续原任务；\n3) 不存在 → 改用 python3/socket/nc 或 search_kb 找替代，禁止再次对同一工具 request_install。`,
      { silentUser: true });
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
