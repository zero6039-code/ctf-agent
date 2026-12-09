// Auto-extracted from useAgentRunner.ts (P1)
import type { DelegateSpec } from "./types";

/**
 * 派单结构校验：只检查字段是否可执行，不对 telnet/FTP/SMB 等场景做关键词猜测。
 * 返回 null 表示通过；否则返回给指挥官看的驳回原因。
 */
export function validateDelegateSpec(goal: string, commands: string[], doneWhen: string): string | null {
  const g = (goal || "").trim();
  if (g.length < 8 || g.length > 400) return "task_goal 需为 8-400 字的一步目标";
  if (!Array.isArray(commands) || commands.length < 1) return "task_commands 至少 1 条具体命令";
  if (commands.length > 6) return "task_commands 最多 6 条，请拆成多次派单";
  for (const c of commands) {
    const s = String(c || "").trim();
    if (s.length < 2 || s.length > 500) return "每条命令需为 2-500 字";
  }
  const d = (doneWhen || "").trim();
  if (d.length < 8 || d.length > 300) return "done_when 需为 8-300 字的可验收条件";
  return null;
}

export function readDelegateSpec(action: any): DelegateSpec {
  return {
    goal: String(action?.task_goal || "").trim(),
    commands: (Array.isArray(action?.task_commands) ? action.task_commands : [])
      .map((c: any) => String(c || "").trim()).filter(Boolean),
    doneWhen: String(action?.done_when || "").trim(),
  };
}

export function formatDelegateBody(spec: DelegateSpec): string {
  const cmds = spec.commands.map((c, i) => `${i + 1}. ${c}`).join("\n");
  return `目标：${spec.goal}\n完成条件（done_when）：${spec.doneWhen}\n建议依次尝试的命令：\n${cmds}\n\n注意：命令是指挥官给的建议；若现场与本机不符可调整，但禁止编造不存在的工具；每一步都要有真实输出作为证据。`;
}
