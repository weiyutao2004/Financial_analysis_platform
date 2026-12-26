import { useState } from "react";
import {
  type Trace,
  Panel,
  Tabs,
  Export,
  download,
  fmt,
  signed,
  type Market,
} from "./common";
import {
  creditCell,
  creditHistory,
  grades,
  sameDayDifference,
  rollingWindow,
  creditMetrics,
  creditValues,
} from "./cross";
import { Dialog } from "./Dialog";
import { RateTrend, Spark } from "./RateTrend";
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
  const [bands, showBands] = useState(false);
  const [detail, open] = useState(false);
  const [mode, align] = useState("共同观测日");
  const history = creditHistory(m, base);
  const { present, data } = history;
  const latest = mode === "最新可用" || !history.dates.length;
  const tenors = m.credit?.tenors ?? [];
  const years = parseInt(year);
  const perGrade = Object.fromEntries(
    present.map((g) => [g, latest ? creditHistory(m, base, g) : history]),
  );
  const active = present.filter((g) => perGrade[g].dates.length);
  const lookup = (g: string, t: number) =>
    perGrade[g] && creditCell(perGrade[g], base, g, tenors.indexOf(t), years);
  const cell = lookup(active.includes(grade) ? grade : active[0], term);
  const dates = cell?.dates ?? [],
    end = dates.at(-1);
  const rates = (v: NonNullable<typeof cell>, t: number, key = v.grade) =>
    v.dates.map((d) => data[key][d][tenors.indexOf(t)]);
  const values = (v: NonNullable<typeof cell>, t: number) =>
    creditValues(v, rates(v, t), metric, years);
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
      <Tabs
        options={["共同观测日", "最新可用"]}
        value={latest ? "最新可用" : mode}
        onChange={align}
      />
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
  const unit = metric === "到期收益率" || metric === "历史分位" ? "%" : "bp";
  const lines: Trace[] = [
    {
      name:
        metric === "信用利差" ? "对" + base + "利差" : selected + " " + metric,
      data: values(cell, term),
      color: "#008a79",
    },
  ];
  if (metric === "到期收益率")
    lines.push({
      name: base + " " + term + " 年",
      data: rates(cell, term, base),
      color: "#5077c7",
    });
  if (bands && metric === "信用利差") {
    for (const p of [0, 0.1, 0.9])
      lines.push({
        name: year + (p ? " P" + p * 100 : " 均值"),
        dashed: true,
        data: rollingWindow(dates, cell.points, years, (s) =>
          p
            ? s[Math.ceil(s.length * p) - 1]
            : s.reduce((a, b) => a + b, 0) / s.length,
        ),
      });
  }
  const trend = (
    <RateTrend
      title={selected + "　" + metric + "走势"}
      unit={unit}
      precision={metric === "到期收益率" ? 4 : 2}
      days={dates}
      lines={lines}
      extras={[
        { name: cell.grade + " 到期收益率%", data: rates(cell, term) },
        { name: base + " 收益率%", data: rates(cell, term, base) },
        { name: "信用利差bp", data: cell.points },
      ]}
      note={
        <>
          {metric === "历史分位" &&
            year + "滚动利差分位，各日仅使用当日及以前的数据。"}{" "}
          中债曲线公开副本用于估值研究，单券成交、流动性与违约风险需单独评估。
        </>
      }
      actions={
        <>
          {metric === "信用利差" && (
            <label>
              <input
                type="checkbox"
                checked={bands}
                onChange={(e) => showBands(e.target.checked)}
              />{" "}
              滚动均值与分位线
            </label>
          )}
          {!detail && <button onClick={() => open(true)}>展开查看 ↗</button>}
        </>
      }
    />
  );
  const gap = (g: string, b: string) => {
    const d = history.dates.at(-1);
    if (!d) return undefined;
    const j = tenors.indexOf(term);
    return (data[g][d][j] - data[b][d][j]) * 100;
  };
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
      ...active.flatMap((g) =>
        tenors.map((t) => {
          const v = lookup(g, t)!;
          return [
            m.id,
            v.dates.at(-1),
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
          境内企业债　
          <span>
            {latest ? "选中观测日" : "共同观测日"}　{end}
          </span>
        </div>
        {controls}
      </div>
      {stale.length > 0 && (
        <div className="warning">
          {latest
            ? "曲线日期或状态有差异，各评级按自身与基准的同日数据计算。"
            : "曲线日期或状态有差异，已取共同日期。"}
          {stale.map(([k, r]) => k + " · " + r.state + " " + r.last).join("，")}
        </div>
      )}
      <div className="credit-grid">
        <Panel
          title="评级 × 期限"
          actions={
            <>
              <Tabs options={creditMetrics} value={metric} onChange={show} />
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
                    className={active.includes(g) ? "" : "unavailable"}
                  >
                    <td>
                      {g}
                      {latest && perGrade[g]?.dates.length > 0 && (
                        <small className="rate-stamp">
                          {perGrade[g].dates.at(-1)}
                        </small>
                      )}
                    </td>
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
                                open(true);
                              }}
                            >
                              <span>{display(v)}</span>
                              <Spark values={values(v, t)} />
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
            点击数值展开历史，小图各自缩放，显示近 60
            期。底色越深，利差在该评级、该期限的历史中越高。利差等于到期收益率减同期限
            {base}收益率。1、5、21
            期分别按共同观测日回看。横线表示缺少曲线，不插值。
          </p>
        </Panel>
        <Panel
          title={selected}
          actions={<span className="tag neutral">对{base}</span>}
        >
          <div className="credit-head">
            <strong>{display(cell)}</strong> {unit === "bp" && "bp"}
          </div>
          {[
            ["信用利差", fmt(cell.spread) + " bp"],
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
      {!detail && trend}
      {detail && (
        <Dialog
          wide
          title={selected + " · " + base + " · " + end}
          close={() => open(false)}
        >
          <div className="stack">
            <div className="toolbar">
              <Tabs options={active} value={cell.grade} onChange={choose} />
              <select
                aria-label="期限"
                value={term}
                onChange={(e) => select(+e.target.value)}
              >
                {tenors.map((t) => (
                  <option key={t} value={t}>
                    {t} 年
                  </option>
                ))}
              </select>
              <Tabs
                options={["国债", "国开债"]}
                value={base}
                onChange={setBase}
              />
              <Tabs
                options={["共同观测日", "最新可用"]}
                value={latest ? "最新可用" : mode}
                onChange={align}
              />
            </div>
            <div className="toolbar">
              <Tabs options={creditMetrics} value={metric} onChange={show} />
              {(metric === "历史分位" || metric === "信用利差") && (
                <Tabs
                  options={["1 年", "3 年", "5 年"]}
                  value={year}
                  onChange={period}
                />
              )}
            </div>
            {trend}
          </div>
        </Dialog>
      )}
      <CurveCompare m={m} selected={selected} base={base} years={years} />
      <Panel title={term + " 年期 · 评级间利差"}>
        <div className="cross-gaps">
          {active.length < 2 ? (
            <p>需要至少两个可用评级。</p>
          ) : (
            active.slice(1).map((g, i) => (
              <div key={g}>
                <small>
                  {g} 相对 {active[i]}
                </small>
                <strong>{fmt(gap(g, active[i]))} bp</strong>
              </div>
            ))
          )}
        </div>
        <p>仅比较有数据的评级，跨度可能超过一级。　{history.dates.at(-1)}</p>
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

function CurveCompare({
  m,
  selected,
  base,
  years,
}: {
  m: Market;
  selected: string;
  base: string;
  years: number;
}) {
  const [extra, setExtra] = useState<string[]>([]);
  const [mode, select] = useState("收益率对比");
  const source = m.credit!;
  const options: Record<string, { g: string; i: number }> = {};
  for (const g of [...grades, "国债", "国开债"])
    if (Object.keys(source.series[g] ?? {}).length)
      source.tenors.forEach((t, i) => {
        options[g + " · " + t + " 年"] = { g, i };
      });
  const names = [
    selected,
    ...extra.filter((k) => k !== selected && options[k]),
  ];
  const active = mode === "双曲线利差" ? names.slice(0, 2) : names;
  const values = active.map((k) => {
    const { g, i } = options[k];
    return Object.fromEntries(
      Object.entries(source.series[g]).map(([d, v]) => [d, v[i]]),
    );
  });
  const days = Object.keys(values[0])
    .filter((d) => values.every((r) => Number.isFinite(r[d])))
    .sort();
  const relative = mode === "双曲线利差";
  const diff =
    relative && values.length > 1
      ? sameDayDifference(values[0], values[1])
      : {};
  const lines = relative
    ? [{ name: active.join(" − "), data: days.map((d) => diff[d]) }]
    : active.map((name, i) => ({ name, data: days.map((d) => values[i][d]) }));
  return (
    <Panel
      title="多曲线对比"
      actions={
        <Tabs
          options={["收益率对比", "双曲线利差"]}
          value={mode}
          onChange={select}
        />
      }
    >
      <div className="tools">
        <b>{selected}</b>
        {names.slice(1).map((k) => (
          <button
            key={k}
            onClick={() => setExtra(names.slice(1).filter((v) => v !== k))}
          >
            {k} ×
          </button>
        ))}
        <select
          aria-label="添加对比曲线"
          value=""
          disabled={names.length >= 4}
          onChange={(e) => setExtra([...names.slice(1), e.target.value])}
        >
          <option disabled value="">
            ＋ 添加对比曲线
          </option>
          {Object.keys(options)
            .filter((k) => !names.includes(k))
            .map((k) => (
              <option key={k} value={k}>
                {k}
              </option>
            ))}
        </select>
        <button
          onClick={() =>
            setExtra([base + selected.slice(selected.indexOf(" · "))])
          }
        >
          同期限基准
        </button>
      </div>
      {names.length === 1 ? (
        <p>添加不同评级或期限，最多同时显示 4 条曲线。主曲线跟随矩阵选择。</p>
      ) : (
        <RateTrend
          days={days}
          lines={lines}
          unit={relative ? "bp" : "%"}
          precision={relative ? 2 : 4}
          title={relative ? active.join(" − ") : "到期收益率"}
          note={
            relative
              ? "首条减第二条，单位为基点。"
              : "按所选曲线共有的观测日计算。点击图例隐藏或显示曲线。"
          }
        />
      )}
    </Panel>
  );
}
