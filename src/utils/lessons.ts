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

// 与 search_kb.rs SYNONYM_GROUPS 保持一致；命中任一组时 doc 侧同组词命中加 3 分。
const SYNONYM_GROUPS: string[][] = [
  ["smb", "smbclient", "netbios", "445", "139", "cifs"],
  ["rdp", "3389", "mstsc"],
  ["ssh", "22", "openssh", "sshd"],
  ["http", "80", "web"],
  ["https", "443", "tls", "ssl"],
  ["ftp", "21", "vsftpd"],
  ["mysql", "3306"],
  ["postgres", "pgsql", "5432"],
  ["redis", "6379"],
  ["ldap", "389", "636"],
  ["dns", "53", "bind"],
  ["telnet", "23"],
  ["sqli", "sql注入", "sql-injection"],
  ["xss", "跨站", "cross-site"],
  ["lfi", "文件包含", "file-inclusion"],
  ["rce", "远程代码", "remote-code"],
  ["ssrf"],
  ["brute", "bruteforce", "暴力破解"],
  ["privesc", "privilege-escalation", "提权"],
  ["reverse-shell", "revshell", "反弹shell"],
];

const COMMON_PORTS = new Set([
  "21","22","23","25","53","80","110","135","139","143","443","445","993","995",
  "1433","1521","3306","3389","5432","5900","6379","8080","8443","8888","9200","27017",
]);
const COMMON_TOOLS = [
  "nmap","gobuster","dirb","ffuf","nikto","sqlmap","hydra","john","hashcat",
  "msfconsole","msfvenom","smbclient","crackmapexec","impacket","bloodhound",
  "wireshark","tcpdump","gdb","radare2","ghidra","binwalk","exiftool","steghide","zsteg",
];
const COMMON_EXTS = new Set([
  "pcap","pcapng","zip","tar","gz","pem","key","kdbx","dump","sql","log",
]);

type PreciseSignals = { cves: string[]; ports: string[]; tools: string[]; exts: string[] };

function wordContains(hay: string, needle: string): boolean {
  let i = 0;
  while ((i = hay.indexOf(needle, i)) >= 0) {
    const b = i === 0 || !/[A-Za-z0-9]/.test(hay[i - 1]);
    const a = i + needle.length === hay.length || !/[A-Za-z0-9]/.test(hay[i + needle.length]);
    if (b && a) return true;
    i += 1;
  }
  return false;
}

function extractPreciseSignals(q: string): PreciseSignals {
  const lower = String(q || "").toLowerCase();
  const cves: string[] = [];
  for (const m of lower.matchAll(/cve-\d{4}-\d{4,7}/g)) if (!cves.includes(m[0])) cves.push(m[0]);
  const ports: string[] = [];
  for (const m of lower.matchAll(/\b\d{2,5}\b/g)) {
    if (COMMON_PORTS.has(m[0]) && !ports.includes(m[0])) ports.push(m[0]);
  }
  const tools = COMMON_TOOLS.filter((t) => wordContains(lower, t));
  const exts: string[] = [];
  for (const m of lower.matchAll(/\.([a-z0-9]{2,8})/g)) {
    if (COMMON_EXTS.has(m[1]) && !exts.includes(m[1])) exts.push(m[1]);
  }
  return { cves, ports, tools, exts };
}

function preciseBonus(hay: string, s: PreciseSignals): number {
  // L2 fix: lowercase 兜底
  const h = hay.toLowerCase();
  let b = 0;
  for (const cve of s.cves) if (h.includes(cve)) b += 20;
  for (const p of s.ports) if (wordContains(h, p)) b += 8;
  for (const t of s.tools) if (wordContains(h, t)) b += 8;
  for (const e of s.exts) if (h.includes("." + e)) b += 3;
  return b;
}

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

const PENDING_KEY = "ctf.lessons.pending";

/** 不直接落盘：写入待确认区，返回合并后的 pending 列表（供 UI 弹窗审核）。 */
export async function stageLessons(incoming: any[]): Promise<Lesson[]> {
  let pendingRaw: string | null = null;
  try { pendingRaw = localStorage.getItem(PENDING_KEY); } catch {}
  const pending: Lesson[] = pendingRaw ? JSON.parse(pendingRaw) : [];
  const merged = mergeLessons(pending, incoming);
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(merged)); } catch {}
  return merged;
}

