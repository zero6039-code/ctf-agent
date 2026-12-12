export type Capabilities = {
  readUntrusted: boolean;
  accessSensitive: boolean;
  outboundNetwork: boolean;
};
export type Agent = { id: string; name: string; role: "leader" | "worker"; apiKey: string; baseUrl: string; model: string; systemPrompt?: string; capabilities?: Capabilities; };
export type WorkspaceMount = { enabled: boolean; hostPath: string; };
export type ExecMode = "docker" | "wsl" | "windows";
export type DockerNetwork = "bridge" | "host";
export type PendingAction = 
  | { type: "delete-confirm"; command: string; requestedBy?: string; }
  | { type: "install-confirm"; tool: string; command: string; requestedBy?: string; };
export type ChatMessage = { role: string; content: string; rawContent?: string; reason?: string; streaming?: boolean; startedAt?: number; finishedAt?: number; timestamp?: number; kind?: "chat" | "tool"; pendingAction?: PendingAction; from?: string; to?: string; meta?: string; };
export type TaskStatus = "pending" | "in_progress" | "blocked" | "done";
export type TaskItem = { id: string; title: string; status: TaskStatus; assignee?: string; notes?: string; fingerprint?: string; createdAt: number; updatedAt: number; };
export type ClueItem = { id: string; title: string; detail: string; source: string; createdAt: number; taskId?: string; artifactPath?: string; };
/** 共享作战台账：记录每个 Agent 真正执行过的命令与结果，供指挥官和 Worker 避免重复劳动。 */
export type AttemptItem = {
  id: string; agentId: string; command: string; exitCode: number | null; ok: boolean;
  output: string; createdAt: number; taskId?: string;
};
export type Session = { id: string; name: string; createdAt: number; chats: Record<string, ChatMessage[]>; activeTab: string; summaries?: Record<string, string>; tasks?: TaskItem[];
  clues?: ClueItem[]; attempts?: AttemptItem[]; };
