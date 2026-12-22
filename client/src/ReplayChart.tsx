import { useRef, useEffect, useState } from "react";
import {
  candleInside,
  followLatest,
  latestRange,
  type ZoomRange,
} from "./candleZoom";
import * as charts from "echarts/core";
import { CandlestickChart, ScatterChart } from "echarts/charts";
import { DataZoomComponent, MarkLineComponent } from "echarts/components";
import {
  Panel,
  Tabs,
  Chart,
  fmt,
  signed,
  Export,
  download,
  tone,
  type Trace,
} from "./common";
import { groupPositions } from "./positions";
import { tr } from "./i18n";
charts.use([
  CandlestickChart,
  ScatterChart,
  DataZoomComponent,
  MarkLineComponent,
]);

export type Stats = {
  equity: number;
  ret: number;
  drawdown: number;
  trades: number;
  winRate?: number;
  payoff?: number;
  profitFactor?: number;
  leverage: number;
  cost: number;
  calls: number;
  ambiguous: number;
};
export type Summary = {
  id: number;
  version: number;
  mode: string;
  phase: string;
  step: number;
  length: number;
  symbol?: string;
  model: string;
  ranked: boolean;
  human?: Stats;
  bot?: Stats;
  rematch: boolean;
  start?: string;
  end?: string;
};
export type Config = {
  mode: string;
  agent: string;
  blind: string;
  length: number;
  warm: number;
  initial: number;
  maxLeverage: number;
  liquidation: number;
  interval: number;
  spread: number | null;
  slip: number;
  financing: number;
  fee: number;
  budget: number;
};
type Bar = {
  label: string;
  start: number;
  end: number;
  complete: boolean;
  o: number;
  c: number;
  l: number;
  h: number;
  count: number;
  ma?: number;
  ema: number;
  upper?: number;
  lower?: number;
  rsi?: number;
  atr?: number;
  macd: number;
  signal: number;
  hist: number;
};
type Position = {
  openTime?: string;
  closeTime?: string;
  side: number;
  ticket: number;
  entryStep: number;
  exitStep: number;
  price: number;
  exit: number;
  floatPnl: number;
  cost: number;
  fees: number;
  financing: number;
  leverage: number;
  margin: number;
  stop: number;
  take: number;
  reason: string;
};
export type Order = {
  at: number;
  action: string;
  reason: string;
  leverage: number;
  allocation: number;
  stop: number;
  take: number;
  ticket?: number;
  percent: number;
  notice: string;
};
type Account = {
  metrics: Stats;
  positions: Position[];
  history: Position[];
  curve: number[][];
  orders: Order[];
  balance: number;
  margin: number;
  ratio?: number;
  free: number;
  floatPnl: number;
  equity: number;
  notice: string;
};
export type Match = Omit<Summary, "human" | "bot"> & {
  human: Account;
  bot?: Account;
  cfg: Config;
  botStep: number;
  calls: number;
  locked: boolean;
  error: string;
  prompt: string;
  dates?: string[];
  benchmarks?: Record<string, number>;
  bars: Bar[];
  span: string;
  side: string;
  ask: number;
  bid: number;
};
export const labels: Record<string, string> = {
  long: "做多",
  short: "做空",
  modify: "修改止损止盈",
  wait: "观望",
  close: "平仓",
  all: "全部平仓",
  cash: "空仓",
  ma: "均线策略",
  solo: "分钟回放",
  sync: "同步对战",
  async: "异步对战",
  play: "进行中",
  agent: "智能体回放",
  done: "已结束",
  random: "完全随机盲测",
  dates: "指定日期盲测",
  open: "自定义复盘",
};
export const name = (s: { symbol?: string }) =>
  s.symbol?.replace("_", "/") || tr("匿名品种");
const me = "#007e78",
  ai = "#8257c2";
const clock = (m: Match, i: number) =>
  m.dates?.[i]?.slice(0, 16).replace("T", " ") || String(i);
const tradeTime = (p: Position, entry: boolean) =>
  (entry ? p.openTime : p.closeTime)?.slice(0, 16).replace("T", " ") ||
  String(entry ? p.entryStep : p.exitStep);
const group = (m: Match): [string, Account, string][] =>
  m.bot
    ? [
        ["个人", m.human, me],
        ["智能体", m.bot, ai],
      ]
    : [["个人", m.human, me]];
