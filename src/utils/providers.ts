// 供应商信息完全由 Base URL 推导，设置页据此动态显示模型推荐 / Key 提示 / 限流预算。
// 不在 config 里写死 provider，用户随时改 Base URL 即可切换。

export type ProviderId =
  | "nvidia"
  | "groq"
  | "openai"
  | "openrouter"
  | "deepseek"
  | "moonshot"
  | "siliconflow"
  | "ollama"
  | "custom";

export type ProviderPreset = {
  id: ProviderId;
  label: string;
  baseUrl: string;
  /** 该供应商常见 Key 前缀，用于设置页提示与不匹配检测。 */
  keyPrefixes: string[];
  keyHint: string;
  defaultModel: string;
  models: string[];
  /** 每分钟 token 估算预算，供 Key 池限流使用。 */
  tpmBudget: number;
  /** 是否为明确的一家供应商（false 表示自定义/代理）。 */
  known: boolean;
  match?: (baseUrl: string) => boolean;
};

const PRESETS: ProviderPreset[] = [
  {
    id: "nvidia",
    label: "NVIDIA",
    baseUrl: "https://integrate.api.nvidia.com/v1",
    keyPrefixes: ["nvapi-"],
    keyHint: "nvapi-...\n每行一个 Key，同一 Agent 内自动轮转",
    defaultModel: "moonshotai/kimi-k3.1-pro",
    models: [
      "moonshotai/kimi-k3.1-pro",
      "mistralai/mistral-large-4-1t-a52b",
      "nvidia/nemotron-3-ultra-550b-a55b",
      "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning",
      "nvidia/nemotron-3.5-lightning-30b-a3b",
      "nvidia/nemotron-3.5-super-vl-120b-a12b",
      "nvidia/nemotron-3.5-bolt-e4b",
      "nvidia/cosmos-reason2-8b",
      "z-ai/glm-5.3-flash",
      "minimaxai/minimax-m3.1-flash",
      "stepfun-ai/step-5-preview",
      "poolside/laguna-xs-2.1",
      "thinkingmachines/inkling-2-small",
      "google/gemma-3-12b-it",
      "google/gemma-3-4b-it",
      "bigcode/starcoder2-15b",
    ],
    tpmBudget: 20000,
    known: true,
    match: (u) => /integrate\.api\.nvidia\.com|nvidia\.com\/v1/i.test(u),
  },
  {
    id: "groq",
    label: "Groq",
    baseUrl: "https://api.groq.com/openai/v1",
    keyPrefixes: ["gsk_"],
    keyHint: "gsk_...\n每行一个 Key，同一 Agent 内自动轮转",
    defaultModel: "openai/gpt-oss-120b",
    models: [
      "openai/gpt-oss-120b",
      "openai/gpt-oss-20b",
      "openai/gpt-oss-safeguard-20b",
      "qwen/qwen3.8-27b",
    ],
    tpmBudget: 6500,
    known: true,
    match: (u) => /api\.groq\.com/i.test(u),
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    keyPrefixes: ["sk-or-"],
    keyHint: "sk-or-...\n每行一个 Key，同一 Agent 内自动轮转",
    defaultModel: "openai/gpt-4o",
    models: [
      "openai/gpt-4o",
      "anthropic/claude-sonnet-4",
      "google/gemini-2.5-pro",
      "deepseek/deepseek-chat",
    ],
    tpmBudget: 20000,
    known: true,
    match: (u) => /openrouter\.ai/i.test(u),
  },
  {
    id: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    keyPrefixes: ["sk-"],
    keyHint: "sk-...\n每行一个 Key，同一 Agent 内自动轮转",
    defaultModel: "gpt-4o",
    models: ["gpt-4o", "gpt-4o-mini", "gpt-4.1", "o4-mini"],
    tpmBudget: 20000,
    known: true,
    match: (u) => /api\.openai\.com/i.test(u),
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com/v1",
    keyPrefixes: ["sk-"],
    keyHint: "sk-...\n每行一个 Key，同一 Agent 内自动轮转",
    defaultModel: "deepseek-chat",
    models: ["deepseek-chat", "deepseek-reasoner"],
    tpmBudget: 20000,
    known: true,
    match: (u) => /api\.deepseek\.com/i.test(u),
  },
  {
    id: "moonshot",
    label: "Moonshot / Kimi",
    baseUrl: "https://api.moonshot.cn/v1",
    keyPrefixes: ["sk-"],
    keyHint: "sk-...\n每行一个 Key，同一 Agent 内自动轮转",
    defaultModel: "moonshot-v1-32k",
    models: ["moonshot-v1-8k", "moonshot-v1-32k", "kimi-k2-0711-preview"],
    tpmBudget: 20000,
    known: true,
    match: (u) => /moonshot\.(cn|ai)/i.test(u),
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    baseUrl: "https://api.siliconflow.cn/v1",
    keyPrefixes: ["sk-"],
    keyHint: "sk-...\n每行一个 Key，同一 Agent 内自动轮转",
    defaultModel: "Qwen/Qwen2.5-72B-Instruct",
    models: ["Qwen/Qwen2.5-72B-Instruct", "deepseek-ai/DeepSeek-V3", "Qwen/Qwen2.5-Coder-32B-Instruct"],
    tpmBudget: 20000,
    known: true,
    match: (u) => /siliconflow\.(cn|com)/i.test(u),
  },
  {
    id: "ollama",
    label: "Ollama 本地",
    baseUrl: "http://localhost:11434/v1",
    keyPrefixes: [],
    keyHint: "本地 Ollama 通常不需要 Key，可留空或填任意值",
    defaultModel: "qwen2.5-coder:7b",
    models: ["qwen2.5-coder:7b", "llama3.2:3b", "deepseek-r1:8b"],
    tpmBudget: 100000,
    known: true,
    match: (u) => /(localhost|127\.0\.0\.1|0\.0\.0\.0|host\.docker\.internal):\d+/i.test(u),
  },
];

