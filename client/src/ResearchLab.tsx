import { useState, useEffect } from "react";
import {
  api,
  Panel,
  Metrics,
  fmt,
  Export,
  download,
  useAnalysis,
} from "./common";
import {
  DateBox,
  Timeline,
  Grid,
  pct,
  productOptions,
  useGet,
  versions,
  type Directory,
} from "./EtfShared";
import { tr } from "./i18n";

export const labPages = ["数据与因子", "模型实验", "实验记录", "研究 API"];
export const base = "research/v1/";
export type Data = Directory & {
  snapshots: { id: number; asof: string }[];
  extended: Record<string, { created: string }>;
};
type Factor = {
  id: string;
  name: string;
  unit: string;
  group: string;
  description: string;
  window: number;
  delay: number;
  adjustable: boolean;
};
type Feature = { key: string; window: number; lag: number };
type Span = { start: string; end: string };
type Params = Record<string, number>;
const splits = ["train", "validation", "test"] as const;
const names = ["训练集", "验证集", "测试集"];
const params = {
  horizon: 5,
  frequency: 5,
  alpha: 1,
  depth: 3,
  trees: 60,
  seed: 42,
  threshold: 0,
  allocation: 80,
  width: 120,
  embargo: 0,
};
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
type Config = typeof costs &
  typeof params &
  Record<(typeof splits)[number], Span> & {
    name: string;
    versions: Params;
    snapshot: number | null;
    symbol: string;
    benchmark: string;
    factors: Feature[];
    archive: boolean;
    target: string;
    mode: string;
    grid: boolean;
    models: string[];
  };
