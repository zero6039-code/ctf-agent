import { invoke } from "@tauri-apps/api/core";
import type { ActionCtx } from "./types";

const RECV_TIMEOUT_COUNT: Record<string, number> = {}; // RECV_LOOP_GUARD

const clip = (s: string, head = 2000, tail = 10000) =>
  s.length > head + tail ? s.slice(0, head) + "\n...[truncated]...\n" + s.slice(-tail) : s;

const parsePort = (v: any): number | null => {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : null;
};

const parseMs = (v: any, def: number): number => {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  return Number.isFinite(n) && n > 0 ? Math.min(n, 30_000) : def;
};

export async function handleConnectStart(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, postGroup, startAgentRun } = ctx;
  const connId = String(action.conn_id || "").trim();
  const host = String(action.host || "").trim();
  const port = parsePort(action.port);
  if (!connId || !host || !port) {
    postGroup(sessionId, "system", "[connect_start] 参数非法：需要 conn_id / host / port(1-65535)", "error");
    await startAgentRun(sessionId, agentId,
      `[TOOL_RESULT]\nconnect_start 失败：conn_id/host/port 缺失或非法。请重新调用，port 必须 1-65535。`,
      { silentUser: true });
    return;
  }
  postGroup(sessionId, agentId, `建立 TCP 连接 ${host}:${port}（conn_id=${connId}）...`, "run_shell");
  try {
    const bannerWait = parseMs(action.banner_wait_ms, 500);
    const res = await invoke<{ conn_id: string; banner: string }>("connect_start", {
      sessionId, agentId, connId, host, port, bannerWaitMs: bannerWait,
    });
    const banner = clip(res.banner || "");
    postGroup(sessionId, agentId, `已连接 ${host}:${port}，banner:\n${banner || "(无)"}`, "tool_result");
    await startAgentRun(sessionId, agentId,
      `[TOOL_RESULT]\nconnect_start ok\nconn_id=${connId}\nhost=${host}:${port}\nbanner:\n${banner || "(无)"}\n\n下一步：connect_send 发数据 / connect_recv 读输出 / connect_stop 关闭。不要用 run_shell 里的 nc 重复建立连接。`,
      { silentUser: true });
  } catch (e: any) {
    const msg = String(e?.message || e || "unknown");
    // REUSE_EXISTING: conn_id 已存在时转为「复用」，不再报错，避免 Agent 死循环重建
    if (/已存在/.test(msg)) {
      postGroup(sessionId, agentId, `连接 ${connId} 已存在，直接复用（无需重新 connect_start）`, "tool_result");
      await startAgentRun(sessionId, agentId,
        `[TOOL_RESULT]\nconnect_start 复用已有会话\nconn_id=${connId}\nhost=${host}:${port}\n\n【强制】连接已建立并保持，禁止再次 connect_start。下一步必须 connect_send 发数据，然后 connect_recv 读响应。`,
        { silentUser: true });
      return;
    }
    postGroup(sessionId, "system", `[connect_start] 失败：${msg}`, "error");
    await startAgentRun(sessionId, agentId, `[TOOL_RESULT]\nconnect_start 失败：${msg}`, { silentUser: true });
  }
}

export async function handleConnectSend(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, postGroup, startAgentRun } = ctx;
  const connId = String(action.conn_id || "").trim();
  const data = String(action.data ?? "");
  if (!connId) {
    postGroup(sessionId, "system", "[connect_send] conn_id 缺失", "error");
    await startAgentRun(sessionId, agentId, `[TOOL_RESULT]\nconnect_send 失败：conn_id 缺失`, { silentUser: true });
    return;
  }
  const appendNewline = String(action.append_newline ?? "true").toLowerCase() !== "false";
  try {
    const n = await invoke<number>("connect_send", {
      sessionId, agentId, connId, data, appendNewline,
    });
    const shown = clip(data, 500, 500);
    postGroup(sessionId, agentId, `已发送 ${n} 字节到 ${connId}：${shown.replace(/\n/g, "\\n")}`, "tool_result");
    await startAgentRun(sessionId, agentId,
      `[TOOL_RESULT]\nconnect_send ok\nconn_id=${connId}\nbytes_sent=${n}\ndata="${String(data).slice(0, 80)}"\n\n【强制】\n1. 下一步必须 connect_recv 读取 ${connId}（timeout_ms 建议 3000）。\n2. 若 connect_recv 返回 status=OK 且有 output，说明服务端已响应——STRICT_NO_RESEND: 禁止再次 connect_send 相同数据（"${String(data).slice(0, 40)}"），根据 output 决定 report / clue / connect_stop / 换命令。\n3. 若 connect_recv 返回 status=TIMEOUT 且 bytes=0，最多再 recv 一次；仍为 0 则改发不同数据或 report blocked。\n4. 禁止重发 connect_start（连接已建立）。`,
      { silentUser: true });
  } catch (e: any) {
    const msg = String(e?.message || e || "unknown");
    postGroup(sessionId, "system", `[connect_send] 失败：${msg}`, "error");
    await startAgentRun(sessionId, agentId, `[TOOL_RESULT]\nconnect_send 失败：${msg}`, { silentUser: true });
  }
}

