import { useState, useEffect, useRef } from "react";
import { Play, Save, FileCode2 } from "lucide-react";
import { Panel, api, fmt, Metrics } from "./common";
import {
  base,
  costs,
  costNames,
  defaults,
  periods,
  Numbers,
  Trades,
  type Data,
  type Job,
  type Order,
  saveJson,
} from "./ResearchLab";
import {
  useGet,
  productOptions,
  versions,
  Grid,
  Timeline,
  DateBox,
  pct,
} from "./EtfShared";
import { tr } from "./i18n";

type Rights = {
  python: boolean;
  observe: boolean;
  auto: boolean;
  daily: number;
  slots: number;
  expires: number;
};
type Member = {
  login: string;
  created: string;
  rights: Rights;
  active: number;
};
export type Access = Rights & { runtime: boolean };
export type Project = {
  config?: Job["config"];
  symbol?: string;
  benchmark?: string;
  id?: number;
};
export type Revision = {
  id: number;
  status: string;
  name: string;
  symbol: string;
  benchmark: string;
  end: string;
};
export type PaperEntry = {
  page: string;
  id: number;
  version?: number;
  model?: number;
  symbols?: string[];
  costs?: Record<string, number>;
};
type Props = {
  project?: Project;
  go: (p: string) => void;
  explain: (s: string) => void;
  deploy: (
    id: number,
    symbols: string[],
    terms: Record<string, number>,
  ) => void;
};
type Plan = typeof costs & {
  source: string;
  name: string;
  symbol: string;
  benchmark: string;
  versions: Record<string, number>;
  snapshot: number | null;
  trainFrom: string;
  start: string;
  testFrom: string;
  end: string;
};
type Stats = {
  gain: number;
  annual: number | null;
  dd: number;
  sharpe: number | null;
};
type Result = {
  stats: Stats;
  benchmark: Stats;
  series: { d: string; nav: number; benchmark: number; dd: number }[];
  signals: { d: string; target: Record<string, number> | null }[];
  orders: Order[];
  logs: string[];
  fees: number;
  income: number;
  impact: number;
  training: { count: number; mature: string | null; hash: string };
};
type Run = {
  id: number;
  status: string;
  hash: string;
  plan: Plan;
  error: string;
  report: { validation?: Result; test?: Result; overlap?: number };
};
const templates = [
  `FEATURES = [("momentum", 20, 0), ("vol", 20, 0), ("G30_d", 5, 1)]
EVERY = 5
HORIZON = 5
TARGET = "excess"

def train(ctx):
    return ctx.ridge(*ctx.samples(), alpha=1)

def on_close(ctx):
    if None in ctx.x:
        return ctx.skip("Missing feature")
    score = ctx.predict()
    print(ctx.day, score)
    code = ctx.symbol if score > 0 else ctx.benchmark
    return ctx.weights({code: 0.8})`,
  `EVERY = 5

def on_close(ctx):
    prices = ctx.history(ctx.symbol, 21, "total")
    if len(prices) < 21 or None in prices:
        return ctx.skip("Missing history")
    return {ctx.symbol if prices[-1] > prices[0] else ctx.benchmark: 0.8}`,
];
const status: Record<string, string> = {
  saved: "已保存",
  queued: "排队中",
  running: "正在训练",
  validated: "等待锁定",
  locked: "已锁定",
  testing: "正在评估",
  complete: "已完成",
  failed: "失败",
  cancelled: "已取消",
};
function fresh(obj: Data, symbol = defaults(obj).symbol, benchmark?: string) {
  const alt = defaults(obj).benchmark;
  const b =
    benchmark && benchmark !== symbol
      ? benchmark
      : symbol !== alt
        ? alt
        : defaults(obj).symbol;
  const p = periods(obj, symbol, b, 0.55);
  return {
    ...costs,
    name: "ETF · Ridge",
    symbol,
    benchmark: b,
    source: obj.snapshots.length
      ? templates[0]
      : templates[0].replace(', ("G30_d", 5, 1)', ""),
    versions: versions(obj, [symbol, b]),
    snapshot: obj.snapshots[0]?.id ?? null,
    trainFrom: p.train.start,
    start: p.validation.start,
    testFrom: p.test.start,
    end: p.test.end,
  };
}
export function Studio(props: Props) {
  const [rev, set] = useState(0);
  const data = useGet<Data>(base + "datasets", rev),
    access = useGet<Access>("studio/access", rev);
  return (
    <div className="et stack">
      <div className="toolbar">
        <div>
          <b>Python · 债券 ETF 日线</b>　
          <span className="muted">
            {access.error ||
              (!access.value
                ? "…"
                : !access.value.runtime
                  ? "隔离环境未启用 · 可编辑和保存"
                  : !access.value.python
                    ? "运行需管理员授权"
                    : access.value.expires &&
                        access.value.expires * 1000 <= Date.now()
                      ? "授权已过期"
                      : "WASI · " + access.value.daily + " 次 / 日")}
          </span>
        </div>
        <div className="tools">
          <button onClick={() => set(rev + 1)}>刷新数据</button>
          <button onClick={() => props.go("模型实验")}>内置模型</button>
          <button onClick={() => props.go("ETF 回测")}>规则回测</button>
        </div>
      </div>
      {data.error && <div className="warning">{data.error}</div>}
      {data.value &&
        (Object.keys(data.value.quotes).length >= 2 ? (
          <Editor {...props} obj={data.value} access={access.value} />
        ) : (
          <Panel title="准备数据">
            请管理员下载至少两只债券 ETF 的日线，分别用作标的与基准。
          </Panel>
        ))}
    </div>
  );
}
function Editor({
  obj,
  project,
  access,
  go,
  explain,
  deploy,
}: Props & { obj: Data; access?: Access }) {
  const [id, choose] = useState(0),
    [rev, update] = useState(0),
    [message, warn] = useState(""),
    [busy, lock] = useState(false);
  const [plan, edit] = useState<Plan>(() => fresh(obj)),
    [tab, view] = useState("edit"),
    [validation, preview] = useState(false);
  const applied = useRef<Project>(undefined),
    initialized = useRef(false);
  const list = useGet<Revision[]>("studio", rev);
  const info = useGet<Run>(id ? "studio/" + id : "", rev);
  const job = info.value;
  const running =
    job && ["queued", "running", "locked", "testing"].includes(job.status);
  const can =
    access?.runtime &&
    access.python &&
    (!access.expires || access.expires * 1000 > Date.now());
  const refresh = () => update((x) => x + 1);
  const open = (n: number) => {
    choose(n);
    preview(false);
    warn("");
    view("result");
  };
  useEffect(() => {
    if (!list.value) return;
    if (project && project !== applied.current) {
      warn("");
      applied.current = project;
      if (project.id) open(project.id);
      else if (project.config) {
        const c = project.config;
        const source =
          "FEATURES = " +
          JSON.stringify(c.factors.map((f) => [f.key, f.window, f.lag])) +
          "\nEVERY = " +
          c.frequency +
          "\nHORIZON = " +
          c.horizon +
          "\nTARGET = " +
          JSON.stringify(c.target) +
          "\n\n" +
          templates[0]
            .slice(templates[0].indexOf("def train"))
            .replace("alpha=1", "alpha=" + c.alpha)
            .replace("score > 0", "score > " + c.threshold)
            .replace(": 0.8}", ": " + c.allocation / 100 + "}");
        edit({
          ...fresh(obj, c.symbol, c.benchmark),
          ...costsOf(c),
          name: c.name.slice(0, 48) + " · Ridge",
          source,
          snapshot: c.snapshot,
          versions: c.versions,
          trainFrom: c.train.start,
          start: c.validation.start,
          testFrom: c.test.start,
          end: c.test.end,
        });
        choose(0);
        view("edit");
        warn(
          "已带入品种、因子、成本与分段起日。模板采用单次岭回归，请复核分段和参数后运行。",
        );
      } else if (project.symbol && obj.quotes[project.symbol]) {
        edit(
          fresh(
            obj,
            project.symbol,
            project.benchmark && obj.quotes[project.benchmark]
              ? project.benchmark
              : undefined,
          ),
        );
        choose(0);
        view("edit");
      }
    } else if (!initialized.current && list.value.length)
      open(list.value[0].id);
    initialized.current = true;
  }, [project, list.value]);
  useEffect(() => {
    if (!running) return;
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [running]);
  function patch(v: Partial<Plan>) {
    edit({ ...plan, ...v });
  }
  function pair(s: string, b: string) {
    const next = fresh(obj, s, b === s ? plan.symbol : b);
    edit({
      ...next,
      name: plan.name,
      source: plan.source,
      snapshot: plan.snapshot,
      ...costsOf(plan),
    });
  }
  async function run(op: string) {
    if (
      busy ||
      (op === "test" &&
        !confirm(tr("锁定本版本并评估测试集？每个版本只能评估一次。")))
    )
      return;
    lock(true);
    warn("");
    try {
      if (op === "save" || op === "run") {
        const r = await api<{ id: number }>(
          "studio?run=" + (op === "run"),
          plan,
        );
        open(r.id);
      } else await api("studio/" + id + "/" + op, {});
      refresh();
    } catch (e) {
      warn((e as Error).message);
    } finally {
      lock(false);
    }
  }
  const result = validation
    ? job?.report.validation
    : (job?.report.test ?? job?.report.validation);
  const error = message || list.error || info.error;
  return (
    <>
      <div className="et-row et-head">
        <FileCode2 size={19} />
        <select
          value={id}
          aria-label="策略版本"
          onChange={(e) =>
            +e.target.value ? open(+e.target.value) : (choose(0), view("edit"))
          }
        >
          <option value={0}>当前草稿</option>
          {list.value?.map((r) => (
            <option key={r.id} value={r.id}>
              #{r.id} · {r.name} · {status[r.status]}
            </option>
          ))}
        </select>
        <div className="tabs">
          <button
            className={tab === "edit" ? "selected" : ""}
            onClick={() => view("edit")}
          >
            编辑草稿
          </button>
          <button
            disabled={!id}
            className={tab === "result" ? "selected" : ""}
            onClick={() => view("result")}
          >
            版本与报告
          </button>
          <button
            className={tab === "docs" ? "selected" : ""}
            onClick={() => view("docs")}
          >
            Python API
          </button>
        </div>
        {running && <button onClick={() => run("cancel")}>取消任务</button>}
      </div>
      {error && <div className="warning">{error}</div>}
      {tab === "edit" && (
        <div className="codegrid">
          <Panel
            title={
              <input
                aria-label="策略名称"
                value={plan.name}
                onChange={(e) => patch({ name: e.target.value })}
                maxLength={60}
              />
            }
            actions={
              <div className="tools">
                <button disabled={busy} onClick={() => run("save")}>
                  <Save size={14} />
                  保存版本
                </button>
                <button
                  className="primary"
                  disabled={!can || busy || !!running}
                  onClick={() => run("run")}
                >
                  <Play size={14} />
                  运行验证
                </button>
              </div>
            }
          >
            <div className="editorframe" translate="no">
              <textarea
                value={plan.source}
                spellCheck={false}
                aria-label="Python"
                wrap="off"
                maxLength={32768}
                onChange={(e) => patch({ source: e.target.value })}
                onKeyDown={(e) => {
                  if (e.key === "Tab" && !e.shiftKey) {
                    e.preventDefault();
                    const t = e.currentTarget;
                    t.setRangeText(
                      "    ",
                      t.selectionStart,
                      t.selectionEnd,
                      "end",
                    );
                    patch({ source: t.value });
                  }
                }}
              />
            </div>
            <div className="et-row">
              <span className="muted">
                strategy.py · {plan.source.split("\n").length} 行
              </span>
              {["岭回归轮动", "趋势轮动"].map((k, i) => (
                <button
                  key={k}
                  onClick={() => {
                    if (
                      templates.includes(plan.source) ||
                      confirm(tr("用模板替换当前草稿？"))
                    )
                      patch({ source: templates[i], name: k });
                  }}
                >
                  {k}
                </button>
              ))}
            </div>
          </Panel>
          <Panel title="回测设置">
            <div className="et-fields">
              <label>
                研究标的
                <select
                  value={plan.symbol}
                  onChange={(e) => pair(e.target.value, plan.benchmark)}
                >
                  {productOptions(obj)}
                </select>
              </label>
              <label>
                基准
                <select
                  value={plan.benchmark}
                  onChange={(e) =>
                    pair(
                      plan.symbol,
                      e.target.value === plan.symbol
                        ? plan.benchmark
                        : e.target.value,
                    )
                  }
                >
                  {productOptions(obj)}
                </select>
              </label>
              {(
                [
                  ["trainFrom", "训练起日"],
                  ["start", "验证起日"],
                  ["testFrom", "测试起日"],
                  ["end", "结束日期"],
                ] as const
              ).map(([k, t]) => (
                <DateBox
                  key={k}
                  title={t}
                  value={plan[k]}
                  change={(v) => patch({ [k]: v })}
                />
              ))}
              <label>
                利率快照
                <select
                  value={plan.snapshot || ""}
                  onChange={(e) => patch({ snapshot: +e.target.value || null })}
                >
                  <option value="">无</option>
                  {obj.snapshots.map((v) => (
                    <option key={v.id} value={v.id}>
                      #{v.id} · {v.asof.slice(0, 10)}
                    </option>
                  ))}
                </select>
              </label>
            </div>
            <p>
              {Object.entries(plan.versions)
                .map(([k, v]) => k + " v" + v)
                .join(" · ")}
            </p>
            <details className="explain">
              <summary>交易成本与仓位</summary>
              <Numbers values={costsOf(plan)} labels={costNames} edit={patch} />
            </details>
            <p>
              验证与测试分开运行。训练仅接收标签已到期的样本。信号按收盘生成，下个交易日开盘模拟成交。
            </p>
            <button onClick={() => go("数据与因子")}>查询因子 →</button>
          </Panel>
        </div>
      )}
      {tab === "docs" && (
        <Panel
          title="Python API · WASI"
          actions={
            <button onClick={() => go("研究 API")}>只读 HTTP API →</button>
          }
        >
          <p>
            仅支持纯 Python
            和可用标准库。没有网络、服务器文件、第三方包或账户凭据。请把需要持久化的拟合结果从
            train 返回，勿依赖全局状态。
          </p>
          <Grid
            headers={["接口", "约定"]}
            rows={[
              [
                "FEATURES",
                "[(因子 ID, 窗口, 滞后)]，例如 ('momentum', 20, 0)、('G30_d', 5, 1)",
              ],
              [
                "TARGET / HORIZON",
                "return / excess / up / outperform / drawdown · 1、5、10 或 20 日",
              ],
              ["EVERY", "每隔多少个交易日调仓，默认 5"],
              [
                "train(ctx) → JSON",
                "可选。ctx.samples() 返回 X, y。ctx.ridge(X, y, alpha=1) 拟合标准化岭回归",
              ],
              [
                "on_close(ctx)",
                "必需。返回 {代码: 0 到 1 的权重}。空字典清仓，None 保持，合计 ≤ 1",
              ],
              ["ctx.day / symbol / benchmark", "决策日期、标的代码、基准代码"],
              [
                "ctx.history(code, count=20, field='c')",
                "截至当日最近 60 根中的 d / o / h / l / c / v / a / total / dividend / units，缺失为 None",
              ],
              [
                "ctx.curve('G30', offset=0)",
                "上一交易日可见曲线。offset 增大时继续向前取值",
              ],
              [
                "ctx.x / model / predict()",
                "当前特征、已冻结训练结果、岭回归预测",
              ],
              ["ctx.portfolio", "cash / nav / positions"],
              [
                "ctx.skip(reason) / print()",
                "跳过调仓并记录原因 / 日志保留前 100 条",
              ],
            ]}
          />
        </Panel>
      )}
      {tab === "result" && job && (
        <>
          <Panel
            title={
              "#" + job.id + " · " + job.plan.name + " · " + status[job.status]
            }
            actions={
              <div className="tools">
                <button
                  onClick={() => {
                    edit(job.plan);
                    view("edit");
                  }}
                >
                  复制到草稿
                </button>
                <button onClick={() => saveJson("strategy-" + id, job)}>
                  导出 JSON
                </button>
                {job.status === "validated" && (
                  <button
                    className="primary"
                    disabled={!can || busy}
                    onClick={() => run("test")}
                  >
                    锁定并评估测试集
                  </button>
                )}
                {job.status === "complete" && (
                  <button
                    className="primary"
                    onClick={() =>
                      deploy(
                        id,
                        [job.plan.symbol, job.plan.benchmark],
                        costsOf(job.plan),
                      )
                    }
                  >
                    接入 ETF 模拟盘 →
                  </button>
                )}
              </div>
            }
          >
            <div className="muted">
              {job.plan.symbol} / {job.plan.benchmark}　·　{job.plan.trainFrom}{" "}
              → {job.plan.start} → {job.plan.testFrom} → {job.plan.end}　·　
              {job.hash.slice(0, 12)}
            </div>
            {job.error && <div className="warning">{job.error}</div>}
            <details className="explain" open={!result}>
              <summary>代码与版本参数</summary>
              <pre translate="no">{job.plan.source}</pre>
              <pre translate="no">
                {JSON.stringify({ ...job.plan, source: undefined }, null, 2)}
              </pre>
            </details>
            {job.report.test && (
              <div className="tools">
                <button onClick={() => preview(!validation)}>
                  {validation ? "查看测试集" : "查看验证集"}
                </button>
                <span className="muted">
                  测试区间与之前的 {job.report.overlap} 个版本重叠
                </span>
              </div>
            )}
          </Panel>
          {result && (
            <Report
              data={result}
              name={result === job.report.test ? "测试集" : "验证集"}
              plan={job.plan}
              explain={explain}
              id={id}
            />
          )}
        </>
      )}
    </>
  );
}
export function costsOf(plan: typeof costs) {
  return Object.fromEntries(
    Object.keys(costs).map((k) => [k, plan[k as keyof typeof costs]]),
  );
}
function Report({
  data: r,
  name,
  plan,
  explain,
  id,
}: {
  data: Result;
  name: string;
  plan: Plan;
  explain: Props["explain"];
  id: number;
}) {
  const dates = r.series.map((t) => t.d);
  return (
    <>
      <Metrics
        items={[
          ["策略收益", pct(r.stats.gain, 3)],
          ["基准收益", pct(r.benchmark.gain, 3)],
          ["最大回撤", pct(r.stats.dd, 3)],
          ["夏普比率", fmt(r.stats.sharpe ?? undefined, 3)],
        ]}
      />
      <Panel
        title={name + " · " + dates[0] + " — " + dates.at(-1)}
        actions={
          <button
            onClick={() =>
              explain(
                "请解读这份 ETF 回测摘要，说明风险和样本限制。策略 #" +
                  id +
                  " " +
                  name +
                  " " +
                  plan.symbol +
                  " / " +
                  plan.benchmark +
                  " " +
                  dates[0] +
                  " 至 " +
                  dates.at(-1) +
                  "，收益 " +
                  pct(r.stats.gain, 3) +
                  "，基准 " +
                  pct(r.benchmark.gain, 3) +
                  "，最大回撤 " +
                  pct(r.stats.dd, 3) +
                  "，成交 " +
                  r.orders.length +
                  " 笔。",
              )
            }
          >
            请智能体解释 →
          </button>
        }
      >
        <Timeline
          dates={dates}
          lines={[
            { name: "策略权益", data: r.series.map((t) => t.nav) },
            { name: "基准权益", data: r.series.map((t) => t.benchmark) },
          ]}
        />
        <p>
          年化 {pct(r.stats.annual)}　·　佣金 {fmt(r.fees)}　·　滑点及价差{" "}
          {fmt(r.impact)}　·　分红 {fmt(r.income)}　·　训练样本{" "}
          {r.training.count}　·　标签最晚到期 {r.training.mature || "—"}
        </p>
        <details className="explain">
          <summary>回撤与信号 · {r.signals.length}</summary>
          <Timeline
            dates={dates}
            lines={[{ name: "回撤 %", data: r.series.map((t) => t.dd * 100) }]}
          />
          <Grid
            headers={["日期", "目标仓位"]}
            rows={r.signals.map((s) => [s.d, JSON.stringify(s.target)])}
          />
        </details>
        <details className="explain">
          <summary>成交记录 · {r.orders.length}</summary>
          <Trades rows={r.orders} />
        </details>
        <details className="explain">
          <summary>运行日志</summary>
          <pre translate="no">{r.logs.join("\n") || "—"}</pre>
        </details>
      </Panel>
    </>
  );
}
export function Permissions() {
  const [rev, refresh] = useState(0),
    [name, select] = useState("");
  const { value, error } = useGet<{ runtime: boolean; members: Member[] }>(
    "admin/strategy",
    rev,
  );
  const [msg, warn] = useState("");
  const user =
    value?.members.find((m) => m.login === name) ?? value?.members[0];
  return (
    <div className="et stack">
      <Panel
        title="策略授权"
        actions={
          <span className="tag">
            Python · {value?.runtime ? "已就绪" : "未启用"}
          </span>
        }
      >
        <p>
          普通账户默认关闭。变更权限会取消运行中的任务并暂停原有自动计划，需用户重新启用。管理员不能读取用户代码或持仓。
        </p>
        {value && !value.runtime && (
          <p>
            Linux x86_64 · 在服务端虚拟环境中运行 python -m
            server.install_runtime
          </p>
        )}
        {error && <p className="warning">{error}</p>}
        {msg && <p className="strategy-info">{msg}</p>}
        {!user && value && <p>暂无普通账户</p>}
        {user && (
          <>
            <div className="et-row">
              <select
                aria-label="普通账户"
                value={user.login}
                onChange={(e) => {
                  select(e.target.value);
                  warn("");
                }}
              >
                {value?.members.map((m) => (
                  <option key={m.login} value={m.login}>
                    {m.login} · {m.active} 个任务
                  </option>
                ))}
              </select>
            </div>
            <Grant
              key={JSON.stringify(user)}
              user={user}
              done={() => {
                warn("授权已保存");
                refresh(rev + 1);
              }}
            />
          </>
        )}
      </Panel>
    </div>
  );
}
function Grant({ user, done }: { user: Member; done: () => void }) {
  const [r, set] = useState(user.rights),
    [error, warn] = useState(""),
    [busy, lock] = useState(false);
  async function save() {
    lock(true);
    warn("");
    try {
      await api("admin/strategy", {
        login: user.login,
        created: user.created,
        rights: r,
      });
      done();
    } catch (e) {
      warn((e as Error).message);
    } finally {
      lock(false);
    }
  }
  return (
    <>
      <div className="et-row">
        {(["python", "observe", "auto"] as const).map((k, i) => (
          <label key={k} className="et-check">
            <input
              type="checkbox"
              checked={r[k]}
              onChange={(e) => set({ ...r, [k]: e.target.checked })}
            />
            {["Python 回测", "仅观察", "自动模拟"][i]}
          </label>
        ))}
      </div>
      <div className="et-fields">
        <DateBox
          title="有效至 UTC（留空长期）"
          value={
            r.expires
              ? new Date(r.expires * 1000).toISOString().slice(0, 10)
              : ""
          }
          change={(v) =>
            set({ ...r, expires: v ? Date.parse(v) / 1000 + 86399 : 0 })
          }
        />
      </div>
      <Numbers
        labels={{ daily: "每日验证次数", slots: "同时运行账户数" }}
        values={{ daily: r.daily, slots: r.slots }}
        edit={(v) => set({ ...r, ...v })}
      />
      {error && <p className="warning">{error}</p>}
      <button
        className="primary"
        disabled={busy || JSON.stringify(r) === JSON.stringify(user.rights)}
        onClick={save}
      >
        保存授权
      </button>
    </>
  );
}
