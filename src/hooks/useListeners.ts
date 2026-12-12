import { useEffect, useRef } from "react";
import { listen } from "@tauri-apps/api/event";
import { buildFailureHint } from "../utils/command";
import { learnRateLimit } from "../utils/keyPool";
import { STALL_REFLECT_AFTER_ROUNDS } from "../agent/constants";

export function useListeners(props: any) {
  const {
    setSessions, setLoadingAgents, activeSessionIdRef, latestAgentTextRef, cancelledAgentsRef,
    updateLastAssistantMessage, postGroup, handleCompletedAgentMessageRef, setSandboxBusyFor,
    getSession, getAgent, extractCluesFromLog, upsertClue, upsertAttempt, execModeRef,
    consecutiveFailuresRef, startAgentRun, retryCountsRef, reflectOnOutcome
  } = props;

  const MAX_TOOL_FAIL_NUDGE = 6;
  const toolLogBufferRef = useRef<Record<string, string>>({});

  useEffect(() => {
    if (!(window as any).__TAURI_INTERNALS__) return;
    const unlisten = listen("stream_chunk", (event) => {
      const payload = (event.payload || {}) as any;
      const agent_id = payload.agent_id;
      const content = payload.content || "";
      const reasoning = payload.reasoning || "";
      const toolCalls = Array.isArray(payload.tool_calls) ? payload.tool_calls : null;
      const done = !!payload.done;
      if (!agent_id) return;
      if (cancelledAgentsRef.current[agent_id]) {
        if (done) {
          cancelledAgentsRef.current[agent_id] = false;
          setLoadingAgents((prev: any) => ({ ...prev, [agent_id]: false }));
          const cancelledSid = payload.session_id || activeSessionIdRef.current;
          if (cancelledSid) updateLastAssistantMessage(cancelledSid, agent_id, (m: any) => ({ ...m, finishedAt: Date.now() }));
        }
        return;
      }

      // 关键：使用发起请求时携带的 session_id，而不是当前激活会话。
      // 否则后台会话的流式输出会被错误写入用户正在查看的会话。
      const sid = payload.session_id || activeSessionIdRef.current;
      const streamKey = `${sid}:${agent_id}`;
      if (sid && (content || reasoning || (toolCalls && toolCalls.length))) {
        const prevBuf = latestAgentTextRef.current[streamKey] || { content: "", reason: "" };
        latestAgentTextRef.current[streamKey] = {
          content: (prevBuf.content || "") + (content || ""),
          reason: (prevBuf.reason || "") + (reasoning || ""),
          toolCalls: (toolCalls && toolCalls.length) ? toolCalls : prevBuf.toolCalls,
        };
        if (content || reasoning) {
          setSessions((prev: any) => prev.map((session: any) => {
            if (session.id !== sid) return session;
            const chats = { ...(session.chats || {}) };
            const agentChat = [...(chats[agent_id] || [])];
            if (agentChat.length === 0) return session;
            const lastMsg = { ...agentChat[agentChat.length - 1] };
            if (lastMsg.role === "assistant" && lastMsg.kind !== "tool") {
              if (reasoning) lastMsg.reason = (lastMsg.reason || "") + reasoning;
              if (content) lastMsg.content = (lastMsg.content || "") + content;
              agentChat[agentChat.length - 1] = lastMsg;
            }
            chats[agent_id] = agentChat;
            return { ...session, chats };
          }));
        }
      }

      if (done) {
        setLoadingAgents((prev: any) => ({ ...prev, [agent_id]: false }));
        const doneSid = sid;
        const doneKey = `${doneSid}:${agent_id}`;
        const buf = latestAgentTextRef.current[doneKey] || { content: "", reason: "" };
        delete latestAgentTextRef.current[doneKey];
        if (doneSid) {
          updateLastAssistantMessage(doneSid, agent_id, (m: any) => ({ ...m, finishedAt: Date.now() }));
          const finalContent = (buf.content || "").trim();
          const finalToolCalls = Array.isArray(buf.toolCalls) ? buf.toolCalls : [];
          if (finalContent || finalToolCalls.length) {
            void handleCompletedAgentMessageRef.current(doneSid, agent_id, finalContent, finalToolCalls);
          } else if ((buf.reason || "").trim()) {
            updateLastAssistantMessage(doneSid, agent_id, (m: any) => ({ ...m, content: m.content || "（无可见回复，请重试或检查模型输出格式）" }));
            if (agent_id !== "group_chat") {
              postGroup(doneSid, agent_id, "模型返回了思考内容但没有可见回复（可能输出格式异常）。", "error");
              void handleCompletedAgentMessageRef.current(doneSid, agent_id, "");
            }
          } else {
            updateLastAssistantMessage(doneSid, agent_id, (m: any) => ({ ...m, content: m.content || "（无可见回复，请重试）" }));
            if (agent_id !== "group_chat") {
              postGroup(doneSid, agent_id, "模型没有返回可见回复。", "error");
              void handleCompletedAgentMessageRef.current(doneSid, agent_id, "");
            }
          }
        }
        return;
      }
    });
    return () => { unlisten.then((f) => f()); };
  }, []);

  useEffect(() => {
    if (!(window as any).__TAURI_INTERNALS__) return;
    const unlisten = listen("tool_log", (event) => {
      const payload = (event.payload || {}) as any;
      const agent_id = payload.agent_id;
      const session_id = payload.session_id;
      const stream = payload.stream;
      const chunk = payload.chunk || "";
      const done = !!payload.done;
      const exit_code = payload.exit_code;
      if (!agent_id || !session_id) return;
      const logKey = `${session_id}:${agent_id}`;
      if (chunk) {
        const prefix = stream === "stderr" ? "[stderr] " : (stream === "status" ? "[status] " : "");
        toolLogBufferRef.current[logKey] = (toolLogBufferRef.current[logKey] || "") + prefix + chunk + "\n";
      }
      setSessions((prev: any) => prev.map((session: any) => {
        if (session.id !== session_id) return session;
        const chats = { ...(session.chats || {}) };
        const agentChat = [...(chats[agent_id] || [])];
        let idx = -1;
        for (let i = agentChat.length - 1; i >= 0; i--) { if (agentChat[i].kind === "tool" && agentChat[i].streaming) { idx = i; break; } }
        if (idx === -1) {
          agentChat.push({ role: "assistant", kind: "tool", timestamp: Date.now(), streaming: !done, content: `[sandbox:${session_id}] ${chunk}\n` });
        } else {
          const msg = { ...agentChat[idx] };
          const prefix = stream === "stderr" ? "[stderr] " : (stream === "status" ? "[status] " : "");
          msg.content = (msg.content || "") + prefix + chunk + "\n";
          if (done) { msg.streaming = false; if (typeof exit_code === "number") msg.content += `[done] exit_code=${exit_code}\n`; }
          agentChat[idx] = msg;
        }
        chats[agent_id] = agentChat;
        return { ...session, chats };
      }));

      if (done) {
        setSandboxBusyFor(session_id, agent_id, false);
        setLoadingAgents((prev: any) => ({ ...prev, [agent_id]: false }));
        const session = getSession(session_id);
        const agent = getAgent(agent_id);
        const buffered = toolLogBufferRef.current[logKey] || "";
        delete toolLogBufferRef.current[logKey];
        if (session && agent && agent.role === "worker") {
          const toolLogs = (session.chats[agent_id] || []).filter((m: any) => m.kind === "tool");
          const fallback = toolLogs[toolLogs.length - 1]?.content || "";
          const last = buffered || fallback;
          const clipped = last.length > 12000
            ? last.slice(0, 2000) + "\n...[truncated]...\n" + last.slice(-10000)
            : last;
          const exitNum = typeof exit_code === "number" ? exit_code : Number(exit_code);
          const failed = Number.isFinite(exitNum) ? exitNum !== 0 : false;
          
          // 自动提取情报（只要命令成功执行，尝试后台自动捞取线索）
          if (!failed && last) {
            // 直接从工具日志的 bash -lc: 后面提取真实命令（绝不遗漏）
            let executedCmd = "";
            const cmdMatch = last.match(/(?:bash -lc|exec):\s*([^\n]+)/);
            if (cmdMatch) executedCmd = cmdMatch[1];
            
            // --- 优化点2：防污染，过滤代码回显 ---
            const isCodeEcho = /import\s+(socket|sys|time|telnetlib)|def\s+\w+\(|sys\.stdout|sendall\(|recv\(/.test(executedCmd + last) || executedCmd.includes("python3 - <<");
            if (isCodeEcho) {
              // 跳过代码回显提取
            } else {
              const autoClues = extractCluesFromLog(executedCmd, last, agent_id);
              if (autoClues.length > 0) {
                autoClues.forEach((c: any) => {
                  if (c.title && c.detail && c.source) upsertClue(session_id, c as any);
                });
                postGroup(session_id, "system", `【系统自动提取】从工具输出中发现了 ${autoClues.length} 条新情报，已自动存入情报池。`, "notice");
              }
            }
          }

          // 共享作战台账：无论成功失败都留一条，供指挥官和其他 Agent 判断“哪些命令已经试过”。
          const cmdMatchForLedger = last.match(/(?:bash -lc|exec):\s*([^\n]+)/);
          const executedCmdForLedger = cmdMatchForLedger ? cmdMatchForLedger[1].trim() : "";
          if (executedCmdForLedger) {
            upsertAttempt(session_id, {
              agentId: agent_id,
              command: executedCmdForLedger,
              exitCode: Number.isFinite(exitNum) ? exitNum : null,
              ok: !failed,
              output: clipped.slice(-65536),
            });
          }

          // 中途无进展复盘：本次 attempt + 同 agent 最近 N-1 条全失败且都晚于最后 clue。
          // 用本次状态模拟，规避 setSessions 异步导致读旧数据。
          if (reflectOnOutcome) {
            const sess = getSession(session_id);
            if (sess) {
              const lastClueAt = Math.max(0, ...(sess.clues || []).map((c: any) => c.createdAt || 0));
              const recent = (sess.attempts || [])
                .filter((a: any) => a.agentId === agent_id)
                .slice(0, STALL_REFLECT_AFTER_ROUNDS - 1);
              const combined = [{ ok: !failed, createdAt: Date.now() }, ...recent];
              if (
                combined.length >= STALL_REFLECT_AFTER_ROUNDS &&
                combined.every((a: any) => !a.ok && (a.createdAt || 0) > lastClueAt)
              ) {
                void reflectOnOutcome(session_id, agent_id, "failed", "stall-no-progress");
              }
            }
          }

          const failHint = failed ? buildFailureHint(clipped, executedCmdForLedger, execModeRef.current) : "";
          postGroup(session_id, agent_id, `命令执行完成（exit=${exit_code ?? "?"}）${failed ? "，执行失败" : "，已回传结果"}。${failed && failHint ? `\n${failHint}` : ""}`, failed ? "error" : "tool_result");
          
          // B6: 连续失败自动交接
          const failKey = `${session_id}:${agent_id}`;
          if (failed) {
            consecutiveFailuresRef.current[failKey] = (consecutiveFailuresRef.current[failKey] || 0) + 1;
          } else {
            consecutiveFailuresRef.current[failKey] = 0;
            delete retryCountsRef.current[`toolfail:${session_id}:${agent_id}`];
          }
          
          if (consecutiveFailuresRef.current[failKey] >= 2) {
            consecutiveFailuresRef.current[failKey] = 0; // 重置
            // 不再交接，直接记录失败情报
            upsertClue(session_id, { title: `${agent.name} 连续命令失败`, detail: `失败日志：${clipped.slice(0, 300)}`, source: agent_id });
            const nudgeKey = `toolfail:${session_id}:${agent_id}`;
            const attempts = (retryCountsRef.current[nudgeKey] || 0) + 1;
            retryCountsRef.current[nudgeKey] = attempts;
            if (attempts > MAX_TOOL_FAIL_NUDGE) {
              postGroup(session_id, "system", `${agent.name} 已连续 ${MAX_TOOL_FAIL_NUDGE} 轮命令失败，系统已停止自动催单。请检查命令/权限/网络后手动介入。`, "error", agent_id);
            } else {
              postGroup(session_id, "system", `${agent.name} 连续执行失败，失败日志已记录到情报池，交由指挥官重新规划。（第 ${attempts}/${MAX_TOOL_FAIL_NUDGE} 次）`, "error");
              void startAgentRun(session_id, "leader", `[SYSTEM_NUDGE]\nWorker ${agent.name} 连续命令执行失败，已记录情报池。请查阅情报池，重新规划下一步。\n最近日志：${clipped}`, { silentUser: true });
            }
            return;
          }

          let followup = "";
          if (Number(exit_code) === 124) {
            followup = `[TOOL_RESULT]\nexit_code=124\nlog:\n${clipped}\n\n【系统介入警告】你的命令因为死锁或阻塞被沙盒强行终止（exit=124）。\n常见原因：在 Python/socket 里写了 \`while True: recv()\`，或使用了 \`nc\` 盲发导致等待数据时永久挂起。\n禁止原样重试！你必须反思并修改代码：\n1. 如果是 socket，必须在循环外设置 \`s.settimeout(2)\`，并在 except 中 break。\n2. 如果是 telnet，必须改用 \`select.select\` 或等待明确的 \`login:\` 提示符。\n3. 请立刻提供一个修复了阻塞逻辑的新命令，或更换工具。`;
          } else if (failed) {
            followup = `[TOOL_RESULT]\nexit_code=${exit_code ?? "unknown"}\nlog:\n${clipped}\n\n命令执行失败（exit=${exit_code ?? "unknown"}）。${failHint}\n\n先根据 stderr 判断原因，换一种方法重试（最多 2 次，例如换参数、换工具、加 timeout、改用 python3 socket），不要原样重跑同一命令。确实无法推进时，输出 {"action":"report","outcome":"blocked","content":"失败原因 + 已试过什么 + 下一步建议"}。`;
          } else {
            const hasFlag = /flag\{[^}]*\}/i.test(clipped) || /\b[0-9a-f]{32}\b/i.test(clipped) || /\buid=0\b/.test(clipped);
            followup = hasFlag
              ? `[TOOL_RESULT]\nexit_code=${exit_code ?? "unknown"}\nlog:\n${clipped}\n\n【强制上报】本次输出已包含疑似 flag 或 uid=0 证据。禁止继续 run_shell 或 clue，下一步只能输出：\n{"action":"report","outcome":"success","content":"拿到 flag: <从 log 中复制的值>","evidence":"<命令 + 关键输出>"}\n只有确认是误报（例如测试字符串）才允许继续 run_shell。`
              : `[TOOL_RESULT]\nexit_code=${exit_code ?? "unknown"}\nlog:\n${clipped}\n\n请分析本次执行结果：\n1. 如发现新的路径、账号密码、开放端口、漏洞等【重要线索】，先输出 {"action":"clue","title":"...","detail":"..."} 存入情报池。\n2. 无新线索就直接继续下一步（run_shell）；完成任务输出 {"action":"report","outcome":"success",...}。`;
          }
            
          // 拦截安装失败死循环
          const lastCmd = (session.chats[agent_id] || []).filter((m: any) => m.kind === "tool").slice(-2)[0]?.content || "";
          if (failed && (lastCmd.includes("apt-get") || lastCmd.includes("install"))) {
            followup = `[TOOL_RESULT]\nexit_code=${exit_code ?? "unknown"}\nlog:\n${clipped}\n\n【安装严重失败】：由于沙盒非 root 权限，无法使用 apt-get 安装工具。\n【终极警告】：禁止再次申请安装该工具，也禁止再次尝试 which 或 apt-get。请立刻改用替代方案（如 python3 telnetlib/socket 或管道 nc）完成任务！`;
          }
          void startAgentRun(session_id, agent_id, followup, { silentUser: true });
        }
      }
    });
    return () => { unlisten.then((f) => f()); };
  }, []);

  // interactive_output: connect_* 持久会话服务端主动推送的实时数据
  // 不唤醒模型（避免循环），仅追加到 UI，模型下次 connect_recv 仍能从 buffer 立即读到
  useEffect(() => {
    if (!(window as any).__TAURI_INTERNALS__) return;
    const unlisten = listen("interactive_output", (event) => {
      const p = (event.payload || {}) as any;
      const { session_id, agent_id, conn_id, chunk } = p;
      if (!session_id || !agent_id || !conn_id || !chunk) return;
      setSessions((prev: any) => prev.map((session: any) => {
        if (session.id !== session_id) return session;
        const chats = { ...(session.chats || {}) };
        const agentChat = [...(chats[agent_id] || [])];
        // 找最近 3s 内同 conn_id 的 live 消息，聚合 chunk；否则新建
        let idx = -1;
        for (let i = agentChat.length - 1; i >= 0; i--) {
          const m = agentChat[i];
          if (m && m.connId === conn_id && m.live && (Date.now() - (m.timestamp || 0)) < 3000) { idx = i; break; }
        }
        if (idx === -1) {
          agentChat.push({
            role: "assistant",
            kind: "tool",
            timestamp: Date.now(),
            content: `[${conn_id} 实时] ${chunk}`,
            connId: conn_id,
            live: true,
          });
        } else {
          const m = { ...agentChat[idx] };
          m.content = (m.content || "") + chunk;
          m.timestamp = Date.now();
          agentChat[idx] = m;
        }
        chats[agent_id] = agentChat;
        return { ...session, chats };
      }));
    });
    return () => { unlisten.then((f) => f()); };
  }, []);

  // debug_event: gdb *stopped 事件异步推送（断点命中/单步/退出），仅 UI 可见不唤醒模型
  useEffect(() => {
    if (!(window as any).__TAURI_INTERNALS__) return;
    const unlisten = listen("debug_event", (event) => {
      const p = (event.payload || {}) as any;
      const { session_id, agent_id, bin_id, reason } = p;
      if (!session_id || !agent_id || !bin_id || !reason) return;
      const short = String(reason).replace(/^\*stopped,?/, "").slice(0, 200) || "(stopped)";
      setSessions((prev: any) => prev.map((session: any) => {
        if (session.id !== session_id) return session;
        const chats = { ...(session.chats || {}) };
        const agentChat = [...(chats[agent_id] || [])];
        agentChat.push({
          role: "assistant",
          kind: "tool",
          timestamp: Date.now(),
          content: `[${bin_id} 事件] ${short}`,
          binId: bin_id,
          live: true,
        });
        chats[agent_id] = agentChat;
        return { ...session, chats };
      }));
    });
    return () => { unlisten.then((f) => f()); };
  }, []);

  // 学习供应商响应头里的真实 TPM 上限 / 剩余额度，覆盖 providers.ts 的静态预算。
  useEffect(() => {
    if (!(window as any).__TAURI_INTERNALS__) return;
    const unlisten = listen("rate_limit", async (event) => {
      const p = (event.payload || {}) as any;
      if (!p.agent_id || !p.key_id) return;
      const agent = getAgent(p.agent_id);
      if (!agent) return;
      await learnRateLimit(
        agent.id,
        agent.baseUrl,
        String(p.key_id),
        typeof p.limit_tokens === "number" ? p.limit_tokens : null,
        typeof p.remaining_tokens === "number" ? p.remaining_tokens : null,
        typeof p.reset_ms === "number" ? p.reset_ms : null,
        typeof p.limit_requests === "number" ? p.limit_requests : null,
        typeof p.remaining_requests === "number" ? p.remaining_requests : null,
        typeof p.reset_req_ms === "number" ? p.reset_req_ms : null,
      );
    });
    return () => { unlisten.then((f) => f()); };
  }, []);
}
