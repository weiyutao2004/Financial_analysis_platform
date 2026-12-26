import { tr } from "./i18n";
import { useEffect, useRef, useState, type ReactNode } from "react";
import * as charts from "echarts/core";
import { LineChart, BarChart } from "echarts/charts";
import { GridComponent, TooltipComponent } from "echarts/components";
import { CanvasRenderer } from "echarts/renderers";
import { Download } from "lucide-react";

charts.use([
  LineChart,
  BarChart,
  GridComponent,
  TooltipComponent,
  CanvasRenderer,
]);
export type MarketKey = "cn" | "cdb" | "us";
export type Instrument = {
  code: string;
  source?: "model" | "manual" | "file";
  market: MarketKey;
  coupon: number;
  settle: string;
  maturity: string;
  frequency: number;
  face: number;
  ytm?: number;
  clean?: number;
};
export type Quote = Instrument & {
  clean: number;
  ytm: number;
  dirty: number;
  accrued: number;
  duration: number;
  convexity: number;
  years: number;
  dv01: number;
  shockPnl: number;
  cashflows: Record<string, number>;
};
export type Book = { version: number; bonds: Instrument[] };
export type Risk = {
  rows: Quote[];
  totals: Record<
    string,
    {
      marketValue: number;
      dv01: number;
      pnl: number;
      duration: number;
      cashflows: Record<string, number>;
    }
  >;
};
export type Feed = {
  name: string;
  url: string;
  count: number;
  age: number;
  last: string;
  state: string;
  error?: string;
  sha256?: string;
};
export type BenchmarkReport = Omit<Feed, "age"> & {
  first?: string;
  kind: "policy" | "sora";
};
export type RateReport = Omit<Feed, "age" | "last"> & {
  first: string | null;
  last: string | null;
  group: string;
  label: string;
  unit: string;
  source: string;
  gaps: number;
  checked?: number;
  conflicts?: number;
  latestGap?: string;
  updating?: boolean;
  attempt?: number;
  success?: number;
  retry?: number;
  failures?: number;
  missingYears?: string[];
  years?: Record<
    string,
    { count: number; pages: { url: string; sha256: string }[] }
  >;
  fallback?: string;
};
export type Market = {
  rateStamp?: string;
  publication_type?: string;
  market_asof?: string;
  rates?: {
    ice: boolean;
    series: Record<string, Record<string, number>>;
    reports: Record<string, RateReport>;
  };
  quality?: {
    asof: string;
    rows: Record<
      string,
      { age: number | null; limit: number | null; status: string }
    >;
    issues: string[];
    checks: string[];
  };
  revision?: {
    base: number;
    dataset?: string;
    reason: string;
    restore?: number;
  };
  benchmarks?: {
    reports: Record<string, BenchmarkReport>;
    series: Record<string, Record<string, number>>;
    soraDates: Record<string, string>;
  };
  credit?: {
    tenors: number[];
    reports: Record<string, Omit<Feed, "age"> & { first?: string }>;
    series: Record<string, Record<string, number[]>>;
  };
  onshore?: {
    reports: Record<string, Omit<Feed, "age"> & { first?: string }>;
    series: Record<string, Record<string, number | [number, number]>>;
  };
  research?: import("./Research").Research;
  fundYields?: import("./fundHistory").FundYields;
  domesticHistory?: Record<string, import("./Research").Fund>;
  asof: string;
  id: number;
  tenors: number[];
  models: Quote[];
  series: Record<string, Record<string, number[]>>;
  reports: Record<string, Feed>;
  history: Record<string, number[]>;
  versions: { id: number; asof: string }[];
  checks: {
    name: string;
    n: number;
    max: number;
    mean: number;
    ok: boolean;
    limit: number;
  }[];
};
export const names = {
  cn: "中国国债",
  cdb: "国开债",
  us: "美国国债",
  zero: "国债即期",
};
export const colors = ["#069780", "#4e7ee5", "#d79628", "#9567db"];
export const fmt = (v: number | undefined, d = 2) =>
  v == null || !Number.isFinite(v)
    ? "—"
    : v.toLocaleString("zh-CN", {
        minimumFractionDigits: d,
        maximumFractionDigits: d,
      });
export const signed = (v: number, d = 2) => (v > 0 ? "+" : "") + fmt(v, d);
export const tone = (v: number) =>
  v > 1e-8 ? "up" : v < -1e-8 ? "down" : "muted";
export const days = (m: Market, key: string) =>
  Object.keys(m.series[key]).sort();
export const time = (s: string) =>
  new Date(s)
    .toLocaleString("sv-SE", { timeZone: "Asia/Shanghai" })
    .slice(0, 16);
