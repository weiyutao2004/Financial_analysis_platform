import { tr } from "./i18n";
import { display, offshoreReference, type FxMode } from "./homeFx";
import { useDashboard } from "./useDashboard";
import { useEffect, useState, useRef, type ReactNode } from "react";
import { candleInside, followLatest, latestRange } from "./candleZoom";
import * as charts from "echarts/core";
import { CandlestickChart } from "echarts/charts";
import { DataZoomComponent, MarkLineComponent } from "echarts/components";
import {
  Metrics,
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
import { aggregate, average, barExport, closeChange, type Bar } from "./bars";

charts.use([CandlestickChart, DataZoomComponent, MarkLineComponent]);
const periods = [5, 10, 20, 60];
const inks = ["#527be0", "#da9632", "#9d69cf", "#68868f"];
export function PriceChart({
  decimals = 4,
  children,
  period,
  bars,
  unit,
  title,
  show,
  ma,
}: {
  decimals?: number;
  children?: ReactNode;
  period: string;
  bars: Bar[];
  unit: string;
  title: string;
  show: string;
  ma: number[];
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number>();
  const [pinned, setPinned] = useState<number>();
  const selected = bars[pinned ?? hover ?? -1];
  const last = bars.at(-1)!;
  const yieldSeries = unit === "%";
  const delta = (from?: Bar) => closeChange(from, last, yieldSeries);
  const move = (v?: number) =>
    v == null
      ? "—"
      : signed(v, yieldSeries ? 2 : 3) + (yieldSeries ? " bp" : "%");
  const format = (v: number) => fmt(v, decimals) + unit;
  const relative =
    period === "月 K"
      ? "较上月"
      : period === "周 K"
        ? "较上周"
        : "较上一报价日";
  const instance = useRef<charts.ECharts | null>(null);
  useEffect(() => {
    const chart = charts.init(ref.current!);
    const resize = new ResizeObserver(() => chart.resize());
    resize.observe(ref.current!);
    instance.current = chart;
    return () => {
      resize.disconnect();
      instance.current = null;
      chart.dispose();
    };
  }, []);
  useEffect(() => {
    const chart = instance.current!;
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
    // Resolve the actual category under the pointer even in empty space between
    // a candle body and the axis. The converted index already includes dataZoom.
    const indexAt = ({
      offsetX,
      offsetY,
    }: {
      offsetX: number;
      offsetY: number;
    }) => {
      if (!chart.containPixel({ gridIndex: 0 }, [offsetX, offsetY])) return;
      const i = Math.round(chart.convertFromPixel({ xAxisIndex: 0 }, offsetX));
      if (bars[i]) return i;
    };
    const hoverAt = (e: Parameters<typeof indexAt>[0]) => {
      const i = indexAt(e);
      if (i != null) setHover(i);
    };
    const pinAt = (e: Parameters<typeof indexAt>[0]) => {
      const i = indexAt(e);
      if (i == null) return;
      setHover(i);
      setPinned((old) => (old === i ? undefined : i));
    };
    chart.getZr().on("mousemove", hoverAt);
    chart.getZr().on("click", pinAt);
    const zoom = (
      chart.getOption()?.dataZoom as
        { start: number; end: number }[] | undefined
    )?.[0];
    const initial =
      zoom ?? latestRange(bars.length, chart.getWidth() < 520 ? 30 : 76);
    chart.setOption(
      {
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
        dataZoom: zoom
          ? undefined
          : [
              {
                type: "inside",
                id: candleInside,
                zoomOnMouseWheel: "ctrl",
                ...initial,
              },
              {
                type: "slider",
                height: 22,
                bottom: 5,
                borderColor: "#e2eaef",
                brushSelect: false,
                ...initial,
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
              (yieldSeries ? "此期至最新变化  " : "此期至最新变动率  ") +
                move(delta(b)),
              "观测数  " + b.count,
            ]
              .map(tr)
              .join("\n");
          },
        },
        series: [
          candles
            ? {
                id: "price",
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
                id: "price",
                name: title,
                type: "line",
                data: bars.map((b) => b.close),
                showSymbol: false,
                itemStyle: { color: "#078775" },
              },
          ...series,
        ],
      },
      { replaceMerge: ["series"] },
    );
    const stop = candles ? followLatest(chart, initial) : undefined;
    return () => {
      if (chart.isDisposed()) return;
      stop?.();
      chart.getZr().off("mousemove", hoverAt);
      chart.getZr().off("click", pinAt);
    };
  }, [bars, show, ma, title, decimals, unit]);
  useEffect(() => {
    instance.current?.setOption({
      series: [
        {
          id: "price",
          markLine: {
            silent: true,
            animation: false,
            symbol: "none",
            label: { show: false },
            lineStyle: { color: "#127a75", type: "dashed" },
            data: pinned == null ? [] : [{ xAxis: pinned }],
          },
        },
      ],
    });
  }, [pinned, bars, show, ma]);
  const current = selected ?? last;
  return (
    <>
      <Metrics
        items={[
          ["最新收值 · " + last.end, format(last.close)],
          [relative + "收值", move(delta(bars.at(-2)))],
          [
            selected
              ? (pinned != null ? "已锁定" : "选中") + " · " + selected.end
              : "选中收值",
            selected ? format(selected.close) : "—",
          ],
          [
            (pinned != null ? "锁定日" : "选中") +
              (yieldSeries ? "至最新变化" : "至最新变动率"),
            <span className={tone(delta(selected) ?? 0)}>
              {move(selected ? delta(selected) : undefined)}
            </span>,
          ],
        ]}
      />
      <div className="bar-readout">
        <span>
          {pinned != null
            ? "已锁定 · 点击其他位置可改选"
            : "移动鼠标查看变动，点击锁定起点"}
        </span>
        {children}
        <button
          className="text"
          disabled={pinned == null && hover == null}
          onClick={() => {
            setHover(undefined);
            setPinned(undefined);
          }}
        >
          重置选择
        </button>
      </div>
      {show === "K 线" && (
        <div className="bar-values">
          <span>
            {current.start === current.end
              ? current.end
              : current.start + " 至 " + current.end}
          </span>
          {(
            [
              ["开", current.open],
              ["高", current.high],
              ["低", current.low],
              ["收", current.close],
            ] as const
          ).map(([key, v]) => (
            <span key={key}>
              {key} <b>{format(v)}</b>
            </span>
          ))}
        </div>
      )}
      <div
        className="candle"
        ref={ref}
        role="img"
        aria-label={title + " " + show}
      />
    </>
  );
}

export function Candles({
  m,
  initial = "",
  us,
  offshore = false,
  mode = "blend",
}: {
  m: Market;
  initial?: string;
  us?: boolean;
  offshore?: boolean;
  mode?: FxMode;
}) {
  const isContract = initial.startsWith("SGX-");
  const [asset, setAsset] = useState(
    isContract ? "期货" : initial || (offshore ? "离岸即期" : "中国国债"),
  );
  const [term, setTerm] = useState(10);
  const [period, setPeriod] = useState(
    isContract ? "日 K" : offshore ? "日线" : "周 K",
  );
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
  const [archive, setArchive] = useState(false);
  const pinned = m.versions[0]?.id !== m.id;
  const currentMode = pinned ? "history" : mode;
  const latestLabel = pinned ? "快照行情" : "最新行情";
  const source = archive ? "期现档案" : latestLabel;
  const live = useDashboard(spot && !archive && currentMode !== "history");
  const quote =
    spot && !archive
      ? display("USD/CNH", offshoreReference(m.series.fx), currentMode, live)
      : undefined;
  const marks = quote
    ? Object.fromEntries(quote.data.map((p) => [p.day, p.value]))
    : (m.research?.spot ?? {});
  const closing = quote?.data.at(-1);
  const daily = spot && period === "日线" && quote?.data;
  const dailySource = (label?: string) => tr(label ?? "USD/CNH 公开参考价");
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
    : (spot ? Object.keys(marks).sort() : days(m, key)).map((d) => {
        const v = spot ? marks[d] : m.series[key][d][idx];
        return {
          start: d,
          end: d,
          open: v,
          high: v,
          low: v,
          close: v,
          count: 1,
        };
      });
  const title = futures
    ? "USD/CNH · " + (symbol || "无合约")
    : spot
      ? "USD/CNH · 离岸即期"
      : asset + " · " + term + "Y";
  const bars = aggregate(raw, period),
    last = bars.at(-1);
  return (
    <>
      <div className="toolbar">
        <Tabs
          options={
            offshore
              ? ["离岸即期", "期货"]
              : Object.values(names).filter(
                  (k) => us == null || (k === "美国国债") === us,
                )
          }
          value={asset}
          onChange={(v) => {
            setAsset(v);
            if (v !== "期货" && period === "日 K") setPeriod("周 K");
            if (v === "期货" && period === "日线") setPeriod("日 K");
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
          <Tabs
            options={[latestLabel, "期现档案"]}
            value={source}
            onChange={(v) => {
              setArchive(v === "期现档案");
              if (v === "期现档案" && period === "日线") setPeriod("周 K");
            }}
          />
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
            {!daily && (
              <Tabs
                options={["K 线", "折线"]}
                value={view}
                onChange={setView}
              />
            )}
            <Tabs
              options={
                futures
                  ? ["日 K", "周 K", "月 K"]
                  : spot && !archive
                    ? ["日线", "周 K", "月 K"]
                    : ["周 K", "月 K"]
              }
              value={period}
              onChange={setPeriod}
            />
            {last && (
              <Export
                onClick={() =>
                  download(
                    title.replace("/", "-") + " " + period,
                    daily
                      ? [
                          ["日期", "USD/CNH", "来源"],
                          ...daily.map((p) => [
                            p.day,
                            p.value,
                            dailySource(p.source),
                          ]),
                        ]
                      : barExport(bars, !fx),
                  )
                }
              />
            )}
          </>
        }
      >
        {last ? (
          <>
            {spot && (
              <div className="toolbar">
                <span className="muted">
                  {archive ? tr("历史档案") : dailySource(closing?.source)} ·{" "}
                  {last.end}
                  {quote?.tick &&
                    closing?.source?.startsWith("OANDA") &&
                    closing.day ===
                      new Date(quote.tick.ts * 1000)
                        .toISOString()
                        .slice(0, 10) &&
                    " " +
                      new Date(quote.tick.ts * 1000)
                        .toISOString()
                        .slice(11, 19) +
                      " UTC"}
                </span>
                {!archive && (
                  <span
                    className={
                      "tag " + (quote?.state === "live" ? "" : "neutral")
                    }
                  >
                    {tr(
                      quote?.state === "live"
                        ? "实时"
                        : quote?.state === "offline"
                          ? "连接异常"
                          : quote?.state === "stale"
                            ? "报价延迟"
                            : quote?.state === "closed"
                              ? "市场休市"
                              : "历史参考价",
                    )}
                  </span>
                )}
              </div>
            )}
            <PriceChart
              key={title + period + view + source + currentMode}
              period={period}
              bars={bars}
              title={title}
              unit={fx ? "" : "%"}
              ma={ma}
              show={daily ? "折线" : view}
            >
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
            </PriceChart>
            <p>
              {futures
                ? "新交所历史档案。日 K 取原始时间标记至 23:00 的盘中样本，不代表交易所完整日线。以该合约最后观测为比较终点。"
                : spot
                  ? archive
                    ? "取 CNH/USD 档案同日 23:00 标记的倒数，按自然周或月汇总。"
                    : tr(
                        "沿用首页汇率来源，按每日可用观测汇总。高低点仅反映样本范围，缺日不插值。期现回测仍使用配套历史档案。",
                      )
                  : "由日终收益率按自然周或月聚合，红涨绿跌表示收益率方向。首尾区间可能不完整。"}{" "}
              共 {bars.length} 期，拖动下方滑块缩放。
            </p>
          </>
        ) : (
          <p>
            {tr(
              spot && !archive && currentMode === "oanda"
                ? "暂无 OANDA 报价，请检查 USD/CNH 订阅或切换首页汇率来源。"
                : "这份快照缺少数据，请刷新或切换快照。",
            )}
          </p>
        )}
      </Panel>
      {daily && last ? (
        <Panel title="分期明细">
          <div className="scroll flows">
            <table>
              <thead>
                <tr>
                  <th>{tr("日期")}</th>
                  <th>USD/CNH</th>
                  <th>{tr("来源")}</th>
                </tr>
              </thead>
              <tbody>
                {daily
                  .slice()
                  .reverse()
                  .map((p) => (
                    <tr key={p.day}>
                      <td>{p.day}</td>
                      <td>{fmt(p.value, 5)}</td>
                      <td>{dailySource(p.source)}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
        </Panel>
      ) : (
        last && (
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
        )
      )}
    </>
  );
}
