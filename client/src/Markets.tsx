import { Grid, useGet, type Directory } from "./EtfShared";
import { BenchmarkTable } from "./Benchmarks";
import { CreditSources } from "./Credit";
import { tr } from "./i18n";
import { sourceCatalog, type Scope } from "./sourceData";
import { SourceActions } from "./SourceActions";
import { OnshoreSources } from "./Spot";
import { ResearchSources } from "./Research";
import { useState } from "react";
import {
  ArrowDownRight,
  ArrowUpRight,
  ExternalLink,
  Download,
  ShieldCheck,
  ChevronRight,
} from "lucide-react";
import {
  Chart,
  Panel,
  Metrics,
  Tabs,
  Export,
  colors,
  days,
  download,
  fmt,
  names,
  signed,
  tone,
  time,
  type Market,
} from "./common";

const periods = ["1个月", "3个月", "1年", "3年"] as const;
const spreads = ["国债 10Y−1Y", "国开−国债 10Y", "美债−中债 10Y"] as const;
type Props = { m: Market; go: (key: string) => void };

export function Overview({
  m,
  go,
  us,
  change,
}: Props & { us: boolean; change: (v: "中国" | "美国") => void }) {
  const [view, setView] = useState(us ? "美国国债" : "中债对比");
  const [interval, setInterval] = useState("1期");
  const [term, setTerm] = useState<string>("1年");
  const [spread, setSpread] = useState<string>(us ? spreads[2] : spreads[0]);
  const key = view === "美国国债" ? "us" : "cn";
  const dates = days(m, key).filter(
    (day) => view !== "中债对比" || m.series.cdb?.[day],
  );
  const latest = dates.at(-1)!;
  const prev = dates.at(
    -1 - ({ "1期": 1, "5期": 5, "21期": 21 }[interval] || 1),
  );
  const curve = m.series[key][latest];
  const ref = m.series[key][prev!];
  const lines =
    view === "中债对比"
      ? [
          { name: "中国国债", data: curve },
          { name: "国开债", data: m.series.cdb[latest] },
        ]
      : [
          { name: names[key], data: curve },
          { name: interval + "前", data: ref, dashed: true, color: "#8495ad" },
        ];
  const compareKey =
    spread === spreads[0] ? "cn" : spread === spreads[1] ? "cdb" : "us";
  const common = days(m, "cn").filter((d) => m.series[compareKey][d]);
  const endDate = common.at(-1);
  const cutoff = new Date(endDate || 0);
  cutoff.setUTCMonth(
    cutoff.getUTCMonth() -
      ({ "1个月": 1, "3个月": 3, "1年": 12, "3年": 36 }[term] || 12),
  );
  const matched = common.filter((d) => Date.parse(d) > cutoff.getTime());
  const history = matched.map(
    (d) =>
      (m.series[compareKey][d][5] -
        m.series.cn[d][compareKey === "cn" ? 0 : 5]) *
      100,
  );
  const last = history.at(-1);
  const rank =
    last == null
      ? 0
      : (100 * history.filter((x) => x <= last).length) / history.length;
  const cards: [string, string, number][] = [
    ["国债 10Y", "cn", 5],
    ["国开债 10Y", "cdb", 5],
    ["美债 10Y", "us", 5],
    ["USD / CNH", "fx", 0],
  ];
  return (
    <>
      <div className="cards">
        {cards.map(([title, k, i]) => {
          const data = days(m, k).slice(-28);
          const values = data.map((d) => m.series[k][d][i]);
          const fx = k === "fx";
          const months = Object.keys(m.history)
            .filter((d) => d.slice(0, 7) < (data.at(-1) ?? "").slice(0, 7))
            .sort();
          const points = fx
            ? months.map((d) => m.history[d][0]).concat(values.slice(-1))
            : values;
          const diff = fx
            ? (points.at(-1)! / points.at(-2)! - 1) * 100
            : (values.at(-1)! - values.at(-2)!) * 100;
          const c = tone(diff);
          const previousMonth = months.at(-1);
          return (
            <button
              className="card"
              key={k}
              onClick={() => {
                if (!fx) change(k === "us" ? "美国" : "中国");
                go(fx ? "离岸行情" : "收益率曲线");
              }}
            >
              <div className="card-top">
                {title}
                {fx && " · " + tr("历史参考价")}
                <span>{data.at(-1) ?? "缺失"}</span>
              </div>
              <strong>
                {fmt(values.at(-1), 4)}
                {!fx && <em>%</em>}
              </strong>
              <div className={c + " delta"}>
                {Number.isFinite(diff) &&
                  (diff < 0 ? (
                    <ArrowDownRight size={15} />
                  ) : (
                    <ArrowUpRight size={15} />
                  ))}
                {signed(diff)}
                {fx ? "%" : " bp"}{" "}
                <small>
                  {fx
                    ? previousMonth
                      ? "较 " + previousMonth.slice(0, 7) + " 月末"
                      : "缺少月末报价"
                    : "较上期"}
                </small>
              </div>
              <div className="spark">
                <Chart
                  tiny
                  labels={points.map((_, j) => String(j))}
                  lines={[
                    {
                      name: title,
                      color: c === "up" ? "#e0645b" : "#069780",
                      data: points,
                    },
                  ]}
                  height={42}
                />
              </div>
            </button>
          );
        })}
      </div>
      <div className="overview-grid">
        <Panel
          title="收益率曲线"
          actions={
            <Tabs
              options={us ? ["美国国债"] : ["中债对比", "中国国债"]}
              value={view}
              onChange={setView}
            />
          }
        >
          {curve ? (
            <Chart
              curve
              unit="%"
              decimals={4}
              height={273}
              labels={m.tenors.map((t) => t + "Y")}
              lines={lines.filter((l) => !!l.data)}
            />
          ) : (
            <p>暂无数据</p>
          )}
        </Panel>
        <Panel
          title="关键期限变动"
          actions={
            <Tabs
              options={["1期", "5期", "21期"]}
              value={interval}
              onChange={setInterval}
            />
          }
        >
          <small>
            {tr("最近观测")} · {latest ?? "—"}
          </small>
          <div className="tenor-row head">
            <span>{key === "us" ? "美债" : "国债"}</span>
            <span>收益率 %</span>
            <span>变化 bp</span>
            <small>{prev?.slice(5)} 对比</small>
          </div>
          {curve?.map((v, i) => {
            const diff = (v - ref?.[i]) * 100;
            const width = Math.min(
              48,
              (Math.abs(diff) /
                (Math.max(...curve.map((n, j) => Math.abs(n - ref?.[j]))) *
                  100 || 1)) *
                47,
            );
            return (
              <div key={i} className="tenor-row">
                <b>{m.tenors[i]}Y</b>
                <span>{fmt(v, 4)}</span>
                <span className={tone(diff)}>{signed(diff)}</span>
                <div className="bar">
                  <i
                    className={tone(diff)}
                    style={{
                      width: width + "%",
                      left: (diff < 0 ? 50 - width : 50) + "%",
                    }}
                  />
                </div>
              </div>
            );
          })}
        </Panel>
      </div>
      <Panel
        title={
          <>
            <span>历史利差</span>
            <select value={spread} onChange={(e) => setSpread(e.target.value)}>
              {spreads.map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </>
        }
        actions={
          <>
            <Tabs options={periods} value={term} onChange={setTerm} />
            <Export
              onClick={() =>
                download(spread, [
                  ["日期", "利差(bp)"],
                  ...matched.map((d, i) => [d, +history[i].toFixed(4)]),
                ])
              }
            />
          </>
        }
      >
        {last != null ? (
          <div className="spread-section">
            <Chart
              labels={matched}
              height={179}
              lines={[{ name: spread, data: history, color: colors[1] }]}
              unit="bp"
            />
            <div className="stats">
              <small>最新利差 · {matched.at(-1)}</small>
              <strong>
                {signed(last)} <em>bp</em>
              </strong>
              <div>
                历史分位 <b>{fmt(rank, 1)}%</b>
              </div>
              <div>
                区间均值{" "}
                <b>
                  {fmt(history.reduce((a, b) => a + b, 0) / history.length)} bp
                </b>
              </div>
              <div>
                观测期数 <b>{matched.length}</b>
              </div>
            </div>
          </div>
        ) : (
          <p>缺少共同日期</p>
        )}
      </Panel>
      <button className="footlink" onClick={() => go("数据源")}>
        <ShieldCheck size={15} />
        公开数据副本 · 参考行情与质量检查
        <ChevronRight size={14} />
      </button>
    </>
  );
}

export function Curves({
  m,
  us,
  showChart,
}: {
  m: Market;
  us: boolean;
  showChart: (asset: string) => void;
}) {
  const [key, setKey] = useState<keyof typeof names>(us ? "us" : "cn");
  const dates = days(m, key).reverse();
  const [date, setDate] = useState("");
  const [base, setBase] = useState("");
  const [forward, setForward] = useState(false);
  function select(k: keyof typeof names) {
    setKey(k);
    setDate("");
    setBase("");
    setForward(false);
  }
  function values(d: string) {
    const v = m.series[key][d];
    if (!v || !forward) return v;
    return v.map((n, i) => {
      const t = m.tenors[i],
        s = m.tenors[i - 1] || 0;
      return (
        (((1 + n / 100) ** t / (1 + (v[i - 1] || 0) / 100) ** s) **
          (1 / (t - s)) -
          1) *
        100
      );
    });
  }
  const start = dates.includes(date) ? date : dates[0];
  const end = dates.includes(base) ? base : dates[21] || dates.at(-1)!;
  const a = values(start),
    b = values(end);
  const dayPicker = (val: string, onChange: (s: string) => void) => (
    <select value={val} onChange={(e) => onChange(e.target.value)}>
      {dates.map((d) => (
        <option key={d}>{d}</option>
      ))}
    </select>
  );
  return (
    <>
      <div className="toolbar">
        <div className="tabs">
          {Object.entries(names)
            .filter(([k]) => (k === "us") === us)
            .map(([k, v]) => (
              <button
                key={k}
                className={k === key ? "selected" : ""}
                onClick={() => select(k as keyof typeof names)}
              >
                {v}
              </button>
            ))}
        </div>
        <button onClick={() => showChart(names[key])}>查看历史 K 线</button>
        {key === "zero" && (
          <Tabs
            options={["即期利率", "区间远期"]}
            value={forward ? "区间远期" : "即期利率"}
            onChange={(v) => setForward(v === "区间远期")}
          />
        )}
      </div>
      {a && b ? (
        <>
          <Panel
            title={forward ? "区间远期利率" : names[key] + "收益率曲线"}
            actions={
              <>
                {dayPicker(start, setDate)} 对比 {dayPicker(end, setBase)}
              </>
            }
          >
            <Chart
              labels={m.tenors.map(
                (t, i) =>
                  (forward ? (m.tenors[i - 1] || 0) + "→" : "") + t + "Y",
              )}
              curve
              decimals={4}
              unit="%"
              lines={[
                { name: start, data: a },
                { name: "对比 " + end, data: b, dashed: true },
              ]}
            />
            {forward && (
              <p>
                假设年复利，按相邻即期折现因子之比计算对应区间的年化远期利率。
              </p>
            )}
          </Panel>
          <Panel
            title="期限明细"
            actions={
              <Export
                onClick={() =>
                  download(names[key], [
                    ["期限", start, end, "变动(bp)"],
                    ...m.tenors.map((t, i) => [
                      t,
                      a[i],
                      b[i],
                      +((a[i] - b[i]) * 100).toFixed(4),
                    ]),
                  ])
                }
              />
            }
          >
            <table>
              <thead>
                <tr>
                  <th>期限（年）</th>
                  <th>{start} %</th>
                  <th>{end} %</th>
                  <th>变动 bp</th>
                </tr>
              </thead>
              <tbody>
                {m.tenors.map((t, i) => (
                  <tr key={t}>
                    <td>
                      {forward ? (m.tenors[i - 1] || 0) + "→" : ""}
                      {t}Y
                    </td>
                    <td>{fmt(a[i], 4)}</td>
                    <td>{fmt(b[i], 4)}</td>
                    <td className={tone(a[i] - b[i])}>
                      {signed((a[i] - b[i]) * 100)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
        </>
      ) : (
        <p>当前曲线暂无数据</p>
      )}
    </>
  );
}

function repeatDates(series: Record<string, number[]>) {
  const dates = Object.keys(series).sort();
  const repeats = dates.filter(
    (d, i) => i > 0 && series[d].every((v, j) => series[dates[i - 1]][j] === v),
  );
  return (
    <span title={repeats.join("、")}>
      {dates.length < 2 ? "—" : repeats.length}
    </span>
  );
}
export function Sources({ m }: { m: Market }) {
  const [group, change] = useState("all"),
    [text, search] = useState("");
  const groups = [
    ["market", "债券与汇率", m.reports],
    ["onshore", "即期换汇", m.onshore?.reports],
    ["credit", "信用债", m.credit?.reports],
    ["rates", "中美利率", m.rates?.reports],
    ["benchmarks", "基准利率", m.benchmarks?.reports],
    ["research", "基金与期货", m.research?.reports],
  ] as const;
  const catalog = groups.flatMap(([scope, label, map]) =>
    Object.entries(map ?? {}).map(([k, r]) => ({
      check: m.quality?.rows[scope + "." + k],
      scope: scope as Scope,
      label,
      k,
      r,
    })),
  );
  const reports = catalog.map((x) => x.r).filter((r) => r.state !== "未启用");
  const valid = (s: string) => ["已校验", "格式通过", "未启用"].includes(s);
  const shown = catalog.filter(
    ({ scope, label, k, r, check }) =>
      (group === "all" ||
        group === scope ||
        (group === "issue" &&
          !valid(check?.status ?? r.state) &&
          (check?.status ?? r.state) !== "历史档案")) &&
      [k, label, r.name, tr(label), tr(r.name), r.state, check?.status]
        .join(" ")
        .toLowerCase()
        .includes(text.trim().toLowerCase()),
  );
  return (
    <>
      <Panel
        title="数据目录"
        actions={
          <button
            onClick={() => download("数据来源-快照" + m.id, sourceCatalog(m))}
          >
            <Download size={15} />
            {tr("导出来源清单")}
          </button>
        }
      >
        {m.quality && (
          <div className="toolbar">
            <small>
              {tr("时效检查")} · {m.quality.asof} UTC　{tr("需关注")}{" "}
              {m.quality.issues.length} / {catalog.length}
            </small>
            <small>
              {tr(
                "按来源更新频率检查。历史快照按采集日评估，固定档案不计过期。",
              )}
            </small>
          </div>
        )}
        <div className="tools source-filters">
          <input
            type="search"
            placeholder={tr("搜索指标、来源或代码")}
            value={text}
            onChange={(e) => search(e.target.value)}
          />
          {[
            ["all", "全部"],
            ...groups.map(([s, l]) => [s, l]),
            ["issue", "需关注"],
          ].map(([s, l]) => (
            <button
              key={s}
              className={s === group ? "primary" : ""}
              onClick={() => change(s)}
            >
              {tr(l)}
            </button>
          ))}
        </div>
        <div className="scroll catalog">
          <table>
            <thead>
              <tr>
                {[
                  "分组",
                  "指标",
                  "来源",
                  "最近观测",
                  "间隔 / 阈值（天）",
                  "记录数",
                  "状态",
                  "快照数据",
                ].map((k) => (
                  <th key={k}>{tr(k)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map(({ scope, k, label, r, check }) => (
                <tr key={scope + k}>
                  <td>{tr(label)}</td>
                  <td>
                    <b>{k}</b>
                  </td>
                  <td>
                    <a href={r.url} target="_blank" rel="noreferrer">
                      {r.name}
                    </a>
                  </td>
                  <td>{r.last || "—"}</td>
                  <td>
                    {check?.age != null && check.limit != null
                      ? check.age + " / " + check.limit
                      : "—"}
                  </td>
                  <td>{r.count}</td>
                  <td>
                    <span
                      title={r.error}
                      className={
                        "tag " +
                        (valid(check?.status ?? r.state)
                          ? ""
                          : check?.status === "历史档案"
                            ? "neutral"
                            : "warn")
                      }
                    >
                      {tr(
                        "updating" in r && r.updating
                          ? "正在补全"
                          : (check?.status ?? r.state),
                      )}
                    </span>
                    {scope === "rates" && "source" in r && (
                      <small className="source-reason">
                        {tr(r.source)}{" "}
                        {r.success && (
                          <>
                            {" "}
                            · {tr("最近成功采集")}{" "}
                            {time(new Date(r.success * 1000).toISOString())}
                          </>
                        )}{" "}
                        {r.missingYears?.join(" / ")}{" "}
                        {r.fallback && "· " + r.fallback}{" "}
                        {r.gaps > 0 && " · " + r.gaps + " 期待核对"}
                        {!!r.checked && (
                          <>
                            {" "}
                            · 同日核对 {r.checked} 次，差异 {r.conflicts} 次
                          </>
                        )}
                      </small>
                    )}
                    {r.error && (
                      <small className="source-reason">{tr(r.error)}</small>
                    )}
                  </td>
                  <td>
                    <SourceActions
                      m={m}
                      scope={scope}
                      code={k}
                      name={r.name}
                      count={r.count}
                    />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!shown.length && <p>{tr("没有符合条件的记录。")}</p>}
      </Panel>
      <details>
        <summary>{tr("展开原始来源、文件校验和与交叉检查")}</summary>
        <div className="stack">
          {" "}
          <Metrics
            items={[
              [
                "通过基础校验",
                reports.filter((r) => valid(r.state)).length +
                  " / " +
                  reports.length,
              ],
              ["快照编号", "#" + m.id],
              ["汇率月末样本", Object.keys(m.history).length + " / 25"],
              ["采集时间 · 北京", time(m.asof)],
            ]}
          />
          <Panel
            title="数据接入状态"
            actions={
              <button
                onClick={() =>
                  download("数据来源-快照" + m.id, sourceCatalog(m))
                }
              >
                <Download size={15} />
                导出来源清单
              </button>
            }
          >
            <p>
              工作台采用公开数据副本。直连行情只用于交叉检查。每个来源独立校验日期、数值、重复与缺失，失败时保留前一批次。点击来源名称打开上游链接。“查看”和“导出”使用当前快照保存的数据，包含缓存记录。
            </p>
            <div className="scroll">
              <table>
                <thead>
                  <tr>
                    <th>来源与指标</th>
                    <th>快照数据</th>
                    <th>状态</th>
                    <th>最近观测</th>
                    <th>相邻同值</th>
                    <th>记录数</th>
                    <th>文件 SHA-256</th>
                    <th>说明</th>
                  </tr>
                </thead>
                <tbody>
                  {Object.entries(m.reports).map(([k, r]) => (
                    <tr key={r.name}>
                      <td>
                        <a href={r.url} target="_blank" rel="noreferrer">
                          {r.name} <ExternalLink size={12} />
                        </a>
                      </td>
                      <td>
                        <SourceActions
                          m={m}
                          scope="market"
                          code={k}
                          name={r.name}
                          count={r.count}
                        />
                      </td>
                      <td>
                        <span
                          className={
                            "tag " + (r.state === "已校验" ? "" : "warn")
                          }
                        >
                          {r.state}
                        </span>
                      </td>
                      <td>{r.last || "—"}</td>
                      <td>{repeatDates(m.series[k])}</td>
                      <td>{r.count}</td>
                      <td title={r.sha256}>{r.sha256?.slice(0, 10) || "—"}</td>
                      <td>{r.error || "距采集日 " + r.age + " 天"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="tools source-note">
              月末 USD/CNH · {Object.keys(m.history).length} 条{" "}
              <SourceActions
                m={m}
                scope="market"
                code="history"
                name="月末 USD/CNH"
                count={Object.keys(m.history).length}
              />
            </div>
            <p>
              相邻同值表示所有选中期限的数值均与上期相同，悬停查看日期。日频超过
              5 个自然日、月频超过 70
              日标为过期。美债为财政部平价收益率，中债为到期或即期收益率。基准曲线与汇率中间参考值均不可当作可执行报价。
            </p>
          </Panel>
          <CreditSources m={m} />
          <OnshoreSources m={m} />
          <BenchmarkTable m={m} />
          <ResearchSources m={m} />
          <Panel title="交叉核验">
            <table>
              <thead>
                <tr>
                  <th>核对项</th>
                  <th>样本量</th>
                  <th>最大偏差 bp</th>
                  <th>平均偏差 bp</th>
                  <th>阈值 bp</th>
                  <th>结果</th>
                </tr>
              </thead>
              <tbody>
                {m.checks.map((c) => (
                  <tr key={c.name}>
                    <td>{c.name}</td>
                    <td>{c.n}</td>
                    <td>{fmt(c.max, 4)}</td>
                    <td>{fmt(c.mean, 4)}</td>
                    <td>{c.limit}</td>
                    <td>{c.ok ? "通过" : "待复核"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p>
              GS10 只核验最近 12 个已发布月份的 10
              年期日均。同源汇率互逆检查仅验证方向。无同日样本或直连失败时该项不计入，尚无独立验证的来源仅供研究。
            </p>
          </Panel>
        </div>
      </details>
    </>
  );
}

// ETF versions and the interest-rate snapshot have distinct publication clocks.
export function EtfSources({
  admin,
  open,
}: {
  admin: boolean;
  open: (c: string) => void;
}) {
  const { value, error } = useGet<Directory>(admin ? "admin/etf" : "etf");
  if (!value) return error ? <p className="warning">{error}</p> : null;
  const headers = [
    "代码",
    "名称",
    "分类",
    "版本",
    "起始日",
    "最近观测",
    "条数",
    "来源",
    "待核",
    "状态",
  ];
  const rows = Object.entries(value.quotes).map(([c, q]) => [
    c,
    value.catalog[c]?.name,
    value.catalog[c]?.group,
    q.version,
    q.first,
    q.last,
    q.count,
    q.source,
    q.flags,
    value.errors[c] || "—",
  ]);
  return (
    <div className="et">
      <details className="panel">
        <summary>
          债券 ETF · {rows.length}　{tr("独立日线版本")}
        </summary>
        <div className="et-row">
          <button onClick={() => download("ETF-sources", [headers, ...rows])}>
            导出来源清单
          </button>
          <small>{value.last}</small>
        </div>
        <Grid
          headers={headers}
          rows={rows.map(([c, ...rest]) => [
            <button onClick={() => open(String(c))}>{c}</button>,
            ...rest,
          ])}
        />
      </details>
    </div>
  );
}
