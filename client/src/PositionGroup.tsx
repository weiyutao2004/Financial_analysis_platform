import type { ReactNode } from "react";
import { fmt, signed, tone } from "./common";
import type { groupPositions } from "./positions";

// The controls inside a group still act on one ticket, preserving the
// decision rules shared by human and model in blind replays.
export function PositionGroup({
  group,
  children,
}: {
  group: ReturnType<typeof groupPositions>[number];
  children: ReactNode;
}) {
  if (group.tickets.length === 1) return <>{children}</>;
  return (
    <details className="position-group">
      <summary>
        <b>
          {group.side > 0 ? "做多" : "做空"} · {group.tickets.length} 笔
        </b>
        <b className={tone(group.floatPnl)}>{signed(group.floatPnl)}</b>
        <small>
          开仓均价 {fmt(group.price, 5)} · 保证金 {fmt(group.margin)}
        </small>
      </summary>
      {children}
    </details>
  );
}
