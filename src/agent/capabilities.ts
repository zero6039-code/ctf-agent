import type { Agent, Capabilities } from "../types";

const DEFAULT: Record<"leader" | "worker", Capabilities> = {
  leader: { readUntrusted: true,  accessSensitive: false, outboundNetwork: true  },
  worker: { readUntrusted: true,  accessSensitive: true,  outboundNetwork: false },
};

/** 二选一不变量：三项中最多两项为 true。返回违规字段列表（空 = 合规）。 */
export function validateCapabilities(c: Capabilities): string[] {
  const on = Object.entries(c).filter(([, v]) => v).map(([k]) => k);
  return on.length > 2 ? on : [];
}

export function effectiveCapabilities(a: Agent): Capabilities {
  return a.capabilities ?? DEFAULT[a.role];
}