export const CUSTOM_PROVIDER: ProviderPreset = {
  id: "custom",
  label: "自定义 / 代理",
  baseUrl: "",
  keyPrefixes: [],
  keyHint: "按你的服务商要求填写，可每行一个 Key",
  defaultModel: "",
  models: [],
  tpmBudget: 20000,
  known: false,
};

export const PROVIDER_PRESETS = PRESETS;

/**
 * 供应商侧已下线（HTTP 410）的模型。
 * 注意同一个模型 ID 可能在不同供应商状态不同（例如 openai/gpt-oss-120b 在 Groq 仍可用，在 NVIDIA 已下线），
 * 所以必须按 provider + model 判断，不能全局按模型名判断。
 */
const RETIRED_MODELS: Record<string, Record<string, { retiredAt: string; replacement: string }>> = {
  nvidia: {
    "nvidia/nemotron-3-super-120b-a12b": { retiredAt: "2026-10-03", replacement: "moonshotai/kimi-k3.1-pro" },
    "meta/llama-3.3-70b-instruct": { retiredAt: "2026-08-26", replacement: "moonshotai/kimi-k3.1-pro" },
    "openai/gpt-oss-120b": { retiredAt: "2026-09-03", replacement: "moonshotai/kimi-k3.1-pro" },
  },
};

export function retiredModelInfo(model: string, provider: ProviderPreset): { retiredAt: string; replacement: string } | null {
  const table = RETIRED_MODELS[provider.id];
  if (!table) return null;
  return table[String(model || "").trim()] || null;
}

export function modelRetirementWarning(model: string, provider: ProviderPreset): string {
  const info = retiredModelInfo(model, provider);
  if (!info) return "";
  return `⛔ 模型 ${model} 已于 ${info.retiredAt} 在 ${provider.label} 下线（HTTP 410）。建议切换到 ${info.replacement}。`;
}

/** 给设置页显示的角色选型建议。 */
export const MODEL_ROLE_HINT: Record<"leader" | "worker", string> = {
  leader: "指挥官优先：moonshotai/kimi-k3.1-pro（1M 上下文，支持 thinking + tools）；备选 mistralai/mistral-large-4-1t-a52b。",
  worker: "Worker 优先：Groq openai/gpt-oss-120b（快、支持 tools）；需要长上下文/复杂利用时用 moonshotai/kimi-k3.1-pro。",
};

/** 按 Base URL 识别供应商；无法识别时返回 custom（绝不写死到配置里）。 */
export function providerForBaseUrl(baseUrl: string): ProviderPreset {
  const url = String(baseUrl || "").trim();
  if (!url) return CUSTOM_PROVIDER;
  return PRESETS.find((p) => p.match?.(url)) || CUSTOM_PROVIDER;
}

export function modelBelongsToProvider(model: string, provider: ProviderPreset): boolean {
  const m = String(model || "").trim().toLowerCase();
  if (!m) return false;
  if (provider.models.some((x) => x.toLowerCase() === m)) return true;
  // NVIDIA 的模型基本都以 nvidia/ 开头，用于切换 Base URL 时纠正明显不匹配的旧模型。
  if (provider.id === "nvidia" && m.startsWith("nvidia/")) return true;
  return false;
}

