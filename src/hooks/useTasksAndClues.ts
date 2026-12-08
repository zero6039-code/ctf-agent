import type { Session, TaskItem, ClueItem } from "../types";
import { nowId } from "../utils/id";
import { applyTaskPatch, normalizeTaskStatus } from "../utils/tasks";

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
        if (idx >= 0) { tasks[idx] = applyTaskPatch(tasks[idx], task, now); return tasks.filter(t => t.status !== "done"); }
      }
      const id = task.id || nowId("task");
      tasks.unshift({ id, title: task.title || "未命名任务", status: normalizeTaskStatus(task.status), assignee: task.assignee, notes: task.notes, createdAt: now, updatedAt: now });
      return tasks.filter(t => t.status !== "done");
    });
  };

  const upsertClue = (sessionId: string, clue: Partial<ClueItem> & { title: string; detail: string; source: string }) => {
    setSessions(prev => prev.map(s => {
      if (s.id !== sessionId) return s;
      const clues = [...(s.clues || [])];
      const isDuplicate = clues.some(c => c.title === clue.title && c.detail === clue.detail);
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

  return { updateTasks, upsertTask, upsertClue, extractCluesFromLog };
}