type Counts = {
  valid: number;
  days: number;
  boundary: number;
  missing: number;
  events: number;
  proxy: number;
  distinct: number;
};
type Preview = {
  counts: Record<(typeof splits)[number], Counts>;
  ready: boolean;
};
type Candidate = {
  spec: { model: string; depth: number; alpha: number };
  score: Params & { calibration?: Params[] };
  gain: number;
  dd: number;
};
type Portfolio = {
  stats?: Params;
  blocked?: string;
  equity: number[];
  cost: number;
  turnover: number;
  orders: Order[];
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
type Result = Candidate & {
  predictions: {
    d: string;
    prediction: number | null;
    actual: number | null;
    exit: string;
  }[];
  fit: {
    trainHash: string;
    sklearn: string;
    lightgbm?: string;
    n: number;
    center: number[];
    scale: number[];
    weights: number[];
    first: string;
    mature: string;
  };
  folds: {
    start: string;
    end: string;
    n: number;
    mature: string;
    loss: number;
  }[];
  fixed: Portfolio;
  strategy: Portfolio;
  benchmark: Portfolio;
  double?: Params;
  candidates: Candidate[];
  counts: Counts;
};
export type Job = {
  id: number;
  created: string;
  config: Config;
  status: string;
  message: string;
  validation?: { model: string; gain: number };
  test?: { gain: number; dd: number };
  report?: { validation?: Result; test?: Result; overlap: number };
};
const models: Record<string, string> = {
  linear: "线性回归",
  ridge: "岭回归",
  elastic: "弹性网络",
  lasso: "Lasso",
  logistic: "逻辑回归",
  forest: "随机森林",
  lightgbm: "LightGBM",
};
const states: Record<string, string> = {
  queued: "排队中",
  training: "正在训练",
  validated: "等待锁定",
  locked: "已锁定",
  testing: "正在评估",
  complete: "已完成",
  cancelled: "已取消",
  failed: "失败",
};
const running = (s: string) =>
  ["queued", "training", "locked", "testing"].includes(s);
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
  values: Params | Config;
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
function initial(obj: Data): Config {
  const { symbol: s, benchmark: b } = defaults(obj);
  return {
    symbol: s,
    benchmark: b,
    name: "ETF · 01",
    versions: versions(obj, [s, b]),
    snapshot: obj.snapshots[0]?.id ?? null,
    archive: false,
    factors: [
      { key: "momentum", window: 20, lag: 0 },
      { key: "vol", window: 20, lag: 0 },
      ...(obj.snapshots.length ? [{ key: "G30_d", window: 5, lag: 1 }] : []),
    ],
    target: "excess",
    mode: "fixed",
    grid: false,
    models: ["ridge"],
    ...periods(obj, s, b),
    ...params,
    ...costs,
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
type Launchers = {
  deploy: (job: Job) => void;
  template: (cfg: Config) => void;
};
export function ResearchLab({
  deploy,
  template,
  page,
  go,
}: {
  page: string;
  go: (p: string) => void;
} & Launchers) {
  const [rev, refresh] = useState(0);
  const obj = useGet<Data>(base + "datasets", rev),
    list = useGet<Factor[]>(base + "factors");
  const [cfg, set] = useState<Config>(),
    [selected, select] = useState(0);
  const edit = (p: Partial<Config>) => set({ ...cfg!, ...p });
  useEffect(() => {
    if (obj.value && Object.keys(obj.value.quotes).length >= 2 && !cfg)
      set(initial(obj.value));
  }, [obj.value]);
  if (page === labPages[3]) return <ResearchDocs />;
  if (page === labPages[2])
    return (
      <History
        deploy={deploy}
        template={template}
        selected={selected}
        select={select}
        load={(p) => {
          set(p);
          go(labPages[1]);
        }}
      />
    );
  if (!obj.value || !list.value)
    return <p>{obj.error || list.error || "正在读取数据…"}</p>;
  if (!cfg)
    return (
      <div className="strategy-info">
        请管理员先在 ETF 数据维护中下载至少两只 ETF 的日线。
      </div>
    );
  const o = obj.value,
    s = cfg.symbol,
    b = cfg.benchmark;
  const pair = (symbol: string, benchmark: string) => {
    if (symbol !== benchmark)
      edit({
        symbol,
        benchmark,
        archive: false,
        versions: versions(o, [symbol, benchmark]),
        ...periods(o, symbol, benchmark),
      });
  };
  return (
    <div className="et stack">
      <Panel
        title="研究数据集"
        actions={
          <>
            <span className="muted">
              {s} v{cfg.versions[s]}　{b} v{cfg.versions[b]}
            </span>
            <button
              onClick={() => {
                set(undefined);
                refresh(rev + 1);
              }}
            >
              重置并刷新
            </button>
          </>
        }
      >
        <div className="et-fields">
          <label>
            目标 ETF
            <select
              value={s}
              onChange={(e) =>
                pair(e.target.value, e.target.value === b ? s : b)
              }
            >
              {productOptions(o)}
            </select>
          </label>
          <label>
            基准 ETF
            <select
              value={b}
              onChange={(e) =>
                pair(e.target.value === s ? b : s, e.target.value)
              }
            >
              {productOptions(o)}
            </select>
          </label>
          <label>
            利率快照
            <select
              value={cfg.snapshot ?? ""}
              onChange={(e) => edit({ snapshot: +e.target.value || null })}
            >
              <option value="">无</option>
              {o.snapshots.map((v) => (
                <option key={v.id} value={v.id}>
                  #{v.id} · {v.asof.slice(0, 10)}
                </option>
              ))}
            </select>
          </label>
          <label className="et-check" title="管理员需先导入两个品种的长期档案">
            <input
              type="checkbox"
              checked={cfg.archive}
              disabled={!o.extended[s] || !o.extended[b]}
              onChange={(e) =>
                edit({
                  archive: e.target.checked,
                  train: {
                    ...cfg.train,
                    start: e.target.checked
                      ? [o.catalog[s].listed, o.catalog[b].listed].sort()[1]
                      : periods(o, s, b).train.start,
                  },
                })
              }
            />
            长期复权档案仅供训练
          </label>
        </div>
        <div className="muted">
          {[s, b].map((c) => (
            <span key={c} style={{ marginRight: 14 }}>
              {c}　{o.quotes[c]?.first} — {o.quotes[c]?.last}　
              {o.quotes[c]?.source}　
            </span>
          ))}{" "}
          · 历史导入按滞后假设处理，无法还原全部历史修订。
        </div>
      </Panel>
      {page === labPages[0] ? (
        <Factors
          cfg={cfg}
          catalog={list.value}
          edit={edit}
          next={() => go(labPages[1])}
        />
      ) : (
        <Train
          cfg={cfg}
          edit={edit}
          obj={o}
          go={go}
          done={(id) => {
            select(id);
            go(labPages[2]);
          }}
        />
      )}
    </div>
  );
}
type Props = { cfg: Config; edit: (p: Partial<Config>) => void };
function Factors({
  cfg,
  catalog,
  edit,
  next,
}: Props & { catalog: Factor[]; next: () => void }) {
  const [group, choose] = useState("价格"),
    [index, focus] = useState(0);
  const { symbol, benchmark, versions, snapshot, archive, factors } = cfg;
  const data = useAnalysis<{
    fields: string[];
    rows: { d: string; values: (number | null)[]; proxy: boolean }[];
  }>(
    base + "features",
    factors.length
      ? { symbol, benchmark, versions, snapshot, archive, factors }
      : null,
  );
  const rows = data.value?.rows || [],
    ix = Math.min(index, factors.length - 1);
  const def = (key: string) => catalog.find((c) => c.id === key)!;
  const update = (i: number, part: Partial<Feature>) =>
    edit({ factors: factors.map((v, j) => (i === j ? { ...v, ...part } : v)) });
  return (
    <>
      <Panel
        title="因子库"
        actions={
          <>
            <span className="et-count">{factors.length} / 20</span>
            <button className="primary" disabled={!data.value} onClick={next}>
              配置模型 →
            </button>
          </>
        }
      >
        <div className="et-row">
          {Array.from(new Set(catalog.map((c) => c.group))).map((g) => (
            <button
              className={g === group ? "et-active" : ""}
              key={g}
              onClick={() => choose(g)}
            >
              {g}
            </button>
          ))}
        </div>
        <div className="et-row">
          {catalog
            .filter((c) => c.group === group)
            .map((c) => (
              <button
                key={c.id}
                title={c.description}
                disabled={factors.length >= 20}
                onClick={() => {
                  edit({
                    factors: [
                      ...factors,
                      { key: c.id, window: c.window, lag: c.delay },
                    ],
                  });
                  focus(factors.length);
                }}
              >
                ＋ {c.name}
              </button>
            ))}
        </div>
        <Grid
          headers={[
            "已选因子",
            "窗口 · 交易日",
            "滞后 · 交易日",
            "单位",
            "有效 / 总数",
            "计算方法",
            "操作",
          ]}
          rows={factors.map((f, i) => {
            const c = def(f.key);
            return [
              <button
                className={ix === i ? "et-active" : ""}
                onClick={() => focus(i)}
              >
                {c.name}
              </button>,
              <input
                style={{ width: 84 }}
                aria-label="窗口"
                type="number"
                min={1}
                max={250}
                disabled={!c.adjustable}
                value={f.window}
                onChange={(e) => update(i, { window: +e.target.value })}
              />,
              <input
                style={{ width: 80 }}
                aria-label="滞后"
                type="number"
                min={c.delay}
                max={60}
                value={f.lag}
                onChange={(e) => update(i, { lag: +e.target.value })}
              />,
              c.unit,
              rows.filter((r) => r.values[i] != null).length +
                " / " +
                rows.length,
              c.description,
              <button
                onClick={() =>
                  edit({ factors: factors.filter((_, j) => i !== j) })
                }
              >
                移除
              </button>,
            ];
          })}
        />
        <p className="muted">
          点击已选因子查看历史。缺失值保留空白，不向前或向后填补。净值、份额、披露和跨市场数据至少滞后一个交易日。
        </p>
        {data.error && <p className="warning">{data.error}</p>}
      </Panel>
      {data.value && (
        <Panel
          title="逐日因子"
          actions={
            <Export
              onClick={() =>
                download("features", [
                  ["date", "archive", ...data.value!.fields],
                  ...rows.map((r) => [
                    r.d,
                    +r.proxy,
                    ...r.values.map((v) => v ?? undefined),
                  ]),
                ])
              }
            />
          }
        >
          <Timeline
            dates={rows.map((r) => r.d)}
            lines={[
              {
                name: data.value.fields[ix] + " · " + def(factors[ix].key).unit,
                data: rows.map((r) => r.values[ix]),
              },
            ]}
          />
          <details>
            <summary>查看逐日数值</summary>
            <Grid
              headers={["日期", "数据类型", ...data.value.fields]}
              rows={rows
                .slice()
                .reverse()
                .map((r) => [
                  r.d,
                  r.proxy ? "研究档案" : "ETF 日线",
                  ...r.values.map((x) => fmt(x ?? undefined, 5)),
                ])}
            />
          </details>
        </Panel>
      )}
    </>
  );
}
function Train({
  cfg,
  edit,
  obj,
  go,
  done,
}: Props & { obj: Data; go: (p: string) => void; done: (id: number) => void }) {
  const preview = useAnalysis<Preview>(base + "experiments/preview", cfg);
  const [error, msg] = useState(""),
    [busy, set] = useState(false);
  const binary = ["up", "outperform"].includes(cfg.target);
  async function run() {
    set(true);
    msg("");
    try {
      done((await api<{ id: number }>(base + "experiments", cfg)).id);
    } catch (e) {
      msg((e as Error).message);
    } finally {
      set(false);
    }
  }
  return (
    <>
      <Panel
        title="预测目标与模型"
        actions={<button onClick={() => go(labPages[0])}>编辑因子</button>}
      >
        <div className="et-row">
          {cfg.factors.map((f, i) => (
            <span className="et-count" key={i}>
              {f.key} ({f.window}, −{f.lag})
            </span>
          ))}
        </div>
        <div className="et-fields">
          <label>
            实验名称
            <input
              value={cfg.name}
              maxLength={60}
              onChange={(e) => edit({ name: e.target.value })}
            />
          </label>
          <label>
            预测目标
            <select
              value={cfg.target}
              onChange={(e) => {
                const target = e.target.value,
                  c = ["up", "outperform"].includes(target);
                edit({
                  target,
                  models: [c ? "logistic" : "ridge"],
                  threshold: c ? 0.5 : target === "drawdown" ? -0.01 : 0,
                });
              }}
            >
              {Object.entries({
                excess: "超额收益",
                return: "含息收益",
                outperform: "跑赢概率",
                up: "上涨概率",
                drawdown: "持有期最大回撤",
              }).map(([k, n]) => (
                <option key={k} value={k}>
                  {n}
                </option>
              ))}
            </select>
          </label>
          <label>
            预测期 · 交易日
            <select
              value={cfg.horizon}
              onChange={(e) => edit({ horizon: +e.target.value })}
            >
              {[1, 5, 10, 20].map((n) => (
                <option key={n}>{n}</option>
              ))}
            </select>
          </label>
          <label>
            训练方式
            <select
              value={cfg.mode}
              onChange={(e) => edit({ mode: e.target.value })}
            >
              <option value="fixed">固定切分</option>
              <option value="expanding">扩展窗口</option>
              <option value="rolling">滚动窗口</option>
            </select>
          </label>
        </div>
        <div className="et-row">
          {Object.entries(models)
            .filter(
              ([k]) =>
                ["forest", "lightgbm"].includes(k) ||
                (k === "logistic") === binary,
            )
            .map(([k, n]) => (
              <label key={k} className="et-check">
                <input
                  type="checkbox"
                  checked={cfg.models.includes(k)}
                  onChange={(e) =>
                    edit({
                      models: e.target.checked
                        ? [...cfg.models, k]
                        : cfg.models.filter((m) => m !== k),
                    })
                  }
                />
                {n}
              </label>
            ))}
          <label className="et-check">
            <input
              type="checkbox"
              checked={cfg.grid}
              onChange={(e) => edit({ grid: e.target.checked })}
            />
            验证集参数搜索
          </label>
        </div>
        <Numbers
          values={cfg}
          edit={edit}
          labels={{
            alpha: "正则强度 α",
            trees: "树数量",
            depth: "最大深度",
            seed: "随机种子",
            ...(cfg.mode === "rolling" ? { width: "窗口样本数" } : {}),
          }}
        />
      </Panel>
      <Panel
        title="时间切分"
        actions={
          <>
            {[0.55, 0.6, 0.7].map((p) => (
              <button
                key={p}
                onClick={() => edit(periods(obj, cfg.symbol, cfg.benchmark, p))}
              >
                {pct(p, 0)} 训练
              </button>
            ))}
          </>
        }
      >
        <div className="et-fields">
          {splits.map((k, i) => (
            <div key={k}>
              <h3>{names[i]}</h3>
              <DateBox
                title="开始日期"
                value={cfg[k].start}
                change={(start) => edit({ [k]: { ...cfg[k], start } })}
              />
              <DateBox
                title="结束日期"
                value={cfg[k].end}
                change={(end) => edit({ [k]: { ...cfg[k], end } })}
              />
            </div>
          ))}
        </div>
        <Numbers
          values={cfg}
          edit={edit}
          labels={{
            embargo: "额外隔离期 · 交易日",
            frequency: "调仓间隔 · 交易日",
            threshold: "信号阈值 · 小数",
            allocation: "投资比例 %",
          }}
        />
        <div className="strategy-info">
          收盘产生信号，下个交易日开盘执行。预测值高于阈值买目标，否则持有基准，其余留作现金。滚动与扩展仅在训练段内进行，验证和测试使用冻结模型。
        </div>
        <details>
          <summary>资金与交易成本</summary>
          <Numbers values={cfg} labels={costNames} edit={edit} />
        </details>
        {preview.value && (
          <Grid
            headers={[
              "分区",
              "交易日",
              "有效标签",
              "不重叠持有期",
              "标签越界",
              "缺失 / 预热",
              "事件 / 档案限制",
              "档案样本",
            ]}
            rows={splits.map((k, i) => {
              const v = preview.value!.counts[k];
              return [
                names[i],
                v.days,
                v.valid,
                v.distinct,
                v.boundary,
                v.missing,
                v.events,
                v.proxy,
              ];
            })}
          />
        )}
        <div className="et-row">
          <button
            className="primary"
            disabled={!preview.value?.ready || busy}
            onClick={run}
          >
            开始训练
          </button>
          <span className="muted">
            训练至少 20 条，验证和测试各至少 2 条有效标签。最终测试需单独确认。
          </span>
        </div>
        {(error || preview.error) && (
          <p className="warning">{error || preview.error}</p>
        )}
      </Panel>
    </>
  );
}
function History({
  deploy,
  template,
  selected,
  select,
  load,
}: {
  selected: number;
  select: (id: number) => void;
  load: (p: Config) => void;
} & Launchers) {
  const [rev, refresh] = useState(0),
    [error, warn] = useState(""),
    [phase, show] = useState("test");
  const list = useGet<Job[]>(base + "experiments", rev);
  const id = selected || list.value?.[0]?.id;
  const item = useGet<Job>(id ? base + "jobs/" + id : "", rev),
    job = item.value;
  useEffect(() => {
    if (
      list.value?.some((j) => running(j.status)) ||
      (job && running(job.status))
    ) {
      const h = setTimeout(() => refresh((r) => r + 1), 1400);
      return () => clearTimeout(h);
    }
  }, [job, list.value]);
  async function act(action: string) {
    if (
      action === "test" &&
      !window.confirm(
        tr("确认锁定参数并查看一次最终测试？重复使用相同测试区间会被记录。"),
      )
    )
      return;
    try {
      warn("");
      await api(base + "jobs/" + id + "/" + action, {});
      refresh((r) => r + 1);
      show("test");
    } catch (e) {
      warn((e as Error).message);
    }
  }
  const report = job?.report,
    result =
      phase === "test" && report?.test ? report.test : report?.validation;
  return (
    <div className="et stack">
      <Panel
        title="我的实验"
        actions={<button onClick={() => refresh((r) => r + 1)}>刷新</button>}
      >
        {list.value?.length === 0 ? (
          <p>暂无实验，请先配置模型并开始训练。</p>
        ) : (
          <Grid
            headers={[
              "实验",
              "标的 / 基准",
              "状态",
              "优胜模型",
              "验证收益",
              "测试收益",
              "测试回撤",
              "测试区间",
            ]}
            rows={(list.value || []).map((j) => [
              <button
                className={j.id === id ? "et-active" : ""}
                onClick={() => {
                  select(j.id);
                  show("test");
                  warn("");
                }}
              >
                #{j.id}　{j.config.name}
              </button>,
              j.config.symbol + " / " + j.config.benchmark,
              states[j.status],
              j.validation ? models[j.validation.model] : "—",
              pct(j.validation?.gain),
              pct(j.test?.gain),
              pct(j.test?.dd),
              j.config.test.start + " — " + j.config.test.end,
            ])}
          />
        )}
        {(error || item.error || list.error || job?.message) && (
          <p className="warning">
            {error || item.error || list.error || job?.message}
          </p>
        )}
        {job && (
          <div className="et-row">
            <b>
              #{job.id}　{job.config.name}
            </b>
            <button onClick={() => load(job.config)}>复制配置</button>
            {!job.config.archive && (
              <button onClick={() => template(job.config)}>
                生成岭回归模板
              </button>
            )}
            {job.status === "complete" &&
              !job.report?.test?.strategy.blocked && (
                <button className="primary" onClick={() => deploy(job)}>
                  接入 ETF 模拟盘 →
                </button>
              )}
            <button onClick={() => saveJson("experiment-" + job.id, job)}>
              下载实验 JSON
            </button>
            {running(job.status) && (
              <button onClick={() => act("cancel")}>取消任务</button>
            )}
            {job.status === "validated" && (
              <button className="primary" onClick={() => act("test")}>
                锁定并评估测试集
              </button>
            )}
            {!!report?.overlap && (
              <span className="warning">
                与此前测试区间重叠的实验数　{report.overlap}
              </span>
            )}
          </div>
        )}
      </Panel>
      {result && job && (
        <Evaluation
          r={result}
          cfg={job.config}
          test={!!report?.test && phase === "test"}
          toggle={
            report?.test
              ? () => show(phase === "test" ? "validation" : "test")
              : undefined
          }
        />
      )}
    </div>
  );
}
function Evaluation({
  r,
  cfg,
  test,
  toggle,
}: {
  r: Result;
  cfg: Config;
  test: boolean;
  toggle?: () => void;
}) {
  const s = r.strategy,
    b = r.benchmark,
    fit = r.fit,
    score = r.score,
    dates = r.predictions.map((p) => p.d),
    cls = "hit" in score;
  return (
    <>
      <Panel
        title={
          <>
            {test ? "测试集" : "验证集"}　{models[r.spec.model]}
          </>
        }
        actions={
          <>
            {toggle && (
              <button onClick={toggle}>
                {test ? "查看验证集" : "查看测试集"}
              </button>
            )}
            <Export
              onClick={() =>
                download("predictions", [
                  [
                    "date",
                    "prediction",
                    "actual",
                    "exit",
                    "equity",
                    "benchmark",
                  ],
                  ...r.predictions.map((p, i) => [
                    p.d,
                    p.prediction ?? undefined,
                    p.actual ?? undefined,
                    p.exit,
                    s.equity[i],
                    b.equity[i],
                  ]),
                ])
              }
            />
          </>
        }
      >
        <Metrics
          items={
            cls
              ? [
                  ["命中率", pct(score.hit)],
                  ["多数类基线", pct(score.baseline)],
                  ["Brier", fmt(score.loss, 5)],
                  ["AUC", fmt(score.auc, 4)],
                ]
              : [
                  ["MAE", pct(score.mae, 4)],
                  ["RMSE", pct(score.rmse, 4)],
                  ["R²", fmt(score.r2, 4)],
                  ["Rank IC", fmt(score.rankIC, 4)],
                ]
          }
        />
        <div className="et-row">
          <span>
            有效标签　{score.n} / {r.counts.days}
          </span>
          <span>不重叠持有期　{r.counts.distinct}</span>
          <span>训练样本　{fit.n}</span>
          <span>最晚成熟日　{fit.mature}</span>
        </div>
        <Grid
          headers={[
            "模型",
            "α",
            "最大深度",
            cls ? "Brier" : "MSE",
            "扣费后收益",
            "最大回撤",
          ]}
          rows={r.candidates.map((c) => [
            models[c.spec.model],
            c.spec.alpha,
            c.spec.depth,
            c.score.loss.toExponential(5),
            pct(c.gain, 3),
            pct(c.dd, 3),
          ])}
        />
        <Timeline
          dates={dates}
          lines={[
            {
              name: tr("预测值"),
              data: r.predictions.map((p) => p.prediction),
            },
            { name: tr("实际值"), data: r.predictions.map((p) => p.actual) },
          ]}
        />
        <details>
          <summary>训练审计与因子权重</summary>
          <div style={{ overflowWrap: "anywhere" }}>
            scikit-learn {fit.sklearn}　
            {fit.lightgbm && "LightGBM " + fit.lightgbm}　SHA-256{" "}
            {fit.trainHash}
          </div>
          <Grid
            headers={["因子", "训练均值", "训练标准差", "系数 / 重要性"]}
            rows={cfg.factors.map((v, i) => [
              v.key + " (" + v.window + ", −" + v.lag + ")",
              fmt(fit.center[i], 6),
              fmt(fit.scale[i], 6),
              fmt(fit.weights[i], 8),
            ])}
          />
          {!!r.folds.length && (
            <Grid
              headers={[
                "训练样本",
                "最晚成熟日",
                "折内开始",
                "折内结束",
                "误差",
              ]}
              rows={r.folds.map((f) => [
                f.n,
                f.mature,
                f.start,
                f.end,
                f.loss.toExponential(4),
              ])}
            />
          )}
          {score.calibration && (
            <Grid
              headers={["样本", "预测概率", "实际频率"]}
              rows={score.calibration.map((p) => [
                p.n,
                pct(p.prob),
                pct(p.actual),
              ])}
            />
          )}
        </details>
      </Panel>
      <Panel title="扣费后表现">
        {s.blocked ? (
          <div className="warning">
            {s.blocked} · 行情或事件待核，停止估值。此前信号保留。
          </div>
        ) : (
          <>
            <Metrics
              items={[
                ["策略收益", pct(r.gain, 3)],
                ["基准收益", pct(b.stats?.gain, 3)],
                ["最大回撤", pct(r.dd, 3)],
                ["成本加倍", pct(r.double?.gain, 3)],
              ]}
            />
            <div className="et-row">
              固定仓位　{pct(r.fixed?.stats?.gain, 3)}　·　成本 CNY　
              {fmt(s.cost)}　·　换手率　{pct(s.turnover)}　·　Sharpe　
              {fmt(s.stats?.sharpe)}
            </div>
            <Timeline
              dates={dates}
              lines={[
                { name: tr("策略净值"), data: s.equity },
                { name: tr("基准净值"), data: b.equity },
                { name: tr("固定仓位"), data: r.fixed?.equity ?? [] },
              ]}
            />
          </>
        )}
        <Trades rows={s.orders} />
      </Panel>
    </>
  );
}
function ResearchDocs() {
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
          外部令牌仅允许读取公共研究数据。个人实验、下单和账户访问需要站内登录。请使用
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
