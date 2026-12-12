import type { ActionCtx } from "./types";
import { invoke } from "@tauri-apps/api/core";
import { spotlight } from "../spotlight";

export async function handleRequestWeb(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, agent, action, postGroup, startAgentRun } = ctx;
  const query = String(action.query || action.content || "").trim();
  if (!query) return;
  postGroup(sessionId, agentId, `请求指挥官联网搜索：${query}`, "web_request", "leader");
  await startAgentRun(sessionId, "leader", `[WEB_REQUEST]\nfrom: ${agent.name} (${agent.id})\nquery: ${query}\n\n请使用 web_search 动作联网搜索并把结果发回群聊。`, { silentUser: true });
}

export async function handleWebSearch(ctx: ActionCtx): Promise<void> {
  const { sessionId, action, postGroup, startAgentRun } = ctx;
  const query = String(action.query || action.q || action.content || "").trim();
  if (!query) return;
  const qLower = query.toLowerCase();
  // 拦截两类：(1) 直接找 flag；(2) 找特定靶机的答案/writeup/solution。
  // 允许：通用方法论（"smbclient 匿名登录"、"nmap smb-enum-shares 用法"、"impacket psexec 参数"）。
  const flagPattern = /\bflag\b|root flag|user flag|\/root\/|proof\.txt|32 hex|ctf flag|htb .*flag|meow .*flag/;
  const answerPattern = /writeup|walkthrough|solution|how (to|do i) (solve|pwn|root)|exploit.*(htb|hackthebox|vulnhub)|(htb|hackthebox|vulnhub).*exploit|靶机.*(解法|答案|拿flag|思路.*细节)/;
  const suspiciousFlagSearch = flagPattern.test(qLower) || answerPattern.test(qLower);
  if (suspiciousFlagSearch) {
    postGroup(sessionId, "leader", `已拦截不合适的联网搜索（疑似直接找靶机 flag）：${query}`, "notice");
    await startAgentRun(sessionId, "leader", `[WEB_SEARCH_BLOCKED]\nquery: ${query}\nreason: 这是靶机题目取证/找 flag 请求，不应通过网页搜索直接找答案。请改为 delegate 给空闲 Worker，在靶机上执行命令获取证据（task_goal + task_commands + done_when，例如用 nc 登录后 ls /root），再 summary。`, { silentUser: true });
    return;
  }
  postGroup(sessionId, "leader", `正在联网搜索：${query}`, "web_search");
  try {
    if (!(window as any).__TAURI_INTERNALS__) throw new Error("当前在浏览器调试模式，无法调用 Tauri 后端进行联网搜索。");
    const result = await invoke("web_search", { query, limit: 5 });
      const wrapped = spotlight("web", String(result));
    postGroup(sessionId, "leader", `搜索结果（${query}）：\n${wrapped}`, "web_result");
    await startAgentRun(sessionId, "leader", `[WEB_SEARCH_RESULT]\nquery: ${query}\nresult:\n${wrapped}\n\n请根据搜索结果回复群聊/继续派单/输出 summary。若这是靶机 flag/取证任务，不要继续搜索答案，应该 delegate Worker 去靶机执行。`, { silentUser: true });
  } catch (e) {
    postGroup(sessionId, "leader", `联网搜索失败：${String(e)}`, "error");
    await startAgentRun(sessionId, "leader", `[WEB_SEARCH_RESULT]\nquery: ${query}\nerror: ${String(e)}\n\n请告知结果并给出替代建议。`, { silentUser: true });
  }
}
