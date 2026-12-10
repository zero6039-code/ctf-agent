import type { Session, TaskItem, ClueItem, AttemptItem } from "../types";
import { nowId } from "../utils/id";
import { applyTaskPatch, normalizeTaskStatus } from "../utils/tasks";

// 保留 done 任务（供去重/回溯），总量封顶；超出时优先丢弃最老的 done。
function capTasks(tasks: TaskItem[], cap = 80): TaskItem[] {
  if (tasks.length <= cap) return tasks;
  const done = tasks.filter(t => t.status === "done");
  const active = tasks.length - done.length;
  const drop = done.length - Math.max(0, cap - active);
  if (drop <= 0) return tasks;
  const dropIds = new Set(
    [...done].sort((a, b) => (a.updatedAt || 0) - (b.updatedAt || 0)).slice(0, drop).map(t => t.id)
  );
  return tasks.filter(t => !dropIds.has(t.id));
}

export function useTasksAndClues(
  setSessions: (updater: React.SetStateAction<Session[]>) => void
) {
  const updateTasks = (sessionId: string, updater: (tasks: TaskItem[]) => TaskItem[]) => {
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      const tasks = updater([...(s.tasks || [])]);
      return { ...s, tasks };
    }));
  };

  const upsertTask = (sessionId: string, task: Partial<TaskItem> & { title?: string; id?: string }) => {
    updateTasks(sessionId, (tasks) => {
      const now = Date.now();
      if (task.id) {
        const idx = tasks.findIndex(t => t.id === task.id);
        if (idx >= 0) { tasks[idx] = applyTaskPatch(tasks[idx], task, now); return capTasks(tasks); }
      }
      const id = task.id || nowId("task");
      tasks.unshift({ id, title: task.title || "未命名任务", status: normalizeTaskStatus(task.status), assignee: task.assignee, notes: task.notes, createdAt: now, updatedAt: now });
      return capTasks(tasks);
    });
  };

  const upsertAttempt = (sessionId: string, attempt: Omit<AttemptItem, "id" | "createdAt">) => {
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      const attempts = [...(s.attempts || [])];
      const normalized = String(attempt.command || "").replace(/\s+/g, " ").trim().toLowerCase();
      // 同一条命令 + 同一结果只保留最新一次；失败后重试成功会保留两条，便于区分“死路”和“最终解法”。
      const idx = attempts.findIndex(a =>
        String(a.command || "").replace(/\s+/g, " ").trim().toLowerCase() === normalized &&
        a.ok === attempt.ok &&
        (a.exitCode ?? null) === (attempt.exitCode ?? null)
      );
      if (idx >= 0) attempts.splice(idx, 1);
      attempts.unshift({ id: nowId("attempt"), createdAt: Date.now(), ...attempt, command: String(attempt.command || ""), output: String(attempt.output || "").slice(-65536) });
      return { ...s, attempts: attempts.slice(0, 60) };
    }));
  };

  // 去掉命令本身，只按“发现了什么”判重：同一条 nmap 结果用不同参数重扫不会重复入库。
  const clueSignature = (detail: string) => String(detail || "")
    .replace(/^\s*命令:.*$/gim, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

  const upsertClue = (sessionId: string, clue: Partial<ClueItem> & { title: string; detail: string; source: string }) => {
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      const clues = [...(s.clues || [])];
      const nextSig = clueSignature(clue.detail);
      const isDuplicate = clues.some(c => {
        if (c.title !== clue.title) return false;
        const prevSig = clueSignature(c.detail);
        return prevSig === nextSig || (prevSig.length > 40 && nextSig.length > 40 && (prevSig.includes(nextSig) || nextSig.includes(prevSig)));
      });
      if (isDuplicate) return s;
      clues.unshift({ id: nowId("clue"), createdAt: Date.now(), taskId: clue.taskId, ...clue } as ClueItem);
      return { ...s, clues: clues.slice(0, 50) };
    }));
  };

  const extractCluesFromLog = (command: string, log: string, agentId: string): Partial<ClueItem>[] => {
    const clues: Partial<ClueItem>[] = [];
    const cmdLower = command.toLowerCase();
    const logLower = log.toLowerCase();
    const ipMatch = command.match(/\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/);
    const targetIp = ipMatch ? ipMatch[0] : "目标";

    if (cmdLower.includes("ping") && (logLower.includes("0% packet loss") || (logLower.includes("received") && !logLower.includes("100% packet loss")))) {
      clues.push({ title: `网络存活验证 (${targetIp})`, detail: `命令: ${command}\n目标网络可达。`, source: agentId });
    }
    if (cmdLower.includes("nc") && (logLower.includes("succeeded") || logLower.includes("open"))) {
      const match = log.match(/Connection to ([^ ]+) ([^ ]+) port.*succeeded/i) || log.match(/Connected to ([^\n]+)/i);
      clues.push({ title: `端口连通性验证通过`, detail: `命令: ${command}\n${match ? match[0] : "端口成功连通"}`, source: agentId });
    }
    if (cmdLower.includes("nmap") && logLower.includes("open")) {
      const openPorts = log.match(/(\d+)\/tcp\s+open\s+([^\n]+)/gi);
      if (openPorts) clues.push({ title: `Nmap 端口扫描结果 (${targetIp})`, detail: `命令: ${command}\n发现端口:\n${openPorts.join("\n")}`, source: agentId });
    }
    if (/(gobuster|dirb|ffuf|dirsearch)/i.test(cmdLower)) {
      const found = log.match(/\/[a-zA-Z0-9_\-\.]+\s+\(Status:\s+\d+\)/gi) || log.match(/Status:\s+\d+.*?Size:.*?\n/gi);
      if (found && found.length > 0) {
        clues.push({ title: `Web 隐藏目录扫描结果 (${targetIp})`, detail: `命令: ${command}\n发现路径:\n${found.slice(0, 20).join("\n")}`, source: agentId });
      }
    }
    if (cmdLower.includes("nikto") && logLower.includes("+ ")) {
      const vulns = log.split("\n").filter(l => l.startsWith("+ ")).slice(0, 10).join("\n");
      if (vulns) clues.push({ title: `Nikto 发现 Web 漏洞 (${targetIp})`, detail: vulns, source: agentId });
    }
    const sensitiveMatch = log.match(/(flag\{[^\}]+\})|([a-f0-9]{32})|([a-f0-9]{40})|(-----BEGIN [A-Z ]+ PRIVATE KEY-----)|(password:\s*[^\s]+)/i);
    if (sensitiveMatch) {
      clues.push({ title: `发现敏感凭据或 Flag (${targetIp})`, detail: `命令: ${command}\n提取内容: ${sensitiveMatch[0].slice(0, 300)}`, source: agentId });
    }
    return clues;
  };

  return { updateTasks, upsertTask, upsertClue, upsertAttempt, extractCluesFromLog };
}
