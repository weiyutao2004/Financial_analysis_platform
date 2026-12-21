import { useState } from "react";
import { api, Panel, Metrics, fmt, download, Export } from "./common";
import {
  DateBox,
  Grid,
  pct,
  Timeline,
  useGet,
  versions,
  productOptions,
} from "./EtfShared";
import {
  base,
  costs,
  costNames,
  Numbers,
  Trades,
  saveJson,
  type Data,
  type Job,
  type Order,
} from "./ResearchLab";
import { tr } from "./i18n";

const path = "etf-paper";
type MapN = Record<string, number>;
type Summary = { id: number; name: string; nav: number; day: string };
type Mark = {
  d: string;
  prices: MapN;
  positions: MapN;
  nav: number;
  change: number;
  pnl: number;
  market: number;
  due: number;
  cash: number;
  fees: number;
  income: number;
  impact: number;
  dd: number;
};
type Account = {
  id: number;
  revision: number;
  day: string;
  hold: string;
  config: {
    capital: number;
    name: string;
    mode: string;
    rule: string;
    versions: MapN;
  };
  ledger: { orders: Order[]; pending: unknown; limited: number };
  series: Mark[];
  signals: {
    d: string;
    kind: string;
    score: number;
    job?: number;
    target: MapN;
    state: string;
  }[];
};
const rules: Record<string, string> = {
  fixed: "固定配置",
  momentum: "动量轮动",
  liquidity: "流动性轮动",
  duration: "久期择时",
  spread: "信用利差",
  slope: "曲线斜率",
};
const states: Record<string, string> = {
  pending: "待执行",
  cancelled: "已撤销",
  expired: "已过期",
  filled: "已撮合",
  unfilled: "未成交",
  manual: "手动",
  model: "模型",
  rule: "规则",
};
export function EtfPaper() {
  const [rev, set] = useState(0),
    [id, choose] = useState(-1),
    [msg, warn] = useState(""),
    [busy, lock] = useState(false);
  const list = useGet<Summary[]>(path, rev),
    key = id === -1 ? list.value?.[0]?.id : id;
  const data = useGet<Data>(base + "datasets", rev),
    acc = useGet<Account>(key ? path + "/" + key : "", rev);
  const jobs = useGet<Job[]>(base + "experiments", rev);
  function change(n: number) {
    choose(n);
    warn("");
  }
  async function run(args: unknown) {
    lock(true);
    warn("");
    try {
      const a = await api<Account>(key ? path + "/" + key : path, args);
      change(a.id);
      set((r) => r + 1);
    } catch (e) {
      warn((e as Error).message);
    } finally {
      lock(false);
    }
  }
  return (
    <div className="et stack">
      <div className="et-row et-head">
        <select
          aria-label="ETF 账户"
          disabled={busy}
          value={key || 0}
          onChange={(e) => change(+e.target.value)}
        >
          <option value={0}>新建 ETF 账户</option>
          {list.value?.map((a) => (
            <option key={a.id} value={a.id}>
              #{a.id} · {a.name}　{a.day}　¥ {fmt(a.nav)}
            </option>
          ))}
        </select>
        <button onClick={() => change(0)} disabled={busy}>
          ＋ 新建账户
        </button>
        <button onClick={() => set(rev + 1)}>刷新</button>
        <span className="muted">CNY · 现金账户 · 仅模拟</span>
      </div>
      {(msg || data.error || list.error || acc.error) && (
        <div className="warning">
          {msg || data.error || list.error || acc.error}
        </div>
      )}
      {list.value &&
        !key &&
        data.value &&
        (Object.keys(data.value.quotes).length ? (
          <Create obj={data.value} submit={run} busy={busy} />
        ) : (
          <p>请管理员先下载 ETF 日线。</p>
        ))}
      {acc.value && (
        <Workspace
          key={key}
          a={acc.value}
          jobs={jobs.value || []}
          busy={busy}
          submit={run}
        />
      )}
    </div>
  );
}
type FormProps = { submit: (p: unknown) => void; busy: boolean };
function Create({ obj, submit, busy }: FormProps & { obj: Data }) {
  const codes = Object.keys(obj.quotes);
  const [name, edit] = useState("ETF · 01"),
    [mode, set] = useState("replay"),
    [start, date] = useState(""),
    [rule, select] = useState("fixed");
  const [symbols, pick] = useState(
    ["511090", "511360"].filter((c) => codes.includes(c)).length === 2
      ? ["511090", "511360"]
      : codes.slice(0, 2),
  );
  const [terms, update] = useState<MapN>({
    ...costs,
    lookback: 20,
    change: 5,
    threshold: -3,
    delay: 1,
  });
  const [weights, weight] = useState<MapN>({ [symbols[0]]: 80 }),
    [next, add] = useState(codes[0]);
  const [snapshot, snap] = useState(obj.snapshots[0]?.id || null);
  const first = symbols
      .map((c) => obj.quotes[c].first)
      .sort()
      .at(-1)!,
    last = symbols.map((c) => obj.quotes[c].last).sort()[0];
  return (
    <Panel title="新建 ETF 账户">
      <div className="et-fields">
        <label>
          账户名称
          <input
            value={name}
            maxLength={40}
            onChange={(e) => edit(e.target.value)}
          />
        </label>
        <label>
          模拟方式
          <select value={mode} onChange={(e) => set(e.target.value)}>
            <option value="replay">历史逐日回放</option>
            <option value="daily">最新日线跟踪</option>
          </select>
        </label>
        {mode === "replay" && (
          <DateBox title="起始日期" value={start || first} change={date} />
        )}
        <label>
          {mode === "daily" ? "跟踪最新利率快照" : "利率快照"}
          <select
            disabled={mode === "daily"}
            value={(mode === "daily" ? obj.snapshots[0]?.id : snapshot) || ""}
            onChange={(e) => snap(+e.target.value || null)}
          >
            <option value="">无</option>
            {obj.snapshots.map((v) => (
              <option key={v.id} value={v.id}>
                #{v.id} · {v.asof.slice(0, 10)}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="et-row">
        <b>交易品种</b>
        <select value={next} onChange={(e) => add(e.target.value)}>
          {productOptions(obj)}
        </select>
        <button
          disabled={symbols.includes(next) || symbols.length >= 8}
          onClick={() => pick([...symbols, next])}
        >
          添加品种
        </button>
        <span className="muted">
          {first} — {last}
        </span>
      </div>
      <Grid
        headers={["代码", "名称", "规则权重 %", "操作"]}
        rows={symbols.map((c) => [
          c,
          obj.catalog[c].name,
          <input
            aria-label={c}
            type="number"
            min={0}
            max={100}
            value={weights[c] ?? 0}
            onChange={(e) => weight({ ...weights, [c]: +e.target.value })}
          />,
          <button
            disabled={symbols.length === 1}
            onClick={() => pick(symbols.filter((v) => v !== c))}
          >
            移除
          </button>,
        ])}
      />
      <div className="et-row">
        预设规则
        <select value={rule} onChange={(e) => select(e.target.value)}>
          {Object.entries(rules).map(([k, v]) => (
            <option value={k} key={k}>
              {v}
            </option>
          ))}
        </select>
        　仅在点击规则调仓时使用
      </div>
      {rule !== "fixed" && (
        <Numbers
          labels={{
            lookback: "回看期",
            change: "变动窗口",
            threshold: "变动阈值 bp",
            delay: "利率滞后期",
          }}
          values={terms}
          edit={(p) => update({ ...terms, ...p })}
        />
      )}
      <Numbers
        labels={costNames}
        values={terms}
        edit={(p) => update({ ...terms, ...p })}
      />
      <div className="strategy-info">
        历史回放固定日线版本。最新日线需手动同步，按上海时间 09:15
        前提交的指令尝试在次日开盘撮合，逾期不补单。遇缺数或待核事件暂停。
      </div>
      <div className="et-row">
        <button
          className="primary"
          disabled={busy}
          onClick={() =>
            submit({
              ...terms,
              name,
              mode,
              start: mode === "daily" ? null : start || first,
              snapshot,
              versions: versions(obj, symbols),
              rule,
              benchmark: symbols.at(-1),
              weights: Object.fromEntries(
                symbols.map((c) => [c, weights[c] || 0]),
              ),
            })
          }
        >
          创建模拟账户
        </button>
      </div>
    </Panel>
  );
}
function Workspace({
  a,
  jobs,
  submit,
  busy,
}: FormProps & { a: Account; jobs: Job[] }) {
  const x = a.series.at(-1)!,
    symbols = Object.keys(x.positions),
    daily = a.config.mode === "daily",
    pending = !!a.ledger.pending;
  const eligible = jobs.filter(
    (j) =>
      j.status === "complete" &&
      symbols.includes(j.config.symbol) &&
      symbols.includes(j.config.benchmark) &&
      a.day > j.config.validation.end,
  );
  const [w, set] = useState<MapN>(
      Object.fromEntries(symbols.map((c) => [c, 0])),
    ),
    [job, choose] = useState(0);
  const total = Object.values(w).reduce((v, t) => v + t, 0);
  const run = (op: string, p = {}) =>
    submit({ op, revision: a.revision, ...p });
  return (
    <>
      <Metrics
        items={[
          ["账户权益", fmt(x.nav)],
          ["累计盈亏", fmt(x.pnl)],
          ["当日盈亏", fmt(x.change)],
          ["累计收益", pct(x.pnl / a.config.capital, 3)],
        ]}
      />
      <Panel
        title={
          <>
            {a.day}　{daily ? "最新日线跟踪" : "历史逐日回放"}
          </>
        }
        actions={
          <>
            <button onClick={() => saveJson("ETF-account-" + a.id, a)}>
              下载账本 JSON
            </button>
            <button
              className="primary"
              disabled={busy}
              onClick={() => run("advance")}
            >
              {daily ? "同步新日线" : "下一交易日"}
            </button>
            {!daily && (
              <button
                disabled={busy}
                onClick={() => run("advance", { steps: 5 })}
              >
                前进 5 日
              </button>
            )}
          </>
        }
      >
        {a.hold && <p className="warning">{a.hold}</p>}
        <div className="et-row">
          可用现金　{fmt(x.cash)}　·　持仓市值　{fmt(x.market)}　·　应收分红　
          {fmt(x.due)}　·　累计分红　{fmt(x.income)}　·　佣金　{fmt(x.fees)}
          　·　滑点及价差　{fmt(x.impact)}
        </div>
        <Grid
          headers={[
            "品种",
            "持有份额",
            "收盘价",
            "市值",
            "当前仓位",
            "目标仓位 %",
          ]}
          rows={symbols.map((c) => [
            c,
            fmt(x.positions[c]),
            fmt(x.prices[c], 4),
            fmt(x.positions[c] * x.prices[c]),
            pct((x.positions[c] * x.prices[c]) / x.nav),
            <input
              aria-label={c}
              type="number"
              disabled={pending}
              min={0}
              max={100}
              value={w[c]}
              onChange={(e) => set({ ...w, [c]: +e.target.value })}
            />,
          ])}
        />
        {pending ? (
          <div className="et-row">
            <b>待执行</b>
            {Object.entries(a.signals.at(-1)!.target)
              .map(([k, v]) => k + " " + pct(v))
              .join(" · ") || "现金"}
            <button disabled={busy} onClick={() => run("cancel")}>
              撤销指令
            </button>
          </div>
        ) : (
          <>
            <div className="et-row">
              <button
                className="primary"
                disabled={busy || total > 100 || total < 0}
                onClick={() => run("manual", { weights: w })}
              >
                {total === 0 ? "提交清仓" : "提交目标仓位"}
              </button>
              合计　{fmt(total)}%　
              <button disabled={busy} onClick={() => run("rule")}>
                规则调仓 · {rules[a.config.rule]}
              </button>
              <select value={job} onChange={(e) => choose(+e.target.value)}>
                <option value={0}>选择已测试模型</option>
                {eligible.map((j) => (
                  <option key={j.id} value={j.id}>
                    #{j.id} {j.config.name} · {j.config.symbol} /{" "}
                    {j.config.benchmark}
                  </option>
                ))}
              </select>
              <button
                disabled={!eligible.some((j) => j.id === job) || busy}
                onClick={() => run("model", { job })}
              >
                模型调仓
              </button>
            </div>
            <p className="muted">
              每次提交替换整个组合的目标权重，未分配部分保留现金。模型需匹配账户品种且回放日期晚于验证集。历史回放仅供复核。
            </p>
          </>
        )}
      </Panel>
      <Panel
        title="权益与回撤"
        actions={
          <Export
            onClick={() =>
              download("ETF-nav", [
                [
                  "date",
                  "nav",
                  "pnl",
                  "daily",
                  "cash",
                  "market",
                  "due",
                  "fees",
                  "impact",
                  "income",
                  "dd",
                ],
                ...a.series.map((m) => [
                  m.d,
                  m.nav,
                  m.pnl,
                  m.change,
                  m.cash,
                  m.market,
                  m.due,
                  m.fees,
                  m.impact,
                  m.income,
                  m.dd,
                ]),
              ])
            }
          />
        }
      >
        <div className="et-row">
          当前回撤　{pct(x.dd)}　·　最大回撤　
          {pct(Math.min(...a.series.map((m) => m.dd)))}　·　成交量受限次数　
          {a.ledger.limited}
        </div>
        <Timeline
          dates={a.series.map((m) => m.d)}
          lines={[{ name: tr("账户权益"), data: a.series.map((m) => m.nav) }]}
        />
        <h3>调仓记录</h3>
        <Grid
          headers={["信号日", "方式", "信号值", "目标", "状态"]}
          rows={a.signals
            .slice()
            .reverse()
            .map((v) => [
              v.d,
              states[v.kind] + (v.job ? " #" + v.job : ""),
              fmt(v.score, 6),
              Object.entries(v.target)
                .map(([k, n]) => k + " " + pct(n))
                .join(" · ") || "现金",
              states[v.state],
            ])}
        />
        <h3>成交明细</h3>
        <Trades rows={a.ledger.orders} />
      </Panel>
    </>
  );
}
