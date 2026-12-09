import type { ActionCtx } from "./types";
import { MAX_BATCH_TASKS, DELEGATE_REQUIRED_EXAMPLE, DELEGATE_BATCH_REQUIRED_EXAMPLE } from "../constants";
import { nowId } from "../../utils/id";
import { readDelegateSpec, validateDelegateSpec, formatDelegateBody } from "../delegate";

export async function handleDelegateBatch(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, getSession, getAgent, postGroup, upsertTask, startAgentRun, pickWorker, bumpRetry, clearRetry, agentsRef } = ctx;
  const rawItems = Array.isArray(action.batch) ? action.batch : [];
  const items = rawItems.slice(0, MAX_BATCH_TASKS);
  const reserved = new Set<string>();
  const seenGoals = new Set<string>();
  const assigned: { target: any; spec: any }[] = [];
  const skipped: string[] = [];
  
  if (rawItems.length > MAX_BATCH_TASKS) skipped.push(`超出单批上限，${rawItems.length - MAX_BATCH_TASKS} 项未派出`);

  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    const spec = readDelegateSpec({
      task_goal: item.goal,
      task_commands: item.commands,
      done_when: item.done_when,
    });
    const specError = validateDelegateSpec(spec.goal, spec.commands, spec.doneWhen);
    if (specError) { skipped.push(`第 ${i + 1} 项：${specError}`); continue; }
    const goalKey = spec.goal.replace(/\s+/g, " ").toLowerCase();
    if (seenGoals.has(goalKey)) { skipped.push(`第 ${i + 1} 项：目标重复`); continue; }

    const requested = String(item.to || "any").trim() || "any";
    const isAuto = ["any", "*", "auto", "空闲", "随便"].includes(requested.toLowerCase());
    let target: any = null;
    if (isAuto) {
      target = pickWorker(sessionId, reserved, true);
    } else {
      const named = getAgent(requested) || agentsRef.current.find((a: any) => a.role === "worker" && a.name === requested);
      if (!named || named.role !== "worker") { skipped.push(`第 ${i + 1} 项：目标 Worker 不存在`); continue; }
      if (reserved.has(named.id)) { skipped.push(`第 ${i + 1} 项：同批次重复指定 ${named.name}`); continue; }
      if (!String(named.apiKey || "").trim()) { skipped.push(`第 ${i + 1} 项：${named.name} 未配置 API Key`); continue; }
      target = named;
    }
    if (!target) { skipped.push(`第 ${i + 1} 项：没有可分配的其他 Worker`); continue; }
    if (reserved.has(target.id)) { skipped.push(`第 ${i + 1} 项：同批次 Worker 冲突`); continue; }
    reserved.add(target.id);
    seenGoals.add(goalKey);
    assigned.push({ target, spec });
  }

  if (!assigned.length) {
    const reason = skipped.join("；") || "batch 为空";
    const attempts = bumpRetry(`delegate-batch:${sessionId}:${agentId}`);
    if (attempts <= 2) {
      postGroup(sessionId, "system", `并行派单未执行（${reason}），已要求指挥官重发（第 ${attempts}/2 次）。`, "notice", agentId);
      void startAgentRun(sessionId, "leader", `[DELEGATE_BATCH_RETRY]\n刚才的 delegate_batch 未派出任何子任务：${reason}\n只有相互独立的子任务才能批量派出；单批 1-4 项，每项必须有 8-400 字 goal、1-6 条具体 commands、8-300 字 done_when，to 用 Worker id 或 any。\n请重发：${DELEGATE_BATCH_REQUIRED_EXAMPLE}\n如果这些任务有依赖关系，改用单个 delegate。`, { silentUser: true });
    } else {
      postGroup(sessionId, "system", `并行派单连续 2 次结构不达标，已停止自动重发；请改用单 delegate 或检查供应商结构化输出。最后原因：${reason}`, "error", agentId);
    }
    return;
  }

  clearRetry(`delegate-batch:${sessionId}:${agentId}`);
  if (skipped.length) postGroup(sessionId, "system", `并行派单部分未执行：${skipped.join("；")}`, "notice", agentId);
  const batchId = nowId("batch");
  const labels = assigned.map(({ target, spec }) => `${target.name}:${spec.goal.slice(0, 50)}`);
  postGroup(sessionId, "leader", `并行扇出 ${assigned.length} 个子任务（${batchId}）：${labels.join("；")}`, "delegate");

  for (const { target, spec } of assigned) {
    const boardTitle = spec.goal.slice(0, 60);
    const boardNotes = `完成条件: ${spec.doneWhen.slice(0, 120)}；命令: ${spec.commands.join(" | ").slice(0, 240)}；批次: ${batchId}`;
    const existingTask = (getSession(sessionId)?.tasks || []).find((t: any) =>
      t.status !== "done" && t.title === boardTitle && (!t.assignee || t.assignee === "any" || t.assignee === target.id)
    );
    if (existingTask) upsertTask(sessionId, { id: existingTask.id, status: "in_progress", assignee: target.id, notes: boardNotes });
    else upsertTask(sessionId, { title: boardTitle, status: "in_progress", assignee: target.id, notes: boardNotes });
    postGroup(sessionId, target.id, "已收到并行子任务，开始执行。", "ack", "leader");
    void startAgentRun(sessionId, target.id, `来自指挥官的并行子任务（批次 ${batchId}）：\n${formatDelegateBody(spec)}\n\n这是与其他 Agent 同时执行的独立子任务。只完成本项，不要等待或重复其他 Worker 的工作；任务已在你名下，禁止 claim_task。完成后立即输出 report JSON（含 outcome / evidence），失败或受阻也如实 report。`, { from: "leader" });
  }
}

