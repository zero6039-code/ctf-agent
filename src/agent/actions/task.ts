import type { ActionCtx } from "./types";
import { MAX_AUTO_RETRY, MAX_AUTO_NUDGE } from "../constants";
import { nowId } from "../../utils/id";
import { canTransition, isTaskStatus } from "../../utils/tasks";
import { validateDelegateSpec, formatDelegateBody } from "../delegate";

export async function handlePlan(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, postGroup, updateTasks, upsertTask, pickWorker, startAgentRun, getSession } = ctx;
  const tasks = Array.isArray(action.tasks) ? action.tasks : [];
  if (tasks.length > 0) {
    updateTasks(sessionId, (prev: any) => {
      const next = [...prev];
      for (const t of tasks) {
        const title = String((t as any)?.title || "").trim();
        if (!title) continue;
        const dup = next.find((x: any) => x.status !== "done" && (x.title === title || x.title.includes(title) || title.includes(x.title)));
        if (!dup) {
          const planCmds = (Array.isArray((t as any)?.commands) ? (t as any).commands : []).map((c: any) => String(c || "").trim()).filter(Boolean);
          const planDone = String((t as any)?.done_when || "").trim();
          const notes = [String((t as any)?.notes || ""), planDone ? `完成条件: ${planDone.slice(0, 120)}` : "", planCmds.length ? `命令: ${planCmds.join(" | ").slice(0, 240)}` : ""].filter(Boolean).join("；");
          next.unshift({ id: nowId("task"), title, status: "pending", assignee: String((t as any)?.assignee || "any"), notes, createdAt: Date.now(), updatedAt: Date.now() });
        }
      }
      return next.slice(0, 50);
    });
    const lines = tasks.map((t: any, i: number) => `${i + 1}. ${String(t?.title || "")}${t?.assignee ? `（${t.assignee}）` : ""}`).join("\n");
    postGroup(sessionId, "leader", `任务清单已更新：\n${lines}`, "plan");
    
    const idle = pickWorker(sessionId);
    const first: any = tasks.find((t: any) => String(t?.assignee || "any") !== "leader");
    if (idle && first?.title) {
      const planSpec = {
        goal: String(first.title || "").trim(),
        commands: (Array.isArray(first.commands) ? first.commands : []).map((c: any) => String(c || "").trim()).filter(Boolean),
        doneWhen: String(first.done_when || "").trim(),
      };
      const planError = validateDelegateSpec(planSpec.goal, planSpec.commands, planSpec.doneWhen);
      if (planError) {
        postGroup(sessionId, "system", `任务清单首条缺少可执行结构（${planError}），已入任务板但不自动派发；请用 delegate 补齐 task_commands / done_when。`, "notice", agentId);
      } else {
        const created = (getSession(sessionId)?.tasks || []).find((t: any) => t.title === String(first.title) && t.status === "pending");
        if (created) upsertTask(sessionId, { id: created.id, status: "in_progress", assignee: idle.id, notes: `完成条件: ${planSpec.doneWhen.slice(0, 120)}；命令: ${planSpec.commands.join(" | ").slice(0, 240)}` });
        postGroup(sessionId, "leader", `自动派发首个任务给 ${idle.name}：${planSpec.goal}`, "delegate", idle.id);
        await startAgentRun(sessionId, idle.id, `来自指挥官的任务（任务清单）：\n${formatDelegateBody(planSpec)}\n\n任务已在你名下，禁止 claim_task 或只回复“开始执行”。请直接执行：需要命令就输出 run_shell JSON；需要联网搜索就 request_web；缺工具就 request_install；完成后 report（含 outcome）。`, { from: "leader" });
      }
    }
  } else {
    postGroup(sessionId, "leader", "计划已收到，但没有可解析的 tasks。", "notice");
  }
}

