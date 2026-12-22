import { useState } from "react";
import {
  api,
  download,
  Export,
  Field,
  fmt,
  Metrics,
  Panel,
  Tabs,
  type Market,
} from "./common";
import type { Update } from "./Account";
import {
  DateBox,
  factorOptions,
  Grid,
  pct,
  productOptions,
  Timeline,
  type Directory,
  versions,
} from "./EtfShared";
import { heat } from "./EtfStudy";

const rules: Record<string, string> = {
  duration: "久期轮动",
  spread: "信用利差",
  slope: "期限利差",
  fixed: "固定权重",
  liquidity: "同指数流动性优选",
  momentum: "相对动量",
  custom: "自定义条件",
};
const initial = {
  rule: "duration",
  capital: 100000,
  lookback: 20,
  change: 5,
  frequency: 5,
  factor: "G30",
  compare: "below",
  operator: "lt",
  threshold: -3,
  delay: 1,
  stop: 5,
  commission: 1,
  minimum: 0,
  slippage: 2,
  spreadCost: 1,
  participation: 1,
  lot: 100,
  estimates: false,
  testFrom: "",
  start: "",
  end: "",
  defensive: "",
  benchmark: "",
  weights: {} as Record<string, number>,
};
type Stats = {
  gain: number;
  dd: number;
  annual: number;
  sharpe: number;
  sortino: number;
  calmar: number;
};
type Trade = {
  signal: string;
  d: string;
  code: string;
  qty: number;
  open: number;
  price: number;
  fee: number;
  impact: number;
};
type Day = {
  d: string;
  nav: number;
  benchmark: number;
  dd: number;
  cash: number;
  pending: number;
  positions: Record<string, number>;
  income: number;
  cost: number;
  duration?: number;
};
type Report = {
  strategy: Stats;
  benchmark: Stats;
  test?: { strategy: Stats; benchmark: Stats };
  series: Day[];
  signals: {
    d: string;
    known: string;
    value?: number;
    target: Record<string, number> | null;
    stopped: boolean;
  }[];
  orders: Trade[];
  benchmarkOrders: Trade[];
  blocked: number;
  limited: number;
  estimates: number;
  turnover: number;
  fees: number;
  impact: number;
  income: number;
  price: number;
  monthly: Record<string, number>;
  parameters: typeof initial & {
    versions: Record<string, number>;
    snapshot?: number;
  };
};
type Props = {
  m?: Market;
  obj: Directory;
  codes: string[];
  persist: Update;
  saved?: string;
};

