import type { ActionCtx } from "./types";
import { violatesSandboxPolicy } from "../sandboxPolicy";
import { spanStart } from "../trace";

const normalizeCmd = (c: string) => c.trim().replace(/\s+/g, " ");
// run_shell 参数严格契约：command/cmd 至少一个非空 string；timeout_secs 为数字或纯数字串
type RunShellArgs = { command?: string; cmd?: string; timeout_secs?: number | string };
function validateRunShell(a: any): { ok: true; args: RunShellArgs } | { ok: false; error: string } {
  if (!a || typeof a !== "object" || Array.isArray(a))
    return { ok: false, error: "(root): 参数必须是对象" };
  const { command, cmd, timeout_secs } = a;
  if (command !== undefined && typeof command !== "string")
    return { ok: false, error: "command: 必须是字符串" };
  if (cmd !== undefined && typeof cmd !== "string")
    return { ok: false, error: "cmd: 必须是字符串" };
  const c = command ?? cmd;
  if (typeof c !== "string" || c.trim().length === 0)
    return { ok: false, error: "command/cmd: 必须是非空字符串" };
  if (c.length > 20000)
    return { ok: false, error: "command: 超过 20000 字符" };
  if (timeout_secs !== undefined) {
    const n = typeof timeout_secs === "number" ? timeout_secs : Number(timeout_secs);
    if (!Number.isFinite(n)) return { ok: false, error: "timeout_secs: 必须是数字" };
  }
  return { ok: true, args: { command, cmd, timeout_secs } };
}

const DUP_WINDOW_MS = 10 * 60 * 1000;
const SOFT_LIMIT = 1500;   // 超过则自动落盘执行，不拒绝
const HARD_LIMIT = 20000;  // 真正离谱才拦
const LOOP_BREAKER_THRESHOLD = 5;
const LOOP_BREAKER_WINDOW_MS = 30 * 60 * 1000;

// 基于命令内容的稳定哈希：同一条长命令落到同一路径，保证失败去重可命中
function hashCmd(s: string): string {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}

