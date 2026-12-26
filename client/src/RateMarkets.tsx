import { useState } from "react";
import { Panel, Tabs, fmt, type Market } from "./common";
import { Spark, RateTrend } from "./RateTrend";
import { Dialog } from "./Dialog";
import {
  changeSeries,
  rollingRank,
  offsetMonths,
  observationAxis,
  sameDayDifference,
} from "./cross";
import { SourceActions } from "./SourceActions";
import { tr } from "./i18n";

export type Region = "中国" | "美国";
export function sovereign(m: Market, name: string, t: number) {
  const i = m.tenors.indexOf(t);
  return Object.fromEntries(
    Object.entries(m.series[name] ?? {})
      .filter(([, a]) => Number.isFinite(a[i]))
      .map(([d, a]) => [d, a[i]]),
  );
}
export function Government({
  m,
  region,
}: {
  m: Market;
  region: Region | "中美对比";
}) {
  const [t, pick] = useState(10),
    [open, show] = useState(false);
  const compare = region === "中美对比";
  function get(t: number) {
    const cn = sovereign(m, "cn", t),
      us = sovereign(m, "us", t);
    const series = compare
      ? sameDayDifference(us, cn)
      : region === "美国"
        ? us
        : cn;
    const days = Object.keys(series).sort();
    return { days, values: days.map((d) => series[d]), cn, us };
  }
  const { days, values, cn, us } = get(t);
  const name = compare ? "美债 − 中债" : region + "国债";
  const title = name + " · " + t + " 年";
  return (
    <Panel title={name} actions={<small>点击期限查看历史</small>}>
      <div className="rate-tiles">
        {m.tenors.map((term) => {
          const v = get(term);
          return (
            <button
              key={term}
              aria-label={name + " " + term + " 年"}
              disabled={!v.days.length}
              onClick={() => {
                pick(term);
                show(true);
              }}
            >
              <small>{term} 年</small>
              <b>
                {fmt(v.values.at(-1), compare ? 2 : 4)} {compare ? "bp" : "%"}
              </b>
              <Spark values={v.values} />
            </button>
          );
        })}
      </div>
      <p>
        {days.at(-1)}　
        {compare
          ? "美国平价收益率减中国到期收益率，按同一观测日计算。两地收盘时间不同。"
          : "小图展示近 60 期。"}
      </p>
      {open && (
        <Dialog wide title={title} close={() => show(false)}>
          <div className="stack">
            <Tabs
              value={String(t) + " 年"}
              options={m.tenors.map((n) => n + " 年")}
              onChange={(v) => pick(parseInt(v))}
            />
            <RateTrend
              title={title}
              lines={[{ name: title, data: values }]}
              days={days}
              unit={compare ? "bp" : "%"}
              precision={compare ? 2 : 4}
              extras={
                compare
                  ? [
                      { name: "美国国债 %", data: days.map((d) => us[d]) },
                      { name: "中国国债 %", data: days.map((d) => cn[d]) },
                    ]
                  : []
              }
            />
            {compare && (
              <RateTrend
                title="同期限国债收益率"
                days={days}
                unit="%"
                precision={4}
                lines={[
                  { name: "美国国债", data: days.map((d) => us[d]) },
                  { name: "中国国债", data: days.map((d) => cn[d]) },
                ]}
              />
            )}
          </div>
        </Dialog>
      )}
    </Panel>
  );
}

