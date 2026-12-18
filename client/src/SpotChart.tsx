import { useEffect, useRef } from "react";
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
  missingLocal: "国内收益缺失",
  missingUsd: "美元收益缺失",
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
  usd?: number;
  endUsd?: number;
  fx?: number;
  cost?: number;
  income?: number;
  breakeven?: number;
};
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
  rows,
  selected,
  pick,
}: {
  line: Line;
  rows: WindowRow[];
  selected: WindowRow;
  pick: (s: string) => void;
}) {
  const node = useRef<HTMLDivElement>(null);
  const instance = useRef<echarts.ECharts | null>(null);
  useEffect(() => {
    const chart = echarts.init(node.current!);
    instance.current = chart;
    const resizer = new ResizeObserver(() => chart.resize());
    resizer.observe(node.current!);
    const byDate = new Map(rows.map((r) => [r.day, r]));
    const dates = line.map((v) => v[0]);
    const rates = new Map(line);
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
        { ...grid, top: 16, height: "49%" },
        { ...grid, top: "60%", height: "22%" },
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
          const rate = "USD/CNY   " + fmt(rates.get(d) ?? undefined, 5);
          if (!r) return [d, rate, "非选定买入日"].join("\n");
          return [
            d + "   " + outcome(r),
            rate,
            ...(r.delta != null
              ? [
                  "换回日   " + r.end + " · " + r.days + " 天",
                  "购汇   " + fmt(r.entry, 5) + "    结汇   " + fmt(r.exit, 5),
                  "换回人民币   " + fmt(r.final),
                  "国内货基   " + fmt(r.local),
                  "相对货基   " + signed(r.delta) + " 元",
                ]
              : ["计划到期   " + r.target]),
          ].join("\n");
        },
      },
      dataZoom: [
        { type: "inside", xAxisIndex: [0, 1], zoomOnMouseWheel: "ctrl" },
        {
          type: "slider",
          xAxisIndex: [0, 1],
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
      ],
      yAxis: [
        {
          ...guide,
          type: "value",
          scale: true,
          splitNumber: 4,
          axisLabel: {
            ...guide.axisLabel,
            formatter: (v: number) => fmt(v, 4),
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
      ],
      series: [
        {
          id: "price",
          type: "line",
          name: "USD/CNY",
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
      ],
    });
    chart.getZr().on("click", (e) => {
      const point = [e.offsetX, e.offsetY];
      const gridIndex = chart.containPixel({ gridIndex: 0 }, point)
        ? 0
        : chart.containPixel({ gridIndex: 1 }, point)
          ? 1
          : -1;
      if (gridIndex === -1) return;
      const i = chart.convertFromPixel({ gridIndex }, point)[0];
      if (byDate.has(dates[i])) pick(dates[i]);
    });
    return () => {
      resizer.disconnect();
      chart.dispose();
      instance.current = null;
    };
  }, [line, rows, pick]);
  useEffect(() => {
    const days = selected.end ? [selected.day, selected.end] : [selected.day];
    instance.current?.setOption({
      series: [
        {
          id: "price",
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
        },
      ],
    });
  }, [selected, line]);
  return (
    <>
      <div className="spot-legend">
        <b>USD/CNY</b>
        <span style={{ color: green }}>● 跑赢</span>
        <span style={{ color: red }}>▼ 跑输</span>
        <span>◆ 持平</span>
        <span className="muted">● 未到期或缺数</span>
        <small>下图为相对收益（元）</small>
      </div>
      <div
        ref={node}
        className="spot-plot"
        role="img"
        aria-label="USD/CNY 买入日盈亏及相对收益柱状图"
      />
    </>
  );
}
