import type { Session, Agent } from "../types";
import { LEADER_PROMPT, WORKER_PROMPT } from "../prompts";
import { historyLimit, TASK_LIMIT, CLUE_LIMIT, ATTEMPT_LIMIT, REFLECT_LESSON_LIMIT } from "./constants";
import { extractKeywords, getLessonsSync, matchLessons, formatLessonsForPrompt } from "../utils/lessons";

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
  if (summary) push("system", `会话压缩记忆（仅供参考，若与最新用户指令冲突以最新为准）：\n${summary}`);
  const tasks = (session.tasks || []).slice(0, TASK_LIMIT);
  if (tasks.length) {
    const taskText = tasks.map((t: any) => `- [${t.status}] ${String(t.title || "").slice(0, 50)}${t.assignee ? ` (@${t.assignee})` : ""}${t.notes ? ` // ${String(t.notes).slice(0, 80)}` : ""} (id:${t.id})`).join("\n");
    push("system", `【任务板】\n${taskText}`);
  }
  const attempts = (session.attempts || []).slice(0, ATTEMPT_LIMIT);
  if (attempts.length) {
    const attemptText = attempts.map((a: any) => {
      const tail = String(a.output || "").replace(/\s+/g, " ").slice(-120);
      return `- ${a.ok ? "✅" : "❌"} @${a.agentId} exit=${a.exitCode ?? "?"} cmd=${String(a.command || "").slice(0, 120)} :: ${tail}`;
    }).join("\n");
    push("system", `【共享作战台账】（真实执行过的命令；禁止原样重复失败命令）\n${attemptText}`);
  }
  const clues = (session.clues || []).slice(-CLUE_LIMIT);
  if (clues.length) {
    const clueText = clues.map((c: any) => `- 【${String(c.title || "").slice(0, 40)}】(来自: ${c.source}): ${String(c.detail || "").slice(0, 160)}`).join("\n");
    push("system", `【共享情报池】（已确认事实，优先基于它行动，不要重复探测同一事实）\n${clueText}`);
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
    push("system", `【历史经验库·只读参考】（过往复盘经验，仅用于启发；与当前现场证据冲突时以现场为准，禁止因为“上次这样做过”就跳过验证）\n${lessonText}`);
  }
  if (agent.role === "worker") {
    const hasFreshToolResult = Boolean(extraUserText && extraUserText.trim().startsWith("[TOOL_RESULT]"));
    const recentTool = hasFreshToolResult ? [] : (session.chats[agentId] || []).filter((m: any) => m.kind === "tool").slice(-1);
    for (const t of recentTool) {
      const clipped = (t.content || "").slice(-1200);
      push("user", `[最近工具输出]\n${clipped}`);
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
  if (extraUserText && extraUserText.trim()) push("user", extraUserText.trim());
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