export function USCredit({
  m,
  analyze,
  go,
}: {
  m: Market;
  analyze: () => void;
  go: (s: string) => void;
}) {
  const [bucket, change] = useState("按评级"),
    [kind, choose] = useState("OAS");
  const group =
    "美国公司债" + (bucket === "按评级" ? "评级" : "期限") + " · " + kind;
  return (
    <>
      <div className="toolbar">
        <div className="tools">
          <Tabs
            value={bucket}
            options={["按评级", "按期限"]}
            onChange={change}
          />
          <Tabs
            value={kind}
            options={["OAS", "有效收益率"]}
            onChange={choose}
          />
        </div>
        <div className="tools">
          <button onClick={analyze}>AI 分析债券</button>
          <button onClick={() => go("数据源")}>数据来源</button>
        </div>
      </div>
      {m.rates && !m.rates.ice ? (
        <Panel title="美国公司债">
          <p>
            {tr(
              "当前服务器未开启 ICE 指数。管理员可在确认授权后前往「行情健康与参数」启用。",
            )}
          </p>
        </Panel>
      ) : (
        <RateShelf
          key={group}
          m={m}
          group={group}
          title={
            bucket === "按评级"
              ? "美国公司债 · 综合及分评级指数"
              : "美国投资级公司债 · 剩余期限"
          }
          initial={bucket === "按评级" ? "AAA" : ""}
          note="ICE BofA 指数，来源为 FRED 或其公开副本。OAS 为期权调整利差，单位 bp。评级指数涵盖不同期限，期限指数涵盖不同评级。"
        />
      )}
    </>
  );
}