const details = (o: Order) => [
  labels[o.action],
  o.ticket ? "#" + o.ticket : "",
  ["long", "short"].includes(o.action)
    ? o.leverage + "× · " + o.allocation + "%"
    : o.action === "close"
      ? o.percent + "%"
      : "",
  o.stop + " / " + o.take,
  o.notice || o.reason || "—",
];
const perf: [keyof Stats, string, string][] = [
  ["equity", "最终净值", ""],
  ["ret", "收益率", "%"],
  ["drawdown", "最大回撤", "%"],
  ["trades", "交易次数", ""],
  ["winRate", "胜率", "%"],
  ["payoff", "平均盈亏比", ""],
  ["profitFactor", "盈利因子", ""],
  ["leverage", "最大实际杠杆", "×"],
  ["cost", "交易成本", ""],
  ["calls", "强制平仓", ""],
  ["ambiguous", "同根双触发", ""],
];
function save(m: Match) {
  const active = group(m);
  download("M1-" + m.id, [
    [name(m), m.start, m.end, m.mode, m.model, m.prompt],
    Object.keys(m.cfg),
    Object.values(m.cfg).map((x) => String(x ?? "MBA")),
    ["指标", ...active.map((r) => r[0])],
    ...perf.map(([k, t]) => [t, ...active.map(([, a]) => a.metrics[k])]),
    ...Object.entries(m.benchmarks || {}),
    ...active.flatMap(([title, a]) => [
      [title, "日期", "净值", "回撤 %", "杠杆", "交易成本"],
      ...a.curve.map((c, i) => [i, clock(m, i), ...c]),
      ["决策期", "操作", "编号", "仓位", "止损 / 止盈", "理由"],
      ...a.orders.map((o) => [o.at, ...details(o)]),
      [
        "编号",
        "方向",
        "开仓 UTC",
        "平仓 UTC",
        "入场价",
        "平仓价",
        "杠杆",
        "保证金",
        "手续费",
        "持仓费",
        "成本",
        "净损益",
        "原因",
      ],
      ...a.history.map((p) => [
        p.ticket,
        p.side > 0 ? "做多" : "做空",
        tradeTime(p, true),
        tradeTime(p, false),
        p.price,
        p.exit,
        p.leverage,
        p.margin,
        p.fees,
        p.financing,
        p.cost,
        p.floatPnl,
        p.reason,
      ]),
    ]),
    [m.span, m.side, "O", "H", "L", "C", "报价次数", "完整"],
    ...m.bars.map((b) => [
      b.label,
      b.o,
      b.h,
      b.l,
      b.c,
      b.count,
      Number(b.complete),
    ]),
  ]);
}

