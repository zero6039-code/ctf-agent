import type { ActionCtx } from "./types";

export async function handleReport(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, agent, action, getSession, postGroup, updateSessionSummary, upsertTask, startAgentRun, reflectOnOutcome } = ctx;
  const report = String(action.content || action.result || "").trim();
  if (!report) return;
  
  const outcomeRaw = String(action.outcome || action.status || "").toLowerCase();
  const outcome = ["success", "succeeded", "done", "ok"].includes(outcomeRaw)
    ? "success"
    : ["blocked", "block"].includes(outcomeRaw)
      ? "blocked"
      : ["failed", "fail", "error"].includes(outcomeRaw)
        ? "failed"
        : /flag\{|成功拿到|已获取.*flag/i.test(report) ? "success" : "failed";

  postGroup(sessionId, agentId, `${outcome === "success" ? "✅" : outcome === "blocked" ? "⛔" : "⚠️"} ${report}`, "report", "leader");
  updateSessionSummary(sessionId, "group_chat", `${agent.name}回报(${outcome}): ${report}`);

  const st = getSession(sessionId);
  const myTask = (st?.tasks || []).find((t: any) => t.assignee === agentId && t.status === "in_progress");
  if (myTask) {
    if (outcome === "success") upsertTask(sessionId, { id: myTask.id, status: "done", notes: report.slice(0, 160) });
    else upsertTask(sessionId, { id: myTask.id, status: outcome === "blocked" ? "blocked" : "pending", notes: `${outcome}: ${report.slice(0, 140)}` });
  }

  if (outcome === "success") {
    const nextTask = (getSession(sessionId)?.tasks || []).find((t: any) => t.status === "pending" && (!t.assignee || t.assignee === "any" || t.assignee === agentId));
    if (nextTask) {
      upsertTask(sessionId, { id: nextTask.id, status: "in_progress", assignee: agentId, notes: "自动接续队列任务" });
      postGroup(sessionId, "system", `任务队列：${agent.name} 自动接续任务「${nextTask.title}」`, "task_queue", agentId);
      await startAgentRun(sessionId, agentId, `[TASK_QUEUE]\n你已自动接续待办任务：${nextTask.title}\n备注：${nextTask.notes || "无"}\n任务已在你名下，禁止 claim_task 或只回复“开始执行”。请直接推进：需要命令 run_shell；需要联网 request_web；完成后 report（含 outcome）。`, { from: "system" });
    }
  }

  void reflectOnOutcome(sessionId, agentId, outcome === "success" ? "success" : "failed", "report", report);
  await startAgentRun(sessionId, "leader", `[AGENT_REPORT]\nfrom: ${agent.name} (${agent.id})\noutcome: ${outcome}\nreport:\n${report}\n\n请查看共享台账与情报池后再决策：\n1. outcome=success：确认证据是否足够；拿到 flag 才 summary，否则派下一步。\n2. outcome=failed/blocked：不要让同一个 Agent 原样重试；换方法或换 Agent，并写清“这次哪里不同”。\n3. 同一个假设连续失败 2 次必须换假设。\n请直接输出一个 JSON 动作块（delegate / delegate_batch / task_update / summary）。多个相互独立的下一步优先 delegate_batch；delegate 必须带 task_goal / task_commands / done_when，至少 1 条具体命令。`, { silentUser: true });
}
