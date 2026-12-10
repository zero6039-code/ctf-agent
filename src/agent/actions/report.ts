import type { ActionCtx } from "./types";
import { ESCALATE_AFTER_FAILS, ESCALATION_MODELS } from "../constants";

export async function handleReport(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, agent, action, getSession, postGroup, updateSessionSummary, upsertTask, upsertClue, startAgentRun, reflectOnOutcome, handledActionsRef } = ctx;
  const report = String(action.content || action.result || "").trim();
  if (!report) return;

  const outcomeRaw = String(action.outcome || action.status || "").toLowerCase();
  const explicitFlag = String(action.flag || "").trim();
  const outcome = explicitFlag ? "success" : ["success", "succeeded", "done", "ok"].includes(outcomeRaw)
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

  // —— 指挥官侧对称中断：同任务连续 failed ≥ 5 次，强制 blocked，禁止自由决策 ——
  if (myTask) {
    const failKey = `taskfail:${sessionId}:${myTask.id}`;
    if (outcome === "success") {
      delete handledActionsRef.current[failKey];
    } else if (outcome === "failed") {
      const n = (handledActionsRef.current[failKey] || 0) + 1;
      handledActionsRef.current[failKey] = n;
      
      if (n === ESCALATE_AFTER_FAILS) {

        const pk = String(agent.baseUrl || "").replace(/\/+$/, "").toLowerCase();

        const escModel = Object.entries(ESCALATION_MODELS).find(([k]) => pk.includes(k))?.[1];

        if (escModel && agent.model !== escModel && ctx.setAgentModel) {

          ctx.setAgentModel(agentId, escModel);

          postGroup(sessionId, "system",

            `⚠️ 任务「${myTask.title}」连续失败 ${n} 次，${agent.name} 已自动升级模型到 ${escModel} 再试一次（升级后剩余 ${5 - n} 次机会）。`,

            "notice", agentId);

        }

      }
if (n >= 5) {
        upsertTask(sessionId, { id: myTask.id, status: "blocked",
          notes: `连续失败 ${n} 次，已阻断自动重派` });
        postGroup(sessionId, "system",
          `⛔ 任务「${myTask.title}」连续失败 ${n} 次，已强制 blocked。`, "error", agentId);
        await startAgentRun(sessionId, "leader",
          `[TASK_BLOCKED] 任务「${myTask.title}」连续失败 ${n} 次。禁止再派相同 Worker/相同方法。\n` +
          `请直接输出 summary 向用户报告现状、卡点与已尝试方法，或提出与之前本质不同的新方案（须写"哪里不同"）。`,
          { silentUser: true });
        return; // 阻断后续 [AGENT_REPORT] 的自由决策路径
      }
    }
  }

  if (outcome === "success") {
    const nextTask = (getSession(sessionId)?.tasks || []).find((t: any) => t.status === "pending" && (!t.assignee || t.assignee === "any" || t.assignee === agentId));
    if (nextTask) {
      upsertTask(sessionId, { id: nextTask.id, status: "in_progress", assignee: agentId, notes: "自动接续队列任务" });
      postGroup(sessionId, "system", `任务队列：${agent.name} 自动接续任务「${nextTask.title}」`, "task_queue", agentId);
      await startAgentRun(sessionId, agentId, `[TASK_QUEUE]\n你已自动接续待办任务：${nextTask.title}\n备注：${nextTask.notes || "无"}\n任务已在你名下，禁止 claim_task 或只回复“开始执行”。请直接推进：需要命令 run_shell；需要联网 request_web；完成后 report（含 outcome）。`, { from: "system" });
    }
  }

  if (outcome === "success") {
    upsertClue(sessionId, {
      title: explicitFlag ? `已验证成功：flag=${explicitFlag.slice(0, 80)}` : `已验证成功：${report.split("\n")[0].slice(0, 80)}`,
      detail: `来源：${agent.name}\n${report}`,
      source: agentId,
    });
  }
  void reflectOnOutcome(sessionId, agentId, outcome === "success" ? "success" : "failed", "report", report);
  await startAgentRun(sessionId, "leader", `[AGENT_REPORT]\nfrom: ${agent.name} (${agent.id})\noutcome: ${outcome}\nreport:\n${report}\n\n请查看共享台账与情报池后再决策：\n1. outcome=success：确认证据是否足够；拿到 flag 才 summary，否则派下一步。\n2. outcome=failed/blocked：不要让同一个 Agent 原样重试；换方法或换 Agent，并写清“这次哪里不同”。\n3. 同一个假设连续失败 2 次必须换假设。\n请直接输出一个 JSON 动作块（delegate / delegate_batch / task_update / summary）。多个相互独立的下一步优先 delegate_batch；delegate 必须带 task_goal / task_commands / done_when，至少 1 条具体命令。`, { silentUser: true });
}
