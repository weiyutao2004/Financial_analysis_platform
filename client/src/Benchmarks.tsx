import { useState } from "react";
import { Chart, Panel, Tabs, type Market, fmt } from "./common";
import { SourceActions } from "./SourceActions";
import { codes, type Currency } from "./cross";

export function BenchmarkTable({
  m,
  selected,
  choose,
}: {
  m: Market;
  selected?: Currency;
  choose?: (c: Currency) => void;
}) {
  const data = m.benchmarks;
  return (
    <Panel title="政策利率与新元隔夜利率">
      {!data ? (
        <p>这份快照未采集基准利率。请刷新数据，或切换到包含基准利率的快照。</p>
      ) : (
        <>
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  {[
                    "币种",
                    "基准",
                    "最新年率",
                    "最近观测",
                    "状态",
                    "起始日",
                    "条数",
                    "快照数据",
                    "来源",
                    "文件 SHA-256",
                  ].map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {codes.map((c) => {
                  const r = data.reports[c];
                  if (!r) return null;
                  const current = data.series[c]?.[r.last];
                  return (
                    <tr key={c} className={selected === c ? "marked" : ""}>
                      <td>
                        {choose && r.count ? (
                          <button className="text" onClick={() => choose(c)}>
                            {c}
                          </button>
                        ) : (
                          c
                        )}
                      </td>
                      <td>{r.name.split(" · ").at(-1)}</td>
                      <td>{current != null ? fmt(current, 4) + "%" : "—"}</td>
                      <td>{r.last || "—"}</td>
                      <td>
                        <span
                          className={
                            "tag " +
                            (r.state === "格式通过" ? "neutral" : "warn")
                          }
                        >
                          {r.state}
                        </span>
                        {r.error && <small> {r.error}</small>}
                      </td>
                      <td>{r.first || "—"}</td>
                      <td>{r.count}</td>
                      <td>
                        <SourceActions
                          m={m}
                          scope="benchmarks"
                          code={c}
                          name={r.name}
                          count={r.count}
                        />
                      </td>
                      <td>
                        <a href={r.url} target="_blank" rel="noreferrer">
                          {r.kind === "sora" ? "Numbers.sg" : "BIS 副本"} ↗
                        </a>
                      </td>
                      <td title={r.sha256}>{r.sha256?.slice(0, 12) || "—"}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <p>
            政策利率来自{" "}
            <a
              href="https://data.bis.org/topics/CBPOL"
              target="_blank"
              rel="noreferrer"
            >
              国际清算银行（BIS）WS_CBPOL
            </a>{" "}
            公开副本，各经济体的政策工具可能随时间变化。新加坡元采用新加坡金管局（MAS）公布的
            SORA，按公布日展示，由{" "}
            <a
              href="https://numbers.sg/rates/sora/"
              target="_blank"
              rel="noreferrer"
            >
              Numbers.sg
            </a>{" "}
            整理（CC BY 4.0）。中文名称为本站译名。
          </p>
        </>
      )}
    </Panel>
  );
}

export function Benchmarks({
  m,
  initial = "EUR",
}: {
  m: Market;
  initial?: Currency;
}) {
  const [ccy, choose] = useState<Currency>(initial);
  const [period, setPeriod] = useState("1 年");
  const data = m.benchmarks;
  const available = codes.filter((c) => data?.reports[c]?.count);
  const current = available.includes(ccy) ? ccy : available[0];
  const report = data?.reports[current];
  const values = data?.series[current] ?? {};
  const days = Object.keys(values).sort();
  const last = days.at(-1);
  const start = last ? new Date(last) : new Date(0);
  start.setUTCFullYear(start.getUTCFullYear() - (period === "1 年" ? 1 : 3));
  const dates = days.filter(
    (d) => period === "全部" || Date.parse(d) >= start.getTime(),
  );
  const labels: string[] = [],
    rates: (number | null)[] = [];
  dates.forEach((d, i) => {
    const previous = dates[i - 1];
    if (previous && Date.parse(d) - Date.parse(previous) > 8 * 86400000) {
      labels.push(
        new Date(Date.parse(previous) + 8 * 86400000)
          .toISOString()
          .slice(0, 10),
      );
      rates.push(null);
    }
    labels.push(d);
    rates.push(values[d]);
  });
  return (
    <>
      {last && report && (
        <Panel
          title={report.name}
          actions={
            <>
              <select
                aria-label="基准利率币种"
                value={current}
                onChange={(e) => choose(e.target.value as Currency)}
              >
                {available.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
              <Tabs
                options={["1 年", "3 年", "全部"]}
                value={period}
                onChange={setPeriod}
              />
              <SourceActions
                m={m}
                scope="benchmarks"
                code={current}
                name={report.name}
                count={report.count}
              />
            </>
          }
        >
          <div className="fund-head">
            <strong>
              {fmt(values[last], 4)}
              <em>%</em>
            </strong>
            <small>
              {current === "SGD" ? "公布日" : "观测日"} {dates[0]} 至 {last} ·{" "}
              {dates.length} 条 · {report.state}
            </small>
          </div>
          <Chart
            labels={labels}
            lines={[
              {
                name: report.name,
                data: rates,
                step: report.kind === "policy",
              },
            ]}
            unit="%"
            decimals={4}
          />
          <p>
            实际货基收益可能与基准利率不同。在「外汇研究 →
            即期套息」中可手动选择任一端的历史利率估算。每日按计息起点当时可用的最近年率除以
            365 复投，最长沿用 7 天。图表显示所选区间，查看和导出包含全部观测。
          </p>
        </Panel>
      )}
      <BenchmarkTable m={m} selected={current} choose={choose} />
    </>
  );
}
