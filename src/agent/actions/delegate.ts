import type { ActionCtx } from "./types";
import { MAX_BATCH_TASKS, DELEGATE_REQUIRED_EXAMPLE, DELEGATE_BATCH_REQUIRED_EXAMPLE } from "../constants";
import { nowId } from "../../utils/id";
import { readDelegateSpec, validateDelegateSpec, formatDelegateBody } from "../delegate";
import { taskFingerprint, findDuplicateTask, REDO_RE } from "../fingerprint";


// auth 攻击判定：只认主动攻击动作/工具，不认协议名（避免误伤 which telnet / nmap -p22）
const AUTH_ATTACK_RE = /\b(hydra|medusa|patator|ncrack)\b|爆破|撞库|默认凭据|密码喷洒|暴力破解|凭证测试|登录尝试/i;
const IP_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const targetsOf = (s: string): string[] => [...new Set(String(s || "").match(IP_RE) || [])];
// 双空 → false（宁可漏拦不误伤）；否则任一重叠即冲突
const overlaps = (a: string[], b: string[]): boolean => a.length > 0 && b.length > 0 && a.some(x => b.includes(x));
const isAuthAttack = (goal: string): boolean => AUTH_ATTACK_RE.test(goal || "");

// 代码兜底：拦截对过大网段（/21 及以上，即 2048+ IP）的主动扫描。
// 无 CIDR 或 bits>=22（/22 及更小网段）放行；命中返回原因字符串。
function hasOverlyBroadScan(commands: string[]): string | null {
  for (const c of commands) {
    const m = c.match(/\/(\d{1,2})\b/);
    if (!m) continue;
    const bits = Number(m[1]);
    if (bits < 22 && /\b(nmap|masscan|ping|arp-scan)\b/i.test(c)) {
      return `命令里出现 /${bits} 网段扫描（${c.slice(0, 80)}...），范围过大`;
    }
  }
  return null;
}

