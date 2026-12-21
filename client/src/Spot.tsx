import { PairPicker, yuanDollar } from "./FxMarket";
import {
  currencies,
  fxReport,
  pairName,
  priceDigits,
  type Pair,
  type Currency,
} from "./cross";
import { SourceActions } from "./SourceActions";
import { useState, type ReactNode } from "react";
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  FileDown,
  RotateCcw,
  Upload,
  X,
} from "lucide-react";
import {
  download,
  Export,
  Field,
  fmt,
  Metrics,
  Panel,
  signed,
  useAnalysis,
  type Market,
} from "./common";
import { type DeskProps } from "./Research";
import {
  fundCatalog,
  fundChoice,
  historyView,
  sourceLabel,
  yieldCounts,
} from "./fundHistory";
import {
  SpotChart,
  outcome,
  reasons,
  type WindowRow,
  type FundLines,
  type FundView,
  type View,
} from "./SpotChart";
import "./spot.css";

type Term = {
  term: number;
  count: number;
  mean: number | null;
  median: number | null;
  winRate: number | null;
  bins: ({ average: number; n: number } | null)[];
};
type Result = {
  origin: Currency;
  target: Currency;
  localKind: string;
  funding: string;
  invested: number;
  step: number;
  first: string;
  last: string;
  reference: boolean;
  localName: string;
  foreignName: string | null;
  kind: string;
  line: [string, number | null][];
  fundLines: FundLines;
  rows: WindowRow[];
  terms: Term[];
  buckets: number[];
  stats: {
    count: number;
    total: number;
    counts: Record<string, number>;
    wins: number;
    losses: number;
    ties: number;
    mean: number | null;
    median: number | null;
    winRate: number | null;
    meanWin: number | null;
    meanLoss: number | null;
    best?: WindowRow;
    worst?: WindowRow;
  };
};
const defaults = {
  principal: 100000,
  term: 30,
  source: "h10",
  interval: "daily",
  annual: 2,
  allocation: 100,
  local_annual: 4,
  borrow_annual: 4.5,
  funding: "own",
  roll: "next",
  spread: 5,
  fee: 0,
  start: "",
  end: "",
};
const periods = [7, 30, 60, 90, 180, 365];
const tone = (n?: number | null) =>
  n == null || n === 0 ? "" : n > 0 ? "spot-up" : "spot-down";