export async function handleConnectRecv(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, postGroup, startAgentRun } = ctx;
  const connId = String(action.conn_id || "").trim();
  if (!connId) {
    postGroup(sessionId, "system", "[connect_recv] conn_id 缺失", "error");
    await startAgentRun(sessionId, agentId, `[TOOL_RESULT]\nconnect_recv 失败：conn_id 缺失`, { silentUser: true });
    return;
  }
  try {
    const timeoutMs = parseMs(action.timeout_ms, 2000);
    const res = await invoke<{ data: string; bytes: number; timed_out: boolean; closed: boolean }>(
      "connect_recv",
      { sessionId, agentId, connId, timeoutMs },
    );
    const out = clip(res.data || "");
    const status = res.closed ? "CLOSED" : res.timed_out ? "TIMEOUT" : "OK";
    postGroup(sessionId, agentId, `[${connId}] ${status} bytes=${res.bytes}\n${out || "(无输出)"}`, "tool_result");
    const key = `${sessionId}:${agentId}:${connId}`;
    let hint: string;
    if (res.closed) {
      RECV_TIMEOUT_COUNT[key] = 0;
      hint = "连接已关闭。若任务完成请 report；需要继续请重新 connect_start（新 conn_id）。";
    } else if (res.timed_out) {
      RECV_TIMEOUT_COUNT[key] = (RECV_TIMEOUT_COUNT[key] || 0) + 1;
      const n = RECV_TIMEOUT_COUNT[key];
      if (n >= 2) {
        hint = `【RECV_LOOP_GUARD】连续 ${n} 次 recv 超时，禁止继续 connect_recv。下一步只能三选一：\n1) connect_send 发送**不同数据**（不能重发上次内容）\n2) connect_stop 关闭连接\n3) report 汇报当前状态（含已收数据）`;
      } else {
        hint = "本次无输出。下一步必须 connect_send 发**新数据**触发响应，或 connect_stop 关闭；禁止连续 connect_recv。";
      }
    } else {
      RECV_TIMEOUT_COUNT[key] = 0;
      hint = "已收到服务端响应。根据 output 决定下一步：需要更多数据用 connect_send 发新命令；完成则 connect_stop 或 report。";
    }
    await startAgentRun(sessionId, agentId,
      `[TOOL_RESULT]\nconnect_recv status=${status}\nconn_id=${connId}\nbytes=${res.bytes}\ntimed_out=${res.timed_out}\nclosed=${res.closed}\noutput:\n${out || "(无)"}\n\n${hint}`,
      { silentUser: true });
  } catch (e: any) {
    const msg = String(e?.message || e || "unknown");
    postGroup(sessionId, "system", `[connect_recv] 失败：${msg}`, "error");
    await startAgentRun(sessionId, agentId, `[TOOL_RESULT]\nconnect_recv 失败：${msg}`, { silentUser: true });
  }
}

export async function handleConnectStop(ctx: ActionCtx): Promise<void> {
  const { sessionId, agentId, action, postGroup, startAgentRun } = ctx;
  const connId = String(action.conn_id || "").trim();
  if (!connId) {
    postGroup(sessionId, "system", "[connect_stop] conn_id 缺失", "error");
    await startAgentRun(sessionId, agentId, `[TOOL_RESULT]\nconnect_stop 失败：conn_id 缺失`, { silentUser: true });
    return;
  }
  try {
    await invoke<void>("connect_stop", { sessionId, agentId, connId });
    delete RECV_TIMEOUT_COUNT[`${sessionId}:${agentId}:${connId}`];
    postGroup(sessionId, agentId, `已关闭连接 ${connId}`, "tool_result");
    await startAgentRun(sessionId, agentId,
      `[TOOL_RESULT]\nconnect_stop ok\nconn_id=${connId} 已释放。请继续下一步任务。`,
      { silentUser: true });
  } catch (e: any) {
    const msg = String(e?.message || e || "unknown");
    postGroup(sessionId, "system", `[connect_stop] 失败：${msg}`, "error");
    await startAgentRun(sessionId, agentId, `[TOOL_RESULT]\nconnect_stop 失败：${msg}`, { silentUser: true });
  }
}
