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
  annual: 3,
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
const headers = [
  "买入日",
  "计划到期",
  "换回日",
  "实持天数",
  "结果",
  "购汇价",
  "结汇价",
  "购入美元",
  "期末美元",
  "留在货基 CNY",
  "换回人民币",
  "相对本金",
  "相对货基",
  "超额收益率 %",
  "纯汇兑损益",
  "美元利息折人民币",
  "换汇成本",
  "追平货基结汇价",
  "快照编号",
  "投入人民币",
  "存期（天）",
  "即期来源",
  "国内货基",
  "美元持有方式",
  "单边点差（bp）",
  "单次费用（元）",
  "自定义美元年利率（%）",
  "遍历间隔",
  "休市处理",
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
    r.usd,
    r.endUsd,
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
    "即期换汇-" + m.id + "-" + r.localName + "-" + (r.foreignName || r.kind)
  );
}
function Details({ row: r, principal }: { row: WindowRow; principal: number }) {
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
          <small>留在国内货基</small>
          <b>{fmt(r.local)} 元</b>
          <span>基金收益 {num(r.local! - principal)} 元</span>
        </div>
        <div>
          <small>换回人民币</small>
          <b>{fmt(r.final)} 元</b>
          <span>相对本金 {num(r.profit)} 元</span>
        </div>
        <div>
          <small>相对国内货基</small>
          <b className={tone(r.delta)}>{num(r.delta)} 元</b>
          <span>超额收益率 {num(r.pct, 3)}%</span>
        </div>
        <div>
          <small>追平货基所需结汇价</small>
          <b>{fmt(r.breakeven, 5)}</b>
          <span>模拟结汇价 {fmt(r.exit, 5)}</span>
        </div>
      </div>
      <div className="spot-breakdown">
        <span>购汇价 {fmt(r.entry, 5)}</span>
        <span>
          {fmt(r.usd)} → {fmt(r.endUsd)} USD
        </span>
        <span>汇率损益 {num(r.fx)} 元</span>
        <span>美元利息或收益折合 {num(r.income)} 元</span>
        <span>换汇成本 {fmt(r.cost)} 元</span>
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
                      {fmt(x)} – {fmt(x + 0.05)}
                    </th>
                  ))
                : [
                    "完整窗口",
                    "跑赢比例",
                    "平均超额收益（元）",
                    "中位数（元）",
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
          ? "按含点差的购汇价分组，区间含左端、不含右端。格内为平均超额收益（元），括号内为样本数。"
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
  const { term, principal } = cfg;
  const foreignName =
    data.foreignName ??
    (data.kind === "cash" ? "美元现金" : "固定年率美元存款");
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
        {r.day}　{num(r.delta)} 元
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
          ["完整窗口 / 候选买入日", s.count + " / " + s.total],
          ["跑赢国内货基", pct(s.winRate)],
          [
            "平均超额收益 · 元",
            <span className={tone(s.mean)}>{num(s.mean)}</span>,
          ],
          [
            "超额收益中位数 · 元",
            <span className={tone(s.median)}>{num(s.median)}</span>,
          ],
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
                headers,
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
            {data.kind === "rate"
              ? "美元七日年化滞后估算"
              : data.kind === "etf"
                ? "美元 ETF 复权价"
                : data.kind === "fixed"
                  ? "固定单利"
                  : data.kind === "cash"
                    ? "美元不计息"
                    : "按收益归属日复投"}
          </span>
        </div>
        <SpotChart
          line={data.line}
          funds={data.fundLines}
          codes={codes}
          controls={controls}
          kind={data.kind}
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
          <Details row={selected} principal={principal} />
        </div>
        <p>
          点击汇率点或柱子查看明细。颜色表示到期后的相对盈亏，仅用于事后分析。
          {exclusions && "排除情况　" + exclusions + "。"}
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
            <small>平均多赚 / 少赚（元）</small>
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
                  "相对货基（元）",
                  "相对本金（元）",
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
                  <td>{fmt(r.entry, 5)}</td>
                  <td>{fmt(r.exit, 5)}</td>
                  <td>{fmt(r.breakeven, 5)}</td>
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
      <select value={value} onChange={(e) => set(e.target.value)}>
        {children}
      </select>
    </label>
  );
}

