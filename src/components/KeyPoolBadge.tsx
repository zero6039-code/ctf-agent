import { useEffect, useState } from "react";
import { poolStatus, type PoolStatus } from "../utils/keyPool";

type Props = { agentId: string; baseUrl?: string };

const EMPTY: PoolStatus = { total: 0, ready: 0, cooling: 0, tokensThisMinute: 0, waitMs: 0 };

/** Agent Tab 上的小角标：有 Key 在冷却/等待 TPM 窗口时显示倒计时。 */
export default function KeyPoolBadge({ agentId, baseUrl }: Props) {
  const [status, setStatus] = useState<PoolStatus>(EMPTY);

  useEffect(() => {
    if (!baseUrl) { setStatus(EMPTY); return; }
    const tick = () => setStatus(poolStatus(agentId, baseUrl));
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [agentId, baseUrl]);

  if (!baseUrl || status.total === 0 || status.waitMs <= 0) return null;

  const seconds = Math.max(1, Math.ceil(status.waitMs / 1000));
  const tip = `Key 池：共 ${status.total} 个 Key，${status.cooling} 个冷却中${status.ready > 0 ? `，${status.ready} 个可用` : ""}，约 ${seconds} 秒后恢复`;

  return (
    <span
      title={tip}
      style={{
        fontSize: 10,
        fontWeight: 600,
        lineHeight: 1.2,
        padding: "2px 6px",
        borderRadius: 999,
        background: "rgba(255,170,60,0.16)",
        color: "#ffb95a",
        border: "1px solid rgba(255,170,60,0.32)",
        whiteSpace: "nowrap",
        fontVariantNumeric: "tabular-nums",
      }}
    >
      ⏳ {seconds}s
    </span>
  );
}
