import { useState } from "react";
import { api, Panel, fmt } from "./common";
import { Grid, useGet, type Directory } from "./EtfShared";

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
  const [rev, set] = useState(0),
    [token, show] = useState(""),
    [label, edit] = useState("Python"),
    [days, life] = useState(30),
    [error, warn] = useState(""),
    [sample, display] = useState("");
  const tokens = useGet<{ label: string; id: number; expires: number }[]>(
    base + "tokens",
    rev,
  );
  async function run(key: string, id?: number) {
    try {
      warn("");
      if (key === "tokens") {
        const r = await api<{ token: string }>(
          base + key + (id ? "/" + id : ""),
          id ? {} : { label, days },
          id ? "DELETE" : "POST",
        );
        show(r.token || "");
        set(rev + 1);
      } else {
        const data = await api(base + key);
        if (key === "openapi.json") saveJson("research-v1", data);
        else display(JSON.stringify(data, null, 2).slice(0, 1800));
      }
    } catch (e) {
      warn((e as Error).message);
    }
  }
  return (
    <div className="et stack">
      <Panel title="只读研究令牌">
        <div className="et-fields">
          <label>
            用途
            <input value={label} onChange={(e) => edit(e.target.value)} />
          </label>
          <label>
            有效天数
            <input
              type="number"
              min={1}
              max={365}
              value={days}
              onChange={(e) => life(+e.target.value)}
            />
          </label>
        </div>
        <button className="primary" onClick={() => run("tokens")}>
          生成令牌
        </button>
        {token && (
          <div className="strategy-info">
            令牌仅显示一次，请妥善保存。
            <input
              type="text"
              readOnly
              value={token}
              onClick={(e) => e.currentTarget.select()}
            />
            <button onClick={() => show("")}>隐藏</button>
          </div>
        )}
        {(error || tokens.error) && (
          <p className="warning">{error || tokens.error}</p>
        )}
        <Grid
          headers={["用途", "到期时间", "操作"]}
          rows={(tokens.value || []).map((t) => [
            t.label,
            new Date(t.expires * 1000).toLocaleString(),
            <button onClick={() => run("tokens", t.id)}>撤销</button>,
          ])}
        />
      </Panel>
      <Panel
        title="Research API · v1"
        actions={
          <button onClick={() => run("openapi.json")}>下载 OpenAPI</button>
        }
      >
        <p>
          外部令牌仅允许读取公共研究数据。策略运行、下单和账户访问需要站内登录。请使用
          HTTPS。
        </p>
        <code>{location.origin}/api/research/v1/</code>
        <Grid
          headers={["GET", "参数", "说明", "操作"]}
          rows={[
            ["datasets", "—", "品种、版本和快照"],
            ["bars", "code, version, start?, end?", "日线和事件"],
            ["curves", "snapshot, start?, end?", "收益率 %、利差、汇率"],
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
            "from hengchuan import ResearchClient\nlab = ResearchClient.from_env()  # HENGCHUAN_URL, HENGCHUAN_TOKEN\ndata = lab.datasets()\nv = data['quotes']['511090']['version']\nprint(lab.bars('511090', v)['rows'][-1])"}
        </pre>
      </Panel>
    </div>
  );
}