export function Spot({ m, session, fund, go }: DeskProps) {
  const research = m.research;
  const reports = m.onshore?.reports;
  const products = { ...research?.funds, ...session.extra.funds };
  const domestic = Object.keys(products).filter(
    (k) => products[k].currency === "CNY",
  );
  for (const [code, r] of Object.entries(reports ?? {}))
    if (/^\d{6}$/.test(code) && r.count && !domestic.includes(code))
      domestic.push(code);
  const usd = Object.keys(products).filter(
    (k) => products[k].currency === "USD",
  );
  const home = domestic.includes(fund)
    ? fund
    : domestic.includes("000198")
      ? "000198"
      : (domestic[0] ?? "");
  const away = usd.includes(fund)
    ? fund
    : usd.includes("VMFXX")
      ? "VMFXX"
      : (usd[0] ?? "cash");
  const [chosenLocal, chooseLocal] = useState(home);
  const [chosenForeign, chooseForeign] = useState(away);
  const local =
    chosenLocal === "file" || domestic.includes(chosenLocal)
      ? chosenLocal
      : home;
  const foreign = ["file", "cash", "fixed", ...usd].includes(chosenForeign)
    ? chosenForeign
    : away;
  const [cfg, set] = useState(defaults);
  const [view, changeView] = useState<View>("annual");
  const [picked, pick] = useState("");
  const [uploads, upload] = useState<
    Record<string, { name: string; text: string }>
  >({});
  const mode = foreign === "fixed" || foreign === "cash" ? foreign : "fund";
  const source = cfg.source;
  const bank =
    source === "boc" ||
    (source === "csv" &&
      !uploads.quotes?.text.trim().startsWith("date,reference"));
  const fileKey = (k: string) => (k.startsWith("FILE-") ? "file" : k);
  const file = (k: string, field: string) =>
    k.startsWith("FILE-")
      ? session.files.income
      : k === "file"
        ? uploads[field]?.text
        : undefined;
  const request = {
    ...cfg,
    local: fileKey(local),
    foreign: fileKey(foreign),
    mode,
    local_csv: file(local, "local_csv"),
    usd_csv: file(foreign, "usd_csv"),
    quotes: source === "csv" ? uploads.quotes?.text : undefined,
    start: cfg.start || null,
    end: cfg.end || null,
  };
  const { value, error } = useAnalysis<Result>(
    "spot?snapshot=" + m.id,
    local ? request : null,
  );
  const term = (n: number) => set({ ...cfg, term: n });
  const files = (title: string, field: string, template: string) => (
    <FileBox
      title={title}
      template={template}
      file={uploads[field]?.name || ""}
      apply={(text, name) => {
        upload({ ...uploads, [field]: { text, name } });
        if (field === "quotes")
          set({ ...cfg, source: text ? "csv" : "h10", start: "", end: "" });
        else if (field === "local_csv") chooseLocal(text ? "file" : home);
        else chooseForeign(text ? "file" : away);
      }}
    />
  );
  return (
    <>
      <Panel
        title="USD/CNY · 换美元与留在国内货基"
        actions={
          <button
            onClick={() => {
              pick("");
              changeView("annual");
              set(defaults);
              chooseLocal(home);
              chooseForeign(away);
            }}
          >
            <RotateCcw size={14} />
            重置参数
          </button>
        }
      >
        <div className="fields carry">
          <Field
            title="人民币本金（元）"
            value={cfg.principal}
            onChange={(n) => set({ ...cfg, principal: n })}
          />
          <Select title="国内货币基金" value={local} set={chooseLocal}>
            {!domestic.length && <option value="">请导入万份收益</option>}
            {domestic.map((k) => (
              <option key={k} value={k}>
                {k} · {products[k]?.name ?? reports?.[k].name}
              </option>
            ))}
            {uploads.local_csv?.text && (
              <option value="file">CSV · {uploads.local_csv.name}</option>
            )}
          </Select>
          <Select title="美元持有方式" value={foreign} set={chooseForeign}>
            {usd.map((k) => (
              <option key={k} value={k}>
                {k} · {products[k].name}
              </option>
            ))}
            <option value="cash">仅持美元 · 不计息</option>
            <option value="fixed">自定义美元年利率</option>
            {uploads.usd_csv?.text && (
              <option value="file">CSV · {uploads.usd_csv.name}</option>
            )}
          </Select>
          <Field
            title="存期（自然日）"
            value={cfg.term}
            step="1"
            min={1}
            max={3650}
            onChange={term}
          />
          <Select
            title="即期报价来源"
            value={source}
            set={(s) => set({ ...cfg, source: s })}
          >
            <option value="h10">美联储 H.10 · 参考价</option>
            <option value="boc">
              中国银行 · 已采集 {reports?.boc?.count ?? 0} 日
            </option>
            {uploads.quotes?.text && (
              <option value="csv">CSV · {uploads.quotes.name}</option>
            )}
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
            title="每次换汇手续费（元）"
            value={cfg.fee}
            onChange={(n) => set({ ...cfg, fee: n })}
          />
          <Select
            title="遍历买入日"
            value={cfg.interval}
            set={(v) => set({ ...cfg, interval: v })}
          >
            <option value="daily">每日</option>
            <option value="weekly">每周首个报价日</option>
            <option value="monthly">每月首个报价日</option>
          </Select>
          {mode === "fixed" && (
            <Field
              title="美元年利率（%）"
              value={cfg.annual}
              onChange={(n) => set({ ...cfg, annual: n })}
            />
          )}
        </div>
        <div className="toolbar spot-range">
          <div className="tabs">
            {periods.map((n) => (
              <button
                key={n}
                className={cfg.term === n ? "selected" : ""}
                onClick={() => term(n)}
              >
                {n} 天
              </button>
            ))}
          </div>
          <div className="tools">
            <label>
              买入起日
              <input
                type="date"
                value={cfg.start}
                onChange={(e) => set({ ...cfg, start: e.target.value })}
              />
            </label>
            <label>
              止日
              <input
                type="date"
                value={cfg.end}
                onChange={(e) => set({ ...cfg, end: e.target.value })}
              />
            </label>
            <select
              aria-label="到期休市处理"
              value={cfg.roll}
              onChange={(e) => set({ ...cfg, roll: e.target.value })}
            >
              <option value="next">到期休市顺延</option>
              <option value="skip">到期休市跳过</option>
            </select>
          </div>
        </div>
        <details className="explain">
          <summary>导入银行报价与基金收益 · 查看计算口径</summary>
          <div className="spot-files">
            {files("报价", "quotes", "cny-quotes")}
            {files("人民币收益", "local_csv", "cny-income")}
            {files("美元收益", "usd_csv", "income")}
          </div>
          <p>
            模板为虚构样例，配套试算可选 1
            天。导入文件会发给本次计算所用的服务器，不写入快照。切换页面后清除本页文件。银行报价按
            1 美元计，bid 是银行买入价，ask 是银行卖出价。也支持 date,reference
            参考价文件。使用未计入报价的单边费用。每次计算只使用一个汇率来源。
          </p>
          <p>
            万份收益按买入次日至换回日的收益归属日复投，含换回后才披露的收益。美元年化序列用各计息日起点至少两天前的最近年化按
            365 天复利估算，超过 8
            天的年化数据不再沿用。自定年率用单利。汇率损益按中间价算，跨币种成本含两次点差及手续费。申赎、到账按同日简化，忽略额度、准入和税费。买入范围不限制换回日期。
          </p>
          <p>
            用上交所交易日近似境内换汇日，美联储数据另排除美国联储休假日。顺延仅用于休市，交易日缺价直接排除。历史参考价存在时点差异，不代表银行可成交价格。
          </p>
        </details>
        {reports?.[source] && (
          <div className="spot-origin">
            <span>
              {reports[source].state} · {reports[source].first || "—"} 至{" "}
              {reports[source].last || "—"} · {reports[source].count} 条报价
            </span>
            <button className="text" onClick={() => go("数据源")}>
              数据来源 <ArrowRight size={13} />
            </button>
          </div>
        )}
      </Panel>
      {!local || error ? (
        <div role="alert" className="warning">
          {error || "当前快照没有国内货基，请刷新数据或导入人民币收益文件。"}
        </div>
      ) : value ? (
        <Results
          m={m}
          data={value}
          cfg={cfg}
          controls={{ view, changeView }}
          codes={[
            fileKey(local) === "file" ? "" : local,
            mode === "fund" && fileKey(foreign) !== "file" ? foreign : "",
          ]}
          picked={picked}
          pick={pick}
          change={term}
        />
      ) : (
        <p>正在遍历买入日…</p>
      )}
    </>
  );
}

export function OnshoreSources({ m }: { m: Market }) {
  return (
    <Panel title="即期换汇 · USD/CNY">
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
                      : k === "h10"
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
