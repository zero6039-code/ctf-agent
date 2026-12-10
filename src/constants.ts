import type { Agent, WorkspaceMount } from "./types";
import { LEADER_PROMPT, WORKER_PROMPT } from "./prompts";

// 默认模型只用于新配置 / 迁移；实际模型仍以设置页为准。
// 指挥官用长上下文、支持 thinking/tools 的模型；Worker 用快且工具调用稳定的模型。
export const DEFAULT_AGENTS: Agent[] = [
  { id: "leader", name: "指挥官", role: "leader", apiKey: "", baseUrl: "https://integrate.api.nvidia.com/v1", model: "moonshotai/kimi-k3.1-pro", systemPrompt: LEADER_PROMPT },
  { id: "agent1", name: "Agent 1 (侦察)", role: "worker", apiKey: "", baseUrl: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b", systemPrompt: WORKER_PROMPT },
  { id: "agent2", name: "Agent 2 (利用)", role: "worker", apiKey: "", baseUrl: "https://integrate.api.nvidia.com/v1", model: "moonshotai/kimi-k3.1-pro", systemPrompt: WORKER_PROMPT },
  { id: "agent3", name: "Agent 3 (验证)", role: "worker", apiKey: "", baseUrl: "https://api.groq.com/openai/v1", model: "openai/gpt-oss-120b", systemPrompt: WORKER_PROMPT }
];
// hostPath 留空：后端自动使用 $HOME/.ctf-agent/workspaces/<session>，
// 按会话隔离且随容器重启保持；填具体路径则沿用用户指定目录。
export const DEFAULT_WORKSPACE_MOUNT: WorkspaceMount = { enabled: true, hostPath: "" };
