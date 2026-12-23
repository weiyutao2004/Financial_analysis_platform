import { useEffect, useMemo, useRef, useState } from "react";
import { candleInside, followLatest, latestRange } from "./candleZoom";
import * as charts from "echarts/core";
import { CandlestickChart } from "echarts/charts";
import { DataZoomComponent, MarkLineComponent } from "echarts/components";
import { Settings2 } from "lucide-react";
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
} from "./common";
import { DeleteSimulation } from "./DeleteSimulation";
import { Dialog } from "./Dialog";
import { groupPositions, liveGroups, positionCount } from "./positions";
import { tr } from "./i18n";
import { type Terms } from "./Trading";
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
  lots: number;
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
type FxOrder = {
  requestId: string;
  symbol: string;
  action: "long" | "short" | "close";
  lots: number;
  after: number;
  until: number | null;
  state: "pending" | "filled" | "expired" | "cancelled" | "rejected";
  finished?: number;
  reason?: string;
  fill?: { price: number; ts: number };
};
type Account = {
  id: number;
  config: {
    currency: string;
    name: string;
    lotSize: number;
    leverage: number;
    symbol: string;
    fee: number;
    financing: number;
    initial: number;
    waitMode: "timed" | "next";
    waitSeconds: number | null;
  };
  positions: Position[];
  stale: boolean;
  conversions: Record<string, number>;
  tradable: string[];
  order?: FxOrder;
  lastRequest?: string;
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
  quoteAge: number;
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
    const initial = latestRange(bars.length, 90);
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
          id: candleInside,
          ...initial,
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
    followLatest(instance, initial);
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
    const levels: [string, number | undefined, string, string?][] = [
      ["Ask", p.quote?.ask, "#dc4946"],
      ["Bid", p.quote?.bid, "#008976"],
    ];
    for (const group of groupPositions(positions)) {
      levels.push([
        tr(group.side > 0 ? "多头均价" : "空头均价"),
        group.price,
        group.side > 0 ? "#456aba" : "#af527e",
        group.side > 0 ? "insideStartTop" : "insideEndTop",
      ]);
    }
    for (const pos of positions) {
      if (pos.stop)
        levels.push([
          "#" + pos.ticket + " " + tr("止损"),
          pos.price * (1 - (pos.side * pos.stop) / 100),
          "#d68a23",
        ]);
      if (pos.take)
        levels.push([
          "#" + pos.ticket + " " + tr("止盈"),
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
            data: levels.flatMap(([name, value, color, position]) =>
              value
                ? [
                    {
                      name,
                      yAxis: value,
                      lineStyle: { color },
                      label: {
                        show: name !== "Bid" && name !== "Ask",
                        formatter: name,
                        position: position ?? "insideStartTop",
                        backgroundColor: "rgba(255,255,255,.85)",
                        padding: [1, 3],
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
      title={
        <>
          {pairName(symbol)}
          <small className="fx-extra">
            {p.quote ? clock(p.quote.ts).slice(11) + " UTC" : ""}
          </small>
        </>
      }
      actions={
        <>
          <div className="live-period">
            <Tabs
              options={Object.keys(spans) as Span[]}
              value={span}
              onChange={period}
            />
            <span className="muted">
              {bars.length} 根 ·{" "}
              {last?.confirmed ? "已收线" : last ? "待确认" : "载入中"}　
              {spread(p)} pips
            </span>
          </div>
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
    </Panel>
  );
}

// Keep the same id when the server might have committed before a lost response.
function useSubmitOrder() {
  const outstanding = useRef(new Map<string, string>());
  return async (
    a: Account,
    command: { action: string; [key: string]: unknown },
  ) => {
    const key = JSON.stringify([a.id, a.version, command]);
    const requestId =
      command.action === "cancel"
        ? a.order?.requestId
        : (outstanding.current.get(key) ??
          Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
            n.toString(16).padStart(8, "0"),
          ).join(""));
    if (!requestId) return;
    outstanding.current.set(key, requestId);
    const response = await api<{ order: FxOrder }>("live/accounts/" + a.id, {
      ...command,
      version: a.version,
      requestId,
    });
    outstanding.current.delete(key);
    return response.order;
  };
}

function orderClock(o: FxOrder, now: number) {
  if (o.until != null)
    return tr("剩余") + " " + Math.max(0, Math.ceil(o.until - now)) + " s";
  return tr("已等待") + " " + Math.max(0, Math.floor(now - o.after)) + " s";
}

function Orders({ a, now }: { a: Account; now: number }) {
  const [rows, set] = useState<FxOrder[]>([]),
    [busy, wait] = useState(false),
    [error, warn] = useState("");
  const send = useSubmitOrder();
  useEffect(() => {
    const controller = new AbortController();
    let retry: number | undefined;
    async function load() {
      try {
        const data = await api<FxOrder[]>(
          "live/accounts/" + a.id + "/orders",
          undefined,
          "GET",
          controller.signal,
        );
        if (!controller.signal.aborted) {
          set(data);
          warn("");
        }
      } catch (e) {
        if (!controller.signal.aborted) {
          warn((e as Error).message);
          retry = window.setTimeout(load, 5000);
        }
      }
    }
    void load();
    return () => {
      clearTimeout(retry);
      controller.abort();
    };
  }, [a.id, a.order?.requestId, a.lastRequest]);
  async function cancel() {
    wait(true);
    warn("");
    try {
      await send(a, { action: "cancel" });
    } catch (e) {
      warn((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const list = [
    ...(a.order ? [a.order] : []),
    ...rows.filter(
      (o) => o.state !== "pending" && o.requestId !== a.order?.requestId,
    ),
  ];
  const labels = {
    pending: "待成交",
    filled: "已成交",
    expired: "已超时",
    cancelled: "已取消",
    rejected: "已拒绝",
  };
  return (
    <>
      {error && <p className="warning">{error}</p>}
      <table className="fx-positions">
        <thead>
          <tr>
            {[
              "品种",
              "方向",
              "手数",
              "提交时间 UTC",
              "等待方式",
              "状态",
              "成交价",
              "操作 / 原因",
            ].map((k) => (
              <th key={k}>{tr(k)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {list.map((o) => (
            <tr key={o.requestId} title={o.requestId}>
              <td>{pairName(o.symbol)}</td>
              <td>
                {tr({ long: "买入", short: "卖出", close: "平仓" }[o.action])}
              </td>
              <td>{fmt(o.lots)}</td>
              <td>{clock(o.after)}</td>
              <td>
                {o.until == null ? tr("持续等待") : o.until - o.after + " s"}
              </td>
              <td>
                {tr(labels[o.state])}{" "}
                {o.state === "pending" && orderClock(o, now)}
              </td>
              <td>{o.fill ? fmt(o.fill.price, 5) : "—"}</td>
              <td>
                {o.state === "pending" ? (
                  <button disabled={busy} onClick={cancel}>
                    撤单
                  </button>
                ) : (
                  tr(o.reason ?? "—")
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {!list.length && <p className="muted">暂无订单</p>}
    </>
  );
}

function Create({
  quoteAge,
  symbol,
  currencies,
  close,
  created,
}: {
  symbol: string;
  currencies: string[];
  quoteAge: number;
  close: () => void;
  created: (n: number) => void;
}) {
  const [cfg, set] = useState({
    name: "",
    currency: currencies.includes("USD") ? "USD" : symbol.slice(4),
    initial: 10000,
    waitMode: "timed",
    waitSeconds: 5,
    leverage: 100,
    lotSize: 100000,
    fee: 0,
    financing: 0,
  });
  const [error, fail] = useState(""),
    [busy, wait] = useState(false);
  async function submit() {
    wait(true);
    try {
      const r = await api<{ id: number }>("live/accounts", { symbol, ...cfg });
      created(r.id);
    } catch (e) {
      fail((e as Error).message);
      wait(false);
    }
  }
  return (
    <Dialog title="开设盘中账户" close={close}>
      <form
        className="hc-form"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <label>
          账户名称
          <input
            value={cfg.name}
            maxLength={40}
            placeholder="可选"
            onChange={(e) => set({ ...cfg, name: e.target.value })}
          />
        </label>
        <label>
          结算币种
          <select
            value={cfg.currency}
            onChange={(e) => set({ ...cfg, currency: e.target.value })}
          >
            {currencies.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        </label>
        <Field
          title="初始资金"
          value={cfg.initial}
          min={100}
          max={1e9}
          onChange={(initial) => set({ ...cfg, initial })}
        />
        <Field
          title="账户杠杆（1–500 倍）"
          min={1}
          max={500}
          step="1"
          value={cfg.leverage}
          onChange={(leverage) => set({ ...cfg, leverage })}
        />
        <Field
          title="每手基础货币单位"
          min={1000}
          max={1000000}
          step="1"
          value={cfg.lotSize}
          onChange={(lotSize) => set({ ...cfg, lotSize })}
        />
        <fieldset className="fx-wait-mode">
          <legend>订单执行</legend>
          <label>
            <input
              type="radio"
              name="waitMode"
              checked={cfg.waitMode === "timed"}
              onChange={() => set({ ...cfg, waitMode: "timed" })}
            />
            限时等待成交
          </label>
          {cfg.waitMode === "timed" && (
            <Field
              title="超时撤单（秒）"
              min={1}
              max={120}
              step="1"
              value={cfg.waitSeconds}
              onChange={(waitSeconds) => set({ ...cfg, waitSeconds })}
            />
          )}
          <label>
            <input
              type="radio"
              name="waitMode"
              checked={cfg.waitMode === "next"}
              onChange={() => set({ ...cfg, waitMode: "next", waitSeconds: 5 })}
            />
            持续等待下一笔有效报价
          </label>
          {cfg.waitMode === "next" && (
            <small>
              断线、重启及休市后继续等待，恢复交易时可能跳空。成交前可手动撤单。
            </small>
          )}
          <small>
            {tr("平台报价有效期")} · {quoteAge} {tr("秒")}
          </small>
        </fieldset>
        <details>
          <summary>费用设置</summary>
          <Field
            title="单边每笔费用"
            min={0}
            value={cfg.fee}
            onChange={(fee) => set({ ...cfg, fee })}
          />
          <Field
            title="年持仓费 (%)"
            min={0}
            max={100}
            value={cfg.financing}
            onChange={(financing) => set({ ...cfg, financing })}
          />
        </details>
        <p>
          初始保证金率　
          <b>
            {cfg.leverage >= 1 && cfg.leverage <= 500
              ? fmt(100 / cfg.leverage, 3) + "%"
              : "—"}
          </b>
        </p>
        <small>
          全品种共用，开户后参数锁定。权益 ≤ 0 时全部强平，跳空可能产生负余额。
        </small>
        {error && <div className="warning">{error}</div>}
        <button
          className="primary"
          disabled={
            busy ||
            !Object.values(cfg).every(
              (v) => typeof v === "string" || Number.isFinite(v),
            )
          }
        >
          确认开户
        </button>
      </form>
    </Dialog>
  );
}

function Ticket({
  a,
  p,
  symbol,
  available,
  create,
}: {
  a?: Account;
  p: Pair;
  symbol: string;
  available: boolean;
  create: () => void;
}) {
  const send = useSubmitOrder();
  const [lots, size] = useState(0.1),
    [stop, loss] = useState(0),
    [take, profit] = useState(0);
  const [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [more, show] = useState(false);
  if (!a)
    return (
      <div className="hc-row">
        <button className="primary" disabled={p.cached} onClick={create}>
          开设模拟账户
        </button>
        <small>一个账户交易所有已订阅品种</small>
      </div>
    );
  const c = a.config;
  const ask = p.quote?.ask,
    bid = p.quote?.bid,
    conversion = a.conversions[symbol];
  const ready = available && !!conversion && !a.stale && !!ask && !!bid;
  const valid =
    lots >= 0.01 &&
    lots <= 1e5 &&
    Math.abs(Math.round(lots * 100) - lots * 100) < 1e-6 &&
    [stop, take].every((v) => v >= 0 && v <= 99);
  const m = (px: number) =>
    (lots *
      c.lotSize *
      (symbol.slice(0, 3) === c.currency ? 1 : px * conversion)) /
    c.leverage;
  const submit = async (action: string) => {
    wait(true);
    fail("");
    try {
      await send(a, {
        symbol,
        action,
        ...(action === "cancel" ? {} : { lots, stop, take }),
      });
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  };
  const order = (dir: string, px: number | undefined) => (
    <button
      className={dir === "long" ? "buy" : "sell"}
      disabled={
        !ready ||
        busy ||
        !!a.pending ||
        !valid ||
        !px ||
        m(px) > a.free ||
        a.balance <= 0
      }
      onClick={() => submit(dir)}
    >
      {dir === "long" ? "买入" : "卖出"}　{px ? fmt(px, p.digits) : "—"}
    </button>
  );
  return (
    <>
      <div className="hc-row fx-order">
        {order("short", bid)}
        <label>
          手数
          <input
            type="number"
            aria-label="手数"
            value={Number.isFinite(lots) ? lots : ""}
            min=".01"
            step=".01"
            max={100000}
            onChange={(e) => size(e.target.valueAsNumber)}
          />
        </label>
        {order("long", ask)}
        <button className="fx-more" title="止损止盈" onClick={() => show(true)}>
          <Settings2 size={15} />
          {stop || take ? stop + "% / " + take + "%" : "止损止盈"}
        </button>
        {a.pending ? (
          <button disabled={busy} onClick={() => submit("cancel")}>
            撤单 · {a.order?.symbol}
          </button>
        ) : (
          <small className="hc-end">
            {!valid ? (
              "手数步长 0.01，请检查止损止盈"
            ) : a.stale ? (
              "持仓估值过期，暂停开仓"
            ) : !ready ? (
              "等待有效双边报价和结算汇率"
            ) : m(bid!) > a.free ? (
              "可用保证金不足"
            ) : (
              <>
                预计保证金{" "}
                <b>
                  {fmt(m(bid!))}
                  {fmt(m(ask!)) !== fmt(m(bid!))
                    ? " ~ " + fmt(m(ask!))
                    : ""}{" "}
                  {c.currency}
                </b>
              </>
            )}
          </small>
        )}
      </div>
      {more && (
        <Dialog title="止损止盈" close={() => show(false)}>
          <div className="hc-form">
            <Field
              title="止损 (%)"
              value={stop}
              min={0}
              max={99}
              onChange={loss}
            />
            <Field
              title="止盈 (%)"
              value={take}
              min={0}
              max={99}
              onChange={profit}
            />
            <small>
              相对成交价格的百分比。0 表示关闭，应用到本品种后续新订单。
            </small>
            <button className="primary" onClick={() => show(false)}>
              完成
            </button>
          </div>
        </Dialog>
      )}
      {error && (
        <div className="fx-error" role="alert" onClick={() => fail("")}>
          {error} ×
        </div>
      )}
    </>
  );
}

function Holdings({
  a,
  pick,
  connected,
}: {
  a: Account;
  pick: (s: string) => void;
  connected: boolean;
}) {
  const [target, select] = useState<{
      key: string;
      version: number;
      ticket?: number;
    }>(),
    [part, set] = useState(0),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const send = useSubmitOrder();
  const groups = liveGroups(a.positions);
  const group =
    target?.version === a.version
      ? groups.find((p) => p.key === target.key)
      : undefined;
  const leg = group?.tickets.find((p) => p.ticket === target?.ticket);
  const cur = target?.ticket ? leg : group;
  const available = Math.round((cur?.lots ?? 0) * 100);
  const count = Math.round(part * 100);
  const valid =
    count > 0 && count <= available && Math.abs(count - part * 100) < 1e-6;
  const partial = valid && count < available;
  const close = async () => {
    if (!cur || !valid) return;
    wait(true);
    fail("");
    try {
      await send(a, {
        action: "close",
        symbol: cur.symbol,
        ...(leg ? { ticket: leg.ticket } : { side: cur.side }),
        lots: count / 100,
      });
      select(undefined);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  };
  const disabled = (p: { stale?: boolean }) =>
    busy || !connected || p.stale || !!a.pending;
  if (!a.positions.length) return <div className="fx-empty">暂无持仓</div>;
  return (
    <>
      {error && !cur && <p className="warning">{error}</p>}
      <table className="fx-positions">
        <thead>
          <tr>
            <th>品种</th>
            <th>方向</th>
            <th>手数</th>
            <th className="fx-extra">开仓均价</th>
            <th className="fx-extra">平仓报价</th>
            <th className="fx-extra">占用保证金</th>
            <th>浮动盈亏</th>
            <th>操作</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((p) => (
            <tr key={p.key}>
              <td>
                <button className="fx-link" onClick={() => pick(p.symbol)}>
                  {pairName(p.symbol)}
                </button>
              </td>
              <td>
                {p.side > 0 ? "买入" : "卖出"}
                {p.tickets.length > 1 && (
                  <small> · {p.tickets.length} 笔</small>
                )}
              </td>
              <td>{fmt(p.lots, 2)}</td>
              <td className="fx-extra">{fmt(p.price, 5)}</td>
              <td className="fx-extra">
                {p.stale ? "—" : fmt(p.exitPrice, 5)}
              </td>
              <td className="fx-extra">{fmt(p.margin)}</td>
              <td>{p.stale ? "报价过期" : money(p.floatPnl)}</td>
              <td>
                <button
                  onClick={() => {
                    select({
                      key: p.key,
                      version: a.version,
                      ticket:
                        p.tickets.length === 1
                          ? p.tickets[0].ticket
                          : undefined,
                    });
                    set(p.lots);
                    fail("");
                  }}
                >
                  平仓
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {cur && group && (
        <Dialog
          title={
            tr("平仓") +
            " · " +
            pairName(cur.symbol) +
            " · " +
            tr(cur.side > 0 ? "做多" : "做空") +
            (leg ? "　#" + leg.ticket : "")
          }
          close={() => select(undefined)}
        >
          <div className="hc-form">
            {group.tickets.length > 1 && (
              <>
                <label className="fx-target">
                  平仓范围
                  <select
                    value={leg?.ticket ?? 0}
                    onChange={(e) => {
                      const ticket = Number(e.target.value) || undefined;
                      select({ key: group.key, version: a.version, ticket });
                      set(
                        group.tickets.find((p) => p.ticket === ticket)?.lots ??
                          group.lots,
                      );
                      fail("");
                    }}
                  >
                    <option value={0}>
                      同向全部 · {group.tickets.length} 笔 ·{" "}
                      {fmt(group.lots, 2)} 手
                    </option>
                    {group.tickets.map((p) => (
                      <option key={p.ticket} value={p.ticket}>
                        #{p.ticket} · {fmt(p.lots, 2)} 手 @ {fmt(p.price, 5)}
                      </option>
                    ))}
                  </select>
                </label>
                {!leg && (
                  <small>
                    先平最早开仓的持仓，逐笔计费。选择单笔可查看止损和止盈。
                  </small>
                )}
              </>
            )}
            {leg && (
              <small>
                {clock(leg.day)} UTC · {leg.gap ? "有间断" : "开仓"}
              </small>
            )}
            <div className="hc-row">
              {leg ? "开仓价 / 平仓报价" : "开仓均价 / 平仓报价"}
              <b className="hc-end">
                {fmt(cur.price, 5)} / {cur.stale ? "—" : fmt(cur.exitPrice, 5)}
              </b>
            </div>
            {leg && (
              <div className="hc-row">
                止损 / 止盈{" "}
                <b className="hc-end">
                  {leg.stop
                    ? fmt(cur.price * (1 - (cur.side * leg.stop) / 100), 5)
                    : "—"}{" "}
                  /{" "}
                  {leg.take
                    ? fmt(cur.price * (1 + (cur.side * leg.take) / 100), 5)
                    : "—"}
                </b>
              </div>
            )}
            <div className="hc-row">
              名义本金 / 保证金{" "}
              <b className="hc-end">
                {fmt(cur.notional)} / {fmt(cur.margin)}
              </b>
            </div>
            {leg && (
              <div className="hc-row">
                原币盈亏 / 结算汇率{" "}
                <b className="hc-end">
                  {fmt(leg.native)} / {fmt(leg.conversion, 8)}
                </b>
              </div>
            )}
            <div className="hc-row">
              持仓费 / 双边费用{" "}
              <b className="hc-end">
                {fmt(cur.financing)} / {fmt(cur.fees)}
              </b>
            </div>
            <div className="hc-row">
              <Field
                title="平仓手数"
                min={0.01}
                max={cur.lots}
                step="0.01"
                value={part}
                onChange={set}
              />
              {[25, 50, 75, 100].map((pct) => {
                const size = Math.floor((available * pct) / 100);
                return (
                  <button
                    key={pct}
                    disabled={!size}
                    onClick={() => set(size / 100)}
                  >
                    {pct === 100 ? "全部" : pct + "%"}
                  </button>
                );
              })}
            </div>
            <div className="hc-row">
              当前持仓 / 平仓后剩余
              <b className="hc-end">
                {fmt(cur.lots, 2)} /{" "}
                {valid ? fmt((available - count) / 100, 2) : "—"} 手
              </b>
            </div>
            <small>按下一笔有效报价成交。每次平仓单独收取平仓费。</small>
            {!valid && (
              <p className="warning">手数按 0.01 递增，不能超过持仓。</p>
            )}
            {error && <p className="warning">{error}</p>}
            <button
              className="primary"
              onClick={close}
              disabled={disabled(cur) || !valid}
            >
              {partial ? "确认部分平仓" : "确认全部平仓"}
            </button>
          </div>
        </Dialog>
      )}
    </>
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
      title={
        <>
          <span>分钟净值</span>
          <small>
            收益 {signed((a.equity / start - 1) * 100)}% · 最大回撤{" "}
            {fmt(a.drawdown)}% · 保证金率{" "}
            {a.ratio === null ? "—" : fmt(a.ratio) + "%"}
          </small>
        </>
      }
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
    "平仓手数",
    "持仓编号",
  ];
  const values = (r: Deal) => [
    pairName(r.symbol),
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
    r.conversion,
    r.lots,
    r.ticket,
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
                  r.units,
                  r.entryBid,
                  r.entryAsk,
                  r.exitBid,
                  r.exitAsk,
                  r.allocation,
                  r.margin,
                  r.native,
                  r.fees,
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
                        : typeof v === "number" && j !== 6 && j !== 13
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
        (initial === -1 ? 0 : initial) ??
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
  const [removed, hide] = useState<number[]>([]);
  const accounts = (s?.accounts ?? []).filter(
    (row) => !removed.includes(row.id),
  );
  const selected = accounts.find((a) => a.id === id);
  const a = selected ?? (id === 0 ? accounts[0] : undefined);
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
  useEffect(() => {
    if (s && id > 0 && !selected) {
      const t = setTimeout(() => select(0), 4000);
      return () => clearTimeout(t);
    }
  }, [id, !!s, !!selected]);
  const [panel, choose] = useState("持仓"),
    [opening, open] = useState(initial === -1);
  const [events, log] = useState<{ id: number; at: string; text: string }[]>(
    [],
  );
  useEffect(() => {
    if (a?.message)
      log((rows) =>
        [{ id: a.id, at: clock(s!.time), text: a.message! }, ...rows].slice(
          0,
          100,
        ),
      );
  }, [a?.id, a?.message, a?.version]);
  const eligible = keys.filter((k) => !s?.pairs[k].cached);
  const currencies = Array.from(new Set(eligible.flatMap((k) => k.split("_"))));
  const issue =
    problem ||
    s?.error ||
    (s?.unsupported.length ? "未支持 " + s.unsupported.join(", ") : "");
  return (
    <div className="fx-terminal">
      <div className="hc-row fx-top">
        {accounts.length > 0 && (
          <select
            aria-label="盘中账户"
            value={a?.id ?? ""}
            onChange={(e) => {
              select(Number(e.target.value));
              choose("持仓");
            }}
          >
            {!a && (
              <option value="" disabled>
                切换已有账户
              </option>
            )}
            {accounts.map((c) => (
              <option key={c.id} value={c.id}>
                #{c.id} {c.config.name} · {c.config.currency}
              </option>
            ))}
          </select>
        )}
        {a && (
          <small className="fx-extra">
            {a.config.leverage}×　每手 {fmt(a.config.lotSize, 0)} 单位
          </small>
        )}
        <small
          className={"hc-end " + (available ? "fx-good" : "")}
          title={issue || mode}
        >
          ● {status}
        </small>
        <button onClick={() => toggle(true)}>账户规则</button>
        {a && (
          <DeleteSimulation
            key={a.id}
            path="live/accounts"
            id={a.id}
            version={a.version}
            name={a.config.name || a.config.currency}
            done={() => {
              hide((list) => [...list, a.id]);
              select(0);
              choose("持仓");
            }}
          />
        )}
        <button disabled={!eligible.length} onClick={() => open(true)}>
          ＋ 开户
        </button>
      </div>
      {opening && eligible.length > 0 && (
        <Create
          quoteAge={s!.quoteAge}
          symbol={eligible.includes(symbol) ? symbol : eligible[0]}
          currencies={currencies}
          close={() => open(false)}
          created={(n) => {
            select(n);
            open(false);
            choose("持仓");
          }}
        />
      )}
      {guide && (
        <Dialog title="账户规则" close={() => toggle(false)}>
          <div className="hc-form">
            {a && (
              <>
                <b>
                  {a.config.currency}　{a.config.leverage}×　权益 ≤ 0 时全部强平
                </b>
                <p>
                  每手 {fmt(a.config.lotSize, 0)} 单位基础货币 · 初始保证金率{" "}
                  {fmt(100 / a.config.leverage, 3)}%
                </p>
                <p>
                  {tr("平台报价有效期")} {s?.quoteAge} {tr("秒")} ·{" "}
                  {a.config.waitMode === "next"
                    ? tr("持续等待下一笔有效报价")
                    : tr("限时等待成交") +
                      " " +
                      a.config.waitSeconds +
                      " " +
                      tr("秒")}
                </p>
                <p>
                  单边每笔费用 {fmt(a.config.fee)} · 年持仓费{" "}
                  {a.config.financing}%
                </p>
              </>
            )}
            <p>
              点击买卖后按下一笔有效双边报价模拟成交。多头按 Bid 平仓，空头按
              Ask 平仓。反向持仓独立占用保证金。净盈亏已扣费用。
            </p>
            <p>
              断流期间暂停成交，按恢复后的新鲜报价检查风险。跳空可能产生负余额。未收线按采样报价更新，后续用官方
              M1 校正。
            </p>
            <small>
              OANDA Practice · {mode} · {s?.reconnects} 次重连
            </small>
            {issue && <p className="warning">{issue}</p>}
          </div>
        </Dialog>
      )}
      {!p ? (
        <div className="fx-empty">
          {s && !s.configured ? <Guide /> : issue || status}
          {a && (
            <div className="fx-bottom" key={a.id}>
              <Orders a={a} now={s!.time} />
            </div>
          )}
        </div>
      ) : (
        <>
          <div className="fx-center">
            <aside className="fx-watch">
              <div>
                <b>品种</b>
                <span>卖出</span>
                <span>买入</span>
              </div>
              {keys.map((k) => {
                const r = s!.pairs[k],
                  px = r.quote;
                return (
                  <button
                    key={k}
                    aria-pressed={symbol === k}
                    className={r.tradable && connected ? "" : "faded"}
                    onClick={() => pick(k)}
                    title={
                      px
                        ? clock(px.ts) + " UTC · " + spread(r) + " pips"
                        : r.issue
                    }
                  >
                    <b>{pairName(k)}</b>
                    <span>{px?.bid ? fmt(px.bid, r.digits) : "—"}</span>
                    <span>{px?.ask ? fmt(px.ask, r.digits) : "—"}</span>
                  </button>
                );
              })}
            </aside>
            <div className="fx-stage">
              <Ticket
                key={String(a?.id) + symbol}
                a={a}
                p={p}
                symbol={symbol}
                available={available}
                create={() => open(true)}
              />
              <MarketChart
                key={symbol}
                p={p}
                symbol={symbol}
                pos={a?.positions.filter((v) => v.symbol === symbol) ?? []}
              />
            </div>
          </div>
          {a && (
            <>
              <div className="hc-row fx-tabs">
                <Tabs
                  options={["持仓", "当前订单", "成交记录", "权益曲线", "日志"]}
                  value={panel}
                  onChange={choose}
                />
                <small className="hc-end" role="status">
                  {a.order
                    ? pairName(a.order.symbol) +
                      " · " +
                      orderClock(a.order, s!.time)
                    : a.stale
                      ? "持仓估值已过期"
                      : a.message ||
                        issue ||
                        positionCount(a.positions) + " 个持仓"}
                </small>
              </div>
              <div className="fx-bottom" key={a.id}>
                {panel === "持仓" ? (
                  <Holdings
                    a={a}
                    pick={pick}
                    connected={connected && !!s?.connected}
                  />
                ) : panel === "当前订单" ? (
                  <Orders a={a} now={s!.time} />
                ) : panel === "成交记录" ? (
                  <Fills a={a} digits={p.digits} />
                ) : panel === "权益曲线" ? (
                  <Equity a={a} />
                ) : (
                  <div className="fx-logs">
                    <small>本次会话 · UTC　{mode}</small>
                    {a.gap && <p>持仓期间有报价间断</p>}
                    {issue && <p>{issue}</p>}
                    {events
                      .filter((e) => e.id === a.id)
                      .map((e, i) => (
                        <p key={i}>
                          {e.at}　{e.text}
                        </p>
                      ))}
                  </div>
                )}
              </div>
              <div className="fx-summary">
                <span>
                  权益 {ccy}　<b>{fmt(a.equity)}</b>
                </span>
                <span>浮动盈亏　{money(a.floatPnl)}</span>
                <span>
                  已用保证金　<b>{fmt(a.margin)}</b>
                </span>
                <span>
                  可用保证金　<b>{fmt(a.free)}</b>
                </span>
                <span className="hc-end">
                  {a.stale ? (
                    "估值过期"
                  ) : a.equity > 0 ? (
                    <>
                      实际杠杆　
                      <b>
                        {fmt(
                          a.positions.reduce((v, p) => v + p.notional, 0) /
                            a.equity,
                        )}
                        ×
                      </b>
                    </>
                  ) : (
                    "权益 ≤ 0"
                  )}
                </span>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
