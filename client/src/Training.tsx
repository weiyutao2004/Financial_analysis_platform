import { groupPositions } from "./positions";
import { PositionGroup } from "./PositionGroup";
import { useEffect, useState } from "react";
import {
  api,
  Panel,
  Chart,
  Field,
  Metrics,
  fmt,
  signed,
  Export,
  download,
  tone,
  workspace,
  type Trace,
} from "./common";
import { Sizing, type Terms } from "./Trading";
import { PairPicker, dollarEuro } from "./FxMarket";
import { tr } from "./i18n";

const modes: Record<string, string> = {
  random: "完全随机盲测",
  dates: "指定日期盲测",
  open: "自定义复盘",
};
type Summary = {
  id: number;
  version: number;
  mode: string;
  symbol?: string;
  start?: string;
  end?: string;
  step: number;
  length: number;
  done: boolean;
  equity: number;
};
type Ticket = {
  ticket: number;
  entryStep: number;
  exitStep: number;
  price: number;
  exit: number;
  side: number;
  leverage: number;
  margin: number;
  stop: number;
  take: number;
  floatPnl: number;
  fees: number;
  financing: number;
  reason: string;
  balance: number;
  units?: number;
};
type Game = Summary & {
  path: [string, number][];
  warm: number;
  curve: number[];
  history: Ticket[];
  positions: Ticket[];
  initial: number;
  balance: number;
  free: number;
  margin: number;
  floatPnl: number;
  ratio: number | null;
  drawdown: number;
  cost?: number;
  payoff: number | null;
  wins: number;
  trades: number;
  notice?: string;
  fee: number;
  financing: number;
  spread: number;
  benchmarks?: Record<string, number | null>;
  snapshot?: number;
};
const pnl = (x: number) => <span className={tone(x)}>{signed(x)}</span>;
const pairLabel = (s: Summary) => s.symbol?.replace("_", "/") || tr("匿名品种");
const key = () => workspace + "-daily-training";
function remember(id: number) {
  try {
    sessionStorage.setItem(key(), String(id));
  } catch {
    /* optional */
  }
}
function lastGame() {
  try {
    return Number(sessionStorage.getItem(key())) || 0;
  } catch {
    return 0;
  }
}
function Report({ g }: { g: Game }) {
  const trades = [...g.history, ...g.positions];
  const labels = g.path.map((r) => r[0]),
    values = g.path.map((r) => r[1]),
    dates = labels.slice(g.warm);
  const markers = (name: string, side: number, color: string): Trace => {
    const data: (number | null)[] = values.map(() => null);
    for (const p of trades) {
      if (!side && p.exit) data[p.exitStep + g.warm] = p.exit;
      if (p.side === side) data[p.entryStep + g.warm] = p.price;
    }
    return { name, color, data, dots: true };
  };
  const cols = [
    "编号",
    "方向",
    "开仓",
    "入场价",
    "平仓",
    "平仓价",
    "杠杆",
    "手续费",
    "持仓费",
    "净损益",
    "余额",
    "原因",
  ];
  const rows = g.history.map((p) => [
    p.ticket,
    p.side > 0 ? "做多" : "做空",
    dates[p.entryStep],
    p.price,
    dates[p.exitStep],
    p.exit,
    p.leverage,
    p.fees,
    p.financing,
    p.floatPnl,
    p.balance,
    p.reason,
  ]);
  let peak = g.initial;
  const drawdown = g.curve.map((v) => {
    peak = Math.max(peak, v);
    return (100 * (peak - v)) / peak;
  });
  return (
    <>
      <Panel
        title={
          pairLabel(g) + " · " + tr(g.symbol ? "历史参考价" : "归一化走势")
        }
        actions={
          <b>{g.symbol ? g.start + " — " + g.end : tr("起始指数 100")}</b>
        }
      >
        <Chart
          labels={labels}
          lines={[
            { name: pairLabel(g), data: values, color: "#4869bc" },
            markers("做多", 1, "#d75542"),
            markers("做空", -1, "#00876c"),
            markers("平仓", 0, "#ad70c3"),
          ]}
          decimals={g.symbol ? 6 : 4}
        />
        <small>
          {g.warm} 期预热 ·{" "}
          {g.symbol ? tr("日度参考价") : tr("第 0 期开始决策")} ·{" "}
          {tr("单边点差")} {g.spread} bp · {tr("单次手续费")} {g.fee} ·{" "}
          {tr("年持仓成本 %")} {g.financing}
        </small>
      </Panel>
      <Panel title="账户净值">
        <Chart
          height={180}
          labels={dates}
          lines={[{ name: "账户净值", data: g.curve }]}
        />
      </Panel>
      {g.done && (
        <>
          <Panel
            title="交易复盘"
            actions={<span className="tag neutral">#{g.snapshot}</span>}
          >
            <Metrics
              items={[
                ["最大回撤", fmt(g.drawdown) + "%"],
                [
                  "盈利交易比例",
                  g.trades ? fmt((g.wins / g.trades) * 100) + "%" : "—",
                ],
                ["平均盈亏比", fmt(g.payoff ?? undefined)],
                ["交易成本", fmt(g.cost)],
              ]}
            />
            <Chart
              height={155}
              unit="%"
              labels={dates}
              lines={[{ name: "回撤", data: drawdown, color: "#ce6158" }]}
            />
            <div className="tools">
              <b>基准终值</b>
              <span>
                持续做多{" "}
                {g.benchmarks?.long != null ? fmt(g.benchmarks.long) : "—"}
              </span>
              <span>
                持续做空{" "}
                {g.benchmarks?.short != null ? fmt(g.benchmarks.short) : "—"}
              </span>
            </div>
            <p>
              基准按首个可成交日一倍全额开仓，沿用相同点差、费用和强平规则。分批平仓按每笔结算统计。交易成本含点差、手续费和持仓费。
            </p>
          </Panel>
        </>
      )}
      <Panel
        title={"成交明细 · " + rows.length}
        actions={
          g.done ? (
            <Export
              onClick={() =>
                download("历史模拟-" + g.id, [
                  [pairLabel(g), g.start, g.end],
                  cols,
                  ...rows,
                  [],
                  ["日期", "参考汇率", "净值", "回撤 %"],
                  ...dates.map((d, i) => [
                    d,
                    values[i + g.warm],
                    g.curve[i],
                    drawdown[i],
                  ]),
                ])
              }
            />
          ) : null
        }
      >
        <div className="scroll flows">
          <table>
            <thead>
              <tr>
                {cols.map((c) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, i) => (
                <tr key={i}>
                  {row.map((v, j) => (
                    <td key={j}>
                      {typeof v === "number" && [3, 5].includes(j)
                        ? fmt(v, 6)
                        : v}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </>
  );
}

export function Training({ snapshot }: { snapshot?: number }) {
  const [items, list] = useState<Summary[]>([]),
    [game, set] = useState<Game>(),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const [mode, choose] = useState("random"),
    [pair, change] = useState(dollarEuro),
    [length, period] = useState(60),
    [start, from] = useState(""),
    [end, to] = useState("");
  const [initial, fund] = useState(100000),
    [spread, cost] = useState(2),
    [fee, charge] = useState(0),
    [financing, rate] = useState(0);
  const [terms, size] = useState<Terms>({
      leverage: 5,
      allocation: 10,
      take: 0,
      stop: 0,
    }),
    [part, adjust] = useState(100);
  const [auto, play] = useState(false),
    [speed, pace] = useState(1200);
  const [latest, save] = useState(snapshot);
  function accept(g?: Game) {
    set(g);
    remember(g?.id || 0);
    if (!g || g.done || g.notice) play(false);
    if (g) list((old) => [g, ...old.filter((r) => r.id !== g.id)]);
  }
  useEffect(() => {
    let active = true;
    const id = lastGame();
    wait(true);
    Promise.all([
      api<Summary[]>("training"),
      id ? api<Game>("training/" + id) : undefined,
      snapshot || api<number>("training/latest"),
    ])
      .then(([rows, r, m]) => {
        if (active) {
          list(rows);
          accept(r);
          save(m);
        }
      })
      .catch((e) => {
        if (active) fail(e.message);
      })
      .finally(() => {
        if (active) wait(false);
      });
    return () => {
      active = false;
    };
  }, []);
  async function load(path: string, params?: unknown) {
    if (busy) return;
    wait(true);
    fail("");
    try {
      accept(await api<Game>(path, params));
    } catch (e) {
      play(false);
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  function order(action: string, ticket?: number) {
    if (!game) return;
    if (action !== "next") play(false);
    void load("training/" + game.id, {
      action,
      version: game.version,
      ticket,
      terms: action === "long" || action === "short" ? terms : undefined,
      percent: ticket ? part : 100,
    });
  }
  useEffect(() => {
    if (!auto || busy || !game || game.done) return;
    const t = setTimeout(() => order("next"), speed);
    return () => clearTimeout(t);
  }, [auto, busy, speed, game]);
  const g = game;
  const groups = groupPositions(g?.positions ?? []);
  return (
    <div className="stack">
      <div className="toolbar">
        <div className="market-caption">
          历史模拟 <span>每日一笔参考价</span>
        </div>
        <div className="tools">
          <select
            className="lab-select"
            aria-label="训练记录"
            value={g?.id || 0}
            disabled={busy}
            onChange={(e) => {
              play(false);
              if (+e.target.value) void load("training/" + e.target.value);
              else accept();
            }}
          >
            <option value={0}>新建训练</option>
            {items.map((r) => (
              <option key={r.id} value={r.id}>
                #{r.id} · {pairLabel(r)} · {r.step}/{r.length} ·{" "}
                {r.done ? "已结束" : "进行中"}
              </option>
            ))}
          </select>
          {g && (
            <>
              <button
                disabled={busy}
                onClick={() => {
                  play(false);
                  void load("training/" + g.id);
                }}
              >
                重读进度
              </button>
              <button
                disabled={busy}
                onClick={() => {
                  accept();
                  fail("");
                }}
              >
                新建训练
              </button>
            </>
          )}
        </div>
      </div>
      {error && (
        <div role="alert" className="warning">
          {error}
        </div>
      )}
      {!g ? (
        <div className="lab-grid">
          <Panel title="训练设置" actions={<small>#{latest}</small>}>
            <form
              className="lab-form"
              onSubmit={(e) => {
                e.preventDefault();
                void load("training", {
                  mode,
                  ...(mode === "open" ? pair : {}),
                  ...(mode !== "random" ? { start, end } : { length }),
                  snapshot: latest,
                  initial,
                  spread,
                  fee,
                  financing,
                });
              }}
            >
              <label>
                训练模式
                <select value={mode} onChange={(e) => choose(e.target.value)}>
                  {Object.entries(modes).map(([k, v]) => (
                    <option key={k} value={k}>
                      {v}
                    </option>
                  ))}
                </select>
              </label>
              {mode === "open" && <PairPicker pair={pair} change={change} />}
              {mode === "random" ? (
                <Field
                  title="交易期数"
                  min={2}
                  max={2000}
                  step="1"
                  value={length}
                  onChange={period}
                />
              ) : (
                <>
                  <label>
                    开始日期
                    <input
                      type="date"
                      required
                      value={start}
                      onChange={(e) => from(e.target.value)}
                    />
                  </label>
                  <label>
                    结束日期
                    <input
                      type="date"
                      required
                      value={end}
                      onChange={(e) => to(e.target.value)}
                    />
                  </label>
                </>
              )}
              <div className="fields">
                <Field
                  title="起始资金"
                  min={100}
                  max={1e9}
                  value={initial}
                  onChange={fund}
                />
                <Field
                  title="单边点差（bp）"
                  min={0}
                  max={200}
                  value={spread}
                  onChange={cost}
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
                  value={financing}
                  onChange={rate}
                />
              </div>
              <button disabled={busy || !latest} className="primary">
                开始训练
              </button>
            </form>
          </Panel>
          <Panel title="交易规则">
            <div className="strategy-info">
              {tr(
                mode === "random"
                  ? "随机抽取品种和交易区间，结束后揭晓。"
                  : mode === "dates"
                    ? "指定日期，系统随机挑选有数据的货币对。"
                    : "自主选择货币对和日期，直接查看真实价格。",
              )}
            </div>
            <p>
              按快照内日度参考汇率训练，休市及缺失日跳过。每次下单推进一期，在下一期按含点差价格成交。最后一期不接受新开仓。
            </p>
            <p>
              可以持有多笔仓位，逐笔止损止盈。先处理强平与风控，再处理指令。提前结束按当前已显示的报价结算。
            </p>
            <p>
              盲测隐藏品种、日期和真实价格。练习自动保存。请勿在其他页面查找历史答案。
            </p>
          </Panel>
        </div>
      ) : (
        <>
          <div className="strategy-info">
            <div className="toolbar">
              <b>
                {g.done
                  ? tr("训练结束") + " · " + pairLabel(g)
                  : tr(modes[g.mode]) + " · " + pairLabel(g)}
                {" · "}
                {g.step} / {g.length}
              </b>
              {!g.done && (
                <div className="tools">
                  <select
                    aria-label="播放速度"
                    value={speed}
                    onChange={(e) => pace(+e.target.value)}
                  >
                    {[2500, 1200, 500].map((v, i) => (
                      <option key={v} value={v}>
                        {["0.5×", "1×", "2.5×"][i]}
                      </option>
                    ))}
                  </select>
                  <button onClick={() => play(!auto)}>
                    {auto ? "暂停" : "自动播放"}
                  </button>
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() => {
                      play(false);
                      order("next");
                    }}
                  >
                    下一期
                  </button>
                  <button
                    disabled={busy}
                    onClick={() => {
                      play(false);
                      if (confirm(tr("按当前报价结算并揭晓？")))
                        order("finish");
                    }}
                  >
                    结束并揭晓
                  </button>
                </div>
              )}
            </div>
          </div>
          {g.notice && <div className="warning">{g.notice}</div>}
          <Metrics
            items={[
              ["账户净值", fmt(g.equity)],
              ["累计盈亏", pnl(g.equity - g.initial)],
              ["收益率", signed(100 * (g.equity / g.initial - 1)) + "%"],
              ["最大回撤", fmt(g.drawdown) + "%"],
            ]}
          />
          <div className={g.done ? "stack" : "lab-grid"}>
            {!g.done && (
              <div className="stack">
                <Panel title="交易指令">
                  <div className="lab-form">
                    <div className="lab-row">
                      <span>可用资金</span>
                      <b>{fmt(g.free)}</b>
                    </div>
                    <div className="lab-row">
                      <span>占用保证金</span>
                      <b>{fmt(g.margin)}</b>
                    </div>
                    <Sizing
                      multi
                      value={terms}
                      change={size}
                      balance={g.balance}
                    />
                    <div className="lab-sides">
                      <button
                        className="lab-buy"
                        disabled={busy || g.step + 1 >= g.length}
                        onClick={() => order("long")}
                      >
                        做多
                      </button>
                      <button
                        className="lab-sell"
                        disabled={busy || g.step + 1 >= g.length}
                        onClick={() => order("short")}
                      >
                        做空
                      </button>
                    </div>
                    <small>下单将推进一期。观望请点击下一期。</small>
                  </div>
                </Panel>
                <Panel title={"当前持仓 · " + groups.length}>
                  <div className="lab-form">
                    {g.positions.length > 0 && (
                      <Field
                        title="平仓比例 %"
                        value={part}
                        min={0.01}
                        max={100}
                        onChange={adjust}
                      />
                    )}
                    {groups.map((group) => (
                      <PositionGroup key={group.key} group={group}>
                        {group.tickets.map((p) => (
                          <div key={p.ticket} className="lab-box">
                            <div className="lab-row">
                              <b>
                                #{p.ticket} {p.side > 0 ? "做多" : "做空"} ·{" "}
                                {p.leverage}×
                              </b>
                              {pnl(p.floatPnl)}
                            </div>
                            <small>
                              {fmt(p.price, 5)} · {tr("止损")} {p.stop}% ·{" "}
                              {tr("止盈")} {p.take}%
                            </small>
                            <button
                              disabled={busy}
                              onClick={() => order("close", p.ticket)}
                            >
                              平仓
                            </button>
                          </div>
                        ))}
                      </PositionGroup>
                    ))}
                  </div>
                </Panel>
              </div>
            )}
            <div className="stack">
              <Report g={g} />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
