// 每个 Agent 独立的多 Key 池：轮转 + 429 精确退避 + 近似 TPM 预算。
// 关键点：池按 agentId + baseUrl 隔离，不同 Agent 的 Key 绝不会互相混用。

import { providerForBaseUrl } from "./providers";

export type ApiKeyEntry = {
  key: string;
  cooldownUntil: number;
  tokensThisMinute: number;
  windowStart: number;
  /** 供应商返回的剩余 TPM（若已知）。 */
  remainingTokens?: number;
  /** 供应商剩余额度重置时间（epoch ms，若已知）。 */
  resetAt?: number;
  /** 供应商剩余 RPM（若已知）。undefined = 网关未返回，不参与限流。 */
  remainingRequests?: number;
  /** RPM 重置时间（epoch ms），与 resetAt 独立。 */
  requestResetAt?: number;
};

type Pool = {
  agentId: string;
  baseUrl: string;
  entries: ApiKeyEntry[];
  // 上一次实际预留的 token 数，用于 UI 倒计时按相近体积估算
  lastRequestTokens: number;
  // 从 x-ratelimit-limit-tokens 学到的真实 TPM 上限
  limitTokens?: number;
  // 从 x-ratelimit-limit-requests 学到的 RPM 上限（仅诊断）
  limitRequests?: number;
};

const pools: Record<string, Pool> = {};

// 429 没给精确时间时的兜底冷却
export const RATE_LIMIT_FALLBACK_MS = 20000;

function normalizeBaseUrl(baseUrl: string) {
  return String(baseUrl || "").trim().replace(/\/+$/, "").toLowerCase();
}

function scopeId(agentId: string, baseUrl: string) {
  return `${agentId}::${normalizeBaseUrl(baseUrl)}`;
}