export async function handleDelegateBatch(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, getSession, getAgent, postGroup, upsertTask, startAgentRun, pickWorker, bumpRetry, clearRetry, agentsRef } = ctx;
  const rawItems = Array.isArray(action.batch) ? action.batch : [];
  const items = rawItems.slice(0, MAX_BATCH_TASKS);
  const reserved = new Set<string>();
  // C：同批次内同 provider 去重（跨批次清空，不永久绑死）
  const usedProviderIds = new Set<string>();
  const provKey = (a: any) => String(a?.baseUrl || "").replace(/\/+$/, "").toLowerCase();
  const seenGoals = new Set<string>();
  const seenFps = new Set<string>();
  const assigned: { target: any; spec: any; fp: string | null }[] = [];
  const skipped: string[] = [];
  const specErrors: string[] = [];
  
  if (rawItems.length > MAX_BATCH_TASKS) skipped.push(`超出单批上限，${rawItems.length - MAX_BATCH_TASKS} 项未派出`);

  for (let i = 0; i < items.length; i++) {
    const item = items[i] || {};
    const spec = readDelegateSpec({
      task_goal: item.goal,
      task_commands: item.commands,
      done_when: item.done_when,
    });
    const specError = validateDelegateSpec(spec.goal, spec.commands, spec.doneWhen);
    if (specError) {
      skipped.push(`第 ${i + 1} 项：${specError}`);
      specErrors.push(`第 ${i + 1} 项：${specError}`);
      continue;
    }
    const broad = hasOverlyBroadScan(spec.commands);
    if (broad) { skipped.push(`第 ${i + 1} 项：${broad}，已拦截`); continue; }
    const goalKey = spec.goal.replace(/\s+/g, " ").toLowerCase();
    if (seenGoals.has(goalKey)) { skipped.push(`第 ${i + 1} 项：目标重复`); continue; }

    const requested = String(item.to || "any").trim() || "any";
    const isAuto = ["any", "*", "auto", "空闲", "随便"].includes(requested.toLowerCase());
    let target: any = null;
    if (isAuto) {
      // 优先选本批次未用过的 provider；全撞时回退原逻辑（不漏派）
      const excluded = new Set(reserved);
      for (const w of agentsRef.current) {
        if (w.role !== "worker") continue;
        const pk = provKey(w);
        if (pk && usedProviderIds.has(pk)) excluded.add(w.id);
      }
      target = pickWorker(sessionId, excluded, true) || pickWorker(sessionId, reserved, true);
    } else {
      const named = getAgent(requested) || agentsRef.current.find((a: any) => a.role === "worker" && a.name === requested);
      if (!named || named.role !== "worker") { skipped.push(`第 ${i + 1} 项：目标 Worker 不存在`); continue; }
      if (reserved.has(named.id)) { skipped.push(`第 ${i + 1} 项：同批次重复指定 ${named.name}`); continue; }
      if (!String(named.apiKey || "").trim()) { skipped.push(`第 ${i + 1} 项：${named.name} 未配置 API Key`); continue; }
      target = named;
    }
    if (!target) { skipped.push(`第 ${i + 1} 项：没有可分配的其他 Worker`); continue; }
    if (reserved.has(target.id)) { skipped.push(`第 ${i + 1} 项：同批次 Worker 冲突`); continue; }
    { const pk = provKey(target); if (pk) usedProviderIds.add(pk); }
    const fp = taskFingerprint(`${spec.goal} ${spec.commands.join(" ")}`);
    if (fp) {
      if (seenFps.has(fp)) { skipped.push(`第 ${i + 1} 项：同批同指纹 ${fp}`); continue; }
      const dup = findDuplicateTask(getSession(sessionId)?.tasks, fp);
      if (dup?.status === "done" && !REDO_RE.test(spec.goal)) { skipped.push(`第 ${i + 1} 项：与已完成「${dup.title}」同指纹 ${fp}`); continue; }
      seenFps.add(fp);
    }
    reserved.add(target.id);
    seenGoals.add(goalKey);
    // 并行约束：同目标 auth 攻击禁并行（同批 + 已在跑的 in_progress）
    if (isAuthAttack(spec.goal)) {
      const curTargets = targetsOf(`${spec.goal} ${spec.commands.join(" ")}`);
      const batchClash = assigned.find(({ spec: s0 }) =>
        isAuthAttack(s0.goal) &&
        overlaps(curTargets, targetsOf(`${s0.goal} ${s0.commands.join(" ")}`))
      );
      if (batchClash) {
        skipped.push(`第 ${i + 1} 项：与同批 auth 任务目标重叠（${curTargets.join(",")}），禁止并行`);
        continue;
      }
      const clash = (getSession(sessionId)?.tasks || []).find((t: any) =>
        t.status === "in_progress" &&
        isAuthAttack(t.title || "") &&
        overlaps(curTargets, targetsOf(`${t.title || ""} ${t.notes || ""}`))
      );
      if (clash) {
        skipped.push(`第 ${i + 1} 项：目标 ${curTargets.join(",")} 已有 auth 任务「${clash.title}」在跑，禁止并行`);
        continue;
      }
    }
    assigned.push({ target, spec, fp });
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
  if (skipped.length) {
    postGroup(sessionId, "system", `并行派单部分未执行：${skipped.join("；")}`, "notice", agentId);
    // 批次被裁剪但仍有空闲 Worker：主动要求指挥官补发差异化任务，避免 Worker 长期待命。
    const idleWorkers = agentsRef.current.filter(
      (w: any) => w.role === "worker" && !reserved.has(w.id) && w.apiKey?.trim()
    );
    if (idleWorkers.length) {
      void startAgentRun(sessionId, "leader",
        `[DELEGATE_BATCH_PARTIAL]\n本批次有 ${skipped.length} 项未派出（${skipped.join("；")}），` +
        `但仍有 ${idleWorkers.length} 个空闲 Worker（${idleWorkers.map((w: any) => w.name).join(",")}）。` +
        `如果这些任务确实不是重复劳动，请换角度重新拆分后补发 delegate_batch，不要让空闲 Worker 一直待命。`,
        { silentUser: true });
    }
  }
    if (specErrors.length) {
      const specKey = `delegate-batch-spec:${sessionId}:${agentId}`;
      const specAttempts = bumpRetry(specKey);
      if (specAttempts <= 2) {
        postGroup(sessionId, "system", `并行派单有 ${specErrors.length} 项结构不达标：${specErrors.join("；")}，已要求指挥官只重发这些项（第 ${specAttempts}/2 次）。`, "notice", agentId);
        void startAgentRun(sessionId, "leader", `[DELEGATE_BATCH_SPEC_RETRY]\n以下子任务结构不达标，未派出：\n${specErrors.join("\n")}\n请只重发这些未派出的项（已派出的不要重发），每项 8-400 字 goal、1-6 条 commands、8-300 字 done_when。\n参考：${DELEGATE_BATCH_REQUIRED_EXAMPLE}`, { silentUser: true });
      } else {
        postGroup(sessionId, "system", `并行派单结构连续 ${specAttempts - 1} 次不达标，已暂停修正：${specErrors.join("；")}。请手动修复或更换供应商。`, "error", agentId);
        clearRetry(specKey);
      }
    } else {
      clearRetry(`delegate-batch-spec:${sessionId}:${agentId}`);
    }
  const batchId = nowId("batch");
  const labels = assigned.map(({ target, spec }) => `${target.name}:${spec.goal.slice(0, 50)}`);
  postGroup(sessionId, "leader", `并行扇出 ${assigned.length} 个子任务（${batchId}）：${labels.join("；")}`, "delegate");

  for (const { target, spec, fp } of assigned) {
    const boardTitle = spec.goal.slice(0, 60);
    const boardNotes = `完成条件: ${spec.doneWhen.slice(0, 120)}；命令: ${spec.commands.join(" | ").slice(0, 240)}；批次: ${batchId}`;
    const existingTask = (getSession(sessionId)?.tasks || []).find((t: any) =>
      t.status !== "done" && t.title === boardTitle && (!t.assignee || t.assignee === "any" || t.assignee === target.id)
    );
    if (existingTask) upsertTask(sessionId, { id: existingTask.id, status: "in_progress", assignee: target.id, notes: boardNotes, fingerprint: fp ?? undefined });
    else upsertTask(sessionId, { title: boardTitle, status: "in_progress", assignee: target.id, notes: boardNotes, fingerprint: fp ?? undefined });
    postGroup(sessionId, target.id, "已收到并行子任务，开始执行。", "ack", "leader");
    void startAgentRun(sessionId, target.id, `来自指挥官的并行子任务（批次 ${batchId}）：\n${formatDelegateBody(spec)}\n\n这是与其他 Agent 同时执行的独立子任务。只完成本项，不要等待或重复其他 Worker 的工作；任务已在你名下，禁止 claim_task。完成后立即输出 report JSON（含 outcome / evidence），失败或受阻也如实 report。`, { from: "leader" });
  }
}

