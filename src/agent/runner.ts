import { invoke } from "@tauri-apps/api/core";
import { LEADER_ACTION_SCHEMA, WORKER_ACTION_SCHEMA, LEADER_TOOLS, WORKER_TOOLS } from "../utils/schemas";
import { providerForBaseUrl, retiredModelInfo } from "../utils/providers";
import { describeApiError, formatApiError } from "../utils/apiError";
import {
  registerKeys, pickKey, splitKeys, estimateTokens, defaultTpmBudget, adjustTokens,
  parseRetryAfterMs, markRateLimited, releaseTokens, availableKeyCount, previewKeyWaitMs, RATE_LIMIT_FALLBACK_MS
} from "../utils/keyPool";
import { MAX_AUTO_RETRY, MAX_SESSION_API_FAILS, withJitter } from "./constants";
import { buildHistoryForAgent } from "./history";
import { estimateHistoryCharsForAgent } from "./history";
import type { Session, Agent } from "../types";

export type RunnerDeps = {
  getSession: (id: string) => Session | null;
  getAgent: (id: string) => Agent | null;
  appendMessage: (sid: string, aid: string, msg: any) => void;
  updateLastAssistantMessage: (sid: string, aid: string, updater: (m: any) => any) => void;
  postGroup: (sid: string, from: string, content: string, meta?: string, to?: string) => void;
  setLoadingAgents: React.Dispatch<React.SetStateAction<Record<string, boolean>>>;
  upsertTask: (sid: string, patch: any) => void;
  feedSummary: (sid: string, aid: string, text: string) => void;
  isAgentIdle: (sid: string, aid: string) => boolean;
  abortIfCancelled: (aid: string) => boolean;
  bumpRetry: (key: string) => number;
  postRetryExhausted: (sid: string, aid: string | undefined, what: string) => void;
  clearRetry: (key: string) => void;
  startAgentRun: (sid: string, aid: string, text: string, opts?: any) => Promise<void>;
  claimBackupKey: (aid: string) => { ok: boolean; providerLabel?: string };
  agentsRef: React.MutableRefObject<Agent[]>;
  loadingAgentsRef: React.MutableRefObject<Record<string, boolean>>;
  retryCountsRef: React.MutableRefObject<Record<string, number>>;
};

// 换手阈值：等待低于此值时原地等待，避免多 Worker 互相接力导致重复预热上下文。
const TASK_HANDOFF_WAIT_MS = 15000;
// 调试循环锁：worker 有连续尝试时，15–60s 内的短等待优先原地排队，避免交接打断上下文。
const DEBUG_LOCK_MS = 60_000;
const DEBUG_MIN_ATTEMPTS = 3;

