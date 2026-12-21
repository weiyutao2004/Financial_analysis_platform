import { useEffect, useMemo, useRef, useState } from "react";
import * as charts from "echarts/core";
import { CandlestickChart } from "echarts/charts";
import { DataZoomComponent, MarkLineComponent } from "echarts/components";
import {
  Activity,
  ChevronDown,
  Plus,
  Settings2,
  ArrowDownRight,
  ArrowUpRight,
} from "lucide-react";
import {
  api,
  workspace,
  Panel,
  Export,
  download,
  Field,
  fmt,
  signed,
  tone,
  Tabs,
  Chart,
  Metrics,
} from "./common";
import { Sizing, type Terms } from "./Trading";
import {
  candles,
  withLatest,
  spans,
  type Minute,
  type Side,
  type Span,
} from "./intraday";
import "./live.css";

charts.use([CandlestickChart, DataZoomComponent, MarkLineComponent]);
type Quote = { ts: number; bid?: number; ask?: number; active: boolean };
type Pair = {
  cached?: boolean;
  quote?: Quote;
  digits: number;
  pip: number;
  tradable: boolean;
  last?: Minute;
  revision: number;
  issue?: string;
};
type Position = Terms & {
  ticket: number;
  symbol: string;
  stale?: boolean;
  exitPrice: number;
  gap: boolean;
  native: number;
  conversion: number;
  financing: number;
  floatPnl: number;
  margin: number;
  fees: number;
  price: number;
  day: string;
  side: number;
  units: number;
  notional: number;
  entryBid: number;
  entryAsk: number;
};
type Account = {
  id: number;
  config: {
    currency: string;
    name: string;
    maxLeverage: number;
    liquidation: number;
    symbol: string;
    fee: number;
    financing: number;
    initial: number;
  };
  positions: Position[];
  stale: boolean;
  tradable: string[];
  order?: { symbol: string; action: string };
  equity: number;
  balance: number;
  floatPnl: number;
  free: number;
  margin: number;
  ratio: number | null;
  exitPrice?: number;
  financing?: number;
  drawdown: number;
  gap: boolean;
  version: number;
  trades: number;
  pending?: string;
  message?: string;
  day?: string;
};
type Deal = Position & {
  end: string;
  exit: number;
  exitBid: number;
  exitAsk: number;
  pnl: number;
  reason: string;
  gap: boolean;
  balance: number;
  financing: number;
};
type State = {
  configured: boolean;
  connected: boolean;
  error: string;
  unsupported: string[];
  time: number;
  accounts: Account[];
  reconnects: number;
  pairs: Record<string, Pair>;
};
const pairName = (s: string) => s.replace("_", "/");
const clock = (ts: number | string) =>
  new Date(typeof ts === "string" ? ts : ts * 1000)
    .toISOString()
    .slice(0, 19)
    .replace("T", " ");
const money = (n: number) => <span className={tone(n)}>{signed(n)}</span>;
const stamp = (ts: number) => clock(ts).slice(5, 16);
const spread = (p: Pair) =>
  p?.quote?.ask && p.quote.bid
    ? fmt((p.quote.ask - p.quote.bid) / p.pip, 1)
    : "—";

