import { invoke } from "@tauri-apps/api/core";
import type { ActionCtx } from "./types";

const clip = (s: string, h = 3000, t = 9000) =>
  s.length > h + t ? s.slice(0, h) + "\n...[truncated]...\n" + s.slice(-t) : s;

async function runGdb(
  ctx: ActionCtx, tag: string,
  cmd: string, payload: Record<string, any>, onOk: (r: any) => string,
): Promise<void> {
  const { sessionId, agentId, postGroup, startAgentRun, execModeRef } = ctx;
  const binId = String(payload.binId || "").trim();
  if (!binId) {
    postGroup(sessionId, "system", `[${tag}] bin_id 缺失`, "error");
    await startAgentRun(sessionId, agentId, `[TOOL_RESULT]\n${tag} 失败：bin_id 缺失`, { silentUser: true });
    return;
  }
  try {
    const mode = execModeRef?.current || "wsl";
    const res = await invoke<any>(cmd, { sessionId, agentId, mode, ...payload });
    const text = onOk(res);
    postGroup(sessionId, agentId, `[${binId}] ${text}`, "tool_result");
    await startAgentRun(sessionId, agentId,
      `[TOOL_RESULT]\n${tag} ok\n${text}`, { silentUser: true });
  } catch (e: any) {
    const msg = String(e?.message || e || "unknown");
    postGroup(sessionId, "system", `[${tag}] 失败：${msg}`, "error");
    await startAgentRun(sessionId, agentId, `[TOOL_RESULT]\n${tag} 失败：${msg}`, { silentUser: true });
  }
}

export async function handleDebugStart(ctx: ActionCtx): Promise<void> {
  const { action, execModeRef } = ctx;
  const binId = String(action.bin_id || "").trim();
  const binary = String(action.binary || "").trim();
  const args = Array.isArray(action.args) ? action.args.map(String) : (action.args ? String(action.args).split(/\s+/).filter(Boolean) : null);
  await runGdb(ctx, "debug_start", "debug_start",
    { binId, binary, args, mode: execModeRef?.current || "wsl" },
    (r) => {
      // GDB_INIT_COMPACT: 只保留关键行（Reading symbols / 错误 / 复用标记），其余噪音丢弃
      const raw = String(r.initial || "");
      const kept = raw.split("\n").filter((l: string) =>
        /Reading symbols|复用了已有会话|\^error|No such file|cannot access/.test(l)
      ).join("\n");
      return `mode=${r.mode}\n${kept || "(gdb 已就绪，无关键输出)"}\n\n下一步：debug_bp 设断点 → debug_continue 跑到断点；或直接 debug_continue。`;
    });
}

export async function handleDebugBp(ctx: ActionCtx): Promise<void> {
  const { action } = ctx;
  const binId = String(action.bin_id || "").trim();
  const location = String(action.location || "").trim();
  if (!location) return handleDebugStop(ctx);
  await runGdb(ctx, "debug_bp", "debug_exec",
    { binId, miCmd: `-break-insert ${location}` },
    (r) => {
      const raw = String(r.buffer || "");
      const hit = /\^done,bkpt=\{[^}]*number="(\d+)"[^}]*addr="(0x[0-9a-f]+)"[^}]*func="([^"]*)"/.exec(raw);
      if (hit) return `breakpoint #${hit[1]} at ${hit[3]} (${hit[2]})`;
      return `break ${location}: ${raw.split("\n")[0] || "(无)"}`;
    });
}

export async function handleDebugContinue(ctx: ActionCtx): Promise<void> {
  const { action } = ctx;
  const binId = String(action.bin_id || "").trim();
  const timeoutMs = Number(action.timeout_ms) || 5000;
  await runGdb(ctx, "debug_continue", "debug_continue",
    { binId, timeoutMs },
    (r) => r.closed
      ? `gdb 已退出。\n${clip(r.buffer || "")}`
      : r.running
        ? `仍在运行（超时 ${timeoutMs}ms）。buffer:\n${clip(r.buffer || "(空)")}\n\n可再次 debug_continue 继续等待，或 debug_exec "-exec-interrupt" 中断。`
        : `STOPPED\n${clip(r.reason || "")}\nbuffer:\n${clip(r.buffer || "(空)")}\n\n下一步：debug_step / debug_exec "-data-evaluate-expression ..." / debug_continue。`);
}

export async function handleDebugStep(ctx: ActionCtx): Promise<void> {
  const { action } = ctx;
  const binId = String(action.bin_id || "").trim();
  const count = Number(action.count) || 1;
  await runGdb(ctx, "debug_step", "debug_step",
    { binId, count },
    (r) => r.closed
      ? `gdb 已退出。\n${clip(r.buffer || "")}`
      : r.running
        ? `仍在运行。buffer:\n${clip(r.buffer || "")}`
        : `STOPPED ×${count}\n${clip(r.reason || "")}\nbuffer:\n${clip(r.buffer || "(空)")}`);
}

export async function handleDebugExec(ctx: ActionCtx): Promise<void> {
  const { action } = ctx;
  const binId = String(action.bin_id || "").trim();
  const miCmd = String(action.mi_cmd || "").trim();
  if (!miCmd) {
    await runGdb(ctx, "debug_exec", "debug_exec", { binId, miCmd: "-info-gdb-version" }, (r) => clip(r.buffer || ""));
    return;
  }
  await runGdb(ctx, "debug_exec", "debug_exec", { binId, miCmd },
    (r) => `${miCmd}\n${clip(r.buffer || "(无)")}`);
}

export async function handleDebugStop(ctx: ActionCtx): Promise<void> {
  const { action } = ctx;
  const binId = String(action.bin_id || "").trim();
  await runGdb(ctx, "debug_stop", "debug_stop", { binId },
    () => `bin_id=${binId} 已释放`);
}
