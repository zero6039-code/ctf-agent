import type { Session, Agent } from "../types";
import { LEADER_PROMPT, WORKER_PROMPT } from "../prompts";
import { historyLimit, TASK_LIMIT, CLUE_LIMIT, ATTEMPT_LIMIT, REFLECT_LESSON_LIMIT } from "./constants";
import { extractKeywords, getLessonsSync, matchLessons, formatLessonsForPrompt } from "../utils/lessons";

export function buildHistoryForAgent(
  sessionId: string,
  agentId: string,
  extraUserText: string | undefined,
  deps: {
    getSession: (id: string) => Session | null;
    getAgent: (id: string) => Agent | null;
  }
) {
  const { getSession, getAgent } = deps;
  const session = getSession(sessionId); const agent = getAgent(agentId); if (!session || !agent) return [];
  const prompt = (agent.systemPrompt && agent.systemPrompt.trim()) ? agent.systemPrompt : (agent.role === "leader" ? LEADER_PROMPT : WORKER_PROMPT);
  const summary = ((session.summaries || {})[agentId] || "").trim();
  const msgs: {role:string; content:string}[] = [{ role: "system", content: prompt }];
  if (summary) msgs.push({ role: "system", content: `会话压缩记忆（仅供参考，若与最新用户指令冲突以最新为准）：\n${summary}` });
  const tasks = (session.tasks || []).slice(0, TASK_LIMIT);
  if (tasks.length) {
    const taskText = tasks.map((t: any) => `- [${t.status}] ${String(t.title || "").slice(0, 50)}${t.assignee ? ` (@${t.assignee})` : ""}${t.notes ? ` // ${String(t.notes).slice(0, 80)}` : ""} (id:${t.id})`).join("\n");
    msgs.push({ role: "system", content: `【任务板】\n${taskText}` });
  }
  const attempts = (session.attempts || []).slice(0, ATTEMPT_LIMIT);
  if (attempts.length) {
    const attemptText = attempts.map((a: any) => {
      const tail = String(a.output || "").replace(/\s+/g, " ").slice(-120);
      return `- ${a.ok ? "✅" : "❌"} @${a.agentId} exit=${a.exitCode ?? "?"} cmd=${String(a.command || "").slice(0, 120)} :: ${tail}`;
    }).join("\n");
    msgs.push({ role: "system", content: `【共享作战台账】（真实执行过的命令；禁止原样重复失败命令）\n${attemptText}` });
  }
  const clues = (session.clues || []).slice(-CLUE_LIMIT);
  if (clues.length) {
    const clueText = clues.map((c: any) => `- 【${String(c.title || "").slice(0, 40)}】(来自: ${c.source}): ${String(c.detail || "").slice(0, 160)}`).join("\n");
    msgs.push({ role: "system", content: `【共享情报池】（已确认事实，优先基于它行动，不要重复探测同一事实）\n${clueText}` });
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
    msgs.push({ role: "system", content: `【历史经验库·只读参考】（过往复盘经验，仅用于启发；与当前现场证据冲突时以现场为准，禁止因为“上次这样做过”就跳过验证）\n${lessonText}` });
  }
  if (agent.role === "worker") {
    const hasFreshToolResult = Boolean(extraUserText && extraUserText.trim().startsWith("[TOOL_RESULT]"));
    const recentTool = hasFreshToolResult ? [] : (session.chats[agentId] || []).filter((m: any) => m.kind === "tool").slice(-1);
    for (const t of recentTool) {
      const clipped = (t.content || "").slice(-1200);
      msgs.push({ role: "user", content: `[最近工具输出]\n${clipped}` });
    }
  }
  const raw = (session.chats[agentId] || []).filter((m: any) => m.kind !== "tool" && (m.role === "user" || m.role === "assistant") && (m.content || "").trim());
  const tail = raw.slice(-historyLimit(agent.role));
  for (const m of tail) {
    let content = m.content.trim();
    const maxLen = agent.role === "worker" ? 900 : 1200;
    if (content.length > maxLen) content = content.slice(0, Math.floor(maxLen / 2)) + "\n...[已截断]...\n" + content.slice(-Math.floor(maxLen / 2));
    msgs.push({ role: m.role === "assistant" ? "assistant" : "user", content });
  }
  if (extraUserText && extraUserText.trim()) msgs.push({ role: "user", content: extraUserText.trim() });
  return msgs;
}

/** 轻量估算：不拼接任何字符串，只累加长度，逻辑与 buildHistoryForAgent 对齐。
 *  用途：runner 中为多个候选 Worker 估算 waitMs 时避免物化完整 messages。 */
export function estimateHistoryCharsForAgent(
  sessionId: string,
  agentId: string,
  extraUserText: string | undefined,
  deps: { getSession: (id: string) => Session | null; getAgent: (id: string) => Agent | null },
): number {
  const { getSession, getAgent } = deps;
  const session = getSession(sessionId); const agent = getAgent(agentId); if (!session || !agent) return 0;
  let n = 0;
  const prompt = (agent.systemPrompt && agent.systemPrompt.trim()) ? agent.systemPrompt : (agent.role === "leader" ? LEADER_PROMPT : WORKER_PROMPT);
  n += prompt.length;
  const summary = ((session.summaries || {})[agentId] || "").trim();
  if (summary) n += 40 + summary.length;
  for (const t of (session.tasks || []).slice(0, TASK_LIMIT)) {
    n += 20 + String(t.title || "").slice(0, 50).length
      + (t.assignee ? 20 : 0) + (t.notes ? 5 + String(t.notes).slice(0, 80).length : 0);
  }
  for (const a of (session.attempts || []).slice(0, ATTEMPT_LIMIT)) {
    n += 20 + String(a.command || "").slice(0, 120).length + String(a.output || "").replace(/\s+/g, " ").slice(-120).length;
  }
  for (const c of (session.clues || []).slice(-CLUE_LIMIT)) {
    n += 20 + String(c.title || "").slice(0, 40).length + String(c.detail || "").slice(0, 160).length;
  }
  const lessonKeywords = extractKeywords([
    extraUserText || "",
    ...(session.tasks || []).slice(0, 3).map((t: any) => `${t.title || ""} ${t.notes || ""}`),
    ...(session.clues || []).slice(-3).map((c: any) => `${c.title || ""} ${c.detail || ""}`),
  ].join("\n"));
  const matchedLessons = matchLessons(
    getLessonsSync(), lessonKeywords,
    agent.role === "leader" ? REFLECT_LESSON_LIMIT.leader : REFLECT_LESSON_LIMIT.worker,
  );
  const lessonText = formatLessonsForPrompt(matchedLessons);
  if (lessonText) n += 30 + lessonText.length;
  if (agent.role === "worker") {
    const hasFreshToolResult = Boolean(extraUserText && extraUserText.trim().startsWith("[TOOL_RESULT]"));
    if (!hasFreshToolResult) {
      const recentTool = (session.chats[agentId] || []).filter((m: any) => m.kind === "tool").slice(-1);
      for (const t of recentTool) n += 20 + (t.content || "").slice(-1200).length;
    }
  }
  const raw = (session.chats[agentId] || []).filter((m: any) => m.kind !== "tool" && (m.role === "user" || m.role === "assistant") && (m.content || "").trim());
  const tail = raw.slice(-historyLimit(agent.role));
  const maxLen = agent.role === "worker" ? 900 : 1200;
  for (const m of tail) {
    const len = m.content.trim().length;
    n += (len > maxLen ? maxLen + 20 : len) + 20;
  }
  if (extraUserText && extraUserText.trim()) n += extraUserText.trim().length + 20;
  return n;
}