function useFeed() {
  const [state, update] = useState<State>();
  const [mode, set] = useState("连接中");
  const [problem, error] = useState("");
  useEffect(() => {
    let active = true,
      ws: WebSocket | undefined,
      last = 0,
      polling = false,
      next = 0;
    function receive(data: State, source: string) {
      if (!active) return;
      last = Date.now();
      update((old) => (old && old.time > data.time ? old : data));
      set(source);
      error("");
    }
    async function poll() {
      if (polling) return;
      polling = true;
      try {
        const data = await api<State>("live/status");
        if (!ws || ws.readyState !== WebSocket.OPEN || Date.now() - last > 3000)
          receive(data, "HTTP 轮询");
      } catch (e) {
        if (active) error((e as Error).message);
      } finally {
        polling = false;
      }
    }
    function connect() {
      const url = new URL("/api/live/ws", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("workspace", workspace);
      ws = new WebSocket(url);
      ws.onmessage = (e) => receive(JSON.parse(e.data), "WebSocket");
      ws.onclose = () => {
        if (active) next = Date.now() + 6000;
      };
      ws.onerror = () => ws?.close();
    }
    void poll();
    connect();
    const id = setInterval(() => {
      const age = Date.now() - last;
      if (age > 3500) {
        set("等待重连");
        if (ws?.readyState === WebSocket.OPEN) ws.close();
      }
      if (ws?.readyState === WebSocket.CLOSED && Date.now() >= next) connect();
      if (age >= 1750) void poll();
    }, 1000);
    return () => {
      active = false;
      clearInterval(id);
      ws?.close();
    };
  }, []);
  return { state, mode, problem };
}

function Guide() {
  return (
    <Panel title="OANDA Practice">
      <p>
        请联系管理员在管理后台配置行情。用户无需提供 OANDA
        密钥。模拟交易只记录在个人账本，不向券商发送订单。
      </p>
    </Panel>
  );
}

function PricePlot({
  bars,
  p,
  digits,
  pos: positions,
}: {
  bars: ReturnType<typeof candles>;
  p: Pair;
  digits: number;
  pos: Position[];
}) {
  const container = useRef<HTMLDivElement>(null);
  const chart = useRef<charts.ECharts | null>(null);
  const [point, inspect] = useState<number>();
  const all = useRef(bars);
  all.current = bars;
  const selected = bars.find((b) => b.t === point) ?? bars.at(-1)!;
  const current = bars.at(-1)!;
  useEffect(() => {
    const node = container.current!;
    const instance = charts.init(node);
    chart.current = instance;
    const resize = new ResizeObserver(() => instance.resize());
    resize.observe(node);
    instance.setOption({
      animation: false,
      grid: { left: 8, right: 85, top: 20, bottom: 68, containLabel: false },
      xAxis: {
        type: "category",
        axisLine: { lineStyle: { color: "#dce6eb" } },
        axisTick: { show: false },
        axisLabel: { color: "#70849c", hideOverlap: true, fontSize: 11 },
      },
      yAxis: {
        position: "right",
        type: "value",
        scale: true,
        splitNumber: 6,
        axisLabel: {
          color: "#5e7387",
          formatter: (x: number) => fmt(x, digits),
        },
        splitLine: { lineStyle: { color: "#e6edf0", type: "dashed" } },
      },
      dataZoom: [
        {
          type: "inside",
          start: Math.max(0, 100 - 9000 / bars.length),
          end: 100,
          minValueSpan: 3,
        },
        {
          type: "slider",
          bottom: 6,
          height: 23,
          showDetail: false,
          brushSelect: false,
          borderColor: "#e2ebef",
          fillerColor: "#09887814",
        },
      ],
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "cross", label: { show: false } },
        showContent: false,
      },
      series: [
        {
          type: "candlestick",
          markLine: { data: [] },
          itemStyle: {
            color: "#dc4946",
            color0: "#00977e",
            borderColor: "#dc4946",
            borderColor0: "#00977e",
          },
        },
      ],
    });
    instance.getZr().on("mousemove", (e) => {
      const point = [e.offsetX, e.offsetY];
      if (instance.containPixel({ gridIndex: 0 }, point)) {
        const i = Math.round(
          instance.convertFromPixel({ xAxisIndex: 0 }, e.offsetX),
        );
        inspect(all.current[i]?.t);
      }
    });
    instance.getZr().on("globalout", () => inspect(undefined));
    return () => {
      resize.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);
  useEffect(() => {
    const levels: [string, number | undefined, string][] = [
      ["Ask", p.quote?.ask, "#dc4946"],
      ["Bid", p.quote?.bid, "#008976"],
    ];
    for (const pos of positions) {
      levels.push(["#" + pos.ticket + " 入场", pos.price, "#456aba"]);
      if (pos.stop)
        levels.push([
          "止损",
          pos.price * (1 - (pos.side * pos.stop) / 100),
          "#d68a23",
        ]);
      if (pos.take)
        levels.push([
          "止盈",
          pos.price * (1 + (pos.side * pos.take) / 100),
          "#7957c7",
        ]);
    }
    chart.current?.setOption({
      xAxis: { data: bars.map((b) => stamp(b.t)) },
      series: [
        {
          data: bars.map((b) => [b.open, b.close, b.low, b.high]),
          markLine: {
            precision: digits + 1,
            silent: true,
            symbol: ["none", "none"],
            lineStyle: { type: "dashed" },
            label: { show: false },
            data: levels.flatMap(([name, value, color]) =>
              value
                ? [
                    {
                      name,
                      yAxis: value,
                      lineStyle: { color },
                      label: {
                        show: name !== "Bid" && name !== "Ask",
                        formatter: name,
                        position: "insideStartTop",
                        color,
                      },
                    },
                  ]
                : [],
            ),
          },
        },
      ],
    });
  }, [bars, p, positions]);
  return (
    <>
      <div className="live-ohlc">
        <b>{stamp(selected.t)} UTC</b>
        <span>开 {fmt(selected.open, digits)}</span>
        <span>高 {fmt(selected.high, digits)}</span>
        <span>低 {fmt(selected.low, digits)}</span>
        <span>收 {fmt(selected.close, digits)}</span>
        <span>
          至最新 {signed((current.close / selected.close - 1) * 100, 3)}%
        </span>
        <span>{selected.confirmed ? "已确认" : "未确认或缺分钟"}</span>
      </div>
      <div ref={container} className="live-plot" />
    </>
  );
}

function MarketChart({
  symbol,
  p,
  pos,
}: {
  symbol: string;
  p: Pair;
  pos: Position[];
}) {
  const [span, period] = useState<Span>("M1");
  const [side, choose] = useState<Side>("bid");
  const [rows, save] = useState<Minute[]>([]);
  const [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    api<Minute[]>("live/bars/" + symbol)
      .then((r) => {
        if (active) {
          save(r);
          fail("");
        }
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [symbol, p.revision]);
  const bars = useMemo(
    () => candles(withLatest(rows, p.last), span, side),
    [rows, p.last, span, side],
  );
  const last = bars.at(-1);
  return (
    <Panel
      cls="live-chart"
      title={pairName(symbol)}
      actions={
        <>
          <select
            aria-label="K 线价格"
            value={side}
            onChange={(e) => choose(e.target.value as Side)}
          >
            <option value="bid">Bid · 卖出</option>
            <option value="ask">Ask · 买入</option>
            <option value="mid">Mid · 中间价</option>
          </select>
          {last && (
            <Export
              onClick={() =>
                download(symbol + "-" + span + "-" + side, [
                  ["UTC", side, "开", "高", "低", "收", "分钟数", "已确认"],
                  ...bars.map((b) => [
                    clock(b.t),
                    side,
                    b.open,
                    b.high,
                    b.low,
                    b.close,
                    b.minutes,
                    b.confirmed ? "是" : "否",
                  ]),
                ])
              }
            />
          )}
        </>
      }
    >
      <div className="live-period">
        <Tabs
          options={Object.keys(spans) as Span[]}
          value={span}
          onChange={period}
        />
        <span className="muted">
          {bars.length} 根 ·{" "}
          {last?.confirmed ? "已收线" : last ? "待确认" : "载入中"}
        </span>
      </div>
      {error || p.issue ? <p className="warning">{error || p.issue}</p> : null}
      {last ? (
        <PricePlot
          key={span + side + (bars.length > 5 ? "data" : "start")}
          bars={bars}
          digits={p.digits}
          p={p}
          pos={pos}
        />
      ) : (
        <div className="live-placeholder">等待 OANDA 分钟线…</div>
      )}
      <p className="live-hint">
        红涨绿跌　<span>┄ Ask</span>　<em>┄ Bid</em>
        　拖动或滚轮缩放。未收线时按采样报价更新，收线后用官方 M1
        校正。缺失分钟不插值。
      </p>
    </Panel>
  );
}

function Ticket({
  a,
  p,
  symbol,
  available,
  created,
  currencies,
}: {
  a?: Account;
  p?: Pair;
  symbol: string;
  available: boolean;
  created: (id: number) => void;
  currencies: string[];
}) {
  const [cash, fund] = useState(100000),
    [fee, charge] = useState(0),
    [rate, finance] = useState(0);
  const [name, rename] = useState(""),
    [ccy, choose] = useState(
      currencies.includes("USD") ? "USD" : symbol.slice(4),
    );
  const [max, limit] = useState(100),
    [line, setLine] = useState(50),
    [lots, quantity] = useState(0.1),
    [manual, setManual] = useState(false);
  const [terms, size] = useState<Terms>({
    leverage: Math.min(a?.config.maxLeverage ?? 5, 5),
    allocation: 10,
    stop: 0,
    take: 0,
  });
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  const disabled =
    !!a?.pending ||
    busy ||
    !available ||
    !!a?.stale ||
    (a?.free ?? 0) <= 0 ||
    !a?.tradable.includes(symbol);
  async function run(action: string) {
    wait(true);
    fail("");
    try {
      if (!a) {
        const result = await api<{ id: number }>("live/accounts", {
          symbol,
          name,
          currency: ccy,
          initial: cash,
          fee,
          financing: rate,
          maxLeverage: max,
          liquidation: line,
        });
        created(result.id);
      } else
        await api("live/accounts/" + a.id, {
          action,
          version: a.version,
          symbol,
          terms: action === "cancel" ? undefined : terms,
          lots: manual && action !== "cancel" ? lots : undefined,
        });
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <Panel
      title={!a ? "新建盘中账户" : "市价模拟"}
      actions={
        <span className="tag neutral">{a?.config.currency || ccy} 结算</span>
      }
    >
      <form
        className="lab-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!a) void run("create");
        }}
      >
        {!a ? (
          <>
            <label>
              账户名称
              <input
                value={name}
                maxLength={40}
                onChange={(e) => rename(e.target.value)}
              />
            </label>
            <div className="fields">
              <label>
                结算币种
                <select value={ccy} onChange={(e) => choose(e.target.value)}>
                  {currencies.map((c) => (
                    <option key={c}>{c}</option>
                  ))}
                </select>
              </label>
              <Field
                title="起始资金"
                min={100}
                max={1e9}
                value={cash}
                onChange={fund}
              />
              <Field
                title="最大杠杆"
                min={1}
                max={100}
                step="1"
                value={max}
                onChange={limit}
              />
              <Field
                title="强平线 %"
                min={1}
                max={100}
                value={line}
                onChange={setLine}
              />
              <Field
                title="单次手续费"
                min={0}
                max={100000}
                value={fee}
                onChange={charge}
              />
              <Field
                title="年持仓成本 %"
                min={0}
                max={100}
                value={rate}
                onChange={finance}
              />
            </div>
            <button className="primary" disabled={busy || !p || p.cached}>
              创建虚拟账户
            </button>
            <small>
              所有已订阅品种共用本账户资金。切换图表不影响已有仓位。
            </small>
          </>
        ) : (
          <>
            <div className="lab-row">
              <b>{pairName(symbol)}</b>
              <span>点差 {p ? spread(p) : "—"} pip</span>
            </div>
            <Tabs
              options={["按保证金", "按手数"]}
              value={manual ? "按手数" : "按保证金"}
              onChange={(v) => setManual(v === "按手数")}
            />
            {manual ? (
              <>
                <div className="fields">
                  <Field
                    title="交易手数"
                    value={lots}
                    onChange={quantity}
                    min={0.00001}
                    max={100000}
                  />
                  <Field
                    title="杠杆倍数"
                    min={1}
                    max={a.config.maxLeverage}
                    step="1"
                    value={terms.leverage}
                    onChange={(v) => size({ ...terms, leverage: v })}
                  />
                  <Field
                    title="止损幅度 %"
                    value={terms.stop}
                    min={0}
                    max={99}
                    onChange={(v) => size({ ...terms, stop: v })}
                  />
                  <Field
                    title="止盈幅度 %"
                    value={terms.take}
                    min={0}
                    max={99}
                    onChange={(v) => size({ ...terms, take: v })}
                  />
                </div>
                <small>
                  {"每手 100,000 基础货币单位"} · {fmt(lots * 100000)}{" "}
                  {symbol.slice(0, 3)}
                </small>
              </>
            ) : (
              <Sizing
                multi
                value={terms}
                change={size}
                balance={a.balance}
                liquidation={a.config.liquidation}
                maxLeverage={a.config.maxLeverage}
              />
            )}
            <div className="lab-sides">
              {["long", "short"].map((act, i) => (
                <button
                  key={act}
                  type="button"
                  className={i ? "lab-sell" : "lab-buy"}
                  disabled={disabled}
                  onClick={(e) => {
                    if (e.currentTarget.form?.reportValidity()) void run(act);
                  }}
                >
                  {i ? (
                    <ArrowDownRight size={16} />
                  ) : (
                    <ArrowUpRight size={16} />
                  )}
                  {i ? "做空" : "做多"}{" "}
                  {fmt(i ? p?.quote?.bid : p?.quote?.ask, p?.digits)}
                </button>
              ))}
            </div>
            {a.order && (
              <div className="lab-row">
                <b>
                  {pairName(a.order.symbol)} ·{" "}
                  {a.order.action === "long"
                    ? "做多"
                    : a.order.action === "short"
                      ? "做空"
                      : "平仓"}
                </b>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => run("cancel")}
                >
                  撤销指令
                </button>
              </div>
            )}
            {a.equity <= 0 && !a.positions.length && (
              <b>净值耗尽，请另建账户。</b>
            )}
            {a.message && <strong role="status">{a.message}</strong>}
            {!available ? (
              <small>暂不可成交。需要最近 5 秒内的可交易双边报价。</small>
            ) : !a.tradable.includes(symbol) ? (
              <small>缺少可用的结算汇率</small>
            ) : null}
            <small>
              每次费用 {a.config.fee} · 年持仓成本 {a.config.financing}% ·{" "}
              {"按实际时间计费。指令等待下一笔有效报价，5 秒超时取消。"}
            </small>
          </>
        )}
        {error && (
          <div role="alert" className="warning">
            {error}
          </div>
        )}
      </form>
    </Panel>
  );
}

function Holdings({
  a,
  pick,
  connected,
}: {
  a: Account;
  pick: (symbol: string) => void;
  connected: boolean;
}) {
  const [part, adjust] = useState<Record<number, number>>({}),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  async function close(p: Position) {
    wait(true);
    fail("");
    try {
      await api("live/accounts/" + a.id, {
        version: a.version,
        action: "close",
        symbol: p.symbol,
        ticket: p.ticket,
        percent: part[p.ticket] ?? 100,
      });
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <Panel
      title={"当前持仓 · " + a.positions.length}
      actions={
        <span className="muted">
          {a.config.currency} · {a.config.maxLeverage}× · 强平线{" "}
          {a.config.liquidation}%
        </span>
      }
    >
      <div className="tools">
        <span>
          账户实际杠杆　
          {a.equity > 0
            ? fmt(a.positions.reduce((s, p) => s + p.notional, 0) / a.equity) +
              "×"
            : "—"}
        </span>
        <span>持仓费　{fmt(a.financing)}</span>
      </div>
      {a.stale && (
        <p className="warning">
          部分持仓缺少有效报价。净值含上次估值，暂停开仓。
        </p>
      )}
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {[
                "编号",
                "货币对",
                "方向",
                "净损益",
                "平仓比例 %",
                "操作",
                "数量",
                "开仓 UTC",
                "入场价",
                "平仓参考",
                "止损",
                "止盈",
                "杠杆",
                "开仓保证金占余额 %",
                "占用保证金",
                "名义头寸",
                "原币盈亏",
                "结算汇率",
                "持仓费",
                "双边费用",
              ].map((k) => (
                <th key={k}>{k}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {a.positions.map((p) => (
              <tr key={p.ticket}>
                <td>#{p.ticket}</td>
                <td>
                  <button onClick={() => pick(p.symbol)}>
                    {pairName(p.symbol)}
                  </button>
                </td>
                <td>{p.side === 1 ? "做多" : "做空"}</td>
                <td>{money(p.floatPnl)}</td>
                <td>
                  <input
                    aria-label="平仓比例"
                    type="number"
                    min={0.01}
                    max={100}
                    step="any"
                    value={part[p.ticket] ?? 100}
                    onChange={(e) =>
                      adjust({ ...part, [p.ticket]: Number(e.target.value) })
                    }
                  />
                </td>
                <td>
                  <button
                    disabled={busy || !connected || p.stale || !!a.pending}
                    onClick={() => close(p)}
                  >
                    平仓
                  </button>
                </td>
                <td>{fmt(p.units)}</td>
                <td>
                  {clock(p.day)} {p.gap ? "有间断" : ""}
                </td>
                <td>{fmt(p.price, 5)}</td>
                <td>{p.stale ? "报价过期" : fmt(p.exitPrice, 5)}</td>
                <td>
                  {p.stop
                    ? fmt(p.price * (1 - (p.side * p.stop) / 100), 5)
                    : "—"}
                </td>
                <td>
                  {p.take
                    ? fmt(p.price * (1 + (p.side * p.take) / 100), 5)
                    : "—"}
                </td>
                <td>{p.leverage}×</td>
                <td>{fmt(p.allocation)}</td>
                <td>{fmt(p.margin)}</td>
                <td>{fmt(p.notional)}</td>
                <td>
                  {fmt(p.native)} {p.symbol.slice(4)}
                </td>
                <td>{fmt(p.conversion, 8)}</td>
                <td>{fmt(p.financing)}</td>
                <td>{fmt(p.fees)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {a.gap && (
        <p className="warning">
          持仓期间报价有间隔，期间触发顺序无法还原，系统按恢复后的有效报价估值。
        </p>
      )}
      {!a.positions.length && <p>暂无持仓</p>}
      <small>
        各笔独立计提保证金，反向仓位不抵扣。净损益已扣持仓费和预计双边手续费。
      </small>
    </Panel>
  );
}

function Equity({ a }: { a: Account }) {
  const [points, save] = useState<[string, number][]>([]);
  const [error, fail] = useState("");
  const minute = a.day?.slice(0, 16);
  useEffect(() => {
    let active = true;
    api<[string, number][]>("live/accounts/" + a.id + "/equity")
      .then((values) => {
        if (active) {
          save(values);
          fail("");
        }
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [a.id, minute]);
  const series = points.filter((r) => r[0] !== minute);
  if (minute) series.push([minute, a.equity]);
  const start = a.config.initial;
  return (
    <Panel
      title="分钟净值"
      actions={
        series.length ? (
          <Export
            onClick={() =>
              download("盘中净值-" + a.id, [
                ["分钟 UTC", "结算币种", "净值", "累计盈亏"],
                ...series.map(([d, v]) => [
                  d,
                  a.config.currency,
                  v,
                  +(v - start).toFixed(2),
                ]),
              ])
            }
          />
        ) : null
      }
    >
      {error && <p>{error}</p>}
      {series.length > 0 && (
        <Chart
          height={178}
          labels={[
            "起始资金",
            ...series.map(([k]) => k.slice(5).replace("T", " ")),
          ]}
          lines={[
            { name: "账户净值", data: [start, ...series.map(([, v]) => v)] },
          ]}
        />
      )}
      <p>
        按发生估值的分钟保留最后一笔净值，含浮盈和预计平仓成本。展示最近 3,600
        个估值分钟，最大回撤按每笔有效报价计算。
      </p>
    </Panel>
  );
}

function Fills({ a, digits }: { a: Account; digits: number }) {
  const [rows, set] = useState<Deal[]>([]);
  const [error, fail] = useState("");
  useEffect(() => {
    let active = true;
    api<Deal[]>("live/accounts/" + a.id + "/trades")
      .then((r) => {
        if (active) {
          set(r);
          fail("");
        }
      })
      .catch((e) => {
        if (active) fail(e.message);
      });
    return () => {
      active = false;
    };
  }, [a.id, a.trades]);
  const columns = [
    "货币对",
    "开仓 UTC",
    "方向",
    "成交价",
    "平仓 UTC",
    "平仓价",
    "杠杆",
    "净损益",
    "余额",
    "触发原因",
    "报价间隔",
    "结算汇率",
  ];
  const values = (r: Deal) => [
    pairName(r.symbol || a.config.symbol),
    clock(r.day),
    r.side > 0 ? "做多" : "做空",
    r.price,
    clock(r.end),
    r.exit,
    r.leverage,
    r.pnl,
    r.balance,
    r.reason,
    r.gap ? "有" : "无",
    r.conversion ?? 1,
  ];
  return (
    <Panel
      title={"已平仓交易 · " + a.trades}
      actions={
        rows.length ? (
          <Export
            onClick={() =>
              download("盘中成交-" + a.id, [
                [
                  ...columns,
                  "结算币种",
                  "编号",
                  "数量",
                  "入场Bid",
                  "入场Ask",
                  "离场Bid",
                  "离场Ask",
                  "开仓保证金占余额 %",
                  "占用保证金",
                  "原币盈亏",
                  "双边费用",
                  "持仓费",
                ],
                ...rows.map((r) => [
                  ...values(r),
                  a.config.currency,
                  r.ticket,
                  r.units,
                  r.entryBid,
                  r.entryAsk,
                  r.exitBid,
                  r.exitAsk,
                  r.allocation,
                  r.margin,
                  r.native ?? r.units * r.side * (r.exit - r.price),
                  r.fees ?? 2 * a.config.fee,
                  r.financing,
                ]),
              ])
            }
          />
        ) : null
      }
    >
      {error ? (
        <p>{error}</p>
      ) : rows.length ? (
        <div className="scroll flows">
          <table>
            <thead>
              <tr>
                {columns.map((k) => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  {values(r).map((v, j) => (
                    <td key={j}>
                      {j === 7
                        ? money(r.pnl)
                        : typeof v === "number" && j !== 6
                          ? fmt(
                              v,
                              j === 11
                                ? 8
                                : j === 3 || j === 5
                                  ? r.symbol?.endsWith("JPY")
                                    ? 3
                                    : Math.max(5, digits)
                                  : 2,
                            )
                          : v}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>成交明细将保留当时的双边报价及平仓原因。</p>
      )}
    </Panel>
  );
}

export function LiveDesk({ initial }: { initial?: number }) {
  const { state: s, mode, problem } = useFeed();
  const [wanted, pick] = useState("");
  const [id, select] = useState(() => {
    try {
      return (
        initial ??
        (Number(sessionStorage.getItem("intraday-id:" + workspace)) || 0)
      );
    } catch {
      return 0;
    }
  });
  useEffect(() => {
    try {
      sessionStorage.setItem(
        "intraday-id:" + workspace,
        String(Math.max(id, 0)),
      );
    } catch {
      /* Optional. */
    }
  }, [id]);
  const [guide, toggle] = useState(false);
  const keys = Object.keys(s?.pairs ?? {});
  const accounts = s?.accounts ?? [];
  const selected = accounts.find((a) => a.id === id);
  const a =
    id < 0 ? undefined : (selected ?? (id === 0 ? accounts[0] : undefined));
  const symbol =
    wanted ||
    (a && keys.includes(a.config.symbol)
      ? a.config.symbol
      : keys[0] || a?.config.symbol || "");
  const p = s?.pairs[symbol];
  const ccy = a?.config.currency;
  const connected = mode === "WebSocket" || mode === "HTTP 轮询";
  const available = !!(connected && s?.connected && p?.tradable);
  const status = !s
    ? "连接中"
    : !s.configured
      ? "未启用"
      : !connected || !s.connected
        ? "等待行情连接"
        : available
          ? "可交易"
          : p?.quote && !p.quote.active
            ? "休市或不可交易"
            : "等待新报价";
  return (
    <>
      <div className="toolbar">
        <div className="market-caption">
          盘中模拟 <span>虚拟资金 · OANDA Practice</span>
        </div>
        <div className="tools">
          <span className={"live-badge" + (available ? " ok" : "")}>
            <Activity size={14} />
            {status}
          </span>
          {accounts.length > 0 && (
            <select
              className="lab-select"
              aria-label="盘中账户"
              value={a?.id ?? ""}
              onChange={(e) => {
                pick("");
                select(Number(e.target.value));
              }}
            >
              <option value="" disabled>
                选择已有账户
              </option>
              {accounts.map((x) => (
                <option key={x.id} value={x.id}>
                  #{x.id} {x.config.name ? x.config.name + " · " : ""}
                  {x.config.currency} ·{x.positions.length ? "持仓" : "空仓"} ·{" "}
                  {fmt(x.equity)}
                </option>
              ))}
            </select>
          )}
          {a && p && (
            <button
              onClick={() => {
                pick(symbol);
                select(-1);
              }}
            >
              <Plus size={15} />
              新建账户
            </button>
          )}
          {s?.configured && (
            <button onClick={() => toggle(!guide)}>
              <Settings2 size={15} />
              行情配置
              <ChevronDown size={14} />
            </button>
          )}
        </div>
      </div>
      {(problem || s?.error) && (
        <div className="warning" role="alert">
          {problem || s?.error}
        </div>
      )}
      {s && (!s.configured || guide) && <Guide />}
      {s?.configured && (
        <div className="live-info">
          <span>终端连接　{mode}</span>
          <span>行情流　{s.connected ? "已连接" : "连接中"}</span>
          <span>重连　{s.reconnects} 次</span>
          <span>报价时间　{p?.quote ? clock(p.quote.ts) + " UTC" : "—"}</span>
          <span>
            报价距今　
            {p?.quote ? fmt(Math.max(0, s.time - p.quote.ts), 1) + " 秒" : "—"}
          </span>
          {!!s.unsupported.length && (
            <span>
              当前账户未提供　{s.unsupported.map(pairName).join("、")}
            </span>
          )}
        </div>
      )}
      {keys.length > 0 && (
        <div className="live-watch">
          {keys.map((k) => {
            const info = s!.pairs[k];
            return (
              <button
                key={k}
                aria-pressed={symbol === k}
                onClick={() => {
                  pick(k);
                }}
              >
                <b>{pairName(k)}</b>
                <small>
                  {connected && info.tradable
                    ? spread(info) + " pip"
                    : "仅查看"}
                </small>
                <span className="down">
                  <small>Bid</small> {fmt(info.quote?.bid, info.digits)}
                </span>
                <span className="up">
                  <small>Ask</small> {fmt(info.quote?.ask, info.digits)}
                </span>
              </button>
            );
          })}
        </div>
      )}
      {a && (
        <Metrics
          items={[
            [ccy + " 净值", fmt(a.equity)],
            ["累计盈亏", money(a.equity - a.config.initial)],
            ["收益率", signed(100 * (a.equity / a.config.initial - 1)) + "%"],
            ["最大回撤", fmt(a.drawdown) + "%"],
          ]}
        />
      )}
      {symbol && (
        <div className="live-layout">
          <div className="stack">
            {p ? (
              <MarketChart
                key={symbol}
                symbol={symbol}
                p={p}
                pos={a?.positions.filter((v) => v.symbol === symbol) ?? []}
              />
            ) : (
              <Panel title={pairName(symbol)}>
                <p>
                  当前行情源未连接该品种。保留上次估值，恢复订阅后继续处理。
                </p>
              </Panel>
            )}
            {a && (
              <Metrics
                items={[
                  ["余额", fmt(a.balance)],
                  ["占用保证金", fmt(a.margin)],
                  ["可用资金", fmt(a.free)],
                  ["保证金率", a.ratio == null ? "—" : fmt(a.ratio) + "%"],
                ]}
              />
            )}
          </div>
          <Ticket
            key={a ? "book" + a.id : "new" + keys.join(",")}
            currencies={[...new Set(keys.flatMap((k) => k.split("_")))]}
            p={p}
            symbol={symbol}
            a={a}
            available={available}
            created={(newId) => {
              pick(symbol);
              select(newId);
            }}
          />
        </div>
      )}
      {a && (
        <Holdings
          a={a}
          key={"pos" + a.id}
          pick={pick}
          connected={!!(connected && s?.connected)}
        />
      )}
      {a && <Fills a={a} key={"fills" + a.id} digits={p?.digits ?? 5} />}
      {a?.day && <Equity key={"equity" + a.id} a={a} />}
      <Panel title="模拟成交规则">
        <p>
          开多按 Ask 买入、平多按 Bid
          卖出，开空方向相反。使用报价中的动态点差。服务器逐笔检查止损、止盈和
          账户保证金强平线，不依赖页面刷新。OANDA 每品种每秒最多推送 4
          次，期间极值可能被跳过。断流期间暂停成交，无法还原漏掉的触发。模拟未计市场冲击或真实掉期。
        </p>
      </Panel>
    </>
  );
}
