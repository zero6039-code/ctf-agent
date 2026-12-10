import type { ActionCtx } from "./types";

const MAX_RETURN_CHARS = 30000;

export async function handleInspectAttempt(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, getSession, postGroup, startAgentRun } = ctx;
  const attemptId = String(action.attempt_id || "").trim();
  const fromLatest = Number.isFinite(Number(action.index_from_latest)) ? Number(action.index_from_latest) : -1;

  const attempts = (getSession(sessionId)?.attempts || []);
  let hit: any = null;
  if (attemptId) hit = attempts.find((a: any) => a.id === attemptId) || null;
  else if (fromLatest >= 0) hit = attempts[fromLatest] || null;

  if (!hit) {
    postGroup(sessionId, "system", `【历史查询】未找到对应 attempt（id=${attemptId || "-"} / index=${fromLatest >= 0 ? fromLatest : "-"}），台账共 ${attempts.length} 条。`, "notice", agentId);
    await startAgentRun(sessionId, agentId, `[SYSTEM] 指定的 attempt 不存在。请用台账行首的 (id:xxx) 或 index_from_latest（0=最新）重新指定。`, { silentUser: true });
    return;
  }

  const full = String(hit.output || "");
  const clipped = full.length > MAX_RETURN_CHARS
    ? `${full.slice(0, MAX_RETURN_CHARS)}\n...[已截断，原长 ${full.length} 字符]...`
    : full;
  const body = [
    `【历史尝试完整输出】`,
    `id: ${hit.id}`,
    `cmd: ${String(hit.command || "").slice(0, 300)}`,
    `exit: ${hit.exitCode ?? "?"} ok=${hit.ok}`,
    `--- stdout/stderr ---`,
    clipped || "(空)",
  ].join("\n");

  postGroup(sessionId, agentId, `已拉取 attempt ${hit.id} 完整输出（${full.length} 字符）`, "tool_result");
  await startAgentRun(sessionId, agentId, `[TOOL_RESULT]\n${body}\n\n请基于完整输出继续推进：run_shell / clue / report。`, { silentUser: true });
}
