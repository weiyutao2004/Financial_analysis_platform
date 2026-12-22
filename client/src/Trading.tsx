import { DeleteSimulation } from "./DeleteSimulation";
import { tr } from "./i18n";
import { useEffect, useRef, useState } from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  Pause,
  Play,
  Plus,
  RefreshCw,
} from "lucide-react";
import {
  api,
  workspace,
  Chart,
  download,
  Export,
  Field,
  fmt,
  Metrics,
  Panel,
  signed,
  Tabs,
  tone,
  type Market,
} from "./common";
import { PairPicker } from "./FxMarket";
import { type Pair, pairName, priceDigits, rates } from "./cross";
import { useModel, Connection } from "./Advisor";
import "./lab.css";

export type Terms = {
  leverage: number;
  allocation: number;
  stop: number;
  take: number;
};
const initialTerms: Terms = { leverage: 5, allocation: 10, stop: 0, take: 0 };
const modes = {
  paper: "个人模拟盘",
  manual: "手动盲测",
  model: "大模型决策",
  rule: "五期动量规则",
};
type Kind = keyof typeof modes;
type Setup = Pair & {
  kind: Kind;
  initial: number;
  spread: number;
  fee: number;
  financing: number;
  start: string | null;
  hold: number;
  rounds: number;
  terms: Terms;
  snapshot: number;
};
type Action = "long" | "short" | "flat";
const names = { long: "做多", short: "做空", flat: "观望" };
type Position = Terms & {
  action: Action;
  day: string;
  price: number;
  units: number;
  notional: number;
  margin: number;
};
type Entry = Partial<Position> & {
  financing?: number;
  action: Action;
  day: string;
  end: string;
  exit?: number;
  pnl: number;
  balance: number;
  reason: string;
  signal?: string;
  move?: number;
  correct?: boolean | null;
  note?: string;
  horizon?: string;
  snapshot?: number;
  inputReturns?: number[];
};
type Summary = {
  id: number;
  version: number;
  config: Setup;
  snapshot: number;
  day: string;
  equity: number;
  active?: boolean;
  startDay: string;
  model: string | null;
  drawdown: number;
  trades: number;
  wins: number;
  accuracy: number | null;
  done: boolean;
};
type Account = Summary & {
  balance: number;
  mid: number;
  floatPnl: number;
  free: number;
  margin: number;
  ratio: number | null;
  position: Position | null;
  history: Entry[];
  curve: [string, number][];
  trail: [string, number][];
  unavailable?: boolean;
  exitPrice?: number;
  financing?: number;
};
const pct = (n?: number | null) => (n == null ? "—" : fmt(n) + "%");
const pnl = (n: number) => <span className={tone(n)}>{signed(n)}</span>;
export function Sizing({
  value: t,
  change,
  balance,
  liquidation = 50,
  maxLeverage = 100,
  multi = false,
}: {
  liquidation?: number;
  maxLeverage?: number;
  multi?: boolean;
  value: Terms;
  change: (t: Terms) => void;
  balance: number;
}) {
  const amount = (balance * t.allocation) / 100;
  return (
    <>
      <div className="fields">
        <Field
          title="杠杆倍数"
          value={t.leverage}
          min={1}
          max={maxLeverage}
          step="1"
          onChange={(v) => change({ ...t, leverage: v })}
        />
        <Field
          title="保证金占余额 %"
          value={t.allocation}
          min={0.01}
          max={100}
          onChange={(v) => change({ ...t, allocation: v })}
        />
        <Field
          title="止损幅度 %"
          value={t.stop}
          min={0}
          max={99}
          onChange={(v) => change({ ...t, stop: v })}
        />
        <Field
          title="止盈幅度 %"
          value={t.take}
          min={0}
          max={99}
          onChange={(v) => change({ ...t, take: v })}
        />
      </div>
      <div className="lab-box">
        <div className="lab-row">
          <span>保证金</span>
          <b>{fmt(amount)}</b>
        </div>
        <div className="lab-row">
          <span>名义头寸</span>
          <b>{fmt(amount * t.leverage)}</b>
        </div>
        <div className="lab-row">
          <span>{multi ? "本单名义金额 / 余额" : "账户实际杠杆"}</span>
          <b>{fmt((t.leverage * t.allocation) / 100)} ×</b>
        </div>
        <small>
          止损和止盈按成交价变动，填 0 关闭。净值降至保证金的 {liquidation}%
          时强平。跳空可能导致负余额。
        </small>
      </div>
    </>
  );
}
function QuoteAge({ m, day }: { m: Market; day: string }) {
  const gap = Math.floor(
    (Date.parse(m.asof.slice(0, 10)) - Date.parse(day)) / 86400000,
  );
  return gap > 0 ? (
    <small className="lab-age">
      最近报价比快照采集日早 {gap} 天，按该报价模拟成交。
    </small>
  ) : null;
}
function NewAccount({
  template,
  paper,
  m,
  initial,
  onCreate,
  busy,
  connected,
}: {
  paper: boolean;
  m: Market;
  initial: Pair;
  template?: Setup;
  onCreate: (cfg: Setup) => void;
  busy: boolean;
  connected: boolean;
}) {
  const [pair, setPair] = useState(
    template ? { origin: template.origin, target: template.target } : initial,
  );
  const [kind, setKind] = useState<Kind>(
    paper ? "paper" : (template?.kind ?? (connected ? "model" : "manual")),
  );
  const [initialCash, fund] = useState(template?.initial ?? 100000),
    [spread, cost] = useState(template?.spread ?? 2),
    [fee, charge] = useState(template?.fee ?? 0),
    [financing, finance] = useState(template?.financing ?? 0);
  const [terms, size] = useState(template?.terms ?? initialTerms);
  const [start, begin] = useState(template?.start ?? "");
  const [hold, duration] = useState(template?.hold ?? 5),
    [rounds, count] = useState(template?.rounds ?? 10);
  const prices = rates(m, pair).filter((r) => r.day <= m.asof.slice(0, 10));
  const last = prices.at(-1);
  const old = paper && m.id !== m.versions[0].id;
  const first = prices[21]?.day;
  const index = start ? prices.findIndex((r) => r.day >= start) : 21;
  const available =
    index < 21
      ? 0
      : Math.max(0, Math.floor((prices.length - index - 1) / (hold + 1)));
  const missing = kind === "model" && !connected;
  const valid = [
    initialCash,
    spread,
    fee,
    financing,
    ...Object.values(terms),
    hold,
    rounds,
  ].every(Number.isFinite);
  return (
    <div className="lab-grid">
      <Panel title={paper ? "新建个人模拟盘" : "新建历史回放"}>
        <form
          className="lab-form"
          onSubmit={(e) => {
            e.preventDefault();
            onCreate({
              ...pair,
              kind,
              snapshot: m.id,
              initial: initialCash,
              spread,
              fee,
              financing,
              terms,
              start: paper ? null : start || null,
              hold,
              rounds,
            });
          }}
        >
          {!paper && (
            <label>
              决策方式
              <select
                value={kind}
                onChange={(e) => setKind(e.target.value as Kind)}
              >
                {(["manual", "model", "rule"] as const).map((k) => (
                  <option key={k} value={k}>
                    {modes[k]}
                  </option>
                ))}
              </select>
            </label>
          )}
          <PairPicker pair={pair} change={setPair} />
          <div className="fields">
            <Field
              title={"起始资金 · " + pair.origin}
              value={initialCash}
              min={100}
              max={1e9}
              onChange={fund}
            />
            <Field
              title="单边点差（bp）"
              value={spread}
              min={0}
              max={200}
              onChange={cost}
            />
            <Field
              title="每次手续费"
              value={fee}
              min={0}
              max={100000}
              onChange={charge}
            />
            <Field
              title="年持仓成本 %"
              value={financing}
              min={0}
              max={100}
              onChange={finance}
            />
          </div>
          {!paper && (
            <>
              <label>
                首个决策日
                <input
                  type="date"
                  min={first}
                  max={last?.day}
                  value={start}
                  onChange={(e) => begin(e.target.value)}
                />
              </label>
              <small>
                留空从 {first ?? "最早可用日"} 开始，休市顺延。可回放{" "}
                {available} 轮。
              </small>
              <div className="fields">
                <Field
                  title="持有报价间隔"
                  value={hold}
                  min={1}
                  max={90}
                  step="1"
                  onChange={duration}
                />
                <Field
                  title="计划轮数"
                  value={rounds}
                  min={1}
                  max={100}
                  step="1"
                  onChange={count}
                />
              </div>
              <Sizing value={terms} change={size} balance={initialCash} />
            </>
          )}
          {missing && <p>请先到模型设置启用服务，或选择手动盲测和动量规则。</p>}
          {old && <p>个人模拟盘只接受最新快照，请先切换快照。</p>}
          <button
            className="primary"
            disabled={
              busy ||
              old ||
              missing ||
              !valid ||
              !last ||
              (!paper && !available)
            }
          >
            {paper
              ? "创建模拟账户"
              : "创建回放 · " + Math.min(rounds, available) + " 轮"}
          </button>
        </form>
      </Panel>
      <div className="stack">
        <Panel
          title={pairName(pair) + " · " + (paper ? "参考行情" : "回放规则")}
          actions={<span className="tag neutral">快照 #{m.id}</span>}
        >
          {paper && last ? (
            <>
              <div className="desk-quote">
                <strong>{fmt(last.value, priceDigits(last.value))}</strong>{" "}
                {last.day}
              </div>
              <QuoteAge m={m} day={last.day} />
              <Chart
                labels={prices.slice(-90).map((r) => r.day)}
                lines={[
                  {
                    name: pairName(pair),
                    data: prices.slice(-90).map((r) => r.value),
                  },
                ]}
                decimals={priceDigits(last.value)}
              />
            </>
          ) : (
            <p>
              {last
                ? prices.length +
                  " 条报价 · " +
                  prices[0].day +
                  " 至 " +
                  last.day
                : "暂无同日报价，请切换快照或货币对。"}
            </p>
          )}
          <div className="lab-box">
            <b>{paper ? "按日更新持仓" : "先做决定，再揭晓后续价格"}</b>
            {paper ? (
              <p>
                使用 H.10 日度参考价。做多表示买入 {pair.target}、做空表示卖出{" "}
                {pair.target}，以 {pair.origin}{" "}
                结算。一个账户同时持有一笔仓位，可创建多组独立账户。点击顶部刷新数据，新增报价将逐笔重估。
              </p>
            ) : (
              <>
                <p>
                  决策日只能使用截至当日的行情。下一笔报价成交，持有 {hold}{" "}
                  个报价间隔，到期平仓。每轮独立决策，按余额重新分配保证金。剩余历史不足时自动缩短轮数。
                </p>
                <p>
                  方向准确率比较入场和计划到期的参考价。盈利比例按实际平仓价和全部成本计算。观望不进入这两个分母。
                </p>
                <p>
                  动量规则按过去 5 个报价间隔判断方向。大模型只接收最近 21
                  个间隔的涨跌幅和模拟参数，每轮调用一次。可使用相同设置对比不同决策方式。
                </p>
              </>
            )}
          </div>
          <p>
            点差对买卖两侧分别计入，手续费按每次成交收取。持仓成本按开仓名义金额
            × 年率 × 自然日数 ÷ 365 计算。年率 0
            表示忽略隔夜费用。仅在有日度报价时检查强平、止损和止盈，无法模拟盘中波动。
          </p>
        </Panel>
      </div>
    </div>
  );
}

function History({ a }: { a: Account }) {
  const { history: h, config: c } = a;
  const digits = priceDigits(a.mid);
  const exportRows = () => {
    download("模拟交易-" + a.id, [
      [
        "账户",
        "快照",
        "货币对",
        "决策方式",
        "决策日",
        "开仓日",
        "方向",
        "开仓价",
        "实际平仓日",
        "平仓价",
        "计划到期",
        "期间变动%",
        "方向正确",
        "保证金",
        "杠杆",
        "名义金额",
        "单边点差bp",
        "单次费用",
        "持仓费",
        "净损益",
        "余额",
        "原因",
        "方向说明",
      ],
      ...h.map((r) => [
        a.id,
        r.snapshot ?? a.snapshot,
        pairName(c),
        a.model || modes[c.kind],
        r.signal,
        r.day,
        names[r.action],
        r.price,
        r.end,
        r.exit,
        r.horizon,
        r.move,
        r.correct == null ? "" : r.correct ? "是" : "否",
        r.margin,
        r.leverage,
        r.notional,
        c.spread,
        c.fee,
        r.financing,
        r.pnl,
        r.balance,
        r.reason,
        r.note && "'" + r.note,
      ]),
    ]);
  };
  return (
    <Panel
      title={"交易与决策明细 · " + h.length}
      actions={h.length ? <Export onClick={exportRows} /> : null}
    >
      {!h.length ? (
        <p>已平仓交易和观望记录将在此显示。</p>
      ) : (
        <div className="scroll flows">
          <table>
            <thead>
              <tr>
                {[
                  "决策日",
                  "开仓日",
                  "方向",
                  "杠杆",
                  "开仓价",
                  "平仓日",
                  "平仓价",
                  "结算",
                  "净损益",
                  "余额",
                  "方向判断",
                  "决策依据",
                ].map((k) => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {h
                .slice()
                .reverse()
                .map((r, i) => (
                  <tr key={h.length - i}>
                    <td>{r.signal ?? "—"}</td>
                    <td>{r.action === "flat" ? "—" : r.day}</td>
                    <td>{names[r.action]}</td>
                    <td>{r.leverage ? r.leverage + "×" : "—"}</td>
                    <td>{fmt(r.price, digits)}</td>
                    <td>{r.end}</td>
                    <td>{fmt(r.exit, digits)}</td>
                    <td>{r.reason}</td>
                    <td>{pnl(r.pnl)}</td>
                    <td>{fmt(r.balance)}</td>
                    <td>
                      {r.correct == null ? "—" : r.correct ? "正确" : "错误"}
                    </td>
                    <td>
                      {r.note ? (
                        <details className="lab-why">
                          <summary>查看理由</summary>
                          {r.note}
                          <p>
                            计划到期 {r.horizon} · 期间变动 {pct(r.move)}
                          </p>
                          <p>决策前涨跌幅 %　{r.inputReturns?.join("，")}</p>
                        </details>
                      ) : (
                        "—"
                      )}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
    </Panel>
  );
}

function DailyPnl({ a }: { a: Account }) {
  // Collapse execution events on a single fixing date to its last mark.
  const closes = [...new Map(a.curve)];
  const capital = a.config.initial;
  const delta = (value: number, prev: number) =>
    (Math.round(value * 100) - Math.round(prev * 100)) / 100;
  const rows = closes
    .map(([day, value], index) => {
      const prev = closes[index - 1]?.[1] ?? capital;
      return {
        day,
        value,
        prev,
        change: delta(value, prev),
        total: delta(value, capital),
        rate: 100 * (value / capital - 1),
      };
    })
    .reverse();
  const headers = [
    "报价日",
    "上次净值",
    "本次净值",
    "当期盈亏",
    "累计盈亏",
    "累计收益率 %",
  ];
  const exportDaily = () =>
    download("模拟盘净值-" + a.id, [
      ["账户", "货币对", "结算币种", ...headers],
      ...rows.map((r) => [
        a.id,
        pairName(a.config),
        a.config.origin,
        r.day,
        r.prev,
        r.value,
        r.change,
        r.total,
        r.rate,
      ]),
    ]);
  return (
    <Panel
      title={"逐日盈亏 · " + a.config.origin}
      actions={<Export onClick={exportDaily} />}
    >
      <p>
        每个报价日取最后一次估值，首日与起始资金对比。含未平仓浮盈和预计平仓费用。
      </p>
      <div className="scroll flows">
        <table>
          <thead>
            <tr>
              {headers.map((k) => (
                <th key={k}>{k}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.day}>
                <td>{r.day}</td>
                <td>{fmt(r.prev)}</td>
                <td>{fmt(r.value)}</td>
                <td>{pnl(r.change)}</td>
                <td>{pnl(r.total)}</td>
                <td>{fmt(r.rate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Compare({
  a,
  rows,
  repeat,
}: {
  a: Account;
  rows: Summary[];
  repeat?: () => void;
}) {
  const c = a.config;
  const matches = rows.filter((r) => {
    const other = r.config;
    return (
      r.done &&
      r.snapshot === a.snapshot &&
      r.startDay === a.startDay &&
      other.origin === c.origin &&
      other.target === c.target &&
      other.initial === c.initial &&
      other.hold === c.hold &&
      other.rounds === c.rounds &&
      other.spread === c.spread &&
      other.fee === c.fee &&
      other.financing === c.financing &&
      (Object.keys(c.terms) as (keyof Terms)[]).every(
        (k) => other.terms[k] === c.terms[k],
      )
    );
  });
  return (
    <Panel
      title="相同条件下的回放"
      actions={repeat ? <button onClick={repeat}>复用参数</button> : null}
    >
      <p>
        快照 #{a.snapshot} · {pairName(c)} · 从 {a.startDay} 开始 · 计划{" "}
        {c.rounds} 轮 · 每轮 {c.hold}{" "}
        期。仅比较相同起始资金、仓位、杠杆、止损止盈和成本的已结束回放。
        {!repeat && "切回该快照可复用参数。"}
      </p>
      <div className="scroll flows">
        <table>
          <thead>
            <tr>
              {[
                "账户",
                "决策方式",
                "截止日",
                "交易数",
                "方向准确率",
                "交易盈利比例",
                "收益率",
                "最大回撤",
                "净损益",
              ].map((x) => (
                <th key={x}>{x}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {matches.map((r) => (
              <tr key={r.id}>
                <td>
                  #{r.id}
                  {r.id === a.id ? " · 当前" : ""}
                </td>
                <td>{r.model ?? modes[r.config.kind]}</td>
                <td>{r.day}</td>
                <td>{r.trades}</td>
                <td>{pct(r.accuracy)}</td>
                <td>{pct(r.trades ? (100 * r.wins) / r.trades : null)}</td>
                <td>{pct(100 * (r.equity / c.initial - 1))}</td>
                <td>{pct(r.drawdown)}</td>
                <td>{pnl(r.equity - c.initial)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

function Dashboard({
  m,
  a,
  disabled,
  execute,
  busy,
  stop,
  connected,
}: {
  m: Market;
  a: Account;
  disabled: boolean;
  execute: (
    action: string,
    terms?: Terms,
    auto?: boolean,
    percent?: number,
  ) => void;
  busy: boolean;
  stop: () => void;
  connected: string;
}) {
  const [terms, size] = useState(initialTerms);
  const [part, setPart] = useState(100);
  useEffect(() => {
    setPart(100);
  }, [a.position?.day, a.trades]);
  const [chart, display] = useState("行情");
  const c = a.config,
    paper = c.kind === "paper",
    pos = a.position,
    qty = priceDigits(a.mid),
    model = c.kind === "model",
    manual = c.kind === "manual";
  const remaining = c.rounds - a.history.length;
  const noModel = model && connected !== a.model;
  const last = a.history.at(-1);
  const active = busy || disabled || a.done || noModel;
  const series: [string, number][] =
    chart === "行情"
      ? a.trail
      : [["初始资金", c.initial], ...new Map(a.curve.slice(1))];
  const locked = paper ? pos : c.terms;
  const preview = (side: number) =>
    fmt(a.mid * (1 + (side * c.spread) / 10000), qty);
  return (
    <>
      <Metrics
        items={[
          [c.origin + " 净值", fmt(a.equity)],
          ["累计盈亏", pnl(a.equity - c.initial)],
          ["收益率", pct(100 * (a.equity / c.initial - 1))],
          ["最大回撤", pct(a.drawdown)],
        ]}
      />
      <div className="lab-grid">
        <Panel
          title={paper ? (pos ? "当前仓位" : "模拟下单") : "决策控制"}
          actions={<span className="tag neutral">{modes[c.kind]}</span>}
        >
          <div className="lab-form">
            <div className="lab-row">
              <b>{pairName(c)}</b>
              <span>{a.day}</span>
            </div>
            <div className="lab-quote">
              {fmt(a.mid, qty)}{" "}
              <small>
                {c.origin} / {c.target}
              </small>
            </div>
            {paper && m.id === a.snapshot && !a.unavailable && (
              <QuoteAge m={m} day={a.day} />
            )}
            {!paper && (
              <>
                <div className="lab-row">
                  <span>
                    已完成 {a.history.length} / {c.rounds} 轮
                  </span>
                  <span>持有 {c.hold} 期</span>
                </div>
                <progress value={a.history.length} max={c.rounds} />
                <small>
                  {a.model || modes[c.kind]} · 固定历史快照 #{a.snapshot}
                </small>
              </>
            )}
            {locked && (
              <div className="lab-box">
                {pos && (
                  <>
                    <div className="lab-row">
                      <b>
                        {names[pos.action]} · {fmt(pos.units)} {c.target}
                      </b>
                      <span>{pos.day}</span>
                    </div>
                    <div className="lab-row">
                      <span>开仓 / 当前平仓价</span>
                      <b>
                        {fmt(pos.price, qty)} / {fmt(a.exitPrice, qty)}
                      </b>
                    </div>
                    <div className="lab-row">
                      <span>含成本浮盈</span>
                      <b>{pnl(a.floatPnl)}</b>
                    </div>
                    <div className="lab-row">
                      <span>名义头寸</span>
                      <b>{fmt(pos.notional)}</b>
                    </div>
                  </>
                )}
                <div className="lab-row">
                  <span>杠杆 / 保证金占比</span>
                  <b>
                    {locked.leverage}× / {locked.allocation}%
                  </b>
                </div>
                <div className="lab-row">
                  <span>止损 / 止盈</span>
                  <b>
                    {locked.stop ? locked.stop + "%" : "关闭"} /{" "}
                    {locked.take ? locked.take + "%" : "关闭"}
                  </b>
                </div>
              </div>
            )}
            {paper && !pos && !a.done && (
              <Sizing value={terms} change={size} balance={a.balance} />
            )}
            {a.done ? (
              <div className="lab-box">
                <b>
                  {a.balance <= 0
                    ? "账户净值已耗尽"
                    : remaining
                      ? "资金不足以继续回放"
                      : "回放完成"}
                </b>
                <p>可新建账户对比其他决策。</p>
              </div>
            ) : paper && pos ? (
              <>
                <Field
                  title="平仓比例 (%)"
                  value={part}
                  onChange={setPart}
                  min={0.01}
                  max={100}
                />
                <div className="hc-row">
                  {[25, 50, 75, 100].map((pct) => (
                    <button key={pct} onClick={() => setPart(pct)}>
                      {pct}%
                    </button>
                  ))}
                </div>
                <button
                  className="primary"
                  disabled={active || !(part > 0 && part <= 100)}
                  onClick={() => execute("close", undefined, false, part)}
                >
                  {part === 100 ? "全部平仓" : "部分平仓"} ·{" "}
                  {fmt((pos.units * part) / 100)} {c.target}
                </button>
              </>
            ) : paper || manual ? (
              <>
                <div className="lab-sides">
                  <button
                    className="lab-buy"
                    disabled={active}
                    onClick={() => execute("long", terms)}
                  >
                    <ArrowUpRight size={16} />
                    做多 {paper && preview(1)}
                  </button>
                  <button
                    className="lab-sell"
                    disabled={active}
                    onClick={() => execute("short", terms)}
                  >
                    <ArrowDownRight size={16} />
                    做空 {paper && preview(-1)}
                  </button>
                </div>
                {manual && (
                  <button disabled={active} onClick={() => execute("flat")}>
                    本轮观望
                  </button>
                )}
              </>
            ) : (
              <>
                <button
                  className="primary"
                  disabled={active}
                  onClick={() => execute("next")}
                >
                  {busy ? "执行中…" : "执行下一轮"}
                </button>
                {busy ? (
                  <button onClick={stop}>
                    <Pause size={14} />
                    本轮结束后暂停
                  </button>
                ) : (
                  <button
                    disabled={active}
                    onClick={() => {
                      if (
                        !model ||
                        window.confirm(
                          tr("连续执行将调用模型，可能产生费用。最多请求次数") +
                            " · " +
                            remaining,
                        )
                      )
                        execute("next", undefined, true);
                    }}
                  >
                    <Play size={14} />
                    连续执行 {remaining} 轮
                  </button>
                )}
                {noModel && <small>需在模型设置中启用本场模型。</small>}
                {model && (
                  <small>
                    每轮 1 次模型请求，可能产生费用。离开页面后暂停后续请求。
                  </small>
                )}
              </>
            )}
            <small>
              单边点差 {c.spread} bp · 每次费用 {c.fee} · 年持仓成本{" "}
              {c.financing}%
            </small>
          </div>
        </Panel>
        <div className="stack">
          <Panel
            title={
              chart === "行情"
                ? "历史报价 · 截至 " + a.day
                : "逐日净值 · " + c.origin
            }
            actions={
              <Tabs
                options={["行情", "净值"]}
                value={chart}
                onChange={display}
              />
            }
          >
            {series.length > 1 ? (
              <Chart
                labels={series.map((r) => r[0])}
                lines={[
                  {
                    name: chart === "行情" ? pairName(c) : "账户净值",
                    data: series.map((r) => r[1]),
                  },
                ]}
                decimals={chart === "行情" ? qty : 2}
                height={205}
              />
            ) : (
              <p>初始净值 {fmt(a.equity)}，等待下一笔交易或报价。</p>
            )}
            <Metrics
              items={
                paper
                  ? [
                      ["余额", fmt(a.balance)],
                      ["占用保证金", fmt(a.margin)],
                      ["可用资金", fmt(a.free)],
                      ["保证金率", pct(a.ratio)],
                    ]
                  : [
                      ["方向准确率", pct(a.accuracy)],
                      [
                        "交易盈利比例",
                        pct(a.trades ? (100 * a.wins) / a.trades : null),
                      ],
                      [
                        "交易 / 观望",
                        a.trades + " / " + (a.history.length - a.trades),
                      ],
                      [
                        "强平次数",
                        a.history.filter((r) => r.reason === "强制平仓").length,
                      ],
                    ]
              }
            />
            <p>
              {paper
                ? "按最新日度参考价模拟成交。浮盈已扣双向成本。刷新数据后按新增报价逐条估值，净值不高于占用保证金的 50% 时强制平仓。"
                : "下一笔报价成交，按计划到期的参考价判方向，持平不算猜对。盈利比例按实际平仓扣费后计算。观望不计入分母。历史模拟不能证明未来表现。"}
            </p>
          </Panel>
          {last && (
            <Panel
              title={paper ? "最近平仓" : "上一轮决策"}
              actions={<span className="tag neutral">{last.reason}</span>}
            >
              <div className="lab-row">
                <b>
                  {names[last.action]} · {last.day} 至 {last.end}
                </b>
                <strong>
                  {pnl(last.pnl)} {c.origin}
                </strong>
              </div>
              {last.note && (
                <p>
                  {last.note}　计划到期 {last.horizon} · 参考价变动{" "}
                  {pct(last.move)}
                </p>
              )}
            </Panel>
          )}
        </div>
      </div>
      {paper && <DailyPnl a={a} />}
      <History a={a} />
    </>
  );
}

export function Trading({
  accountId,
  latest,
  m,
  go,
  paper,
  initial,
}: {
  m: Market;
  go: (s: string) => void;
  accountId?: number;
  latest: () => void;
  paper: boolean;
  initial: Pair;
}) {
  const { state } = useModel();
  const [rows, list] = useState<Summary[]>([]);
  const [a, pick] = useState<Account>();
  const [creating, create] = useState(false);
  const [template, seed] = useState<Setup>();
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  const [ready, loaded] = useState(false);
  const running = useRef(false),
    epoch = useRef(0);
  const scope = workspace + (paper ? "desk-paper" : "desk-replay");
  const available = rows.filter((r) => paper === (r.config.kind === "paper"));
  function show(item: Account) {
    pick(item);
    create(false);
    list((old) =>
      [item, ...old.filter((r) => r.id !== item.id)].sort(
        (x, y) => y.id - x.id,
      ),
    );
    try {
      sessionStorage.setItem(scope, String(item.id));
    } catch {
      /* optional */
    }
  }
  async function reload(id?: number) {
    const token = ++epoch.current;
    fail("");
    try {
      const all = await api<Summary[]>("lab/accounts");
      if (epoch.current !== token) return;
      list(all);
      const valid = all.filter((r) => paper === (r.config.kind === "paper"));
      let preferred = id;
      if (!preferred) {
        try {
          preferred = Number(sessionStorage.getItem(scope));
        } catch {
          /* optional */
        }
      }
      const row = valid.find((v) => v.id === preferred) ?? valid[0];
      if (row && id !== -1) {
        const fresh = await api<Account>("lab/accounts/" + row.id);
        if (token === epoch.current) show(fresh);
      } else {
        if (!row) pick(undefined);
        create(true);
      }
    } catch (e) {
      fail((e as Error).message);
    } finally {
      loaded(true);
    }
  }
  useEffect(() => {
    void reload(accountId);
    return () => {
      running.current = false;
      epoch.current++;
    };
  }, [m.id, paper]);
  useEffect(() => {
    if (!paper || creating || busy || !a) return;
    let cancelled = false;
    const token = epoch.current;
    const timer = setInterval(async () => {
      if (document.hidden || token !== epoch.current) return;
      try {
        const fresh = await api<Account>("lab/accounts/" + a.id);
        if (!cancelled && token === epoch.current && fresh.version > a.version)
          show(fresh);
      } catch (e) {
        if (!cancelled && token === epoch.current) fail((e as Error).message);
      }
    }, 20000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [paper, creating, busy, a]);
  async function open(cfg: Setup) {
    wait(true);
    fail("");
    try {
      show(await api<Account>("lab/accounts", cfg));
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  async function execute(
    action: string,
    terms?: Terms,
    auto = false,
    percent?: number,
  ) {
    if (!a || busy) return;
    let current: Account = a;
    running.current = auto;
    wait(true);
    fail("");
    try {
      do {
        current = await api<Account>("lab/accounts/" + current.id, {
          version: current.version,
          snapshot: current.snapshot,
          action,
          terms: paper ? terms : undefined,
          percent,
        });
        show(current);
        if (running.current && !current.done)
          await new Promise((r) => setTimeout(r, 240));
      } while (running.current && !current.done);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
      running.current = false;
    }
  }
  const stale =
    paper &&
    !!a &&
    (m.id !== m.versions[0].id || a.snapshot !== m.id || a.unavailable);
  return (
    <>
      <div className="toolbar">
        <div className="market-caption">
          {paper ? "个人模拟盘" : "历史决策"}{" "}
          <span>
            {paper ? "日度估值 · 虚拟资金" : "逐轮回放 · 不向模型提供未来价格"}
          </span>
        </div>
        <div className="tools">
          {paper && (
            <button onClick={() => go("盘中模拟")}>OANDA 盘中模拟</button>
          )}
          {!paper && <Connection state={state} go={go} />}
          {available.length > 0 && (
            <select
              className="lab-select"
              aria-label="模拟账户"
              value={creating ? "" : (a?.id ?? "")}
              disabled={busy}
              onChange={(e) => reload(Number(e.target.value))}
            >
              {creating && (
                <option value="" disabled>
                  切换已有账户
                </option>
              )}
              {available.map((r) => (
                <option key={r.id} value={r.id}>
                  #{r.id} {pairName(r.config)} ·{" "}
                  {paper
                    ? r.active || ("position" in r && r.position)
                      ? "持仓"
                      : "空仓"
                    : modes[r.config.kind]}{" "}
                  · {fmt(r.equity)} {r.config.origin}
                </option>
              ))}
            </select>
          )}
          {a && !creating && (
            <DeleteSimulation
              key={a.id}
              path="lab/accounts"
              name={pairName(a.config)}
              id={a.id}
              version={a.version}
              disabled={busy}
              done={() => {
                pick(undefined);
                list((old) => old.filter((row) => row.id !== a.id));
                void reload();
              }}
            />
          )}
          <button
            disabled={busy}
            onClick={() => reload(a?.id)}
            title="重读账户"
          >
            <RefreshCw size={14} />
          </button>
          <button
            className="primary"
            disabled={busy}
            onClick={() => {
              seed(undefined);
              create(true);
              fail("");
            }}
          >
            <Plus size={15} />
            {paper ? "新建账户" : "新建回放"}
          </button>
        </div>
      </div>
      {error && (
        <div className="warning" role="alert">
          {error}
        </div>
      )}
      {!ready ? (
        <p>正在读取账户…</p>
      ) : creating ? (
        <NewAccount
          key={template ? "reuse" : "new"}
          template={template}
          m={m}
          initial={initial}
          paper={paper}
          onCreate={open}
          busy={busy}
          connected={!!state?.configured}
        />
      ) : a ? (
        <>
          {stale && (
            <div className="warning">
              {m.id !== a.snapshot ? (
                <>
                  账户已按快照 #{a.snapshot} 估值，切到最新快照后可下单。{" "}
                  <button onClick={latest}>切到最新快照</button>
                </>
              ) : (
                "缺少报价、日期回退或同日价格修订。已保留上次估值并暂停交易，请检查数据源。"
              )}
            </div>
          )}
          <Dashboard
            m={m}
            key={a.id}
            a={a}
            disabled={!!stale}
            execute={execute}
            busy={busy}
            stop={() => {
              running.current = false;
            }}
            connected={state?.provider + " / " + state?.model}
          />
          {!paper && a.done && (
            <Compare
              a={a}
              rows={available}
              repeat={
                a.snapshot === m.id
                  ? () => {
                      seed({ ...a.config, start: a.startDay });
                      create(true);
                      fail("");
                      window.scrollTo(0, 0);
                    }
                  : undefined
              }
            />
          )}
        </>
      ) : null}
    </>
  );
}