export function EtfReplay({ obj, codes, m, persist, saved }: Props) {
  const first = codes[0],
    fallback = obj.quotes["511360"] ? "511360" : first;
  const [p, set] = useState({
    ...initial,
    benchmark: fallback,
    weights: { [first]: 100 } as Record<string, number>,
  });
  const [r, display] = useState<Report>(),
    [error, note] = useState(""),
    [busy, lock] = useState(false),
    [key, stamp] = useState("");
  const [pinned, pin] = useState<Record<string, number>>();
  const custom = !["fixed", "liquidity", "momentum"].includes(p.rule);
  const weights = Object.keys(p.weights);
  const universe = [
    ...new Set([
      ...weights,
      p.benchmark,
      ...(custom && p.defensive ? [p.defensive] : []),
    ]),
  ];
  const dates = universe.map((c) => obj.quotes[c]);
  const span = dates.every(Boolean)
    ? [
        dates
          .map((q) => q.first)
          .sort()
          .at(-1)!,
        dates.map((q) => q.last).sort()[0],
      ]
    : ["", ""];
  const body = {
    ...p,
    versions: pinned ?? versions(obj, universe),
    snapshot: m?.id,
    start: p.start || undefined,
    end: p.end || undefined,
    testFrom: p.testFrom || undefined,
    defensive: custom && p.defensive ? p.defensive : null,
  };
  const hash = JSON.stringify(body);
  const edit = (changes: Partial<typeof initial>) => {
    set({ ...p, ...changes });
    note("");
    pin(undefined);
  };
  const numberBox = (k: keyof typeof initial, title: string, min = 0) => (
    <Field
      title={title}
      value={p[k] as number}
      min={min}
      onChange={(v) => edit({ [k]: v })}
    />
  );
  function load() {
    try {
      const data = JSON.parse(saved!);
      if (
        !data?.p?.weights ||
        !data.p.benchmark ||
        !Object.keys(data.p.weights).every((c) => obj.quotes[c]) ||
        !rules[data.p.rule]
      )
        throw Error();
      set(data.p);
      pin(data.versions);
      note(
        data.snapshot !== m?.id
          ? "利率快照已变化，复现请先切回快照 #" + data.snapshot
          : "已读取保存的版本，编辑参数后使用最新日线。",
      );
    } catch {
      note("无法读取配置，请检查数据版本");
    }
  }
  async function run() {
    lock(true);
    note("");
    display(undefined);
    try {
      const response = await api<Report>("etf/backtest", body);
      stamp(hash);
      display(response);
    } catch (e) {
      note((e as Error).message);
    } finally {
      lock(false);
    }
  }
  return (
    <div className="stack">
      <Panel
        title="组合与交易规则"
        actions={
          <>
            <button disabled={!saved} onClick={load}>
              读取配置
            </button>
            <button
              onClick={() => {
                persist({
                  etfPlan: JSON.stringify({
                    p,
                    versions: body.versions,
                    snapshot: m?.id,
                  }),
                });
                note("配置已提交保存");
              }}
            >
              保存个人配置
            </button>
          </>
        }
      >
        <div className="et-fields">
          <label>
            策略
            <select
              value={p.rule}
              onChange={(e) => edit({ rule: e.target.value })}
            >
              {Object.entries(rules).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          {numberBox("capital", "初始本金 CNY", 1000)}
          <label>
            买入持有基准
            <select
              value={p.benchmark}
              onChange={(e) => edit({ benchmark: e.target.value })}
            >
              {productOptions(obj)}
            </select>
          </label>
          {numberBox("frequency", "调仓间隔 / 交易日", 1)}
          {numberBox("stop", "回撤清仓 % · 0 关闭")}
        </div>
        <details>
          <summary>目标权重与信号条件</summary>
          <div className="et-row">
            <b>目标权重 %</b>
            <select
              disabled={weights.length >= 8}
              value=""
              onChange={(e) =>
                edit({ weights: { ...p.weights, [e.target.value]: 0 } })
              }
            >
              <option value="" disabled>
                ＋ 添加标的
              </option>
              {productOptions(obj)}
            </select>
            <button
              onClick={() =>
                edit({
                  weights: Object.fromEntries(
                    codes.map((c) => [
                      c,
                      Math.floor(10000 / codes.length) / 100,
                    ]),
                  ),
                })
              }
            >
              对比组等权
            </button>
            <span>
              合计 {fmt(Object.values(p.weights).reduce((s, v) => s + v, 0))}%
            </span>
          </div>
          <div className="et-fields">
            {weights.map((c) => (
              <div key={c} className="et-weight">
                <Field
                  title={c + " · " + obj.catalog[c].name}
                  min={0}
                  max={100}
                  value={p.weights[c]}
                  onChange={(v) => edit({ weights: { ...p.weights, [c]: v } })}
                />
                <button
                  disabled={weights.length === 1}
                  onClick={() => {
                    const w = { ...p.weights };
                    delete w[c];
                    edit({ weights: w });
                  }}
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          {custom ? (
            <>
              <div className="et-fields">
                <label>
                  利率或利差
                  <select
                    value={
                      p.rule === "slope"
                        ? "Slope"
                        : p.rule === "spread"
                          ? "AAA-G"
                          : p.factor
                    }
                    disabled={["slope", "spread"].includes(p.rule)}
                    onChange={(e) => edit({ factor: e.target.value })}
                  >
                    {factorOptions()}
                  </select>
                </label>
                <label>
                  与均线比较
                  <select
                    value={p.compare}
                    onChange={(e) => edit({ compare: e.target.value })}
                  >
                    <option value="below">低于均线</option>
                    <option value="above">高于均线</option>
                    <option value="any">不限制</option>
                  </select>
                </label>
                {numberBox("lookback", "均线期数", 2)}
                {numberBox("change", "变化期数", 1)}
                <label>
                  变化条件
                  <select
                    value={p.operator}
                    onChange={(e) => edit({ operator: e.target.value })}
                  >
                    <option value="lt">小于阈值</option>
                    <option value="gt">大于阈值</option>
                  </select>
                </label>
                {numberBox("threshold", "变化阈值 bp", -2000)}
                {numberBox("delay", "曲线滞后交易日", 1)}
                <label>
                  条件不满足时
                  <select
                    value={p.defensive}
                    onChange={(e) => edit({ defensive: e.target.value })}
                  >
                    <option value="">转现金</option>
                    {productOptions(obj)}
                  </select>
                </label>
              </div>
              <p>
                均线与变化条件同时满足才采用目标权重，未满足时同等比例转入防御资产。预热或缺少曲线时不下单。曲线按设置滞后，历史修订风险仍存在。
              </p>
            </>
          ) : p.rule === "fixed" ? (
            <p>按设定频率恢复固定权重。未分配资金留现金。</p>
          ) : (
            <>
              <div className="et-row">
                {numberBox("lookback", "排名窗口", 2)}
              </div>
              <p>
                按正权重合计买入过去窗口内平均成交额或含息涨幅最高的单只基金。流动性策略限同一跟踪指数。
              </p>
            </>
          )}
          <div className="et-fields">
            <DateBox
              title="买入起日"
              value={p.start}
              change={(start) => edit({ start })}
            />
            <DateBox
              title="回测截止"
              value={p.end}
              change={(end) => edit({ end })}
            />
            <DateBox
              title="留出检验起日"
              value={p.testFrom}
              change={(testFrom) => edit({ testFrom })}
            />
          </div>
          <p>
            共同区间 {span.join(" — ")} · 留空使用全部 ·
            最新目录仅作手动选品，存在幸存者偏差。
          </p>
          {span[1] && (
            <div className="et-row">
              {[90, 180, 365].map((days) => (
                <button
                  key={days}
                  onClick={() => {
                    const d = new Date(
                      Date.parse(span[1]) - (days - 1) * 86400000,
                    )
                      .toISOString()
                      .slice(0, 10);
                    edit({
                      start: d > span[0] ? d : span[0],
                      end: span[1],
                      testFrom: "",
                    });
                  }}
                >
                  近 {days} 天
                </button>
              ))}
              <button
                onClick={() => edit({ start: "", end: "", testFrom: "" })}
              >
                全部
              </button>
            </div>
          )}
        </details>
        <details>
          <summary>成交成本与流动性限制</summary>
          <div className="et-fields">
            {numberBox("commission", "佣金 bp")}
            {numberBox("minimum", "最低佣金 CNY")}
            {numberBox("spreadCost", "完整价差 bp")}
            {numberBox("slippage", "单边滑点 bp")}
            {numberBox("participation", "前日成交量上限 %")}
            {numberBox("lot", "每手份数", 1)}
          </div>
          <p>
            首日收盘起生成信号，下一交易日按原始开盘价加减半价差及滑点成交。先卖后买，不融资，超量未成交部分不自动追单。回撤触发后下一开盘起持续清仓。
          </p>
        </details>
        <div className="et-row">
          <label className="et-check">
            <input
              type="checkbox"
              checked={p.estimates}
              onChange={(e) => edit({ estimates: e.target.checked })}
            />
            允许因子推算分红（仅研究）
          </label>
          <button className="primary" disabled={busy} onClick={run}>
            {busy ? "计算中…" : "运行回测"}
          </button>
        </div>
        <p>
          严格模式阻止未核事件。推算分红计入权益并冻结为应收，不能再投资。已核分红在到账日释放。已知冲突和缺日始终拦截。
        </p>
        {error && <div className="strategy-info">{error}</div>}
        {r && key !== hash && <p>参数已变更，请重新运行。</p>}
      </Panel>
      {r && key === hash && <Results r={r} />}
    </div>
  );
}
function Results({ r }: { r: Report }) {
  const [view, pick] = useState("逐笔成交");
  const p = r.parameters;
  const dates = r.series.map((s) => s.d),
    last = r.series.at(-1)!;
  const stats = (name: string, s: Stats) => [
    name,
    pct(s.gain),
    pct(s.annual),
    pct(s.dd),
    fmt(s.sharpe),
    fmt(s.sortino),
    fmt(s.calmar),
  ];
  const orders = view === "基准成交" ? r.benchmarkOrders : r.orders;
  const years = [...new Set(Object.keys(r.monthly).map((d) => d.slice(0, 4)))];
  const cols = Object.keys(p.versions);
  const [heads, ...rows] =
    view === "每日持仓"
      ? [
          [
            "日期",
            "权益",
            "基准",
            "回撤",
            "可用现金",
            "应收",
            "累计分红",
            "累计成本",
            "估计久期",
            ...cols,
          ],
          ...r.series.map((s) => [
            s.d,
            s.nav,
            s.benchmark,
            s.dd,
            s.cash,
            s.pending,
            s.income,
            s.cost,
            s.duration,
            ...cols.map((c) => s.positions[c]),
          ]),
        ]
      : view === "信号"
        ? [
            ["信号日", "因子日期", "指标值", "目标权重", "清仓"],
            ...r.signals.map((s) => [
              s.d,
              s.known,
              s.value,
              s.target ? JSON.stringify(s.target) : "暂不交易",
              s.stopped ? "✓" : "",
            ]),
          ]
        : [
            [
              "信号日",
              "成交日",
              "代码",
              "成交份数",
              "原始开盘",
              "成交价",
              "佣金",
              "滑点与价差",
            ],
            ...orders.map((t) => [
              t.signal,
              t.d,
              t.code,
              t.qty,
              t.open,
              t.price,
              t.fee,
              t.impact,
            ]),
          ];
  return (
    <>
      <Metrics
        items={[
          ["期末权益 CNY", fmt(last.nav)],
          ["累计收益", pct(r.strategy.gain)],
          ["超额收益", pct(r.strategy.gain - r.benchmark.gain)],
          ["最大回撤", pct(r.strategy.dd)],
        ]}
      />
      <Panel
        title="权益曲线 · CNY"
        actions={
          <Export
            onClick={() =>
              download("ETF-equity", [
                ["日期", "权益", "基准", "回撤"],
                ...r.series.map((s) => [s.d, s.nav, s.benchmark, s.dd]),
              ])
            }
          />
        }
      >
        <p>
          {dates[0]} — {last.d} · {rules[p.rule]} · 基准 {p.benchmark} · 曲线 #
          {p.snapshot} ·{" "}
          {Object.entries(p.versions)
            .map(([c, v]) => c + " v" + v)
            .join(" / ")}
        </p>
        <Timeline
          dates={dates}
          lines={[
            { name: "策略", data: r.series.map((s) => s.nav) },
            { name: "买入持有", data: r.series.map((s) => s.benchmark) },
          ]}
          marks={r.orders.map((t) => ({
            coord: [t.d, r.series[dates.indexOf(t.d)].nav],
            value: t.qty > 0 ? "B" : "S",
            itemStyle: { color: t.qty > 0 ? "#078775" : "#d76142" },
          }))}
        />
        <Grid
          headers={[
            "区间",
            "收益率",
            "年化收益",
            "最大回撤",
            "Sharpe",
            "Sortino",
            "Calmar",
          ]}
          rows={[
            stats("策略", r.strategy),
            stats("基准", r.benchmark),
            ...(r.test
              ? [
                  stats("留出段 · 策略", r.test.strategy),
                  stats("留出段 · 基准", r.test.benchmark),
                ]
              : []),
          ]}
        />
        <p>
          不足 30
          个自然日不年化。留出段沿用此前仓位，检验起日须在调参前确定。双边换手{" "}
          {pct(r.turnover)} · 预热或缺值 {r.blocked} · 限量 {r.limited} ·
          推算事件 {r.estimates}
        </p>
        <Metrics
          items={[
            ["价格及折算", fmt(r.price)],
            ["现金分红含应收", fmt(r.income)],
            ["佣金", fmt(-r.fees)],
            ["滑点与价差", fmt(-r.impact)],
          ]}
        />
        <details>
          <summary>回撤与滚动久期</summary>
          <Timeline
            dates={dates}
            lines={[{ name: "回撤 %", data: r.series.map((s) => s.dd * 100) }]}
          />
          <Timeline
            dates={dates}
            lines={[
              {
                name: "60D · G10",
                data: r.series.map((s) => s.duration ?? null),
              },
            ]}
          />
          <p>
            组合收益对 10 年国债收益率变动的 60
            日滚动回归，取斜率负值，仅用于事后分析。
          </p>
        </details>
      </Panel>
      <Panel title="月度收益">
        <Grid
          headers={["年份", ...Array.from({ length: 12 }, (_, i) => i + 1)]}
          rows={years.map((y) => [
            y,
            ...Array.from({ length: 12 }, (_, i) => {
              const v = r.monthly[y + "-" + String(i + 1).padStart(2, "0")];
              return (
                <span className="et-heat" style={heat(v, 35)}>
                  {pct(v)}
                </span>
              );
            }),
          ])}
        />
      </Panel>
      <Panel
        title="交易明细"
        actions={
          <>
            <Tabs
              value={view}
              options={["逐笔成交", "每日持仓", "信号", "基准成交"]}
              onChange={pick}
            />
            <Export onClick={() => download("ETF-" + view, [heads, ...rows])} />
            <button
              onClick={() =>
                download(
                  "ETF-parameters",
                  Object.entries(p).map(([k, v]) => [k, JSON.stringify(v)]),
                )
              }
            >
              导出参数
            </button>
          </>
        }
      >
        <Grid
          headers={heads}
          rows={[...rows]
            .reverse()
            .map((row) =>
              row.map((v) => (typeof v === "number" ? fmt(v, 4) : (v ?? "—"))),
            )}
        />
      </Panel>
    </>
  );
}
