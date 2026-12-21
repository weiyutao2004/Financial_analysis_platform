import type { Preferences, Update } from "./Account";
import { useGet, type Directory, type Details } from "./EtfShared";
import { yieldSource } from "./fundHistory";
import { names } from "./common";
import { tr } from "./i18n";
import {
  display,
  offshoreReference,
  type Point,
  type Display,
  type FxMode,
} from "./homeFx";
import { useDashboard } from "./useDashboard";
import { useMemo, useState } from "react";
import { ArrowLeftRight, ArrowRight, Star } from "lucide-react";
import {
  type Market,
  Panel,
  Tabs,
  Chart,
  fmt,
  signed,
  download,
  Export,
} from "./common";
import {
  codes,
  currencies,
  fxReport,
  pairName,
  rates,
  priceDigits,
  creditCell,
  creditHistory,
  type Currency,
  type Pair,
} from "./cross";
import { PriceChart } from "./Candles";
import { aggregate, barExport } from "./bars";

export const dollarEuro: Pair = { origin: "USD", target: "EUR" };
export const yuanDollar: Pair = { origin: "CNY", target: "USD" };
export function PairPicker({
  pair,
  change,
  loan = false,
}: {
  pair: Pair;
  change: (p: Pair) => void;
  loan?: boolean;
}) {
  const { origin, target } = pair;
  const reverse = () => change({ origin: target, target: origin });
  const options = codes.map((c) => (
    <option value={c} key={c}>
      {c} · {currencies[c]}
    </option>
  ));
  return (
    <div className="pair-picker">
      <label>
        {loan ? "借入币种" : "持有币种"}
        <select
          aria-label={loan ? "借入币种" : "持有币种"}
          value={origin}
          onChange={(e) =>
            e.target.value === target
              ? reverse()
              : change({ target, origin: e.target.value as Currency })
          }
        >
          {options}
        </select>
      </label>
      <button
        type="button"
        aria-label="反转货币方向"
        title="反转货币方向"
        onClick={reverse}
      >
        <ArrowLeftRight size={17} />
      </button>
      <label>
        换入币种
        <select
          aria-label="换入币种"
          value={target}
          onChange={(e) =>
            e.target.value === origin
              ? reverse()
              : change({ origin, target: e.target.value as Currency })
          }
        >
          {options}
        </select>
      </label>
    </div>
  );
}
type Props = { m: Market; open: (p: Pair) => void; watch: Pair[] };
export function FxMarket({
  analyze,
  mode,
  m,
  open,
  watch,
  toggle,
  pair,
  change,
}: Props & {
  analyze: () => void;
  mode: FxMode;
  toggle: (p: Pair) => void;
  pair: Pair;
  change: (p: Pair) => void;
}) {
  const [period, set] = useState("日线");
  const [view, setView] = useState("K 线");
  const title = pairName(pair);
  const currentMode = m.versions[0]?.id === m.id ? mode : "history";
  const update = useDashboard(currentMode !== "history");
  const reference = useMemo(() => rates(m, pair), [m, pair]);
  const quote = display(title, reference, currentMode, update);
  const history = quote.data;
  const bars = aggregate(
    history.map(({ day, value }) => ({
      start: day,
      end: day,
      open: value,
      high: value,
      low: value,
      close: value,
      count: 1,
    })),
    period,
  );
  const last = history.at(-1);
  const digits = priceDigits(last?.value ?? 1);
  const fav = watch.some((v) => pairName(v) === title);
  return (
    <>
      <Panel
        title="货币对行情"
        actions={
          <div className="tools">
            <button onClick={analyze}>AI 分析</button>
            <button aria-pressed={fav} onClick={() => toggle(pair)}>
              <Star size={15} fill={fav ? "#e2aa3a" : "none"} />
              {fav ? "已自选" : "加入自选"}
            </button>
            <button className="primary" onClick={() => open(pair)}>
              试算即期套息 <ArrowRight size={15} />
            </button>
          </div>
        }
      >
        <div className="toolbar">
          <PairPicker pair={pair} change={change} />
          <div className="tools">
            {watch.map((p) => (
              <button key={pairName(p)} onClick={() => change(p)}>
                {pairName(p)}
              </button>
            ))}
          </div>
        </div>
        <p>
          {pair.origin} 换入 {pair.target}，市场报价 {title} 表示每 1{" "}
          {pair.target} 需支付的 {pair.origin}。
          {fxReport(m, pair)
            .map((r) => (r ? r.name + " · " + r.state : "缺少数据"))
            .join("，")}
          。
        </p>
      </Panel>
      {last ? (
        <Panel
          title={title + " · " + tr(stateLabels[quote.state])}
          actions={
            <>
              {period !== "日线" && (
                <Tabs
                  options={["K 线", "折线"]}
                  value={view}
                  onChange={setView}
                />
              )}
              <Tabs
                options={["日线", "周 K", "月 K"]}
                value={period}
                onChange={set}
              />
              <Export
                onClick={() =>
                  download(
                    title.replace("/", "-") + "-" + period + "-" + m.id,
                    barExport(bars),
                  )
                }
              />
            </>
          }
        >
          <PriceChart
            key={title + period + view}
            period={period}
            bars={bars}
            title={title}
            unit=""
            show={period === "日线" ? "折线" : view}
            decimals={digits}
            ma={[]}
          />
          <p>
            {last.source && (
              <b>
                {last.source} · {last.day} UTC　
              </b>
            )}
            {tr(
              "参考价源自 H.10，补充行情使用 OANDA。试算与研究仍按所选快照。",
            )}{" "}
            每个报价日仅一笔观测，周 K、月 K
            由日参考价聚合，不含盘中高低点。变动率按所选期收值与最新报价计算，末期可能尚未结束。
            {history[0].day} 至 {last.day}，共 {history.length} 条。
          </p>
        </Panel>
      ) : (
        <div className="warning">
          {tr(
            currentMode === "oanda"
              ? "暂无该货币对的共享报价，请检查订阅或切换首页汇率来源。"
              : "该快照没有可配对的同日汇率，请刷新数据或在即期套息中导入文件。",
          )}
        </div>
      )}
    </>
  );
}

