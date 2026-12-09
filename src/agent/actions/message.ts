import type { ActionCtx } from "./types";

export async function handleMessage(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, agent, action, postGroup, startAgentRun, agentsRef, isAgentIdle, bumpRetry, postRetryExhausted } = ctx;
  const msg = String(action.content || "").trim();
  if (!msg) return;
  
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
    const attempts = bumpRetry(`worker-message:${sessionId}:${agentId}`);
    if (attempts > 3) {  // MAX_AUTO_RETRY
      postRetryExhausted(sessionId, agentId, `${agent.name} 连续只发送群聊消息而不执行任务`);
    } else {
      await startAgentRun(sessionId, agentId, `[CONTINUE_AFTER_MESSAGE]\n你刚才只发送了群聊消息，任务尚未推进。不要重复 message 或 claim_task，也不要再回复“开始执行”。\n请立即输出下一个实际动作：优先 run_shell；需要联网 request_web；缺工具 request_install；完成或无法推进时 report（含 outcome）。`, { silentUser: true });
    }
  }
}
