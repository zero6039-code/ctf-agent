import type { Session, Agent } from "../types";
import { LEADER_PROMPT, WORKER_PROMPT } from "../prompts";
import { historyLimit, TASK_LIMIT, CLUE_LIMIT, ATTEMPT_LIMIT, REFLECT_LESSON_LIMIT } from "./constants";
import { extractKeywords, getLessonsSync, matchLessons, formatLessonsForPrompt } from "../utils/lessons";
import { estimateTokens } from "../utils/keyPool";
import { screenToolResult } from "./guard";
import { spotlight } from "./spotlight";

function buildHistoryParts(
  sessionId: string,
  agentId: string,
  extraUserText: string | undefined,
  deps: {
    getSession: (id: string) => Session | null;
    getAgent: (id: string) => Agent | null;
  },
  opts?: { skipMessages?: boolean },
): { messages: { role: string; content: string }[]; charCount: number } {
  const { getSession, getAgent } = deps;
  const session = getSession(sessionId); const agent = getAgent(agentId);
  if (!session || !agent) return { messages: [], charCount: 0 };
  const messages: { role: string; content: string }[] = [];
  let charCount = 0;
  // 单条 {role,content} 在 JSON.stringify 中的包装开销约 30 字符；作为 charCount → token 估算的近似基线。
  const PACK = 30;
  const push = (role: string, content: string) => {
    if (!opts?.skipMessages) messages.push({ role, content });
    charCount += content.length + PACK;
  };

  const prompt = (agent.systemPrompt && agent.systemPrompt.trim()) ? agent.systemPrompt : (agent.role === "leader" ? LEADER_PROMPT : WORKER_PROMPT);
  push("system", prompt);
  const summary = ((session.summaries || {})[agentId] || "").trim();
  if (summary) push("system", `会话压缩记忆（仅供参考，若与最新用户指令冲突以最新为准）：\n${spotlight("summary", summary)}`);
  // 显式排序：未完成优先；同状态内 updatedAt 倒序。不依赖数组插入顺序。
  const tasks = [...(session.tasks || [])]
    .sort((a: any, b: any) => {
      const ad = a.status === "done" ? 1 : 0;
      const bd = b.status === "done" ? 1 : 0;
      if (ad !== bd) return ad - bd;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    })
    .slice(0, TASK_LIMIT);
  if (tasks.length) {
    const taskText = tasks.map((t: any) => `- [${t.status}] ${String(t.title || "").slice(0, 50)}${t.assignee ? ` (@${t.assignee})` : ""}${t.notes ? ` // ${String(t.notes).slice(0, 80)}` : ""} (id:${t.id})`).join("\n");
    push("system", `【任务板】\n${taskText}`);
  }
  // 条数硬上限 + token 预算双截断：从最新开始累积，超预算即停。
  const ATTEMPT_TOKEN_BUDGET = 1200;
  const attemptLines: string[] = [];
  let attemptTokens = 0;
  for (const a of (session.attempts || []).slice(0, ATTEMPT_LIMIT)) {
    const out = String(a.output || "").replace(/\s+/g, " ");
    const tail = a.ok
      ? out.slice(-150)
      : (out.length > 440 ? `${out.slice(0, 220)} …[中间省略]… ${out.slice(-220)}` : out);
    const line = `- (id:${a.id}) ${a.ok ? "✅" : "❌"} @${a.agentId} exit=${a.exitCode ?? "?"} cmd=${String(a.command || "").replace(/\s+/g, " ").slice(0, 160)} :: ${tail}`;
    const t = estimateTokens(line) + 1;
    if (attemptLines.length > 0 && attemptTokens + t > ATTEMPT_TOKEN_BUDGET) break;
    attemptLines.push(line);
    attemptTokens += t;
  }
  if (attemptLines.length) {
    push("system", `【共享作战台账】（真实执行过的命令；禁止原样重复失败命令）\n${attemptLines.join("\n")}`);
  }
  // 修复：clues 由 unshift 存储（最新在头部），原 slice(-N) 取到的是最旧 N 条。
  // 改为取最新 + token 预算截断。
  const CLUE_TOKEN_BUDGET = 600;
  const clueLines: string[] = [];
  let clueTokens = 0;
  for (const c of (session.clues || []).slice(0, CLUE_LIMIT)) {
    const line = `- 【${String(c.title || "").slice(0, 40)}】(来自: ${c.source}): ${String(c.detail || "").slice(0, 160)}${c.artifactPath ? ` [产物:${c.artifactPath}]` : ""}`;
    const t = estimateTokens(line) + 1;
    if (clueLines.length > 0 && clueTokens + t > CLUE_TOKEN_BUDGET) break;
    clueLines.push(line);
    clueTokens += t;
  }
  if (clueLines.length) {
    push("system", `【共享情报池】（已确认事实，优先基于它行动，不要重复探测同一事实）\n${spotlight("clue", clueLines.join("\n"))}`);
  }
  const lessonKeywords = extractKeywords([
    extraUserText || "",
    ...(session.tasks || []).slice(0, 3).map((t: any) => `${t.title || ""} ${t.notes || ""}`),
    ...(session.clues || []).slice(-3).map((c: any) => `${c.title || ""} ${c.detail || ""}`),
  ].join("\n"));
  const matchedLessons = matchLessons(
    getLessonsSync(),
    lessonKeywords,
    agent.role === "leader" ? REFLECT_LESSON_LIMIT.leader : REFLECT_LESSON_LIMIT.worker,
  );
  const lessonText = formatLessonsForPrompt(matchedLessons);
  if (lessonText) {
    push("system", `【历史经验库·只读参考】（过往复盘经验，仅用于启发；与当前现场证据冲突时以现场为准，禁止因为“上次这样做过”就跳过验证）\n${spotlight("lesson", lessonText)}`);
  }
  if (agent.role === "worker") {
    const hasFreshToolResult = Boolean(extraUserText && extraUserText.trim().startsWith("[TOOL_RESULT]"));
    const recentTool = hasFreshToolResult ? [] : (session.chats[agentId] || []).filter((m: any) => m.kind === "tool").slice(-1);
    for (const t of recentTool) {
      const clipped = (t.content || "").slice(-1200);
      const screened = screenToolResult(clipped);
      if (screened.flagged) console.warn("[guard] 最近工具输出命中注入特征", { len: clipped.length });
      push("user", `[最近工具输出]\n${spotlight("tool", clipped)}`);
    }
  }
  const raw = (session.chats[agentId] || []).filter((m: any) => m.kind !== "tool" && (m.role === "user" || m.role === "assistant") && (m.content || "").trim());
  const tail = raw.slice(-historyLimit(agent.role));
  for (const m of tail) {
    let content = m.content.trim();
    const maxLen = agent.role === "worker" ? 900 : 1200;
    if (content.length > maxLen) content = content.slice(0, Math.floor(maxLen / 2)) + "\n...[已截断]...\n" + content.slice(-Math.floor(maxLen / 2));
    push(m.role === "assistant" ? "assistant" : "user", content);
  }
  if (extraUserText && extraUserText.trim()) {
    const ut = extraUserText.trim();
    if (ut.startsWith("[TOOL_RESULT]")) {
      const body = ut.slice("[TOOL_RESULT]".length).replace(/^\s*\n?/, "");
      const screened = screenToolResult(body);
      if (screened.flagged) console.warn("[guard] TOOL_RESULT 命中注入特征", { len: body.length });
      push("user", `[TOOL_RESULT]\n${spotlight("tool", body)}`);
    } else {
      push("user", ut);
    }
  }
  return { messages, charCount };
}

export function buildHistoryForAgent(
  sessionId: string,
  agentId: string,
  extraUserText: string | undefined,
  deps: {
    getSession: (id: string) => Session | null;
    getAgent: (id: string) => Agent | null;
  }
) {
  return buildHistoryParts(sessionId, agentId, extraUserText, deps).messages;
}

/** 轻量估算：复用 buildHistoryParts 的唯一裁剪源，只取 charCount，跳过 messages 分配。
 *  用途：runner 中为多个候选 Worker 估算 waitMs 时避免物化完整 messages。 */
export function estimateHistoryCharsForAgent(
  sessionId: string,
  agentId: string,
  extraUserText: string | undefined,
  deps: { getSession: (id: string) => Session | null; getAgent: (id: string) => Agent | null },
): number {
  return buildHistoryParts(sessionId, agentId, extraUserText, deps, { skipMessages: true }).charCount;
}
