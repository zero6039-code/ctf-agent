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

export async function dispatchAction(ctx: ActionCtx): Promise<boolean> {
  const type = String(ctx.action.action || "").toLowerCase();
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
    default: return false;
  }
}
