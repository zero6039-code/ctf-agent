import type { ActionCtx } from "./types";
import { spotlight } from "../spotlight";

const HIGH_VALUE_RE = /开放|成功|可用|flag|密码|凭据|漏洞|shell|登录/i;
const CLUE_BCAST_SEEN = new Set<string>();

export async function handleClue(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, postGroup, upsertClue, startAgentRun } = ctx;
  const title = String(action.title || "").trim() || "未知线索";
  const detail = String(action.detail || "").trim();
  if (!detail) return;
  const artifactPath = String(action.artifact_path || "").trim();
  upsertClue(sessionId, { title, detail, source: agentId, ...(artifactPath ? { artifactPath } : {}) });
  postGroup(sessionId, "system", `【情报入库】已记录新线索：${title}${artifactPath ? `（产物：${artifactPath}）` : ""}`, "notice");
  // 高价值线索广播给 leader（防抖；不打扰 busy worker——其 startAgentRun 排队到当前任务结束，延迟大且可能多余）
  const isHV = HIGH_VALUE_RE.test(`${title} ${detail}`);
  const hkey = `${sessionId}|${title.slice(0, 40)}|${detail.slice(0, 80)}`;
  if (isHV && !CLUE_BCAST_SEEN.has(hkey)) {
    CLUE_BCAST_SEEN.add(hkey);
    void startAgentRun(sessionId, "leader",
      `[CLUE_BROADCAST]\n来源：${agentId}\n线索：${title}\n详情：${spotlight("clue", detail)}\n\n评估：是否有其他 Agent 的任务因这条线索已多余？用 task_update 置 blocked 并重新 delegate 验证。`,
      { silentUser: true });
  }
  await startAgentRun(sessionId, agentId, `[SYSTEM] 你提供的线索已被成功记录入库。请继续执行当前任务（run_shell / report 等）。`, { silentUser: true });
}
