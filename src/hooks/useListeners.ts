import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { buildFailureHint } from "../utils/command";

export function useListeners(props: any) {
  const {
    setSessions, setLoadingAgents, activeSessionIdRef, latestAgentTextRef, cancelledAgentsRef,
    updateLastAssistantMessage, postGroup, handleCompletedAgentMessageRef, sandboxBusyRef,
    setSandboxBusy, getSession, getAgent, extractCluesFromLog, upsertClue, execModeRef,
    consecutiveFailuresRef, agentsRef, loadingAgentsRef, startAgentRun
  } = props;

  useEffect(() => {
    if (!(window as any).__TAURI_INTERNALS__ && !(window as any).__TAURI__) return;
    const unlisten = listen("stream_chunk", (event) => {
      const payload = (event.payload || {}) as any;
      const agent_id = payload.agent_id;
      const content = payload.content || "";
      const reasoning = payload.reasoning || "";
      const done = !!payload.done;
      if (!agent_id) return;
      if (cancelledAgentsRef.current[agent_id]) {
        if (done) { cancelledAgentsRef.current[agent_id] = false; setLoadingAgents(prev => ({ ...prev, [agent_id]: false })); }
        return;
      }

      const sid = activeSessionIdRef.current;
      const streamKey = `${sid}:${agent_id}`;
      if (sid && (content || reasoning)) {
        const prevBuf = latestAgentTextRef.current[streamKey] || { content: "", reason: "" };
        latestAgentTextRef.current[streamKey] = {
          content: prevBuf.content + (content || ""),
          reason: prevBuf.reason + (reasoning || ""),
        };
        setSessions(prev => prev.map(session => {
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

      if (done) {
        setLoadingAgents(prev => ({ ...prev, [agent_id]: false }));
        const doneSid = activeSessionIdRef.current;
        const doneKey = `${doneSid}:${agent_id}`;
        const buf = latestAgentTextRef.current[doneKey] || { content: "", reason: "" };
        delete latestAgentTextRef.current[doneKey];
        if (doneSid) {
          const finalContent = (buf.content || "").trim();
          if (finalContent) {
            void handleCompletedAgentMessageRef.current(doneSid, agent_id, finalContent);
          } else if ((buf.reason || "").trim()) {
            updateLastAssistantMessage(doneSid, agent_id, (m) => ({ ...m, content: m.content || "（无可见回复，请重试或检查模型输出格式）" }));
            if (agent_id !== "group_chat") {
              postGroup(doneSid, agent_id, "模型返回了思考内容但没有可见回复（可能输出格式异常）。", "error");
              void handleCompletedAgentMessageRef.current(doneSid, agent_id, "");
            }
          } else {
            updateLastAssistantMessage(doneSid, agent_id, (m) => ({ ...m, content: m.content || "（无可见回复，请重试）" }));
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
    if (!(window as any).__TAURI_INTERNALS__ && !(window as any).__TAURI__) return;
    const unlisten = listen("tool_log", (event) => {
      const payload = (event.payload || {}) as any;
      const agent_id = payload.agent_id;
      const session_id = payload.session_id;
      const stream = payload.stream;
      const chunk = payload.chunk || "";
      const done = !!payload.done;
      const exit_code = payload.exit_code;
      if (!agent_id || !session_id) return;
      setSessions(prev => prev.map(session => {
        if (session.id !== session_id) return session;
        const chats = { ...(session.chats || {}) };
        const agentChat = [...(chats[agent_id] || [])];
        let idx = -1;
        for (let i = agentChat.length - 1; i >= 0; i--) { if (agentChat[i].kind === "tool" && agentChat[i].streaming) { idx = i; break; } }
        if (idx === -1) {
          agentChat.push({ role: "assistant", kind: "tool", streaming: !done, content: `[sandbox:${session_id}] ${chunk}\n` });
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
        sandboxBusyRef.current = false; setSandboxBusy(false);
        setLoadingAgents(prev => ({ ...prev, [agent_id]: false }));
        const session = getSession(session_id);
        const agent = getAgent(agent_id);
        if (session && agent && agent.role === "worker") {
          const toolLogs = (session.chats[agent_id] || []).filter(m => m.kind === "tool");
          const last = toolLogs[toolLogs.length - 1]?.content || "";
          const clipped = last.length > 6000 ? last.slice(-6000) : last;
          const exitNum = typeof exit_code === "number" ? exit_code : Number(exit_code);
          const failed = Number.isFinite(exitNum) ? exitNum !== 0 : false;
          
          // 自动提取情报（只要命令成功执行，尝试后台自动捞取线索）
          if (!failed && last) {
            // 直接从工具日志的 bash -lc: 后面提取真实命令（绝不遗漏）
            let executedCmd = "";
            const cmdMatch = last.match(/bash -lc:\s*([^\n]+)/);
            if (cmdMatch) executedCmd = cmdMatch[1];
            
            const autoClues = extractCluesFromLog(executedCmd, last, agent_id);
            if (autoClues.length > 0) {
              autoClues.forEach(c => {
                if (c.title && c.detail && c.source) upsertClue(session_id, c as any);
              });
              postGroup(session_id, "system", `【系统自动提取】从工具输出中发现了 ${autoClues.length} 条新情报，已自动存入情报池。`, "notice");
            }
          }

          const failHint = failed ? buildFailureHint(last, "", execModeRef.current) : "";
          postGroup(session_id, agent_id, `命令执行完成（exit=${exit_code ?? "?"}）${failed ? "，执行失败" : "，已回传结果"}。${failed && failHint ? `\n${failHint}` : ""}`, failed ? "error" : "tool_result");
          
          // B6: 连续失败自动交接
          const failKey = `${session_id}:${agent_id}`;
          if (failed) {
            consecutiveFailuresRef.current[failKey] = (consecutiveFailuresRef.current[failKey] || 0) + 1;
          } else {
            consecutiveFailuresRef.current[failKey] = 0;
          }
          
          if (consecutiveFailuresRef.current[failKey] >= 2) {
            consecutiveFailuresRef.current[failKey] = 0; // 重置
            const others = agentsRef.current.filter(a => a.role === "worker" && a.id !== agent_id && !loadingAgentsRef.current[a.id] && a.apiKey.trim());
            // 不再交接，直接记录失败情报
            upsertClue(session_id, { title: `${agent.name} 连续命令失败`, detail: `失败日志：${clipped.slice(0, 300)}`, source: agent_id });
            postGroup(session_id, "system", `${agent.name} 连续执行失败，失败日志已记录到情报池，交由指挥官重新规划。`, "error");
            void startAgentRun(session_id, "leader", `[SYSTEM_NUDGE]\nWorker ${agent.name} 连续命令执行失败，已记录情报池。请查阅情报池，重新规划下一步。\n最近日志：${clipped}`, { silentUser: true });
            return;
          }

          let followup = failed
            ? `[TOOL_RESULT]\nexit_code=${exit_code ?? "unknown"}\nlog:\n${clipped}\n\n命令执行失败（exit=${exit_code ?? "unknown"}）。${failHint}\n请不要静默。必须输出 report JSON（或下一步 run_shell/request_web JSON），明确失败原因和下一步建议。`
            : `[TOOL_RESULT]\nexit_code=${exit_code ?? "unknown"}\nlog:\n${clipped}\n\n请分析本次执行结果：\n1. 如果发现了新的路径、账号密码、开放端口、漏洞等【重要线索】，必须且只能先输出 {"action":"clue","title":"...","detail":"..."} 将其存入情报池。\n2. 如果无新线索，或者线索已记录，请直接继续下一步（run_shell）或输出 report。`;
            
          // 拦截安装失败死循环
          const lastCmd = (session.chats[agent_id] || []).filter(m => m.kind === "tool").slice(-2)[0]?.content || "";
          if (failed && (lastCmd.includes("apt-get") || lastCmd.includes("install"))) {
            followup = `[TOOL_RESULT]\nexit_code=${exit_code ?? "unknown"}\nlog:\n${clipped}\n\n【安装严重失败】：由于沙盒非 root 权限，无法使用 apt-get 安装工具。\n【终极警告】：禁止再次申请安装该工具，也禁止再次尝试 which 或 apt-get。请立刻改用替代方案（如 python3 telnetlib/socket 或管道 nc）完成任务！`;
          }
          void startAgentRun(session_id, agent_id, followup, { silentUser: true });
        }
      }
    });
    return () => { unlisten.then((f) => f()); };
  }, []);




}
