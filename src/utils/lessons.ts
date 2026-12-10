// 跨会话经验库：复盘产出 -> 清洗去重 -> 加密落盘 -> 按关键词检索注入。
// 经验是只读参考，不允许绕过现场验证。

import { invoke } from "@tauri-apps/api/core";
import { nowId } from "./id";

export type Lesson = {
  id: string;
  createdAt: number;
  category: string;
  lesson: string;
  whenToUse?: string;
  reusablePattern?: string;
};

const STORE_KEY = "ctf.lessons";
const MAX_LESSONS = 300;
const MAX_LESSON_CHARS = 240;

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "then", "than", "you", "are",
  "not", "use", "run", "can", "will", "was", "were", "have", "has", "but", "all",
  "any", "how", "what", "when", "where", "which", "into", "out", "get", "set",
]);

let cache: Lesson[] | null = null;
let loading: Promise<Lesson[]> | null = null;

const asString = (v: any) => (typeof v === "string" ? v : "");

/** 经验落盘前脱敏：flag / 32 位 hex / IPv4 / 口令与 Key。 */
export function scrubSecrets(raw: string): string {
  let text = String(raw || "");
  text = text.replace(/flag\{[^}]*\}/gi, "<redacted>");
  text = text.replace(/\b[0-9a-f]{32}\b/gi, "<redacted>");
  text = text.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<host>");
  text = text.replace(/(password|passwd|pwd|token|secret|api[_-]?key)\s*[:=]\s*\S+/gi, "$1=<redacted>");
  return text.replace(/\s+/g, " ").trim();
}

function normalizeLesson(l: any): Lesson | null {
  const lesson = scrubSecrets(asString(l?.lesson)).slice(0, MAX_LESSON_CHARS);
  if (lesson.length < 6) return null;
  const category = scrubSecrets(asString(l?.category)).slice(0, 24) || "通用";
  const whenToUse = scrubSecrets(asString(l?.whenToUse ?? l?.when_to_use)).slice(0, 120);
  const pattern = scrubSecrets(asString(l?.reusablePattern ?? l?.reusable_pattern)).slice(0, 160);
  const created = Number(l?.createdAt);
  return {
    id: asString(l?.id) || nowId("lesson"),
    createdAt: Number.isFinite(created) && created > 0 ? created : Date.now(),
    category,
    lesson,
    whenToUse: whenToUse || undefined,
    reusablePattern: pattern || undefined,
  };
}

function dedupeKey(l: Lesson): string {
  const norm = (s: string) => s.toLowerCase().replace(/[\s\p{P}]+/gu, "");
  return `${norm(l.lesson)}::${norm(l.reusablePattern || "")}`;
}

/** 合并去重并保留最近 300 条。 */
export function mergeLessons(existing: Lesson[], incoming: any[]): Lesson[] {
  const byKey = new Map<string, Lesson>();
  for (const item of existing) {
    const n = normalizeLesson(item);
    if (n) byKey.set(dedupeKey(n), n);
  }
  for (const item of incoming) {
    const n = normalizeLesson(item);
    if (!n) continue;
    const key = dedupeKey(n);
    const old = byKey.get(key);
    byKey.set(key, old ? { ...old, ...n, id: old.id, createdAt: Math.max(old.createdAt, n.createdAt) } : n);
  }
  return Array.from(byKey.values()).sort((a, b) => a.createdAt - b.createdAt).slice(-MAX_LESSONS);
}

function parseStore(text: string | null | undefined): Lesson[] {
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.lessons) ? parsed.lessons : []);
    return mergeLessons([], list);
  } catch {
    return [];
  }
}

export function getLessonsSync(): Lesson[] {
  return cache || [];
}

export async function ensureLessonsLoaded(): Promise<Lesson[]> {
  if (cache) return cache;
  if (loading) return loading;
  loading = (async () => {
    let text: string | null = null;
    try {
      if ((window as any).__TAURI_INTERNALS__) text = await invoke<string | null>("load_lessons");
      else text = localStorage.getItem(STORE_KEY);
    } catch {
      text = null;
    }
    const next = parseStore(text);
    cache = next;
    return next;
  })();
  try {
    return await loading;
  } finally {
    loading = null;
  }
}

