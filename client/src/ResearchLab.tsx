import { useState, useEffect } from "react";
import { api, Panel, Metrics, fmt, Export, download } from "./common";
import { Timeline, Grid, pct, useGet, type Directory } from "./EtfShared";
import { tr } from "./i18n";

export const base = "research/v1/";
export type Data = Directory & {
  snapshots: { id: number; asof: string }[];
  extended: Record<string, { created: string }>;
};
type Feature = { key: string; window: number; lag: number };
type Span = { start: string; end: string };
type Params = Record<string, number>;
const splits = ["train", "validation", "test"] as const;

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
export function Archive(props: Launchers) {
  const [selected, select] = useState(0);
  return <History {...props} selected={selected} select={select} />;
}
function History({
  deploy,
  template,
  selected,
  select,
}: {
  selected: number;
  select: (id: number) => void;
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
          <p>暂无历史实验。</p>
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