const stateLabels = {
  live: "实时",
  offline: "连接异常",
  stale: "报价延迟",
  closed: "市场休市",
  reference: "历史参考价",
  none: "暂无报价",
};
function quoteLabel(d: Display) {
  const q = d.tick;
  const tm = q
    ? new Date(q.ts * 1000)
        .toISOString()
        .slice(d.state === "live" ? 11 : 5, 19)
        .replace("T", " ")
    : "";
  return (
    <span
      className={"tag ticker " + d.state}
      title={
        q
          ? "Bid " +
            fmt(q.bid, 6) +
            " · Ask " +
            fmt(q.ask, 6) +
            " · " +
            new Date(q.ts * 1000).toISOString()
          : undefined
      }
    >
      {tr(stateLabels[d.state])}
      {q?.cross ? " · " + tr("交叉") : ""}
      {tm ? " · " + tm + " UTC" : ""}
    </span>
  );
}
function dailyMove(d: Display) {
  if (d.change == null) return null;
  return (
    <span
      className={d.change >= 0 ? "spot-up" : "spot-down"}
      title={tr("前收盘") + " · " + d.basis + " UTC"}
    >
      {tr("较前收盘")} {signed(d.change, 3)}%
    </span>
  );
}
export function Workbench({
  m,
  open,
  watch,
  go,
  quote,
  recent,
  findEtf,
  showAA,
  prefs,
  persist,
}: {
  showAA: () => void;
  prefs: Preferences;
  persist: Update;
  go: (s: string) => void;
  quote: (p: Pair) => void;
  recent: string[];
  findEtf: (code: string) => void;
} & Props) {
  const baseline = ["EUR/USD", "credit:AA:3"];
  const history = creditHistory(m, "国债");
  const choices = new Map<string, string>();
  for (const origin of codes)
    for (const target of codes)
      if (origin !== target)
        choices.set(target + "/" + origin, target + "/" + origin);
  for (const g of history.present)
    for (const t of m.credit?.tenors ?? [])
      choices.set(
        "credit:" + g + ":" + t,
        g + " · " + t + tr("年") + " " + tr("信用利差"),
      );
  for (const k of ["cn", "us", "cdb", "zero"] as const)
    for (const t of m.tenors)
      choices.set("yield:" + k + ":" + t, tr(names[k]) + " · " + t + "Y");
  for (const k of Object.keys(m.fundYields ?? {}))
    choices.set("fund:" + k, k + " · " + tr("七日年化"));
  for (const k of Object.keys(m.benchmarks?.series ?? {}))
    choices.set("rate:" + k, k + " · " + tr("基准利率"));
  const [draft, edit] = useState<{ cards: string[]; days: number }>();
  const cards = draft?.cards ?? prefs.cards ?? baseline;
  const period = draft?.days ?? prefs.days ?? 90;
  const old = m.versions[0]?.id !== m.id;
  const mode = old ? "history" : (prefs.fxMode ?? "blend");
  const update = useDashboard(mode !== "history");
  const seriesCache = useMemo(() => new Map<string, Point[]>(), [m]);
  function currency(key: string, pair: Pair) {
    if (!seriesCache.has(key)) {
      const historical =
        key === "USD/CNH" ? offshoreReference(m.series.fx) : rates(m, pair);
      seriesCache.set(key, historical);
    }
    return display(key, seriesCache.get(key)!, mode, update);
  }
  choices.set("USD/CNH", "USD/CNH · " + tr("离岸人民币"));
  const [focus, select] = useState("");
  const [multi, layout] = useState(false);
  const [span, adjust] = useState(0);
  const catalog = useGet<Directory>("etf");
  const etfs =
    prefs.etfs ?? ["511090", "511360"].filter((c) => catalog.value?.quotes[c]);
  const keys = [
    ...new Set([
      ...watch.map(pairName),
      "USD/CNH",
      ...cards,
      "yield:cn:10",
      "yield:us:10",
      ...etfs.map((c) => "etf:" + c),
    ]),
  ];
  const selected = keys.includes(focus) ? focus : keys[0];
  const code = selected.split(":")[1],
    ver = selected.startsWith("etf:") && catalog.value?.quotes[code]?.version;
  const detail = useGet<Details>(ver ? "etf/" + code + "/" + ver : "");
  function widget(key: string, i: number, compact = false) {
    const [kind, s, t] = key.split(":");
    const [target, origin] = key.split("/") as Currency[];
    const pair = { target, origin };
    const fx = choices.has(key) && key.includes("/");
    const credit = kind === "credit";
    const cell = credit
      ? creditCell(history, "国债", s, m.credit?.tenors.indexOf(+t) ?? -1, 3)
      : undefined;
    const series =
      kind === "rate"
        ? m.benchmarks?.series[s]
        : kind === "fund"
          ? m.fundYields?.[s]
          : kind === "yield" && Object.hasOwn(names, s)
            ? m.series[s]
            : undefined;
    const fxData = fx ? currency(key, pair) : undefined;
    const listed = kind === "etf" ? catalog.value?.quotes[s] : undefined;
    const data: Point[] =
      kind === "etf"
        ? compact
          ? listed
            ? [{ day: listed.last, value: listed.price }]
            : []
          : (detail.value?.bars ?? []).map((b) => ({ day: b.d, value: b.c }))
        : fxData
          ? fxData.data
          : cell
            ? cell.points.map((value, j) => ({ day: history.dates[j], value }))
            : Object.entries(series ?? {})
                .sort(([a], [b]) => a.localeCompare(b))
                .map(([day, v]) => ({
                  day,
                  value:
                    typeof v === "number"
                      ? v
                      : (v[
                          kind === "fund" ? 0 : m.tenors.indexOf(+t)
                        ] as number),
                }))
                .filter((v) => Number.isFinite(v.value));
    const last = data.at(-1),
      sample = data.slice(i === -1 ? -span : -period);
    const move = data.length > 5 ? last!.value - data.at(-6)!.value : undefined;
    const title =
        kind === "etf"
          ? s + " · " + (catalog.value?.catalog[s]?.name ?? "ETF")
          : (choices.get(key) ?? key),
      units = credit ? " bp" : fx ? "" : listed ? " CNY" : "%";
    if (compact)
      return (
        <button
          key={key}
          aria-pressed={key === selected}
          onClick={() => select(key)}
        >
          <span>
            <b>{title}</b>
            <small>
              {fxData?.state === "live"
                ? tr("实时")
                : (last?.day ?? tr("无数据"))}
            </small>
          </span>
          <strong>
            {fmt(
              last?.value,
              fx ? priceDigits(last?.value ?? 1) : credit ? 2 : listed ? 3 : 4,
            )}
            {last ? units : ""}
          </strong>
        </button>
      );
    return (
      <Panel
        key={i}
        title={title}
        actions={
          fxData && fxData.state !== "reference" ? (
            quoteLabel(fxData)
          ) : (
            <span className="tag neutral">{last?.day ?? tr("暂无观测")}</span>
          )
        }
      >
        {draft && (
          <div className="tools">
            <select
              aria-label={tr("选择首页指标") + " " + (i + 1)}
              value={key}
              onChange={(e) =>
                edit({
                  ...draft,
                  cards: cards.map((v, j) => (j === i ? e.target.value : v)),
                })
              }
            >
              {Array.from(choices, ([k, n]) => (
                <option key={k} value={k}>
                  {n}
                </option>
              ))}
            </select>
            <button
              disabled={!i}
              onClick={() => {
                const copy = cards.slice();
                [copy[i], copy[i - 1]] = [copy[i - 1], copy[i]];
                edit({ ...draft, cards: copy });
              }}
            >
              {tr("前移")}
            </button>
            <button
              disabled={cards.length < 2}
              onClick={() =>
                edit({ ...draft, cards: cards.filter((_, j) => i !== j) })
              }
            >
              {tr("移除")}
            </button>
          </div>
        )}
        {i === -1 && (
          <div className="toolbar">
            <span className="muted">
              {listed
                ? listed.source + " · v" + listed.version
                : credit
                  ? "信用利差"
                  : fx
                    ? key === "USD/CNH"
                      ? "USD/CNH · 离岸"
                      : "H.10 · " + tr("历史参考价")
                    : tr("行情快照") + " #" + m.id}
              　{last?.day}
            </span>
            <div className="tabs">
              {[30, 90, 250, 0].map((n) => (
                <button
                  className={n === span ? "selected" : ""}
                  key={n}
                  onClick={() => adjust(n)}
                >
                  {n ? n + tr(" 期") : tr("全部")}
                </button>
              ))}
            </div>
          </div>
        )}
        {i === -1 && !last && (
          <p>{(kind === "etf" && detail.error) || tr("暂无观测")}</p>
        )}
        <div className="desk-quote">
          <strong>
            {fmt(
              last?.value,
              credit ? 2 : fx ? priceDigits(last?.value ?? 1) : 4,
            )}
          </strong>{" "}
          {fx ? origin + " / 1 " + target : credit ? tr("bp / 对国债") : units}
          {fxData && <small className="fx-change">{dailyMove(fxData)}</small>}
        </div>
        {last && (
          <Chart
            tiny={i > 0}
            height={i < 0 ? 344 : i === 0 ? 185 : 116}
            labels={sample.map((v) => v.day)}
            decimals={fx ? 5 : 4}
            lines={[
              {
                name: title,
                data: sample.map((v) => v.value),
                tail: fxData ? sample.findIndex((x) => !!x.source) : undefined,
                now: fxData?.state === "live",
                notes: fxData
                  ? sample.map(
                      (x) =>
                        x.source ??
                        (key === "USD/CNH"
                          ? "USD/CNH · " + tr("历史参考价")
                          : "H.10"),
                    )
                  : kind === "fund"
                    ? sample.map((v) =>
                        tr(yieldSource[m.fundYields![s][v.day][1]]),
                      )
                    : undefined,
                color: credit ? "#376ace" : undefined,
              },
            ]}
          />
        )}
        <div className="toolbar">
          <span className="muted">
            {fxData && fxData.state !== "live" && (
              <>
                {fxData.state === "reference" ? tr("历史参考价") : last?.day}{" "}
                ·{" "}
              </>
            )}
            {tr("近 5 期变化")}　
            {move == null
              ? "—"
              : signed(move, fx ? 5 : 2) +
                (credit ? " bp" : fx ? "" : listed ? " CNY" : tr(" 个百分点"))}
          </span>
          {i === -1 && last && (
            <div className="tools">
              <button
                onClick={() =>
                  download(title + ".csv", [
                    ["日期", title],
                    ...sample.map((r) => [r.day, r.value]),
                  ])
                }
              >
                导出
              </button>
              {fx && key !== "USD/CNH" && (
                <button onClick={() => quote(pair)}>行情 K 线</button>
              )}
            </div>
          )}
          {kind === "etf" ? (
            <button className="primary" onClick={() => findEtf(s)}>
              债券 ETF →
            </button>
          ) : key === "USD/CNH" ? (
            <button className="primary" onClick={() => go("离岸行情")}>
              离岸行情 <ArrowRight size={14} />
            </button>
          ) : fx ? (
            <button className="primary" onClick={() => open(pair)}>
              {tr("试算即期套息")}
              <ArrowRight size={14} />
            </button>
          ) : (
            <button
              onClick={
                credit
                  ? showAA
                  : () =>
                      go(
                        kind === "fund"
                          ? "货币基金"
                          : kind === "rate"
                            ? "基准利率"
                            : "收益率曲线",
                      )
              }
            >
              {tr(credit ? "查看评级矩阵" : "查看详情")}
              <ArrowRight size={14} />
            </button>
          )}
        </div>
      </Panel>
    );
  }
  return (
    <>
      <div className="toolbar">
        <div className="market-caption">
          {tr("自选行情")} <span>{tr("行情日期按各市场最新可用观测显示")}</span>
        </div>
        <div className="tools">
          <select
            aria-label={tr("首页汇率来源")}
            value={mode}
            disabled={old}
            onChange={(e) => persist({ fxMode: e.target.value as FxMode })}
          >
            <option value="blend">智能融合</option>
            <option value="history">仅历史参考价</option>
            <option value="oanda">仅 OANDA</option>
          </select>
          {draft ? (
            <>
              <select
                value={period}
                onChange={(e) => edit({ ...draft, days: +e.target.value })}
              >
                {[30, 90, 365, 0].map((n) => (
                  <option key={n} value={n}>
                    {n ? n + tr(" 期") : tr("全部")}
                  </option>
                ))}
              </select>
              <button
                disabled={cards.length >= 8}
                onClick={() => edit({ ...draft, cards: [...cards, "USD/CNY"] })}
              >
                {tr("添加卡片")}
              </button>
              <button onClick={() => edit({ cards: baseline, days: 90 })}>
                {tr("恢复默认")}
              </button>
              <button onClick={() => edit(undefined)}>{tr("取消")}</button>
              <button
                className="primary"
                onClick={() => {
                  persist(draft);
                  edit(undefined);
                }}
              >
                {tr("保存布局")}
              </button>
            </>
          ) : (
            <>
              <button onClick={() => layout(!multi)}>
                {tr(multi ? "返回自选" : "多图看板")}
              </button>
              <button onClick={() => edit({ cards, days: period })}>
                {tr("自定义首页")}
              </button>
            </>
          )}
        </div>
      </div>
      {!old && mode !== "history" && (
        <div className="toolbar">
          <small className="muted">
            {tr(
              !update
                ? "正在连接行情服务…"
                : update.transport === "offline"
                  ? "行情连接中断，正在重试"
                  : !Object.keys(update.pairs).length
                    ? "暂无共享报价，请检查行情接入和首页实时设置"
                    : update.transport === "http"
                      ? "实时通道暂不可用，已切换至 HTTP 轮询"
                      : "已连接行情服务",
            )}
            {update && (
              <>
                {" "}
                ·{" "}
                {
                  Object.values(update.pairs).filter((q) => q.state === "live")
                    .length
                }{" "}
                / {Object.keys(update.pairs).length} {tr("实时")}
              </>
            )}
          </small>
          <button onClick={() => go("离岸行情")}>
            {tr("离岸行情")} · USD/CNH <ArrowRight size={14} />
          </button>
        </div>
      )}
      {multi || draft ? (
        <div className="desk-cards">{cards.map((k, i) => widget(k, i))}</div>
      ) : (
        <div className="watchdesk">
          <div className="watchlist">
            <div className="toolbar">
              <b>{tr("自选")}</b>
              <button onClick={() => go("货币对行情")}>＋ {tr("汇率")}</button>
              <button onClick={() => go("债券 ETF")}>＋ ETF</button>
            </div>
            {keys.map((key) => widget(key, -1, true))}
          </div>
          {widget(selected, -1)}
        </div>
      )}
      <small className="muted">
        {old
          ? tr("历史快照已关闭实时报价。")
          : mode === "history"
            ? null
            : tr(
                "OANDA 补充行情按 UTC 日收盘，实时点为买卖中间价。USD/CNY 是在岸参考价，离岸行情请选 USD/CNH。套息试算使用原快照。",
              )}
      </small>
      <div className="tools">
        <small>{tr("最近研究")}</small>
        {recent.length ? (
          recent.map((x) => (
            <button key={x} onClick={() => go(x)}>
              {tr(x === "即期换汇" ? "即期套息" : x)}
            </button>
          ))
        ) : (
          <span className="muted">{tr("暂无记录")}</span>
        )}
      </div>
      {multi && (
        <Panel
          title="自选汇率"
          actions={<button onClick={() => go("货币对行情")}>管理自选</button>}
        >
          <div className="watch-grid">
            {watch.map((p) => {
              const d = currency(pairName(p), p);
              const history = d.data;
              const v = history.at(-1)?.value;
              const diff =
                history.length > 1
                  ? (d.change ??
                    (!history.at(-1)?.source
                      ? 100 * (v! / history.at(-2)!.value - 1)
                      : undefined))
                  : undefined;
              return (
                <button key={pairName(p)} onClick={() => quote(p)}>
                  <b>{pairName(p)}</b>
                  <strong>{fmt(v, priceDigits(v ?? 1))}</strong>
                  <span
                    className={
                      diff == null
                        ? "muted"
                        : diff > 0
                          ? "spot-up"
                          : "spot-down"
                    }
                  >
                    {diff == null ? "—" : signed(diff) + "%"}
                  </span>
                  {d.state !== "reference" && quoteLabel(d)}
                  <small>
                    {history.at(-1)?.day ?? "无数据"}
                    {d.change != null ? " · " + tr("较前收盘") : ""}
                  </small>
                </button>
              );
            })}
          </div>
          <p>
            {watch.length
              ? "实时涨跌幅与 OANDA 前收盘比较，参考价与前一报价日比较。点击货币对查看历史行情。"
              : "在货币对行情中加星，跟随账号保存。"}
          </p>
        </Panel>
      )}
    </>
  );
}