const num = (n?: number | null, k = 2) => (n == null ? "—" : signed(n, k));
const pct = (n: number | null) => (n == null ? "—" : fmt(n, 2) + "%");
const headers = (a: string, b: string, loan: boolean) => [
  "买入日",
  "计划到期",
  "换回日",
  "实持天数",
  "结果",
  "购汇价",
  "结汇价",
  "购入 " + b,
  "期末 " + b,
  (loan ? "应还本息 " : "原币留存 ") + a,
  "换回 " + a,
  loan ? "扣融资前损益" : "相对本金",
  loan ? "融资后损益" : "相对原币",
  "超额收益率 %",
  "纯汇兑损益",
  b + " 收益折算 " + a,
  "换汇成本",
  "追平所需卖出价",
  "快照编号",
  "投入 " + a,
  "存期（天）",
  "即期来源",
  "原币资金",
  b + " 持有方式",
  "单边点差（bp）",
  "单次费用 " + a,
  "换入币自定年率（%）",
  "遍历间隔",
  "休市处理",
  "原币",
  "换入币",
  "原币计息方式",
  "换入币计息方式",
  "原币自定或借款年率（%）",
  "资金总额",
  "投入比例（%）",
];
function fileRow(r: WindowRow) {
  return [
    r.day,
    r.target,
    r.end,
    r.days,
    outcome(r),
    r.entry,
    r.exit,
    r.acquired,
    r.matured,
    r.local,
    r.final,
    r.profit,
    r.delta,
    r.pct,
    r.fx,
    r.income,
    r.cost,
    r.breakeven,
  ];
}
function fileLabel(m: Market, r: Result) {
  return (
    "即期换汇-" +
    r.origin +
    "-" +
    r.target +
    "-" +
    m.id +
    "-" +
    r.localName +
    "-" +
    (r.foreignName || r.kind)
  );
}
function Details({
  row: r,
  data,
  digits,
}: {
  row: WindowRow;
  data: Result;
  digits: number;
}) {
  const { invested: principal, origin: a, target: b } = data,
    loan = data.funding === "loan";
  if (r.delta == null)
    return (
      <p>
        计划 {r.target} 换回。{outcome(r)}，该日期不计入胜率和平均收益。
      </p>
    );
  return (
    <>
      <div className="spot-paths">
        <div>
          <small>{loan ? "应还本息" : "原币留存终值"}</small>
          <b>
            {fmt(r.local)} {a}
          </b>
          <span>
            {loan ? "融资利息" : "留存收益"} {num(r.local! - principal)} {a}
          </span>
        </div>
        <div>
          <small>换回 {a}</small>
          <b>
            {fmt(r.final)} {a}
          </b>
          <span>
            {loan ? "扣融资前" : "相对本金"} {num(r.profit)} {a}
          </span>
        </div>
        <div>
          <small>{loan ? "融资后净损益" : "相对原币留存"}</small>
          <b className={tone(r.delta)}>
            {num(r.delta)} {a}
          </b>
          <span>超额收益率 {num(r.pct, 3)}%</span>
        </div>
        <div>
          <small>{loan ? "保本" : "追平"}所需卖出价</small>
          <b>{fmt(r.breakeven, digits)}</b>
          <span>模拟结汇价 {fmt(r.exit, digits)}</span>
        </div>
      </div>
      <div className="spot-breakdown">
        <span>购汇价 {fmt(r.entry, digits)}</span>
        <span>
          {fmt(r.acquired)} → {fmt(r.matured)} {b}
        </span>
        <span>
          汇率损益 {num(r.fx)} {a}
        </span>
        <span>
          {b} 利息或收益折合 {num(r.income)} {a}
        </span>
        <span>
          换汇成本 {fmt(r.cost)} {a}
        </span>
      </div>
    </>
  );
}
function Comparison({
  data,
  term,
  change,
}: {
  data: Result;
  term: number;
  change: (n: number) => void;
}) {
  const a = data.origin;
  const places = Math.max(2, Math.ceil(-Math.log10(data.step)));
  const [heat, setHeat] = useState(false);
  const high = Math.max(
    1,
    ...data.terms.flatMap((t) => t.bins.map((x) => Math.abs(x?.average || 0))),
  );
  return (
    <Panel
      title="存期比较"
      actions={
        <div className="tabs">
          <button
            className={!heat ? "selected" : ""}
            onClick={() => setHeat(false)}
          >
            统计
          </button>
          <button
            className={heat ? "selected" : ""}
            onClick={() => setHeat(true)}
          >
            购汇价热力图
          </button>
        </div>
      }
    >
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>存期</th>
              {heat
                ? data.buckets.map((x) => (
                    <th key={x}>
                      {fmt(x, places)} – {fmt(x + data.step, places)}
                    </th>
                  ))
                : [
                    "完整窗口",
                    "跑赢比例",
                    "平均差额（" + a + "）",
                    "中位数（" + a + "）",
                  ].map((x) => <th key={x}>{x}</th>)}
            </tr>
          </thead>
          <tbody>
            {data.terms.map((t) => (
              <tr key={t.term} className={term === t.term ? "marked" : ""}>
                <td>
                  <button className="text" onClick={() => change(t.term)}>
                    {t.term} 天
                  </button>
                </td>
                {heat ? (
                  t.bins.map((x, i) => (
                    <td
                      key={i}
                      style={{
                        background: x
                          ? "rgba(" +
                            (x.average >= 0 ? "5,143,119" : "218,92,64") +
                            "," +
                            (0.06 + (0.26 * Math.abs(x.average)) / high) +
                            ")"
                          : undefined,
                      }}
                    >
                      {x ? (
                        <>
                          {num(x.average)} <small>({x.n})</small>
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                  ))
                ) : (
                  <>
                    <td>{t.count}</td>
                    <td>{pct(t.winRate)}</td>
                    <td className={tone(t.mean)}>{num(t.mean)}</td>
                    <td>{num(t.median)}</td>
                  </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>
        {heat
          ? "按含点差的购汇价分组，区间含左端、不含右端。格内为平均差额（" +
            a +
            "），括号内为样本数。"
          : "各存期使用相同候选买入日，各自剔除未到期和缺失窗口。"}
        点击存期可重新回测。
      </p>
    </Panel>
  );
}
function Results({
  m,
  data,
  cfg,
  controls,
  codes,
  picked,
  pick,
  change,
}: {
  m: Market;
  data: Result;
  cfg: typeof defaults;
  controls: FundView;
  codes: [string, string];
  picked: string;
  pick: (d: string) => void;
  change: (n: number) => void;
}) {
  const { stats: s, rows } = data;
  const { term } = cfg;
  const { origin: a, target: b, invested: principal } = data,
    loan = data.funding === "loan";
  const digits = priceDigits(data.line.find((q) => q[1] != null)?.[1] ?? 1);
  const foreignName =
    data.foreignName ?? (data.kind === "cash" ? b + " 现金" : b + " 固定年率");
  const metadata = [
    m.id,
    principal,
    term,
    cfg.source === "csv"
      ? data.reference
        ? "CSV 参考价"
        : "CSV 买卖价"
      : cfg.source === "boc"
        ? "中国银行"
        : "美联储 H.10",
    data.localName,
    foreignName,
    data.reference ? cfg.spread : undefined,
    cfg.fee,
    data.kind === "fixed" ? cfg.annual : undefined,
    cfg.interval,
    cfg.roll,
    a,
    b,
    data.localKind,
    data.kind,
    loan
      ? cfg.borrow_annual
      : data.localKind === "fixed"
        ? cfg.local_annual
        : undefined,
    cfg.principal,
    cfg.allocation,
  ];
  const selected =
    rows.find((r) => r.day === picked) ??
    [...rows].reverse().find((r) => r.status === "ok") ??
    rows[0];
  const index = rows.indexOf(selected);
  const [filter, setFilter] = useState("全部");
  const [page, setPage] = useState(0);
  const shown = rows
    .filter(
      (r) =>
        filter === "全部" ||
        (filter === "已排除" ? r.delta == null : outcome(r) === filter),
    )
    .reverse();
  const lastPage = Math.max(0, Math.ceil(shown.length / 40) - 1);
  const cursor = Math.min(page, lastPage);
  const extremes = (r?: WindowRow) =>
    r ? (
      <button className={"text " + tone(r.delta)} onClick={() => pick(r.day)}>
        {r.day}　{num(r.delta)} {a}
      </button>
    ) : (
      "—"
    );
  const exclusions = Object.entries(s.counts)
    .filter(([k]) => k !== "ok")
    .map(([k, n]) => reasons[k] + " " + n)
    .join(" · ");
  return (
    <>
      <Metrics
        items={[
          [
            "平均差额 · " + a,
            <span className={tone(s.mean)}>{num(s.mean)}</span>,
          ],
          [
            "差额中位数 · " + a,
            <span className={tone(s.median)}>{num(s.median)}</span>,
          ],
          [loan ? "融资后盈利比例" : "跑赢原币留存", pct(s.winRate)],
          ["完整窗口 / 候选买入日", s.count + " / " + s.total],
        ]}
      />
      <Panel
        title={
          <>
            买入日盈亏 <span className="tag neutral">{term} 天</span>
            <span className="tag warn">
              {data.reference ? "参考价估算" : "银行买卖价"}
            </span>
          </>
        }
        actions={
          <Export
            onClick={() =>
              download(fileLabel(m, data) + "-" + term + "天", [
                headers(a, b, loan),
                ...rows.map((row) => [...fileRow(row), ...metadata]),
              ])
            }
          />
        }
      >
        <div className="spot-summary">
          <span>
            共同区间　{data.first} 至 {data.last}
          </span>
          <span>
            {data.localName} 与 {foreignName}
          </span>
          <span>
            {[data.localKind, data.kind]
              .map(
                (k, i) =>
                  (i ? b : a) +
                  " · " +
                  ({
                    loan: "借款单利",
                    fixed: "假设单利",
                    cash: "现金 0%",
                    rate: "七日年化滞后估算",
                    policy: "政策利率估算",
                    sora: "隔夜 SORA 估算",
                    etf: "ETF 复权价",
                    nav: "总回报指数",
                  }[k] ?? "万份收益"),
              )
              .join(" / ")}
          </span>
        </div>
        <SpotChart
          line={data.line}
          funds={data.fundLines}
          localKind={data.localKind}
          foreignKind={data.kind}
          codes={codes}
          controls={controls}
          origin={a}
          target={b}
          loan={loan}
          quoteDigits={digits}
          selected={selected}
          rows={rows}
          pick={pick}
        />
        <div className="spot-selection">
          <div className="toolbar">
            <div className="tools">
              <button
                title="上一个买入日"
                disabled={!index}
                onClick={() => pick(rows[index - 1].day)}
              >
                <ChevronLeft size={15} />
              </button>
              <label>
                买入日
                <select
                  value={selected.day}
                  onChange={(e) => pick(e.target.value)}
                >
                  {rows.map((r) => (
                    <option key={r.day} value={r.day}>
                      {r.day} · {outcome(r)}
                    </option>
                  ))}
                </select>
              </label>
              <button
                title="下一个买入日"
                disabled={index === rows.length - 1}
                onClick={() => pick(rows[index + 1].day)}
              >
                <ChevronRight size={15} />
              </button>
            </div>
            {selected.end && (
              <span>
                换回日　<b>{selected.end}</b>　实际持有 {selected.days} 天
                {selected.end !== selected.target ? "（顺延）" : ""}
              </span>
            )}
          </div>
          <Details row={selected} data={data} digits={digits} />
        </div>
        <p>
          点击汇率点或柱子查看明细。颜色表示到期后的相对盈亏，仅用于事后分析。
          {exclusions &&
            "排除情况　" +
              exclusions +
              "。缺少必要收益或报价的窗口不计入胜率和均值。"}
          重叠窗口的收益不能相加。
        </p>
        {!s.count && (
          <div className="source-note">
            没有完整窗口。请缩短存期、调整买入日或补充历史数据。
          </div>
        )}
        <div className="spot-extra">
          <div>
            <small>跑赢 / 跑输 / 持平</small>
            {s.wins} / {s.losses} / {s.ties}
          </div>
          <div>
            <small>平均多赚 / 少赚（{a}）</small>
            {num(s.meanWin)} / {num(s.meanLoss)}
          </div>
          <div>
            <small>最佳买入日</small>
            {extremes(s.best)}
          </div>
          <div>
            <small>最差买入日</small>
            {extremes(s.worst)}
          </div>
        </div>
      </Panel>
      <Comparison data={data} term={term} change={change} />
      <Panel
        title={"买入日明细 · " + shown.length}
        actions={
          <>
            <select
              aria-label="盈亏筛选"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setPage(0);
              }}
            >
              {["全部", "跑赢", "跑输", "持平", "已排除"].map((f) => (
                <option key={f}>{f}</option>
              ))}
            </select>
            <button disabled={!cursor} onClick={() => setPage(cursor - 1)}>
              上一页
            </button>
            {cursor + 1} / {lastPage + 1}
            <button
              disabled={cursor === lastPage}
              onClick={() => setPage(cursor + 1)}
            >
              下一页
            </button>
          </>
        }
      >
        <div className="scroll flows">
          <table>
            <thead>
              <tr>
                {[
                  "买入日",
                  "换回日",
                  "结果",
                  (loan ? "融资后损益" : "相对原币") + "（" + a + "）",
                  (loan ? "扣融资前" : "相对本金") + "（" + a + "）",
                  "持有天数",
                  "购汇价",
                  "结汇价",
                  "追平价",
                ].map((v) => (
                  <th key={v}>{v}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.slice(cursor * 40, cursor * 40 + 40).map((r) => (
                <tr
                  key={r.day}
                  className={r.day === selected.day ? "marked" : ""}
                >
                  <td>
                    <button
                      className="text"
                      onClick={() => {
                        pick(r.day);
                        document
                          .querySelector(".spot-plot")
                          ?.scrollIntoView({ block: "center" });
                      }}
                    >
                      {r.day}
                    </button>
                  </td>
                  <td>{r.end ?? "—"}</td>
                  <td className={tone(r.delta)}>{outcome(r)}</td>
                  <td className={tone(r.delta)}>{num(r.delta)}</td>
                  <td>{num(r.profit)}</td>
                  <td>{r.days ?? "—"}</td>
                  <td>{fmt(r.entry, digits)}</td>
                  <td>{fmt(r.exit, digits)}</td>
                  <td>{fmt(r.breakeven, digits)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
    </>
  );
}

function FileBox({
  title,
  file,
  apply,
  template,
}: {
  title: string;
  file: string;
  apply: (s: string, name: string) => void;
  template: string;
}) {
  const [error, setError] = useState("");
  async function receive(f: File) {
    try {
      if (f.size > 250000) throw Error("请使用 250 KB 以内的文件");
      const text = await f.text();
      if (!text.trim()) throw Error("文件为空");
      apply(text, f.name);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    }
  }
  return (
    <div className="spot-file">
      <a className="button" href={"/" + template + ".csv"} download>
        <FileDown size={14} />
        {title}模板
      </a>
      <label className="button">
        <Upload size={14} />
        导入{title}
        <input
          aria-label={"导入" + title}
          hidden
          type="file"
          accept=".csv"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) receive(f);
            e.target.value = "";
          }}
        />
      </label>
      {file && (
        <button onClick={() => apply("", "")} title={"移除" + title}>
          {file}
          <X size={14} />
        </button>
      )}
      {error && <small className="up">{error}</small>}
    </div>
  );
}
function Select({
  title,
  value,
  set,
  children,
}: {
  title: string;
  value: string;
  set: (v: string) => void;
  children: ReactNode;
}) {
  return (
    <label>
      {title}
      <select
        aria-label={title}
        value={value}
        onChange={(e) => set(e.target.value)}
      >
        {children}
      </select>
    </label>
  );
}

type FileData = { text: string; name: string };
type Side = { code: string; rate: number };
export function Spot({
  analyze,
  m,
  session,
  fund,
  go,
  initial,
}: DeskProps & {
  initial?: Pair;
  analyze: (p: Pair, s: Record<string, unknown>) => void;
}) {
  const products = fundCatalog(m, session);
  const reports = m.onshore?.reports;
  const benchmark = (c: Currency) => {
    const report = m.benchmarks?.reports[c];
    return report?.count && m.benchmarks?.series[c]?.[report.last] != null
      ? report
      : undefined;
  };
  const options = (currency: Currency) =>
    Object.keys(products).filter((k) => products[k].currency === currency);
  const selected = products[fund]?.currency as Currency | undefined;
  const def =
    initial ??
    (selected &&
    selected !== "USD" &&
    selected !== "CNY" &&
    selected in currencies
      ? ({ origin: "USD", target: selected } as Pair)
      : yuanDollar);
  const [pair, setPair] = useState<Pair>(def);
  const { origin: a, target: b } = pair;
  const [sides, setSides] = useState<Partial<Record<Currency, Side>>>({});
  const [cfg, set] = useState(defaults);
  const [view, changeView] = useState<View>();
  const [picked, pick] = useState("");
  const [uploads, upload] = useState<Record<string, FileData>>({});
  const [quotes, setQuotes] = useState<FileData>();
  const loan = cfg.funding === "loan";
  function side(c: Currency) {
    const keys = options(c);
    const old = sides[c];
    const preferred = c === "USD" ? "VMFXX" : c === "CNY" ? "000198" : "";
    const code = fundChoice(
      keys,
      fund,
      preferred,
      old?.code,
      Boolean(uploads[c]?.text),
      Boolean(benchmark(c)),
    );
    return { code, rate: old?.rate ?? (c === "USD" ? 4 : 2) };
  }
  function updateSide(c: Currency, part: Partial<Side>) {
    setSides({ ...sides, [c]: { ...side(c), ...part } });
  }
  const source = cfg.source;
  const bank =
    source === "boc" ||
    (source === "csv" && !quotes?.text.trim().startsWith("date,reference"));
  const local = side(a),
    foreign = side(b);
  const mode = (s: Side) =>
    s.code === "fixed" || s.code === "cash" || s.code === "benchmark"
      ? s.code
      : "fund";
  function file(c: Currency, s: Side) {
    return s.code.startsWith("FILE-")
      ? session.files.income
      : s.code === "file"
        ? uploads[c]?.text
        : undefined;
  }
  const key = (s: Side) => (s.code.startsWith("FILE-") ? "file" : s.code);
  function chartLabel(s: Side, currency: Currency) {
    if (mode(s) === "benchmark")
      return currency === "SGD" ? "SORA" : "政策利率";
    return mode(s) === "fund" && key(s) !== "file" ? s.code : "";
  }
  const request = {
    ...cfg,
    ...pair,
    local: key(local),
    foreign: key(foreign),
    local_mode: loan ? "cash" : mode(local),
    mode: mode(foreign),
    local_annual: !loan && mode(local) === "fixed" ? local.rate : 0,
    annual: mode(foreign) === "fixed" ? foreign.rate : 0,
    borrow_annual: loan ? cfg.borrow_annual : 0,
    spread: bank ? 0 : cfg.spread,
    local_csv: loan ? undefined : file(a, local),
    target_csv: file(b, foreign),
    quotes: source === "csv" ? quotes?.text : undefined,
    start: cfg.start || null,
    end: cfg.end || null,
  };
  const unselected = [
    ...(!loan && !local.code ? [a] : []),
    ...(!foreign.code ? [b] : []),
  ];
  const cash = [
    ...(!loan && local.code === "cash" ? [a] : []),
    ...(foreign.code === "cash" ? [b] : []),
  ];
  const benchmarkCurrencies = [
    ...(!loan && local.code === "benchmark" ? [a] : []),
    ...(foreign.code === "benchmark" ? [b] : []),
  ];
  const { value, error } = useAnalysis<Result>(
    "spot?snapshot=" + m.id,
    unselected.length ? null : request,
  );
  const term = (n: number) => set({ ...cfg, term: n });
  function reverse(p: Pair) {
    setPair(p);
    pick("");
    setQuotes(undefined);
    set({ ...cfg, source: "h10" });
  }
  function funding(c: Currency, title: string) {
    const s = side(c),
      keys = options(c);
    const coverage = products[s.code]?.coverage;
    const count = yieldCounts(m.fundYields?.[s.code]).total;
    const ref = benchmark(c);
    return (
      <>
        <Select
          title={title + " · " + c}
          value={s.code}
          set={(code) => updateSide(c, { code })}
        >
          {!s.code && (
            <option value="" disabled>
              请选择收益方式
            </option>
          )}
          {keys.map((k) => (
            <option key={k} value={k}>
              {k} · {products[k]?.name ?? reports?.[k].name}
              {products[k]?.kind === "rate" ? "（年化估算）" : ""}
            </option>
          ))}
          {uploads[c]?.text && (
            <option value="file">CSV · {uploads[c].name}</option>
          )}
          {ref && <option value="benchmark">{ref.name}（估算）</option>}
          <option value="cash">{c} 现金 · 不计息</option>
          <option value="fixed">自定义年率 · 假设</option>
        </Select>
        {coverage && (
          <small className="fund-coverage">
            万份收益 {coverage.income} 条 · 年化展示 {count || coverage.rates}{" "}
            天
          </small>
        )}
        {ref && s.code === "benchmark" && (
          <small className="fund-coverage">
            {ref.kind === "sora" ? "公布日" : "最新观测"} {ref.last} ·{" "}
            {fmt(m.benchmarks?.series[c][ref.last], 4)}% · {ref.state}
          </small>
        )}
        {!keys.length && !uploads[c]?.text && s.code !== "benchmark" && (
          <small className="missing-fund">
            {c} 暂无可用货基，可导入文件。
            {ref && !s.code && (
              <button
                className="text"
                onClick={() => updateSide(c, { code: "benchmark" })}
              >
                用 {c === "SGD" ? "新元 SORA" : c + " 政策利率"}估算
              </button>
            )}
          </small>
        )}
        {s.code === "fixed" && (
          <Field
            title={c + " 假设年率（%）"}
            value={s.rate}
            onChange={(rate) => updateSide(c, { rate })}
          />
        )}
      </>
    );
  }
  const fileBox = (c: Currency) => (
    <FileBox
      key={c}
      title={c + " 收益"}
      file={uploads[c]?.name || ""}
      template={c === "CNY" ? "cny-income" : c === "USD" ? "income" : "nav"}
      apply={(text, name) => {
        upload({ ...uploads, [c]: { text, name } });
        updateSide(c, { code: text ? "file" : "" });
      }}
    />
  );
  const sources =
    source === "boc"
      ? [reports?.boc]
      : source === "csv"
        ? []
        : fxReport(m, pair);
  const activeFunds = [
    ...(!loan && mode(local) === "fund" ? [local.code] : []),
    ...(mode(foreign) === "fund" ? [foreign.code] : []),
  ];
  const hasHistory = activeFunds.some((code) => products[code]?.coverage);
  const vintages = activeFunds
    .map((code) => {
      const product = products[code];
      if (!product?.rows.length) return "";
      return (
        code +
        " · " +
        product.rows[0].day +
        " 至 " +
        product.rows.at(-1)!.day +
        " · " +
        sourceLabel(m, code, product)
      );
    })
    .filter(Boolean);
  return (
    <>
      <div className="toolbar">
        <div className="market-caption">
          {a} → {b}
          <span>
            报价 {pairName(pair)}　1 {b} 对应的 {a}
          </span>
        </div>
        <div className="tools">
          {value &&
            !request.local_csv &&
            !request.target_csv &&
            source !== "csv" && (
              <button onClick={() => analyze(pair, request)}>
                AI 分析本次回测
              </button>
            )}
          <button onClick={() => reverse(yuanDollar)}>人民币换美元</button>
          <button onClick={() => reverse({ origin: "USD", target: "EUR" })}>
            美元换欧元
          </button>
          <button
            onClick={() => {
              setPair(def);
              set(defaults);
              setSides({});
              pick("");
              changeView(undefined);
              setQuotes(undefined);
              upload({});
            }}
          >
            <RotateCcw size={14} />
            重置参数
          </button>
        </div>
      </div>
      <div className="trading-layout">
        <div className="stack">
          <Panel title="头寸设置">
            <PairPicker pair={pair} loan={loan} change={reverse} />
            <div className="fields spot-fields">
              <Field
                title={(loan ? "可借额度 · " : "可用本金 · ") + a}
                value={cfg.principal}
                onChange={(n) => set({ ...cfg, principal: n })}
              />
              {loan ? (
                <Field
                  title={a + " 借款年率（%）"}
                  value={cfg.borrow_annual}
                  onChange={(n) => set({ ...cfg, borrow_annual: n })}
                />
              ) : (
                funding(a, "原币留存")
              )}
              {funding(b, "换入后投资")}
              <Field
                title="存期（自然日）"
                value={cfg.term}
                step="1"
                min={1}
                max={3650}
                onChange={term}
              />
              <div className="spot-full tabs">
                {periods.map((n) => (
                  <button
                    key={n}
                    className={cfg.term === n ? "selected" : ""}
                    onClick={() => term(n)}
                  >
                    {n}天
                  </button>
                ))}
              </div>
            </div>
            <details className="explain assumptions">
              <summary>
                更多假设 · {loan ? "借入" : "自有"} {cfg.allocation}% ·{" "}
                {bank ? "含点差" : cfg.spread + " bp"} · {cfg.fee} {a}
              </summary>
              <div className="tabs money-tabs">
                {["own", "loan"].map((v, i) => (
                  <button
                    key={v}
                    className={cfg.funding === v ? "selected" : ""}
                    onClick={() => set({ ...cfg, funding: v })}
                  >
                    {i ? "借入资金" : "自有资金"}
                  </button>
                ))}
              </div>
              <div className="fields spot-fields">
                {" "}
                <Field
                  title="投入比例（%）"
                  value={cfg.allocation}
                  min={0.01}
                  max={100}
                  onChange={(n) => set({ ...cfg, allocation: n })}
                />
                <div className="spot-full">
                  实际{loan ? "借入" : "投入"}　
                  <b>
                    {fmt((cfg.principal * cfg.allocation) / 100)} {a}
                  </b>
                </div>
                <Select
                  title="遍历买入日"
                  value={cfg.interval}
                  set={(v) => set({ ...cfg, interval: v })}
                >
                  <option value="daily">每日</option>
                  <option value="weekly">每周首个报价日</option>
                  <option value="monthly">每月首个报价日</option>
                </Select>
                <label>
                  买入起日
                  <input
                    type="date"
                    value={cfg.start}
                    onChange={(e) => set({ ...cfg, start: e.target.value })}
                  />
                </label>
                <label>
                  买入止日
                  <input
                    type="date"
                    value={cfg.end}
                    onChange={(e) => set({ ...cfg, end: e.target.value })}
                  />
                </label>
                <Select
                  title="即期报价来源"
                  value={source}
                  set={(s) => set({ ...cfg, source: s })}
                >
                  <option value="h10">美联储 H.10</option>
                  {a === "CNY" && b === "USD" && (
                    <option value="boc">中国银行</option>
                  )}
                  {quotes?.text && (
                    <option value="csv">CSV · {quotes.name}</option>
                  )}
                </Select>
                <Select
                  title="到期休市"
                  value={cfg.roll}
                  set={(s) => set({ ...cfg, roll: s })}
                >
                  <option value="next">顺延</option>
                  <option value="skip">跳过</option>
                </Select>
                {bank ? (
                  <label>
                    银行买卖点差
                    <input disabled value="报价已含点差" />
                  </label>
                ) : (
                  <Field
                    title="单边点差（bp）"
                    value={cfg.spread}
                    onChange={(n) => set({ ...cfg, spread: n })}
                  />
                )}
                <Field
                  title={"每次费用 · " + a}
                  value={cfg.fee}
                  onChange={(n) => set({ ...cfg, fee: n })}
                />
              </div>
            </details>
            <small className="muted">
              {cfg.start || "最早"} — {cfg.end || "最新"} ·{" "}
              {cfg.interval === "daily"
                ? "每日"
                : cfg.interval === "monthly"
                  ? "每月"
                  : "每周"}{" "}
              · {cfg.roll === "next" ? "休市顺延" : "休市跳过"} ·{" "}
              {bank ? "中行" : source === "csv" ? "CSV" : "H.10"}
            </small>
            <details className="explain">
              <summary>导入报价、基金与计算口径</summary>
              <div className="spot-files">
                <FileBox
                  title="报价"
                  file={quotes?.name || ""}
                  template={
                    a === "CNY" && b === "USD" ? "cny-quotes" : "fx-quotes"
                  }
                  apply={(text, name) => {
                    setQuotes(text ? { text, name } : undefined);
                    set({
                      ...cfg,
                      source: text ? "csv" : "h10",
                      start: "",
                      end: "",
                    });
                  }}
                />
                {!loan && fileBox(a)}
                {fileBox(b)}
              </div>
              <p>
                报价单位为每 1 {b} 的 {a} 金额，bid 是银行买入价，ask
                是卖出价。也支持
                date,reference。切换方向会清除导入报价。示例金额为虚构值，请核实币种与方向。
              </p>
              <p>
                两端均支持
                <a href="/income.csv" download>
                  逐日万份收益
                </a>
                或
                <a href="/nav.csv" download>
                  含分红的总回报指数
                </a>
                ，币种须与份额相同。文件只提交给计算服务器，不写入快照。重置参数或刷新网页可清除本页文件。
              </p>
              <p>
                买入起止同日可测单笔。仅投入部分参与比较。借款和自定年率采用实际天数
                / 365
                单利，万份收益按买入次日至换回日归属日复投，七日年化至少滞后两天，超过八天不沿用。总回报指数要求起止日均有值。
              </p>
              <p>
                按两地交易日历近似，H.10
                另排除联储休假日。境内银行美元报价按中国交易日处理。休市可顺延，缺价直接排除。申赎与到账按同日处理，不含开户限制、保证金、税费或交易额度。
              </p>
            </details>
          </Panel>
          <div className="feed-notes">
            {sources.map((r, i) => (
              <div key={i}>
                {r
                  ? r.name + " · " + r.state + " · " + (r.last ?? "暂无")
                  : "旧快照缺少币种"}
              </div>
            ))}
            {vintages.map((v) => (
              <div key={v}>{v}</div>
            ))}
            {benchmarkCurrencies.map((c) => (
              <div key={c}>
                {benchmark(c)?.name} · {benchmark(c)?.first} 至{" "}
                {benchmark(c)?.last} ·{" "}
                {c === "SGD" ? "MAS / Numbers.sg" : "BIS 公开副本"}
              </div>
            ))}
            <button className="text" onClick={() => go("基准利率")}>
              查看基准利率 <ArrowRight size={13} />
            </button>
            <button className="text" onClick={() => go("数据源")}>
              查看数据来源 <ArrowRight size={13} />
            </button>
          </div>
        </div>
        <div className="stack">
          <div className="strategy-info">
            {loan ? "换回金额减原币借款本息" : "换回金额减同期原币留存终值"}
            ，计入双向成本。汇率未锁定，可能亏损。
            {!!benchmarkCurrencies.length && (
              <b>
                {" "}
                {benchmarkCurrencies.join("、")}{" "}
                按历史基准年率估算，实际可得收益可能不同。按年率除以 365
                逐日复投，观测超过 7 天即停用。
                {benchmarkCurrencies.includes("SGD") &&
                  "新元 SORA 按公布日生效。"}
                {benchmarkCurrencies.some(
                  (c) => benchmark(c)?.state !== "格式通过",
                ) && "所选利率含缓存或过期数据。"}
              </b>
            )}
            {hasHistory &&
              " 人民币货基按每日万份收益计息。缺少七日年化不影响结算，缺少万份收益会排除相关窗口。"}
            {cash.length > 0 && <b> {cash.join("、")} 按现金 0% 计息。</b>}
            {(loan || mode(local) === "fixed" || mode(foreign) === "fixed") &&
              "自定年率为假设值。"}
            {vintages.some((v) => v.includes("已过期") || v.includes("缓存")) &&
              " 所选基金包含过期或缓存数据。"}
          </div>
          {unselected.length ? (
            <div role="status" className="warning">
              暂未计算。请为 {unselected.join("、")} 选择基金或导入收益数据。
              {unselected.some((c) => benchmark(c))
                ? "可手动选择历史基准利率估算。"
                : !m.benchmarks
                  ? "此快照没有基准利率，请刷新数据获取。"
                  : ""}
              也可手动选择「现金 · 不计息」或「自定义年率」。
            </div>
          ) : error ? (
            <div role="alert" className="warning">
              {error}
            </div>
          ) : value ? (
            <Results
              m={m}
              data={value}
              cfg={{ ...cfg, annual: foreign.rate, local_annual: local.rate }}
              controls={{
                view: view ?? historyView(value.fundLines),
                changeView,
              }}
              codes={[loan ? "" : chartLabel(local, a), chartLabel(foreign, b)]}
              picked={picked}
              pick={pick}
              change={term}
            />
          ) : (
            <p>正在遍历买入日…</p>
          )}
        </div>
      </div>
    </>
  );
}

export function OnshoreSources({ m }: { m: Market }) {
  return (
    <Panel title="多币种即期汇率与货基长历史">
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {[
                "来源",
                "快照数据",
                "状态",
                "起始日",
                "最近观测",
                "条数",
                "SHA-256",
                "说明",
              ].map((t) => (
                <th key={t}>{t}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Object.entries(m.onshore?.reports ?? {}).map(([k, r]) => (
              <tr key={k}>
                <td>
                  <a href={r.url} target="_blank" rel="noreferrer">
                    {r.name} ↗
                  </a>
                </td>
                <td>
                  <SourceActions
                    m={m}
                    scope="onshore"
                    code={k}
                    name={r.name}
                    count={r.count}
                  />
                </td>
                <td>
                  <span
                    className={"tag " + (r.state !== "格式通过" ? "warn" : "")}
                  >
                    {r.state}
                  </span>
                </td>
                <td>{r.first || "—"}</td>
                <td>{r.last || "—"}</td>
                <td>{r.count}</td>
                <td title={r.sha256}>{r.sha256?.slice(0, 12) || "—"}</td>
                <td>
                  {r.error ||
                    (k === "boc"
                      ? "仅记录刷新日的报价"
                      : !/^\d{6}$/.test(k)
                        ? "纽约午间参考价"
                        : "万份收益扩展")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>
        银行现汇牌价按日留存，同日再次刷新以新样本为准。长历史不可用时仍可用基金池里的同期万份收益。旧版本快照没有在岸行情时请刷新数据。
      </p>
    </Panel>
  );
}