export function Tape({
  m,
  change,
  disabled,
}: {
  m: Match;
  change: (span: string, side: string) => void;
  disabled: boolean;
}) {
  const [over, choose] = useState("MA"),
    [below, set] = useState("MACD"),
    [both, filter] = useState("全部"),
    [picked, focus] = useState<number>(),
    [pinned, pin] = useState<number>();
  const el = useRef<HTMLDivElement>(null);
  const zoom = useRef<{ key: string; range: ZoomRange } | null>(null);
  const rows = m.bars,
    last = rows.at(-1)!;
  const selected = rows[pinned ?? picked ?? rows.length - 1] || last;
  const users = group(m).filter(
    ([title]) => both === "全部" || both === title || !m.bot,
  );
  const event =
    m.phase === "done" && selected.end >= 0
      ? users.flatMap(([title, a]) =>
          a.orders
            .filter(
              (o) =>
                o.action !== "wait" &&
                o.at >= selected.start &&
                o.at <= selected.end,
            )
            .map((o) => [title, o] as const),
        )
      : [];
  useEffect(() => {
    pin(undefined);
    focus(undefined);
    const c = charts.init(el.current!);
    const ro = new ResizeObserver(() => c.resize());
    ro.observe(el.current!);
    const legends: Record<string, (keyof Bar)[]> = {
      MA: ["ma"],
      EMA: ["ema"],
      BOLL: ["upper", "ma", "lower"],
      MACD: ["macd", "signal", "hist"],
      RSI: ["rsi"],
      ATR: ["atr"],
    };
    const lines = (key: string, i: number) =>
      (legends[key] || []).map((field, k) => ({
        name: field.toUpperCase(),
        type: field === "hist" ? "bar" : "line",
        symbol: "none",
        showSymbol: false,
        xAxisIndex: i,
        yAxisIndex: i,
        lineStyle: { width: 1.35 },
        itemStyle: { color: ["#386ccd", "#df9527", "#a38bdb"][k] },
        data: rows.map((b) => b[field] ?? null),
      }));
    const levels = groupPositions(m.human.positions).map((group) => ({
      yAxis: group.price,
      lineStyle: { color: me },
      label: {
        formatter: tr(group.side > 0 ? "多头均价" : "空头均价"),
        position: group.side > 0 ? "insideStartTop" : "insideEndTop",
        backgroundColor: "rgba(255,255,255,.85)",
        padding: [1, 3],
        color: me,
      },
    }));
    const protection = m.human.positions.flatMap((p) =>
      [
        [
          p.stop ? p.price * (1 - (p.side * p.stop) / 100) : 0,
          "止损",
          "#d78a28",
        ],
        [p.take ? p.price * (1 + (p.side * p.take) / 100) : 0, "止盈", ai],
      ]
        .filter((r) => r[0])
        .map(([y, v, color]) => ({
          yAxis: y,
          lineStyle: { color },
          label: {
            formatter: "#" + p.ticket + " " + tr(String(v)),
            position: "insideStartTop",
            color,
          },
        })),
    );
    const sideColor = "#537099";
    const markers = users.map(([title, a, color], j) => ({
      type: "scatter",
      z: 8,
      name: tr(title),
      symbolSize: 11,
      symbolOffset: [j ? 6 : -3, 0],
      itemStyle: { color, borderColor: "#fff", borderWidth: 1 },
      data: [...a.history, ...a.positions].flatMap((p) =>
        [p.entryStep, p.exitStep].flatMap((k, n) => {
          if (!k) return [];
          const idx = rows.findIndex((b) => b.start <= k - 1 && k - 1 <= b.end);
          return [
            {
              value: [idx, n ? p.exit : p.price],
              symbol: n ? "diamond" : "triangle",
              symbolRotate: !n && p.side < 0 ? 180 : 0,
            },
          ];
        }),
      ),
    }));
    const lower = below !== "关闭";
    const axes = lower ? [0, 1] : [0];
    const key = [m.id, m.span, m.phase === "done"].join("/");
    const initial =
      zoom.current?.key === key
        ? zoom.current.range
        : latestRange(
            rows.length,
            m.phase === "done"
              ? Math.max(50, rows.filter((b) => b.end >= 0).length + 10)
              : 110,
          );
    c.setOption({
      animation: false,
      grid: lower
        ? [
            { left: 8, right: 76, top: 16, height: 250 },
            { left: 8, right: 76, top: 290, height: 78 },
          ]
        : [{ left: 8, right: 76, top: 16, bottom: 62 }],
      xAxis: axes.map((i) => ({
        gridIndex: i,
        type: "category",
        data: rows.map((b) => b.label),
        axisTick: { show: false },
        axisLine: { lineStyle: { color: "#d7e4ec" } },
        axisLabel: {
          color: sideColor,
          fontSize: 10,
          hideOverlap: true,
          show: !lower || i === 1,
        },
      })),
      yAxis: axes.map((i) => ({
        gridIndex: i,
        type: "value",
        scale: true,
        position: "right",
        splitNumber: i ? 2 : 5,
        axisLabel: {
          color: sideColor,
          fontSize: 11,
          formatter: (v: number) => fmt(v, i ? 4 : 5),
        },
        splitLine: { lineStyle: { color: "#e3edf3", type: "dashed" } },
      })),
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "cross" },
        showContent: false,
      },
      dataZoom: [
        {
          type: "inside",
          xAxisIndex: axes,
          id: candleInside,
          ...initial,
        },
        {
          type: "slider",
          xAxisIndex: axes,
          height: 16,
          bottom: 6,
          showDetail: false,
          borderColor: "#e1eaef",
          fillerColor: "#07897822",
        },
      ],
      series: [
        {
          type: "candlestick",
          data: rows.map((b) => [b.o, b.c, b.l, b.h]),
          itemStyle: {
            color: "#dd5944",
            color0: "#009783",
            borderColor: "#dd5944",
            borderColor0: "#009783",
          },
          markLine: {
            silent: true,
            symbol: ["none", "none"],
            precision: 6,
            data: [...levels, ...protection],
          },
        },
        ...lines(over, 0),
        ...lines(below, 1),
        ...markers,
      ],
    });
    c.on("updateAxisPointer", (e: unknown) => {
      const k = (e as { axesInfo?: { value: number }[] }).axesInfo?.[0]?.value;
      if (k != null) focus(k);
    });
    followLatest(c, initial, (range) => {
      zoom.current = { key, range };
    });
    c.getZr().on("globalout", () => focus(undefined));
    c.on("click", (e) => {
      if (e.seriesType === "scatter") pin((e.value as number[])[0]);
      else if (e.seriesType === "candlestick") pin(e.dataIndex);
    });
    return () => {
      ro.disconnect();
      c.dispose();
    };
  }, [m, over, below, both]);
  const values: Record<string, Array<keyof Bar>> = {
    MA: ["ma"],
    EMA: ["ema"],
    BOLL: ["upper", "ma", "lower"],
    RSI: ["rsi"],
    ATR: ["atr"],
    MACD: ["macd", "signal", "hist"],
  };
  return (
    <Panel
      title={name(m) + " · " + m.span}
      actions={
        <div className="tools">
          <select
            aria-label="报价侧"
            value={m.side}
            disabled={disabled}
            onChange={(e) => change(m.span, e.target.value)}
          >
            <option value="mid">Mid</option>
            <option value="bid">Bid</option>
            <option value="ask">Ask</option>
          </select>
          {m.phase === "done" && <Export onClick={() => save(m)} />}
        </div>
      }
    >
      <div className="toolbar">
        <Tabs
          options={["M1", "M5", "M15", "M30", "H1", "H4", "D1"]}
          value={m.span}
          onChange={(v) => {
            focus(undefined);
            if (!disabled) change(v, m.side);
          }}
        />
        <div className="tools">
          {[
            ["MA", "EMA", "BOLL", "关闭"],
            ["MACD", "RSI", "ATR", "关闭"],
          ].map((items, i) => (
            <select
              aria-label={i ? "副图" : "主图"}
              key={i}
              value={i ? below : over}
              onChange={(e) => (i ? set : choose)(e.target.value)}
            >
              {items.map((v) => (
                <option key={v} value={v}>
                  {v === "关闭" ? "关闭指标" : v}
                </option>
              ))}
            </select>
          ))}
        </div>
      </div>
      <div className="replay-prices">
        <b>{selected.label}</b>
        {(["o", "h", "l", "c"] as const).map((k) => (
          <span key={k}>
            {k.toUpperCase()} {fmt(selected[k], 5)}
          </span>
        ))}
        <span>{selected.complete ? "已收线" : "未收线或缺分钟"}</span>
      </div>
      <div ref={el} style={{ height: lowerHeight(below), width: "100%" }} />
      <div className="replay-prices">
        {[...(values[over] || []), ...(values[below] || [])].map((k) => (
          <span key={k}>
            {k.toUpperCase()} {fmt(selected[k] as number, 5)}
          </span>
        ))}
      </div>
      <div className="toolbar">
        <small>
          <b style={{ color: me }}>▲ 个人</b>
          {m.bot && <b style={{ color: ai }}>　▲ 智能体</b>}　▲ 多　▼ 空　◆ 平仓
        </small>
        {m.bot && (
          <Tabs
            options={["全部", "个人", "智能体"]}
            value={both}
            onChange={filter}
          />
        )}
      </div>
      {pinned != null && (
        <button onClick={() => pin(undefined)}>取消固定</button>
      )}
      {event.map(([title, o]) => (
        <p key={title + o.at}>
          {title} #{o.at} · {labels[o.action]}　{o.notice || o.reason}
        </p>
      ))}
    </Panel>
  );
}
function lowerHeight(key: string) {
  return key === "关闭" ? 335 : 438;
}

