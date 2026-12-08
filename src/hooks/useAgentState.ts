import { useState, useRef, useEffect } from "react";
import type { Agent } from "../types";
import { DEFAULT_AGENTS } from "../constants";

export function useAgentState() {
  const [agents, setAgents] = useState<Agent[]>(DEFAULT_AGENTS);
  const agentsRef = useRef<Agent[]>(agents);
  const [loadingAgents, setLoadingAgents] = useState<Record<string, boolean>>({});
  const loadingAgentsRef = useRef<Record<string, boolean>>({});

  useEffect(() => { agentsRef.current = agents; }, [agents]);
  useEffect(() => { loadingAgentsRef.current = loadingAgents; }, [loadingAgents]);

  const getAgent = (agentId: string) => agentsRef.current.find(a => a.id === agentId);

  return {
    agents, setAgents, agentsRef,
    loadingAgents, setLoadingAgents, loadingAgentsRef,
    getAgent
  };
}