export let workspace = "";
export function setWorkspace(id: string) {
  workspace = id;
}
export async function api<T>(
  path: string,
  data?: unknown,
  method = "POST",
  signal?: AbortSignal,
): Promise<T> {
  const file = data instanceof File;
  const session = workspace;
  if (path === "session/check" && !session) return undefined as T;
  const r = await fetch("/api/" + path, {
    method: data === undefined ? "GET" : method,
    signal,
    headers: {
      "X-Bond-Desk": "1",
      "X-Workspace": session,
      ...(data !== undefined
        ? {
            "Content-Type": file
              ? "application/octet-stream"
              : "application/json",
          }
        : {}),
    },
    body: data === undefined ? undefined : file ? data : JSON.stringify(data),
  });
  if (r.status === 401 && session && session === workspace)
    window.dispatchEvent(new Event("session-end"));
  const body = await r.json();
  if (!r.ok)
    throw Error(
      typeof body.detail === "string"
        ? body.detail
        : "参数超出范围，请检查数据",
    );
  return body;
}
export function useAnalysis<T>(
  path: string,
  body: unknown,
): { value?: T; error?: string } {
  const [result, setResult] = useState<{
    key: string;
    value?: T;
    error?: string;
  }>();
  const key = JSON.stringify(body);
  useEffect(() => {
    if (body === null) return;
    let active = true;
    const timer = setTimeout(
      () =>
        api<T>(path, JSON.parse(key))
          .then((value) => {
            if (active) setResult({ key: path + key, value });
          })
          .catch((e) => {
            if (active) setResult({ key: path + key, error: e.message });
          }),
      160,
    );
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [path, key]);
  return result?.key === path + key ? result : {};
}
export function download(
  name: string,
  rows: (string | number | undefined)[][],
) {
  const quote = (val: unknown) =>
    '"' +
    String(
      typeof val === "string" &&
        /^[\s]*[=+@-]/.test(val) &&
        !Number.isFinite(Number(val))
        ? "'" + val
        : (val ?? ""),
    ).replaceAll('"', '""') +
    '"';
  const blob = new Blob(
    ["\ufeff" + rows.map((row) => row.map(quote).join(",")).join("\r\n")],
    { type: "text/csv;charset=utf-8" },
  );
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name + ".csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 500);
}
export function Export({ onClick }: { onClick: () => void }) {
  return (
    <button onClick={onClick} title="下载 CSV">
      <Download size={15} />
      导出
    </button>
  );
}
export function Tabs<T extends string>({
  options,
  value,
  onChange,
}: {
  options: readonly T[];
  value: T;
  onChange: (key: T) => void;
}) {
  return (
    <div className="tabs">
      {options.map((x) => (
        <button
          key={x}
          className={value === x ? "selected" : ""}
          onClick={() => onChange(x)}
        >
          {x}
        </button>
      ))}
    </div>
  );
}
export function Panel({
  title,
  actions,
  children,
  cls = "",
}: {
  title: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  cls?: string;
}) {
  return (
    <section className={"panel " + cls}>
      <div className="panel-top">
        <h2>{title}</h2>
        <div className="tools">{actions}</div>
      </div>
      {children}
    </section>
  );
}
export function Field({
  title,
  value,
  onChange,
  step = "any",
  min,
  max,
}: {
  title: string;
  value: number;
  onChange: (v: number) => void;
  step?: string;
  min?: number;
  max?: number;
}) {
  return (
    <label>
      {title}
      <input
        type="number"
        min={min}
        max={max}
        step={step}
        value={Number.isFinite(value) ? value : ""}
        onChange={(e) => onChange(e.currentTarget.valueAsNumber)}
      />
    </label>
  );
}
export function Metrics({ items }: { items: [string, ReactNode][] }) {
  return (
    <div className="metrics">
      {items.map(([k, v]) => (
        <div key={k}>
          <small>{k}</small>
          <strong>{v}</strong>
        </div>
      ))}
    </div>
  );
}
export type Trace = {
  name: string;
  data: (number | null)[];
  color?: string;
  dashed?: boolean;
  dots?: boolean;
  bar?: boolean;
  step?: boolean;
  notes?: string[];
  tail?: number;
  now?: boolean;
};
export function Chart({
  labels,
  lines,
  height = 264,
  tiny = false,
  unit = "",
  curve = false,
  decimals = 2,
  toggle = false,
}: {
  labels: string[];
  lines: Trace[];
  height?: number;
  tiny?: boolean;
  unit?: string;
  curve?: boolean;
  decimals?: number;
  toggle?: boolean;
}) {
  const [hidden, hide] = useState<string[]>([]);
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = el.current!;
    const chart = charts.init(node);
    const resize = new ResizeObserver(() => chart.resize());
    resize.observe(node);
    return () => {
      resize.disconnect();
      chart.dispose();
    };
  }, []);
  useEffect(() => {
    const chart = charts.getInstanceByDom(el.current!);
    if (!chart) return;
    const option = {
      animation: false,
      grid: tiny
        ? { left: 2, right: 2, top: 4, bottom: 3 }
        : { left: 10, right: 18, bottom: 6, top: 13, containLabel: true },
      tooltip:
        tiny && lines[0]?.tail == null
          ? { show: false }
          : {
              trigger: "axis",
              confine: true,
              renderMode: "richText",
              backgroundColor: "#152b40",
              borderWidth: 0,
              textStyle: { color: "#fff", fontSize: 12 },
              valueFormatter: (v: number, index: number) => {
                const note =
                  lines.length === 1 ? lines[0].notes?.[index] : undefined;
                return v == null
                  ? "—"
                  : fmt(v, decimals) + unit + (note ? " · " + tr(note) : "");
              },
            },
      xAxis: {
        type: "category",
        show: !tiny,
        data: labels,
        boundaryGap: lines.some((l) => l.bar),
        axisTick: { show: false },
        axisLine: { show: false },
        axisLabel: {
          hideOverlap: true,
          color: "#718095",
          margin: 13,
          fontSize: 12,
          formatter: (s: string) =>
            s.length === 10 ? s.slice(2).replaceAll("-", "/") : s,
        },
      },
      yAxis: {
        type: "value",
        show: !tiny,
        scale: true,
        splitNumber: 4,
        axisLabel: {
          color: "#718095",
          fontSize: 11,
          margin: 10,
          formatter: (v: number) =>
            v.toLocaleString("zh-CN", { maximumFractionDigits: 10 }),
        },
        splitLine: { lineStyle: { color: "#e3e9ef", type: "dashed" } },
      },
      series: lines.map((line, i) => {
        const color = line.color || colors[i];
        return {
          name: tr(line.name),
          type: line.bar ? "bar" : "line",
          data:
            toggle && lines.length > 1 && hidden.includes(line.name)
              ? []
              : line.now
                ? line.data.map((v, j) =>
                    j === line.data.length - 1
                      ? {
                          value: v,
                          symbolSize: 9,
                          symbol: "circle",
                          itemStyle: {
                            color: "#048c7b",
                            borderWidth: 1,
                            borderColor: "#fff",
                          },
                        }
                      : v,
                  )
                : line.data,
          barMaxWidth: 30,
          step: line.step ? "end" : false,
          smooth: tiny ? 0.3 : curve ? 0.22 : false,
          showSymbol: curve || !!line.dots || line.now,
          showAllSymbol: line.now,
          symbol: "circle",
          symbolSize: line.now ? 0 : 7,
          itemStyle: {
            color,
            borderColor: curve ? "white" : undefined,
            borderWidth: curve ? 1.5 : 0,
            borderRadius: [3, 3, 0, 0],
          },
          lineStyle: {
            width: line.dots ? 0 : tiny ? 1.8 : 2.5,
            type:
              line.dashed || (line.tail != null && line.tail >= 0)
                ? "dashed"
                : "solid",
          },
          areaStyle:
            i === 0 && !line.bar
              ? {
                  color: new charts.graphic.LinearGradient(0, 0, 0, 1, [
                    { offset: 0, color: color + (tiny ? "42" : "23") },
                    { offset: 1, color: color + "00" },
                  ]),
                }
              : undefined,
        };
      }),
    };
    const start = lines[0]?.tail;
    if (lines.length === 1 && start != null && start > 0) {
      const base = option.series[0];
      option.series.push({
        ...base,
        name: "",
        data: lines[0].data.map((v, i) => (i < start ? v : null)),
        lineStyle: { ...base.lineStyle, type: "solid" },
        areaStyle: undefined,
        showSymbol: false,
        ...{ silent: true, tooltip: { show: false } },
      });
    }
    chart.setOption(option, true);
  }, [
    JSON.stringify([
      labels,
      lines,
      tiny,
      unit,
      decimals,
      curve,
      hidden,
      toggle,
    ]),
  ]);
  return (
    <div style={{ minWidth: 0 }}>
      {!tiny && (
        <div className="legend">
          {lines.map((l, i) =>
            toggle && lines.length > 1 ? (
              <button
                key={l.name}
                aria-pressed={!hidden.includes(l.name)}
                onClick={() =>
                  hide((prev) =>
                    prev.includes(l.name)
                      ? prev.filter((k) => k !== l.name)
                      : lines.every(
                            (q) => q.name === l.name || prev.includes(q.name),
                          )
                        ? []
                        : [...prev, l.name],
                  )
                }
              >
                <i style={{ background: l.color || colors[i] }} />
                {tr(l.name)}
              </button>
            ) : (
              <span key={l.name}>
                <i style={{ background: l.color || colors[i] }} />
                {l.name}
              </span>
            ),
          )}
          <small>{unit}</small>
        </div>
      )}
      <div
        role="img"
        aria-label={lines.map((l) => l.name).join("、")}
        style={{ height }}
        ref={el}
      />
    </div>
  );
}
