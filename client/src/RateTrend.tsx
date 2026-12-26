import { useState, type ReactNode } from "react";
import {
  Chart,
  Panel,
  Tabs,
  Export,
  download,
  fmt,
  signed,
  type Trace,
} from "./common";
import { offsetMonths, statistics } from "./cross";
import "./rates.css";

export const windows = {
  近一月: 1,
  近三月: 3,
  近半年: 6,
  近一年: 12,
  近三年: 36,
  近五年: 60,
  全部: 0,
  自定义: 0,
};
export function Spark({ values }: { values: (number | null)[] }) {
  const tail = values.slice(-60),
    v = tail.filter((x): x is number => x !== null);
  if (v.length < 2) return null;
  const lo = Math.min(...v),
    hi = Math.max(...v);
  return (
    <svg
      aria-hidden="true"
      className="hc-spark"
      viewBox="0 0 72 22"
      preserveAspectRatio="none"
    >
      <path
        d={tail
          .map((x, i) =>
            x == null
              ? ""
              : (tail[i - 1] == null ? "M" : "L") +
                ((71 * i) / (tail.length - 1)).toFixed(2) +
                "," +
                (lo === hi ? 11 : 20 - (18 * (x - lo)) / (hi - lo)).toFixed(2),
          )
          .join("")}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
export function RateTrend({
  days,
  lines,
  unit,
  title,
  actions,
  extras = [],
  note,
  precision = 2,
  initial = "近半年",
  stats = true,
}: {
  days: string[];
  lines: Trace[];
  unit: string;
  title: string;
  actions?: ReactNode;
  extras?: Trace[];
  note?: ReactNode;
  precision?: number;
  initial?: string;
  stats?: boolean;
}) {
  const [window, set] = useState(initial),
    [from, start] = useState(""),
    [to, end] = useState("");
  const last = days.at(-1),
    range = windows[window as keyof typeof windows];
  const lower = last && range ? offsetMonths(last, range) : "";
  const custom = window === "自定义";
  const selected = days
    .map((_, i) => i)
    .filter(
      (i) =>
        days[i] > lower &&
        (!custom || ((!from || days[i] >= from) && (!to || days[i] <= to))),
    );
  const labels = selected.map((i) => days[i]);
  const slice = (l: Trace) => ({
    ...l,
    data: selected.map((i) => l.data[i] ?? null),
    notes: l.notes && selected.map((i) => l.notes![i]),
  });
  const traces = lines.map(slice);
  const v = traces[0]?.data.filter((x): x is number => x !== null) ?? [],
    summary = statistics(v);
  const cols = [...traces, ...extras.map(slice)];
  return (
    <Panel
      cls="rate-trend"
      title={title}
      actions={
        <>
          {actions}
          <Tabs options={Object.keys(windows)} value={window} onChange={set} />
          {summary && (
            <Export
              onClick={() =>
                download(title + "-" + labels.at(-1), [
                  [
                    "日期",
                    ...cols.map(
                      (l, i) =>
                        l.name + (i < traces.length ? " (" + unit + ")" : ""),
                    ),
                  ],
                  ...labels.map((d, i) => [
                    d,
                    ...cols.map((l) => l.data[i] ?? undefined),
                  ]),
                ])
              }
            />
          )}
        </>
      }
    >
      {custom && (
        <div className="tools rate-range">
          <label>
            起始日{" "}
            <input
              type="date"
              value={from}
              onChange={(e) => start(e.target.value)}
            />
          </label>
          <label>
            截止日{" "}
            <input
              type="date"
              value={to}
              onChange={(e) => end(e.target.value)}
            />
          </label>
        </div>
      )}
      {!summary ? (
        <p>所选区间无有效观测，请调整日期或数据源。</p>
      ) : (
        <>
          <div className="rate-summary">
            <strong>
              {fmt(v.at(-1)!, precision)} <small>{unit}</small>
            </strong>
            <span>
              {lines[0].name} · {labels[traces[0].data.lastIndexOf(v.at(-1)!)]}
            </span>
            {v.length > 1 && (
              <span>
                区间变动　{signed(v.at(-1)! - v[0], precision)}{" "}
                {unit === "%" ? "个百分点" : unit}
              </span>
            )}
          </div>
          <Chart
            key={lines.map((l) => l.name).join("|")}
            toggle
            labels={labels}
            lines={traces}
            unit={" " + unit}
            decimals={precision}
            height={268}
          />
          <p>
            {labels[0]} 至 {labels.at(-1)}　·　主序列 {v.length} 期　{note}
          </p>
          {stats && (
            <div className="rate-stats">
              {Object.entries({
                区间低点: summary.low,
                区间高点: summary.high,
                均值: summary.mean,
                中位数: summary.median,
                标准差: summary.sd,
              }).map(([k, n]) => (
                <div key={k}>
                  {k}
                  <b>{fmt(n, precision)}</b>
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </Panel>
  );
}
