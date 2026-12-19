import { useEffect, useState, useRef } from "react";
import * as charts from "echarts/core";
import { CandlestickChart } from "echarts/charts";
import { DataZoomComponent } from "echarts/components";
import {
  Panel,
  Tabs,
  Export,
  days,
  names,
  fmt,
  download,
  signed,
  tone,
  type Market,
} from "./common";
import { aggregate, average, type Bar } from "./bars";

charts.use([CandlestickChart, DataZoomComponent]);
const periods = [5, 10, 20, 60];
const inks = ["#527be0", "#da9632", "#9d69cf", "#68868f"];
export function PriceChart({
  decimals = 4,
  bars,
  unit,
  title,
  show,
  ma,
}: {
  decimals?: number;
  bars: Bar[];
  unit: string;
  title: string;
  show: string;
  ma: number[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const chart = charts.init(ref.current!);
    const resize = new ResizeObserver(() => chart.resize());
    resize.observe(ref.current!);
    const candles = show === "K 线";
    const averages = periods.map((p) => average(bars, p));
    const series = periods.flatMap((p, i) =>
      ma.includes(p)
        ? [
            {
              name: "MA" + p,
              type: "line",
              data: averages[i],
              showSymbol: false,
              lineStyle: { width: 1.5, color: inks[i] },
              itemStyle: { color: inks[i] },
            },
          ]
        : [],
    );
    const format = (v: number) => fmt(v, decimals) + unit;
    const windowStart = Math.max(
      0,
      bars.length - (chart.getWidth() < 520 ? 30 : 76),
    );
    chart.setOption({
      animation: false,
      grid: { left: 12, right: 18, top: 22, bottom: 55, containLabel: true },
      xAxis: {
        type: "category",
        data: bars.map((b) => b.end),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { hideOverlap: true, color: "#718095" },
      },
      yAxis: {
        type: "value",
        scale: true,
        splitNumber: 6,
        splitLine: { lineStyle: { type: "dashed", color: "#e1e7ee" } },
        axisLabel: {
          color: "#718095",
          formatter: (v: number) => fmt(v, unit ? 3 : decimals),
        },
      },
      dataZoom: [
        {
          type: "inside",
          zoomOnMouseWheel: "ctrl",
          startValue: windowStart,
          endValue: bars.length - 1,
        },
        {
          type: "slider",
          height: 22,
          bottom: 5,
          borderColor: "#e2eaef",
          brushSelect: false,
          startValue: windowStart,
          endValue: bars.length - 1,
          fillerColor: "#198b771e",
        },
      ],
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "cross" },
        renderMode: "richText",
        confine: true,
        backgroundColor: "#11293e",
        borderWidth: 0,
        textStyle: { color: "white", fontSize: 12 },
        formatter: (a: { dataIndex: number }[]) => {
          const i = a[0].dataIndex,
            b = bars[i];
          return [
            b.start === b.end ? b.end : b.start + " — " + b.end,
            ...(candles
              ? [
                  "开  " + format(b.open) + "      高  " + format(b.high),
                  "低  " + format(b.low) + "      收  " + format(b.close),
                ]
              : ["观测值  " + format(b.close)]),
            ...periods.flatMap((p, j) =>
              ma.includes(p) && averages[j][i] != null
                ? ["MA" + p + "   " + format(averages[j][i]!)]
                : [],
            ),
            "观测数  " + b.count,
          ].join("\n");
        },
      },
      series: [
        candles
          ? {
              name: title,
              type: "candlestick",
              data: bars.map((b) => [b.open, b.close, b.low, b.high]),
              barMaxWidth: 22,
              itemStyle: {
                color: "#db5954",
                borderColor: "#db5954",
                color0: "#04947c",
                borderColor0: "#04947c",
                borderColorDoji: "#748496",
              },
            }
          : {
              name: title,
              type: "line",
              data: bars.map((b) => b.close),
              showSymbol: false,
              itemStyle: { color: "#078775" },
            },
        ...series,
      ],
    });
    return () => {
      resize.disconnect();
      chart.dispose();
    };
  }, [JSON.stringify([bars, show, ma, title, decimals])]);
  return (
    <div
      className="candle"
      ref={ref}
      role="img"
      aria-label={title + " " + show}
    />
  );
}

