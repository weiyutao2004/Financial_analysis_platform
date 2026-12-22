import { useEffect, useRef, useState, type ReactNode } from "react";
import { api, download, Export, fmt, type Market } from "./common";
import { candleInside, followLatest } from "./candleZoom";
import * as charts from "echarts/core";
import { ScatterChart, CandlestickChart } from "echarts/charts";
import {
  DataZoomComponent,
  LegendComponent,
  MarkPointComponent,
  MarkAreaComponent,
} from "echarts/components";
import { tr } from "./i18n";
import "./etf.css";

charts.use([
  ScatterChart,
  CandlestickChart,
  DataZoomComponent,
  LegendComponent,
  MarkPointComponent,
  MarkAreaComponent,
]);
export type Product = {
  code: string;
  name: string;
  group: string;
  style: string;
  index: string;
  manager: string;
  listed: string;
  fee: number;
  trust: number;
  size: number;
  sizeDate: string;
  inactive?: boolean;
};
export type Quote = {
  first: string;
  last: string;
  version: number;
  price: number;
  amount: number;
  turn: number;
  flags: number;
  count: number;
  source: string;
  hash: string;
  shares?: number;
  nav?: number;
  vol: number;
  drawdown: number;
  sharpe: number;
  returns: number[];
};
export type Directory = {
  catalog: Record<string, Product>;
  quotes: Record<string, Quote>;
  stamp: string;
  today: string;
  errors: Record<string, string>;
  notes: string[];
  last?: string;
};
export type Bar = {
  d: string;
  o: number;
  c: number;
  h: number;
  l: number;
  v: number;
  a: number;
  f: number;
  total: number;
  ret: number;
  adj: number;
  dividend: number;
  units: number;
  pay?: string;
  nav?: number;
  shares?: number;
  flags: string[];
  flow?: number;
  tracking?: number;
  index_tr?: number;
  duration?: number;
  convexity?: number;
  ytm?: number;
  rating?: string;
  sector?: string;
  published?: string;
};
export type Details = { bars: Bar[]; gaps: string[] };
export const factors: Record<string, string> = {
  G1: "国债 1Y",
  G3: "国债 3Y",
  G5: "国债 5Y",
  G10: "国债 10Y",
  G30: "国债 30Y",
  C1: "国开债 1Y",
  C10: "国开债 10Y",
  Slope: "国债 10Y − 1Y",
  AAA: "企业债 AAA 3Y",
  "AAA-G": "AAA 利差 3Y",
  "AA-G": "AA 利差 3Y",
};
export function curve(
  m: Market | undefined,
  d: string,
  k: string,
): number | null {
  if (!m) return null;
  if (k === "Slope") {
    const l = curve(m, d, "G10"),
      s = curve(m, d, "G1");
    return l != null && s != null ? l - s : null;
  }
  if (k.startsWith("A")) {
    const c =
      m.credit?.series[k.split("-")[0]]?.[d]?.[m.credit.tenors.indexOf(3)];
    const g = curve(m, d, "G3");
    return k === "AAA" ? (c ?? null) : c != null && g != null ? c - g : null;
  }
  return (
    m.series[k.startsWith("G") ? "cn" : "cdb"]?.[d]?.[
      m.tenors.indexOf(Number(k.slice(1)))
    ] ?? null
  );
}
export const pct = (x?: number | null, n = 2) =>
  x != null && Number.isFinite(x) ? fmt(x * 100, n) + "%" : "—";
export const available = (obj: Directory) => Object.keys(obj.quotes).sort();
export const productOptions = (obj: Directory, all = false) =>
  Object.keys(all ? obj.catalog : obj.quotes)
    .sort()
    .map((k) => (
      <option key={k} value={k}>
        {k} · {obj.catalog[k].name}
      </option>
    ));
export const factorOptions = (rate = false) =>
  Object.entries(factors)
    .filter(([k]) => !rate || /^[CG]/.test(k))
    .map(([k, v]) => (
      <option key={k} value={k}>
        {v}
      </option>
    ));