export function createRunAgentOnce(deps: RunnerDeps) {
  const {
    getSession, getAgent, appendMessage, updateLastAssistantMessage, postGroup, setLoadingAgents,
    upsertTask, feedSummary, isAgentIdle, abortIfCancelled, bumpRetry, postRetryExhausted,
    clearRetry, startAgentRun, claimBackupKey, agentsRef, loadingAgentsRef, retryCountsRef
  } = deps;

  return async (sessionId: string, agentId: string, userText: string, opts?: { silentUser?: boolean; meta?: string; from?: string; toolResult?: { callId: string; name: string; args: string; content: string } }) => {
    const session = getSession(sessionId); const agent = getAgent(agentId); if (!session || !agent) return;
    const agentKeys = splitKeys(agent.apiKey);
    if (agentKeys.length === 0) { appendMessage(sessionId, agentId, { role: "assistant", kind: "chat", content: `❌ ${agent.name} 未配置 API Key` }); postGroup(sessionId, "system", `${agent.name} 未配置 API Key，无法执行任务。`, "error", agentId); return; }
    feedSummary(sessionId, agentId, `${opts?.silentUser ? "[系统]" : "[用户]"} ${userText.slice(0, 800)}`);
    if (!opts?.silentUser) appendMessage(sessionId, agentId, { role: "user", kind: "chat", content: userText, from: opts?.from || "user" });
    appendMessage(sessionId, agentId, { role: "assistant", kind: "chat", content: "", reason: "", startedAt: Date.now() });
    setLoadingAgents((prev: any) => ({ ...prev, [agentId]: true }));
    let effectiveKey = "";
    let reservedTokens = 0;
    try {
      const extraHint = agent.role === "leader"
        ? "\n\n【输出要求】先做 1-2 行判断（语言自定；禁止复述任务板/台账/情报池已有信息），然后调用一个提供的工具表达动作（每次只调一个）。不要把工具参数写成 Markdown 代码块。若客户端不支持工具调用，才退回输出单个 JSON 对象（必须含 thought 和 action）；未使用字段用空字符串，tasks 用 []。"
        : "\n\n【输出要求】先做 1-2 行推理（语言自定；禁止复述任务板/台账/情报池已有信息），然后调用一个提供的工具表达动作（每次只调一个）。收到 [TOOL_RESULT] 后必须继续：run_shell / report / clue / request_web / request_install。若客户端不支持工具调用，才退回输出单个 JSON 对象（必须含 thought 和 action）；未使用字段用空字符串。";
      const latestSession = getSession(sessionId) || session;
      const isFirstCall = !(latestSession.chats[agentId] || []).some(
        (m: any) => m.role === "assistant" && (m.content || "").trim(),
      );
      const hasFormatRetry = Object.keys(retryCountsRef.current).some((k) =>
        k.startsWith(`format:${sessionId}:${agentId}:`),
      );
      const effectiveUserText = opts?.toolResult ? "" : userText;
      const messages = buildHistoryForAgent(
        sessionId,
        agentId,
        isFirstCall || hasFormatRetry ? effectiveUserText + extraHint : effectiveUserText,
        { getSession, getAgent }
      );
      // 原生 tool 协议（向前兼容）：上层若提供 toolResult，则以 assistant.tool_calls + role:"tool" 回灌。
      // 未提供时行为 100% 不变。
      if (opts?.toolResult) {
        const { callId, name, args, content } = opts.toolResult;
        (messages as any[]).push({
          role: "assistant",
          content: null,
          tool_calls: [{ id: callId, type: "function", function: { name, arguments: args } }],
        });
        (messages as any[]).push({
          role: "tool",
          tool_call_id: callId,
          content,
        });
      }
      const toolsForAgent = agent.role === "leader" ? LEADER_TOOLS : WORKER_TOOLS;
      if (abortIfCancelled(agentId)) return;

      const poolSize = registerKeys(agent.id, agent.baseUrl, agentKeys);
      reservedTokens = estimateTokens(JSON.stringify(messages) + JSON.stringify(toolsForAgent)) + 1024;
      const tpmBudget = defaultTpmBudget(agent.baseUrl, agent.id);
      let picked = pickKey(agent.id, agent.baseUrl, reservedTokens, tpmBudget);
      if (!picked) throw new Error(`${agent.name} 没有可用 API Key`);
      if (picked.waitMs > 0) {
        // attempts 为 unshift 存储：索引 0 最新，故 slice(0, N)；且按 agentId 过滤，避免他人尝试误判。
        const myRecent = (getSession(sessionId)?.attempts || [])
          .filter((a: any) => a.agentId === agentId)
          .slice(0, 5);
        const inDebugLoop = myRecent.length >= DEBUG_MIN_ATTEMPTS;
        const plannedWaitMs = Math.min(picked.waitMs, 90_000);
        const blockHandoff = inDebugLoop && plannedWaitMs <= DEBUG_LOCK_MS;
        if (blockHandoff) {
          postGroup(sessionId, "system", `${agent.name} 处于连续调试中，排队 ${Math.ceil(plannedWaitMs / 1000)} 秒后继续（不交接，保留上下文）。`, "notice", agentId);
        }
        if (!blockHandoff && picked.waitMs > TASK_HANDOFF_WAIT_MS && agent.role === "worker") {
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
              const candidateChars = estimateHistoryCharsForAgent(sessionId, candidate.id, userText + extraHint, { getSession, getAgent });
              const candidateCost = Math.ceil(candidateChars / 4) + estimateTokens(JSON.stringify(toolsForAgent)) + 1024;
              const candidateWait = previewKeyWaitMs(candidate.id, candidate.baseUrl, candidateCost, defaultTpmBudget(candidate.baseUrl, candidate.id));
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
              upsertTask(sessionId, { id: myTask.id, assignee: target.id, notes: `${myTask.notes || ""}${myTask.notes ? " " : ""}[交接] Key 池等待，自动交接自 ${agent.name}` });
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
      const usage = await invoke<{ total_tokens?: number } | null>("call_ai_agent", {
        agentId, sessionId, apiKey: effectiveKey, baseUrl: agent.baseUrl, model: agent.model, messages,
        jsonSchema: agent.role === "leader" ? LEADER_ACTION_SCHEMA : WORKER_ACTION_SCHEMA,
        tools: toolsForAgent,
        toolChoice: "auto",
        // worker 单步执行 low 足够；leader 多假设权衡用 medium。
        // 供应商不支持时 Rust 降级链自动去掉该字段重试。
        reasoningEffort: (() => {
          // 命令首行 # effort: medium|high 时覆盖 worker 默认 low；leader 仍固定 medium。
          if (agent.role !== "worker") return "medium";
          const m = userText.match(/^\s*#\s*effort:\s*(low|medium|high)/im);
          return m ? m[1] : "low";
        })(),
      });
      if (usage && Number(usage.total_tokens) > 0) {
        adjustTokens(agent.id, agent.baseUrl, effectiveKey, reservedTokens, Number(usage.total_tokens));
      }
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

      if (info.kind === "model_retired" || info.kind === "auth" || info.kind === "model_not_found") {
        updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: friendlyText, rawContent: errText }));
        appendMessage(sessionId, agentId, { role: "assistant", kind: "tool", timestamp: Date.now(), content: `⚠️ ${friendlyText}` });
        postGroup(sessionId, "system", `${agent.name}：${friendlyText}`, "error", agentId);
        return;
      }
      appendMessage(sessionId, agentId, { role: "assistant", kind: "chat", content: `❌ ${friendlyText}` });

      const quotaExhausted = /insufficient[_\s-]?quota|quota[_\s-]?(exceeded|exhausted)|exceeded your (current )?quota|billing (hard )?limit|payment required|insufficient[_\s-]?(credit|credits|balance|funds)|credit balance|out of credits|tokens per day|\bTPD\b|daily (limit|quota|allowance)|requests per day|\bRPD\b|resource[_\s-]?exhausted|余额不足|额度(已)?(用完|耗尽|不足)|\b402\b/i.test(errText);
      const rateLimited = !quotaExhausted && /rate.?limit|429|tokens per minute|too many requests/i.test(errText);
      const transient = !quotaExhausted && /timeout|timed out|fetch|network|connection|5[0-9]{2}|bad gateway|service unavailable|overloaded/i.test(errText);

      if (quotaExhausted) {
        const claimed = claimBackupKey?.(agentId);
        if (claimed?.ok) {
          clearRetry(`apifail:${sessionId}:${agentId}`);
          clearRetry(`apifail-session:${sessionId}`);
          const switched = `♻️ ${agent.name} 当前 Key 额度已用完，已从备用 Key 池取用 ${claimed.providerLabel} Key，并自动切换 Base URL / Model。`;
          updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: switched }));
          postGroup(sessionId, "system", switched, "notice", agentId);
          window.setTimeout(() => {
            if (!loadingAgentsRef.current[agentId]) void startAgentRun(sessionId, agentId, `[API_RETRY]\n刚才因额度用尽，系统已自动切换到 ${claimed.providerLabel} 备用 Key。请继续当前任务。\n${userText}`, { silentUser: true, meta: "备用 Key 切换" });
          }, withJitter(400));
          return;
        }
        const drained = `❌ ${agent.name} 的 API Key 额度已用完，且备用 Key 池中没有可用 Key。\n请到 设置 → 备用 API Key 池 添加新的 Key 后手动重试。`;
        updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: drained }));
        postGroup(sessionId, agentId, drained, "error");
        return;
      }

      if (rateLimited || transient) {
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
            }, withJitter(400));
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
            if (myTask) upsertTask(sessionId, { id: myTask.id, assignee: target.id, notes: `${myTask.notes || ""}${myTask.notes ? " " : ""}[交接] 自动交接自 ${agent.name}（API 错误）` });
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
}