async function persistLessons(list: Lesson[]): Promise<void> {
  const payload = JSON.stringify({ v: 1, lessons: list });
  try {
    if ((window as any).__TAURI_INTERNALS__) await invoke("save_lessons", { content: payload });
    else localStorage.setItem(STORE_KEY, payload);
  } catch (e) {
    console.warn("经验库保存失败", e);
  }
}

export async function recordLessons(incoming: any[]): Promise<Lesson[]> {
  const base = await ensureLessonsLoaded();
  const merged = mergeLessons(base, incoming);
  cache = merged;
  await persistLessons(merged);
  return merged;
}

/** 关键词：英文词 + 中文二元组；用于经验检索，不做 NLP。 */
export function extractKeywords(text: string, limit = 24): string[] {
  const raw = String(text || "").toLowerCase();
  const out: string[] = [];
  const push = (w: string) => {
    if (w.length >= 2 && !STOPWORDS.has(w) && !out.includes(w)) out.push(w);
  };
  for (const m of raw.matchAll(/[a-z][a-z0-9_.\/-]{2,}/g)) push(m[0]);
  const cjk = raw.replace(/[^\u4e00-\u9fff]+/g, " ").trim();
  for (const seg of cjk.split(/\s+/).filter(Boolean)) {
    if (seg.length <= 4) push(seg);
    for (let i = 0; i + 1 < seg.length; i++) push(seg.slice(i, i + 2));
  }
  return out.slice(0, limit);
}

/** 命中打分 + 30 天时间衰减；0/1 分不注入，避免“看似相关”的噪声。 */
// hay 派生缓存：WeakMap 不落盘、不污染 Lesson 类型，merge 重建对象时自动失效。
const hayCache = new WeakMap<Lesson, string>();
const getHay = (l: Lesson): string => {
  let h = hayCache.get(l);
  if (h === undefined) {
    h = `${l.category}\n${l.lesson}\n${l.whenToUse || ""}\n${l.reusablePattern || ""}`.toLowerCase();
    hayCache.set(l, h);
  }
  return h;
};

export function matchLessons(all: Lesson[], keywords: string[], limit = 5): Lesson[] {
  if (!all.length || !keywords.length) return [];
  const now = Date.now();
  const scored = all
    .map((l) => {
      const hay = getHay(l);
      let score = 0;
      for (const k of keywords) {
        if (hay.includes(k)) score += k.length >= 4 ? 2 : 1;
      }
      score += now - l.createdAt <= 30 * 86400000 ? 1 : 0;
      return { l, score };
    })
    .filter((x) => x.score >= 2);
  scored.sort((a, b) => b.score - a.score || b.l.createdAt - a.l.createdAt);
  return scored.slice(0, limit).map((x) => x.l);
}

/** 拼给 system 的经验片段，总长受限，避免挤占历史窗口。 */
export function formatLessonsForPrompt(list: Lesson[], maxChars = 600): string {
  let out = "";
  for (const l of list) {
    const when = l.whenToUse ? `（适用：${l.whenToUse}）` : "";
    const pat = l.reusablePattern ? `｜模式：${l.reusablePattern}` : "";
    const line = `- [${l.category}] ${l.lesson}${when}${pat}`;
    if (out.length + line.length + 1 > maxChars) break;
    out += (out ? "\n" : "") + line;
  }
  return out;
}

/** 从模型回复里抽取 lessons / mistakes_to_avoid；解析失败返回空数组（静默失败）。 */
export function extractLessons(raw: string): any[] {
  const text = String(raw || "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "");
  const tryParse = (s: string) => {
    try {
      const v = JSON.parse(s);
      return v && typeof v === "object" ? v : null;
    } catch {
      return null;
    }
  };
  let obj = tryParse(text);
  if (!obj) {
    const a = text.indexOf("{");
    const b = text.lastIndexOf("}");
    if (a >= 0 && b > a) obj = tryParse(text.slice(a, b + 1));
  }
  if (!obj) return [];
  const out: any[] = Array.isArray(obj.lessons) ? obj.lessons.slice(0, 6) : [];
  const mistakes = Array.isArray(obj.mistakes_to_avoid) ? obj.mistakes_to_avoid : [];
  for (const m of mistakes) {
    if (typeof m === "string" && m.trim()) out.push({ category: "误区", lesson: `避免：${m}` });
  }
  return out.slice(0, 8);
}
