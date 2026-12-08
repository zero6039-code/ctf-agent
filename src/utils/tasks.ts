// 任务状态机：把散落在各处的 status 赋值收敛成一张合法转移表。
// 目标不是重写协调层，而是阻止“任意代码随手把任务改成任意状态”导致的脏数据。

import type { TaskItem, TaskStatus } from "../types";

export const TASK_STATUSES: TaskStatus[] = ["pending", "in_progress", "blocked", "done"];

/**
 * 合法状态转移表（from -> 允许的 to）。
 * - done -> in_progress：允许用户/系统重新打开已完成任务（例如答案错误后继续取证）。
 * - 其余未列出的转移一律拒绝。
 */
export const TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  pending: ["in_progress", "blocked", "done"],
  in_progress: ["pending", "blocked", "done"],
  blocked: ["pending", "in_progress", "done"],
  done: ["in_progress"],
};

export function isTaskStatus(value: unknown): value is TaskStatus {
  return typeof value === "string" && (TASK_STATUSES as string[]).includes(value);
}

export function normalizeTaskStatus(value: unknown, fallback: TaskStatus = "pending"): TaskStatus {
  return isTaskStatus(value) ? value : fallback;
}

export function canTransition(from: unknown, to: unknown): boolean {
  const f = normalizeTaskStatus(from, "pending");
  if (!isTaskStatus(to)) return false;
  if (f === to) return true;
  return TASK_TRANSITIONS[f].includes(to);
}

/**
 * 应用一次任务补丁；status 变更必须通过状态机校验。
 * 非法转移不会抛异常，而是保留原状态并把拒绝原因写入 notes，方便排查。
 */
export function applyTaskPatch(task: TaskItem, patch: Partial<TaskItem>, now = Date.now()): TaskItem {
  const next: TaskItem = { ...task, ...patch, updatedAt: now };
  if (patch.status !== undefined && patch.status !== task.status) {
    const to = normalizeTaskStatus(patch.status, task.status);
    if (canTransition(task.status, to)) {
      next.status = to;
    } else {
      next.status = task.status;
      const note = `[状态机拒绝 ${task.status} -> ${to}]`;
      next.notes = next.notes ? `${next.notes} ${note}` : note;
    }
  }
  return next;
}
