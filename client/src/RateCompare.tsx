import { useState, useRef, useEffect } from "react";
import * as charts from "echarts/core";
import { DataZoomComponent } from "echarts/components";
import {
  Panel,
  Export,
  download,
  fmt,
  Tabs,
  type Market,
  colors,
} from "./common";
import { RateTrend } from "./RateTrend";
import { Government, sovereign } from "./RateMarkets";
import { tr } from "./i18n";
import {
  creditHistory,
  creditCell,
  sameDayDifference,
  rollingRank,
} from "./cross";
import { fundCatalog, yieldRows } from "./fundHistory";
import { type Session } from "./Research";
charts.use([DataZoomComponent]);
type Series = Record<string, number>;
type Leg = { title: string; unit: string; series: Series };
function spread(m: Market, term: number) {
  return sameDayDifference(sovereign(m, "us", term), sovereign(m, "cn", term));
}
function stackedRows(legs: Leg[]) {
  const dates = Array.from(
    new Set(legs.flatMap((l) => Object.keys(l.series))),
  ).sort();
  return dates.map((d) => [d, ...legs.map((l) => l.series[d])]);
}
function Stacked({ legs }: { legs: Leg[] }) {
  const root = useRef<HTMLDivElement>(null);
  const active = legs.filter((l) => Object.keys(l.series).length);
  const rows = stackedRows(active);
  const key = JSON.stringify(active);
  useEffect(() => {
    const el = root.current;
    if (!el || !active.length) return;
    const chart = charts.init(el);
    const labels = rows.map((r) => r[0]);
    const indexes = active.map((_, i) => i);
    const opt = {
      animation: false,
      grid: active.map((_, i) => ({
        top: i * 135 + 28,
        left: 60,
        right: 24,
        height: 91,
      })),
      xAxis: active.map((_, i) => ({
        type: "category",
        gridIndex: i,
        data: labels,
        boundaryGap: false,
        axisLabel: { show: i === active.length - 1, hideOverlap: true },
      })),
      yAxis: active.map((_, i) => ({
        type: "value",
        gridIndex: i,
        scale: true,
        splitNumber: 3,
        axisLabel: { fontSize: 11 },
        splitLine: { lineStyle: { color: "#e3e9ef", type: "dashed" } },
      })),
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      tooltip: {
        trigger: "axis",
        confine: true,
        renderMode: "richText",
        backgroundColor: "#152b40",
        textStyle: { color: "white" },
      },
      dataZoom: [
        {
          type: "slider",
          bottom: 2,
          height: 20,
          xAxisIndex: indexes,
          filterMode: "none",
        },
        {
          type: "inside",
          xAxisIndex: indexes,
          filterMode: "none",
          zoomOnMouseWheel: "ctrl",
        },
      ],
      series: active.map((l, i) => ({
        type: "line",
        name: tr(l.title) + " (" + l.unit + ")",
        xAxisIndex: i,
        yAxisIndex: i,
        showSymbol: false,
        connectNulls: false,
        itemStyle: { color: colors[i] },
        data: rows.map((r) => r[i + 1] ?? null),
      })),
    };
    chart.setOption(opt);
    const ro = new ResizeObserver(() => chart.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      chart.dispose();
    };
  }, [key]);
  return (
    <Panel
      cls="rate-trend"
      title="汇率与利差联动"
      actions={
        <Export
          onClick={() =>
            download("中美联动", [
              ["日期", ...active.map((l) => l.title + " (" + l.unit + ")")],
              ...rows,
            ])
          }
        />
      }
    >
      <div style={{ position: "relative" }}>
        {active.map((l, i) => (
          <strong
            style={{
              position: "absolute",
              top: i * 135,
              color: colors[i],
              fontSize: 12,
            }}
            key={l.title}
          >
            {tr(l.title)} · {l.unit}
          </strong>
        ))}
        <div
          role="img"
          aria-label="汇率与利差联动"
          ref={root}
          style={{ height: active.length * 135 + 45 }}
        />
      </div>
      <p>
        滚动下方滑块缩放，移动鼠标联动查看同日数据。各序列独立取值，缺失处断线。
      </p>
      {legs
        .filter((l) => !active.includes(l))
        .map((l) => (
          <p key={l.title}>{l.title} · 暂无共同观测</p>
        ))}
    </Panel>
  );
}
export function RateCompare({ m, session }: { m: Market; session: Session }) {
  const [term, set] = useState(10),
    [short, near] = useState(2),
    [left, cn] = useState("000198"),
    [right, us] = useState("VMFXX"),
    [mode, view] = useState("期限结构"),
    [yr, period] = useState("3 年"),
    [grade, choose] = useState("AAA"),
    [creditTerm, pick] = useState(3);
  const products = fundCatalog(m, session);
  const codes = (ccy: string) =>
    Object.keys(products).filter(
      (k) =>
        products[k].currency === ccy &&
        ["income", "domestic", "rate"].includes(products[k].kind),
    );
  const c = codes("CNY"),
    u = codes("USD"),
    a = c.includes(left) ? left : c[0],
    b = u.includes(right) ? right : u[0];
  function fund(k: string) {
    if (!k) return {};
    return Object.fromEntries(
      yieldRows(
        products[k].rows,
        session.extra.fundYields?.[k] ?? m.fundYields?.[k],
      )
        .filter((r) => r.rateOrigin !== "interpolated" && r.displayRate != null)
        .map((r) => [r.day, r.displayRate!]),
    );
  }
  const funds = [fund(a), fund(b)];
  const policies = m.benchmarks?.series;
  const quote = Object.fromEntries(
    Object.entries(m.onshore?.series.h10 ?? {}).flatMap(([d, x]) =>
      typeof x === "number" ? [[d, x]] : [],
    ),
  );
  const legs: Leg[] = [
    { title: "USD/CNY · H.10", unit: "CNY", series: quote },
    { title: term + " 年 · 美债 − 中债", unit: "bp", series: spread(m, term) },
    {
      title: short + " 年 · 美债 − 中债",
      unit: "bp",
      series: spread(m, short),
    },
    {
      title: "货基七日年化 · 美元 − 人民币",
      unit: "bp",
      series: sameDayDifference(funds[1], funds[0]),
    },
  ];
  const policy = mode === "政策利率",
    cash = mode === "货基收益",
    rank = mode === "信用分位";
  function slope(k: string) {
    return sameDayDifference(sovereign(m, k, 10), sovereign(m, k, 2));
  }
  function ranks(series: Series) {
    const days = Object.keys(series).sort(),
      v = rollingRank(
        days,
        days.map((d) => series[d]),
        parseInt(yr),
      );
    return Object.fromEntries(days.map((d, i) => [d, v[i]]));
  }
  const h = creditHistory(m, "国债", grade),
    cell = creditCell(
      h,
      "国债",
      grade,
      m.credit?.tenors.indexOf(creditTerm) ?? -1,
      parseInt(yr),
    );
  const domestic = cell
    ? Object.fromEntries(cell.dates.map((d, i) => [d, cell.points[i]]))
    : {};
  const foreign = Object.entries(m.rates?.reports ?? {}).find(
    ([, r]) => r.group === "美国公司债评级 · OAS" && r.label === grade,
  )?.[0];
  const [one, two]: Series[] = policy
    ? [policies?.CNY ?? {}, policies?.USD ?? {}]
    : cash
      ? funds
      : rank
        ? [ranks(domestic), ranks(foreign ? m.rates!.series[foreign] : {})]
        : [slope("cn"), slope("us")];
  const days = Object.keys(one)
    .filter((d) => Number.isFinite(one[d]) && Number.isFinite(two[d]))
    .sort();
  const diff = rank
    ? {}
    : sameDayDifference(two, one, policy || cash ? 100 : 1);
  const tenorSelect = (
    label: string,
    value: number,
    set: (v: number) => void,
    options: number[],
  ) => (
    <label>
      {label}{" "}
      <select
        aria-label={label}
        value={value}
        onChange={(e) => set(+e.target.value)}
      >
        {options.map((v) => (
          <option value={v} key={v}>
            {v} 年
          </option>
        ))}
      </select>
    </label>
  );
  const fundSelect = (
    ccy: string,
    keys: string[],
    code: string,
    select: (v: string) => void,
  ) => (
    <label>
      {ccy}{" "}
      <select value={code ?? ""} onChange={(e) => select(e.target.value)}>
        {keys.map((k) => (
          <option key={k} value={k}>
            {k} · {products[k].name}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <>
      <Government m={m} region="中美对比" />
      <div className="tools rate-range">
        {tenorSelect(
          "长期",
          term,
          set,
          m.tenors.filter((n) => n > short),
        )}
        {tenorSelect(
          "短期",
          short,
          near,
          m.tenors.filter((n) => n < term),
        )}
        {fundSelect("CNY", c, a, cn)}
        {fundSelect("USD", u, b, us)}
      </div>
      <Stacked legs={legs} />
      <div className="toolbar">
        <Tabs
          value={mode}
          onChange={view}
          options={["期限结构", "政策利率", "货基收益", "信用分位"]}
        />
        {rank && (
          <div className="tools">
            <Tabs
              value={grade}
              onChange={choose}
              options={["AAA", "AA", "A"]}
            />
            {tenorSelect("中国期限", creditTerm, pick, m.credit?.tenors ?? [])}
            <Tabs
              value={yr}
              onChange={period}
              options={["1 年", "3 年", "5 年"]}
            />
          </div>
        )}
      </div>
      <RateTrend
        title={mode + (mode === "期限结构" ? " · 10 年减 2 年" : "")}
        days={days}
        unit={policy || cash || rank ? "%" : "bp"}
        lines={[
          {
            name: cash ? a || "CNY" : rank ? "中国企业债对国债" : "中国",
            data: days.map((d) => one[d]),
          },
          {
            name: cash ? b || "USD" : rank ? "美国公司债 OAS" : "美国",
            data: days.map((d) => two[d]),
          },
        ]}
        note={
          rank
            ? "各日按各自历史独立计算，样本不足时按已有历史计算。中美评级标准、期限和利差口径不同，不直接相减。"
            : cash
              ? "按同日七日年化观测或万份收益复算，不含插值。"
              : policy
                ? "采用 BIS 政策利率序列，不等同货基收益。"
                : "同日各自的 10 年国债收益率减 2 年收益率。"
        }
        extras={
          rank ? [] : [{ name: "美减中 bp", data: days.map((d) => diff[d]) }]
        }
      />
      {!rank && days.length > 0 && (
        <RateTrend
          title={mode + " · 美减中"}
          days={days}
          unit="bp"
          lines={[{ name: "美减中", data: days.map((d) => diff[d]) }]}
        />
      )}
      <p>
        跨市场收盘与披露时间不同。图表仅用于事后比较，交易研究需按实际可用时间滞后处理。
      </p>
    </>
  );
}