export function RateShelf({
  m,
  group,
  title,
  note,
  initial = "",
}: {
  m: Market;
  group: string;
  title: string;
  note: string;
  initial?: string;
}) {
  const [selected, set] = useState(""),
    [others, add] = useState<string[]>([]),
    [open, show] = useState(false);
  const [view, metric] = useState("实际值"),
    [years, look] = useState("3 年");
  const all = m.rates?.series ?? {},
    reports = m.rates?.reports ?? {};
  const keys = Object.keys(reports).filter((k) => reports[k].group === group);
  const available = keys.filter(
    (k) => reports[k].count && Object.keys(all[k] ?? {}).length,
  );
  const ticker = available.includes(selected)
    ? selected
    : (available.find((k) => reports[k].label === initial) ?? available[0]);
  const report = reports[ticker],
    rank = view === "历史分位",
    raw = view === "实际值";
  const unit = rank ? "%" : !raw && report?.unit === "%" ? "bp" : report?.unit;
  function compute(k: string) {
    const days = Object.keys(all[k]).sort();
    const values = days.map((d) => all[k][d]);
    const points = raw
      ? values
      : rank
        ? rollingRank(days, values, parseInt(years))
        : changeSeries(values, parseInt(view)).map((v) =>
            v == null ? null : v * (reports[k].unit === "%" ? 100 : 1),
          );
    return {
      days,
      points,
      byDay: Object.fromEntries(days.map((d, i) => [d, points[i]])),
    };
  }
  const items = [
    ticker,
    ...others.filter((k) => k !== ticker && available.includes(k)),
  ];
  const data = Object.fromEntries(available.map((k) => [k, compute(k)]));
  const choices = (
    <div className="tools">
      <Tabs
        value={view}
        options={["实际值", "1 期变化", "5 期变化", "21 期变化", "历史分位"]}
        onChange={metric}
      />
      {rank && (
        <Tabs
          options={["1 年", "3 年", "5 年"]}
          value={years}
          onChange={look}
        />
      )}
    </div>
  );
  function detail() {
    const days = observationAxis(
      data[ticker].days,
      (report.gaps ? available : items).map((k) => data[k].days),
    );
    const lines = items.map((k) => ({
      name: reports[k].label + " · " + view,
      data: days.map((d) => data[k].byDay[d] ?? null),
    }));
    return (
      <>
        <div className="toolbar">
          <div className="tools">
            <select
              aria-label="主序列"
              value={ticker}
              onChange={(e) => set(e.target.value)}
            >
              {available.map((k) => (
                <option key={k} value={k}>
                  {reports[k].label}
                </option>
              ))}
            </select>
            {items.slice(1).map((k) => (
              <button
                key={k}
                onClick={() => add(items.slice(1).filter((v) => v !== k))}
              >
                {reports[k].label} ×
              </button>
            ))}
            {available.length > 1 && (
              <select
                aria-label="添加指数"
                value=""
                disabled={items.length >= 4}
                onChange={(e) => add([...items.slice(1), e.target.value])}
              >
                <option value="" disabled>
                  ＋ 添加对比曲线
                </option>
                {available
                  .filter((k) => !items.includes(k))
                  .map((k) => (
                    <option value={k} key={k}>
                      {reports[k].label}
                    </option>
                  ))}
              </select>
            )}
          </div>
          <SourceActions
            m={m}
            name={report.name}
            count={report.count}
            code={ticker}
            scope="rates"
          />
        </div>
        <RateTrend
          title={report.name + " · " + view}
          unit={unit}
          precision={unit === "%" && !rank ? 4 : 2}
          days={days}
          lines={lines}
          extras={
            raw
              ? []
              : items.map((k) => ({
                  name: reports[k].label + " (" + reports[k].unit + ")",
                  data: days.map((d) => all[k][d] ?? null),
                }))
          }
          note={
            <>
              {tr(report.source)} ·{" "}
              {tr(m.quality?.rows["rates." + ticker]?.status ?? report.state)}　
              {ticker}　{rank && years + "滚动窗口"}{" "}
              {rank &&
                days[0] > offsetMonths(days.at(-1)!, parseInt(years) * 12) &&
                tr("历史未覆盖完整区间。")}{" "}
              {!!report.checked && (
                <span>
                  {" "}
                  · 同日核对 {report.checked} 次，差异 {report.conflicts} 次　
                </span>
              )}
              {report.gaps > 0 && (
                <span className="warning">
                  {report.gaps} 期待核对 · {report.latestGap}
                </span>
              )}
            </>
          }
          actions={
            !open && <button onClick={() => show(true)}>展开查看 ↗</button>
          }
        />
      </>
    );
  }
  return (
    <>
      <Panel title={title} actions={choices}>
        {!keys.length ? (
          <p>此快照未采集该组数据，请同步多市场行情。</p>
        ) : (
          <>
            <div className="rate-tiles">
              {keys.map((k) => {
                const r = reports[k],
                  v = data[k],
                  state = m.quality?.rows["rates." + k]?.status ?? r.state;
                return (
                  <button
                    key={k}
                    aria-label={r.name}
                    aria-pressed={ticker === k}
                    disabled={!v}
                    title={r.error || r.name}
                    onClick={() => {
                      set(k);
                      show(true);
                    }}
                  >
                    <span>{tr(r.label)}</span>
                    <b>
                      {v && v.points.at(-1) != null
                        ? fmt(v.points.at(-1)!, 2) + " " + unit
                        : "—"}
                    </b>
                    {v && <Spark values={v.points} />}
                    <small>
                      {r.last ?? ""}{" "}
                      {(r.updating || state !== "格式通过") && (
                        <em>{tr(r.updating ? "正在补全" : state)}</em>
                      )}
                    </small>
                  </button>
                );
              })}
            </div>
            {!available.length && (
              <p className="warning">
                {tr(reports[keys[0]].error || reports[keys[0]].state)}
                　可由管理员导入授权 CSV。缺失序列不会按零值处理。
              </p>
            )}
          </>
        )}
        <p>{note}</p>
      </Panel>
      {ticker &&
        (!open ? (
          detail()
        ) : (
          <Dialog wide title={title} close={() => show(false)}>
            <div className="stack">
              {choices}
              {detail()}
            </div>
          </Dialog>
        ))}
    </>
  );
}
export function Money({ m, us }: { m: Market; us: boolean }) {
  return (
    <RateShelf
      key={us ? "us" : "cn"}
      m={m}
      group={us ? "美国货币市场" : "中国货币市场"}
      title={us ? "美国 · 资金与政策利率" : "中国 · 资金与政策利率"}
      note={
        us
          ? "SOFR 和 EFFR 来自纽约联储，受 newyorkfed.org 使用条款约束。政策目标上下限与实际成交利率分列。"
          : "R007 按当日 DR007 加上 R007−DR007 基点差复算。LPR 按公布日展示，逆回购按操作日展示。"
      }
    />
  );
}
