export function parseAction(text: string): any | null {
  const t0 = (text || "").trim(); if (!t0) return null;
  const stripFence = (x: string) => x.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  const t = stripFence(t0);
  const tryParse = (x: string) => {
    try { const v = JSON.parse(x); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
  };

  // 1) 直接整体解析
  let v = tryParse(t);
  if (v?.action) return v;

  // 2) 提取 ```json ... ``` 代码块（取最后一个含 action 的块，避免思考里误提取）
  const fenced = Array.from(t.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)).map(m => (m[1] || "").trim());
  for (let i = fenced.length - 1; i >= 0; i--) {
    v = tryParse(fenced[i]);
    if (v?.action) return v;
  }

  // 3) 在全文里从每个 '{' 位置尝试截到后面的 '}'（兼容前后有自然语言）
  //    真实复杂度最坏 O(n^3)：n 个 '{' × n 个 '}' × 每次 slice+parse 的 O(n)。
  //    这里加双闸：超长文本跳过、总尝试次数上限，避免长日志/exploit 卡主线程。
  const candidates: any[] = [];
  const MAX_SCAN_LEN = 8000;
  const MAX_TRIES = 200;
  if (t.length <= MAX_SCAN_LEN) {
    let tries = 0;
    outer: for (let i = 0; i < t.length; i++) {
      if (t[i] !== "{") continue;
      for (let j = t.lastIndexOf("}"); j >= i + 1; j = t.lastIndexOf("}", j - 1)) {
        if (++tries > MAX_TRIES) break outer;
        v = tryParse(t.slice(i, j + 1));
        if (v) { candidates.push(v); break; }
      }
    }
  }
  // 优先返回含 action 的对象，且倾向最后一个（通常是最终动作）
  for (let k = candidates.length - 1; k >= 0; k--) if (candidates[k]?.action) return candidates[k];
  if (candidates.length) return candidates[candidates.length - 1];

  // 4) 兜底：逐行找 JSON
  const lines = t.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (let k = lines.length - 1; k >= 0; k--) {
    v = tryParse(lines[k]);
    if (v?.action) return v;
  }
  return null;
}

/**
 * 原生 tool_calls -> 兼容旧 action 对象。
 * 只取第一个有效工具调用（A 阶段仍单动作串行执行）。
 */
export function parseToolCalls(toolCalls: any): any | null {
  if (!Array.isArray(toolCalls)) return null;
  for (const tc of toolCalls) {
    const name = String(tc?.function?.name || "").trim();
    if (!name) continue;
    let args: any = {};
    const raw = tc?.function?.arguments;
    if (typeof raw === "string") {
      const s = raw.trim();
      if (s) { try { args = JSON.parse(s); } catch { continue; } }
    } else if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      args = raw;
    }
    if (!args || typeof args !== "object" || Array.isArray(args)) continue;
    return { ...args, action: name };
  }
  return null;
}
