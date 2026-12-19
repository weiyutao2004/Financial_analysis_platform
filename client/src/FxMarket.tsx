import { useState } from "react";
import { ArrowLeftRight, ArrowRight, Star } from "lucide-react";
import {
  type Market,
  Panel,
  Tabs,
  Chart,
  Metrics,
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
import { aggregate } from "./bars";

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
  m,
  open,
  watch,
  toggle,
  pair,
  change,
}: Props & {
  toggle: (p: Pair) => void;
  pair: Pair;
  change: (p: Pair) => void;
}) {
  const [period, set] = useState("日线");
  const [view, display] = useState("K 线");
  const history = rates(m, pair),
    title = pairName(pair);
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
  const pct = (n: number) =>
    last && history.length > n
      ? signed(100 * (last.value / history.at(-n - 1)!.value - 1)) + "%"
      : "—";
  const fav = watch.some((v) => pairName(v) === title);
  return (
    <>
      <Panel
        title="货币对行情"
        actions={
          <div className="tools">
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
        <>
          <Metrics
            items={[
              [title, fmt(last.value, digits)],
              ["最近观测", last.day],
              ["较上期", pct(1)],
              ["近 21 期", pct(21)],
            ]}
          />
          <Panel
            title={title + " · 历史参考价"}
            actions={
              <>
                {period !== "日线" && (
                  <Tabs
                    options={["K 线", "折线"]}
                    value={view}
                    onChange={display}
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
                      [
                        [
                          "起始",
                          "截止",
                          title + " 开",
                          "高",
                          "低",
                          "收",
                          "观测数",
                        ],
                        ...bars.map((b) => [
                          b.start,
                          b.end,
                          b.open,
                          b.high,
                          b.low,
                          b.close,
                          b.count,
                        ]),
                      ],
                    )
                  }
                />
              </>
            }
          >
            <PriceChart
              bars={bars}
              title={title}
              unit=""
              show={period === "日线" ? "折线" : view}
              decimals={digits}
              ma={[]}
            />
            <p>
              美联储 H.10
              公开副本，同日按每美元报价折算。每个报价日仅一笔观测，周 K、月 K
              由日参考价聚合，不含盘中高低点。{history[0].day} 至 {last.day}，共{" "}
              {history.length} 条。
            </p>
          </Panel>
        </>
      ) : (
        <div className="warning">
          该快照没有可配对的同日汇率，请刷新数据或在即期套息中导入文件。
        </div>
      )}
    </>
  );
}

export function Workbench({
  m,
  open,
  watch,
  go,
  quote,
  recent,
  showAA,
}: {
  showAA: () => void;
  go: (s: string) => void;
  quote: (p: Pair) => void;
  recent: string[];
} & Props) {
  const eur = rates(m, dollarEuro).slice(-90);
  const h = creditHistory(m, "国债");
  const aa = creditCell(h, "国债", "AA", m.credit?.tenors.indexOf(3) ?? 1, 3);
  const move = aa?.move(5);
  return (
    <>
      <div className="toolbar">
        <div className="market-caption">
          研究工作台 <span>行情日期按各市场最新可用观测显示</span>
        </div>
        <div className="tools">
          <small>最近研究</small>
          {recent.length ? (
            recent.map((x) => (
              <button key={x} onClick={() => go(x)}>
                {x === "即期换汇" ? "即期套息" : x}
              </button>
            ))
          ) : (
            <span className="muted">暂无记录</span>
          )}
        </div>
      </div>
      <div className="desk-cards">
        <Panel
          title="外汇研究 · EUR/USD"
          actions={
            <span className="tag neutral">{eur.at(-1)?.day ?? "暂无观测"}</span>
          }
        >
          <div className="desk-quote">
            <strong>{fmt(eur.at(-1)?.value, 5)}</strong> 美元 / 欧元
          </div>
          {eur.length > 0 && (
            <Chart
              tiny
              height={116}
              labels={eur.map((x) => x.day)}
              lines={[{ name: "EUR/USD", data: eur.map((x) => x.value) }]}
            />
          )}
          <div className="toolbar">
            <span className="muted">美元换欧元 · 比较持有与融资</span>
            <button className="primary" onClick={() => open(dollarEuro)}>
              试算即期套息 <ArrowRight size={14} />
            </button>
          </div>
        </Panel>
        <Panel
          title="信用债 · AA 企业债 3 年"
          actions={
            <span className="tag neutral">
              {aa ? h.dates.at(-1) : "暂无观测"}
            </span>
          }
        >
          <div className="desk-quote">
            <strong>{fmt(aa?.spread)}</strong> bp / 对国债
          </div>
          {aa && (
            <Chart
              tiny
              height={116}
              labels={h.dates.slice(-90)}
              lines={[
                {
                  name: "信用利差",
                  data: aa.points.slice(-90),
                  color: "#376ace",
                },
              ]}
            />
          )}
          <div className="toolbar">
            <span className="muted">
              近 5 期变化　{move == null ? "—" : signed(move)} bp
            </span>
            <button className="primary" onClick={showAA}>
              查看评级矩阵 <ArrowRight size={14} />
            </button>
          </div>
        </Panel>
      </div>
      <Panel
        title="自选汇率"
        actions={<button onClick={() => go("货币对行情")}>管理自选</button>}
      >
        <div className="watch-grid">
          {watch.map((p) => {
            const history = rates(m, p);
            const v = history.at(-1)?.value;
            const diff =
              history.length > 1
                ? 100 * (v! / history.at(-2)!.value - 1)
                : undefined;
            return (
              <button key={pairName(p)} onClick={() => quote(p)}>
                <b>{pairName(p)}</b>
                <strong>{fmt(v, priceDigits(v ?? 1))}</strong>
                <span
                  className={
                    diff == null ? "muted" : diff > 0 ? "spot-up" : "spot-down"
                  }
                >
                  {diff == null ? "—" : signed(diff) + "%"}
                </span>
                <small>{history.at(-1)?.day ?? "无数据"}</small>
              </button>
            );
          })}
        </div>
        <p>
          {watch.length
            ? "涨跌幅与前一报价日比较。点击货币对查看行情。"
            : "在货币对行情中加星，保存在本机浏览器。"}
        </p>
      </Panel>
      <Panel title="常用研究">
        <div className="tools">
          {[
            "即期换汇",
            "期货回测",
            "收益率曲线",
            "债券库",
            "组合风险",
            "货币基金",
            "数据源",
          ].map((k) => (
            <button key={k} onClick={() => go(k)}>
              {k === "即期换汇" ? "即期套息" : k}
              <ArrowRight size={14} />
            </button>
          ))}
        </div>
      </Panel>
    </>
  );
}
