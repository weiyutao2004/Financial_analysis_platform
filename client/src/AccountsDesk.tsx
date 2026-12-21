import { useState } from "react";
import { Panel, fmt } from "./common";
import { useGet, Grid } from "./EtfShared";
import { pairName, type Pair } from "./cross";

type Broker = {
  id: number;
  equity: number;
  day?: string;
  config: { name: string; currency: string };
  positions: unknown[];
  stale: boolean;
};
type Paper = {
  id: number;
  name: string;
  day: string;
  nav: number;
  mode: string;
};
type Daily = {
  id: number;
  day: string;
  equity: number;
  config: Pair & { kind: string };
};
export function AccountsDesk({
  open,
}: {
  open: (page: string, id: number) => void;
}) {
  const [rev, refresh] = useState(0);
  const live = useGet<{ accounts: Broker[] }>("live/status", rev),
    paper = useGet<Paper[]>("etf-paper", rev),
    daily = useGet<Daily[]>("lab/accounts", rev);
  const rows = [
    ...(live.value?.accounts ?? []).map((a) => ({
      page: "盘中模拟",
      id: a.id,
      title: a.config.name,
      type: "外汇 · 盘中",
      day: a.day,
      nav: a.equity,
      currency: a.config.currency,
      state: a.stale ? "行情待更新" : a.positions.length + " 个持仓",
    })),
    ...(paper.value ?? [])
      .filter((a) => a.mode === "daily")
      .map((a) => ({
        page: "ETF 模拟盘",
        id: a.id,
        title: a.name,
        type: "债券 ETF · 日线",
        day: a.day,
        nav: a.nav,
        currency: "CNY",
        state: "现金账户",
      })),
    ...(daily.value ?? [])
      .filter((a) => a.config.kind === "paper")
      .map((a) => ({
        page: "个人模拟盘",
        id: a.id,
        title: pairName(a.config),
        type: "外汇 · 日度",
        day: a.day,
        nav: a.equity,
        currency: a.config.origin,
        state: "参考价",
      })),
  ];
  return (
    <div className="et stack">
      <Panel
        title="我的账户"
        actions={<button onClick={() => refresh(rev + 1)}>刷新</button>}
      >
        <div className="tools">
          <button className="primary" onClick={() => open("盘中模拟", -1)}>
            ＋ 外汇盘中账户
          </button>
          <button onClick={() => open("ETF 模拟盘", 0)}>＋ ETF 日线账户</button>
          <button onClick={() => open("个人模拟盘", -1)}>
            ＋ 外汇日度账户
          </button>
        </div>
        {[live, paper, daily].map(
          (v, i) =>
            v.error && (
              <p key={i} className="warning">
                {v.error}
              </p>
            ),
        )}
        {rows.length ? (
          <Grid
            headers={["账户", "市场", "估值日期", "权益", "币种", "状态", ""]}
            rows={rows.map((r) => [
              r.title + " #" + r.id,
              r.type,
              r.day || "—",
              fmt(r.nav),
              r.currency,
              r.state,
              <button onClick={() => open(r.page, r.id)}>进入账户 →</button>,
            ])}
          />
        ) : (
          <p>
            {[live, paper, daily].some((r) => !r.value && !r.error)
              ? "读取账户…"
              : "暂无持续跟踪的账户"}
          </p>
        )}
        <p>
          每个账户独立结算。外汇盘中账户可切换多个合约。历史逐日回放和盲测请前往历史训练。
        </p>
      </Panel>
    </div>
  );
}
