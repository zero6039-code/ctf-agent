import type { ActionCtx } from "./types";
import { MAX_AUTO_NUDGE } from "../constants";

export async function handleInstall(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, agent, action, postGroup, appendMessage, startAgentRun, handledActionsRef, bumpRetry } = ctx;
  const tool = String(action.tool || action.name || "").trim();
  const reason = String(action.reason || action.content || "").trim();
  const command = String(action.command || action.cmd || "").trim();

  // 内建原生 action 不是可安装软件包，直接拒绝，避免死循环
  const BUILTIN_ACTIONS = new Set([
    "run_shell","clue","report","request_web","web_search","request_install",
    "message","claim_task","search_kb","inspect_attempt",
    "delegate","delegate_batch","plan","task_update","summary",
    "connect_start","connect_send","connect_recv","connect_stop",
    "debug_start","debug_bp","debug_continue","debug_step","debug_exec","debug_stop",
  ]);
  const reqNames = tool.split(/[,\s\/]+/).filter(Boolean);
  const builtinHit = reqNames.filter((n) => BUILTIN_ACTIONS.has(n));
  if (builtinHit.length) {
    postGroup(sessionId, "system",
      `[INSTALL_REJECTED] ${builtinHit.join(", ")} 是系统内建原生 action，不是可安装的外部软件包，无需 request_install。请直接以 action 名调用（例如 {"action":"debug_start","bin_id":"...","binary":"..."}），不要写进 run_shell 的 command。若是 gdb 本体缺失，请先用 run_shell 执行 "which gdb || echo MISSING" 确认后再申请安装 gdb 包（不是 debug_*）。`,
      "error", agentId);
    await startAgentRun(sessionId, agentId,
      `[SYSTEM] ${builtinHit.join(", ")} 是原生 action，不可安装。立即改用对应 action 直接调用；如缺的是 gdb 本体，先 run_shell 探测 which gdb 再决定是否需要 request_install gdb。`,
      { silentUser: true });
    return;
  }

  const installRequestKey = `install-req:${sessionId}:${agentId}:${tool}`;
  const nowTs = Date.now();
  const prevReq = handledActionsRef.current[installRequestKey] || 0;
  if (nowTs - prevReq < 15000) {
    const attempts = bumpRetry(`nudge:${sessionId}:${agentId}:install:${tool}`);
    if (attempts > MAX_AUTO_NUDGE) {
      postGroup(sessionId, "system", `${agent?.name || agentId} 已连续 ${MAX_AUTO_NUDGE} 次重复申请安装 ${tool}，已停止自动纠正。请手动决定是否安装。`, "error", agentId);
    } else {
      postGroup(sessionId, agentId, `拒绝重复申请安装：${tool}。请立刻改用 python3 或 nc 等替代方案。（第 ${attempts}/${MAX_AUTO_NUDGE} 次）`, "error");
      await startAgentRun(sessionId, agentId, `[SYSTEM] 你正在反复申请安装 ${tool}，这已经被系统拦截。禁止再次申请。立刻使用 python3 编写替代脚本，或直接使用 nc。`, { silentUser: true });
    }
    return;
  }
  handledActionsRef.current[installRequestKey] = nowTs;

  if (agent.role === "worker") {
    postGroup(sessionId, agentId, `申请安装工具：${tool}，原因：${reason}，等待指挥官评估。`, "install_request", "leader");
    await startAgentRun(sessionId, "leader", `[INSTALL_REQUEST]\nfrom: ${agent.name} (${agent.id})\ntool: ${tool}\nreason: ${reason}\ncommand: ${command}\n\n请指挥官评估：\n1. 是否真的缺失该工具？是否可以用 python3/socket 或 nc 绕过？\n2. 如果必须安装，请输出 JSON: {"action":"request_install","tool":"${tool}","reason":"${reason}","command":"${command}"}。系统会向用户弹出「手动安装」提示卡片，但**不会执行任何安装命令**，需用户自行在 WSL 终端执行（如 sudo apt install -y ${tool}）。用户点[我已装好]后，你要重新 which 探测；不存在就换 python3/nc 方案，禁止重复申请同一工具。`, { silentUser: true });
  } else {
    appendMessage(sessionId, "leader", { role: "assistant", kind: "tool", timestamp: Date.now(), content: `⚠️ 申请安装工具：${tool}\n原因：${reason}\n建议命令：${command}\n`, pendingAction: { type: "install-confirm", tool, command, requestedBy: "leader" } });
    postGroup(sessionId, "leader", `已请求安装工具：${tool}，请在【指挥官】窗口点击同意或拒绝。`, "install_request", "user");
  }
}
