import { useEffect, useRef, useState } from "react";
import * as echarts from "echarts/core";
import { ScatterChart } from "echarts/charts";
import {
  DataZoomComponent,
  MarkAreaComponent,
  MarkLineComponent,
} from "echarts/components";
import { fmt, signed } from "./common";

echarts.use([
  ScatterChart,
  DataZoomComponent,
  MarkAreaComponent,
  MarkLineComponent,
]);
const green = "#008774",
  red = "#cf553b",
  gray = "#a7b6c6",
  ink = "#455f79";
export const reasons: Record<string, string> = {
  pending: "样本内未到期",
  closed: "到期休市",
  missingEntry: "缺购汇价",
  missingExit: "缺结汇价",
  missingLocal: "原币收益缺失",
  missingUsd: "换入币收益缺失",
  missingTarget: "换入币收益缺失",
};
export type WindowRow = {
  day: string;
  target: string;
  end?: string;
  days?: number;
  mid: number | null;
  status: string;
  entry?: number;
  exit?: number;
  local?: number;
  final?: number;
  profit?: number;
  delta?: number;
  pct?: number;
  acquired?: number;
  matured?: number;
  fx?: number;
  cost?: number;
  income?: number;
  breakeven?: number;
};
type Pair = [number | null, number | null];
export type FundLines = {
  annual: Pair[] | null;
  cumulative: Pair[];
  base: string | null;
};
export type View = "annual" | "cumulative" | "off";
export type FundView = { view: View; changeView: (view: View) => void };
const fundColors = ["#3269c8", "#a65ab1"];
const fundPercent = (n: number | null | undefined, places: number) =>
  n == null ? "—" : fmt(n, places) + "%";
type Line = [string, number | null][];
export function outcome(r: WindowRow) {
  return r.delta == null
    ? reasons[r.status]
    : r.delta > 0
      ? "跑赢"
      : r.delta < 0
        ? "跑输"
        : "持平";
}
function hue(v?: number) {
  return v == null ? gray : v > 0 ? green : v < 0 ? red : ink;
}

