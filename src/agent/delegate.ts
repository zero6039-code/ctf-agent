// Auto-extracted from useAgentRunner.ts (P1)
import type { DelegateSpec } from "./types";

const TOTAL_BUDGET = 6000;         // 6 条命令总预算
const SINGLE_CMD_SOFT_LIMIT = 500; // 超过则包装成 heredoc 写文件，不拒绝

export function validateDelegateSpec(goal: string, commands: string[], doneWhen: string): string | null {
  const g = (goal || "").trim();
  if (g.length < 8 || g.length > 400) return "task_goal 需为 8-400 字的一步目标";
  if (!Array.isArray(commands) || commands.length < 1) return "task_commands 至少 1 条具体命令";
  if (commands.length > 6) return "task_commands 最多 6 条，请拆成多次派单";

  let total = 0;
  for (const c of commands) {
    const s = String(c || "").trim();
    if (s.length < 2) return "命令不能为空";
    total += s.length;
  }
  if (total > TOTAL_BUDGET) return `task_commands 总长度 ${total} 超过 ${TOTAL_BUDGET} 字符预算，请拆成多次派单`;

  const d = (doneWhen || "").trim();
  if (d.length < 8 || d.length > 300) return "done_when 需为 8-300 字的可验收条件";
  return null;
}

// 超长命令自动包装成 heredoc 写文件再执行，避免整单丢弃
export function normalizeDelegateCommands(commands: string[]): string[] {
  return commands.map((c, i) => {
    const s = String(c || "").trim();
    if (s.length <= SINGLE_CMD_SOFT_LIMIT) return s;
    const path = `/tmp/ctf_cmd_${i + 1}.sh`;
    return `cat > ${path} <<'CTF_EOF'\n${s}\nCTF_EOF\nbash ${path}`;
  });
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
  const normalized = normalizeDelegateCommands(spec.commands); // 关键：派发前包装
  const cmds = normalized.map((c, i) => `${i + 1}. ${c}`).join("\n");
  return `目标：${spec.goal}\n完成条件（done_when）：${spec.doneWhen}\n建议依次尝试的命令：\n${cmds}\n\n注意：命令是指挥官给的建议；若现场与本机不符可调整，但禁止编造不存在的工具；每一步都要有真实输出作为证据。`;
}
