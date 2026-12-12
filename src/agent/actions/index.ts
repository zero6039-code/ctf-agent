import type { ActionCtx } from "./types";
import { handleRunShell } from "./shell";
import { handleClue } from "./clue";
import { handleReport } from "./report";
import { handleInstall } from "./install";
import { handleMessage } from "./message";
import { handleSummary } from "./summary";
import { handleRequestWeb, handleWebSearch } from "./web";
import { handlePlan, handleTaskUpdate, handleClaimTask } from "./task";
import { handleDelegate, handleDelegateBatch } from "./delegate";
import { handleSearchKb } from "./kb";
import { handleInspectAttempt } from "./inspect_attempt";
import { handleConnectStart, handleConnectSend, handleConnectRecv, handleConnectStop } from "./connect";
import { handleDebugStart, handleDebugBp, handleDebugContinue, handleDebugStep, handleDebugExec, handleDebugStop } from "./debug";
import { effectiveCapabilities, validateCapabilities } from "../capabilities";
import type { Capabilities } from "../../types";

const CAP_REQUIRED: Record<string, (keyof Capabilities)[]> = {
  web_search:  ["outboundNetwork", "readUntrusted"],
  request_web: ["readUntrusted"],
  clue:        ["accessSensitive"],
  run_shell:   ["accessSensitive"],
  search_kb:   ["readUntrusted"],
  connect_start: ["accessSensitive"],
  connect_send:  ["accessSensitive"],
  connect_recv:  ["accessSensitive"],
  connect_stop:  ["accessSensitive"],
  debug_start:    ["accessSensitive"],
  debug_bp:       ["accessSensitive"],
  debug_continue: ["accessSensitive"],
  debug_step:     ["accessSensitive"],
  debug_exec:     ["accessSensitive"],
  debug_stop:     ["accessSensitive"],
};

export async function dispatchAction(ctx: ActionCtx): Promise<boolean> {
  const type = String(ctx.action.action || "").toLowerCase();

  if (ctx.agent) {
    const caps = effectiveCapabilities(ctx.agent);
    const violations = validateCapabilities(caps);
    if (violations.length) {
      ctx.postGroup(ctx.sessionId, "system",
        `[CAPABILITY_VIOLATION] Agent ${ctx.agent.name} (${ctx.agent.id}) 能力配置违规：${violations.join(" + ")} 同时启用。三选二原则要求最多启用两项，请到设置中修正。`,
        "error", ctx.agent.id);
      return true;
    }
    const required = CAP_REQUIRED[type];
    if (required && required.length) {
      const missing = required.filter((k) => !caps[k]);
      if (missing.length) {
        ctx.postGroup(ctx.sessionId, "system",
          `[CAPABILITY_DENIED] Agent ${ctx.agent.name} (${ctx.agent.id}) 执行 ${type} 需要能力：${missing.join(", ")}，当前未启用。`,
          "error", ctx.agent.id);
        return true;
      }
    }
  }

  switch (type) {
    case "run_shell":      await handleRunShell(ctx); return true;
    case "clue":           await handleClue(ctx);     return true;
    case "report":         await handleReport(ctx);   return true;
    case "request_install":await handleInstall(ctx);  return true;
    case "message":        await handleMessage(ctx);  return true;
    case "summary":        await handleSummary(ctx);  return true;
    case "request_web":    await handleRequestWeb(ctx); return true;
    case "web_search":     await handleWebSearch(ctx);  return true;
    case "plan":           await handlePlan(ctx); return true;
    case "task_update":    await handleTaskUpdate(ctx); return true;
    case "claim_task":     await handleClaimTask(ctx); return true;
    case "delegate":       await handleDelegate(ctx); return true;
    case "delegate_batch": await handleDelegateBatch(ctx); return true;
    case "search_kb":      await handleSearchKb(ctx); return true;
    case "inspect_attempt":await handleInspectAttempt(ctx); return true;
    case "connect_start":  await handleConnectStart(ctx); return true;
    case "connect_send":   await handleConnectSend(ctx);  return true;
    case "connect_recv":   await handleConnectRecv(ctx);  return true;
    case "connect_stop":   await handleConnectStop(ctx);  return true;
    case "debug_start":    await handleDebugStart(ctx);    return true;
    case "debug_bp":       await handleDebugBp(ctx);       return true;
    case "debug_continue": await handleDebugContinue(ctx); return true;
    case "debug_step":     await handleDebugStep(ctx);     return true;
    case "debug_exec":     await handleDebugExec(ctx);     return true;
    case "debug_stop":     await handleDebugStop(ctx);     return true;
    default: return false;
  }
}