/** 支持换行 / 逗号 / 分号分隔多个 Key。 */
export function splitKeys(raw: string): string[] {
  return String(raw || "")
    .split(/[\n,;]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** 每分钟 token 预算：优先用响应头学到的真实上限，否则按 Base URL 估算。 */
export function defaultTpmBudget(baseUrl: string, agentId?: string): number {
  if (agentId) {
    const pool = pools[scopeId(agentId, baseUrl)];
    if (pool?.limitTokens && pool.limitTokens > 0) return pool.limitTokens;
  }
  return providerForBaseUrl(baseUrl).tpmBudget;
}

/** 学习响应头里的真实 TPM 上限与剩余额度，供后续准入判断。 */
export async function learnRateLimit(
  agentId: string,
  baseUrl: string,
  keyIdHash: string,
  limitTokens?: number | null,
  remainingTokens?: number | null,
  resetMs?: number | null,
  limitRequests?: number | null,
  remainingRequests?: number | null,
  resetReqMs?: number | null,
) {
  const pool = pools[scopeId(agentId, baseUrl)];
  if (!pool) return;
  if (typeof limitTokens === "number" && limitTokens > 0) pool.limitTokens = limitTokens;
  if (typeof limitRequests === "number" && limitRequests > 0) pool.limitRequests = limitRequests;
  let entry: (typeof pool.entries)[number] | null = null;
  for (const e of pool.entries) {
    if ((await keyId(e.key)) === keyIdHash) { entry = e; break; }
  }
  if (!entry) return;
  if (typeof remainingTokens === "number") entry.remainingTokens = Math.max(0, remainingTokens);
  if (typeof remainingRequests === "number") entry.remainingRequests = Math.max(0, remainingRequests);
  if (typeof resetMs === "number") entry.resetAt = Date.now() + Math.max(0, resetMs);
  if (typeof resetReqMs === "number") entry.requestResetAt = Date.now() + Math.max(0, resetReqMs);
}

/**
 * 注册/更新某个 Agent 的 Key 列表。
 * 会移除已经从输入框删掉的 Key，避免旧 Key 一直被轮转。
 */
export function registerKeys(agentId: string, baseUrl: string, keys: string[]): number {
  const id = scopeId(agentId, baseUrl);
  const wanted = Array.from(new Set(keys.map((k) => k.trim()).filter(Boolean)));
  const previous = pools[id];
  const existing = previous?.entries || [];
  const byKey = new Map(existing.map((e) => [e.key, e]));
  const entries: ApiKeyEntry[] = wanted.map((key) => {
    const entry = byKey.get(key);
    return entry || { key, cooldownUntil: 0, tokensThisMinute: 0, windowStart: Date.now() };
  });
  pools[id] = {
    agentId,
    baseUrl,
    entries,
    lastRequestTokens: previous?.lastRequestTokens || 0,
  };
  return entries.length;
}

/**
 * 粗略估算 token：中日韩字符按 1 token，其余按约 3.5 字符/token。
 * 比 length / 2.5 更接近中英混合 prompt 的真实体积。
 */
export function estimateTokens(text: string): number {
  const s = String(text || "");
  if (!s) return 0;
  const cjk = (s.match(/[\u3400-\u4dbf\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  return Math.ceil(cjk + (s.length - cjk) / 3.5);
}

/**
 * 从 429 文本里解析精确等待时间，例如：
 * "Please try again in 19.63s" / "retry-after: 30" / "in 2m".
 */
export function parseRetryAfterMs(errText: string): number | null {
  const s = String(errText || "");
  const patterns = [
    /try again in\s*([\d.]+)\s*(ms|s|secs?|seconds?|m|mins?|minutes?)?/i,
    /retry[-\s]?after[:\s=]*([\d.]+)\s*(ms|s|secs?|seconds?|m|mins?|minutes?)?/i,
    /(?:in|after)\s*([\d.]+)\s*(ms|s|secs?|seconds?|m|mins?|minutes?)\b/i,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (!m) continue;
    const value = parseFloat(m[1]);
    if (!Number.isFinite(value)) continue;
    const unit = String(m[2] || "s").toLowerCase();
    let ms: number;
    if (unit.startsWith("ms")) ms = value;
    else if (unit.startsWith("m")) ms = value * 60000;
    else ms = value * 1000;
    return Math.max(0, Math.ceil(ms) + 500);
  }
  return null;
}

/**
 * 取一个可用 Key。
 * - 优先选本分钟用量最少、且未冷却的 Key。
 * - 都不可用时返回最早可用的 Key + 需要等待的毫秒数。
 * - estimatedTokens 超过预算时不会永久阻塞：会用当前用量最少的 Key。
 */
export function pickKey(
  agentId: string,
  baseUrl: string,
  estimatedTokens: number,
  tpmBudget = defaultTpmBudget(baseUrl, agentId),
): { key: string; waitMs: number } | null {
  const pool = pools[scopeId(agentId, baseUrl)];
  if (!pool || pool.entries.length === 0) return null;

  const now = Date.now();
  for (const e of pool.entries) {
    if (now - e.windowStart >= 60000) {
      e.windowStart = now;
      e.tokensThisMinute = 0;
      e.remainingTokens = undefined;
      e.resetAt = undefined;
    }
  }

  const requestCost = Math.max(0, Math.ceil(estimatedTokens));
  const budget = pool.limitTokens || tpmBudget;
  const budgetFits = requestCost <= budget;
  // 供应商给了 remaining/resetAt 时以它为准，否则退回本地 60 秒窗口估算。
  for (const e of pool.entries) {
    if (e.requestResetAt != null && e.requestResetAt <= now) {
      e.remainingRequests = undefined;
      e.requestResetAt = undefined;
    }
  }
  const rpmExhausted = (e: ApiKeyEntry) =>
    e.remainingRequests != null &&
    (!e.requestResetAt || e.requestResetAt > now) &&
    e.remainingRequests <= 0;
  const providerRemaining = (e: ApiKeyEntry) =>
    e.remainingTokens != null && (!e.resetAt || e.resetAt > now) ? e.remainingTokens : null;

  const fits = (e: ApiKeyEntry) => {
    if (e.cooldownUntil > now) return false;
    if (rpmExhausted(e)) return false;
    const remaining = providerRemaining(e);
    if (remaining != null) return remaining >= requestCost;
    if (budgetFits) return e.tokensThisMinute + requestCost <= budget;
    // 单次请求就超过预算时，只允许用本分钟还没用过的 Key，避免永远等待
    return e.tokensThisMinute === 0;
  };

  const ready = pool.entries
    .filter(fits)
    .sort((a, b) => a.tokensThisMinute - b.tokensThisMinute || a.cooldownUntil - b.cooldownUntil);

  if (ready.length > 0) {
    const chosen = ready[0];
    chosen.tokensThisMinute += requestCost;
    if (chosen.remainingTokens != null) {
      chosen.remainingTokens = Math.max(0, chosen.remainingTokens - requestCost);
    }
    pool.lastRequestTokens = requestCost;
    return { key: chosen.key, waitMs: 0 };
  }

  // 计算最早可用的时间：冷却结束 +（如果超预算）60 秒窗口重置，二者必须同时满足
  const availableAt = (e: ApiKeyEntry) => {
    let at = now;
    if (rpmExhausted(e)) at = Math.max(at, e.requestResetAt || e.windowStart + 60000);
    const remaining = providerRemaining(e);
    if (remaining != null) {
      if (remaining < requestCost) at = Math.max(at, e.resetAt || e.windowStart + 60000);
    } else {
      const overBudget = !(e.tokensThisMinute === 0 || e.tokensThisMinute + requestCost <= budget);
      if (overBudget) at = Math.max(at, e.windowStart + 60000);
    }
    if (e.cooldownUntil > now) at = Math.max(at, e.cooldownUntil);
    return at;
  };

  let soonest = pool.entries[0];
  for (const e of pool.entries) {
    if (availableAt(e) < availableAt(soonest)) soonest = e;
  }
  return { key: soonest.key, waitMs: Math.max(250, availableAt(soonest) - now) };
}

/**
 * 只预览某个 Agent 的 Key 池需要等待多久，不预留 token。
 * 用于长等待时寻找能立即接手的其他 Worker，避免用 pickKey 试算反而消耗预算。
 */
export function previewKeyWaitMs(
  agentId: string,
  baseUrl: string,
  estimatedTokens: number,
  tpmBudget = defaultTpmBudget(baseUrl, agentId),
): number | null {
  const pool = pools[scopeId(agentId, baseUrl)];
  if (!pool || pool.entries.length === 0) return null;
  const now = Date.now();
  const requestCost = Math.max(0, Math.ceil(estimatedTokens));
  const budget = pool.limitTokens || tpmBudget;
  const budgetFits = requestCost <= budget;
  let soonest = Infinity;

  for (const e of pool.entries) {
    if (now - e.windowStart >= 60000) {
      e.windowStart = now;
      e.tokensThisMinute = 0;
      e.remainingTokens = undefined;
      e.resetAt = undefined;
    }
    if (e.requestResetAt != null && e.requestResetAt <= now) {
      e.remainingRequests = undefined;
      e.requestResetAt = undefined;
    }
    if (e.remainingRequests != null &&
        (!e.requestResetAt || e.requestResetAt > now) &&
        e.remainingRequests <= 0) {
      soonest = Math.min(soonest, Math.max(now, e.requestResetAt || now));
      continue;
    }
    const remaining =
      e.remainingTokens != null && (!e.resetAt || e.resetAt > now) ? e.remainingTokens : null;
    let availableAt: number;
    if (remaining != null) {
      availableAt = remaining >= requestCost ? now : Math.max(now, e.resetAt || now);
    } else {
      const fitsBudget = budgetFits
        ? e.tokensThisMinute + requestCost <= budget
        : e.tokensThisMinute === 0;
      availableAt = fitsBudget ? now : e.windowStart + 60000;
    }
    if (e.cooldownUntil > now) availableAt = Math.max(availableAt, e.cooldownUntil);
    soonest = Math.min(soonest, availableAt);
  }
  return Math.max(0, soonest - now);
}

/** 记录某个 Key 被限流，返回实际冷却毫秒数。 */
export function markRateLimited(
  agentId: string,
  baseUrl: string,
  key: string,
  errText: string,
  fallbackMs = RATE_LIMIT_FALLBACK_MS,
): number {
  const pool = pools[scopeId(agentId, baseUrl)];
  if (!pool) return 0;
  const entry = pool.entries.find((e) => e.key === key);
  if (!entry) return 0;
  const waitMs = parseRetryAfterMs(errText) ?? fallbackMs;
  entry.cooldownUntil = Math.max(entry.cooldownUntil, Date.now() + waitMs);
  entry.remainingTokens = 0;
  entry.resetAt = Math.max(entry.resetAt || 0, Date.now() + waitMs);
  entry.remainingRequests = 0;
  entry.requestResetAt = Math.max(entry.requestResetAt || 0, Date.now() + waitMs);
  return waitMs;
}

/** 成功请求后释放本次预留的 token（避免估算偏大导致长时间卡预算）。 */
export function releaseTokens(agentId: string, baseUrl: string, key: string, tokens: number) {
  const pool = pools[scopeId(agentId, baseUrl)];
  if (!pool) return;
  const entry = pool.entries.find((e) => e.key === key);
  if (!entry) return;
  entry.tokensThisMinute = Math.max(0, entry.tokensThisMinute - Math.max(0, tokens));
}

/** 成功请求后，用供应商返回的真实 usage 替换本地预留的估算值。 */
export function adjustTokens(
  agentId: string,
  baseUrl: string,
  key: string,
  reserved: number,
  actual: number,
) {
  const pool = pools[scopeId(agentId, baseUrl)];
  if (!pool) return;
  const entry = pool.entries.find((e) => e.key === key);
  if (!entry) return;
  entry.tokensThisMinute = Math.max(
    0,
    entry.tokensThisMinute - Math.max(0, reserved) + Math.max(0, actual),
  );
}

/**
 * 当前有多少个 Key 不在冷却中。
 * 用于限流后判断“本 Agent 是否还有备用 Key 可以立刻切换”，
 * 有就优先自己换 Key，没有再考虑改派给其他 Agent。
 */
export function availableKeyCount(agentId: string, baseUrl: string): number {
  const pool = pools[scopeId(agentId, baseUrl)];
  if (!pool) return 0;
  const now = Date.now();
  return pool.entries.filter((e) => {
    if (e.cooldownUntil > now) return false;
    const r = e.remainingRequests != null &&
      (!e.requestResetAt || e.requestResetAt > now) ? e.remainingRequests : null;
    return !(r != null && r <= 0);
  }).length;
}

export type PoolStatus = {
  total: number;
  ready: number;
  cooling: number;
  tokensThisMinute: number;
  /** 0 表示现在就有可用 Key；>0 表示最早可用 Key 还需等待的毫秒数。 */
  waitMs: number;
};

/** UI 用：当前 Agent 的 Key 数量、冷却/预算状态与最早可用倒计时。 */
export function poolStatus(agentId: string, baseUrl: string): PoolStatus {
  const pool = pools[scopeId(agentId, baseUrl)];
  if (!pool || pool.entries.length === 0) {
    return { total: 0, ready: 0, cooling: 0, tokensThisMinute: 0, waitMs: 0 };
  }
  const now = Date.now();
  const budget = defaultTpmBudget(baseUrl, agentId);
  // 用上一次请求的体积估算下一次，避免 UI 在 TPM 预算临界时误报“可用”
  const nextCost = pool.lastRequestTokens || 2000;
  let ready = 0;
  let cooling = 0;
  let waitMs = Infinity;
  let tokensThisMinute = 0;

  for (const e of pool.entries) {
    if (now - e.windowStart >= 60000) {
      e.windowStart = now;
      e.tokensThisMinute = 0;
    }
    tokensThisMinute += e.tokensThisMinute;
    if (e.cooldownUntil > now) cooling += 1;
    const remaining =
      e.remainingTokens != null && (!e.resetAt || e.resetAt > now) ? e.remainingTokens : null;
    const rpmOut =
      e.remainingRequests != null &&
      (!e.requestResetAt || e.requestResetAt > now) &&
      e.remainingRequests <= 0;
    let available = now;
    if (rpmOut) available = Math.max(available, e.requestResetAt || e.windowStart + 60000);
    if (remaining != null) {
      if (remaining < nextCost) available = Math.max(available, e.resetAt || e.windowStart + 60000);
    } else {
      const withinBudget = e.tokensThisMinute === 0 || e.tokensThisMinute + nextCost <= budget;
      if (!withinBudget) available = Math.max(available, e.windowStart + 60000);
    }
    if (e.cooldownUntil > now) available = Math.max(available, e.cooldownUntil);
    if (available <= now) ready += 1;
    else waitMs = Math.min(waitMs, available - now);
  }

  return {
    total: pool.entries.length,
    ready,
    cooling,
    tokensThisMinute,
    waitMs: ready > 0 ? 0 : (Number.isFinite(waitMs) ? waitMs : 0),
  };
}

export async function keyId(key: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return Array.from(new Uint8Array(buf)).slice(0, 4).map(b => b.toString(16).padStart(2, "0")).join("");
}