/** 从 Key 强前缀推断供应商（仅用于提示，sk- 这种通用前缀不做强判断）。 */
function providerForKey(key: string): ProviderPreset | null {
  const k = String(key || "").trim();
  if (k.startsWith("nvapi-")) return PRESETS.find((p) => p.id === "nvidia") || null;
  if (k.startsWith("gsk_")) return PRESETS.find((p) => p.id === "groq") || null;
  if (k.startsWith("sk-or-")) return PRESETS.find((p) => p.id === "openrouter") || null;
  return null;
}

/**
 * 根据当前 Base URL 与填写的 Key 给出动态提示。
 * 只有能明确判断前缀时才提示，避免误伤自定义代理 / 通用 sk- Key。
 */
export function keyProviderWarning(baseUrl: string, keys: string[]): string {
  const picked = keys.map((k) => k.trim()).filter(Boolean);
  if (picked.length === 0) return "";
  const provider = providerForBaseUrl(baseUrl);

  const detected = new Set(picked.map(providerForKey).filter(Boolean).map((p) => (p as ProviderPreset).id));
  if (detected.size > 1) {
    return "⚠️ 同一个 Agent 里混用了不同供应商的 Key；Base URL 只能指向其中一家，另一家的 Key 会失败。建议每个 Agent 只填同一家的 Key。";
  }

  const keyProvider = picked.map(providerForKey).find(Boolean) || null;
  if (keyProvider && provider.known && provider.id !== keyProvider.id) {
    return `⚠️ 检测到 ${keyProvider.label} Key（${keyProvider.keyPrefixes[0]}...），但当前 Base URL 指向 ${provider.label}。该 Key 会被拒绝：请改用 ${provider.label} 的 Key，或把 Base URL 改成 ${keyProvider.baseUrl}`;
  }
  if (keyProvider && !provider.known) {
    return `ℹ️ 当前 Base URL 是自定义/代理，Key 看起来属于 ${keyProvider.label}（${keyProvider.keyPrefixes[0]}...）。如果代理会转发到该供应商则没问题，否则请核对。`;
  }

  if (provider.known && provider.keyPrefixes.length > 0) {
    const fits = picked.some((k) => provider.keyPrefixes.some((p) => k.startsWith(p)));
    if (!fits) {
      return `⚠️ 当前 Base URL 指向 ${provider.label}，但 Key 前缀不像 ${provider.label}（预期 ${provider.keyPrefixes.join(" / ")}）。请确认 Key 与 Base URL 是否匹配。`;
    }
  }
  return "";
}

export type BackupKeyResolution =
  | { ok: true; key: string; baseUrl: string; model: string; providerLabel: string }
  | { ok: false; key: string; error: string };

/**
 * 解析备用 Key 池的一行输入。支持两种格式：
 *   1) 裸 Key：仅当前缀能明确判断供应商时自动推导 Base URL + Model（nvapi- / gsk_ / sk-or-）。
 *   2) key|BaseURL|Model：用于 sk- 这类无法区分供应商的通用前缀，或自定义代理。
 * 无法安全推导时返回 error，而不是猜一个可能错误的供应商。
 */
export function resolveBackupKey(line: string): BackupKeyResolution {
  const raw = String(line || "").trim();
  if (!raw) return { ok: false, key: "", error: "空行" };

  const parts = raw.split("|").map((s) => s.trim());
  const key = parts[0] || "";
  if (!key) return { ok: false, key: "", error: "缺少 Key" };

  const explicitBaseUrl = parts[1] || "";
  const explicitModel = parts[2] || "";

  if (explicitBaseUrl) {
    const provider = providerForBaseUrl(explicitBaseUrl);
    const model = explicitModel || provider.defaultModel;
    if (!model) return { ok: false, key, error: "自定义 Base URL 必须同时填写模型：key|BaseURL|Model" };
    return { ok: true, key, baseUrl: explicitBaseUrl, model, providerLabel: provider.known ? provider.label : "自定义/代理" };
  }

  if (explicitModel) {
    return { ok: false, key, error: "填写了模型但缺少 Base URL：key|BaseURL|Model" };
  }

  const provider = providerForKey(key);
  if (!provider) {
    if (/^sk-/i.test(key)) {
      return { ok: false, key, error: "sk- 前缀无法区分 OpenAI/DeepSeek/Moonshot 等，请写成 key|BaseURL|Model" };
    }
    return { ok: false, key, error: "无法从 Key 前缀识别供应商，请写成 key|BaseURL|Model" };
  }
  if (!provider.defaultModel) {
    return { ok: false, key, error: `${provider.label} 缺少默认模型，请写成 key|BaseURL|Model` };
  }
  return { ok: true, key, baseUrl: provider.baseUrl, model: provider.defaultModel, providerLabel: provider.label };
}
