import { useState } from "react";
import {
  Chart,
  Panel,
  Tabs,
  Export,
  download,
  fmt,
  signed,
  type Market,
} from "./common";
import { creditCell, creditHistory, grades } from "./cross";
import { SourceActions } from "./SourceActions";

export function Credit({
  m,
  go,
  analyze,
}: {
  analyze: () => void;
  m: Market;
  go: (s: string) => void;
}) {
  const [base, setBase] = useState("国债");
  const [grade, choose] = useState("AA");
  const [term, select] = useState(3);
  const [metric, show] = useState("信用利差");
  const [year, period] = useState("3 年");
  const [span, zoom] = useState("近半年");
  const history = creditHistory(m, base);
  const { dates, present, data } = history;
  const end = dates.at(-1);
  const tenors = m.credit?.tenors ?? [];
  const years = parseInt(year);
  const lookup = (g: string, t: number) =>
    creditCell(history, base, g, tenors.indexOf(t), years);
  const cell = lookup(present.includes(grade) ? grade : present[0], term);
  const display = (v: ReturnType<typeof lookup>) => {
    if (!v) return "—";
    if (metric === "到期收益率") return fmt(v.rate, 4) + "%";
    if (metric === "历史分位") return fmt(v.rank, 1) + "%";
    if (metric === "信用利差") return fmt(v.spread);
    const d = v.move(parseInt(metric));
    return d == null ? "—" : signed(d);
  };
  const stale = Object.entries(m.credit?.reports ?? {}).filter(
    ([k, r]) =>
      [...present, base].includes(k) &&
      (r.state !== "格式通过" || r.last !== end),
  );
  const controls = (
    <div className="tools">
      <span className="muted">利差基准</span>
      <Tabs options={["国债", "国开债"]} value={base} onChange={setBase} />
      <button onClick={analyze}>AI 分析国债利差</button>
      <button onClick={() => go("数据源")}>数据来源</button>
    </div>
  );
  if (!cell || !end)
    return (
      <Panel title="企业债评级矩阵" actions={controls}>
        <p>
          此快照缺少评级与{base}的同日曲线。请切换基准、刷新数据或查看来源。
        </p>
      </Panel>
    );
  const selected = cell.grade + " · " + term + " 年";
  const chartDays = dates.slice(
    -({ 近半年: 122, 近一年: 250, 近三年: 750 }[span] ?? dates.length),
  );
  const spread = cell.points.slice(-chartDays.length);
  const exportRows = () =>
    download("企业债评级矩阵-" + base + "-" + end, [
      [
        "快照",
        "日期",
        "基准",
        "评级",
        "期限（年）",
        "收益率%",
        "基准%",
        "利差bp",
        "1期变化bp",
        "5期变化bp",
        "21期变化bp",
        year + "分位%",
        "样本数",
      ],
      ...present.flatMap((g) =>
        tenors.map((t) => {
          const v = lookup(g, t)!;
          return [
            m.id,
            end,
            base,
            g,
            t,
            v.rate,
            v.ref,
            v.spread,
            ...[1, 5, 21].map((n) =>
              v.move(n) == null ? undefined : Number(v.move(n)!.toFixed(2)),
            ),
            v.rank,
            v.n,
          ];
        }),
      ),
    ]);
  return (
    <>
      <div className="toolbar">
        <div className="market-caption">
          境内企业债　<span>共同观测日　{end}</span>
        </div>
        {controls}
      </div>
      {stale.length > 0 && (
        <div className="warning">
          曲线日期或状态有差异，已取共同日期。
          {stale.map(([k, r]) => k + " · " + r.state + " " + r.last).join("，")}
        </div>
      )}
      <div className="credit-grid">
        <Panel
          title="评级 × 期限"
          actions={
            <>
              <Tabs
                options={[
                  "信用利差",
                  "到期收益率",
                  "1 期变化",
                  "5 期变化",
                  "21 期变化",
                  "历史分位",
                ]}
                value={metric}
                onChange={show}
              />
              <Export onClick={exportRows} />
            </>
          }
        >
          <div className="scroll">
            <table className="credit-matrix">
              <thead>
                <tr>
                  <th>
                    {metric === "到期收益率" || metric === "历史分位"
                      ? "%"
                      : "bp"}
                  </th>
                  {tenors.map((t) => (
                    <th key={t}>{t} 年</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {grades.map((g) => (
                  <tr
                    key={g}
                    className={present.includes(g) ? "" : "unavailable"}
                  >
                    <td>{g}</td>
                    {tenors.map((t) => {
                      const v = lookup(g, t);
                      return (
                        <td key={t}>
                          {!v ? (
                            "—"
                          ) : (
                            <button
                              aria-label={g + " " + t + " 年"}
                              aria-pressed={g === cell.grade && t === term}
                              title={
                                g +
                                " · " +
                                t +
                                " 年，" +
                                year +
                                "利差分位 " +
                                fmt(v.rank, 1) +
                                "%"
                              }
                              style={{
                                background:
                                  "rgba(0,146,128," +
                                  (0.035 + v.rank * 0.00255) +
                                  ")",
                              }}
                              onClick={() => {
                                choose(g);
                                select(t);
                              }}
                            >
                              {display(v)}
                            </button>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="toolbar credit-scale">
            <div>
              利差历史分位　低 <i /> 高
            </div>
            <Tabs
              options={["1 年", "3 年", "5 年"]}
              value={year}
              onChange={period}
            />
          </div>
          <p>
            底色越深，利差在该评级、该期限的历史中越高。利差等于到期收益率减同期限
            {base}收益率。1、5、21
            期分别按共同观测日回看。横线表示缺少曲线，不插值。
          </p>
        </Panel>
        <Panel
          title={selected}
          actions={<span className="tag neutral">对{base}</span>}
        >
          <div className="credit-head">
            <strong>{fmt(cell.spread)}</strong> bp
          </div>
          {[
            ["到期收益率", fmt(cell.rate, 4) + "%"],
            ["同期" + base, fmt(cell.ref, 4) + "%"],
            ...[1, 5, 21].map((n) => [
              "较 " +
                n +
                " 期前" +
                (dates.at(-1 - n) ? " · " + dates.at(-1 - n) : ""),
              cell.move(n) == null ? "—" : signed(cell.move(n)!) + " bp",
            ]),
            [year + "利差分位", fmt(cell.rank, 1) + "%"],
          ].map(([k, v]) => (
            <div className="credit-line" key={k}>
              <span>{k}</span>
              <b>{v}</b>
            </div>
          ))}
          <p>
            按不高于当前利差的观测占比计算，共 {cell.n} 期。
            {cell.short && "历史未覆盖完整区间。"}
          </p>
        </Panel>
      </div>
      <Panel
        title={selected + "　信用利差走势"}
        actions={
          <>
            <Tabs
              options={["近半年", "近一年", "近三年", "全部"]}
              value={span}
              onChange={zoom}
            />
            <Export
              onClick={() =>
                download("企业债-" + selected + "-对" + base, [
                  [
                    "日期",
                    cell.grade + " 到期收益率%",
                    "同期" + base + "%",
                    "信用利差bp",
                  ],
                  ...chartDays.map((d, i) => [
                    d,
                    data[cell.grade][d][tenors.indexOf(term)],
                    data[base][d][tenors.indexOf(term)],
                    spread[i],
                  ]),
                ])
              }
            />
          </>
        }
      >
        <Chart
          labels={chartDays}
          lines={[
            { name: "对" + base + "利差", data: spread, color: "#376ace" },
          ]}
          unit=" bp"
          height={248}
        />
        <p>
          {chartDays[0]} 至 {end}，共 {chartDays.length}{" "}
          个共同观测日。中债曲线公开副本用于估值研究，单券成交、流动性与违约风险需单独评估。
        </p>
      </Panel>
      <Panel title={term + " 年期 · 评级间利差"}>
        <div className="cross-gaps">
          {present.length < 2 ? (
            <p>需要至少两个可用评级。</p>
          ) : (
            present.slice(1).map((g, i) => (
              <div key={g}>
                <small>
                  {g} 相对 {present[i]}
                </small>
                <strong>
                  {fmt(
                    lookup(g, term)!.spread - lookup(present[i], term)!.spread,
                  )}{" "}
                  bp
                </strong>
              </div>
            ))
          )}
        </div>
        <p>仅比较有数据的评级，跨度可能超过一级。</p>
      </Panel>
    </>
  );
}

export function CreditSources({ m }: { m: Market }) {
  return (
    <Panel title="信用债与基准 · 中债曲线公开副本">
      {m.credit ? (
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "来源",
                  "快照数据",
                  "状态",
                  "起始日",
                  "最近观测",
                  "条数",
                  "SHA-256",
                  "说明",
                ].map((x) => (
                  <th key={x}>{x}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {Object.entries(m.credit.reports).map(([k, r]) => (
                <tr key={k}>
                  <td>
                    <a href={r.url} target="_blank" rel="noreferrer">
                      {r.name} ↗
                    </a>
                  </td>
                  <td>
                    <SourceActions
                      m={m}
                      scope="credit"
                      name={r.name}
                      code={k}
                      count={r.count}
                    />
                  </td>
                  <td>
                    <span
                      className={
                        "tag " + (r.state === "格式通过" ? "" : "warn")
                      }
                    >
                      {r.state}
                    </span>
                  </td>
                  <td>{r.first ?? "—"}</td>
                  <td>{r.last ?? "—"}</td>
                  <td>{r.count}</td>
                  <td title={r.sha256}>{r.sha256?.slice(0, 12) ?? "—"}</td>
                  <td>{r.error || "1 / 3 / 5 / 7 / 10 年"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p>旧快照无评级历史，请刷新数据。</p>
      )}
      <p>
        校验曲线代码、期限、日期与数值范围。所有信用曲线来自同一个公开副本，格式通过不代表已获得独立来源验证。
      </p>
    </Panel>
  );
}
