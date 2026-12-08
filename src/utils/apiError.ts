// 把服务商返回的原始 HTTP/JSON 错误翻译成人类可读提示，避免把 410/401 的整段 JSON 直接甩到界面。

export type ApiErrorKind =
  | "model_retired"
  | "auth"
  | "model_not_found"
  | "rate_limit"
  | "quota"
  | "timeout"
  | "server"
  | "unknown";

export type ApiErrorInfo = {
  kind: ApiErrorKind;
  title: string;
  detail: string;
  hint: string;
  status?: number;
  model?: string;
};

function extractStatus(text: string): number | undefined {
  const m = text.match(/\b(400|401|403|404|408|409|410|413|415|422|429|500|502|503|504)\b/);
  return m ? Number(m[1]) : undefined;
}

function extractJsonDetail(text: string): string {
  const candidates: string[] = [];
  const first = text.indexOf("{");
  const last = text.lastIndexOf("}");
  if (first >= 0 && last > first) candidates.push(text.slice(first, last + 1));
  for (let i = text.length - 1; i >= 0; i--) {
    if (text[i] !== "{") continue;
    const end = text.indexOf("}", i);
    if (end > i) candidates.push(text.slice(i, end + 1));
  }
  for (const c of candidates) {
    try {
      const v = JSON.parse(c);
      const d = v?.detail ?? v?.error?.message ?? v?.message ?? v?.error;
      if (typeof d === "string" && d.trim()) return d.trim();
    } catch {
      // 继续尝试下一个片段
    }
  }
  return "";
}

export function describeApiError(raw: string, opts?: { model?: string; providerLabel?: string; defaultModel?: string }): ApiErrorInfo {
  const text = String(raw || "");
  const lower = text.toLowerCase();
  const status = extractStatus(text);
  const detail = extractJsonDetail(text) || text.replace(/\s+/g, " ").trim().slice(0, 400);
  const model = opts?.model || "";
  const provider = opts?.providerLabel || "当前供应商";
  const replacement = opts?.defaultModel || "设置页中的推荐模型";

  if (status === 410 || /end of life|no longer available|has been retired|model.*retired|下线/.test(lower)) {
    return {
      kind: "model_retired",
      title: "模型已下线（410）",
      detail: detail || `模型 ${model} 已不再可用。`,
      hint: `请到 设置 → ${provider} 把模型切换到 ${replacement}。本会话已停止重试，避免继续浪费配额。`,
      status: 410,
      model,
    };
  }
  if (status === 401 || status === 403 || /unauthorized|invalid api key|incorrect api key|forbidden|authentication|鉴权|密钥/.test(lower)) {
    return {
      kind: "auth",
      title: "API Key 无效或无权限",
      detail: detail || "服务商拒绝了当前 Key。",
      hint: "核对设置中的 Base URL、API Key 前缀和模型是否属于同一家供应商；不要把一个供应商的 Key 配到另一家的 Base URL。",
      status,
      model,
    };
  }
  if (status === 404 || /model.*not found|no such model|does not exist|unknown model/.test(lower)) {
    return {
      kind: "model_not_found",
      title: "模型或 Base URL 不存在（404）",
      detail: detail || `服务商找不到模型 ${model || "(未填写)"}。`,
      hint: `请到设置页用下拉框重新选择 ${provider} 可用模型，不要手填已下线/拼错的 ID。`,
      status: 404,
      model,
    };
  }
  if (status === 429 || /rate.?limit|too many requests|tokens per minute|tpm/.test(lower)) {
    return {
      kind: "rate_limit",
      title: "触发限流（429）",
      detail: detail || "当前 Key 的每分钟 token 额度已用完。",
      hint: "系统会自动冷却并尝试该 Agent 的其他 Key；如果只有一个 Key，建议降低并发或换账号/Key。",
      status: 429,
      model,
    };
  }
  if (/quota|insufficient.*(credit|balance|funds)|billing|余额不足|额度.*(用完|耗尽)/.test(lower)) {
    return {
      kind: "quota",
      title: "额度已用完",
      detail: detail || "当前账号额度不足。",
      hint: "到设置 → 备用 API Key 池添加新 Key，系统会自动接替。",
      status,
      model,
    };
  }
  if (status === 408 || /timeout|timed out|fetch failed|network|connection/.test(lower)) {
    return {
      kind: "timeout",
      title: "网络请求失败/超时",
      detail: detail || "请求没有在预期时间内完成。",
      hint: "检查 Base URL 是否可达、是否需要代理；系统会自动重试。",
      status,
      model,
    };
  }
  if (/queue max_wait|router policy|overloaded|at capacity|server is busy|拥堵|排队/.test(lower)) {
    return {
      kind: "server",
      title: "供应商排队超时（503）",
      detail: detail || "请求在供应商队列中等待超时。",
      hint: `这不是模型下线或 Key 错误，而是 ${provider} 侧当前拥堵（${model || "该模型"} 请求过多）。系统会自动退避重试；持续失败可在设置页临时换成 ${replacement}。`,
      status,
      model,
    };
  }
  if (status && status >= 500) {
    return {
      kind: "server",
      title: `服务商错误（${status}）`,
      detail: detail || "服务商暂时不可用。",
      hint: "稍后自动重试；持续失败时切换模型或供应商。",
      status,
      model,
    };
  }
  return {
    kind: "unknown",
    title: "模型调用失败",
    detail: detail || "未知错误。",
    hint: "检查模型 ID、Base URL、Key 和账户状态；必要时在设置页切换模型。",
    status,
    model,
  };
}

export function formatApiError(info: ApiErrorInfo): string {
  return `${info.title}\n${info.detail}${info.hint ? `\n\n${info.hint}` : ""}`;
}
