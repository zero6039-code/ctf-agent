import type { ActionCtx } from "./types";
import { violatesSandboxPolicy } from "../sandboxPolicy";

const normalizeCmd = (c: string) => c.trim().replace(/\s+/g, " ");
const DUP_WINDOW_MS = 10 * 60 * 1000;

export async function handleRunShell(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, agent, action, postGroup, requestOrRunCommand, startAgentRun, getSession } = ctx;
  const cmd = String(action.command || action.cmd || "").trim();
  if (!cmd) return;

  // 防上下文爆炸：拦截巨型命令
  if (cmd.length > 1500) {
    postGroup(sessionId, "system", `${agent.name} 输出了过长的命令 (${cmd.length} 字符)，系统已拦截以防上下文爆炸。`, "error", agentId);
    await startAgentRun(sessionId, agentId, `[SYSTEM_NUDGE] 你的命令过长（${cmd.length}字符），导致系统无法安全执行。\n请将复杂交互拆分为多步，或者精简你的 Python 代码（去掉冗余的 print 和 try-catch）。确保核心逻辑在 40 行以内。`, { silentUser: true });
    return;
  }

  const violation = violatesSandboxPolicy(cmd);
  if (violation) {
    postGroup(sessionId, "system", `已拦截违反沙盒策略的命令：${violation}`, "error", agentId);
    await startAgentRun(sessionId, agentId,
      `[SYSTEM] 你的命令被拦截：${violation}\n请立即改用允许的工具重新输出一个 run_shell。`,
      { silentUser: true });
    return;
  }

  const norm = normalizeCmd(cmd);
  const now = Date.now();
  const dup = (getSession(sessionId)?.attempts || [])
    .slice(-40)
    .find((a: any) => !a.ok && normalizeCmd(String(a.command || "")) === norm && now - a.createdAt < DUP_WINDOW_MS);
  if (dup) {
    postGroup(sessionId, "system", `⚠️ 该命令 10 分钟内已失败过一次（退出码 ${dup.exitCode}），结果大概率不会变，已拦截重复执行。`, "notice", agentId);
    await startAgentRun(sessionId, agentId,
      `[SYSTEM] 你的命令与刚才失败过的命令完全相同，已被拦截：\n${cmd}\n失败输出片段：${String(dup.output || "").slice(-300)}\n请基于这个已知结果修改命令或换思路，不要原样重试。`,
      { silentUser: true });
    return;
  }

  postGroup(sessionId, agentId, `收到，准备执行命令：${cmd}`, "run_shell");
  const raw = Number(action.timeout_secs);
  const timeoutSecs = Number.isFinite(raw) ? Math.min(600, Math.max(10, Math.round(raw))) : undefined;
  await requestOrRunCommand(agentId, cmd, sessionId, true, timeoutSecs);
}
