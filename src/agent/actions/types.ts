import type { Session, Agent } from "../../types";
import type React from "react";

export type ActionCtx = {
  sessionId: string;
  agentId: string;
  agent: Agent;
  action: any;
  content: string;
  getSession: (id: string) => Session | null;
  getAgent: (id: string) => Agent | null;
  postGroup: (sid: string, from: string, content: string, meta?: string, to?: string) => void;
  upsertClue: (sid: string, clue: any) => void;
  requestOrRunCommand: (aid: string, cmd: string, sid: string, fromAgent: boolean, timeoutSecs?: number) => Promise<void>;
  startAgentRun: (sid: string, aid: string, text: string, opts?: { silentUser?: boolean; meta?: string; from?: string }) => Promise<void>;
  updateSessionSummary: (sid: string, aid: string, text: string) => void;
  upsertTask: (sid: string, patch: any) => void;
  updateTasks: (sid: string, updater: (tasks: any[]) => any[]) => void;
  appendMessage: (sid: string, aid: string, msg: any) => void;
  reflectOnOutcome: (sid: string, aid: string, outcome: "success" | "failed", trigger: string, report?: string) => Promise<void>;
  bumpRetry: (key: string) => number;
  postRetryExhausted: (sid: string, aid: string | undefined, what: string) => void;
  isAgentIdle: (sid: string, aid: string) => boolean;
  pickWorker: (sid: string, excludedIds?: Set<string>, requireKey?: boolean) => Agent | null;
  agentsRef: React.MutableRefObject<Agent[]>;
  loadingAgentsRef: React.MutableRefObject<Record<string, boolean>>;
  handledActionsRef: React.MutableRefObject<Record<string, number>>;
  clearRetry: (key: string) => void;
};
