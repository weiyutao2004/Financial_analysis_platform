import { useState } from "react";
import {
  download,
  Export,
  Field,
  fmt,
  Metrics,
  Panel,
  Tabs,
  type Market,
  useAnalysis,
} from "./common";
import {
  DateBox,
  factorOptions,
  factors,
  Grid,
  pct,
  Plot,
  Timeline,
  type Directory,
  versions,
} from "./EtfShared";

type Fit = { n: number; beta: number[]; intercept: number; r2: number };
type Study = {
  now: number;
  lag: number;
  linear?: Fit;
  dates: string[];
  points: [string, number, number, number][];
  rolling: (number | null)[];
  labels: string[];
  heat: [number | null, number][][];
  pca: { share: number; loadings: number[] }[];
  risk: { code: string; model?: Fit; dv01?: number; pnl?: number }[];
  var?: [Fit | null, Fit | null];
  coin?: { score: number; p: number };
  flags: number;
};
export const heat = (v: number | null, k = 1) => ({
  background:
    v == null
      ? "transparent"
      : "rgba(" +
        (v > 0 ? "0,150,122" : "215,90,40") +
        "," +
        Math.min(0.7, Math.abs(v) * k * 0.45) +
        ")",
});
export function EtfStudy({
  obj,
  m,
  codes,
}: {
  obj: Directory;
  m?: Market;
  codes: string[];
}) {
  const code = codes[0];
  const [factor, pick] = useState("G30"),
    [method, methodSet] = useState("Pearson"),
    [rate, changeRate] = useState("G30");
  const [start, a] = useState(""),
    [end, b] = useState("");
  const [p, set] = useState({
    window: 120,
    rolling: 30,
    lag: 1,
    shock: 25,
    spread: 20,
  });
  const [amount, change] = useState<Record<string, number>>({});
  const compare = codes.includes(factor) || factors[factor] ? factor : "G30";
  const holdings = Object.fromEntries(
    codes.map((c) => [c, amount[c] ?? (c === code ? 100000 : 0)]),
  );
  const { value: r, error } = useAnalysis<Study>("etf/study", {
    versions: versions(obj, codes),
    snapshot: m?.id,
    code,
    factor: compare,
    method,
    rate,
    holdings,
    ...p,
    start: start || null,
    end: end || null,
  });
  const field = (k: keyof typeof p, title: string) => (
    <Field title={title} value={p[k]} onChange={(v) => set({ ...p, [k]: v })} />
  );
  const label = (k: string) => factors[k] ?? k;
  const complete = r?.risk.every((row) => row.model || !holdings[row.code]);
  const total = Object.values(holdings).reduce((s, v) => s + v, 0);
  const dv = r?.risk.reduce((s, x) => s + (x.dv01 ?? 0), 0) ?? 0;
  const pnl = r?.risk.reduce((s, x) => s + (x.pnl ?? 0), 0) ?? 0;
  return (
    <div className="stack">
      <Panel
        title={code + " · 相关性研究"}
        actions={
          <>
            <Tabs
              options={["Pearson", "Spearman"]}
              value={method}
              onChange={methodSet}
            />
            {r && (
              <Export
                onClick={() =>
                  download(code + "-" + compare, [
                    [
                      "日期",
                      compare + " bp",
                      code + " bp",
                      "因子滞后 " + p.lag + " 期 bp",
                    ],
                    ...r.points,
                  ])
                }
              />
            )}
          </>
        }
      >
        <div className="et-fields">
          <label>
            对比因子
            <select value={compare} onChange={(e) => pick(e.target.value)}>
              {factorOptions()}
              {codes.map((c) => (
                <option value={c} key={c}>
                  {c} · {obj.catalog[c].name}
                </option>
              ))}
            </select>
          </label>
          {field("window", "交易日窗口")}
          {field("lag", "滞后期数")}
          {field("rolling", "滚动窗口")}
          <DateBox title="起日" value={start} change={a} />
          <DateBox title="止日" value={end} change={b} />
        </div>
        <p>
          ETF
          使用含息日收益，利率和利差使用交易日变化。两个散点图取相同的完整样本，悬停查看日期。企业债利差仅为市场代理。
        </p>
        {error && <div className="warning">{error}</div>}
      </Panel>
      {r && (
        <>
          <Metrics
            items={[
              ["共同样本", r.points.length],
              ["同日相关", fmt(r.now, 3)],
              ["滞后相关", fmt(r.lag, 3)],
              ["同日斜率 · bp / bp", fmt(r.linear?.beta[0], 3)],
            ]}
          />
          <Panel
            title={r.dates[0] + " — " + r.dates.at(-1) + " · " + label(compare)}
            actions={
              <span className="muted">
                待核记录 {r.flags} · OLS R² {fmt(r.linear?.r2, 3)}
              </span>
            }
          >
            <div className="et-duo">
              {[1, 3].map((j, i) => (
                <div key={j}>
                  <h3>
                    {i ? "前期因子" : "同日因子"}　{fmt(i ? r.lag : r.now, 3)}
                  </h3>
                  <Plot
                    height={215}
                    option={{
                      grid: {
                        left: 16,
                        top: 20,
                        bottom: 12,
                        right: 28,
                        containLabel: true,
                      },
                      xAxis: { type: "value", scale: true },
                      yAxis: { type: "value", scale: true },
                      tooltip: {
                        trigger: "item",
                        renderMode: "richText",
                        formatter: ({
                          data,
                        }: {
                          data: [number, number, string];
                        }) =>
                          data[2] +
                          "\n" +
                          compare +
                          " " +
                          fmt(data[0], 3) +
                          " bp\n" +
                          code +
                          " " +
                          fmt(data[1], 3) +
                          " bp",
                      },
                      series: [
                        {
                          type: "scatter",
                          symbolSize: 7,
                          itemStyle: {
                            color: i ? "#487bc5" : "#008875",
                            opacity: 0.6,
                          },
                          data: r.points.map((row) => [row[j], row[2], row[0]]),
                        },
                      ],
                    }}
                  />
                </div>
              ))}
            </div>
            <p>
              散点为原始变动，横轴为对比变量，纵轴为 ETF 日收益。Spearman
              只改变相关系数。同期回归用于解释风险。
            </p>
            <Timeline
              dates={r.dates}
              lines={[
                { name: method + " · " + p.rolling + "D", data: r.rolling },
              ]}
            />
          </Panel>
          <Panel
            title="组合压力测试"
            actions={<span className="muted">OLS · {rate} + AAA − G3</span>}
          >
            <div className="et-fields">
              <label>
                利率基准
                <select
                  value={rate}
                  onChange={(e) => changeRate(e.target.value)}
                >
                  {factorOptions(true)}
                </select>
              </label>
              {field("shock", "利率冲击 bp")}
              {field("spread", "利差冲击 bp")}
              {codes.map((c) => (
                <Field
                  key={c}
                  title={c + " · CNY"}
                  value={holdings[c]}
                  min={0}
                  onChange={(v) => change({ ...amount, [c]: v })}
                />
              ))}
            </div>
            <Metrics
              items={[
                ["组合市值", fmt(total)],
                [
                  "估计久期",
                  complete && total ? fmt((dv * 10000) / total) : "—",
                ],
                ["DV01 · CNY", complete ? fmt(dv) : "—"],
                ["情景盈亏 · CNY", complete ? fmt(pnl) : "—"],
              ]}
            />
            <Grid
              headers={[
                "代码",
                "样本",
                "利率 β",
                "利差 β",
                "截距 bp",
                "R²",
                "DV01",
                "情景盈亏",
              ]}
              rows={r.risk.map((x) => [
                x.code,
                x.model?.n ?? "—",
                fmt(x.model?.beta[0]),
                fmt(x.model?.beta[1]),
                fmt(x.model?.intercept, 3),
                fmt(x.model?.r2, 3),
                fmt(x.dv01),
                fmt(x.pnl),
              ])}
            />
            <p>
              利率与 AAA 利差双因子回归，DV01 按利率下行 1 bp
              计算。线性估计未计凸性，不能替代基金披露久期。缺少有效样本时不估算。
            </p>
          </Panel>
          <Panel
            title="相关性矩阵"
            actions={
              <Export
                onClick={() =>
                  download(code + "-matrix", [
                    ["", ...r.labels],
                    ...r.heat.map((row, i) => [
                      r.labels[i],
                      ...row.map(([v]) => v ?? undefined),
                    ]),
                  ])
                }
              />
            }
          >
            <Grid
              cls="et-matrix"
              headers={["", ...r.labels]}
              rows={r.heat.map((row, i) => [
                r.labels[i],
                ...row.map(([v, n], j) => (
                  <button
                    title={label(r.labels[j]) + " · n=" + n}
                    style={heat(v)}
                    onClick={() => pick(r.labels[j])}
                  >
                    {fmt(v ?? undefined, 2)}
                  </button>
                )),
              ])}
            />
            <p>每格独立剔除缺值，悬停查看样本量。点击切换对比因子。</p>
          </Panel>
          <Panel title="主成分、向量自回归与协整">
            <Grid
              headers={["PCA", "解释比例", "1Y", "3Y", "5Y", "10Y", "30Y"]}
              rows={r.pca.map((row, i) => [
                "PC" + (i + 1),
                pct(row.share),
                ...row.loadings.map((v) => fmt(v, 3)),
              ])}
            />
            <p>
              国债曲线日变动的主成分载荷。VAR(1) 仅使用连续配对，至少 40
              条观测。
            </p>
            <Grid
              headers={[
                "VAR(1)",
                compare + " (t−1)",
                code + " (t−1)",
                "截距 bp",
                "R²",
              ]}
              rows={
                r.var?.map((x, i) => [
                  i ? code : compare,
                  fmt(x?.beta[0], 3),
                  fmt(x?.beta[1], 3),
                  fmt(x?.intercept, 3),
                  fmt(x?.r2, 3),
                ]) ?? []
              }
            />
            <p>
              Engle–Granger　
              {r.coin
                ? "t = " + fmt(r.coin.score, 3) + " · p = " + fmt(r.coin.p, 4)
                : "请添加并选择另一只 ETF，至少 60 个连续样本。"}
              　对数含息指数，固定 2 阶，须另行检验单整阶数。
            </p>
          </Panel>
        </>
      )}
    </div>
  );
}