export function DateBox({
  title,
  value,
  change,
}: {
  title: string;
  value: string;
  change: (s: string) => void;
}) {
  return (
    <label>
      {title}
      <input
        type="date"
        value={value}
        onChange={(e) => change(e.target.value)}
      />
    </label>
  );
}
export function versions(obj: Directory, codes: string[]) {
  return Object.fromEntries(codes.map((k) => [k, obj.quotes[k]?.version]));
}
export function useGet<T>(
  path: string,
  revision = 0,
): { value?: T; error?: string } {
  const [result, set] = useState<{ key: string; value?: T; error?: string }>();
  const key = path + "#" + revision;
  useEffect(() => {
    if (!path) return;
    const token = new AbortController();
    api<T>(path, undefined, "GET", token.signal)
      .then((value) => set({ key, value }))
      .catch((e) => {
        if (!token.signal.aborted) set({ key, error: e.message });
      });
    return () => token.abort();
  }, [key]);
  return result?.key === key || result?.key.startsWith(path + "#")
    ? result
    : {};
}
export function Grid({
  headers,
  rows,
  cls = "",
}: {
  headers: ReactNode[];
  rows: ReactNode[][];
  cls?: string;
}) {
  return (
    <div className={"et-scroll " + cls}>
      <table>
        <thead>
          <tr>
            {headers.map((h, i) => (
              <th key={i}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, j) => (
            <tr key={j}>
              {row.map((cell, i) => (
                <td key={i}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {!rows.length && <p>暂无记录</p>}
    </div>
  );
}
export function Plot({
  option,
  height = 285,
  zoomAxes,
  candle = false,
}: {
  zoomAxes?: number[];
  candle?: boolean;
  option: object;
  height?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const zoom = useRef({ start: 0, end: 100 });
  useEffect(() => {
    const el = ref.current!,
      chart = charts.init(el);
    const obs = new ResizeObserver(() => chart.resize());
    obs.observe(el);
    return () => {
      obs.disconnect();
      chart.dispose();
    };
  }, []);
  useEffect(() => {
    const chart = charts.getInstanceByDom(ref.current!);
    if (!chart) return;
    chart.setOption(
      {
        animation: false,
        color: [
          "#078775",
          "#497edb",
          "#da9134",
          "#9654af",
          "#536a80",
          "#c55049",
        ],
        tooltip: {
          trigger: "axis",
          renderMode: "richText",
          confine: true,
          valueFormatter: (v: number) => fmt(v, 4),
        },
        ...option,
        ...(zoomAxes && {
          dataZoom: [
            {
              id: candleInside,
              type: "inside",
              xAxisIndex: zoomAxes,
              ...(candle && zoom.current),
            },
            { type: "slider", xAxisIndex: zoomAxes, height: 18, bottom: 9 },
          ],
        }),
      },
      true,
    );
    if (candle)
      return followLatest(chart, zoom.current, (range) => {
        zoom.current = range;
      });
  }, [option, candle, zoomAxes]);
  return <div ref={ref} style={{ height, width: "100%" }} />;
}
export function Timeline({
  dates,
  lines,
  marks,
  bands,
}: {
  bands?: { name: string; start: string; end: string; color: string }[];
  dates: string[];
  lines: { name: string; data: (number | null)[] }[];
  marks?: {
    coord: [string, number];
    value: string;
    itemStyle: { color: string };
  }[];
}) {
  return (
    <Plot
      option={{
        grid: { left: 12, right: 18, top: 45, bottom: 54, containLabel: true },
        legend: { type: "scroll" },
        xAxis: { type: "category", data: dates, boundaryGap: false },
        yAxis: { type: "value", scale: true },
        dataZoom: [{ type: "inside" }, { height: 16, bottom: 8 }],
        series: lines.map((l, i) => ({
          ...l,
          name: tr(l.name),
          type: "line",
          symbol: "none",
          markArea:
            !i && bands
              ? {
                  silent: true,
                  label: { position: "insideTop", color: "#49637c" },
                  data: bands.map((b) => [
                    {
                      xAxis: b.start,
                      name: tr(b.name),
                      itemStyle: { color: b.color },
                    },
                    { xAxis: b.end },
                  ]),
                }
              : undefined,
          markPoint: !i && marks ? { symbolSize: 34, data: marks } : undefined,
        })),
      }}
    />
  );
}
export function BarExport({ code, rows }: { code: string; rows: Bar[] }) {
  return (
    <Export
      onClick={() =>
        download("ETF-" + code, [
          [
            "代码",
            "日期",
            "开",
            "高",
            "低",
            "收",
            "成交量/份",
            "成交额/元",
            "来源因子",
            "后复权系数",
            "含息指数",
            "日收益",
            "分红/份",
            "到账日",
            "份额倍率",
            "净值",
            "份额",
            "跟踪指数全收益",
            "估计净申购 / 元",
            "跟踪误差",
            "久期",
            "凸性",
            "到期收益率%",
            "评级",
            "行业",
            "公告日",
            "提示",
          ],
          ...rows.map((b) => [
            code,
            b.d,
            b.o,
            b.h,
            b.l,
            b.c,
            b.v,
            b.a,
            b.f,
            b.adj,
            b.total,
            b.ret,
            b.dividend,
            b.pay,
            b.units,
            b.nav,
            b.shares,
            b.index_tr,
            b.flow,
            b.tracking,
            b.duration,
            b.convexity,
            b.ytm,
            b.rating,
            b.sector,
            b.published,
            b.flags.join("、"),
          ]),
        ])
      }
    />
  );
}