export async function handleDelegate(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, content, getSession, getAgent, postGroup, upsertTask, updateTasks, startAgentRun, pickWorker, bumpRetry, clearRetry, agentsRef, loadingAgentsRef } = ctx;
  const toRaw = String(action.to || "any").trim();
  const legacyTask = String(action.task || action.content || "").trim();
  const spec = readDelegateSpec(action);
  const hasSpec = ["task_goal", "task_commands", "done_when"].some((k) => Object.prototype.hasOwnProperty.call(action, k));
  let structured = hasSpec;
  
  if (hasSpec) {
    const specError = validateDelegateSpec(spec.goal, spec.commands, spec.doneWhen);
    if (specError) {
      const attempts = bumpRetry(`delegate-spec:${sessionId}:${agentId}`);
      if (attempts <= 2) {
        postGroup(sessionId, "system", `指挥官派单缺少可执行结构（${specError}），已驳回并要求重发（第 ${attempts}/2 次）。`, "notice", agentId);
        void startAgentRun(sessionId, "leader", `[DELEGATE_RETRY]\n你刚才的 delegate 不满足结构要求：${specError}\n请重发同一个动作，并严格按下面字段填写：\n${DELEGATE_REQUIRED_EXAMPLE}\n- task_commands 至少 1 条、最多 6 条具体可执行命令；探索阶段第一条用只读探测命令（如 id / ls -la / nmap -sV）。\n- done_when 必须是能用台账里的输出验证的条件，不要写“继续侦察”。`, { silentUser: true });
        return;
      }
      postGroup(sessionId, "system", `派单结构连续 ${attempts - 1} 次不达标（${specError}），已退回旧格式执行；建议更换支持结构化输出的供应商。`, "notice", agentId);
      structured = false;
    } else {
      clearRetry(`delegate-spec:${sessionId}:${agentId}`);
    }
  }
  
  const displayTask = (spec.goal || legacyTask).trim();
  if (!displayTask) { postGroup(sessionId, "leader", `派单失败：缺少任务内容。原始内容：${content}`, "error"); return; }
  
  let target = getAgent(toRaw);
  const isAuto = !target || target.role !== "worker" || ["any", "*", "auto", "空闲", "随便"].includes(toRaw.toLowerCase());
  
  if (isAuto) {
    updateTasks(sessionId, (prev: any) => {
      const activeWorkerIds = new Set(agentsRef.current.filter((a: any) => a.role === "worker" && !loadingAgentsRef.current[a.id] && a.apiKey.trim()).map((a: any) => a.id));
      return prev.map((t: any) => {
        if (t.status === "in_progress" && t.assignee && !activeWorkerIds.has(t.assignee)) {
          return { ...t, status: "pending", assignee: "any", notes: `原负责人 ${t.assignee} 离线，任务已回收` };
        }
        return t;
      });
    });
    target = pickWorker(sessionId);
  }
  
  if (!target || target.role !== "worker") { postGroup(sessionId, "leader", "派单失败：没有可用的 Worker Agent。", "error"); return; }

  const taskBody = structured ? formatDelegateBody(spec) : (legacyTask || spec.goal);
  const boardTitle = (spec.goal || legacyTask).slice(0, 60);
  const boardNotes = structured
    ? `完成条件: ${spec.doneWhen.slice(0, 120)}；命令: ${spec.commands.join(" | ").slice(0, 240)}`
    : "派单自动创建";
  postGroup(sessionId, "leader", `派单给 ${target.name}${isAuto ? "（自动选择）" : ""}：${spec.goal || legacyTask}`, "delegate", target.id);
  postGroup(sessionId, target.id, "已收到任务，开始执行。", "ack", "leader");
  
  const existingTask = (getSession(sessionId)?.tasks || []).find((t: any) =>
    t.status !== "done" && (t.title === boardTitle || displayTask.includes(t.title) || t.title.includes(boardTitle.slice(0, 20)))
  );
  if (existingTask) {
    upsertTask(sessionId, { id: existingTask.id, status: "in_progress", assignee: target.id, notes: boardNotes });
  } else {
    upsertTask(sessionId, { title: boardTitle, status: "in_progress", assignee: target.id, notes: boardNotes });
  }
  
  await startAgentRun(sessionId, target.id, `来自指挥官的任务：\n${taskBody}\n\n请直接执行，任务已在你名下，不要 claim_task。先看共享台账，不要重复已失败命令；需要命令就输出 run_shell JSON；需要联网搜索就 request_web；缺工具就 request_install；遇到问题可在群聊 message 求助其他 Agent；完成后输出 report JSON（含 outcome: success/failed/blocked）。`, { from: "leader" });
}
