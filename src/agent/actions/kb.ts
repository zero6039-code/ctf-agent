import { invoke } from "@tauri-apps/api/core";
import type { ActionCtx } from "./types";

export async function handleSearchKb(ctx: ActionCtx) {
  const query = String(ctx.action.query || "");
  try {
    const results = await invoke<any[]>("search_kb", { query });
    const text = results.length > 0
      ? results.map((r: any) => `- [${r.id}] ${r.desc}（场景：${r.when}）`).join("\n")
      : "未检索到相关经验。";
    ctx.deps.appendMessage(ctx.sessionId, ctx.agentId, {
      role: "assistant", kind: "tool", content: `【知识库命中】\n${text}`, timestamp: Date.now()
    });
    ctx.deps.startAgentRun(ctx.sessionId, ctx.agentId, `[TOOL_RESULT] 知识库检索结果：\n${text}\n\n请基于以上经验继续执行任务。`, { silentUser: true });
  } catch (e) {
    ctx.deps.appendMessage(ctx.sessionId, ctx.agentId, {
      role: "assistant", kind: "tool", content: `【知识库检索失败】${e}`, timestamp: Date.now()
    });
  }
}
