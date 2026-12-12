import { useEffect, useRef } from "react";
import { parseAction, parseToolCalls } from "../utils/parse";
import {
  ensureLessonsLoaded
} from "../utils/lessons";

import {
  MAX_AUTO_RETRY,
  MAX_BATCH_TASKS,
  DELEGATE_REQUIRED_EXAMPLE,
  withJitter,
} from "../agent/constants";
import { dispatchAction } from "../agent/actions";
import { previewKeyWaitMs, defaultTpmBudget } from "../utils/keyPool";
import { createRunAgentOnce } from "../agent/runner";
import { createBackgroundTasks } from "../agent/background";
import { KeyedMutex } from "../utils/mutex";

export function useAgentRunner(props: any) {
  const {
    agentsRef, setLoadingAgents, loadingAgentsRef, getAgent,
    getSession, appendMessage, updateLastAssistantMessage, updateSessionSummary, setSessionSummary, postGroup,
    updateTasks, upsertTask, upsertClue, requestOrRunCommand, handledActionsRef, retryCountsRef,
    cancelledAgentsRef, claimBackupKey, execModeRef
  } = props;

  useEffect(() => { void ensureLessonsLoaded(); }, []);

  // 同一个 Agent 的请求严格排队：避免两路请求共用同一 Key 池 / loading 状态，
  // 并防止两路 stream_chunk 在同一条 assistant 消息上交叉追加内容。
  // 锁只按 agentId 生效（全局），即同一 Agent 在任何会话中都串行执行。
  const agentRunMutexRef = useRef<KeyedMutex>(new KeyedMutex());
  const actionIdRef = useRef(0);
  const pruneCounterRef = useRef(0);
  const lastAssignedWorkerRef = useRef<Record<string, string>>({});
  const abortIfCancelled = (agentId: string) => {
    if (!cancelledAgentsRef.current[agentId]) return false;
    cancelledAgentsRef.current[agentId] = false;
    setLoadingAgents((prev: any) => ({ ...prev, [agentId]: false }));
    return true;
  };
  const isAgentIdle = (sessionId: string, agentId: string) =>
    !loadingAgentsRef.current[agentId] && !props.isSandboxBusy?.(sessionId, agentId);

  /**
   * 公平调度：在所有空闲 Worker 中，从“上次被派单的人”的下一个开始轮转。
   * 旧逻辑取 idle[0]，会让配置里排第一的 Agent 永远接活、最后一个永远闲置。
   * 明确指定目标时不走这里。
   */
  const pickWorker = (sessionId: string, excludedIds?: Set<string>, requireKey = false) => {
    const workers = agentsRef.current.filter((a: any) =>
      a.role === "worker" &&
      (!excludedIds || !excludedIds.has(a.id)) &&
      (!requireKey || Boolean(String(a.apiKey || "").trim()))
    );
    if (!workers.length) return null;
    const idle = workers.filter((a: any) => isAgentIdle(sessionId, a.id));
    const pool = idle.length ? idle : workers;

    // Key 池准入：优先选"现在就能立即发请求"的 Worker，避免派单即触发 runner.ts 的交接入场费。
    // 2048 是粗估单请求成本，仅做 tiebreak；全部冷却时回退 pool，由 runner.ts 交接逻辑兜底。
    const ready = pool.filter((a: any) => {
      const wait = previewKeyWaitMs(a.id, a.baseUrl, 2048, defaultTpmBudget(a.baseUrl, a.id));
      return wait === null || wait <= 500;
    });
    const effectivePool = ready.length ? ready : pool;

    const last = lastAssignedWorkerRef.current[sessionId];
    const lastIdx = last ? effectivePool.findIndex((a: any) => a.id === last) : -1;
    const picked = effectivePool[(lastIdx + 1) % effectivePool.length];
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
    // 只对“任务级失败”复盘；纯 API/Key/模型问题复盘没有价值，还会白烧配额。
    const failedAgent = agentId ? getAgent(agentId) : null;
    // 修复：worker 重试耗尽时主动通知指挥官，避免任务静默卡在 in_progress。
    // 5 分钟时间窗去重，防止重试循环反复触发。
    if (failedAgent?.role === "worker") {
      const myTask = (getSession(sessionId)?.tasks || []).find(
        (t: any) => t.assignee === agentId && t.status === "in_progress"
      );
      if (myTask) {
        const notifyKey = `retry-exhausted:${sessionId}:${myTask.id}`;
        const nowTs = Date.now();
        if (nowTs - (handledActionsRef.current[notifyKey] || 0) > 5 * 60000) {
          handledActionsRef.current[notifyKey] = nowTs;
          void startAgentRun(
            sessionId,
            "leader",
            `[RETRY_EXHAUSTED]\n${failedAgent.name} ${what}，已停止自动重试。\n任务：${myTask.title} (id:${myTask.id})\n备注：${myTask.notes || "无"}\n请决定：换 Worker / 换 Key / 让用户介入。不要原样重派同一 Agent。`,
            { silentUser: true }
          );
        }
      }
    }
    if (failedAgent?.role === "worker" && !/API|限流|Key|Model|Base URL/i.test(what)) {
      void reflectOnOutcome(sessionId, failedAgent.id, "failed", "retry_exhausted", what);
    }
  };

  // ---- 语义摘要：增量缓冲 -> 防抖 -> 非流式 summarize_text（不阻塞主链路） ----
  const summaryBufferRef = useRef<Record<string, string>>({});
  const summaryTimerRef = useRef<Record<string, number>>({});
  const summaryBusyRef = useRef<Record<string, boolean>>({});

  // ---- 复盘 / 经验库：任务结束异步提炼，不阻塞主链路，也不写回会话上下文 ----
  const reflectBusyRef = useRef<Record<string, boolean>>({});
  const reflectLastAtRef = useRef<Record<string, number>>({});
  const reflectDayRef = useRef<{ day: string; count: number }>({ day: "", count: 0 });

  const { compactSummary, feedSummary, reflectOnOutcome } = createBackgroundTasks({
    getSession, getAgent, updateSessionSummary, setSessionSummary,
    summaryBufferRef, summaryTimerRef, summaryBusyRef,
    reflectBusyRef, reflectLastAtRef, reflectDayRef, postGroup
  });

  const runAgentOnce = createRunAgentOnce({
    getSession, getAgent, appendMessage, updateLastAssistantMessage, postGroup, setLoadingAgents,
    upsertTask, feedSummary, isAgentIdle, abortIfCancelled, bumpRetry, postRetryExhausted,
    clearRetry, startAgentRun: (...args) => startAgentRun(...args),
    claimBackupKey, agentsRef, loadingAgentsRef, retryCountsRef
  });

  const startAgentRun = async (sessionId: string, agentId: string, userText: string, opts?: { silentUser?: boolean; meta?: string; from?: string }) => {
    if (!getSession(sessionId) || !getAgent(agentId)) return;
    return agentRunMutexRef.current.run(agentId, async () => {
      if (cancelledAgentsRef.current[agentId]) { cancelledAgentsRef.current[agentId] = false; return; }
      const session = getSession(sessionId); const agent = getAgent(agentId);
      if (!session || !agent) return;
      await runAgentOnce(sessionId, agentId, userText, opts);
    });
  };

  const HANDLED_TTL_MS = 10 * 60 * 1000;
  const HANDLED_MAX_ENTRIES = 4096;
  const pruneHandledActions = () => {
    if (++pruneCounterRef.current % 32 !== 0) return;
    const map = handledActionsRef.current;
    const now = Date.now();
    for (const k in map) { if (now - (map[k] || 0) > HANDLED_TTL_MS) delete map[k]; }
    const keys = Object.keys(map);
    if (keys.length > HANDLED_MAX_ENTRIES) {
      keys.sort((a, b) => (map[a] || 0) - (map[b] || 0));
      for (const k of keys.slice(0, keys.length - HANDLED_MAX_ENTRIES)) delete map[k];
    }
  };

  const handleCompletedAgentMessage = async (sessionId: string, agentId: string, content: string, toolCalls?: any[]) => {
  const actionDeps = {
    getSession, getAgent, postGroup, upsertClue, requestOrRunCommand, startAgentRun,
    updateSessionSummary, upsertTask, appendMessage, reflectOnOutcome,
    bumpRetry, postRetryExhausted, isAgentIdle, pickWorker, agentsRef, handledActionsRef, updateTasks, loadingAgentsRef, clearRetry, execModeRef
  };

    pruneHandledActions();
    const action = parseToolCalls(toolCalls) || parseAction(content);
    if (action && typeof action === "object" && !Array.isArray(action)) (action as any).__actionId = ++actionIdRef.current;
    if (Array.isArray(toolCalls) && toolCalls.length > 1) {
      postGroup(sessionId, "system", `模型一次返回了 ${toolCalls.length} 个工具调用，本阶段只执行第一个；其余已忽略。`, "notice", agentId);
    }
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
              void startAgentRun(sessionId, "leader", `[FORMAT_RETRY]\n你刚才只输出了自然语言，缺少系统可执行的 JSON 动作块。\n- 如果还能推进：输出 ${DELEGATE_REQUIRED_EXAMPLE}\n- 如果已经完成：输出 {"action":"summary","content":"最终结果（人类语言）"}\n- 如果确实受阻：输出 {"action":"summary","content":"失败原因 + 已排除路径 + 需要用户提供什么"}\n不要为了派单而派单。`, { silentUser: true });
            }
          }
        } else {
          // 注意：重试判断不再受时间窗口节流——8 秒/5 秒防抖曾经会在两次空回复间隔很短时
          // 直接吞掉这次事件（不计数、不重试、不上报），导致任务静默卡死。防抖窗口只应该
          // 用于抑制重复 UI 提示，不能挡住 bumpRetry/用尽判断/下一次重试这条主链路。
          const nudgeKey = `leader-empty:${sessionId}`;
          handledActionsRef.current[nudgeKey] = Date.now();
          const attempts = bumpRetry(`format:${sessionId}:${agentId}:empty`);
          if (attempts > MAX_AUTO_RETRY) {
            updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: m.content || "（模型连续未输出有效 JSON，已停止自动重试）", rawContent: content }));
            postRetryExhausted(sessionId, agentId, "指挥官持续无可见 JSON 回复");
          } else {
            updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: `（模型未输出可见JSON回复，正在自动重试格式... 第 ${attempts}/${MAX_AUTO_RETRY} 次）`, rawContent: content }));
            window.setTimeout(() => {
              if (!loadingAgentsRef.current[agentId]) void startAgentRun(sessionId, agentId, `[FORMAT_RETRY]\n你刚才没有输出可见的最终 JSON。请把刚才的答案用且仅用一个 JSON 对象重新输出，例如：{"action":"summary","content":"你的答案"}。不要输出 Markdown/纯文本。`, { silentUser: true });
            }, withJitter(600));
          }
        }
      } else if (agent?.role === "worker") {
        const fallback = trimmed || "";
        if (!fallback) {
          // 同上：去掉时间窗口网关，避免两次空回复间隔很短时第二次被直接吞掉、
          // 既不计数也不转交也不重试，任务就此静默卡死。
          const nudgeKey = `worker-empty:${sessionId}:${agentId}`;
          handledActionsRef.current[nudgeKey] = Date.now();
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
          window.setTimeout(() => {
            if (!loadingAgentsRef.current[agentId]) void startAgentRun(sessionId, agentId, `[FORMAT_RETRY]\n你刚才没有输出可见的最终 JSON。请根据当前任务和最近工具结果继续执行，不要停。${toolHint}\n\n只输出一个 JSON 对象：\n- 继续执行命令：{"action":"run_shell","command":"..."}\n- 完成汇报：{"action":"report","content":"..."}\n- 缺工具：{"action":"request_install","tool":"...","reason":"...","command":"..."}\n不要输出 Markdown/纯文本。`, { silentUser: true });
          }, withJitter(600));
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
    feedSummary(sessionId, agentId, String(action.thought || action.content || content).slice(0, 500));
    const agent = getAgent(agentId);
    const type = String(action.action || "").toLowerCase();
    // 收到非 summary 的合法 JSON 动作，说明格式已恢复；summary 的催单计数需要保留到真正派单为止。
    if (type !== "summary") clearFormatRetries(sessionId, agentId);

    if (agent?.role === "leader") {
      // friendly 会替换真正的 JSON 动作，因此把前面遗留的孤立 ```json 开头也去掉，避免界面出现空代码块。
      const thought = String(action.thought || "").trim() || content.split(/{\s*"action"/)[0].replace(/```(?:json)?\s*$/i, "").trim();
      let friendly = "";
      if (type === "summary") friendly = String(action.content || action.summary || "").trim();
      else if (type === "message") friendly = String(action.content || "").trim();
      else if (type === "plan") {
        const lines = Array.isArray(action.tasks) ? action.tasks.map((t:any,i:number)=>`${i+1}. ${String(t?.title||"未命名任务")}${t?.assignee?`（${String(t.assignee)}）`:""}`).join("\n") : "";
        friendly = [String(action.content || "已制定任务清单。").trim(), lines].filter(Boolean).join("\n");
      }
      else if (type === "delegate") {
        const g = String(action.task_goal || action.task || action.content || "").trim();
        const cmds = (Array.isArray(action.task_commands) ? action.task_commands : []).map((c: any) => String(c || "").trim()).filter(Boolean);
        friendly = `已派单给 ${String(action.to || "any")}：${g}${cmds.length ? `\n命令：${cmds.slice(0, 3).join(" ; ")}` : ""}`;
      }
      else if (type === "delegate_batch") {
        const items = Array.isArray(action.batch) ? action.batch : [];
        const lines = items.slice(0, MAX_BATCH_TASKS).map((item: any, i: number) => `${i + 1}. ${String(item?.goal || "未命名子任务").slice(0, 80)}`).join("\n");
        friendly = `并行派单（${Math.min(items.length, MAX_BATCH_TASKS)} 项）${items.length > MAX_BATCH_TASKS ? `，另有 ${items.length - MAX_BATCH_TASKS} 项超限未派出` : ""}${lines ? `\n${lines}` : ""}`;
      }
      else if (type === "web_search") friendly = `正在为你联网搜索：${String(action.query || action.q || action.content || "").trim()}`;
      else if (type === "task_update") friendly = `已更新任务状态：${String(action.task_id || action.id || "")} -> ${String(action.status || "")}${action.note ? `（${String(action.note)}）` : ""}`;
      else if (type === "request_install") friendly = `需要安装工具：${String(action.tool || "")}\n原因：${String(action.reason || action.content || "")}\n建议命令：${String(action.command || action.cmd || "")}\n请你确认是否执行。`;
      if (friendly) { const finalDisplay = (thought ? thought + "\n\n" : "") + friendly; updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: finalDisplay, rawContent: content })); }
    } else if (agent?.role === "worker") {
      // friendly 会替换真正的 JSON 动作，因此把前面遗留的孤立 ```json 开头也去掉，避免界面出现空代码块。
      const thought = String(action.thought || "").trim() || content.split(/{\s*"action"/)[0].replace(/```(?:json)?\s*$/i, "").trim();
      let friendly = "";
      if (type === "run_shell") friendly = `收到，准备执行命令：${String(action.command || action.cmd || "").trim()}`;
      else if (type === "report") friendly = String(action.content || action.result || "").trim();
      else if (type === "message") friendly = String(action.content || "").trim();
      else if (type === "request_web") friendly = `我需要联网搜索：${String(action.query || action.content || "").trim()}（已向指挥官申请）`;
      else if (type === "request_install") friendly = `我需要安装工具：${String(action.tool || "").trim()}（已向指挥官申请，等待你确认）`;
      else if (type === "claim_task") friendly = `我来领取这个任务：${String(action.task_id || "").trim()}`;
      else if (type === "clue") friendly = `发现关键线索：[${String(action.title || "").trim()}] - ${String(action.detail || "").trim()}`;
      else if (type === "connect_start") friendly = `建立 TCP 连接 ${String(action.host || "")}:${String(action.port || "")}（conn_id=${String(action.conn_id || "")}）`;
      else if (type === "connect_send") friendly = `向 ${String(action.conn_id || "")} 发送数据（${String(action.data || "").length} 字符）`;
      else if (type === "connect_recv") friendly = `读取 ${String(action.conn_id || "")} 的输出`;
      else if (type === "connect_stop") friendly = `关闭连接 ${String(action.conn_id || "")}`;
      else if (type === "debug_start") friendly = `启动 gdb 调试 ${String(action.binary || "")}（bin_id=${String(action.bin_id || "")}）`;
      else if (type === "debug_bp") friendly = `设置断点 ${String(action.location || "")}`;
      else if (type === "debug_continue") friendly = `继续执行（bin_id=${String(action.bin_id || "")}）`;
      else if (type === "debug_step") friendly = `单步 ×${Number(action.count) || 1}`;
      else if (type === "debug_exec") friendly = `gdb: ${String(action.mi_cmd || "")}`;
      else if (type === "debug_stop") friendly = `关闭 gdb 会话 ${String(action.bin_id || "")}`;
      if (friendly) { const finalDisplay = (thought ? thought + "\n\n" : "") + friendly; updateLastAssistantMessage(sessionId, agentId, (m: any) => ({ ...m, content: finalDisplay, rawContent: content })); }
    }

    // RECV_HARD_BLOCK: 同 agent 同 conn_id 在 5s 内连续 connect_recv 直接阻断
    if (type === "connect_recv") {
      const cid = String(action.conn_id || "");
      const recvKey = `recv-block:${sessionId}:${agentId}:${cid}`;
      const lastTs = handledActionsRef.current[recvKey] || 0;
      const now = Date.now();
      if (now - lastTs < 5000) {
        postGroup(sessionId, "system", `[RECV_HARD_BLOCK] ${cid} 在 5 秒内已 recv 过，禁止重复 recv。下一步必须 connect_send（不同数据）/ connect_stop / report。`, "error", agentId);
        return;
      }
      handledActionsRef.current[recvKey] = now;
    }

    const actionKey = `${sessionId}:${agentId}:${type}:${(action as any).__actionId ?? "anon"}`;
    const nowTs = Date.now();
    const prevTs = handledActionsRef.current[actionKey] || 0;
    const windowMs = type === "run_shell" ? 1500 : 2500;
    if (nowTs - prevTs < windowMs) return;
    handledActionsRef.current[actionKey] = nowTs;

    if (type === "delegate_batch" && agent?.role === "leader") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "delegate" && agent?.role === "leader") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "run_shell" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }


    if (type === "clue" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }


    if (type === "report" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "summary" && agent?.role === "leader") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "request_web" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "web_search" && agent?.role === "leader") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "plan" && agent?.role === "leader") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "task_update" && agent?.role === "leader") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "claim_task" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "request_install" && (agent?.role === "worker" || agent?.role === "leader")) {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }
    if (type === "connect_start" && agent?.role === "worker") {
      try {
        await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      } catch (err) {
      }
      return;
    }

    if (type === "connect_send" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "connect_recv" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "connect_stop" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "debug_start" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "debug_bp" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "debug_continue" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "debug_step" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "debug_exec" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "debug_stop" && agent?.role === "worker") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }

    if (type === "message") {
      await dispatchAction({ sessionId, agentId, agent, action, content, ...actionDeps });
      return;
    }
  };

  return { startAgentRun, handleCompletedAgentMessage, compactSummary, reflectOnOutcome };
}
