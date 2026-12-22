import { useEffect, useState } from "react";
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
type Summary = {
  mode: string;
  id: number;
  name: string;
  nav: number;
  day: string;
};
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
    locked?: boolean;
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
  python: "Python",
  manual: "手动",
  model: "模型",
  rule: "规则",
};
import type { Access, Revision, PaperEntry } from "./Studio";
type PaperProps = {
  mode: string;
  initial?: PaperEntry;
  remember: (id: number) => void;
  project: (id: number) => void;
};
export function EtfPaper({ mode, initial, project, remember }: PaperProps) {
  const [rev, set] = useState(0),
    [id, choose] = useState(initial?.id ?? -1),
    [msg, warn] = useState(""),
    [busy, lock] = useState(false);
  const list = useGet<Summary[]>(path, rev),
    accounts = list.value?.filter((a) => a.mode === mode),
    key = id === -1 ? accounts?.[0]?.id : id;
  const url = mode === "daily" && key ? "automation/" + key : "";
  const scheduled = useGet<Deployment>(url, rev);
  useEffect(() => {
    if (!scheduled.value?.active) return;
    const t = setInterval(() => set((v) => v + 1), 30000);
    return () => clearInterval(t);
  }, [scheduled.value?.active]);
  const data = useGet<Data>(base + "datasets", rev),
    acc = useGet<Account>(key ? path + "/" + key : "", rev);
  const jobs = useGet<Job[]>(base + "experiments", rev);
  function change(n: number) {
    choose(n);
    remember(n);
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
          {accounts?.map((a) => (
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
      {(msg || scheduled.error || data.error || list.error || acc.error) && (
        <div className="warning">
          {msg || scheduled.error || data.error || list.error || acc.error}
        </div>
      )}
      {list.value &&
        !key &&
        data.value &&
        (Object.keys(data.value.quotes).length ? (
          <Create
            mode={mode}
            initial={initial?.symbols}
            termsIn={initial?.costs}
            obj={data.value}
            submit={run}
            busy={busy}
          />
        ) : (
          <p>请管理员先下载 ETF 日线。</p>
        ))}
      {scheduled.value && acc.value && (
        <Schedule
          key={key + "-" + scheduled.value.active}
          deployment={scheduled.value}
          a={acc.value}
          initial={initial?.version}
          model={initial?.model}
          jobs={jobs.value || []}
          refresh={() => set((r) => r + 1)}
          project={project}
        />
      )}
      {acc.value && (
        <Workspace
          key={key}
          a={acc.value}
          jobs={jobs.value || []}
          busy={busy || !!(url && (!scheduled.value || scheduled.value.active))}
          submit={run}
        />
      )}
    </div>
  );
}
type FormProps = { submit: (p: unknown) => void; busy: boolean };
function Create({
  obj,
  submit,
  busy,
  mode,
  initial,
  termsIn,
}: FormProps & {
  obj: Data;
  mode: string;
  initial?: string[];
  termsIn?: MapN;
}) {
  const codes = Object.keys(obj.quotes);
  const [name, edit] = useState("ETF · 01"),
    [start, date] = useState(""),
    [rule, select] = useState("fixed");
  const [symbols, pick] = useState(
    initial?.every((k) => codes.includes(k))
      ? initial
      : ["511090", "511360"].filter((c) => codes.includes(c)).length === 2
        ? ["511090", "511360"]
        : codes.slice(0, 2),
  );
  const [terms, update] = useState<MapN>({
    ...costs,
    ...termsIn,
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
          <input
            disabled
            value={mode === "daily" ? "最新日线跟踪" : "历史逐日回放"}
          />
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
        历史回放固定日线版本。最新日线支持手动同步和授权自动模拟，按上海时间
        09:15 前提交的指令尝试在次日开盘撮合，逾期不补单。遇缺数或待核事件暂停。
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
              disabled={busy || pending}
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
            <button
              disabled={busy || a.signals.at(-1)?.locked}
              onClick={() => run("cancel")}
            >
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
type Setup = {
  source: string;
  mode: string;
  job: number | null;
  frequency: number;
  limit: number;
  reserve: number;
  drawdown: number;
  turnover: number;
};
type Deployment = {
  active: boolean;
  message: string;
  config: Setup | null;
  history: unknown[];
  events: {
    day: string;
    next: string;
    state: string;
    at: string;
    target?: MapN;
    config: Setup;
  }[];
};
export const eventLabels: Record<string, string> = {
  observed: "仅观察",
  missed: "已过截止",
  skip: "跳过",
  locked: "已锁定",
  hold: "非调仓日",
  blocked: "风控暂停",
};
function Schedule({
  deployment: d,
  a,
  initial,
  model,
  jobs,
  refresh,
  project,
}: {
  deployment: Deployment;
  a: Account;
  initial?: number;
  model?: number;
  jobs: Job[];
  refresh: () => void;
  project: PaperProps["project"];
}) {
  const access = useGet<Access>("studio/access").value,
    versions = useGet<Revision[]>("studio");
  const [cfg, change] = useState<Setup>(
    d.config ?? {
      mode: "observe",
      source: initial ? "python" : model ? "model" : "rule",
      job: initial ?? model ?? null,
      frequency: 5,
      limit: 80,
      reserve: 5,
      drawdown: 10,
      turnover: 200,
    },
  );
  const [msg, note] = useState(""),
    [busy, lock] = useState(false);
  function set(p: Partial<Setup>) {
    change({ ...cfg, ...p });
  }
  async function send(op: string) {
    if (
      !op &&
      cfg.mode === "auto" &&
      !confirm(tr("启用自动模拟？计划锁定后不可撤回。"))
    )
      return;
    lock(true);
    note("");
    try {
      await api("automation/" + a.id + op, op ? {} : cfg);
      refresh();
    } catch (e) {
      note((e as Error).message);
    } finally {
      lock(false);
    }
  }
  const risk = {
    limit: "单只上限 %",
    reserve: "预留现金 %",
    drawdown: "最大回撤 %",
    turnover: "单次换手上限 %",
  };
  const eligible = (c: string, b: string, end: string) =>
    c in a.config.versions && b in a.config.versions && end <= a.day;
  const allowed =
    access &&
    (cfg.mode === "auto" ? access.auto : access.observe) &&
    (cfg.source !== "python" || (access.python && access.runtime)) &&
    (!access.expires || Date.now() < access.expires * 1000);
  return (
    <Panel
      title={
        d.active
          ? cfg.mode === "observe"
            ? "观察运行中"
            : "自动模拟中"
          : "每日计划"
      }
      actions={
        <div className="tools">
          {cfg.source === "python" && cfg.job && (
            <button onClick={() => project(cfg.job!)}>策略 #{cfg.job} →</button>
          )}
          {d.active && (
            <>
              <button disabled={busy} onClick={() => send("/sync")}>
                立即检查
              </button>
              <button disabled={busy} onClick={() => send("/pause")}>
                暂停计划
              </button>
            </>
          )}
        </div>
      }
    >
      {(msg || d.message) && (
        <p className={msg ? "warning" : "strategy-info"}>{msg || d.message}</p>
      )}
      <details className="explain" open={!!(initial || model) && !d.active}>
        <summary>
          {d.active ? "查看运行设置" : "配置每日计划"} ·{" "}
          {cfg.source === "rule"
            ? rules[a.config.rule]
            : cfg.source === "model"
              ? "内置模型"
              : "Python"}{" "}
          {cfg.job ? "#" + cfg.job : ""}
        </summary>
        <fieldset disabled={busy || d.active} className="plan">
          <div className="et-fields">
            <label>
              运行方式
              <select
                value={cfg.mode}
                onChange={(e) => set({ mode: e.target.value })}
              >
                <option value="observe">仅观察</option>
                <option value="auto">自动模拟</option>
              </select>
            </label>
            <label>
              信号来源
              <select
                value={cfg.source}
                onChange={(e) => set({ source: e.target.value, job: null })}
              >
                <option value="rule">账户规则</option>
                <option value="model">内置模型</option>
                <option value="python">Python 策略</option>
              </select>
            </label>
            {cfg.source !== "rule" && (
              <label>
                已完成测试
                <select
                  value={cfg.job ?? ""}
                  onChange={(e) => set({ job: +e.target.value || null })}
                >
                  <option value="">选择匹配版本</option>
                  {cfg.source === "python"
                    ? versions.value
                        ?.filter(
                          (r) =>
                            r.status === "complete" &&
                            eligible(r.symbol, r.benchmark, r.end),
                        )
                        .map((r) => (
                          <option key={r.id} value={r.id}>
                            #{r.id} {r.name}
                          </option>
                        ))
                    : jobs
                        .filter(
                          (r) =>
                            r.status === "complete" &&
                            eligible(
                              r.config.symbol,
                              r.config.benchmark,
                              r.config.test.end,
                            ),
                        )
                        .map((r) => (
                          <option key={r.id} value={r.id}>
                            #{r.id} {r.config.name}
                          </option>
                        ))}
                </select>
              </label>
            )}
          </div>
          <Numbers
            values={cfgNumbers(cfg)}
            labels={
              cfg.source === "rule"
                ? { frequency: "调仓间隔（交易日）", ...risk }
                : risk
            }
            edit={set}
          />
          <p>
            仅观察会记录信号。自动模拟在下一交易日 09:15
            前锁定计划，逾期不追单。模型沿用测试时的调仓频率。暂停后已锁定的计划可通过同步日线结算。
          </p>
          {!d.active && (
            <div className="tools">
              <button
                className="primary"
                disabled={!allowed || !!a.ledger.pending}
                onClick={() => send("")}
              >
                启用计划
              </button>
              {!allowed
                ? "需有效授权和相应运行环境"
                : a.ledger.pending
                  ? "请先处理待执行计划"
                  : ""}
            </div>
          )}
        </fieldset>
      </details>
      {!!d.events.length && (
        <details className="explain">
          <summary>运行记录 · {d.events.length}</summary>
          <button onClick={() => saveJson("daily-" + a.id, d)}>下载记录</button>
          <Grid
            headers={["信号日", "执行日", "决策", "状态", "目标仓位", "时间"]}
            rows={d.events.map((e) => [
              e.day,
              e.next,
              e.config.source + (e.config.job ? " #" + e.config.job : ""),
              eventLabels[e.state],
              e.target
                ? Object.entries(e.target)
                    .map(([k, w]) => k + " " + pct(w))
                    .join(" · ") || "现金"
                : "—",
              e.at,
            ])}
          />
        </details>
      )}
    </Panel>
  );
}
function cfgNumbers({ frequency, limit, reserve, drawdown, turnover }: Setup) {
  return { frequency, limit, reserve, drawdown, turnover };
}
