import { useState } from "react";
import {
  Chart,
  Metrics,
  Panel,
  Field,
  Export,
  fmt,
  tone,
  signed,
  download,
  useAnalysis,
  type Market,
} from "./common";
type Period = { move: number; returns: number[]; start: string; end: string };
type Scenario = { move: number; end: number; returns: number[] };
type Result = {
  breakeven: number;
  buffer: number;
  profit: number;
  scenarios: Scenario[];
  periods: Period[];
  winRate: number;
};
const defaults = {
  spot: 7.2,
  forward: 7.158,
  asset: 1.1,
  funding: 0.5,
  cost: 10,
  move: -2,
  principal: 1000000,
};
const labels = {
  spot: "期初 USD/CNH",
  forward: "三个月远期",
  asset: "美元债持有回报 %",
  funding: "离岸融资成本 %",
  cost: "其他成本 bp",
  move: "美元变动 %",
  principal: "离岸人民币本金",
};
const hedges = ["未对冲", "对冲 50%", "对冲 100%"];
export function Carry({ m }: { m: Market }) {
  const [inputs, set] = useState(defaults);
  const { value: r, error } = useAnalysis<Result>(
    "carry?snapshot=" + m.id,
    inputs,
  );
  const fx = m.reports.fx.last;
  return (
    <>
      <Panel
        title="美元短债 · 三个月套息"
        actions={
          <>
            {fx && (
              <button
                onClick={() => set({ ...inputs, spot: m.series.fx[fx][0] })}
              >
                带入 {fx} 即期
              </button>
            )}
            <button onClick={() => set(defaults)}>恢复算例</button>
          </>
        }
      >
        <div className="fields carry">
          {(Object.keys(defaults) as (keyof typeof defaults)[]).map((k) => (
            <Field
              key={k}
              title={labels[k]}
              value={inputs[k]}
              onChange={(n) => set({ ...inputs, [k]: n })}
            />
          ))}
        </div>
        <p>
          假设借入离岸人民币，按期初汇率买入美元短债并持有到期。回报及融资成本均为三个月期间值。远期是情景假设，按已知到期金额对冲。带入即期后需单独确认远期。
        </p>
        {error && <p className="up">{error}</p>}
      </Panel>
      {r && (
        <>
          <Metrics
            items={[
              [
                "未对冲净损益率",
                <span className={tone(r.profit)}>
                  {signed((r.profit / inputs.principal) * 100, 3)}%
                </span>,
              ],
              ["保本汇率", fmt(r.breakeven, 4)],
              ["保本变动", signed(r.buffer, 3) + "%"],
              ["净损益 · CNH", signed(r.profit)],
            ]}
          />
          <Panel
            title="汇率情景分析"
            actions={
              <Export
                onClick={() =>
                  download("套息情景", [
                    ["变动%", "到期汇率", ...hedges],
                    ...r.scenarios.map((s) => [s.move, s.end, ...s.returns]),
                  ])
                }
              />
            }
          >
            <table>
              <thead>
                <tr>
                  <th>美元变动</th>
                  <th>到期汇率</th>
                  {hedges.map((h) => (
                    <th key={h}>{h}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {r.scenarios.map((s) => (
                  <tr
                    key={s.move}
                    className={s.move === inputs.move ? "marked" : ""}
                  >
                    <td>{signed(s.move)}%</td>
                    <td>{fmt(s.end, 4)}</td>
                    {s.returns.map((x, i) => (
                      <td className={tone(x)} key={i}>
                        {signed(x, 3)}%
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </Panel>
          <Panel
            title="历史汇率回放"
            actions={
              <Export
                onClick={() =>
                  download("汇率回放", [
                    ["起始", "结束", "美元变动%", ...hedges],
                    ...r.periods.map((p) => [
                      p.start,
                      p.end,
                      p.move,
                      ...p.returns,
                    ]),
                  ])
                }
              />
            }
          >
            <p>
              每月最后一个工作日（周一至周五）观察，滚动三个月，共{" "}
              {r.periods.length}{" "}
              个重叠窗口。固定债券回报、融资成本和远期兑即期比率，只回放历史汇率。未对冲正收益占比{" "}
              {fmt(r.winRate, 1)}%。
            </p>
            {r.periods.length > 0 && (
              <Chart
                labels={r.periods.map((p) => p.end)}
                lines={hedges.map((name, i) => ({
                  name,
                  data: r.periods.map((p) => p.returns[i]),
                }))}
                unit="%"
                height={203}
              />
            )}
          </Panel>
        </>
      )}
    </>
  );
}
