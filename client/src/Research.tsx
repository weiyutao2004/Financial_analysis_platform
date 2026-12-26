import {
  fundChart,
  fundCatalog,
  sourceLabel,
  yieldCounts,
  yieldSource,
  yieldRows,
  type FundYields,
} from "./fundHistory";
import { codes } from "./cross";
import { SourceActions } from "./SourceActions";
import { useState } from "react";
import { Upload, Trash2, ArrowRight, FileDown } from "lucide-react";
import {
  api,
  Chart,
  Panel,
  Tabs,
  Export,
  download,
  fmt,
  type Feed,
  type Market,
} from "./common";

export type FundRow = {
  day: string;
  rate?: number;
  income?: number;
  index?: number;
  published?: string;
  buy?: string;
  sell?: string;
};
export type Fund = {
  coverage?: {
    long: number;
    recent: number;
    overlap: number;
    income: number;
    rates: number;
  };
  source?: string;
  check?: { method: string; windows: number; max: number };
  name: string;
  currency: string;
  kind: "rate" | "income" | "domestic" | "etf" | "nav";
  rows: FundRow[];
};
export type QuoteRow = {
  day: string;
  mark: number;
  spot: number;
  open?: number;
  high?: number;
  low?: number;
  count?: number;
  expiry?: string;
  bid?: number;
  ask?: number;
  bidSize?: number;
  askSize?: number;
};
export type Research = {
  spot?: Record<string, number>;
  funds: Record<string, Fund>;
  alternateFunds?: Record<string, Record<string, Fund>>;
  contracts: Record<string, QuoteRow[]>;
  reports: Record<string, Feed>;
};
type Files = { income?: string; quotes?: string };
export type Session = {
  files: Files;
  extra: Pick<Research, "funds" | "contracts"> & { fundYields?: FundYields };
};
export const empty: Session = {
  files: {},
  extra: { funds: {}, contracts: {} },
};
export type DeskProps = {
  m: Market;
  session: Session;
  update: (s: Session) => void;
  fund: string;
  choose: (s: string) => void;
  go: (s: string) => void;
};
export const kinds = {
  rate: "七日年化估算",
  income: "万份收益",
  domestic: "境内货基",
  nav: "总回报指数",
  etf: "ETF 复权收盘",
};

