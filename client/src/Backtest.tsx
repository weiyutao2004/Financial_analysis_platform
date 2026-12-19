import { useState } from "react";
import { ChartCandlestick, SlidersHorizontal } from "lucide-react";
import {
  Chart,
  Panel,
  Metrics,
  Field,
  Export,
  download,
  fmt,
  signed,
  tone,
  useAnalysis,
  Tabs,
} from "./common";
import { type DeskProps, kinds, Uploads } from "./Research";

const params = {
  usd: 200000,
  funding: 2.2,
  delay: 45,
  trigger: -150,
  slip: 2,
  fee: 30,
  margin: 30000,
  reserve: 65000,
};
const names = {
  usd: "美元本金 · USD",
  funding: "CNH 融资年率 %",
  delay: "延后天数 · 自然日",
  trigger: "基差触发阈值 · 点",
  slip: "单边滑点 · 点",
  fee: "每手单边费用 · CNH",
  margin: "每手保证金 · CNH",
  reserve: "保证金备付 · CNH",
};
const rules = {
  none: "不对冲",
  half: "半仓对冲",
  full: "全仓对冲",
  delay: "延后卖出",
  trigger: "基差触发",
};
type Rule = keyof typeof rules;
type Entry = {
  day: string;
  spot: number;
  exitSpot: number;
  mark: number;
  basis: number;
  usd: number;
  interest: number;
  pending: number;
  known?: string;
  rate?: number;
  cash: number;
};
type Trade = {
  action: string;
  held: number;
  fill?: number;
  change: number;
  futures: number;
  fees: number;
  pnl: number;
  need: number;
};
type Strategy = {
  rule: Rule;
  entry?: string;
  lots: number;
  records: Trade[];
  fees: number;
  pnl: number;
  futures: number;
  drawdown: number;
  capital: number;
  topup: number;
  pct: number;
  error?: string;
};
type Simulation = {
  principal: number;
  ledger: Entry[];
  strategies: Strategy[];
  gap: number;
  fund: string;
  contract: string;
  fundKind: string;
  quoteKind: string;
};
const palette = ["#5475ca", "#c18c30", "#058773", "#914bd0", "#d85b4f"];
function Results({ sim, usd }: { sim: Simulation; usd: number }) {
  const [pick, setPick] = useState<Rule>("full");
  const [series, setSeries] = useState("策略盈亏");
  const { strategies, ledger } = sim;
  const selected = strategies.find((x) => x.rule === pick)!;
  const end = ledger.at(-1)!;
  const format = sim.quoteKind === "book" ? "盘口" : "参考";
  const headers = [
    "日期",
    "即期",
    "期货标记",
    "基差点",
    "基金 USD",
    "计息参考日",
    "年化%",
    "未披露天数",
    "累计融资",
    "动作",
    "成交价",
    "空头手数",
    "当期盯市",
    "累计期货",
    "累计费用",
    "保证金资金需求",
    "净损益",
  ];
  const labels = ledger.map((r) => r.day);
  const lines =
    series === "策略盈亏"
      ? strategies.flatMap((x, i) =>
          x.error
            ? []
            : [
                {
                  name: rules[x.rule],
                  data: x.records.map((v) => v.pnl),
                  color: palette[i],
                },
              ],
        )
      : series === "期现价格"
        ? [
            { name: "即期", data: ledger.map((v) => v.spot) },
            { name: "期货", data: ledger.map((v) => v.mark) },
          ]
        : [{ name: "期货 − 即期", data: ledger.map((v) => v.basis) }];
  function exportRows() {
    download(
      [sim.contract, sim.fund, format, rules[pick], sim.fundKind].join("-"),
      [
        headers,
        ...selected.records.map((tr, i) => {
          const r = ledger[i];
          return [
            r.day,
            r.spot,
            r.mark,
            r.basis,
            r.usd,
            r.known,
            r.rate,
            r.pending,
            r.interest,
            tr.action,
            tr.fill,
            tr.held,
            tr.change,
            tr.futures,
            tr.fees,
            tr.need,
            tr.pnl,
          ];
        }),
      ],
    );
  }
  return (
    <>
      <Metrics
        items={[
          ["借入本金 · CNH", fmt(sim.principal)],
          [
            "基金收益 · USD" + (sim.fundKind === "rate" ? "（估算）" : ""),
            signed(end.usd - usd),
          ],
          ["融资成本 · CNH", fmt(end.interest)],
          ["期末基差 · 点", signed(end.basis, 1)],
        ]}
      />
      {end.pending > 0 && (
        <div className="warning">
          期末有 {end.pending} 天收益尚未披露，未计入净损益。
        </div>
      )}
      <Panel
        title="历史回测 · USD/CNH"
        actions={
          <Tabs
            options={["策略盈亏", "期现价格", "基差"]}
            value={series}
            onChange={setSeries}
          />
        }
      >
        <Chart
          labels={labels}
          lines={lines}
          decimals={series === "期现价格" ? 4 : 2}
          unit={series === "期现价格" ? "" : series === "基差" ? "点" : " CNH"}
          height={255}
        />
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "策略",
                  "卖出日",
                  "手数 / 比例",
                  "期货损益",
                  "手续费",
                  "净损益",
                  "期间收益率",
                  "最大回撤额",
                  "峰值资金需求",
                  "需追加",
                ].map((x) => (
                  <th key={x}>{x}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {strategies.map((r, i) => (
                <tr
                  key={r.rule}
                  className={pick === r.rule ? "marked" : ""}
                  onClick={() => setPick(r.rule)}
                  style={{ cursor: "pointer" }}
                >
                  <td>
                    <button className="text" style={{ color: palette[i] }}>
                      {rules[r.rule]}
                    </button>
                  </td>
                  {r.error ? (
                    <td colSpan={9} className="up">
                      {r.error}
                    </td>
                  ) : (
                    <>
                      <td>{r.entry || (i ? "未成交" : "—")}</td>
                      <td>
                        {r.lots} / {fmt(((r.lots * 100000) / usd) * 100, 1)}%
                      </td>
                      <td>{signed(r.futures)}</td>
                      <td>{fmt(r.fees)}</td>
                      <td className={tone(r.pnl)}>{signed(r.pnl)}</td>
                      <td className={tone(r.pct)}>{signed(r.pct, 3)}%</td>
                      <td>{fmt(r.drawdown)}</td>
                      <td>{fmt(r.capital)}</td>
                      <td className={r.topup ? "up" : ""}>{fmt(r.topup)}</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          表内金额为
          CNH，收益率按期初借款本金计算。假定可随时补足保证金，未模拟强平和保证金融资成本。区间含{" "}
          {ledger.length} 个观测日，最大间隔 {sim.gap}{" "}
          个自然日。点击策略查看明细。
        </p>
      </Panel>
      <Panel
        title={rules[pick] + " · 逐期账本"}
        actions={!selected.error && <Export onClick={exportRows} />}
      >
        {selected.error ? (
          <p className="up">{selected.error}</p>
        ) : (
          <>
            <div className="scroll flows">
              <table>
                <thead>
                  <tr>
                    {headers.map((h) => (
                      <th key={h}>{h}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {selected.records.map((tr, i) => {
                    const r = ledger[i];
                    return (
                      <tr key={r.day} className={tr.action ? "marked" : ""}>
                        <td>{r.day}</td>
                        <td>{fmt(r.spot, 4)}</td>
                        <td>{fmt(r.mark, 4)}</td>
                        <td>{fmt(r.basis, 1)}</td>
                        <td>{fmt(r.usd)}</td>
                        <td>{r.known ?? "—"}</td>
                        <td>{fmt(r.rate, 3)}</td>
                        <td>{r.pending}</td>
                        <td>{fmt(r.interest)}</td>
                        <td>{tr.action || "—"}</td>
                        <td>{fmt(tr.fill, 4)}</td>
                        <td>{tr.held}</td>
                        <td>{signed(tr.change)}</td>
                        <td>{signed(tr.futures)}</td>
                        <td>{fmt(tr.fees)}</td>
                        <td>{fmt(tr.need)}</td>
                        <td>{signed(tr.pnl)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <p>
              期末对账　基金折回 {fmt(end.usd * end.exitSpot)} − 本息{" "}
              {fmt(sim.principal + end.interest)} + 期货损益 (
              {signed(selected.futures)}) − 手续费 {fmt(selected.fees)} ={" "}
              {fmt(selected.pnl)} CNH
            </p>
          </>
        )}
      </Panel>
    </>
  );
}

export function Backtest(
  props: DeskProps & { showContract: (s: string) => void },
) {
  const { m, session, fund, choose } = props;
  const contracts = { ...m.research?.contracts, ...session.extra.contracts };
  const funds = { ...m.research?.funds, ...session.extra.funds };
  const available = Object.keys(funds).filter(
    (k) => funds[k].currency === "USD",
  );
  const selected = available.includes(fund)
    ? fund
    : available.includes("VMFXX")
      ? "VMFXX"
      : available[0];
  const [input, setInput] = useState(params);
  const [symbol, setSymbol] = useState("");
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const codes = Object.keys(contracts).sort().reverse();
  const preferred =
    Object.keys(session.extra.contracts)[0] ||
    (contracts["SGX-202404"] ? "SGX-202404" : codes[0]);
  const contract = contracts[symbol] ? symbol : preferred;
  const rows = contracts[contract] ?? [];
  const from = rows.some((q) => q.day === start) ? start : rows[0]?.day;
  const until = rows.some((q) => q.day === end) ? end : rows.at(-1)?.day;
  const ready = !!(contract && selected);
  const file = contract?.startsWith("FILE-");
  const custom = selected?.startsWith("FILE-");
  const { value, error } = useAnalysis<Simulation>(
    "backtest?snapshot=" + m.id,
    ready
      ? {
          ...input,
          start: from,
          end: until,
          contract,
          fund: selected,
          income: custom ? session.files.income : undefined,
          quotes: file ? session.files.quotes : undefined,
        }
      : null,
  );
  function restore() {
    setStart("");
    setEnd("");
    setSymbol("");
    setInput(params);
  }
  return (
    <>
      <Panel
        title={
          <>
            <SlidersHorizontal size={17} />
            USD/CNH · 卖出美元期货
          </>
        }
        actions={
          <>
            <button onClick={restore}>重置参数</button>
            {contract && !file && (
              <button onClick={() => props.showContract(contract)}>
                <ChartCandlestick size={16} />
                合约 K 线
              </button>
            )}
          </>
        }
      >
        <div className="fields carry">
          <label>
            美元货币基金
            <select
              value={selected || ""}
              onChange={(e) => choose(e.target.value)}
            >
              {available.map((k) => (
                <option key={k} value={k}>
                  {k} · {funds[k].name}
                </option>
              ))}
            </select>
          </label>
          <label>
            合约月份
            <select
              value={contract || ""}
              onChange={(e) => {
                setSymbol(e.target.value);
                setStart("");
                setEnd("");
              }}
            >
              {codes.map((k) => (
                <option key={k} value={k}>
                  {k} · {contracts[k].length} 期
                </option>
              ))}
            </select>
          </label>
          <label>
            建仓日
            <select
              value={from || ""}
              onChange={(e) => setStart(e.target.value)}
            >
              {rows.map((q) => (
                <option key={q.day}>{q.day}</option>
              ))}
            </select>
          </label>
          <label>
            平仓日
            <select
              value={until || ""}
              onChange={(e) => setEnd(e.target.value)}
            >
              {rows.map((q) => (
                <option key={q.day}>{q.day}</option>
              ))}
            </select>
          </label>
          {(Object.keys(input) as (keyof typeof params)[]).map((k) => (
            <Field
              key={k}
              title={names[k]}
              value={input[k]}
              onChange={(n) => setInput({ ...input, [k]: n })}
            />
          ))}
        </div>
        {ready && (
          <div className="source-note">
            <span className={"tag " + (!file ? "warn" : "")}>
              {file
                ? "导入买卖盘 · " + rows[0].expiry + " 最后交易"
                : "SGX 历史参考价"}
            </span>
            <span
              className={
                "tag " + (funds[selected].kind === "rate" ? "warn" : "neutral")
              }
            >
              {kinds[funds[selected].kind]}
            </span>
            {file
              ? "卖出取买一，平仓取卖一，挂单量不足不成交。"
              : "原档案 23:00 标记用于估值和模拟成交，缺少真实盘口与结算价。即期抽查跨源最大差 61.98 bp。"}
            {funds[selected].kind === "rate"
              ? "以每个计息日起点至少两天前的七日年化估算，非实际分红。"
              : funds[selected].kind === "nav"
                ? "按导入总回报指数计算，起止日均需有值。"
                : custom
                  ? "按披露日计入已公布收入。"
                  : "按 ETF 复权收盘估算，跨市场时间可能不同步。"}
          </div>
        )}
        <details className="explain">
          <summary>执行规则、成本与数据限制</summary>
          <p>
            每手 10
            万美元，按本金向下取整。半仓和全仓在建仓日卖出，延后策略从指定天数后首个观测日尝试。基差为期货标记价减即期中间价，上一期基差达到阈值才在下一期卖出。无足够买盘时在后续符合条件的日期重试，末日只平仓。单月合约不跨月拼接。
          </p>
          <p>
            每点 0.0001，现货和期货每次交易均承受不利滑点。借入 CNH 按 ACT/365
            单利，估算货基按自然日复利，基金申赎和到账时间简化为同日。期货逐日盯市，保证金与费用独立备付。历史年化可能事后修订，未核实实际披露时点，结果仅供研究。
          </p>
        </details>
      </Panel>
      <div className="toolbar file-row">
        <Uploads {...props} type="income" />
        <Uploads
          {...props}
          type="quotes"
          update={(s) => {
            props.update(s);
            setSymbol("");
            setStart("");
            setEnd("");
          }}
        />
      </div>
      {(file || custom) && (
        <small>
          使用导入文件，来源未经独立核验。模板为虚构算例，页面重新加载后清除。每个文件限一只基金或一个合约。
        </small>
      )}
      {!ready ? (
        <div className="empty">
          <h2>请选择美元基金和分月合约</h2>
          <p>可刷新行情，或分别导入基金收益与期现报价。模板仅供演练。</p>
        </div>
      ) : error ? (
        <div className="warning" role="alert">
          {error}
        </div>
      ) : value ? (
        <Results sim={value} usd={input.usd} />
      ) : (
        <p>正在逐期计算…</p>
      )}
    </>
  );
}