export function Candles({
  m,
  initial = "",
  offshore = false,
}: {
  m: Market;
  initial?: string;
  offshore?: boolean;
}) {
  const isContract = initial.startsWith("SGX-");
  const [asset, setAsset] = useState(
    isContract ? "期货" : initial || (offshore ? "离岸即期" : "中国国债"),
  );
  const [term, setTerm] = useState(10);
  const [period, setPeriod] = useState(isContract ? "日 K" : "周 K");
  const [view, setView] = useState("K 线");
  const [ma, setMa] = useState([5, 20]);
  const contracts = m.research?.contracts ?? {};
  const codes = Object.keys(contracts).sort().reverse();
  const [symbol, setSymbol] = useState(
    isContract ? initial : contracts["SGX-202404"] ? "SGX-202404" : codes[0],
  );
  const futures = asset === "期货";
  const spot = asset === "离岸即期";
  const fx = futures || spot;
  const key = Object.entries(names).find(([, v]) => v === asset)?.[0] ?? "cn";
  const idx = m.tenors.indexOf(term);
  const raw: Bar[] = futures
    ? (contracts[symbol] ?? []).map((q) => ({
        start: q.day,
        end: q.day,
        open: q.open!,
        high: q.high!,
        low: q.low!,
        close: q.mark,
        count: q.count!,
      }))
    : (spot ? Object.keys(m.research?.spot ?? {}).sort() : days(m, key)).map(
        (d) => {
          const v = spot ? m.research!.spot![d] : m.series[key][d][idx];
          return {
            start: d,
            end: d,
            open: v,
            high: v,
            low: v,
            close: v,
            count: 1,
          };
        },
      );
  const title = futures
    ? "USD/CNH · " + (symbol || "无合约")
    : spot
      ? "USD/CNH · 离岸即期"
      : asset + " · " + term + "Y";
  const bars = aggregate(raw, period),
    last = bars.at(-1);
  const diff =
    last && bars.length > 1
      ? (last.close - bars.at(-2)!.close) * (fx ? 10000 : 100)
      : undefined;
  return (
    <>
      <div className="toolbar">
        <Tabs
          options={offshore ? ["离岸即期", "期货"] : Object.values(names)}
          value={asset}
          onChange={(v) => {
            setAsset(v);
            if (v !== "期货" && period === "日 K") setPeriod("周 K");
          }}
        />
        {futures ? (
          <select
            aria-label="历史合约"
            value={symbol}
            onChange={(e) => setSymbol(e.target.value)}
          >
            {codes.map((c) => (
              <option key={c}>{c}</option>
            ))}
          </select>
        ) : spot ? (
          <span className="tag neutral">历史汇率参考值</span>
        ) : (
          <Tabs
            options={m.tenors.map((t) => t + "Y")}
            value={term + "Y"}
            onChange={(s) => setTerm(parseInt(s))}
          />
        )}
      </div>
      <Panel
        title={title}
        actions={
          <>
            <Tabs options={["K 线", "折线"]} value={view} onChange={setView} />
            <Tabs
              options={futures ? ["日 K", "周 K", "月 K"] : ["周 K", "月 K"]}
              value={period}
              onChange={setPeriod}
            />
            {last && (
              <Export
                onClick={() =>
                  download(title.replace("/", "-") + " " + period, [
                    ["起始", "截止", "开", "高", "低", "收", "样本数"],
                    ...bars.map((b) => [
                      b.start,
                      b.end,
                      b.open,
                      b.high,
                      b.low,
                      b.close,
                      b.count,
                    ]),
                  ])
                }
              />
            )}
          </>
        }
      >
        {last ? (
          <>
            <div className="ohlc">
              <div>
                <small>末期收值 · {last.end}</small>
                <strong>
                  {fmt(last.close, 4)}
                  {!fx && "%"}
                </strong>
                {diff != null && (
                  <span className={tone(diff)}>
                    {signed(diff)} {fx ? "点" : "bp"} 较上期
                  </span>
                )}
              </div>
              {(
                [
                  ["开", last.open],
                  ["高", last.high],
                  ["低", last.low],
                ] as const
              ).map(([n, v]) => (
                <div key={n}>
                  <small>{n}</small>
                  <b>{fmt(v, 4)}</b>
                </div>
              ))}
              <div className="tools">
                {periods.map((p, i) => (
                  <button
                    key={p}
                    disabled={p > bars.length}
                    aria-pressed={ma.includes(p)}
                    style={
                      ma.includes(p)
                        ? { color: inks[i], borderColor: inks[i] }
                        : {}
                    }
                    onClick={() =>
                      setMa(
                        ma.includes(p) ? ma.filter((n) => p !== n) : [...ma, p],
                      )
                    }
                  >
                    MA{p}
                  </button>
                ))}
              </div>
            </div>
            <PriceChart
              bars={bars}
              title={title}
              unit={fx ? "" : "%"}
              ma={ma}
              show={view}
            />
            <p>
              {futures
                ? "新交所历史档案。日 K 取原始时间标记至 23:00 的盘中样本，不代表交易所完整日线。每点为 0.0001。"
                : spot
                  ? "取 CNH/USD 档案同日 23:00 标记的倒数，按自然周或月汇总。每点为 0.0001。"
                  : "由日终收益率按自然周或月聚合，红涨绿跌表示收益率方向。首尾区间可能不完整。"}{" "}
              共 {bars.length} 期，拖动下方滑块缩放。
            </p>
          </>
        ) : (
          <p>这份快照缺少数据，请刷新或切换快照。</p>
        )}
      </Panel>
      {last && (
        <Panel title="分期明细">
          <div className="scroll flows">
            <table>
              <thead>
                <tr>
                  {["起始日", "截止日", "开", "高", "低", "收", "样本数"].map(
                    (x) => (
                      <th key={x}>{x}</th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {bars
                  .slice()
                  .reverse()
                  .map((b) => (
                    <tr key={b.start}>
                      <td>{b.start}</td>
                      <td>{b.end}</td>
                      {[b.open, b.high, b.low, b.close].map((v, i) => (
                        <td key={i}>{fmt(v, 4)}</td>
                      ))}
                      <td>{b.count}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </Panel>
      )}
    </>
  );
}
