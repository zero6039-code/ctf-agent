import type { ActionCtx } from "./types";

export async function handleClue(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, postGroup, upsertClue, startAgentRun } = ctx;
  const title = String(action.title || "").trim() || "未知线索";
  const detail = String(action.detail || "").trim();
  if (!detail) return;
  upsertClue(sessionId, { title, detail, source: agentId });
  postGroup(sessionId, "system", `【情报入库】已记录新线索：${title}`, "notice");
  await startAgentRun(sessionId, agentId, `[SYSTEM] 你提供的线索已被成功记录入库。请继续执行当前任务（run_shell / report 等）。`, { silentUser: true });
}
