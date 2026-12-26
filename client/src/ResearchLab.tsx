import { useState } from "react";
import { api, Panel, fmt } from "./common";
import { Grid, type Directory } from "./EtfShared";

export const base = "research/v1/";
export type Data = Directory & {
  snapshots: { id: number; asof: string }[];
  extended: Record<string, { created: string }>;
};
type Params = Record<string, number>;
export const costs = {
  capital: 100000,
  commission: 1,
  minimum: 0,
  slippage: 2,
  spreadCost: 1,
  lot: 100,
  participation: 1,
};
export const costNames = {
  capital: "初始资金 CNY",
  commission: "佣金 bp",
  minimum: "最低佣金 CNY",
  slippage: "单边滑点 bp",
  spreadCost: "买卖价差 bp",
  lot: "每手份额",
  participation: "前日成交量上限 %",
};
export type Order = {
  d: string;
  signal: string;
  code: string;
  qty: number;
  open: number;
  price: number;
  fee: number;
  impact: number;
};
export const defaults = (obj: Data) => {
  const all = Object.keys(obj.quotes);
  const symbol = all.includes("511090") ? "511090" : all[0],
    benchmark =
      all.includes("511360") && symbol !== "511360"
        ? "511360"
        : all.find((c) => c !== symbol)!;
  return { symbol, benchmark };
};
export function Numbers({
  values,
  labels,
  edit,
}: {
  values: Params;
  labels: Record<string, string>;
  edit: (p: Params) => void;
}) {
  const fields = Object.fromEntries(
    Object.entries(values).filter(
      (entry): entry is [string, number] => typeof entry[1] === "number",
    ),
  );
  return (
    <div className="et-fields">
      {Object.entries(labels).map(([k, label]) => (
        <label key={k}>
          {label}
          <input
            type="number"
            step="any"
            value={Number.isFinite(fields[k]) ? fields[k] : ""}
            onChange={(e) => edit({ [k]: e.target.valueAsNumber })}
          />
        </label>
      ))}
    </div>
  );
}
export function periods(obj: Data, s: string, b: string, portion = 0.55) {
  const q = obj.quotes,
    lo = [q[s].first, q[b].first].sort()[1],
    hi = [q[s].last, q[b].last].sort()[0];
  const date = (r: number, offset = 0) =>
    new Date(
      Date.parse(lo) +
        Math.floor(
          (r * (Date.parse(hi) - Date.parse(lo))) / 86400000 + offset,
        ) *
          86400000,
    )
      .toISOString()
      .slice(0, 10);
  return {
    train: { start: lo, end: date(portion) },
    validation: { start: date(portion, 1), end: date((1 + portion) / 2) },
    test: { start: date((1 + portion) / 2, 1), end: hi },
  };
}
export function saveJson(file: string, data: unknown) {
  const url = URL.createObjectURL(
    new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = file + ".json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
export function Trades({ rows }: { rows: Order[] }) {
  return (
    <Grid
      headers={[
        "信号日",
        "成交日",
        "代码",
        "成交份额",
        "开盘价",
        "成交价",
        "佣金",
        "滑点及价差",
      ]}
      rows={rows
        .slice()
        .reverse()
        .map((o) => [
          o.signal,
          o.d,
          o.code,
          fmt(o.qty),
          fmt(o.open, 4),
          fmt(o.price, 5),
          fmt(o.fee),
          fmt(o.impact),
        ])}
    />
  );
}
export function ResearchDocs() {
  const [error, warn] = useState(""),
    [sample, display] = useState("");
  async function run(key: string) {
    try {
      warn("");
      const data = await api(base + key);
      if (key === "openapi.json") saveJson("research-v1", data);
      else display(JSON.stringify(data, null, 2).slice(0, 1800));
    } catch (e) {
      warn((e as Error).message);
    }
  }
  return (
    <div className="et stack">
      {error && <p className="warning">{error}</p>}
      <Panel
        title="Research API · v1"
        actions={
          <button onClick={() => run("openapi.json")}>下载 OpenAPI</button>
        }
      >
        <p>
          三类令牌均在「策略研究 →
          令牌管理」申请。研究数据令牌只读公共行情。请使用 HTTPS。
        </p>
        <code>{location.origin}/api/research/v1/</code>
        <Grid
          headers={["GET", "参数", "说明", "操作"]}
          rows={[
            ["datasets", "—", "品种、版本和快照"],
            ["bars", "code, version, start?, end?", "日线和事件"],
            [
              "curves",
              "snapshot, start?, end?",
              "收益率 %、利差、汇率、中美利率与信用债",
            ],
            [
              "snapshot",
              "symbol, benchmark, version, benchmark_version, snapshot?, ident?",
              "统一回测快照",
            ],
            ["archive", "code, start?, end?", "研究档案"],
            ["factors", "—", "因子字典"],
          ].map(([key, param, title]) => [
            key,
            param,
            title,
            param === "—" ? (
              <button onClick={() => run(key)}>试调</button>
            ) : (
              "—"
            ),
          ])}
        />
        <pre style={{ overflow: "auto" }}>
          {sample ||
            "from hengchuan import ResearchClient\nlab = ResearchClient.from_env()  # HENGCHUAN_URL, HENGCHUAN_TOKEN\ndata = lab.datasets()\nv = data['quotes']['511090']['version']\nprint(lab.bars('511090', v)['rows'][-1])\nif data['snapshots']:\n    rates = lab.curves(data['snapshots'][0]['id'])['rates']\n    print(rates['catalog'])\n    print(rates['series'].get('US_CN_10Y_BP', {}))"}
        </pre>
      </Panel>
    </div>
  );
}