/** 人工确认后调用：合并进正式库并落盘，同时记录安全事件。 */
export async function confirmPendingLessons(approvedIds: string[]): Promise<Lesson[]> {
  let pendingRaw: string | null = null;
  try { pendingRaw = localStorage.getItem(PENDING_KEY); } catch {}
  if (!pendingRaw) return getLessonsSync();
  const pending: Lesson[] = JSON.parse(pendingRaw);
  const approved = pending.filter((l) => approvedIds.includes(l.id));
  const base = await ensureLessonsLoaded();
  const merged = mergeLessons(base, approved);
  cache = merged;
  await persistLessons(merged);
  const remaining = pending.filter((l) => !approvedIds.includes(l.id));
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(remaining)); } catch {}
  try {
    if ((window as any).__TAURI_INTERNALS__) {
      await invoke("log_security_event", {
        kind: "lesson_approved",
        payload: JSON.stringify(approved.map((l) => ({ id: l.id, lesson: l.lesson }))),
      });
    }
  } catch {}
  return merged;
}

export function loadPendingLessons(): Lesson[] {
  try {
    const raw = localStorage.getItem(PENDING_KEY);
    return raw ? JSON.parse(raw) : [];
  } catch { return []; }
}

export function rejectPendingLessons(ids: string[]): Lesson[] {
  const pending = loadPendingLessons();
  const remaining = pending.filter((l) => !ids.includes(l.id));
  try { localStorage.setItem(PENDING_KEY, JSON.stringify(remaining)); } catch {}
  return remaining;
}

/** @deprecated 兼容旧调用：不再直接落盘，自动转入待确认区。 */
export async function recordLessons(incoming: any[]): Promise<Lesson[]> {
  await stageLessons(incoming);
  return getLessonsSync();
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

function computeIdf(all: Lesson[], keywords: string[]): Map<string, number> {
  const n = Math.max(all.length, 1);
  const m = new Map<string, number>();
  for (const k of keywords) {
    if (m.has(k)) continue;
    const df = all.filter((l) => getHay(l).includes(k)).length;
    m.set(k, Math.log(n / (df + 1)) + 1);
  }
  return m;
}

function synonymBonus(hay: string, keywords: string[]): number {
  let bonus = 0;
  for (const g of SYNONYM_GROUPS) {
    if (!g.some((s) => keywords.includes(s))) continue;
    if (g.some((s) => hay.includes(s))) bonus += 3;
  }
  return bonus;
}

export function matchLessons(all: Lesson[], keywords: string[], limit = 5, rawQuery?: string): Lesson[] {
  if (!all.length || !keywords.length) return [];
  const now = Date.now();
  const idf = computeIdf(all, keywords);
  const signals = extractPreciseSignals(rawQuery ?? keywords.join(" "));
  const scored = all
    .map((l) => {
      const hay = getHay(l);
      let score = 0;
      for (const k of keywords) {
        if (hay.includes(k)) {
          const w = k.length >= 4 ? 2 : 1;
          score += w * (idf.get(k) ?? 1);
        }
      }
      score += synonymBonus(hay, keywords);
      score += preciseBonus(hay, signals);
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


// ==================== 第 3 档：向量检索（Hybrid RRF） ====================
// 默认关闭（localStorage: ctf.embed_enabled=1 才启用）；embedFn 由调用方注入，
// 失败/超时/条目不足一律降级回 matchLessons（第 1+2 档）。

const EMBED_STORE_KEY = "ctf.lesson_embeddings";
const EMBED_ENABLED_KEY = "ctf.embed_enabled";
const MIN_LESSONS_FOR_SEMANTIC = 50;
const RRF_K = 60;

export type EmbedFn = (texts: string[]) => Promise<Float32Array[]>;

type EmbedRecord = { id: string; contentHash: string; vecB64: string };
type EmbedStore = { v: 2; model: string; dim: number; items: EmbedRecord[] };

function contentHash(l: Lesson): string {
  const s = `${l.category}\n${l.lesson}\n${l.whenToUse || ""}\n${l.reusablePattern || ""}`;
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(16).padStart(8, "0");
}

function f32ToB64(vec: Float32Array): string {
  const bytes = new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  if (typeof btoa === "function") return btoa(bin);
  return (globalThis as any).Buffer.from(bin, "binary").toString("base64");
}

function b64ToF32(b64: string): Float32Array {
  let bin: string;
  if (typeof atob === "function") bin = atob(b64);
  else bin = (globalThis as any).Buffer.from(b64, "base64").toString("binary");
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Float32Array(bytes.buffer);
}

function cosine(a: Float32Array, b: Float32Array): number {
  let dot = 0, na = 0, nb = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) { dot += a[i]*b[i]; na += a[i]*a[i]; nb += b[i]*b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) + 1e-8);
}

async function loadEmbedStore(): Promise<EmbedStore | null> {
  let text: string | null = null;
  try {
    if ((window as any).__TAURI_INTERNALS__) text = await invoke<string | null>("load_lesson_embeddings");
    else text = localStorage.getItem(EMBED_STORE_KEY);
  } catch { return null; }
  if (!text) return null;
  try {
    const s = JSON.parse(text) as EmbedStore;
    return s && s.v === 2 && Array.isArray(s.items) ? s : null;
  } catch { return null; }
}

async function saveEmbedStore(s: EmbedStore): Promise<void> {
  const text = JSON.stringify(s);
  try {
    if ((window as any).__TAURI_INTERNALS__) await invoke("save_lesson_embeddings", { content: text });
    else localStorage.setItem(EMBED_STORE_KEY, text);
  } catch (e) { console.warn("embed store 保存失败", e); }
}

/** 启用/关闭向量检索（UI 开关调用；开启前应弹隐私告知）。 */
export function setEmbedEnabled(on: boolean): void {
  try { localStorage.setItem(EMBED_ENABLED_KEY, on ? "1" : "0"); } catch {}
}
export function isEmbedEnabled(): boolean {
  try { return localStorage.getItem(EMBED_ENABLED_KEY) === "1"; } catch { return false; }
}

/** 增量重建/更新 embedding 索引；模型变更/条目不足时自动跳过或清空。 */
export async function rebuildLessonEmbeddings(opts: {
  lessons: Lesson[]; model: string; embedFn: EmbedFn; timeoutMs?: number;
}): Promise<{ built: number; reused: number; skipped: boolean }> {
  const { lessons, model, embedFn, timeoutMs = 15000 } = opts;
  if (lessons.length < MIN_LESSONS_FOR_SEMANTIC) {
    return { built: 0, reused: 0, skipped: true };
  }
  const old = await loadEmbedStore();
  const reuse = new Map<string, EmbedRecord>();
  if (old && old.model === model && old.v === 2) {
    for (const r of old.items) reuse.set(r.id, r);
  }
  const need: Lesson[] = [];
  const keep: EmbedRecord[] = [];
  for (const l of lessons) {
    const h = contentHash(l);
    const r = reuse.get(l.id);
    if (r && r.contentHash === h) keep.push(r);
    else need.push(l);
  }
  if (!need.length) return { built: 0, reused: keep.length, skipped: false };

  const texts = need.map((l) => `${l.category}\n${l.lesson}\n${l.whenToUse || ""}\n${l.reusablePattern || ""}`);
  const race = Promise.race([
    embedFn(texts),
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error("embedding timeout")), timeoutMs)),
  ]);
  const vecs = await race;
  if (vecs.length !== need.length) throw new Error("embedding 数量不匹配");
  const dim = vecs[0]?.length ?? 0;
  if (!dim) throw new Error("embedding 维度为 0");
  for (let i = 0; i < need.length; i++) {
    keep.push({ id: need[i].id, contentHash: contentHash(need[i]), vecB64: f32ToB64(vecs[i]) });
  }
  await saveEmbedStore({ v: 2, model, dim, items: keep });
  return { built: need.length, reused: keep.length - need.length, skipped: false };
}