export function Report({ m }: { m: Match }) {
  const users = group(m),
    dates = m.human.curve.map((_, i) => clock(m, i));
  const [chosen, pick] = useState("个人");
  const a = chosen === "智能体" && m.bot ? m.bot : m.human;
  const finished = m.phase === "done";
  const plots = ["账户净值", "回撤", "实际杠杆", "累计交易成本"];
  const chart = (i: number) => (
    <Chart
      labels={dates}
      height={190}
      unit={["", "%", "×", ""][i]}
      lines={users.map(([name, p, color]) => ({
        name,
        color,
        data: p.curve.map((v) => v[i]),
      }))}
    />
  );
  return (
    <>
      {finished && (
        <Panel
          title="对比报告"
          actions={
            <span className="tag neutral">
              {m.model || "M1"} · {m.prompt}
            </span>
          }
        >
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  <th>指标</th>
                  {users.map(([title]) => (
                    <th key={title}>{title}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {perf.map(([k, t, u]) => (
                  <tr key={k}>
                    <td>{t}</td>
                    {users.map(([title, p]) => (
                      <td key={title}>
                        {fmt(
                          p.metrics[k],
                          ["trades", "calls", "ambiguous"].includes(k) ? 0 : 2,
                        )}
                        {p.metrics[k] != null ? u : ""}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="tools">
            <b>基准终值</b>
            {Object.entries(m.benchmarks || {}).map(([k, v]) => (
              <span key={k}>
                {labels[k]} {fmt(v)}
              </span>
            ))}
          </div>
          <p>
            基准按一倍杠杆、相同成本及风控计算。分批退出按每次结算统计。回撤与实际杠杆按分钟收盘估算。
          </p>
        </Panel>
      )}
      <div className={finished ? "arena-compare" : "stack"}>
        {plots.map(
          (title, i) =>
            (finished || !i) && (
              <Panel title={title} key={title}>
                {chart(i)}
              </Panel>
            ),
        )}
      </div>
      {finished && (
        <Panel title="单笔盈亏分布">
          <Chart
            labels={[
              "< −1%",
              "−1 ~ −0.2%",
              "−0.2 ~ 0%",
              "0%",
              "0 ~ 0.2%",
              "0.2 ~ 1%",
              "≥ 1%",
            ]}
            height={180}
            lines={users.map(([name, p, color]): Trace => {
              let bins = [0, 0, 0, 0, 0, 0, 0];
              for (const t of p.history) {
                const x = (100 * t.floatPnl) / m.cfg.initial;
                bins[
                  x < -1
                    ? 0
                    : x < -0.2
                      ? 1
                      : x < 0
                        ? 2
                        : x === 0
                          ? 3
                          : x < 0.2
                            ? 4
                            : x < 1
                              ? 5
                              : 6
                ]++;
              }
              return { name, color, data: bins, bar: true };
            })}
          />
          <small>按单次已实现净损益占初始资金的比例分组。</small>
        </Panel>
      )}
      <Panel
        title="成交明细"
        actions={
          m.bot ? (
            <Tabs options={["个人", "智能体"]} value={chosen} onChange={pick} />
          ) : null
        }
      >
        <div className="scroll flows">
          <table>
            <thead>
              <tr>
                {[
                  "编号",
                  "方向",
                  "开仓",
                  "平仓",
                  "入场价",
                  "平仓价",
                  "杠杆",
                  "占用保证金",
                  "净损益",
                  "交易成本",
                  "原因",
                ].map((c) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {a.history.map((p, i) => (
                <tr key={i}>
                  <td>#{p.ticket}</td>
                  <td>{p.side > 0 ? "做多" : "做空"}</td>
                  <td>{tradeTime(p, true)}</td>
                  <td>{tradeTime(p, false)}</td>
                  <td>{fmt(p.price, 6)}</td>
                  <td>{fmt(p.exit, 6)}</td>
                  <td>{p.leverage}×</td>
                  <td>{fmt(p.margin)}</td>
                  <td className={tone(p.floatPnl)}>{signed(p.floatPnl)}</td>
                  <td>{fmt(p.cost)}</td>
                  <td>{p.reason}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      {finished && (
        <Panel
          title="逐轮决策"
          actions={
            m.bot ? (
              <Tabs
                options={["个人", "智能体"]}
                value={chosen}
                onChange={pick}
              />
            ) : null
          }
        >
          <div className="scroll flows">
            <table>
              <thead>
                <tr>
                  {[
                    "决策期",
                    "操作",
                    "编号",
                    "仓位",
                    "止损 / 止盈",
                    "理由",
                  ].map((c) => (
                    <th key={c}>{c}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {a.orders.map((o) => (
                  <tr key={o.at}>
                    <td>{o.at}</td>
                    {details(o).map((d, i) => (
                      <td className={i === 4 ? "arena-reason" : ""} key={i}>
                        {d}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </>
  );
}