export async function handleDelegate(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, content, getSession, getAgent, postGroup, upsertTask, updateTasks, startAgentRun, pickWorker, bumpRetry, clearRetry, agentsRef, loadingAgentsRef } = ctx;
  const toRaw = String(action.to || "any").trim();
  const legacyTask = String(action.task || action.content || "").trim();
  const spec = readDelegateSpec(action);

  // 首轮探测硬拦截：session 无任何任务时拒绝单 delegate，要求 delegate_batch ≥2 项并行
  if ((getSession(sessionId)?.tasks || []).length === 0) {
    const fwAttempts = bumpRetry(`delegate-firstwave:${sessionId}`);
    if (fwAttempts <= 2) {
      postGroup(sessionId, "system",
        `这是对新目标的首次派单，不允许用单个 delegate（第 ${fwAttempts}/2 次）。请用 delegate_batch 至少拆 2 项并行：已知服务直探/快扫 + 全端口深扫。`,
        "notice", agentId);
      void startAgentRun(sessionId, "leader",
        `[DELEGATE_FIRSTWAVE_RETRY]\n首轮探测必须用 delegate_batch 至少拆 2 项并行执行：\n` +
        `1. 若题目/已知信息提到具体服务或协议（Telnet/FTP/SSH 等），第一项直接针对该服务端口探测/拓展；否则用快速常见端口扫描（top 1000）先出信号。\n` +
        `2. 第二项是常规全面侦察（全端口/服务版本识别），与第一项并行跑，不要等它完成。\n` +
        `不要在还没有任何开放端口信息时就做登录/爆破尝试。\n` +
        `请重新输出 delegate_batch，batch 至少 2 项。`,
        { silentUser: true });
      return;
    }
    clearRetry(`delegate-firstwave:${sessionId}`);
  }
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
      postGroup(sessionId, "system", `派单结构连续 ${attempts - 1} 次不达标（${specError}），已暂停本任务，请检查供应商结构化输出或手动派单。`, "error", agentId);
      clearRetry(`delegate-spec:${sessionId}:${agentId}`);
      return;
    } else {
      clearRetry(`delegate-spec:${sessionId}:${agentId}`);
    }
  }
  
  const broad = hasOverlyBroadScan(spec.commands);
  if (broad) {
    postGroup(sessionId, "system", `⚠️ 已拦截过宽范围的扫描派单：${broad}。`, "notice", agentId);
    void startAgentRun(sessionId, "leader",
      `[SCAN_TOO_BROAD]\n${broad}\n请明确目标主机/域名后重新 delegate，不要扫描整个网段。若确实需要内网发现，请先用 message 向用户确认范围。`,
      { silentUser: true });
    return;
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
  const fp = taskFingerprint(`${spec.goal} ${spec.commands.join(" ")}`);
  const dup = findDuplicateTask(getSession(sessionId)?.tasks, fp);
  if (dup?.status === "done" && !REDO_RE.test(spec.goal)) {
    postGroup(sessionId, "system",
      `⚠️ 与已完成任务「${dup.title}」同类（指纹 ${fp}），已拦截。若需重做请在 task_goal 写明原因。`,
      "notice", agentId);
    void startAgentRun(sessionId, "leader",
      `[DUPLICATE_BLOCKED]\n派单「${spec.goal}」与已完成「${dup.title}」同指纹 ${fp}，被拦截。\n先看共享台账；结论仍成立就直接推进下一步；必须重做时在 goal 写"为什么要重做"。`,
      { silentUser: true });
    return;
  }
  if (dup?.status === "in_progress") {
    // 前置去重：同一 Worker 已经在跑同指纹任务时，跳过重复启动，省一次无效 API 调用。
    if (dup.assignee && dup.assignee === target.id) {
      postGroup(sessionId, "system",
        `ℹ️ 任务「${dup.title}」已在 ${target.name} 处执行中（指纹 ${fp}），本次派单不重复启动；如需并行角度请换 Worker 或在 task_goal 说明差异。`,
        "notice", agentId);
      return;
    }
    postGroup(sessionId, "system",
      `ℹ️ 已有进行中任务「${dup.title}」同指纹 ${fp}；如属并行角度不同，请在 task_goal 说明。`,
      "notice", agentId);
  }
  postGroup(sessionId, "leader", `派单给 ${target.name}${isAuto ? "（自动选择）" : ""}：${spec.goal || legacyTask}`, "delegate", target.id);
  postGroup(sessionId, target.id, "已收到任务，开始执行。", "ack", "leader");
  
  const existingTask = (getSession(sessionId)?.tasks || []).find((t: any) =>
    t.status !== "done" && (t.title === boardTitle || displayTask.includes(t.title) || t.title.includes(boardTitle.slice(0, 20)))
  );
  if (existingTask) {
    upsertTask(sessionId, { id: existingTask.id, status: "in_progress", assignee: target.id, notes: boardNotes, fingerprint: fp ?? undefined });
  } else {
    upsertTask(sessionId, { title: boardTitle, status: "in_progress", assignee: target.id, notes: boardNotes, fingerprint: fp ?? undefined });
  }
  
  await startAgentRun(sessionId, target.id, `来自指挥官的任务：\n${taskBody}\n\n请直接执行，任务已在你名下，不要 claim_task。先看共享台账，不要重复已失败命令；需要命令就输出 run_shell JSON；需要联网搜索就 request_web；缺工具就 request_install；遇到问题可在群聊 message 求助其他 Agent；完成后输出 report JSON（含 outcome: success/failed/blocked）。`, { from: "leader" });
}
