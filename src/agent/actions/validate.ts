// @ts-nocheck — zod 未安装且本文件未被 index.ts 引用；启用时 npm i zod 后移除本行。
import { z } from "zod";

// 默认 strip 未知字段（对应 Ajv additionalProperties 允许），避免模型多传字段被误拒
export const runShellSchema = z.object({
  command: z.string().min(1).max(4000),
  timeout_secs: z.number().int().min(10).max(600).optional(),
});

export type RunShellArgs = z.infer<typeof runShellSchema>;

export function validateRunShell(raw: unknown):
  | { ok: true; args: RunShellArgs }
  | { ok: false; error: string } {
  const r = runShellSchema.safeParse(raw);
  if (!r.success) {
    return { ok: false, error: r.error.issues.map(i => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ") };
  }
  return { ok: true, args: r.data };
}
