import { useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LEADER_PROMPT, WORKER_PROMPT } from "../prompts";
import { parseAction } from "../utils/parse";
import { nowId } from "../utils/id";
import { providerForBaseUrl, retiredModelInfo } from "../utils/providers";
import { describeApiError, formatApiError } from "../utils/apiError";
import {
  registerKeys, pickKey, splitKeys, estimateTokens, defaultTpmBudget,
  parseRetryAfterMs, markRateLimited, releaseTokens, availableKeyCount, previewKeyWaitMs, RATE_LIMIT_FALLBACK_MS
} from "../utils/keyPool";
import { canTransition, isTaskStatus } from "../utils/tasks";

// 同一 Agent/会话的自动重试上限，避免“限流 -> 重试 -> 再限流”螺旋。
const MAX_AUTO_RETRY = 3;
const MAX_AUTO_NUDGE = MAX_AUTO_RETRY * 2;
const MAX_SESSION_API_FAILS = 10;

export function useAgentRunner(props: any) {
  const {
    agentsRef, setLoadingAgents, loadingAgentsRef, getAgent,
    getSession, appendMessage, updateLastAssistantMessage, updateSessionSummary, postGroup,
    updateTasks, upsertTask, upsertClue, requestOrRunCommand, handledActionsRef, retryCountsRef,
    cancelledAgentsRef, claimBackupKey
  } = props;

  // 同一个 Agent 的请求严格排队：避免两路请求共用同一 Key 池 / loading 状态，
  // 并防止两路 stream_chunk 在同一条 assistant 消息上交叉追加内容。
  // 锁只按 agentId 生效（全局），即同一 Agent 在任何会话中都串行执行。
  const agentRunLockRef = useRef<Record<string, boolean>>({});
  const lastAssignedWorkerRef = useRef<Record<string, string>>({});
  const abortIfCancelled = (agentId: string) => {
    if (!cancelledAgentsRef.current[agentId]) return false;
    cancelledAgentsRef.current[agentId] = false;
    setLoadingAgents((prev: any) => ({ ...prev, [agentId]: false }));
    return true;
  };
  const acquireAgentRunLock = async (agentId: string) => {
    while (agentRunLockRef.current[agentId]) {
      if (cancelledAgentsRef.current[agentId]) {
        cancelledAgentsRef.current[agentId] = false;
        return false;
      }
      await new Promise<void>((resolve) => window.setTimeout(resolve, 200));
    }
    // 排队期间被用户停止：不要抢到锁后继续发起请求。
    if (cancelledAgentsRef.current[agentId]) {
      cancelledAgentsRef.current[agentId] = false;
      return false;
    }
    agentRunLockRef.current[agentId] = true;
    return true;
  };
  const isAgentIdle = (sessionId: string, agentId: string) =>
    !loadingAgentsRef.current[agentId] && !props.isSandboxBusy?.(sessionId, agentId);

  /**
   * 公平调度：在所有空闲 Worker 中，从“上次被派单的人”的下一个开始轮转。
   * 旧逻辑取 idle[0]，会让配置里排第一的 Agent 永远接活、最后一个永远闲置。
   * 明确指定目标时不走这里。
   */
  const pickWorker = (sessionId: string) => {
    const workers = agentsRef.current.filter((a: any) => a.role === "worker");
    if (!workers.length) return null;
    const idle = workers.filter((a: any) => isAgentIdle(sessionId, a.id));
    const pool = idle.length ? idle : workers;
    const last = lastAssignedWorkerRef.current[sessionId];
    const lastIdx = last ? pool.findIndex((a: any) => a.id === last) : -1;
    const picked = pool[(lastIdx + 1) % pool.length];
    lastAssignedWorkerRef.current[sessionId] = picked.id;
    return picked;
  };

  const bumpRetry = (key: string) => {
    const n = (retryCountsRef.current[key] || 0) + 1;
    retryCountsRef.current[key] = n;
    return n;
  };
  const clearRetry = (key: string) => { delete retryCountsRef.current[key]; };
  const clearFormatRetries = (sessionId: string, agentId: string) => {
    for (const k of Object.keys(retryCountsRef.current)) {
      if (k.startsWith(`format:${sessionId}:${agentId}:`)) delete retryCountsRef.current[k];
    }
  };
  const postRetryExhausted = (sessionId: string, agentId: string | undefined, what: string) => {
    postGroup(
      sessionId, "system",
      `${what} 已连续 ${MAX_AUTO_RETRY} 次自动重试仍未恢复，已停止自动重试以避免继续消耗配额 / 触发更严重的限流。请检查该 Agent 的 API Key、Base URL 与 Model 后手动重试。`,
      "error", agentId
    );
  };

  const buildHistoryForAgent = (sessionId: string, agentId: string, extraUserText?: string) => {
    const session = getSession(sessionId); const agent = getAgent(agentId); if (!session || !agent) return [];
    const prompt = (agent.systemPrompt && agent.systemPrompt.trim()) ? agent.systemPrompt : (agent.role === "leader" ? LEADER_PROMPT : WORKER_PROMPT);
    const summary = ((session.summaries || {})[agentId] || "").trim();
    const msgs: {role:string; content:string}[] = [{ role: "system", content: prompt }];
    if (summary) msgs.push({ role: "system", content: `会话压缩记忆（仅供参考，若与最新用户指令冲突以最新为准）：\n${summary}` });
    const tasks = (session.tasks || []).slice(0, 10);
    if (tasks.length) {
      const taskText = tasks.map((t: any) => `- [${t.status}] ${t.title}${t.assignee ? ` (@${t.assignee})` : ""}${t.notes ? ` // ${t.notes}` : ""} (id:${t.id})`).join("\n");
      msgs.push({ role: "system", content: `【任务板】\n${taskText}` });
    }
    const attempts = (session.attempts || []).slice(0, 12);
    if (attempts.length) {
      const attemptText = attempts.map((a: any) => {
        const tail = String(a.output || "").replace(/\s+/g, " ").slice(-220);
        return `- ${a.ok ? "✅" : "❌"} @${a.agentId} exit=${a.exitCode ?? "?"} cmd=${String(a.command || "").slice(0, 160)} :: ${tail}`;
      }).join("\n");
      msgs.push({ role: "system", content: `【共享作战台账】（真实执行过的命令；禁止原样重复失败命令）\n${attemptText}` });
    }
    const clues = (session.clues || []).slice(0, 20);
    if (clues.length) {
      const clueText = clues.map((c: any) => `- 【${c.title}】(来自: ${c.source}): ${c.detail}`).join("\n");
      msgs.push({ role: "system", content: `【共享情报池】（已确认事实，优先基于它行动，不要重复探测同一事实）\n${clueText}` });
    }
    if (agent.role === "worker") {
      // 本轮 extraUserText 已是完整 TOOL_RESULT 时不要重复注入旧工具输出，避免同一份日志占两次 TPM。
      const hasFreshToolResult = Boolean(extraUserText && extraUserText.trim().startsWith("[TOOL_RESULT]"));
      const recentTool = hasFreshToolResult ? [] : (session.chats[agentId] || []).filter((m: any) => m.kind === "tool").slice(-1);
      for (const t of recentTool) {
        const clipped = (t.content || "").slice(-1200);
        msgs.push({ role: "user", content: `[最近工具输出]\n${clipped}` });
      }
    }
    const raw = (session.chats[agentId] || []).filter((m: any) => m.kind !== "tool" && (m.role === "user" || m.role === "assistant") && (m.content || "").trim());
    // Worker 的事实由台账/情报池保存，原始聊天只保留较短尾部，降低每一轮的 TPM 压力。
    const tail = raw.slice(agent.role === "worker" ? -12 : -24);
    for (const m of tail) {
      let content = m.content.trim();
      // 不把指挥官自己的历史压成 JSON，保留中文上下文；动作解析由完成回调负责。
      const maxLen = agent.role === "worker" ? 900 : 1200;
      if (content.length > maxLen) content = content.slice(0, Math.floor(maxLen / 2)) + "\n...[已截断]...\n" + content.slice(-Math.floor(maxLen / 2));
      msgs.push({ role: m.role === "assistant" ? "assistant" : "user", content });
    }
    if (extraUserText && extraUserText.trim()) msgs.push({ role: "user", content: extraUserText.trim() });
    return msgs;
  };

  const runAgentOnce = async (sessionId: string, agentId: string, userText: string, opts?: { silentUser?: boolean; meta?: string; from?: string }) => {
    const session = getSession(sessionId); const agent = getAgent(agentId); if (!session || !agent) return;
    const agentKeys = splitKeys(agent.apiKey);
    if (agentKeys.length === 0) { appendMessage(sessionId, agentId, { role: "assistant", kind: "chat", content: `❌ ${agent.name} 未配置 API Key` }); postGroup(sessionId, "system", `${agent.name} 未配置 API Key，无法执行任务。`, "error", agentId); return; }
    updateSessionSummary(sessionId, agentId, (opts?.silentUser ? `[系统] ${userText}` : `[用户] ${userText}`));
    if (!opts?.silentUser) appendMessage(sessionId, agentId, { role: "user", kind: "chat", content: userText, from: opts?.from || "user" });
    appendMessage(sessionId, agentId, { role: "assistant", kind: "chat", content: "", reason: "", startedAt: Date.now() });
    setLoadingAgents((prev: any) => ({ ...prev, [agentId]: true }));
    let effectiveKey = "";
    let reservedTokens = 0;
    try {
      // 协议提示只做最小约束，避免和系统提示词互相矛盾（旧版本这里要求“只输出 JSON”，
      // 与提示词里的“先中文思考”冲突，导致模型反复触发格式重试）。
      const extraHint = agent.role === "leader"
        ? "\n\n【输出要求】先写 2-6 行自然中文判断（给用户看），然后只输出一个 ```json 动作块。动作块里不要有多余文字。"
        : "\n\n【输出要求】先写 2-5 行自然中文思考，然后只输出一个 ```json 动作块。收到 [TOOL_RESULT] 后必须继续：run_shell / report / clue / request_web / request_install，不要只写文字。";
      const messages = buildHistoryForAgent(sessionId, agentId, userText + extraHint);
      if (abortIfCancelled(agentId)) return;

      // 关键：Key 池按“当前 Agent”隔离，每个 Agent 只轮转自己填写的 Key，绝不与其他 Agent 混用。
      const poolSize = registerKeys(agent.id, agent.baseUrl, agentKeys);
      reservedTokens = estimateTokens(JSON.stringify(messages)) + 1024;
      const tpmBudget = defaultTpmBudget(agent.baseUrl);
      let picked = pickKey(agent.id, agent.baseUrl, reservedTokens, tpmBudget);
      if (!picked) throw new Error(`${agent.name} 没有可用 API Key`);
      if (picked.waitMs > 0) {
        // 本地 TPM 等待不是 API 异常，旧逻辑不会进入 catch 里的交接分支。
        // 长等待时优先找“立即可运行”的空闲 Worker；同一家供应商且完全是同一批 Key 不算新增配额。
        if (picked.waitMs > 8000 && agent.role === "worker") {
          const myTask = (getSession(sessionId)?.tasks || []).find((t: any) => t.assignee === agentId && t.status === "in_progress");
          if (myTask) {
            let target: any = null;
            let targetWait = Infinity;
            for (const candidate of agentsRef.current) {
              if (candidate.role !== "worker" || candidate.id === agentId || !isAgentIdle(sessionId, candidate.id)) continue;
              const candidateKeys = splitKeys(candidate.apiKey);
              if (!candidateKeys.length) continue;
              const sameBaseUrl = String(candidate.baseUrl || "").replace(/\/+$/, "").toLowerCase() === String(agent.baseUrl || "").replace(/\/+$/, "").toLowerCase();
              if (sameBaseUrl && candidateKeys.every((k) => agentKeys.includes(k))) continue;
              registerKeys(candidate.id, candidate.baseUrl, candidateKeys);
              const candidateMessages = buildHistoryForAgent(sessionId, candidate.id, userText + extraHint);
              const candidateCost = estimateTokens(JSON.stringify(candidateMessages)) + 1024;
              const candidateWait = previewKeyWaitMs(candidate.id, candidate.baseUrl, candidateCost, defaultTpmBudget(candidate.baseUrl));
              if (candidateWait !== null && candidateWait < targetWait) {
                target = candidate;
                targetWait = candidateWait;
              }
            }
            if (target && targetWait <= 1500) {
              const waitSeconds = Math.ceil(picked.waitMs / 1000);
              const note = `${agent.name} 的 Key 池需等待约 ${waitSeconds} 秒，已将任务交接给可立即运行的 ${target.name}。`;
              setLoadingAgents((prev: any) => ({ ...prev, [agentId]: false }));
              updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: note, finishedAt: Date.now() }));
              upsertTask(sessionId, { id: myTask.id, assignee: target.id, notes: `Key 池等待，自动交接自 ${agent.name}` });
              postGroup(sessionId, "system", note, "notice", target.id);
              void startAgentRun(sessionId, target.id, `[TASK_HANDOFF]\n${agent.name} 的 Key 池需要等待约 ${waitSeconds} 秒，请你立即接手，不要重复台账里已经执行的命令。\n当前任务：${myTask.title}\n备注：${myTask.notes || "无"}\n\n最新上下文/工具结果：\n${userText}\n\n任务现已在你名下，禁止 claim_task 或只回复“开始执行”。请直接输出下一个实际动作：run_shell / request_web / request_install / report（含 outcome）。`, { silentUser: true, meta: `Key 池等待，接手自 ${agent.name}` });
              return;
            }
          }
        }

        const waitMs = Math.min(picked.waitMs, 90000);
        const waitReason = poolSize === 1
          ? `${agent.name} 唯一的 Key 正在冷却或已达本地 TPM 预算，需等待 ${Math.ceil(waitMs / 1000)} 秒；没有备用 Key 可切换`
          : `${agent.name} 的 ${poolSize} 个 Key 均在冷却或已达本地 TPM 预算，等待 ${Math.ceil(waitMs / 1000)} 秒后自动切换`;
        postGroup(sessionId, "system", `【Key 池】${waitReason}...`, "notice", agentId);
        await new Promise((resolve) => window.setTimeout(resolve, waitMs));
        if (abortIfCancelled(agentId)) return;
        picked = pickKey(agent.id, agent.baseUrl, reservedTokens, tpmBudget);
        if (!picked) throw new Error(`${agent.name} 没有可用 API Key`);
        if (picked.waitMs > 0) postGroup(sessionId, "system", `【Key 池】${agent.name} 的 Key 仍未完全恢复，将继续使用最早可用的 Key 尝试。`, "notice", agentId);
      }
      effectiveKey = picked.key;
      await invoke("call_ai_agent", { agentId, sessionId, apiKey: effectiveKey, baseUrl: agent.baseUrl, model: agent.model, messages });
      // 请求成功：清空该 Agent / 会话的 API 失败计数
      clearRetry(`apifail:${sessionId}:${agentId}`);
      clearRetry(`apifail-session:${sessionId}`);
    } catch (error) {
      if (effectiveKey) releaseTokens(agent.id, agent.baseUrl, effectiveKey, reservedTokens);
      const errText = String(error);
      setLoadingAgents((prev: any) => ({ ...prev, [agentId]: false }));
      updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, finishedAt: Date.now() }));
      const provider = providerForBaseUrl(agent.baseUrl);
      const retired = retiredModelInfo(agent.model, provider);
      const info = describeApiError(errText, { model: agent.model, providerLabel: provider.label, defaultModel: retired?.replacement || provider.defaultModel });
      const friendlyText = formatApiError(info);

      // 模型下线/认证失败/模型不存在：重试没有意义，直接明确告诉用户，避免空转。
      if (info.kind === "model_retired" || info.kind === "auth" || info.kind === "model_not_found") {
        updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: friendlyText, rawContent: errText }));
        appendMessage(sessionId, agentId, { role: "assistant", kind: "tool", content: `⚠️ ${friendlyText}` });
        postGroup(sessionId, "system", `${agent.name}：${friendlyText}`, "error", agentId);
        return;
      }
      appendMessage(sessionId, agentId, { role: "assistant", kind: "chat", content: `❌ ${friendlyText}` });

      // 额度用尽与普通限流要分开处理：
      // - 普通 429/TPM：等冷却或换 Key 有用。
      // - 额度用尽：等待没用，必须换账号（备用 Key 池）。
      const quotaExhausted = /insufficient[_\s-]?quota|quota[_\s-]?(exceeded|exhausted)|exceeded your (current )?quota|billing (hard )?limit|payment required|insufficient[_\s-]?(credit|credits|balance|funds)|credit balance|out of credits|tokens per day|\bTPD\b|daily (limit|quota|allowance)|requests per day|\bRPD\b|resource[_\s-]?exhausted|余额不足|额度(已)?(用完|耗尽|不足)|\b402\b/i.test(errText);
      const rateLimited = !quotaExhausted && /rate.?limit|429|tokens per minute|too many requests/i.test(errText);
      const transient = !quotaExhausted && /timeout|timed out|fetch|network|connection|5[0-9]{2}|bad gateway|service unavailable|overloaded/i.test(errText);

      if (quotaExhausted) {
        // 优先从备用 Key 池取一个可用 Key，并自动替换该 Agent 的 Key / Base URL / Model。
        const claimed = claimBackupKey?.(agentId);
        if (claimed?.ok) {
          clearRetry(`apifail:${sessionId}:${agentId}`);
          clearRetry(`apifail-session:${sessionId}`);
          const switched = `♻️ ${agent.name} 当前 Key 额度已用完，已从备用 Key 池取用 ${claimed.providerLabel} Key，并自动切换 Base URL / Model。`;
          updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: switched }));
          postGroup(sessionId, "system", switched, "notice", agentId);
          window.setTimeout(() => {
            if (!loadingAgentsRef.current[agentId]) void startAgentRun(sessionId, agentId, `[API_RETRY]\n刚才因额度用尽，系统已自动切换到 ${claimed.providerLabel} 备用 Key。请继续当前任务。\n${userText}`, { silentUser: true, meta: "备用 Key 切换" });
          }, 400);
          return;
        }
        const drained = `❌ ${agent.name} 的 API Key 额度已用完，且备用 Key 池中没有可用 Key。\n请到 设置 → 备用 API Key 池 添加新的 Key 后手动重试。`;
        updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: drained }));
        postGroup(sessionId, agentId, drained, "error");
        return;
      }

      if (rateLimited || transient) {
        // 供应商队列拥堵（如 NVIDIA 的 router queue max_wait_ms）通常几秒内不会恢复，退避久一点。
        const queueCongested = /queue max_wait|router policy|overloaded|at capacity/i.test(errText);
        const waitMs = rateLimited
          ? (parseRetryAfterMs(errText) ?? RATE_LIMIT_FALLBACK_MS)
          : (queueCongested ? 20000 : 5000);
        const agentAttempts = bumpRetry(`apifail:${sessionId}:${agentId}`);
        const sessionAttempts = bumpRetry(`apifail-session:${sessionId}`);
        if (rateLimited && effectiveKey) markRateLimited(agent.id, agent.baseUrl, effectiveKey, errText);
        if (agentAttempts > MAX_AUTO_RETRY || sessionAttempts > MAX_SESSION_API_FAILS) {
          postRetryExhausted(sessionId, agentId, rateLimited ? `${agent.name} 的 API 持续限流` : `${agent.name} 的 API 持续失败`);
          return;
        }
        if (rateLimited) {
          const ownReady = availableKeyCount(agent.id, agent.baseUrl) > 0;
          if (ownReady) {
            postGroup(sessionId, "system", `API 触发速率限制（TPM），已冷却当前 Key 并切换本 Agent 的备用 Key，立即重试（第 ${agentAttempts}/${MAX_AUTO_RETRY} 次）...`, "notice", agentId);
            window.setTimeout(() => {
              if (!loadingAgentsRef.current[agentId]) void startAgentRun(sessionId, agentId, `[API_RETRY]\n刚才因限流失败，系统已切换本 Agent 的备用 Key。请继续当前任务。\n${userText}`, { silentUser: true, meta: "切换本 Agent 备用 Key" });
            }, 400);
            return;
          }
          postGroup(sessionId, "system", `API 触发速率限制（TPM），已冷却当前 Key ${Math.ceil(waitMs / 1000)} 秒（第 ${agentAttempts}/${MAX_AUTO_RETRY} 次自动重试）。`, "notice", agentId);
        }
        if (agent.role === "worker") {
          const others = agentsRef.current.filter((a: any) => a.role === "worker" && a.id !== agentId && isAgentIdle(sessionId, a.id) && a.apiKey.trim());
          if (others.length) {
            const target = others[Math.floor(Math.random() * others.length)];
            postGroup(sessionId, "system", `${agent.name} 遇到 API 错误，自动改派给空闲的 ${target.name} 继续任务。`, "notice");
            const st = getSession(sessionId);
            const myTask = st?.tasks?.find((t: any) => t.assignee === agentId && t.status === "in_progress");
            if (myTask) upsertTask(sessionId, { id: myTask.id, assignee: target.id, notes: `自动交接自 ${agent.name}` });
            void startAgentRun(sessionId, target.id, `[TASK_HANDOFF]\n原任务 Agent（${agent.name}）遇到 API 错误，请接手继续。\n上下文/任务：\n${userText}\n\n请直接继续执行（需要命令就 run_shell；需要联网 request_web；完成就 report）。`, { silentUser: true, meta: `接手自 ${agent.name}` });
            return;
          }
        }
        postGroup(sessionId, "system", `${agent.name} 遇到 API 错误，将在 ${Math.ceil(waitMs / 1000)} 秒后自动重试...`, "notice");
        window.setTimeout(() => {
          if (!loadingAgentsRef.current[agentId]) void startAgentRun(sessionId, agentId, `[API_RETRY]\n刚才因 API 错误失败。请继续当前任务。\n${userText}`, { silentUser: true, meta: "自动重试" });
        }, waitMs);
        return;
      }
      postGroup(sessionId, agentId, `执行失败：${errText}`, "error");
    }
  };

  const startAgentRun = async (sessionId: string, agentId: string, userText: string, opts?: { silentUser?: boolean; meta?: string; from?: string }) => {
    const session = getSession(sessionId); const agent = getAgent(agentId);
    if (!session || !agent) return;
    if (!(await acquireAgentRunLock(agentId))) return;
    try {
      await runAgentOnce(sessionId, agentId, userText, opts);
    } finally {
      agentRunLockRef.current[agentId] = false;
    }
  };

  const handleCompletedAgentMessage = async (sessionId: string, agentId: string, content: string) => {
    const action = parseAction(content);
    if (!action || typeof action !== "object") {
      const agent = getAgent(agentId);
      const trimmed = (content || "").trim();
      if (agent?.role === "leader") {
        if (trimmed) {
          updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: trimmed, rawContent: content }));
          postGroup(sessionId, agentId, trimmed, "message");
          const nudgeKey = `leader-nojson:${sessionId}`;
          const nowTs = Date.now();
          if (nowTs - (handledActionsRef.current[nudgeKey] || 0) > 5000) {
            handledActionsRef.current[nudgeKey] = nowTs;
            const attempts = bumpRetry(`format:${sessionId}:${agentId}:nojson`);
            if (attempts > MAX_AUTO_RETRY) {
              postRetryExhausted(sessionId, agentId, "指挥官持续只输出文字而不输出 JSON 动作");
            } else {
              postGroup(sessionId, "system", `指挥官只输出了文字，系统正在要求它补一个 JSON 动作块...（第 ${attempts}/${MAX_AUTO_RETRY} 次）`, "notice");
              void startAgentRun(sessionId, "leader", `[FORMAT_RETRY]\n你刚才只输出了自然语言，缺少系统可执行的 JSON 动作块。\n- 如果还能推进：输出 {"action":"delegate","to":"any","task":"目标 + 已知 + 禁止重复 + 验收标准 + 超时"}\n- 如果已经完成：输出 {"action":"summary","content":"最终结果（人类语言）"}\n- 如果确实受阻：输出 {"action":"summary","content":"失败原因 + 已排除路径 + 需要用户提供什么"}\n不要为了派单而派单。`, { silentUser: true });
            }
          }
        } else {
          const nudgeKey = `leader-empty:${sessionId}`;
          const nowTs = Date.now();
          const prev = handledActionsRef.current[nudgeKey] || 0;
          if (nowTs - prev > 5000) {
            handledActionsRef.current[nudgeKey] = nowTs;
            const attempts = bumpRetry(`format:${sessionId}:${agentId}:empty`);
            if (attempts > MAX_AUTO_RETRY) {
              updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: m.content || "（模型连续未输出有效 JSON，已停止自动重试）", rawContent: content }));
              postRetryExhausted(sessionId, agentId, "指挥官持续无可见 JSON 回复");
            } else {
              updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: `（模型未输出可见JSON回复，正在自动重试格式... 第 ${attempts}/${MAX_AUTO_RETRY} 次）`, rawContent: content }));
              void startAgentRun(sessionId, agentId, `[FORMAT_RETRY]\n你刚才没有输出可见的最终 JSON。请把刚才的答案用且仅用一个 JSON 对象重新输出，例如：{"action":"summary","content":"你的答案"}。不要输出 Markdown/纯文本。`, { silentUser: true });
            }
          } else {
            updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: m.content || "（无可见回复，请重试）", rawContent: content }));
          }
        }
      } else if (agent?.role === "worker") {
        const fallback = trimmed || "";
        if (!fallback) {
          const nudgeKey = `worker-empty:${sessionId}:${agentId}`;
          const nowTs = Date.now();
          const prev = handledActionsRef.current[nudgeKey] || 0;
          if (nowTs - prev > 8000) {
            handledActionsRef.current[nudgeKey] = nowTs;
            const attempts = bumpRetry(`format:${sessionId}:${agentId}:empty`);
            if (attempts > MAX_AUTO_RETRY) {
              updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: m.content || "（模型连续未输出有效 JSON，已停止自动重试）", rawContent: content }));
              postRetryExhausted(sessionId, agentId, `${agent?.name || agentId} 持续无可见 JSON 回复`);
              void startAgentRun(sessionId, "leader", `[AGENT_REPORT]\nfrom: ${agent?.name || agentId} (${agentId})\nreport:\n该 Worker 连续 ${MAX_AUTO_RETRY} 次无有效 JSON 回复，自动重试已停止。请换一个可用 Agent 或重新规划下一步。`, { silentUser: true });
              return;
            }
            if (attempts >= 2) {
              const others = agentsRef.current.filter((a: any) => a.role === "worker" && a.id !== agentId && isAgentIdle(sessionId, a.id) && a.apiKey.trim());
              if (others.length) {
                const target = others[0];
                postGroup(sessionId, "system", `${agent?.name || agentId} 连续产生无效回复，系统自动交接给 ${target.name}（第 ${attempts}/${MAX_AUTO_RETRY} 次）。`, "notice");
                void startAgentRun(sessionId, target.id, `[TASK_HANDOFF]\n原 Agent (${agent?.name || agentId}) 连续空回复卡死，请你接手。\n请查阅群聊或情报池，继续推进当前任务。`, { silentUser: true });
                return;
              }
            }
            const lastTool = [...(getSession(sessionId)?.chats?.[agentId] || [])].reverse().find((m: any) => m.kind === "tool")?.content || "";
            const toolHint = lastTool ? `\n最近工具输出（节选）：\n${lastTool.slice(-1200)}` : "";
            updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: `（模型未输出可见JSON回复，正在自动重试... 第 ${attempts}/${MAX_AUTO_RETRY} 次）`, rawContent: content }));
            void startAgentRun(sessionId, agentId, `[FORMAT_RETRY]\n你刚才没有输出可见的最终 JSON。请根据当前任务和最近工具结果继续执行，不要停。${toolHint}\n\n只输出一个 JSON 对象：\n- 继续执行命令：{"action":"run_shell","command":"..."}\n- 完成汇报：{"action":"report","content":"..."}\n- 缺工具：{"action":"request_install","tool":"...","reason":"...","command":"..."}\n不要输出 Markdown/纯文本。`, { silentUser: true });
          } else {
            updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: m.content || "（无可见回复，正在等待自动重试...）", rawContent: content }));
          }
          return;
        }
        // 非空但不是合法 JSON：常见于模型把中文写进 json 代码块，或只写了“我来领取任务”。
        // 先让 Worker 自己按协议重发，而不是立刻把半成品甩给指挥官（会浪费一轮，指挥官拥堵时会直接卡死）。
        const noJsonKey = `worker-nojson:${sessionId}:${agentId}`;
        const nowTs = Date.now();
        const prev = handledActionsRef.current[noJsonKey] || 0;
        if (nowTs - prev <= 8000) {
          updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: m.content || fallback, rawContent: content }));
          return;
        }
        handledActionsRef.current[noJsonKey] = nowTs;
        const attempts = bumpRetry(`format:${sessionId}:${agentId}:nojson`);
        updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: fallback, rawContent: content }));
        if (attempts > MAX_AUTO_RETRY) {
          postGroup(sessionId, agentId, `（非JSON回复）${fallback}`, "report");
          await startAgentRun(sessionId, "leader", `[AGENT_REPORT]\nfrom: ${agent.name} (${agent.id})\nreport:\n${fallback}\n\n注意：该 Worker 连续 ${MAX_AUTO_RETRY} 次未按 JSON 协议回复。请换一个 Agent 或重新规划下一步，不要让它原样重试。`, { silentUser: true });
          return;
        }
        const lastTool = [...(getSession(sessionId)?.chats?.[agentId] || [])].reverse().find((m: any) => m.kind === "tool")?.content || "";
        const toolHint = lastTool ? `\n最近工具输出（节选）：\n${lastTool.slice(-1200)}` : "";
        postGroup(sessionId, "system", `${agent.name} 的回复不是合法 JSON 动作，系统要求它按协议重发（第 ${attempts}/${MAX_AUTO_RETRY} 次）...`, "notice", agentId);
        void startAgentRun(sessionId, agentId, `[FORMAT_RETRY]\n你刚才的输出不是系统能执行的 JSON 动作（常见原因：把中文写进了 json 代码块）。\n当前任务已经在你名下，不要输出 claim_task，直接执行。${toolHint}\n\n只输出一个合法 JSON 对象，中文思考放在代码块外：\n- 执行命令：{"action":"run_shell","command":"timeout 15s ..."}\n- 记录线索：{"action":"clue","title":"...","detail":"..."}\n- 完成汇报：{"action":"report","outcome":"success|failed|blocked","content":"...","evidence":"..."}\n- 缺工具：{"action":"request_install","tool":"...","reason":"...","command":"..."}`, { silentUser: true });
      }
      return;
    }
    updateSessionSummary(sessionId, agentId, content.slice(0, 500));
    const agent = getAgent(agentId);
    const type = String(action.action || "").toLowerCase();
    // 收到非 summary 的合法 JSON 动作，说明格式已恢复；summary 的催单计数需要保留到真正派单为止。
    if (type !== "summary") clearFormatRetries(sessionId, agentId);

    if (agent?.role === "leader") {
      // friendly 会替换真正的 JSON 动作，因此把前面遗留的孤立 ```json 开头也去掉，避免界面出现空代码块。
      const thought = content.split(/{\s*"action"/)[0].replace(/```(?:json)?\s*$/i, "").trim();
      let friendly = "";
      if (type === "summary") friendly = String(action.content || action.summary || "").trim();
      else if (type === "message") friendly = String(action.content || "").trim();
      else if (type === "plan") {
        const lines = Array.isArray(action.tasks) ? action.tasks.map((t:any,i:number)=>`${i+1}. ${String(t?.title||"未命名任务")}${t?.assignee?`（${String(t.assignee)}）`:""}`).join("\n") : "";
        friendly = [String(action.content || "已制定任务清单。").trim(), lines].filter(Boolean).join("\n");
      }
      else if (type === "delegate") friendly = `已派单给 ${String(action.to || "any")}：${String(action.task || action.content || "").trim()}`;
      else if (type === "web_search") friendly = `正在为你联网搜索：${String(action.query || action.q || action.content || "").trim()}`;
      else if (type === "task_update") friendly = `已更新任务状态：${String(action.task_id || action.id || "")} -> ${String(action.status || "")}${action.note ? `（${String(action.note)}）` : ""}`;
      else if (type === "request_install") friendly = `需要安装工具：${String(action.tool || "")}\n原因：${String(action.reason || action.content || "")}\n建议命令：${String(action.command || action.cmd || "")}\n请你确认是否执行。`;
      if (friendly) { const finalDisplay = (thought ? thought + "\n\n" : "") + friendly; updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: finalDisplay, rawContent: content })); }
    } else if (agent?.role === "worker") {
      // friendly 会替换真正的 JSON 动作，因此把前面遗留的孤立 ```json 开头也去掉，避免界面出现空代码块。
      const thought = content.split(/{\s*"action"/)[0].replace(/```(?:json)?\s*$/i, "").trim();
      let friendly = "";
      if (type === "run_shell") friendly = `收到，准备执行命令：${String(action.command || action.cmd || "").trim()}`;
      else if (type === "report") friendly = String(action.content || action.result || "").trim();
      else if (type === "message") friendly = String(action.content || "").trim();
      else if (type === "request_web") friendly = `我需要联网搜索：${String(action.query || action.content || "").trim()}（已向指挥官申请）`;
      else if (type === "request_install") friendly = `我需要安装工具：${String(action.tool || "").trim()}（已向指挥官申请，等待你确认）`;
      else if (type === "claim_task") friendly = `我来领取这个任务：${String(action.task_id || "").trim()}`;
      else if (type === "clue") friendly = `发现关键线索：[${String(action.title || "").trim()}] - ${String(action.detail || "").trim()}`;
      if (friendly) { const finalDisplay = (thought ? thought + "\n\n" : "") + friendly; updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: finalDisplay, rawContent: content })); }
    }

    const actionKey = `${sessionId}:${agentId}:${type}:${JSON.stringify(action)}`;
    const nowTs = Date.now();
    const prevTs = handledActionsRef.current[actionKey] || 0;
    const windowMs = type === "run_shell" ? 1500 : 2500;
    if (nowTs - prevTs < windowMs) return;
    handledActionsRef.current[actionKey] = nowTs;

    if (type === "delegate" && agent?.role === "leader") {
      const toRaw = String(action.to || "any").trim();
      const task = String(action.task || action.content || "").trim();
      if (!task) { postGroup(sessionId, "leader", `派单失败：缺少任务内容。原始内容：${content}`, "error"); return; }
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

      // 不拦截 telnet 任务本身，只补充可用做法；强行指定 telnetlib 会在 Python 3.13+ 直接 ModuleNotFoundError。
      let taskWithHint = task;
      if (task.toLowerCase().includes("telnet") && !/nc\s|python3/.test(task)) {
        taskWithHint = `${task}\n\n【环境提示】Python 3.13+ 已移除 telnetlib，禁止 import telnetlib。请用 printf 管道喂给 nc（例如 printf '\\n' | nc -w 5 <host> 23），或用 python3 -c 写 socket + settimeout。`;
      }

      postGroup(sessionId, "leader", `派单给 ${target.name}${isAuto ? "（自动选择）" : ""}：${task}`, "delegate", target.id);
      postGroup(sessionId, target.id, "已收到任务，开始执行。", "ack", "leader");
      const existingTask = (getSession(sessionId)?.tasks || []).find((t: any) =>
        t.status !== "done" && (t.title === task.slice(0, 60) || task.includes(t.title) || t.title.includes(task.slice(0, 20)))
      );
      if (existingTask) {
        upsertTask(sessionId, { id: existingTask.id, status: "in_progress", assignee: target.id, notes: "重新派发/更新" });
      } else {
        upsertTask(sessionId, { title: task.slice(0, 60), status: "in_progress", assignee: target.id, notes: "派单自动创建" });
      }
      await startAgentRun(sessionId, target.id, `来自指挥官的任务：\n${taskWithHint}\n\n请直接执行，任务已在你名下，不要 claim_task。先看共享台账，不要重复已失败命令；需要命令就输出 run_shell JSON；需要联网搜索就 request_web；缺工具就 request_install；遇到问题可在群聊 message 求助其他 Agent；完成后输出 report JSON（含 outcome: success/failed/blocked）。`, { from: "leader" });
      return;
    }

    if (type === "run_shell" && agent?.role === "worker") {
      const cmd = String(action.command || action.cmd || "").trim();
      if (!cmd) return;
      
      // --- 优化点4：防上下文爆炸，拦截巨型命令 ---
      if (cmd.length > 1500) {
        postGroup(sessionId, "system", `${agent.name} 输出了过长的命令 (${cmd.length} 字符)，系统已拦截以防上下文爆炸。`, "error", agentId);
        await startAgentRun(sessionId, agentId, `[SYSTEM_NUDGE] 你的命令过长（${cmd.length}字符），导致系统无法安全执行。\n请将复杂交互拆分为多步，或者精简你的 Python 代码（去掉冗余的 print 和 try-catch）。确保核心逻辑在 40 行以内。`, { silentUser: true });
        return;
      }
      // ----------------------------------------

      postGroup(sessionId, agentId, `收到，准备执行命令：${cmd}`, "run_shell");
      await requestOrRunCommand(agentId, cmd, sessionId, true);
      return;
    }

    if (type === "clue" && agent?.role === "worker") {
      const title = String(action.title || "").trim() || "未知线索";
      const detail = String(action.detail || "").trim();
      if (detail) {
        upsertClue(sessionId, { title, detail, source: agentId });
        postGroup(sessionId, "system", `【情报入库】已记录新线索：${title}`, "notice");
        await startAgentRun(sessionId, agentId, `[SYSTEM] 你提供的线索已被成功记录入库。请继续执行当前任务（run_shell / report 等）。`, { silentUser: true });
      }
      return;
    }

    if (type === "report" && agent?.role === "worker") {
      const report = String(action.content || action.result || "").trim();
      if (!report) return;
      // 结构化 outcome：默认 failed，只有明确 success 才算完成；缺字段时用文本勉强推断。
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
        // 只有 success 才真正完成任务；失败/受阻保留任务，避免指挥官误以为已经做完。
        if (outcome === "success") upsertTask(sessionId, { id: myTask.id, status: "done", notes: report.slice(0, 160) });
        else upsertTask(sessionId, { id: myTask.id, status: outcome === "blocked" ? "blocked" : "pending", notes: `${outcome}: ${report.slice(0, 140)}` });
      }

      // 只有 success 才允许自动接续下一个任务；失败先回指挥官重新规划，避免一个 Agent 在死路上连跑。
      if (outcome === "success") {
        const nextTask = (getSession(sessionId)?.tasks || []).find((t: any) => t.status === "pending" && (!t.assignee || t.assignee === "any" || t.assignee === agentId));
        if (nextTask) {
          upsertTask(sessionId, { id: nextTask.id, status: "in_progress", assignee: agentId, notes: "自动接续队列任务" });
          postGroup(sessionId, "system", `任务队列：${agent.name} 自动接续任务「${nextTask.title}」`, "task_queue", agentId);
          await startAgentRun(sessionId, agentId, `[TASK_QUEUE]\n你已自动接续待办任务：${nextTask.title}\n备注：${nextTask.notes || "无"}\n任务已在你名下，禁止 claim_task 或只回复“开始执行”。请直接推进：需要命令 run_shell；需要联网 request_web；完成后 report（含 outcome）。`, { from: "system" });
        }
      }

      await startAgentRun(sessionId, "leader", `[AGENT_REPORT]\nfrom: ${agent.name} (${agent.id})\noutcome: ${outcome}\nreport:\n${report}\n\n请查看共享台账与情报池后再决策：\n1. outcome=success：确认证据是否足够；拿到 flag 才 summary，否则派下一步。\n2. outcome=failed/blocked：不要让同一个 Agent 原样重试；换方法或换 Agent，并写清“这次哪里不同”。\n3. 同一个假设连续失败 2 次必须换假设。\n请直接输出一个 JSON 动作块（delegate / task_update / summary）。`, { silentUser: true });
      return;
    }

    if (type === "summary" && agent?.role === "leader") {
      const sumText = String(action.content || "").trim();
      if (!sumText) return;
      // 指挥官给用户的必须是人类语言；JSON 只用于系统执行，不直接展示。
      postGroup(sessionId, "leader", sumText, "summary");
      const looksFinished = /flag\{|成功拿到|已获取.*flag|失败|无解|放弃|blocked|受阻|无法继续|需要人工|已排除/i.test(sumText);
      if (!looksFinished) {
        const nudgeKey = `leader-summary:${sessionId}`;
        const nowTs = Date.now();
        if (nowTs - (handledActionsRef.current[nudgeKey] || 0) > 5000) {
          handledActionsRef.current[nudgeKey] = nowTs;
          const attempts = bumpRetry(`format:${sessionId}:${agentId}:summary`);
          if (attempts > MAX_AUTO_RETRY) {
            postRetryExhausted(sessionId, agentId, "指挥官持续输出未完成的 summary 且拒绝派单");
          } else {
            postGroup(sessionId, "system", `指挥官给出了中间简报但未派发下一步，系统正在催单...（第 ${attempts}/${MAX_AUTO_RETRY} 次）`, "notice");
            void startAgentRun(sessionId, "leader", `[SYSTEM_NUDGE]\n你刚才输出了中间简报，但任务并未完成。请立刻根据共享台账和情报池输出下一步动作：\n- 能继续：输出 {"action":"delegate","to":"any","task":"目标 + 已知 + 禁止重复 + 验收标准 + 超时"}\n- 确实无法继续：输出 {"action":"summary","content":"明确说明失败原因、已排除路径、需要用户提供什么"}，不要假装完成。\n只输出一个 JSON 动作块。`, { silentUser: true });
          }
        }
      }
      return;
    }

    if (type === "request_web" && agent?.role === "worker") {
      const query = String(action.query || action.content || "").trim();
      if (!query) return;
      postGroup(sessionId, agentId, `请求指挥官联网搜索：${query}`, "web_request", "leader");
      await startAgentRun(sessionId, "leader", `[WEB_REQUEST]\nfrom: ${agent.name} (${agent.id})\nquery: ${query}\n\n请使用 web_search 动作联网搜索并把结果发回群聊。`, { silentUser: true });
      return;
    }

    if (type === "web_search" && agent?.role === "leader") {
      const query = String(action.query || action.q || action.content || "").trim();
      if (!query) return;
      const qLower = query.toLowerCase();
      const suspiciousFlagSearch = /\bflag\b|root flag|user flag|\/root\/|proof\.txt|32 hex|ctf flag|htb .*flag|meow .*flag/.test(qLower);
      if (suspiciousFlagSearch) {
        postGroup(sessionId, "leader", `已拦截不合适的联网搜索（疑似直接找靶机 flag）：${query}`, "notice");
        await startAgentRun(sessionId, "leader", `[WEB_SEARCH_BLOCKED]\nquery: ${query}\nreason: 这是靶机题目取证/找 flag 请求，不应通过网页搜索直接找答案。请改为 delegate 给空闲 Worker，在靶机上执行命令获取证据（如 telnet/nc 登录后 ls /root && cat /root/flag.txt），再 summary。`, { silentUser: true });
        return;
      }
      postGroup(sessionId, "leader", `正在联网搜索：${query}`, "web_search");
      try {
        if (!(window as any).__TAURI_INTERNALS__) throw new Error("当前在浏览器调试模式，无法调用 Tauri 后端进行联网搜索。");
        const result = await invoke("web_search", { query, limit: 5 });
        postGroup(sessionId, "leader", `搜索结果（${query}）：\n${String(result)}`, "web_result");
        await startAgentRun(sessionId, "leader", `[WEB_SEARCH_RESULT]\nquery: ${query}\nresult:\n${String(result)}\n\n请根据搜索结果回复群聊/继续派单/输出 summary。若这是靶机 flag/取证任务，不要继续搜索答案，应该 delegate Worker 去靶机执行。`, { silentUser: true });
      } catch (e) {
        postGroup(sessionId, "leader", `联网搜索失败：${String(e)}`, "error");
        await startAgentRun(sessionId, "leader", `[WEB_SEARCH_RESULT]\nquery: ${query}\nerror: ${String(e)}\n\n请告知结果并给出替代建议。`, { silentUser: true });
      }
      return;
    }

    if (type === "plan" && agent?.role === "leader") {
      const tasks = Array.isArray(action.tasks) ? action.tasks : [];
      if (tasks.length > 0) {
        updateTasks(sessionId, (prev: any) => {
          const next = [...prev];
          for (const t of tasks) {
            const title = String((t as any)?.title || "").trim();
            if (!title) continue;
            const dup = next.find((x: any) => x.status !== "done" && (x.title === title || x.title.includes(title) || title.includes(x.title)));
            if (!dup) {
              next.unshift({ id: nowId("task"), title, status: "pending", assignee: String((t as any)?.assignee || "any"), notes: String((t as any)?.notes || ""), createdAt: Date.now(), updatedAt: Date.now() });
            }
          }
          return next.slice(0, 50);
        });
        const lines = tasks.map((t: any, i: number) => `${i + 1}. ${String(t?.title || "")}${t?.assignee ? `（${t.assignee}）` : ""}`).join("\n");
        postGroup(sessionId, "leader", `任务清单已更新：\n${lines}`, "plan");
        const idle = pickWorker(sessionId);
        const first = tasks.find((t: any) => String(t?.assignee || "any") !== "leader");
        if (idle && first?.title) {
          const created = (getSession(sessionId)?.tasks || []).find((t: any) => t.title === String(first.title) && t.status === "pending");
          if (created) upsertTask(sessionId, { id: created.id, status: "in_progress", assignee: idle.id, notes: String(first?.notes || "自动派发") });
          postGroup(sessionId, "leader", `自动派发首个任务给 ${idle.name}：${String(first.title)}`, "delegate", idle.id);
          await startAgentRun(sessionId, idle.id, `来自指挥官的任务（任务清单）：\n${String(first.title)}\n\n${String(first?.notes || "")}\n\n任务已在你名下，禁止 claim_task 或只回复“开始执行”。请直接执行：需要命令就输出 run_shell JSON；需要联网搜索就 request_web；缺工具就 request_install；完成后 report（含 outcome）。`, { from: "leader" });
        }
      } else {
        postGroup(sessionId, "leader", "计划已收到，但没有可解析的 tasks。", "notice");
      }
      return;
    }

    if (type === "task_update" && agent?.role === "leader") {
      const taskId = String(action.task_id || action.id || "").trim();
      const statusRaw = String(action.status || "").trim();
      const note = String(action.note || action.content || "").trim();
      if (taskId) {
        // 状态机校验：拒绝未知状态与非法转移，避免任务被随手改成任意值。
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
      return;
    }

    if (type === "claim_task" && agent?.role === "worker") {
      const tasks = (getSession(sessionId)?.tasks || []);
      const requestedId = String(action.task_id || "").trim();
      // 优先回到已经派给本 Agent 的任务；模型自行编造的 task_id 不能覆盖真实指派。
      const ownActive = tasks.find((t: any) => t.status === "in_progress" && t.assignee === agentId);
      const task = ownActive ||
        tasks.find((t: any) => requestedId && t.id === requestedId) ||
        tasks.find((t: any) => t.status === "pending" && (!t.assignee || t.assignee === "any" || t.assignee === agentId));
      if (!task) {
        // claim 不是终态。旧逻辑在这里直接 return，导致 Agent 永远停在这一句。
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
      return;
    }

    if (type === "request_install" && (agent?.role === "worker" || agent?.role === "leader")) {
      const tool = String(action.tool || action.name || "").trim();
      const reason = String(action.reason || action.content || "").trim();
      const command = String(action.command || action.cmd || "").trim();

      const installRequestKey = `install-req:${sessionId}:${agentId}:${tool}`;
      const nowTs = Date.now();
      const prevReq = handledActionsRef.current[installRequestKey] || 0;
      if (nowTs - prevReq < 15000) {
        const attempts = bumpRetry(`nudge:${sessionId}:${agentId}:install:${tool}`);
        if (attempts > MAX_AUTO_NUDGE) {
          postGroup(sessionId, "system", `${agent?.name || agentId} 已连续 ${MAX_AUTO_NUDGE} 次重复申请安装 ${tool}，已停止自动纠正。请手动决定是否安装。`, "error", agentId);
        } else {
          postGroup(sessionId, agentId, `拒绝重复申请安装：${tool}。请立刻改用 python3 或 nc 等替代方案。（第 ${attempts}/${MAX_AUTO_NUDGE} 次）`, "error");
          await startAgentRun(sessionId, agentId, `[SYSTEM] 你正在反复申请安装 ${tool}，这已经被系统拦截。禁止再次申请。立刻使用 python3 编写替代脚本，或直接使用 nc。`, { silentUser: true });
        }
        return;
      }
      handledActionsRef.current[installRequestKey] = nowTs;

      if (agent.role === "worker") {
        postGroup(sessionId, agentId, `申请安装工具：${tool}，原因：${reason}，等待指挥官评估。`, "install_request", "leader");
        await startAgentRun(sessionId, "leader", `[INSTALL_REQUEST]\nfrom: ${agent.name} (${agent.id})\ntool: ${tool}\nreason: ${reason}\ncommand: ${command}\n\n请指挥官评估：\n1. 是否真的缺失该工具？是否可以用 python3/socket 或 nc 绕过？\n2. 如果必须安装，请输出 JSON: {"action":"request_install","tool":"${tool}","reason":"${reason}","command":"${command}"}，系统将向用户弹出确认按钮。\n请不要自行执行安装。`, { silentUser: true });
      } else {
        appendMessage(sessionId, "leader", { role: "assistant", kind: "tool", content: `⚠️ 申请安装工具：${tool}\n原因：${reason}\n建议命令：${command}\n`, pendingAction: { type: "install-confirm", tool, command, requestedBy: "leader" } });
        postGroup(sessionId, "leader", `已请求安装工具：${tool}，请在【指挥官】窗口点击同意或拒绝。`, "install_request", "user");
      }
      return;
    }

    if (type === "message") {
      const msg = String(action.content || "").trim();
      if (msg) {
        postGroup(sessionId, agentId, msg, "message");
        if (agent?.role === "worker") {
          const looksLikeHelp = /求助|报错|卡住|阻塞|不会|帮忙|协助|失败|error|exception|traceback/i.test(msg);
          if (looksLikeHelp) {
            const peers = agentsRef.current.filter((a: any) => a.role === "worker" && a.id !== agentId);
            for (const p of peers.slice(0, 2)) {
              if (isAgentIdle(sessionId, p.id)) {
                void startAgentRun(sessionId, p.id, `[GROUP_HELP]\n来自 ${agent.name} 的求助：\n${msg}\n\n如果你有思路，请给出简短建议；若需要可执行命令（run_shell）或向指挥官申请联网（request_web）。`, { silentUser: true });
                postGroup(sessionId, "system", `已提醒 ${p.name} 协助处理 ${agent.name} 的问题。`, "collab", p.id);
                break;
              }
            }
          }
          // message 只是沟通，不是任务完成；否则“收到，我开始执行”会让自动循环悄悄终止。
          const attempts = bumpRetry(`worker-message:${sessionId}:${agentId}`);
          if (attempts > MAX_AUTO_RETRY) {
            postRetryExhausted(sessionId, agentId, `${agent.name} 连续只发送群聊消息而不执行任务`);
          } else {
            await startAgentRun(sessionId, agentId, `[CONTINUE_AFTER_MESSAGE]\n你刚才只发送了群聊消息，任务尚未推进。不要重复 message 或 claim_task，也不要再回复“开始执行”。\n请立即输出下一个实际动作：优先 run_shell；需要联网 request_web；缺工具 request_install；完成或无法推进时 report（含 outcome）。`, { silentUser: true });
          }
        }
      }
      return;
    }
  };

  return { startAgentRun, handleCompletedAgentMessage };
}
