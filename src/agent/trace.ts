import { invoke } from "@tauri-apps/api/core";

export interface TraceEvent {
  ts: number; trace_id: string; span_id: string; parent_span_id?: string;
  name: string; status: "ok" | "error" | "skip"; dur_ms?: number;
  attrs: Record<string, unknown>;
}

const FLUSH_MS = 2000, MAX_BUF = 200;
let buf: TraceEvent[] = [];
let timer: number | null = null;

async function flush() {
  timer = null;
  if (!buf.length) return;
  const batch = buf; buf = [];
  try { await invoke("append_trace", { events: batch }); } catch (e) { console.error("[trace] append_trace failed:", e, batch); }
}

export function spanStart(
  name: string,
  attrs: Record<string, unknown> = {},
  parent?: { trace_id: string; span_id: string },
) {
  const trace_id = parent?.trace_id ?? crypto.randomUUID();
  const span_id = crypto.randomUUID().slice(0, 8);
  const t0 = performance.now();
  return {
    trace_id, span_id,
    end(status: "ok" | "error" | "skip", extra: Record<string, unknown> = {}) {
      buf.push({ ts: Date.now(), trace_id, span_id, parent_span_id: parent?.span_id,
        name, status, dur_ms: Math.round(performance.now() - t0), attrs: { ...attrs, ...extra } });
      if (buf.length >= MAX_BUF) flush();
      else if (timer == null) timer = window.setTimeout(flush, FLUSH_MS);
    },
  };
}

// 退出前兜底刷盘
window.addEventListener("beforeunload", () => { void flush(); });
// @ts-ignore 控制台手动触发：__trace_flush()
(window as any).__trace_flush = flush;
// @ts-ignore 控制台查看 buffer：(window as any).__trace_buf = () => buf;