// 轻量语义指纹：不依赖 crypto，渲染进程可用
function semanticFingerprint(cmd: string): string {
  // worker 首行声明 # intent: xxx 时跨工具折叠，供 LOOP_BREAKER 判死路；否则走原字符串指纹。
  const m = cmd.match(/^\s*#\s*intent:\s*([A-Za-z0-9_.\-]+)/i);
  if (m) return `intent:${m[1].toLowerCase()}`;
  return cmd
    .replace(/0x[0-9a-f]{2}/gi, "0xHH")
    .replace(/b'[^']*'/g, "b'...'")
    .replace(/\b(vt100|xterm[-\w]*)\b/gi, "<TERM>")
    .replace(/\b\d{2,}\b/g, "N")
    .replace(/\s+/g, " ").trim().toLowerCase();
}

// 整条命令原样落盘为 bash 脚本再执行，对解释器类型无假设
function wrapToScriptFile(cmd: string): { wrapped: string; path: string } {
  const h = hashCmd(cmd);
  const path = `/tmp/.autogen_${h}.sh`;
  let delim = `CTFEOF_${h}`;
  while (cmd.includes(delim)) delim += "_X"; // 防定界符冲突
  return { wrapped: `cat > ${path} << '${delim}'\n${cmd}\n${delim}\nbash ${path}`, path };
}

// 从 attempts 反推本会话已确认缺失的工具（requestOrRunCommand 无返回值，无法就地捕获 stdout）
function findMissingToolViolation(getSession: any, sessionId: string, cmd: string): string | null {
  const attempts = (getSession(sessionId)?.attempts || []).slice(-80);
  const missing = new Set<string>();
  for (const a of attempts) {
    if (a.ok) continue;
    const c = String(a.command || "").replace(/^\s*#.*$/gm, "").trim();
    if (/^which\s/.test(c) && /MISSING/i.test(String(a.output || ""))) {
      const req = c.replace(/^which\s+/, "").split(/[|;&\s]+/).filter(Boolean);
      const out = String(a.output || "");
      for (const t of req) if (!new RegExp(`(^|/)${t}(\\s|$)`, "i").test(out)) missing.add(t);
    }
    if (a.exitCode === 127) {
      const first = c.split(/\s+/)[0]?.split("/").pop();
      if (first) missing.add(first);
    }
  }
  if (missing.size === 0) return null;
  const head = cmd.replace(/^\s*#.*$/gm, "").trim().split(/\s+/)[0]?.split("/").pop();
  if (head && missing.has(head)) return `${head} 本会话已确认不存在（exit 127 或 which MISSING），禁止再调用；请走已确认可用的替代工具。`;
  return null;
}

// 多命令拼接：每条独立执行、失败不阻断、退出码逐条可见；单条原样返回。
function joinCommands(cmds: string[]): string {
  if (cmds.length === 1) return cmds[0];
  return cmds
    .map((c, i) => `{ ${c.trim().replace(/;+\s*$/, "")}; }; ec=$?; echo "[c${i + 1} exit=$ec]"`)
    .join("; ");
}

export async function handleRunShell(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, agent, action, postGroup, requestOrRunCommand, startAgentRun, getSession, upsertTask } = ctx;

  // 模型输出契约校验：拒绝非字符串 command、非法 timeout_secs
  const parsed = validateRunShell(action);
  if (!parsed.ok) {
    const msg = parsed.error;
    spanStart("run_shell_reject", { agentId, reason: msg }).end("skip");
    postGroup(sessionId, "system", `工具参数不合法，已拒绝执行：${msg}`, "error", agentId);
    await startAgentRun(sessionId, agentId,
      `[SYSTEM] run_shell 参数不合法（${msg}）。请严格输出 {"command": "<非空字符串>", "timeout_secs": <数字, 10-600>}。`,
      { silentUser: true });
    return;
  }
  const args = parsed.args;
  // command 兼容 string | string[]：单条行为完全不变；多条走 joinCommands。
  const rawCmd = action.command ?? action.cmd;
  const inputCmds: string[] = Array.isArray(rawCmd)
    ? rawCmd.map((c: any) => String(c || "").trim()).filter(Boolean)
    : [String(rawCmd || "").trim()].filter(Boolean);
  if (!inputCmds.length) return;

  // 原生 action 兜底拦截：模型偶尔会把 debug_*/connect_* 误当 shell 命令（exit=127）
  const NATIVE_ACTION_RE = /^\s*(debug_(?:start|bp|continue|step|exec|stop)|connect_(?:start|send|recv|stop))\b/;
  const nativeHit = inputCmds.find((c) => NATIVE_ACTION_RE.test(c));
  if (nativeHit) {
    const name = nativeHit.trim().split(/\s+/)[0];
    spanStart("run_shell_reject", { agentId, reason: "native-as-shell" }).end("skip");
    postGroup(sessionId, "system",
      `[NATIVE_ACTION_REJECTED] "${nativeHit.slice(0, 100)}" 是原生 action，不能写进 run_shell 的 command。请改用结构化 JSON，例如 {"action":"${name}","bin_id":"hello"}。`,
      "error", agentId);
    await startAgentRun(sessionId, agentId,
      `[SYSTEM] 你刚才把原生 action 当 shell 命令了。${name} 是系统内建 action，直接作为 action 字段调用：\n{"action":"${name}", ...参数}\n不要把 action 名拼进 run_shell 的 command，bash 里没有这个可执行文件（exit=127）。请直接输出正确的 action JSON，不要 run_shell。`,
      { silentUser: true });
    return;
  }

  let cmd = inputCmds.length === 1 ? inputCmds[0] : joinCommands(inputCmds);

  if (cmd.length > HARD_LIMIT) {
    postGroup(sessionId, "system", `${agent.name} 输出了过长的命令 (${cmd.length} 字符)，已拦截以防上下文爆炸。`, "error", agentId);
    await startAgentRun(sessionId, agentId, `[SYSTEM_NUDGE] 命令过长（${cmd.length}字符）。请把数据/字典拆成单独文件用 cat 写入，脚本本身保持精简。`, { silentUser: true });
    return;
  }

  // 沙盒策略逐条判定（拼接后仍保留原语义；单条时等价于原逻辑）
  for (const c of inputCmds) {
    const v = violatesSandboxPolicy(c);
    if (v) {
      postGroup(sessionId, "system", `已拦截违反沙盒策略的命令：${v}`, "error", agentId);
      await startAgentRun(sessionId, agentId,
        `[SYSTEM] 你的命令被拦截：${v}\n请立即改用允许的工具重新输出一个 run_shell。`,
        { silentUser: true });
      return;
    }
  }
  const violation = null as string | null;
  if (violation) {
    spanStart("run_shell_reject", { agentId, reason: `sandbox:${violation}` }).end("skip");
    postGroup(sessionId, "system", `已拦截违反沙盒策略的命令：${violation}`, "error", agentId);
    await startAgentRun(sessionId, agentId,
      `[SYSTEM] 你的命令被拦截：${violation}\n请立即改用允许的工具重新输出一个 run_shell。`,
      { silentUser: true });
    return;
  }

  // 缺失工具拦截：读 attempts 反推（不依赖 requestOrRunCommand 返回值）
  const missingViolation = findMissingToolViolation(getSession, sessionId, cmd);
  if (missingViolation) {
    spanStart("run_shell_reject", { agentId, reason: `missing:${missingViolation}` }).end("skip");
    postGroup(sessionId, "system", `⛔ 已拦截：${missingViolation}`, "error", agentId);
    await startAgentRun(sessionId, agentId, `[SYSTEM] ${missingViolation}`, { silentUser: true });
    return;
  }

  // 失败去重用原始命令做归一化，与是否落盘无关
  const norm = normalizeCmd(cmd);
  const now = Date.now();
  const dup = (getSession(sessionId)?.attempts || [])
    .slice(-40)
    .find((a: any) => !a.ok && normalizeCmd(String(a.command || "")) === norm && now - a.createdAt < DUP_WINDOW_MS);
  if (dup) {
    postGroup(sessionId, "system", `⚠️ 该命令 10 分钟内已失败过一次（退出码 ${dup.exitCode}），结果大概率不会变，已拦截重复执行。`, "notice", agentId);
    await startAgentRun(sessionId, agentId,
      `[SYSTEM] 你的命令与刚才失败过的命令完全相同，已被拦截：\n${cmd.slice(0, 500)}\n失败输出片段：${String(dup.output || "").slice(-300)}\n请基于这个已知结果修改命令或换思路，不要原样重试。`,
      { silentUser: true });
    return;
  }

  // —— 近似去重 + 循环中断：同 Worker 同一语义指纹连续失败达到阈值即硬阻断 ——
  const semFp = semanticFingerprint(cmd);
  const semFails = (getSession(sessionId)?.attempts || [])
    .slice(-60)
    .filter((a: any) =>
      !a.ok &&
      a.agentId === agentId &&
      now - a.createdAt < LOOP_BREAKER_WINDOW_MS &&
      semanticFingerprint(String(a.command || "")) === semFp
    );
  if (semFails.length >= LOOP_BREAKER_THRESHOLD) {
    // 提取已尝试的工具（去 # intent 注释、路径），帮助 leader 判死路
    const triedTools = [...new Set(semFails
      .map((a: any) => String(a.command || "").replace(/^\s*#.*$/gm, "").trim().split(/\s+/)[0] || "")
      .filter(Boolean)
      .map((t: string) => t.replace(/^.*\//, "")))].slice(0, 6);
    const toolLine = triedTools.length ? `已试工具：${triedTools.join(", ")}` : "";
    const intentHint = semFp.startsWith("intent:") ? `（意图 ${semFp}：Worker 已声明跨工具重试同一意图）` : "";
    const myTask = (getSession(sessionId)?.tasks || []).find(
      (t: any) => t.assignee === agentId && t.status === "in_progress"
    );
    if (myTask) upsertTask(sessionId, { id: myTask.id, status: "blocked",
      notes: `循环中断：语义指纹连续失败 ${semFails.length} 次${toolLine ? `（${toolLine}）` : ""}` });
    postGroup(sessionId, "system",
      `⛔ ${agent.name} 对同一假设连续失败 ${semFails.length} 次（指纹 ${semFp.slice(0, 32)}…）${intentHint}，已阻断并置任务 blocked。${toolLine ? ` ${toolLine}` : ""}`,
      "error", agentId);
    await startAgentRun(sessionId, "leader",
      `[LOOP_BREAKER] Worker ${agent.name} 同一假设连续失败 ${semFails.length} 次，任务「${myTask?.title || "?"}」已 blocked。\n` +
      (toolLine ? `${toolLine}。\n` : "") +
        (intentHint ? `${intentHint}。\n` : "") +
        `判断要点：Worker 可能用 nc / python / hydra 等不同工具重做同一意图；先看台账是否真是死路，而不是仅换工具继续。\n` +
        `禁止再派同一 Worker 用相似命令。请二选一：\n1) delegate 给不同 Worker，且 task_goal 写明"与之前方法的具体差异"；\n2) 输出 summary 向用户报告卡点（附最近 3 次失败输出摘要）。`,
      { silentUser: true });
    return;
  }

  const originalLen = cmd.length;
  if (cmd.length > SOFT_LIMIT) {
    const { wrapped, path } = wrapToScriptFile(cmd);
    cmd = wrapped;
    postGroup(sessionId, "system", `${agent.name} 的命令较长（${originalLen} 字符），已自动落盘为 ${path} 再执行。`, "notice", agentId);
  }

  postGroup(sessionId, agentId, `收到，准备执行命令：${cmd}`, "run_shell");
  const raw = Number(args.timeout_secs);
  const timeoutSecs = Number.isFinite(raw) ? Math.min(600, Math.max(10, Math.round(raw))) : undefined;
  const tr = spanStart("run_shell", { agentId, cmd: cmd.slice(0, 200), timeoutSecs, len: cmd.length });
  try {
    await requestOrRunCommand(agentId, cmd, sessionId, true, timeoutSecs);
    tr.end("ok");
  } catch (e) {
    tr.end("error", { err: String(e) });
    throw e;
  }
}
