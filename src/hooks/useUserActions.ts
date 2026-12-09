export function useUserActions(props: any) {
  const {
    inputText, setInputText, loadingAgents, sandboxBusy, activeTab, activeSession, agents,
    upsertClue, postGroup, requestOrRunCommand, appendMessage, setSessions, compactSummary,
    startAgentRun, cancelledAgentsRef, setLoadingAgents, retryCountsRef
  } = props;

  // 用户手动发消息 => 视为人工介入，清空该会话的自动重试计数，避免上次“重试上限”把新请求直接挡掉。
  const clearSessionRetries = (sessionId: string) => {
    if (!retryCountsRef?.current) return;
    for (const k of Object.keys(retryCountsRef.current)) {
      if (k.includes(sessionId)) delete retryCountsRef.current[k];
    }
  };

  const handleSend = async () => {
    if (!inputText.trim() || loadingAgents[activeTab] || sandboxBusy || activeTab === "group_chat" || !activeSession) return;
    clearSessionRetries(activeSession.id);
    
    // 如果当前在「情报」Tab，直接作为手动线索入库，不发给大模型
    if (activeTab === "info") {
      const raw = inputText.trim();
      setInputText("");
      const title = `手动情报：${raw.length > 20 ? raw.slice(0, 20) + "..." : raw}`;
      upsertClue(activeSession.id, { title, detail: raw, source: "user" });
      postGroup(activeSession.id, "system", `用户手动添加了一条外部情报。`, "notice");
      return;
    }
    const currentAgent = agents.find((a: any) => a.id === activeTab);
    if (!currentAgent) return;
    const raw = inputText.trim();

    if (raw.startsWith("/run ")) {
      const cmd = raw.slice(5).trim();
      setInputText("");
      if (!cmd) return;
      await requestOrRunCommand(activeTab, cmd, activeSession.id, false);
      return;
    }

    if (raw === "/tools" || raw === "/tool") {
      setInputText("");
      const toolText = [
        "本地/沙盒工具建议（按容器实际安装为准）：",
        "- 基础排查：ls, pwd, cat, find, grep, rg, sed, awk, file, strings, hexdump, xxd",
        "- 网络/CTF：curl, wget, nc, nmap, socat, tcpdump, openssl, ssh",
        "- 脚本/利用：python3, node, git, jq, base64, tar, unzip",
        "- 用法：/run <命令> 例如 /run which nmap curl python3 nc rg",
        "- 需要外网资料：Worker 用 request_web 向指挥官申请；只有指挥官可 web_search。",
        "- 需要协作：Worker 在群聊发 message 说明报错/卡点，空闲 Worker 会被提醒接力。"
      ].join("\n");
      appendMessage(activeSession.id, activeTab, { role: "assistant", kind: "chat", content: toolText });
      return;
    }

    if (raw === "/compact") {
      setInputText("");
      const sid = activeSession.id;
      const chats = activeSession.chats[activeTab] || [];
      const text = chats.filter((m: any)=>m.kind!=="tool" && (m.content||"").trim()).slice(-20).map((m: any)=>`${m.role}:${(m.content||"").slice(0,120)}`).join("\n");
      void compactSummary?.(sid, activeTab, `[手动压缩]\n${text}`);
      setSessions((prev: any) => prev.map((s: any) => {
        if (s.id !== sid) return s;
        const c = { ...(s.chats||{}) };
        const arr = [...(c[activeTab]||[])];
        c[activeTab] = arr.slice(-8);
        return { ...s, chats: c };
      }));
      appendMessage(sid, activeTab, { role: "assistant", kind: "chat", content: "✅ 已裁剪最近消息，语义摘要正在后台生成（不阻塞对话）。" });
      return;
    }

    if (raw.startsWith("/plan ")) {
      const goal = raw.slice(6).trim();
      setInputText("");
      if (!goal) return;
      appendMessage(activeSession.id, "leader", { role: "user", kind: "chat", content: raw });
      await startAgentRun(activeSession.id, "leader", `请为以下目标制定任务清单（JSON action=plan），并在需要时继续 delegate 给空闲 Agent：\n${goal}`, { silentUser: true });
      return;
    }

    if (raw === "/tasks") {
      setInputText("");
      const tasks = activeSession.tasks || [];
      const text = tasks.length ? tasks.map((t: any) => `- [${t.status}] ${t.title}${t.assignee ? ` (@${t.assignee})` : ""}${t.notes ? ` — ${t.notes}` : ""} (${t.id})`).join("\n") : "当前没有任务。";
      appendMessage(activeSession.id, activeTab, { role: "assistant", kind: "chat", content: `任务清单：\n${text}` });
      return;
    }

    if (raw.startsWith("/delegate ")) {
      const rest = raw.slice(10).trim();
      const [to, ...parts] = rest.split(/\s+/);
      const task = parts.join(" ").trim();
      setInputText("");
      if (!to || !task) { appendMessage(activeSession.id, activeTab, { role: "assistant", kind: "chat", content: "用法：/delegate agent1 <任务描述>（或 /delegate any <任务描述>）" }); return; }
      appendMessage(activeSession.id, activeTab, { role: "user", kind: "chat", content: raw });
      await startAgentRun(activeSession.id, to === "any" ? (agents.find((a: any)=>a.role==="worker" && !loadingAgents[a.id])?.id || "agent1") : to, `来自 ${currentAgent.name} 的任务：\n${task}\n\n请执行。需要命令就输出 run_shell JSON；需要联网搜索就 request_web；遇到问题可在群聊 message 求助其他 Agent；完成后输出 report JSON。`);
      return;
    }

    setInputText("");

    if (activeTab === "leader") {
      appendMessage(activeSession.id, "leader", { role: "user", kind: "chat", content: raw });
      const isWrong = /incorrect|不对|错了|错误|flag不对|答案不对|wrong|不正确/i.test(raw);
      const needsTargetAction = /flag|root|提权|shell|目录|读取|登录|telnet|ssh|ftp|smb|nmap|枚举|漏洞|利用|执行|命令|\bctf\b|靶机/i.test(raw);
      const leaderText = isWrong
        ? `用户反馈上一个答案不正确/任务结果有误。不要停止，也不要只把任务标记 blocked。请复盘原因，给出替代答案或下一步验证动作；必要时 web_search 或 delegate 给空闲 Worker 去靶机核验。\n用户原文：${raw}\n\n请按规则输出 JSON（delegate/delegate_batch/web_search/summary/message/plan/task_update/request_install）。`
        : `用户目标：\n${raw}\n\n请按规则输出 JSON（delegate/delegate_batch/web_search/summary/message/plan/task_update/request_install）。如果用户未指定 Agent，优先 delegate 给 any。${needsTargetAction ? "这是靶机操作/取证/找flag类任务：必须优先 delegate 给空闲 Worker 去执行命令（不要用 web_search 找 flag）。" : "遇到CTF概念题不确定答案先 web_search/派 Worker 核实，不要猜。"}不要把JSON原样作为给用户的回复内容，JSON仅用于系统执行。`;
      await startAgentRun(activeSession.id, "leader", leaderText, { silentUser: true });
      return;
    }

    appendMessage(activeSession.id, activeTab, { role: "user", kind: "chat", content: raw });
    await startAgentRun(activeSession.id, activeTab, raw, { silentUser: true });
  };

  const stopAgentOutput = (agentId: string) => {
    cancelledAgentsRef.current[agentId] = true;
    setLoadingAgents((prev: any) => ({ ...prev, [agentId]: false }));
  };

  const deleteMessage = (idx: number) => {
    if (!activeSession) return;
    setSessions((prev: any) => prev.map((s: any) => {
      if (s.id !== activeSession.id) return s;
      const chats = { ...(s.chats || {}) };
      const arr = [...(chats[activeTab] || [])];
      arr.splice(idx, 1);
      chats[activeTab] = arr;
      return { ...s, chats };
    }));
  };

  const editAndResend = async (idx: number) => {
    if (!activeSession) return;
    const msg = (activeSession.chats[activeTab] || [])[idx];
    if (!msg || msg.role !== "user") return;
    const next = window.prompt("编辑消息后重发", msg.content || "");
    if (next == null) return;
    const text = next.trim();
    if (!text) return;
    // remove this and subsequent messages in this chat, then resend
    setSessions((prev: any) => prev.map((s: any) => {
      if (s.id !== activeSession.id) return s;
      const chats = { ...(s.chats || {}) };
      chats[activeTab] = (chats[activeTab] || []).slice(0, idx);
      return { ...s, chats };
    }));
    setInputText(text);
    setTimeout(() => { void handleSendPrefill(text); }, 0);
  };

  const handleSendPrefill = async (text: string) => {
    // minimal resend helper
    if (!activeSession) return;
    clearSessionRetries(activeSession.id);
    const currentAgent = agents.find((a: any) => a.id === activeTab);
    if (!currentAgent) return;
    if (activeTab === "leader") {
      appendMessage(activeSession.id, "leader", { role: "user", kind: "chat", content: text });
      await startAgentRun(activeSession.id, "leader", `用户目标：\n${text}\n\n请按规则输出 JSON（delegate/delegate_batch/web_search/summary/message/plan/task_update/request_install）。如果用户未指定 Agent，优先 delegate 给 any。不要把JSON原样作为给用户的回复内容，JSON仅用于系统执行。`, { silentUser: true });
    } else {
      appendMessage(activeSession.id, activeTab, { role: "user", kind: "chat", content: text });
      await startAgentRun(activeSession.id, activeTab, text, { silentUser: true });
    }
  };

  const redoLast = async () => {
    if (!activeSession) return;
    const arr = activeSession.chats[activeTab] || [];
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i].role === "user" && arr[i].kind !== "tool") {
        await handleSendPrefill(arr[i].content);
        return;
      }
    }
  };


  return {
    handleSend, stopAgentOutput, deleteMessage, editAndResend, handleSendPrefill, redoLast
  };
}
