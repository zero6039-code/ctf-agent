import { invoke } from "@tauri-apps/api/core";
import {
  registerKeys, pickKey, splitKeys, estimateTokens, defaultTpmBudget, adjustTokens, releaseTokens
} from "../utils/keyPool";
import { extractLessons, recordLessons } from "../utils/lessons";
import {
  SUMMARY_DEBOUNCE_MS, SUMMARY_MIN_CHARS, SUMMARY_FLUSH_CHARS, SUMMARY_INPUT_LIMIT, SUMMARY_OUTPUT_LIMIT,
  SUMMARY_PROMPT, REFLECT_MIN_TRANSCRIPT, REFLECT_DEFAULT_COOLDOWN_MS, REFLECT_DAILY_CAP, REFLECT_MAX_TOKENS, REFLECT_PROMPT
} from "./constants";
import type { Session, Agent } from "../types";

type BgDeps = {
  getSession: (id: string) => Session | null;
  getAgent: (id: string) => Agent | null;
  updateSessionSummary: (sid: string, aid: string, text: string) => void;
  setSessionSummary: (sid: string, aid: string, text: string) => void;
  // refs passed in from hook
  summaryBufferRef: React.MutableRefObject<Record<string, string>>;
  summaryTimerRef: React.MutableRefObject<Record<string, number>>;
  summaryBusyRef: React.MutableRefObject<Record<string, boolean>>;
  reflectBusyRef: React.MutableRefObject<Record<string, boolean>>;
  reflectLastAtRef: React.MutableRefObject<Record<string, number>>;
  reflectDayRef: React.MutableRefObject<{ day: string; count: number }>;
  postGroup: (sid: string, from: string, content: string, meta?: string, to?: string) => void;
};

