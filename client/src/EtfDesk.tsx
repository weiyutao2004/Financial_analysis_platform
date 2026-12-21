import { Activity, useEffect, useState, useRef } from "react";
import { Star } from "lucide-react";
import {
  api,
  download,
  Export,
  fmt,
  Metrics,
  Panel,
  Tabs,
  tone,
  type Market,
} from "./common";
import { tr } from "./i18n";
import type { Session, Update } from "./Account";
import {
  available,
  BarExport,
  curve,
  factors,
  factorOptions,
  Grid,
  pct,
  Plot,
  productOptions,
  Timeline,
  useGet,
  type Directory,
  type Details,
  type Bar,
} from "./EtfShared";
import { EtfStudy } from "./EtfStudy";
import { EtfReplay } from "./EtfReplay";
import { aggregate } from "./bars";

export const etfPages = ["债券 ETF", "ETF 研究", "ETF 回测"];
type Props = {
  target?: { code: string };
  project: (symbol: string, benchmark?: string) => void;
  m?: Market;
  user: Session;
  persist: Update;
  page: string;
  go: (v: string) => void;
};
export function EtfDesk(props: Props) {
  const [revision, reload] = useState(0);
  const { value: obj, error } = useGet<Directory>("etf", revision);
  return (
    <div className="et stack">
      <div className="toolbar">
        <div className="et-row">
          {etfPages.map((k) => (
            <button
              className={k === props.page ? "primary" : ""}
              key={k}
              onClick={() => props.go(k)}
            >
              {k}
            </button>
          ))}
          <span className="muted">
            目录 {obj?.stamp} · 日线已入库 {obj ? available(obj).length : "—"} ·
            利率快照 #{props.m?.id ?? "—"}
          </span>
        </div>
        <button onClick={() => reload((r) => r + 1)}>读取最新 ETF 数据</button>
      </div>
      {error && <div className="warning">{error}</div>}
      {obj && <Workspace {...props} obj={obj} />}
    </div>
  );
}
function Workspace({
  m,
  user,
  target,
  project,
  persist,
  page,
  go,
  obj,
}: Props & { obj: Directory }) {
  const ready = available(obj);
  const [code, pick] = useState(
    ready.includes("511090") ? "511090" : ready[0] || "511090",
  );
  const [peers, setPeers] = useState<string[]>([]);
  const [visited, visit] = useState([page]);
  useEffect(() => {
    if (!visited.includes(page)) visit([...visited, page]);
  }, [page]);
  const applied = useRef<Props["target"]>(undefined);
  useEffect(() => {
    if (target && target !== applied.current) {
      applied.current = target;
      pick(target.code);
      setPeers([]);
    }
  }, [target]);
  const selected = [
    code,
    ...peers.filter((c) => c !== code && ready.includes(c)),
  ]
    .slice(0, 8)
    .filter((c) => ready.includes(c));
  const watch = user.prefs.etfs ?? [];
  const choose = (c: string) => {
    pick(c);
    setPeers((old) => old.filter((k) => k !== c));
  };
  return (
    <>
      {!ready.length && (
        <div className="strategy-info">
          首次使用请在管理后台的 ETF 数据维护中选择品种并执行下载，然后读取最新
          ETF 数据。
        </div>
      )}
      {ready.length > 0 && (
        <div className="et-row et-head">
          <select
            aria-label="研究标的"
            value={code}
            onChange={(e) => choose(e.target.value)}
          >
            {productOptions(obj, true)}
          </select>
          <select
            aria-label="添加对比"
            value=""
            disabled={selected.length >= 8}
            onChange={(e) => setPeers([...peers, e.target.value])}
          >
            <option disabled value="">
              ＋ 添加对比
            </option>
            {ready
              .filter((k) => !selected.includes(k))
              .map((c) => (
                <option key={c} value={c}>
                  {c} · {obj.catalog[c].name}
                </option>
              ))}
          </select>
          <button onClick={() => project(code, selected[1])}>
            新建 Python 策略 →
          </button>
          {peers.map((c) => (
            <button
              key={c}
              onClick={() => setPeers(peers.filter((k) => k !== c))}
            >
              {c} ×
            </button>
          ))}
          {obj.quotes[code] && (
            <span className="muted">
              {obj.quotes[code].last} · v{obj.quotes[code].version} ·{" "}
              {obj.quotes[code].count} 条
            </span>
          )}
        </div>
      )}
      {!obj.quotes[code] && ready.length > 0 && (
        <p className="warning">{code} 尚未下载，请选择已入库的品种。</p>
      )}
      {obj.quotes[code] &&
        (obj.errors[code] ||
          Date.parse(obj.today) - Date.parse(obj.quotes[code].last) >
            4 * 86400000) && (
          <div className="warning">
            {obj.errors[code] || "日线滞后"} · {obj.quotes[code].last}
          </div>
        )}
      <Activity mode={page === etfPages[0] ? "visible" : "hidden"}>
        <div className="stack">
          <Overview
            obj={obj}
            watch={watch}
            toggle={(c) =>
              persist({
                etfs: watch.includes(c)
                  ? watch.filter((k) => k !== c)
                  : [...watch, c],
              })
            }
            choose={choose}
            code={code}
          />
          {obj.quotes[code] && (
            <Detail key={code} obj={obj} m={m} codes={selected} go={go} />
          )}
        </div>
      </Activity>
      {obj.quotes[code] && (
        <>
          {(visited.includes(etfPages[1]) || page === etfPages[1]) && (
            <Activity mode={page === etfPages[1] ? "visible" : "hidden"}>
              <EtfStudy obj={obj} codes={selected} m={m} />
            </Activity>
          )}
          {(visited.includes(etfPages[2]) || page === etfPages[2]) && (
            <Activity mode={page === etfPages[2] ? "visible" : "hidden"}>
              <EtfReplay
                key={code}
                obj={obj}
                codes={selected}
                m={m}
                persist={persist}
                saved={user.prefs.etfPlan}
              />
            </Activity>
          )}
        </>
      )}
    </>
  );
}
function Overview({
  obj,
  watch,
  toggle,
  choose,
  code,
}: {
  obj: Directory;
  watch: string[];
  toggle: (c: string) => void;
  choose: (c: string) => void;
  code: string;
}) {
  const [filter, change] = useState("全部"),
    [s, search] = useState(""),
    [sort, order] = useState(10),
    [dir, reverse] = useState(-1);
  const heads = [
    "自选",
    "代码",
    "简称",
    "细分",
    "价格",
    "日收益",
    "5 日",
    "21 日",
    "250 日",
    "成交额 / 亿",
    "20 日中位 / 亿",
    "规模 / 亿",
    "管理费 %",
    "托管费 %",
    "波动率",
    "回撤",
    "夏普",
    "折溢价",
    "行情日期",
    "待核天数",
    "跟踪指数",
    "规模日期",
  ];
  const all = Object.values(obj.catalog);
  const rows = all
    .filter(
      (r) =>
        (filter === "全部" ||
          r.group === filter ||
          (filter === "自选" && watch.includes(r.code))) &&
        [r.code, r.name, r.index, r.style, r.manager]
          .join(" ")
          .toLowerCase()
          .includes(s.trim().toLowerCase()),
    )
    .map((r) => {
      const q = obj.quotes[r.code];
      return [
        watch.includes(r.code) ? 1 : 0,
        r.code,
        r.name,
        r.style,
        q?.price,
        ...(q?.returns ?? Array(4).fill(null)),
        q?.amount / 1e8,
        q?.turn / 1e8,
        r.size,
        r.fee,
        r.trust,
        q?.vol,
        q?.drawdown,
        q?.sharpe,
        q?.nav ? q.price / q.nav - 1 : null,
        q?.last,
        q?.flags,
        r.index,
        r.sizeDate,
      ] as (string | number | undefined | null)[];
    })
    .sort((a, b) => {
      const x = a[sort],
        y = b[sort],
        missing = (v: unknown) => v == null || Number.isNaN(v);
      return missing(x) || missing(y)
        ? Number(missing(x)) - Number(missing(y))
        : dir *
            (typeof x === "number"
              ? x - Number(y)
              : String(x).localeCompare(String(y)));
    });
  return (
    <Panel
      title={
        <>
          沪深债券 ETF{" "}
          <span className="et-count">
            {rows.length} / {all.length}
          </span>
        </>
      }
      actions={
        <>
          <Tabs
            options={["全部", "利率债", "信用债", "可转债", "自选"]}
            value={filter}
            onChange={change}
          />
          <input
            placeholder="代码、名称或指数"
            type="search"
            value={s}
            onChange={(e) => search(e.target.value)}
          />
          <Export
            onClick={() =>
              download("ETF-Catalog", [
                heads,
                ...rows.map((row) =>
                  row.map((v) =>
                    typeof v === "number" && !isFinite(v)
                      ? undefined
                      : (v ?? undefined),
                  ),
                ),
              ])
            }
          />
        </>
      }
    >
      <Grid
        cls="et-list"
        headers={heads.map((h, i) => (
          <button
            onClick={() => {
              order(i);
              reverse(sort === i ? -dir : i <= 3 ? 1 : -1);
            }}
          >
            {h}
            {sort === i ? (dir > 0 ? " ↑" : " ↓") : ""}
          </button>
        ))}
        rows={rows.map((row) => {
          const c = String(row[1]);
          return row.map((v, i) =>
            i === 0 ? (
              <button aria-label={"自选 " + c} onClick={() => toggle(c)}>
                <Star
                  size={16}
                  fill={v ? "#eda937" : "none"}
                  color={v ? "#d99926" : "#94a5b7"}
                />
              </button>
            ) : i === 1 || i === 2 ? (
              <button
                className={code === c ? "et-active" : ""}
                onClick={() => {
                  choose(c);
                  if (obj.quotes[c])
                    requestAnimationFrame(() =>
                      document.getElementById("et-detail")?.scrollIntoView(),
                    );
                }}
              >
                {v}
              </button>
            ) : typeof v === "number" ? (
              [5, 6, 7, 8, 14, 15, 17].includes(i) ? (
                <span className={i === 14 ? "" : tone(v)}>{pct(v)}</span>
              ) : (
                fmt(v, i === 4 ? 3 : i === 19 ? 0 : 2)
              )
            ) : (
              (v ?? "—")
            ),
          );
        })}
      />
      <p>
        按跟踪指数初分 · 收益含推算分红，待核数据仅供筛查。风险指标取最近最多
        250 个日收益，年化按 250
        日，零无风险利率。折溢价仅用同日净值。点击列名排序，点击代码查看详情。
      </p>
    </Panel>
  );
}
function Detail({
  obj,
  codes,
  m,
  go,
}: {
  obj: Directory;
  codes: string[];
  m?: Market;
  go: (s: string) => void;
}) {
  const code = codes[0],
    q = obj.quotes[code],
    r = obj.catalog[code];
  const [period, setPeriod] = useState("日 K"),
    [type, display] = useState("K 线"),
    [adjust, change] = useState("原价"),
    [factor, setFactor] = useState("G30"),
    [sub, switchSub] = useState("成交额");
  const [set, update] = useState<Record<string, Details>>({});
  const [error, fail] = useState("");
  const path = codes
    .map((c) => "etf/" + c + "/" + obj.quotes[c].version)
    .join(",");
  useEffect(() => {
    const token = new AbortController();
    fail("");
    update({});
    Promise.all(
      path
        .split(",")
        .map(
          async (p) =>
            [
              p.split("/")[1],
              await api<Details>(p, undefined, "GET", token.signal),
            ] as const,
        ),
    )
      .then((entries) => {
        if (!token.signal.aborted) update(Object.fromEntries(entries));
      })
      .catch((e) => {
        if (!token.signal.aborted) fail(e.message);
      });
    return () => token.abort();
  }, [path]);
  const detail = set[code];
  if (!detail || codes.some((c) => !set[c]))
    return <div id="et-detail">{error || "加载中…"}</div>;
  const { bars, gaps } = detail;
  const last = bars.at(-1)!;
  const report = bars
    .filter((b) => b.published)
    .sort((a, b) => b.published!.localeCompare(a.published!))[0];
  const candles = aggregate(
    bars.map((b) => {
      const scale =
        adjust === "原价" ? 1 : adjust === "前复权" ? b.adj / last.adj : b.adj;
      return {
        start: b.d,
        end: b.d,
        count: 1,
        open: b.o * scale,
        close: b.c * scale,
        low: b.l * scale,
        high: b.h * scale,
      };
    }),
    period,
  );
  const dates = candles.map((b) => b.end);
  let offset = 0;
  const parts = candles.map((b) => {
    const group = bars.slice(offset, offset + b.count);
    offset += b.count;
    return group;
  });
  const value = (b: Bar) =>
    sub === "净申购"
      ? b.flow == null
        ? null
        : b.flow / 1e8
      : sub === "跟踪误差 %"
        ? b.tracking == null
          ? null
          : b.tracking * 100
        : sub === "份额"
          ? b.shares
            ? b.shares / 1e8
            : null
          : sub === "基金净值"
            ? (b.nav ?? null)
            : sub === "每份分红"
              ? b.dividend
              : b.a / 1e8;
  const axis = (index: number) => ({
    type: "category",
    data: dates,
    gridIndex: index,
    axisLabel: { show: index === 2 },
  });
  const yAxis = (index: number, name: string) => ({
    name,
    type: "value",
    scale: true,
    gridIndex: index,
    splitLine: { lineStyle: { type: "dashed", color: "#e4ebf1" } },
  });
  const compare = codes.map(
    (c) => new Map(set[c].bars.map((b) => [b.d, b.total])),
  );
  const common = dates.filter((d) => compare.every((map) => map.has(d)));
  const issues = bars.filter(
    (b) => b.flags.length || b.dividend || b.units !== 1,
  );
  return (
    <div className="stack" id="et-detail">
      <Panel
        title={r.code + " · " + r.name}
        actions={
          <>
            <Tabs
              options={["日 K", "周 K", "月 K"]}
              value={period}
              onChange={setPeriod}
            />
            <Tabs options={["K 线", "折线"]} value={type} onChange={display} />
            <Tabs
              options={["原价", "前复权", "后复权"]}
              value={adjust}
              onChange={change}
            />
            <BarExport code={code} rows={bars} />
          </>
        }
      >
        <p>
          {r.index} · {r.manager} · 上市 {r.listed} · {q.source} · {q.first} —{" "}
          {q.last} · v{q.version}
        </p>
        <div className="et-row">
          <strong className="et-price">{fmt(last.c, 3)}</strong>
          <b className={tone(last.ret)}>{pct(last.ret, 3)}</b>
          <select value={factor} onChange={(e) => setFactor(e.target.value)}>
            {factorOptions()}
          </select>
          <Tabs
            options={[
              "成交额",
              "份额",
              "基金净值",
              "每份分红",
              "净申购",
              "跟踪误差 %",
            ]}
            value={sub}
            onChange={switchSub}
          />
          <button onClick={() => go("ETF 研究")}>风险分析 →</button>
          <button onClick={() => go("ETF 回测")}>策略回测 →</button>
        </div>
        <Plot
          height={535}
          option={{
            axisPointer: { link: [{ xAxisIndex: "all" }] },
            grid: [
              [28, 205],
              [273, 80],
              [391, 74],
            ].map(([top, height]) => ({ left: 68, right: 25, top, height })),
            xAxis: [0, 1, 2].map(axis),
            yAxis: [
              yAxis(0, adjust + " · CNY"),
              yAxis(1, factors[factor] + " %"),
              yAxis(
                2,
                sub +
                  (["成交额", "份额", "净申购"].includes(sub) ? " / 亿" : ""),
              ),
            ],
            dataZoom: [
              { type: "inside", xAxisIndex: [0, 1, 2] },
              { xAxisIndex: [0, 1, 2], height: 18, bottom: 9 },
            ],
            series: [
              type === "K 线"
                ? {
                    name: code,
                    type: "candlestick",
                    itemStyle: {
                      color: "#078775",
                      color0: "#da6642",
                      borderColor: "#078775",
                      borderColor0: "#da6642",
                    },
                    data: candles.map((b) => [b.open, b.close, b.low, b.high]),
                  }
                : {
                    type: "line",
                    name: code,
                    showSymbol: false,
                    data: candles.map((b) => b.close),
                  },
              {
                name: tr(factors[factor]),
                type: "line",
                showSymbol: false,
                xAxisIndex: 1,
                yAxisIndex: 1,
                data: dates.map((d) => curve(m, d, factor)),
              },
              {
                name: tr(sub),
                type: ["成交额", "每份分红", "净申购"].includes(sub)
                  ? "bar"
                  : "line",
                showSymbol: false,
                xAxisIndex: 2,
                yAxisIndex: 2,
                data: parts.map((group) =>
                  sub === "净申购"
                    ? group.every((b) => value(b) != null)
                      ? group.reduce((s, b) => s + value(b)!, 0)
                      : null
                    : sub === "成交额" || sub === "每份分红"
                      ? group.reduce((s, b) => s + (value(b) ?? 0), 0)
                      : value(group.at(-1)!),
                ),
              },
            ],
          }}
        />
        <p>
          {sub === "净申购" && "净申购估算为折算调整后份额变化乘同日净值。"}
          {sub === "跟踪误差 %" &&
            "需要连续 60 日净值收益与跟踪指数全收益，按 250 日年化。"}
          副图按期末日期对齐。缺少净值、份额或利率时留空。前复权仅用于看图。参考日历缺日　
          {gaps.join("、") || "—"}
        </p>
        <details>
          <summary>分红、折算及异常记录 · {issues.length}</summary>
          <Grid
            headers={[
              "日期",
              "来源因子",
              "每份分红",
              "到账日",
              "份额倍率",
              "提示",
            ]}
            rows={issues.map((b) => [
              b.d,
              b.f,
              b.dividend,
              b.pay ?? "—",
              b.units,
              b.flags.join("、") || "已补录",
            ])}
          />
        </details>
        <details>
          <summary>持仓披露与风险指标</summary>
          <Metrics
            items={[
              ["到期收益率 %", fmt(report?.ytm)],
              ["修正久期", fmt(report?.duration)],
              ["凸性", fmt(report?.convexity)],
              ["公告日", report?.published ?? "—"],
            ]}
          />
          <p>
            {report?.rating ?? "未披露评级"} · {report?.sector ?? "未披露行业"}{" "}
            · 报告期 {report?.d ?? "—"}
          </p>
        </details>
      </Panel>
      {codes.length > 1 && (
        <Panel title="共同区间 · 含息收益对比 %">
          {common.length > 1 ? (
            <Timeline
              dates={common}
              lines={codes.map((c, i) => ({
                name: c,
                data: common.map(
                  (d) =>
                    100 * (compare[i].get(d)! / compare[i].get(common[0])! - 1),
                ),
              }))}
            />
          ) : (
            <p>共同观测不足</p>
          )}
        </Panel>
      )}
    </div>
  );
}