export function SpotChart({
  line,
  funds,
  origin,
  target,
  loan,
  quoteDigits,
  codes,
  controls,
  rows,
  selected,
  pick,
}: {
  line: Line;
  funds: FundLines;
  origin: string;
  target: string;
  loan: boolean;
  quoteDigits: number;
  codes: [string, string];
  controls: FundView;
  rows: WindowRow[];
  selected: WindowRow;
  pick: (s: string) => void;
}) {
  const { view, changeView } = controls;
  const mode = view === "annual" && !funds.annual ? "cumulative" : view;
  const visible = mode !== "off";
  const [solo, focus] = useState<number | null>(null);
  const values = mode === "annual" ? funds.annual! : funds.cumulative;
  const digits = mode === "annual" ? 3 : 4;
  const pair = target + "/" + origin;
  const originTitle = origin + (loan ? " 借款" : "");
  const pnl = loan ? "融资后损益" : "相对原币";
  const point = values[line.findIndex(([d]) => d === selected.day)];
  const zoom = useRef({ start: 0, end: 100 });
  const node = useRef<HTMLDivElement>(null);
  const instance = useRef<echarts.ECharts | null>(null);
  useEffect(() => {
    const chart = echarts.init(node.current!);
    instance.current = chart;
    const resizer = new ResizeObserver(() => chart.resize());
    resizer.observe(node.current!);
    const byDate = new Map(rows.map((r) => [r.day, r]));
    const dates = line.map((v) => v[0]);
    const dateIndex = new Map(dates.map((d, i) => [d, i]));
    const axes = visible ? [0, 1, 2] : [0, 1];
    const fundSeries = [0, 1]
      .filter((i) => solo === null || solo === i)
      .map((i) => ({
        id: "fund" + i,
        type: "line",
        name: i === 0 ? originTitle : target,
        xAxisIndex: 2,
        yAxisIndex: 2,
        showSymbol: dates.length < 15,
        symbol: "circle",
        symbolSize: 5,
        connectNulls: false,
        data: values.map((v) => v[i]),
        lineStyle: { color: fundColors[i], width: 2 },
        itemStyle: { color: fundColors[i] },
      }));
    const axis = {
      type: "category",
      data: dates,
      axisTick: { show: false },
      boundaryGap: true,
      axisLine: { lineStyle: { color: "#dbe4ec" } },
    };
    const grid = { left: 66, right: 18 };
    const guide = {
      axisLabel: { fontSize: 11, color: "#708299" },
      splitLine: { lineStyle: { color: "#e4ecf2", type: "dashed" } },
    };
    const points = rows.filter((x) => x.mid != null);
    const dense = points.length > 200;
    const marker = (kind: string, color: string, symbol: string) => ({
      type: "scatter",
      name: kind,
      symbol,
      symbolRotate: symbol === "triangle" ? 180 : 0,
      symbolSize: dense ? 5 : kind === "跑输" ? 10 : 9,
      z: 5,
      itemStyle: {
        color,
        opacity: 1,
        borderColor: "white",
        borderWidth: dense ? 0 : 1,
      },
      data: points
        .filter((r) =>
          kind === "无结果" ? r.delta == null : outcome(r) === kind,
        )
        .map((r) => [r.day, r.mid]),
    });
    chart.setOption({
      animation: false,
      grid: [
        { ...grid, top: 12, height: visible ? "34%" : "46%" },
        {
          ...grid,
          top: visible ? "74%" : "60%",
          height: visible ? "14%" : "22%",
        },
        ...(visible ? [{ ...grid, top: "47%", height: "18%" }] : []),
      ],
      axisPointer: { link: [{ xAxisIndex: "all" }] },
      tooltip: {
        trigger: "axis",
        confine: true,
        renderMode: "richText",
        backgroundColor: "#132b40",
        borderWidth: 0,
        textStyle: { color: "#fff", fontSize: 12 },
        formatter: (params: { axisValue: string; dataIndex: number }[]) => {
          if (!params.length) return "";
          const d = params[0].axisValue,
            r = byDate.get(d);
          const index = dateIndex.get(d);
          if (index === undefined) return "";
          const info = [
            pair + "   " + fmt(line[index][1] ?? undefined, quoteDigits),
          ];
          if (visible) {
            const label = mode === "annual" ? "年化" : "累计";
            if (solo !== 1)
              info.push(
                originTitle +
                  label +
                  "   " +
                  fundPercent(values[index][0], digits),
              );
            if (solo !== 0)
              info.push(
                target + label + "   " + fundPercent(values[index][1], digits),
              );
          }
          if (!r) return [d, ...info, "非选定买入日"].join("\n");
          return [
            d + "   " + outcome(r),
            ...info,
            ...(r.delta != null
              ? [
                  "换回日   " + r.end + " · " + r.days + " 天",
                  "购汇   " +
                    fmt(r.entry, quoteDigits) +
                    "    结汇   " +
                    fmt(r.exit, quoteDigits),
                  "换回 " + origin + "   " + fmt(r.final),
                  (loan ? "应还本息   " : "原币留存   ") + fmt(r.local),
                  pnl + "   " + signed(r.delta) + " " + origin,
                ]
              : ["计划到期   " + r.target]),
          ].join("\n");
        },
      },
      dataZoom: [
        {
          type: "inside",
          xAxisIndex: axes,
          ...zoom.current,
          zoomOnMouseWheel: "ctrl",
        },
        {
          type: "slider",
          xAxisIndex: axes,
          ...zoom.current,
          height: 19,
          bottom: 5,
          showDataShadow: false,
          borderColor: "#d9e4e9",
          fillerColor: "#1285731a",
          brushSelect: false,
        },
      ],
      xAxis: [
        { ...axis, axisLabel: { show: false } },
        {
          ...axis,
          gridIndex: 1,
          axisLabel: {
            fontSize: 11,
            color: "#708299",
            hideOverlap: true,
            formatter: (s: string) => s.slice(2).replaceAll("-", "/"),
          },
        },
        ...(visible
          ? [{ ...axis, gridIndex: 2, axisLabel: { show: false } }]
          : []),
      ],
      yAxis: [
        {
          ...guide,
          type: "value",
          scale: true,
          splitNumber: 4,
          axisLabel: {
            ...guide.axisLabel,
            formatter: (v: number) => fmt(v, quoteDigits),
          },
        },
        {
          ...guide,
          type: "value",
          gridIndex: 1,
          splitNumber: 2,
          axisLabel: {
            ...guide.axisLabel,
            formatter: (v: number) =>
              Math.abs(v) >= 10000 ? fmt(v / 10000, 1) + "万" : fmt(v, 0),
          },
        },
        ...(visible
          ? [
              {
                ...guide,
                type: "value",
                gridIndex: 2,
                scale: true,
                splitNumber: 3,
                axisLabel: {
                  ...guide.axisLabel,
                  hideOverlap: true,
                  formatter: (n: number) => Number(n.toPrecision(6)) + "%",
                },
              },
            ]
          : []),
      ],
      series: [
        {
          id: "price",
          type: "line",
          name: pair,
          data: line.map((v) => v[1]),
          showSymbol: false,
          lineStyle: { color: "#64849f", width: 1.6 },
          itemStyle: { color: ink },
          connectNulls: false,
        },
        marker("无结果", gray, "circle"),
        marker("持平", ink, "diamond"),
        marker("跑赢", green, "circle"),
        marker("跑输", red, "triangle"),
        {
          id: "pnl",
          type: "bar",
          name: "相对收益",
          xAxisIndex: 1,
          yAxisIndex: 1,
          barMaxWidth: 12,
          data: line.map(([d]) => {
            const v = byDate.get(d)?.delta;
            return v == null
              ? null
              : { value: v, itemStyle: { color: hue(v) } };
          }),
        },
        ...(visible ? fundSeries : []),
      ],
    });
    chart.on("datazoom", () => {
      const range = (
        chart.getOption().dataZoom as { start: number; end: number }[]
      )[0];
      zoom.current = { start: range.start, end: range.end };
    });
    chart.getZr().on("click", (e) => {
      const point = [e.offsetX, e.offsetY];
      const gridIndex = axes.find((i) =>
        chart.containPixel({ gridIndex: i }, point),
      );
      if (gridIndex === undefined) return;
      const i = chart.convertFromPixel({ gridIndex }, point)[0];
      if (byDate.has(dates[i])) pick(dates[i]);
    });
    return () => {
      resizer.disconnect();
      chart.dispose();
      instance.current = null;
    };
  }, [
    line,
    rows,
    pick,
    mode,
    visible,
    digits,
    values,
    target,
    origin,
    originTitle,
    pair,
    pnl,
    loan,
    quoteDigits,
    solo,
  ]);
  useEffect(() => {
    const days = selected.end ? [selected.day, selected.end] : [selected.day];
    const ids = ["price", "pnl"];
    if (visible) ids.push(solo === 1 ? "fund1" : "fund0");
    instance.current?.setOption({
      series: ids.map((id) => ({
        id,
        markLine: {
          silent: true,
          symbol: "none",
          label: { show: false },
          lineStyle: { color: "#35536b", type: "dashed" },
          data: days.map((x) => ({ xAxis: x })),
        },
        markArea: {
          silent: true,
          itemStyle: { color: "#5d87b011" },
          data: selected.end
            ? [[{ xAxis: selected.day }, { xAxis: selected.end }]]
            : [],
        },
      })),
    });
  }, [selected, line, mode, visible, solo]);
  return (
    <>
      <div className="spot-legend">
        <b>{pair}</b>
        <span style={{ color: green }}>● 跑赢</span>
        <span style={{ color: red }}>▼ 跑输</span>
        <span>◆ 持平</span>
        <span className="muted">● 未到期或缺数</span>
        <div className="tabs fund-tabs" role="group" aria-label="基金副图">
          {(["annual", "cumulative", "off"] as const).map((k) => (
            <button
              key={k}
              aria-pressed={mode === k}
              className={mode === k ? "selected" : ""}
              disabled={k === "annual" && !funds.annual}
              title={
                k === "annual" && !funds.annual
                  ? "缺少可比较的年化数据"
                  : undefined
              }
              onClick={() => changeView(k)}
            >
              {k === "annual"
                ? "年化收益率"
                : k === "cumulative"
                  ? "累计收益"
                  : "隐藏副图"}
            </button>
          ))}
        </div>
      </div>
      <div className={"spot-frame" + (visible ? " with-funds" : "")}>
        <div
          ref={node}
          className="spot-plot"
          role="img"
          aria-label={
            pair +
            " 买入日盈亏、" +
            (visible
              ? mode === "annual"
                ? "两币种年化收益率、"
                : "两币种累计收益率、"
              : "") +
            "相对收益柱状图"
          }
        />
        {visible && (
          <div className="spot-fund-key">
            <b>{mode === "annual" ? "年化收益率" : "累计收益"}</b>
            {[originTitle, target].map((title, i) => (
              <button
                key={i}
                className="text"
                aria-pressed={solo === null || solo === i}
                style={{
                  color:
                    solo === null || solo === i ? fundColors[i] : "#8795a5",
                }}
                title={solo === i ? "恢复两条线" : "仅看" + title}
                onClick={() => focus(solo === i ? null : i)}
              >
                <i />
                {title}{" "}
                {codes[i] && <span className="spot-fund-code">{codes[i]}</span>}{" "}
                {point?.[i] == null ? "暂无" : fundPercent(point[i], digits)}
              </button>
            ))}
            <small>选中日 {selected.day}</small>
          </div>
        )}
        <b className="spot-pnl-label">
          {pnl}（{origin}）
        </b>
      </div>
      {visible && (
        <p className="spot-fund-hint">
          {mode === "annual"
            ? "基金七日年化按观测日显示，美元货基计息用起点前 2 至 8 天内最近的观测。基准利率显示当日可用的估算年率，缺值处断线。"
            : (funds.annual ? "" : "缺少可比较的年化数据，已显示累计收益。") +
              (funds.base
                ? "自 " +
                  funds.base +
                  " 起按各自币种计算累计收益，不含汇率变动和换汇费用。从起点累计所需的收益缺失时，该曲线中断，后续完整窗口仍可单独回测。"
                : "没有可用于计算累计收益的共同起点。")}
          点击图例可单看一条线，再点恢复。
        </p>
      )}
    </>
  );
}