export function Uploads({
  session,
  update,
  choose,
  type,
}: {
  session: Session;
  update: DeskProps["update"];
  choose: DeskProps["choose"];
  type: keyof Files;
}) {
  const [error, report] = useState("");
  const [busy, setBusy] = useState(false);
  const income = type === "income";
  const title = income ? "基金" : "报价";
  async function apply(file?: File) {
    setBusy(true);
    report("");
    try {
      if (file && file.size > 250000) throw Error("CSV 不能超过 250 KB");
      const content = file ? await file.text() : "";
      if (file && !content.trim()) throw Error("文件为空");
      const files = { ...session.files, [type]: content };
      const extra = await api<Session["extra"]>("research/import", files);
      update({ files, extra });
      if (income) choose(Object.keys(extra.funds)[0] || "");
    } catch (e) {
      report((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="tools">
      <a href={"/" + type + ".csv"} download className="button">
        <FileDown size={14} />
        {title}模板
      </a>
      <label className="button">
        <Upload size={14} />
        {busy ? "校验中" : "导入" + title}
        <input
          hidden
          aria-label={"导入" + title}
          type="file"
          accept=".csv"
          disabled={busy}
          onChange={(e) => {
            const file = e.currentTarget.files?.[0];
            if (file) apply(file);
            e.currentTarget.value = "";
          }}
        />
      </label>
      {session.files[type] && (
        <button onClick={() => apply()} disabled={busy}>
          <Trash2 size={14} />
          移除{title}
        </button>
      )}
      {error && (
        <span role="alert" className="up">
          {error}
        </span>
      )}
    </div>
  );
}

export function Funds(
  props: DeskProps & { currency?: string; startSpot: (code: string) => void },
) {
  const { m, session, choose, fund, go } = props;
  const all = fundCatalog(m, session);
  const [global, showAll] = useState(false);
  const filtered = Object.fromEntries(
    Object.entries(all).filter(([, p]) => p.currency === props.currency),
  );
  const products = global || !Object.keys(filtered).length ? all : filtered;
  const [period, setPeriod] = useState("");
  const [display, setDisplay] = useState("");
  const code = products[fund]
    ? fund
    : products.VMFXX
      ? "VMFXX"
      : Object.keys(products)[0];
  const f = products[code];
  const rows = f?.rows ?? [];
  const last = rows.at(-1);
  const range = period || (f?.coverage ? "全部" : "1 年");
  const seriesFor = (k: string) =>
    session.extra.fundYields?.[k] ?? m.fundYields?.[k];
  const series = seriesFor(code);
  const chartRows = yieldRows(rows, series);
  const annualAvailable = chartRows.some((r) => r.displayRate != null);
  const options = [
    ...(annualAvailable ? ["七日年化"] : []),
    ...(f?.kind === "domestic" || f?.kind === "income" ? ["万份收益"] : []),
    ...(f?.kind === "income" || f?.kind === "etf" || f?.kind === "nav"
      ? ["累计收益"]
      : []),
  ];
  const metric = options.includes(display) ? display : options[0];
  const span =
    ({ "3 个月": 90, "1 年": 365, 全部: 100000 }[range] ?? 365) * 86400000;
  const annual = metric === "七日年化";
  const originals = new Set(rows.map((r) => r.day));
  const history = chartRows.filter(
    (v) =>
      (annual || originals.has(v.day)) &&
      Date.parse(v.day) >= Date.parse(last!.day) - span,
  );
  const origins = new Map(history.map((r) => [r.day, r.rateOrigin]));
  const counts = yieldCounts(series);
  const unit = metric === "万份收益" ? f?.currency : "%";
  const { labels, points, valid } = fundChart(history, metric);
  const missing = Object.entries(m.research?.reports ?? {}).filter(
    ([k, v]) => k !== "sgx" && k !== "spot" && !v.count && !all[k],
  );
  return (
    <>
      <Panel
        title="货币基金池"
        actions={
          <>
            <button onClick={() => showAll(!global)}>
              {global ? "返回本市场" : "全部币种"}
            </button>
            <Uploads {...props} type="income" />
          </>
        }
      >
        {!global && !Object.keys(filtered).length && (
          <p>当前币种无货基数据，显示全部币种。</p>
        )}
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "代码",
                  "基金名称",
                  "币种",
                  "最新日期",
                  "七日年化",
                  "万份收益",
                  "观测数",
                  "来源",
                ].map((n) => (
                  <th key={n}>{n}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Object.entries(products).map(([k, p]) => {
                const x = p.rows.at(-1)!;
                const source = sourceLabel(m, k, p);
                const yields = seriesFor(k);
                const latest = x.rate ?? yields?.[x.day]?.[0];
                const total = yieldCounts(yields).total;
                return (
                  <tr
                    key={k}
                    className={k === code ? "marked" : ""}
                    onClick={() => choose(k)}
                    style={{ cursor: "pointer" }}
                  >
                    <td>
                      <button className="text">{k}</button>
                    </td>
                    <td>{p.name}</td>
                    <td>{p.currency}</td>
                    <td>{x.day}</td>
                    <td>
                      {latest != null ? fmt(latest, 3) + "%" : "—"}
                      {latest != null && x.rate == null && (
                        <small> · 复算</small>
                      )}
                    </td>
                    <td>{fmt(x.income, 4)}</td>
                    <td>
                      {p.rows.length}
                      {total > 0 && (
                        <div>
                          <small>年化展示 {total} 天</small>
                        </div>
                      )}
                    </td>
                    <td>
                      <span
                        className={
                          "tag " +
                          (/缓存|已过期|不可用/.test(source)
                            ? "warn"
                            : "neutral")
                        }
                      >
                        {source}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <details className="explain">
          <summary>按币种管理货基与批量导入</summary>
          <div className="currency-status">
            {[...codes, "CNH"].map((currency) => {
              const count = Object.values(products).filter(
                (p) => p.currency === currency,
              ).length;
              return (
                <span
                  key={currency}
                  className={"tag " + (count ? "" : "neutral")}
                >
                  {currency} · {count ? count + " 只" : "可导入"}
                </span>
              );
            })}
          </div>
          <p>
            可将多个 CSV 放进服务器项目的 data/funds
            目录，再点“刷新数据”。一份文件对应一个币种的一只基金，支持每日万份净收益和含分红的总回报指数。该目录数据随快照归档，所有平台用户都能查看和导出。只需临时试算时，请用页面上的导入按钮。
          </p>
        </details>
        {missing.length > 0 && (
          <p>
            本次未取得 {missing.map(([, x]) => x.name).join("、")}。
            <button className="text" onClick={() => go("数据源")}>
              查看原因
            </button>
          </p>
        )}
        <p>
          无货基时，可在即期套息中手动选择
          <button className="text" onClick={() => go("基准利率")}>
            基准利率
          </button>
          估算收益。点击基金查看走势。支持按币种导入逐日万份净收益和披露日，或导入含分红再投资的
          <a href="/nav.csv" download>
            总回报指数模板
          </a>
          。模板是虚构样例，导入仅在本次页面会话使用，刷新网页后清除。
        </p>
      </Panel>
      {f && last ? (
        <>
          <Panel
            title={
              <>
                {code}
                <span className="tag neutral">{kinds[f.kind]}</span>
              </>
            }
            actions={
              <>
                <Tabs options={options} value={metric} onChange={setDisplay} />
                <Tabs
                  options={["3 个月", "1 年", "全部"]}
                  value={range}
                  onChange={setPeriod}
                />
                {f.currency !== "CNH" && (
                  <button
                    onClick={() => {
                      choose(code);
                      props.startSpot(code);
                    }}
                  >
                    即期换汇 <ArrowRight size={14} />
                  </button>
                )}
                {f.currency === "USD" && (
                  <button
                    className="primary"
                    onClick={() => {
                      choose(code);
                      go("期货回测");
                    }}
                  >
                    期货回测 <ArrowRight size={14} />
                  </button>
                )}
              </>
            }
          >
            {f.coverage && (
              <div className="source-note">
                {f.name} · 长历史 {f.coverage.long} 条，近期 {f.coverage.recent}{" "}
                条，重合 {f.coverage.overlap} 天。按日期去重后共 {rows.length}{" "}
                天，万份收益 {f.coverage.income}{" "}
                条。即期回测按每日万份收益计息。
              </div>
            )}
            {annual && counts.total > 0 && (
              <div className="yield-breakdown">
                <b>全部年化 {counts.total} 天</b>
                {(
                  [
                    "reported",
                    "alternate",
                    "simple",
                    "compound",
                    "interpolated",
                  ] as const
                ).map(
                  (k) =>
                    counts[k] > 0 && (
                      <span key={k} className={"yield-" + k}>
                        {yieldSource[k]} {counts[k]}
                      </span>
                    ),
                )}
              </div>
            )}
            {valid.length ? (
              <>
                <div className="fund-head">
                  <strong>
                    {fmt(valid.at(-1), 4)} <em>{unit}</em>
                  </strong>
                  <small>
                    {metric} · {labels[0]} 至 {labels.at(-1)} · {valid.length}{" "}
                    条　区间低 {fmt(Math.min(...valid), 4)}　区间高{" "}
                    {fmt(Math.max(...valid), 4)}
                  </small>
                </div>
                <Chart
                  labels={labels}
                  lines={[
                    {
                      name: f.name + " · " + metric,
                      data: points,
                      notes: annual
                        ? labels.map((d) => {
                            const tag = origins.get(d);
                            return tag ? yieldSource[tag] : "";
                          })
                        : undefined,
                    },
                  ]}
                  decimals={4}
                  unit={unit}
                />
              </>
            ) : (
              <p>所选区间没有{metric}观测，请切换指标或时间范围。</p>
            )}
            <p>
              {annual &&
                "七日年化优先采用观测值。缺失时以连续七个自然日的万份收益复算，再对不超过 7 天的内部缺口线性插值。插值含后续信息，仅供展示。 "}
              {f.kind === "rate"
                ? "历史七日 SEC 年化来自 mmf-yields 公开副本，含整理与修订值。年化仅用作利率参考，回测按滞后数据估算。"
                : f.kind === "domestic"
                  ? "境内人民币基金仅供比较，不替代离岸融资。"
                  : f.kind === "etf"
                    ? "美元柜台以有量复权收盘估算总回报，起止日均须有成交。"
                    : f.kind === "nav"
                      ? "按导入的同币种总回报指数比较，必须包含分红再投资。"
                      : "即期按收益归属日计息，期货回测以披露日记账。"}
              {f.check &&
                " 按" +
                  f.check.method +
                  "复算 " +
                  f.check.windows +
                  " 个七日窗口，最大偏差 " +
                  fmt(f.check.max, 3) +
                  " bp。"}
              {metric === "累计收益" ? " 所选区间首日收盘为基准。" : ""}
            </p>
          </Panel>
          <Panel
            title={
              (annual ? "年化明细 · " : "历史明细 · ") +
              history.length +
              " 条（" +
              range +
              "）"
            }
            actions={
              <Export
                onClick={() =>
                  download(code, [
                    [
                      "日期",
                      "原始七日年化%",
                      "万份收益",
                      "复权值或累计指数",
                      "披露日",
                      "申购",
                      "赎回",
                      "展示七日年化%（不计息）",
                      "年化来源",
                    ],
                    ...history.map((r) => [
                      r.day,
                      r.rate,
                      r.income,
                      r.index,
                      r.published,
                      r.buy,
                      r.sell,
                      r.displayRate,
                      r.rateOrigin ? yieldSource[r.rateOrigin] : undefined,
                    ]),
                  ])
                }
              />
            }
          >
            <div className="scroll flows">
              <table>
                <thead>
                  <tr>
                    {[
                      "日期",
                      "展示年化 %",
                      "年化来源",
                      "原始年化 %",
                      "万份收益",
                      "复权值 / 指数",
                      "披露日",
                      "申购",
                      "赎回",
                    ].map((n) => (
                      <th key={n}>{n}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {history
                    .slice()
                    .reverse()
                    .map((r) => (
                      <tr key={r.day}>
                        <td>{r.day}</td>
                        <td>{fmt(r.displayRate, 4)}</td>
                        <td>
                          {r.rateOrigin ? (
                            <span className={"yield-" + r.rateOrigin}>
                              {yieldSource[r.rateOrigin]}
                            </span>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>{fmt(r.rate, 3)}</td>
                        <td>{fmt(r.income, 4)}</td>
                        <td>{fmt(r.index, 5)}</td>
                        <td>{r.published ?? "—"}</td>
                        <td>{r.buy ?? "—"}</td>
                        <td>{r.sell ?? "—"}</td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          </Panel>
        </>
      ) : (
        <p>请刷新数据或使用 CSV 导入基金。</p>
      )}
    </>
  );
}

export function ResearchSources({ m }: { m: Market }) {
  return (
    <Panel title="基金与 USD/CNH 期货">
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {[
                "来源",
                "快照数据",
                "状态",
                "最近观测",
                "记录",
                "SHA-256",
                "说明",
              ].map((t) => (
                <th key={t}>{t}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Object.entries(m.research?.reports ?? {}).map(([k, r]) => (
              <tr key={k}>
                <td>
                  {r.url ? (
                    <a href={r.url} target="_blank" rel="noreferrer">
                      {r.name} ↗
                    </a>
                  ) : (
                    r.name
                  )}
                </td>
                <td>
                  <SourceActions
                    m={m}
                    scope="research"
                    code={k}
                    name={r.name}
                    count={r.count}
                  />
                </td>
                <td>
                  <span
                    className={
                      "tag " +
                      (r.error || r.state === "已过期"
                        ? "warn"
                        : r.state === "历史档案"
                          ? "neutral"
                          : "")
                    }
                  >
                    {r.state}
                  </span>
                </td>
                <td>{r.last || "—"}</td>
                <td>{r.count}</td>
                <td title={r.sha256}>{r.sha256?.slice(0, 12) ?? "—"}</td>
                <td>
                  {r.error ||
                    (k === "sgx"
                      ? "分月配对 · " +
                        Object.keys(m.research!.contracts).length +
                        " 份合约"
                      : k === "spot"
                        ? "取倒数为 USD/CNH"
                        : k === "usd"
                          ? "四只基金合计"
                          : "字段与范围检查")}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p>
        新交所期货和即期来自同一历史档案，按原文件 23:00
        标记配对，已锁定文件哈希。2024 年 3 月末 10 个同日即期参考值与
        currency-api 对照，平均绝对差 14.84 bp，最大 61.98
        bp。可能存在时点差异，未核验实际成交。历史基金年化可能修订，申赎条件需自行核实。旧快照无记录时请刷新数据。
      </p>
    </Panel>
  );
}
