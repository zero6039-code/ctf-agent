import type { ActionCtx } from "./types";
import { MAX_AUTO_RETRY, DELEGATE_REQUIRED_EXAMPLE, DELEGATE_BATCH_REQUIRED_EXAMPLE } from "../constants";

export async function handleSummary(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, postGroup, startAgentRun, bumpRetry, postRetryExhausted, handledActionsRef } = ctx;
  const sumText = String(action.content || "").trim();
  const explicitFlag = String(action.flag || "").trim();
  if (!sumText) return;
  
  postGroup(sessionId, "leader", sumText, "summary");
  const looksFinished = Boolean(explicitFlag) ||
    /flag\{|成功拿到|已获取.*flag|拿到.*flag|获得.*flag|任务完成|已完成|done|got flag|失败|无解|放弃|blocked|受阻|无法继续|需要人工|已排除/i.test(sumText);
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
        void startAgentRun(sessionId, "leader", `[SYSTEM_NUDGE]\n你刚才输出了中间简报，但任务并未完成。请立刻根据共享台账和情报池输出下一步动作：\n- 能继续：输出 ${DELEGATE_REQUIRED_EXAMPLE}\n- 多个独立下一步：输出 ${DELEGATE_BATCH_REQUIRED_EXAMPLE}\n- 确实无法继续：输出 {"action":"summary","content":"明确说明失败原因、已排除路径、需要用户提供什么"}，不要假装完成。\n只输出一个 JSON 动作块。`, { silentUser: true });
      }
    }
  }
}