export function createBackgroundTasks(deps: BgDeps) {
  const {
    getSession, getAgent, updateSessionSummary, setSessionSummary,
    summaryBufferRef, summaryTimerRef, summaryBusyRef,
    reflectBusyRef, reflectLastAtRef, reflectDayRef, postGroup
  } = deps;

  const summaryKeyOf = (sessionId: string, agentId: string) => `${sessionId}::${agentId}`;

  const fallbackAppendSummary = (sessionId: string, agentId: string, text: string) => {
    const clean = (text || "").replace(/\s+/g, " ").trim();
    if (clean) updateSessionSummary(sessionId, agentId, clean.slice(-1200));
  };

  const compactSummary = async (sessionId: string, agentId: string, extraText?: string) => {
    const key = summaryKeyOf(sessionId, agentId);
    const timer = summaryTimerRef.current[key];
    if (timer) { window.clearTimeout(timer); delete summaryTimerRef.current[key]; }
    if (summaryBusyRef.current[key]) return;
    const buffered = [String(extraText || "").trim(), (summaryBufferRef.current[key] || "").trim()]
      .filter(Boolean).join("\n").trim();
    if (buffered.length < SUMMARY_MIN_CHARS) return;
    const agent = getAgent(agentId);
    if (!agent) return;
    const previous = ((((getSession(sessionId) || {}).summaries || {})[agentId]) || "").trim();
    const keys = splitKeys(agent.apiKey);
    if (!keys.length) {
      fallbackAppendSummary(sessionId, agentId, buffered);
      summaryBufferRef.current[key] = "";
      return;
    }
    registerKeys(agent.id, agent.baseUrl, keys);
    const messages = [
      { role: "system", content: SUMMARY_PROMPT },
      { role: "user", content: `【已有摘要】\n${previous || "（无）"}\n\n【新增过程】\n${buffered.slice(-SUMMARY_INPUT_LIMIT)}` },
    ];
    const reserved = estimateTokens(JSON.stringify(messages)) + 256;
    const picked = pickKey(agent.id, agent.baseUrl, reserved, defaultTpmBudget(agent.baseUrl, agent.id));
    if (!picked || picked.waitMs > 0) {
      if (extraText) fallbackAppendSummary(sessionId, agentId, buffered);
      return;
    }
    summaryBusyRef.current[key] = true;
    summaryBufferRef.current[key] = "";
    let model = String(agent.model || "");
    try {
      const override = String(localStorage.getItem("ctf.summaryModel") || "").trim();
      if (override) model = override;
    } catch {}
    try {
      const result = await invoke<{ content?: string; usage?: { total_tokens?: number } | null }>("summarize_text", {
        agentId: agent.id,
        sessionId,
        apiKey: picked.key,
        baseUrl: agent.baseUrl,
        model,
        messages,
        maxTokens: 512,
      });
      const text = String(result?.content || "").replace(/\s+/g, " ").trim();
      if (text) setSessionSummary(sessionId, agentId, text.slice(0, SUMMARY_OUTPUT_LIMIT));
      else fallbackAppendSummary(sessionId, agentId, buffered);
      const used = Number(result?.usage?.total_tokens || 0);
      if (used > 0) adjustTokens(agent.id, agent.baseUrl, picked.key, reserved, used);
      else releaseTokens(agent.id, agent.baseUrl, picked.key, reserved);
    } catch {
      releaseTokens(agent.id, agent.baseUrl, picked.key, reserved);
      fallbackAppendSummary(sessionId, agentId, buffered);
    } finally {
      summaryBusyRef.current[key] = false;
      if ((summaryBufferRef.current[key] || "").trim().length >= SUMMARY_MIN_CHARS) scheduleSummary(sessionId, agentId);
    }
  };

  const scheduleSummary = (sessionId: string, agentId: string) => {
    const key = summaryKeyOf(sessionId, agentId);
    if (summaryTimerRef.current[key]) return;
    const size = (summaryBufferRef.current[key] || "").trim().length;
    if (size < SUMMARY_MIN_CHARS) return;
    const delay = size >= SUMMARY_FLUSH_CHARS ? 400 : SUMMARY_DEBOUNCE_MS;
    summaryTimerRef.current[key] = window.setTimeout(() => {
      delete summaryTimerRef.current[key];
      void compactSummary(sessionId, agentId);
    }, delay);
  };

  const feedSummary = (sessionId: string, agentId: string, text: string) => {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return;
    const key = summaryKeyOf(sessionId, agentId);
    const merged = `${summaryBufferRef.current[key] || ""}${clean.slice(0, 800)}\n`;
    summaryBufferRef.current[key] = merged.length > 6000 ? merged.slice(-6000) : merged;
    scheduleSummary(sessionId, agentId);
  };

  const reflectEnabled = () => {
    try { return localStorage.getItem("ctf.reflect") !== "0"; } catch { return true; }
  };
  const reflectCooldownMs = () => {
    try {
      const n = Number(localStorage.getItem("ctf.reflectCooldownMs"));
      if (Number.isFinite(n) && n >= 5000) return n;
    } catch {}
    return REFLECT_DEFAULT_COOLDOWN_MS;
  };
  const reflectDailyBudget = () => {
    const today = new Date().toISOString().slice(0, 10);
    if (reflectDayRef.current.day !== today) reflectDayRef.current = { day: today, count: 0 };
    if (reflectDayRef.current.count >= REFLECT_DAILY_CAP) return false;
    reflectDayRef.current.count += 1;
    return true;
  };

  const buildReflectionTranscript = (sessionId: string, agentId: string, outcome: string, trigger: string, report?: string) => {
    const session = getSession(sessionId); const agent = getAgent(agentId);
    if (!session || !agent) return "";
    const tasks = (session.tasks || []).filter((t: any) => t.assignee === agentId || t.status === "in_progress").slice(0, 3);
    const taskText = tasks.map((t: any) => `- [${t.status}] ${String(t.title || "").slice(0, 80)} // ${String(t.notes || "").slice(0, 120)}`).join("\n");
    const attempts = (session.attempts || []).filter((a: any) => a.agentId === agentId).slice(0, 8)
      .map((a: any) => `- ${a.ok ? "OK" : "FAIL"} exit=${a.exitCode ?? "?"} cmd=${String(a.command || "").slice(0, 160)} :: ${String(a.output || "").replace(/\s+/g, " ").slice(-180)}`).join("\n");
    const clues = (session.clues || []).slice(0, 8)
      .map((c: any) => `- ${String(c.title || "").slice(0, 50)}: ${String(c.detail || "").slice(0, 140)}`).join("\n");
    const chats = (session.chats[agentId] || []).filter((m: any) => m.kind !== "tool" && String(m.content || "").trim()).slice(-8)
      .map((m: any) => `${m.role}: ${String(m.content).replace(/\s+/g, " ").slice(0, 300)}`).join("\n");
    const body = [
      `Agent: ${agent.name} (${agent.role})`,
      `结果: ${outcome} / 触发: ${trigger}`,
      report ? `最终汇报: ${String(report).slice(0, 600)}` : "",
      taskText ? `【任务】\n${taskText}` : "",
      attempts ? `【作战台账】\n${attempts}` : "",
      clues ? `【情报】\n${clues}` : "",
      chats ? `【最近对话】\n${chats}` : "",
    ].filter(Boolean).join("\n\n");
    return body.length > 6000 ? body.slice(0, 3000) + "\n...[中间省略]...\n" + body.slice(-3000) : body;
  };

  const reflectOnOutcome = async (sessionId: string, agentId: string, outcome: "success" | "failed", trigger: string, report?: string) => {
    if (!reflectEnabled()) return;
    const key = summaryKeyOf(sessionId, agentId);
    if (reflectBusyRef.current[key]) return;
    const now = Date.now();
    if (now - (reflectLastAtRef.current[key] || 0) < reflectCooldownMs()) return;
    const agent = getAgent(agentId);
    if (!agent) return;
    const transcript = buildReflectionTranscript(sessionId, agentId, outcome, trigger, report);
    if (transcript.length < REFLECT_MIN_TRANSCRIPT) return;
    const keys = splitKeys(agent.apiKey);
    if (!keys.length) return;
    registerKeys(agent.id, agent.baseUrl, keys);
    const messages = [
      { role: "system", content: REFLECT_PROMPT },
      { role: "user", content: `结果: ${outcome}\n触发: ${trigger}\n\n${transcript}` },
    ];
    const reserved = estimateTokens(JSON.stringify(messages)) + 320;
    const picked = pickKey(agent.id, agent.baseUrl, reserved, defaultTpmBudget(agent.baseUrl, agent.id));
    if (!picked || picked.waitMs > 0) return;
    if (!reflectDailyBudget()) { releaseTokens(agent.id, agent.baseUrl, picked.key, reserved); return; }
    reflectBusyRef.current[key] = true;
    reflectLastAtRef.current[key] = now;
    let model = String(agent.model || "");
    try {
      const override = String(localStorage.getItem("ctf.summaryModel") || "").trim();
      if (override) model = override;
    } catch {}
    try {
      const result = await invoke<{ content?: string; usage?: { total_tokens?: number } | null }>("summarize_text", {
        agentId: agent.id, sessionId, apiKey: picked.key, baseUrl: agent.baseUrl, model, messages, maxTokens: REFLECT_MAX_TOKENS,
      });
      const items = extractLessons(String(result?.content || ""));
      if (items.length) {
        const merged = await recordLessons(items);
        postGroup(sessionId, "system", `🧠 已从本次复盘沉淀 ${items.length} 条经验（经验库累计 ${merged.length} 条），下次类似场景自动参考。`, "notice");
        // 可复用经验自动升格到可检索 KB（供 search_kb 主动检索）
        for (const l of merged.slice(-items.length)) {
          if (l && l.category !== "误区" && String(l.reusablePattern || "").trim()) {
            void invoke("promote_lesson_to_kb", {
              item: { id: l.id, cat: l.category, desc: `[lesson] ${l.lesson}`, when: l.whenToUse || l.reusablePattern || "" },
            }).catch(() => {});
          }
        }
      }
      const used = Number(result?.usage?.total_tokens || 0);
      if (used > 0) adjustTokens(agent.id, agent.baseUrl, picked.key, reserved, used);
      else releaseTokens(agent.id, agent.baseUrl, picked.key, reserved);
    } catch {
      releaseTokens(agent.id, agent.baseUrl, picked.key, reserved);
    } finally {
      reflectBusyRef.current[key] = false;
    }
  };

  return { compactSummary, feedSummary, reflectOnOutcome };
}
