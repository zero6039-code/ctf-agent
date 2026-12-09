import type { Session, ChatMessage } from "../types";
import { nowId } from "./id";
import { taskFingerprint } from "../agent/fingerprint";

export function makeDefaultChats(): Record<string, ChatMessage[]> {
  return {
    leader: [{ role: "assistant", content: "你好，总指挥官。我是指挥官，负责任务拆解、派单、联网搜索和汇总简报。告诉我目标即可。", kind: "chat" }],
    agent1: [{ role: "assistant", content: "我是 Agent 1，待命中。", kind: "chat" }],
    agent2: [{ role: "assistant", content: "我是 Agent 2，待命中。", kind: "chat" }],
    agent3: [{ role: "assistant", content: "我是 Agent 3，待命中。", kind: "chat" }],
    group_chat: [{ role: "assistant", kind: "chat", from: "system", content: "群聊已就绪。指挥官负责派单/联网搜索/汇总；Worker 负责执行、回报、协作排障。输入 /tools 可看工具建议。" }]
  };
}

export function makeSession(name: string): Session {
  return { id: nowId("sess"), name, createdAt: Date.now(), chats: makeDefaultChats(), activeTab: "leader", summaries: {}, tasks: [], clues: [], attempts: [] };
}

export function normalizeSessions(raw: any): Session[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const sessions: Session[] = [];
  for (const s of raw) {
    if (!s || typeof s !== "object") continue;
    const rawChats = (s.chats && typeof s.chats === "object") ? (s.chats as Record<string, ChatMessage[]>) : makeDefaultChats();
    const baseTs = typeof s.createdAt === "number" ? s.createdAt : Date.now();
    const chats: Record<string, ChatMessage[]> = {};
    for (const k of Object.keys(rawChats)) {
      chats[k] = (rawChats[k] || []).map((m: any, i: number) => ({ timestamp: baseTs + i * 1000, ...m }));
    }
    const clues = Array.isArray((s as any).clues) ? (s as any).clues : [];
    const tasks = Array.isArray((s as any).tasks) ? (s as any).tasks.filter((t:any)=>t && typeof t==="object").map((t:any)=>({ id: String(t.id||nowId("task")), title: String(t.title||"未命名任务"), status: (["pending","in_progress","done","blocked"].includes(t.status)?t.status:"pending"), assignee: t.assignee?String(t.assignee):undefined, notes: t.notes?String(t.notes):undefined, createdAt: typeof t.createdAt==="number"?t.createdAt:Date.now(), updatedAt: typeof t.updatedAt==="number"?t.updatedAt:Date.now(), fingerprint: t.fingerprint ? String(t.fingerprint) : (taskFingerprint(String(t.title)) ?? undefined) })) : [];
    const attempts = Array.isArray((s as any).attempts) ? (s as any).attempts.filter((a:any)=>a && typeof a==="object").map((a:any)=>({ id: String(a.id||nowId("attempt")), agentId: String(a.agentId||"unknown"), command: String(a.command||""), exitCode: typeof a.exitCode==="number"?a.exitCode:null, ok: !!a.ok, output: String(a.output||"").slice(-2000), createdAt: typeof a.createdAt==="number"?a.createdAt:Date.now(), taskId: a.taskId?String(a.taskId):undefined })) : [];
    sessions.push({ id: typeof s.id === "string" && s.id ? s.id : nowId("sess"), name: typeof s.name === "string" && s.name ? s.name : "未命名会话", createdAt: typeof s.createdAt === "number" ? s.createdAt : Date.now(), chats, activeTab: typeof s.activeTab === "string" && s.activeTab ? s.activeTab : "leader", summaries: (s.summaries && typeof s.summaries === "object") ? s.summaries as Record<string, string> : {}, tasks, clues, attempts });
  }
  return sessions.length > 0 ? sessions : null;
}
