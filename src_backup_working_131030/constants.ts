import type { Agent, WorkspaceMount } from "./types";
import { LEADER_PROMPT, WORKER_PROMPT } from "./prompts";

export const DEFAULT_AGENTS: Agent[] = [
  { id: "leader", name: "指挥官", role: "leader", apiKey: "", baseUrl: "https://integrate.api.nvidia.com/v1", model: "nvidia/nemotron-3-super-120b-a12b", systemPrompt: LEADER_PROMPT },
  { id: "agent1", name: "Agent 1 (侦察)", role: "worker", apiKey: "", baseUrl: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b", systemPrompt: WORKER_PROMPT },
  { id: "agent2", name: "Agent 2 (利用)", role: "worker", apiKey: "", baseUrl: "https://integrate.api.nvidia.com/v1", model: "meta/llama-3.3-70b-instruct", systemPrompt: WORKER_PROMPT }
];
export const DEFAULT_WORKSPACE_MOUNT: WorkspaceMount = { enabled: true, hostPath: "/home/keane/ctf-shared-workspace" };