export async function handleTaskUpdate(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, postGroup, upsertTask, getSession, startAgentRun, bumpRetry, handledActionsRef } = ctx;
  const taskId = String(action.task_id || action.id || "").trim();
  const statusRaw = String(action.status || "").trim();
  const note = String(action.note || action.content || "").trim();
  if (!taskId) return;
  
  if (!isTaskStatus(statusRaw)) {
    postGroup(sessionId, "system", `任务状态机拒绝未知状态「${statusRaw || "(空)"}」（任务 ${taskId}）。允许：pending / in_progress / blocked / done。`, "error", agentId);
    return;
  }
  const existing = (getSession(sessionId)?.tasks || []).find((t: any) => t.id === taskId);
  if (existing && existing.status !== statusRaw && !canTransition(existing.status, statusRaw)) {
    postGroup(sessionId, "system", `任务状态机拒绝非法转移：${existing.status} -> ${statusRaw}（任务 ${taskId}）。`, "error", agentId);
    return;
  }
  upsertTask(sessionId, { id: taskId, status: statusRaw, notes: note });
  postGroup(sessionId, "leader", `任务状态更新：${taskId} -> ${statusRaw}${note ? `（${note}）` : ""}`, "task_update");
  if (statusRaw.toLowerCase() === "blocked") {
    const recentUser = [...(getSession(sessionId)?.chats?.leader || [])].reverse().find((m: any) => m.role === "user" && m.kind !== "tool")?.content || "";
    const looksWrongAnswer = /incorrect|不对|错了|错误|flag不对|答案不对|wrong/i.test(`${note}\n${recentUser}`);
    const blockedNudgeKey = `blocked-wrong:${sessionId}`;
    const nowTs2 = Date.now();
    if (looksWrongAnswer && nowTs2 - (handledActionsRef.current[blockedNudgeKey] || 0) > 5000) {
      handledActionsRef.current[blockedNudgeKey] = nowTs2;
      const attempts = bumpRetry(`nudge:${sessionId}:${agentId}:blocked-wrong`);
      if (attempts > MAX_AUTO_NUDGE) {
        postGroup(sessionId, "system", `指挥官连续 ${MAX_AUTO_NUDGE} 次把任务标记 blocked 且没有替代方案，已停止自动催单。请手动介入或直接给出新线索。`, "error", agentId);
      } else {
        void startAgentRun(sessionId, "leader", `[SYSTEM_NUDGE]\n用户反馈答案/flag不正确，且你刚把任务标记为 blocked。不要停下。请继续推进：\n1) 复盘刚才答案为什么可能错；\n2) 给出 1-3 个备选答案或下一步验证动作；\n3) 必要时 web_search 或 delegate 给空闲 Worker 去靶机核验。\n只输出一个 JSON 动作。`, { silentUser: true });
      }
    }
  }
}

export async function handleClaimTask(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, agent, action, postGroup, upsertTask, getSession, startAgentRun, bumpRetry, postRetryExhausted } = ctx;
  const tasks = (getSession(sessionId)?.tasks || []);
  const requestedId = String(action.task_id || "").trim();
  const ownActive = tasks.find((t: any) => t.status === "in_progress" && t.assignee === agentId);
  const task = ownActive ||
    tasks.find((t: any) => requestedId && t.id === requestedId) ||
    tasks.find((t: any) => t.status === "pending" && (!t.assignee || t.assignee === "any" || t.assignee === agentId));
  
  if (!task) {
    postGroup(sessionId, agentId, "没有待领取任务；如果你刚收到派单，请直接执行，不要停在这里。", "task_claim");
    const attempts = bumpRetry(`claim-empty:${sessionId}:${agentId}`);
    if (attempts > MAX_AUTO_RETRY) {
      postRetryExhausted(sessionId, agentId, `${agent?.name || agentId} 反复尝试领取不存在的任务`);
      return;
    }
    await startAgentRun(sessionId, agentId, `[CLAIM_RETRY]\n任务板没有可领取的 pending 任务。禁止再次输出 claim_task，也不要只发送 message。\n- 如果你刚才收到指挥官派单，直接执行该任务，下一步优先输出 run_shell。\n- 如果确实没有任何任务，输出 {"action":"report","outcome":"blocked","content":"当前没有可执行任务，等待指挥官派单"}。\n只输出一个 JSON 动作块。`, { silentUser: true });
    return;
  }
  
  if (!ownActive) upsertTask(sessionId, { id: task.id, status: "in_progress", assignee: agentId, notes: `由 ${agent?.name || agentId} 领取` });
  postGroup(sessionId, agentId, `${ownActive ? "任务已在你名下，继续执行" : "领取任务"}：${task.title}`, "task_claim", "leader");
  await startAgentRun(sessionId, agentId, `当前任务：${task.title}\n备注：${task.notes || "无"}\n任务已在你名下，禁止再次 claim_task，也不要只回复“开始执行”。请立即推进：需要命令就 run_shell；需要联网 request_web；缺工具 request_install；完成后 report（含 outcome）。`, { from: "system" });
}