/** 混合检索：关键词 topN + 向量 topN 用 RRF 融合；任何失败降级 matchLessons。 */
export async function matchLessonsHybrid(
  all: Lesson[],
  keywords: string[],
  rawQuery: string,
  limit = 5,
  opts?: { embedFn?: EmbedFn; model?: string; timeoutMs?: number },
): Promise<Lesson[]> {
  const fallback = () => matchLessons(all, keywords, limit, rawQuery);
  if (!isEmbedEnabled() || !opts?.embedFn || !opts?.model) return fallback();
  if (all.length < MIN_LESSONS_FOR_SEMANTIC) return fallback();
  try {
    const store = await loadEmbedStore();
    if (!store || store.model !== opts.model) return fallback();

    const kwTop = matchLessons(all, keywords, Math.max(limit * 3, 15), rawQuery);
    const timeoutMs = opts.timeoutMs ?? 5000;
    const qvecs = await Promise.race([
      opts.embedFn([rawQuery]),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("query embed timeout")), timeoutMs)),
    ]);
    const qvec = qvecs[0];
    if (!qvec?.length) return fallback();

    const vecScores: { id: string; score: number }[] = [];
    for (const r of store.items) {
      vecScores.push({ id: r.id, score: cosine(qvec, b64ToF32(r.vecB64)) });
    }
    vecScores.sort((a, b) => b.score - a.score);
    const vecTopIds = vecScores.slice(0, Math.max(limit * 3, 15)).map((x) => x.id);

    const rrf = new Map<string, number>();
    const add = (id: string, rank: number) => rrf.set(id, (rrf.get(id) ?? 0) + 1 / (RRF_K + rank + 1));
    kwTop.forEach((l, i) => add(l.id, i));
    vecTopIds.forEach((id, i) => add(id, i));

    const byId = new Map(all.map((l) => [l.id, l]));
    return Array.from(rrf.entries())
      .filter(([id]) => byId.has(id))
      .sort((a, b) => b[1] - a[1])
      .slice(0, limit)
      .map(([id]) => byId.get(id)!);
  } catch (e) {
    console.warn("向量检索失败，降级关键词", e);
    return fallback();
  }
}
