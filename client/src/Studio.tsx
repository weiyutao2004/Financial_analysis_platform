/// <reference types="vite/client" />
import { eventLabels } from "./EtfPaper";
import manual from "./PythonAPI.md?raw";
import { Tabs } from "./common";
import { Dialog } from "./Dialog";
import "./studio.css";
import { lazy, Suspense, useState, useEffect, useRef } from "react";
import { Play, Save, FileCode2, Trash2, ChevronLeft } from "lucide-react";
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
  ResearchDocs,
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
  research: boolean;
  local: boolean;
  python: boolean;
  observe: boolean;
  auto: boolean;
  daily: number;
  slots: number;
  expires: number;
};
export type Member = {
  login: string;
  created: string;
  rights: Rights;
  origin: string;
  active: number;
};
export type Access = Rights & { runtime: boolean };
export type Project = {
  symbol?: string;
  benchmark?: string;
  id?: number;
};
export type Revision = {
  project?: string;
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
};
type Props = {
  project?: Project;
  go: (p: string) => void;
  explain: (s: string) => void;
  admin: boolean;
  account: (id: number) => void;
};
type Plan = typeof costs & {
  project?: string;
  parameters?: Record<string, unknown>;
  packet?: string | null;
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
  report: {
    train?: Result;
    trainWarning?: string;
    validation?: Result;
    test?: Result;
    overlap?: number;
  };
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
  validated: "历史验证",
  locked: "排队中",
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
type Draft = { revision: number; updated: string; plan: Plan };
const PythonEditor = lazy(() => import("./PythonEditor"));
const key = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4)), (n) =>
    n.toString(16).padStart(8, "0"),
  ).join("");
const working = (s: string) =>
  ["queued", "running", "locked", "testing"].includes(s);

export function Studio(props: Props) {
  const [rev, set] = useState(0),
    [docs, show] = useState(false);
  const data = useGet<Data>(base + "datasets", rev),
    access = useGet<Access>("studio/access", rev);
  const obj = data.value;
  const ability = access.value;
  const can = !!(
    ability?.runtime &&
    ability.python &&
    (!ability.expires || ability.expires * 1000 > Date.now())
  );
  const reason =
    access.error ||
    (!ability
      ? "…"
      : !ability.runtime
        ? "隔离环境未启用 · 可编辑和保存"
        : !ability.python
          ? "运行需管理员授权"
          : can
            ? ""
            : "授权已过期");
  return (
    <div className="studio et">
      {obj && Object.keys(obj.quotes).length >= 2 ? (
        <Editor
          {...props}
          obj={obj}
          access={ability}
          refresh={() => set(rev + 1)}
          docs={() => show(true)}
          can={can}
          reason={reason}
        />
      ) : (
        <div className="studio-empty">
          <h2>Python 策略</h2>
          <p>
            {data.error ||
              (!obj
                ? "载入中"
                : "请管理员下载至少两只债券 ETF 的日线，分别用作标的与基准。")}
          </p>
          <div className="hc-row">
            <button onClick={() => show(true)}>API 文档</button>
            <button onClick={() => set(rev + 1)}>刷新数据</button>
          </div>
        </div>
      )}
      {docs && (
        <Documentation
          admin={props.admin}
          obj={obj}
          close={() => show(false)}
        />
      )}
    </div>
  );
}

function Documentation({
  admin,
  obj,
  close,
}: {
  admin: boolean;
  obj?: Data;
  close: () => void;
}) {
  const [tab, view] = useState("接口说明");
  const coverage = Object.entries(obj?.quotes ?? {}).map(([k, q]) => [
    k,
    obj!.catalog[k]?.name ?? "",
    q.version,
    q.first,
    q.last,
    q.count,
  ]);
  const snapshots = (obj?.snapshots ?? []).map((q) => [q.id, q.asof]);
  function download() {
    const appendix =
      "\n## 本次下载时可读取的 ETF 日线\n\n| 代码 | 名称 | 版本 | 首日 | 末日 | 行数 |\n|---|---|---|---|---|---|\n" +
      coverage.map((r) => "| " + r.join(" | ") + " |").join("\n") +
      "\n\n## 可选利率快照\n\n" +
      snapshots.map(([id, d]) => "- #" + id + " · " + d).join("\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob([manual, appendix], { type: "text/markdown;charset=utf-8" }),
    );
    a.download = "Hengchuan-Python-API-v0.16.md";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 3000);
  }
  return (
    <Dialog title="Python API" wide close={close}>
      <div className="hc-row">
        <Tabs
          options={
            admin
              ? ["接口说明", "数据清单"]
              : ["接口说明", "数据清单", "本地访问"]
          }
          value={tab}
          onChange={view}
        />
        <button className="primary hc-end" onClick={download}>
          下载 Markdown
        </button>
      </div>
      <div className="ref-doc">
        {tab === "接口说明" ? (
          <pre translate="no">{manual}</pre>
        ) : tab === "数据清单" ? (
          <>
            <Grid
              headers={["代码", "名称", "版本", "首日", "末日", "行数"]}
              rows={coverage}
            />
            <Grid headers={["利率快照", "时间"]} rows={snapshots} />
          </>
        ) : (
          <ResearchDocs />
        )}
      </div>
    </Dialog>
  );
}

function Editor({
  obj,
  go,
  access,
  project,
  can,
  reason,
  refresh,
  docs,
  admin,
  account,
  explain,
}: Props & {
  obj: Data;
  access?: Access;
  can: boolean;
  reason: string;
  refresh: () => void;
  docs: () => void;
}) {
  const [tab, view] = useState("list"),
    [panel, show] = useState(""),
    [id, choose] = useState(0),
    [rev, reload] = useState(0);
  const [plan, edit] = useState<Plan>(() => fresh(obj)),
    [segment, preview] = useState("分段总览"),
    [message, warn] = useState(""),
    [busy, lock] = useState(false);
  const [dirty, mark] = useState(false),
    [saving, indicator] = useState(""),
    [draftError, problem] = useState("");
  const lastSaved = useRef<Plan>(undefined);
  // Serialize optimistic draft writes per editor. Never replace a newer edit with a late response.
  const applied = useRef<Project>(undefined),
    revision = useRef(0),
    writing = useRef<Promise<void> | null>(null),
    latest = useRef(plan);
  const drafts = useGet<Draft[]>("studio/drafts", rev),
    list = useGet<Revision[]>("studio", rev);
  const info = useGet<Run>(id ? "studio/" + id : "", rev),
    job = info.value;
  const running = !!job && working(job.status);
  function update() {
    reload((n) => n + 1);
  }
  useEffect(() => {
    if (!running && !list.value?.some((r) => working(r.status))) return;
    const t = setInterval(update, 1800);
    return () => clearInterval(t);
  }, [running, list.value]);
  function setPlan(p: Plan, r = 0, changed = false) {
    latest.current = p;
    edit(p);
    mark(changed);
    problem("");
    indicator("");
    warn("");
    revision.current = r;
  }
  function start(p: Plan, r = 0, n = 0, changed = false) {
    setPlan({ ...p, project: p.project || key() }, r, changed);
    choose(n);
    view("edit");
    preview("分段总览");
    show("");
  }
  function patch(v: Partial<Plan>) {
    const p = { ...latest.current, ...v };
    if (v.versions || v.snapshot !== undefined) p.packet = null;
    latest.current = p;
    edit(p);
    mark(true);
    problem("");
    indicator("待保存");
  }
  async function save() {
    if (!dirty) return true;
    const p = latest.current;
    if (writing.current) {
      await writing.current;
      if (p !== latest.current) return false;
      if (lastSaved.current === p) return true;
    }
    let finish!: () => void;
    writing.current = new Promise((resolve) => {
      finish = resolve;
    });
    indicator("保存中");
    try {
      const res = await api<{ revision: number }>(
        "studio/drafts?revision=" + revision.current,
        p,
        "PUT",
      );
      if (p.project === latest.current.project) {
        lastSaved.current = p;
        revision.current = res.revision;
        if (p === latest.current) {
          mark(false);
          indicator("已自动保存");
          problem("");
        }
      }
      return p === latest.current;
    } catch (e) {
      if (p === latest.current) {
        problem((e as Error).message);
        indicator("保存失败");
      }
      return false;
    } finally {
      writing.current = null;
      finish();
    }
  }
  useEffect(() => {
    if (!dirty) return;
    const t = setTimeout(() => {
      if (!draftError) void save();
    }, 500);
    const block = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", block);
    return () => {
      clearTimeout(t);
      window.removeEventListener("beforeunload", block);
    };
  }, [plan, dirty, draftError]);
  useEffect(() => {
    if (!project || project === applied.current) return;
    applied.current = project;
    if (project.id) {
      void open(project.id);
      return;
    }
    if (project.symbol && obj.quotes[project.symbol])
      start(
        fresh(
          obj,
          project.symbol,
          project.benchmark && obj.quotes[project.benchmark]
            ? project.benchmark
            : undefined,
        ),
        0,
        0,
        true,
      );
  }, [project]);
  async function open(n: number) {
    lock(true);
    warn("");
    try {
      const r = await api<Run>("studio/" + n);
      const d = (await api<Draft[]>("studio/drafts")).find(
        (x) => x.plan.project === r.plan.project,
      );
      start(d?.plan ?? { ...r.plan, project: key() }, d?.revision ?? 0, n);
      view(r.status === "saved" ? "edit" : "result");
      if (r.status === "saved" && d) view("result");
    } catch (e) {
      warn((e as Error).message);
    } finally {
      lock(false);
    }
  }
  async function back() {
    if (dirty && !(await save()) && !confirm(tr("草稿尚未保存，仍然离开？")))
      return;
    view("list");
    mark(false);
    problem("");
    choose(0);
    warn("");
    update();
  }
  async function remove(d: Draft) {
    if (!confirm(tr("删除草稿？已保存的版本和实测继续保留。"))) return;
    try {
      await api(
        "studio/drafts/" + d.plan.project + "?revision=" + d.revision,
        {},
        "DELETE",
      );
      update();
    } catch (e) {
      warn((e as Error).message);
    }
  }
  function pair(s: string, b: string) {
    const next = fresh(obj, s, b === s ? plan.symbol : b);
    patch({
      ...next,
      name: plan.name,
      source: plan.source,
      snapshot: plan.snapshot,
      ...costsOf(plan),
    });
  }
  async function run(op: string) {
    if (busy || (running && op !== "cancel") || (op === "run" && !can)) return;
    lock(true);
    warn("");
    try {
      if (op === "run" || op === "save") {
        if (dirty && !(await save())) return;
        const r = await api<{ id: number }>(
          "studio?run=" + (op === "run"),
          plan,
        );
        choose(r.id);
        preview("分段总览");
        view("result");
      } else {
        await api("studio/" + id + "/" + op, {});
        preview("分段总览");
      }
      update();
    } catch (e) {
      warn((e as Error).message);
    } finally {
      lock(false);
    }
  }
  const revisions = list.value ?? [];
  const versionsHere = revisions.filter(
    (r) => r.id === id || (r.project && r.project === plan.project),
  );
  const error = message || info.error || list.error || drafts.error;
  const snap = job?.plan;
  const changed =
    !!snap &&
    Object.keys(plan).some(
      (k) =>
        k !== "project" &&
        (k !== "packet" || !!plan.packet) &&
        JSON.stringify(plan[k as keyof Plan]) !==
          JSON.stringify(snap[k as keyof Plan]),
    );
  const parts = (
    [
      ["训练集", job?.report.train, "#e8eff8a6"],
      ["验证集", job?.report.validation, "#e1f4eda6"],
      ["样本外", job?.report.test, "#fff0d8a6"],
    ] as const
  ).flatMap(([name, data, color]) => (data ? [{ name, data, color }] : []));
  const result =
    parts.find((p) => p.name === segment)?.data ?? parts.at(-1)?.data;
  const latestFor = (d: Draft) =>
    revisions.find((v) => v.project === d.plan.project);
  if (tab === "list")
    return (
      <div className="library">
        <div className="hc-row">
          <h2>我的策略</h2>
          <small>{reason || "Python · ETF"}</small>
          {!admin && <button onClick={() => go("本地策略")}>本地策略</button>}
          <button className="hc-end" onClick={docs}>
            API 文档
          </button>
          <button className="primary" onClick={() => show("new")}>
            ＋ 新建策略
          </button>
        </div>
        {error && <p className="warning">{error}</p>}
        {drafts.value?.length ? (
          <Grid
            headers={["策略名称", "标的 / 基准", "更新日期", "最新版本", ""]}
            rows={drafts.value.map((d) => {
              const r = latestFor(d);
              return [
                <button
                  className="fx-link"
                  onClick={() => start(d.plan, d.revision, r?.id)}
                  translate="no"
                >
                  {d.plan.name}
                </button>,
                d.plan.symbol + " / " + d.plan.benchmark,
                d.updated.slice(0, 16).replace("T", " "),
                r ? (
                  <button onClick={() => open(r.id)}>
                    #{r.id} · {status[r.status]}
                  </button>
                ) : (
                  "—"
                ),
                <button aria-label="删除草稿" onClick={() => remove(d)}>
                  <Trash2 size={14} />
                </button>,
              ];
            })}
          />
        ) : (
          <div className="studio-empty">
            <FileCode2 size={30} />
            <b>从模板开始</b>
            <div className="hc-row">
              <button onClick={() => start(fresh(obj), 0, 0, true)}>
                岭回归轮动
              </button>
              <button
                onClick={() =>
                  start(
                    { ...fresh(obj), name: "趋势轮动", source: templates[1] },
                    0,
                    0,
                    true,
                  )
                }
              >
                趋势轮动
              </button>
            </div>
          </div>
        )}
        <div className="hc-row">
          <button
            onClick={() => {
              refresh();
              update();
            }}
          >
            刷新数据
          </button>
        </div>
        {revisions.length > 0 && (
          <>
            <h2>最近版本</h2>
            <Grid
              headers={["版本", "策略", "标的", "状态", "日期"]}
              rows={revisions.map((r) => [
                <button disabled={busy} onClick={() => open(r.id)}>
                  #{r.id} →
                </button>,
                r.name,
                r.symbol,
                status[r.status],
                r.end,
              ])}
            />
          </>
        )}
        {panel === "new" && (
          <Dialog title="新建策略" close={() => show("")}>
            <div className="hc-form">
              {["岭回归轮动", "趋势轮动", "空白策略"].map((n, i) => (
                <button
                  key={n}
                  onClick={() =>
                    start(
                      {
                        ...fresh(obj),
                        name: n,
                        source:
                          i === 0
                            ? fresh(obj).source
                            : i === 1
                              ? templates[1]
                              : "def on_close(ctx):\n    return None",
                      },
                      0,
                      0,
                      true,
                    )
                  }
                >
                  {n}
                </button>
              ))}
            </div>
          </Dialog>
        )}
      </div>
    );
  return (
    <>
      <div className="hc-row studio-bar">
        <button title="我的策略" aria-label="我的策略" onClick={back}>
          <ChevronLeft size={17} />
        </button>
        {tab === "edit" ? (
          <input
            aria-label="策略名称"
            maxLength={60}
            value={plan.name}
            onChange={(e) => patch({ name: e.target.value })}
          />
        ) : (
          <b translate="no">{job?.plan.name || plan.name}</b>
        )}
        <div className="switch">
          <Tabs
            options={["代码", "回测", "模拟实测"]}
            value={
              tab === "edit" ? "代码" : tab === "result" ? "回测" : "模拟实测"
            }
            onChange={(v) =>
              view(v === "代码" ? "edit" : v === "回测" ? "result" : "forward")
            }
          />
        </div>
        <div className="hc-row hc-end">
          {tab === "edit" ? (
            <>
              <button onClick={docs}>API 文档</button>
              <button
                disabled={busy || running}
                onClick={() => run("save")}
                title="保存版本"
              >
                <Save size={15} />
              </button>
              <button
                className="primary"
                disabled={!can || busy || running}
                title={reason || "Ctrl + Enter"}
                onClick={() => run("run")}
              >
                <Play size={14} />
                运行回测
              </button>
            </>
          ) : (
            <>
              {id > 0 && (
                <select
                  aria-label="策略版本"
                  value={id}
                  onChange={(e) => {
                    choose(+e.target.value);
                    preview("分段总览");
                    warn("");
                  }}
                >
                  {versionsHere.map((r) => (
                    <option key={r.id} value={r.id}>
                      #{r.id} · {status[r.status]}
                    </option>
                  ))}
                </select>
              )}
              {tab === "result" && job?.status === "complete" && !admin && (
                <button className="primary" onClick={() => view("forward")}>
                  转模拟实测 →
                </button>
              )}
              {running && (
                <button disabled={busy} onClick={() => run("cancel")}>
                  取消任务
                </button>
              )}
            </>
          )}
        </div>
      </div>
      {error && <div className="warning">{error}</div>}
      {tab === "edit" ? (
        <>
          <div className="hc-row filebar">
            <b>strategy.py</b>
            <small>{reason || saving}</small>
            <button className="hc-end" onClick={() => show("env")}>
              回测环境　{plan.symbol} / {plan.benchmark}　⌄
            </button>
          </div>
          {draftError && (
            <div className="warning">
              {draftError}{" "}
              <button
                onClick={() =>
                  start(
                    {
                      ...plan,
                      project: key(),
                      name: plan.name.slice(0, 55) + " 副本",
                    },
                    0,
                    0,
                    true,
                  )
                }
              >
                另存为新策略
              </button>
            </div>
          )}
          <div className="ide">
            <Suspense fallback={<p>载入中</p>}>
              <PythonEditor
                key={plan.project}
                value={plan.source}
                update={(source) => patch({ source })}
                run={() => run("run")}
                save={() => run("save")}
                error={changed ? undefined : job?.error}
              />
            </Suspense>
          </div>
          <div className="hc-row filebar">
            <b>输出</b>
            {job && (
              <small>
                #{id} · {status[job.status]} {changed ? "· 草稿已修改" : ""}
              </small>
            )}
            <small className="hc-end">
              {plan.source.split("\n").length} 行
            </small>
          </div>
          <pre className="ide-output" translate="no">
            {job?.error ||
              result?.logs.join("\n") ||
              tr("print 输出将在回测后显示")}
          </pre>
        </>
      ) : (
        <>
          {changed && job && (
            <div className="filebar">
              当前显示已保存的版本 #{id}，草稿内容与此版本不同。
            </div>
          )}
          {!job ? (
            <div className="studio-empty">
              {id ? "载入中" : "暂无回测版本"}
              <button onClick={() => view("edit")}>返回代码</button>
            </div>
          ) : tab === "forward" ? (
            <Forward
              key={id}
              job={job}
              access={access}
              admin={admin}
              account={account}
            />
          ) : (
            <>
              <div className="hc-row filebar">
                {parts.length ? (
                  <Tabs
                    options={["分段总览", ...parts.map((p) => p.name)]}
                    value={segment}
                    onChange={preview}
                  />
                ) : (
                  <b>{status[job.status]}</b>
                )}
                <button className="hc-end" onClick={() => show("details")}>
                  代码与参数
                </button>
                <button onClick={() => saveJson("strategy-" + id, job)}>
                  导出 JSON
                </button>
              </div>
              {!!job.report.overlap && (
                <div className="warning">
                  测试区间与 {job.report.overlap}{" "}
                  个已评估版本重叠，结果仅供比较。
                </div>
              )}
              {job.report.trainWarning && (
                <p className="warning">
                  训练期未生成净值 · {job.report.trainWarning}
                </p>
              )}
              {result && segment === "分段总览" ? (
                <Segments parts={parts} capital={job.plan.capital} />
              ) : result ? (
                <Report
                  key={id + segment}
                  data={result}
                  name={segment}
                  plan={job.plan}
                  explain={admin ? undefined : explain}
                  id={id}
                />
              ) : (
                <div className="studio-empty">
                  {job.error || status[job.status]}
                  {!running && (
                    <button onClick={() => view("edit")}>返回代码</button>
                  )}
                </div>
              )}
            </>
          )}
        </>
      )}
      {panel === "details" && job && (
        <Dialog
          wide
          title={"#" + id + " · " + job.hash.slice(0, 12)}
          close={() => show("")}
        >
          <div className="hc-row">
            <button
              onClick={() => start({ ...job.plan, project: key() }, 0, 0, true)}
            >
              复制为新策略
            </button>
          </div>
          <pre className="code-view" translate="no">
            {job.plan.source}
          </pre>
          <pre className="code-view" translate="no">
            {JSON.stringify({ ...job.plan, source: undefined }, null, 2)}
          </pre>
        </Dialog>
      )}
      {panel === "env" && (
        <Dialog title="回测环境" wide close={() => show("")}>
          <div className="et hc-form">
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
            <Parameters plan={plan} apply={patch} />
            <details className="explain">
              <summary>交易成本与仓位</summary>
              <Numbers values={costsOf(plan)} labels={costNames} edit={patch} />
            </details>
            <p>
              一次运行依次完成模型拟合、验证和样本外评估。训练仅接收标签已到期的样本。信号按收盘生成，下个交易日开盘模拟成交。
            </p>

            <button className="primary" onClick={() => show("")}>
              完成
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
function Parameters({
  plan,
  apply,
}: {
  plan: Plan;
  apply: (v: Partial<Plan>) => void;
}) {
  const [text, write] = useState(
      JSON.stringify(plan.parameters ?? {}, null, 2),
    ),
    [error, warn] = useState(false);
  return (
    <details className="explain">
      <summary>策略参数 · ctx.params</summary>
      <textarea
        translate="no"
        aria-label="ctx.params"
        style={{ width: "100%", fontFamily: "monospace" }}
        rows={5}
        value={text}
        onChange={(e) => {
          const t = e.target.value;
          write(t);
          try {
            const parameters = JSON.parse(t);
            if (
              !parameters ||
              typeof parameters !== "object" ||
              Array.isArray(parameters)
            )
              throw Error();
            apply({ parameters });
            warn(false);
          } catch {
            warn(true);
          }
        }}
      />
      {error && (
        <p className="warning">请输入 JSON 对象。当前仍使用上次有效参数。</p>
      )}
    </details>
  );
}

function costsOf(plan: typeof costs) {
  return Object.fromEntries(
    Object.keys(costs).map((k) => [k, plan[k as keyof typeof costs]]),
  );
}
function Report({
  data: r,
  name,
  plan,
  id,
  explain,
}: {
  data: Result;
  name: string;
  plan: Plan;
  id: number;
  explain?: Props["explain"];
}) {
  const [chart, set] = useState("累计收益"),
    [tab, view] = useState("调仓信号");
  const dates = r.series.map((s) => s.d);
  return (
    <div className="studio-report">
      <Metrics
        items={[
          ["策略收益", pct(r.stats.gain, 3)],
          ["基准收益", pct(r.benchmark.gain, 3)],
          ["超额收益", pct(r.stats.gain - r.benchmark.gain, 3)],
          ["最大回撤", pct(r.stats.dd, 3)],
          ["夏普比率", fmt(r.stats.sharpe ?? undefined, 3)],
        ]}
      />
      <div className="hc-row">
        <Tabs
          options={["累计收益", "权益", "回撤"]}
          value={chart}
          onChange={set}
        />
        <small>
          {plan.symbol} / {plan.benchmark}　·　{name}
        </small>
        {explain && (
          <button
            className="hc-end"
            onClick={() =>
              explain(
                "请解释 ETF 策略 #" +
                  id +
                  " " +
                  name +
                  " " +
                  plan.symbol +
                  " / " +
                  plan.benchmark +
                  " " +
                  dates[0] +
                  " — " +
                  dates.at(-1) +
                  " 策略收益 " +
                  pct(r.stats.gain, 3) +
                  " 基准 " +
                  pct(r.benchmark.gain, 3) +
                  " 回撤 " +
                  pct(r.stats.dd, 3) +
                  " 成交 " +
                  r.orders.length +
                  " 笔，说明样本局限。",
              )
            }
          >
            请智能体解释 →
          </button>
        )}
      </div>
      <Timeline
        key={chart}
        dates={dates}
        lines={
          chart === "回撤"
            ? [{ name: "回撤 %", data: r.series.map((t) => t.dd * 100) }]
            : (
                [
                  ["策略", "nav"],
                  ["基准", "benchmark"],
                ] as const
              ).map(([label, k]) => ({
                name: label + (chart === "权益" ? " CNY" : " %"),
                data: r.series.map((t) =>
                  chart === "权益" ? t[k] : (t[k] / plan.capital - 1) * 100,
                ),
              }))
        }
      />
      <div className="switch">
        <Tabs
          options={["调仓信号", "成交记录", "运行日志", "统计"]}
          value={tab}
          onChange={view}
        />
      </div>
      {tab === "成交记录" ? (
        <Trades rows={r.orders} />
      ) : tab === "运行日志" ? (
        <pre className="code-view" translate="no">
          {r.logs.join("\n") || "—"}
        </pre>
      ) : tab === "统计" ? (
        <Grid
          headers={[
            "年化",
            "佣金",
            "滑点及价差",
            "分红",
            "训练样本",
            "标签最晚到期",
          ]}
          rows={[
            [
              pct(r.stats.annual),
              fmt(r.fees),
              fmt(r.impact),
              fmt(r.income),
              r.training.count,
              r.training.mature || "—",
            ],
          ]}
        />
      ) : (
        <Grid
          headers={["信号日", "目标仓位", "对应成交日"]}
          rows={r.signals.map((s) => [
            s.d,
            s.target
              ? Object.entries(s.target)
                  .map(([k, v]) => k + " " + pct(v))
                  .join(" / ") || "清仓"
              : "跳过",
            r.orders.find((o) => o.signal === s.d)?.d || "—",
          ])}
        />
      )}
    </div>
  );
}

export type PaperSummary = {
  strategy?: { job: number; active: boolean };
  id: number;
  name: string;
  day: string;
  nav: number;
  mode: string;
  symbols: string[];
  pending: boolean;
};
type Binding = {
  active: boolean;
  message: string;
  config?: { source: string; job: number; mode: string };
  events: {
    config?: { source: string; job: number };
    day: string;
    state: string;
    target?: Record<string, number>;
  }[];
};
function Forward({
  job,
  access,
  admin,
  account,
}: {
  job: Run;
  access?: Access;
  admin: boolean;
  account: Props["account"];
}) {
  const [rev, tick] = useState(0),
    [selected, pick] = useState<number>(),
    [msg, warn] = useState(""),
    [busy, lock] = useState(false);
  const allowed = !!(
    access?.python &&
    (access.auto || access.observe) &&
    (!access.expires || access.expires * 1000 > Date.now())
  );
  const [choice, set] = useState<string>();
  const mode = choice ?? (access?.auto ? "auto" : "observe");
  const valid = job.status === "complete" && !admin;
  const list = useGet<PaperSummary[]>(valid ? "etf-paper" : "", rev);
  const ready = (list.value ?? []).filter(
    (a) =>
      a.mode === "daily" &&
      a.day >= job.plan.end &&
      [job.plan.symbol, job.plan.benchmark].every((c) => a.symbols.includes(c)),
  );
  const id =
    selected ??
    ready.find((v) => v.strategy?.job === job.id && v.strategy.active)?.id ??
    ready.find((v) => v.strategy?.job === job.id)?.id ??
    0;
  const a = ready.find((v) => v.id === id);
  const state = useGet<Binding>(id ? "automation/" + id : "", rev);
  const d = state.value,
    bound = d?.config?.source === "python" && d.config.job === job.id;
  const refresh = () => tick((n) => n + 1);
  useEffect(() => {
    if (!d?.active) return;
    const t = setInterval(refresh, 30000);
    return () => clearInterval(t);
  }, [d?.active]);
  async function submit(op: string) {
    lock(true);
    warn("");
    try {
      if (op === "create") {
        const p = job.plan,
          r = await api<{ id: number }>("etf-paper", {
            ...costsOf(p),
            versions: p.versions,
            mode: "daily",
            name: (p.name + " #" + job.id).slice(0, 40),
            rule: "fixed",
            benchmark: p.benchmark,
            weights: { [p.symbol]: 80 },
          });
        pick(r.id);
      } else {
        const cfg = bound ? d?.config : { mode, source: "python", job: job.id };
        if (
          !op &&
          !confirm(tr("确认将此版本绑定至模拟账户？已锁定的模拟订单不可撤回。"))
        )
          return;
        await api("automation/" + id + op, op ? {} : cfg);
      }
      refresh();
    } catch (e) {
      warn((e as Error).message);
    } finally {
      lock(false);
    }
  }
  if (!valid)
    return (
      <div className="studio-empty">
        {admin
          ? "管理员可运行分段回测。模拟实测使用个人账户。"
          : "请先完成分段回测"}
      </div>
    );
  return (
    <div className="forward-view">
      <h2>接入 ETF 模拟盘</h2>
      <div>
        策略版本{" "}
        <b translate="no">
          #{job.id} · {job.plan.name}
        </b>
      </div>
      <div>
        标的与基准{" "}
        <b>
          {job.plan.symbol} / {job.plan.benchmark}
        </b>
      </div>
      <div>
        模拟账户
        <div className="hc-row">
          <select
            aria-label="模拟账户"
            value={id ?? 0}
            onChange={(e) => {
              pick(+e.target.value);
              warn("");
            }}
          >
            {ready.map((v) => (
              <option key={v.id} value={v.id}>
                #{v.id} {v.name} {v.strategy ? " · #" + v.strategy.job : ""}
              </option>
            ))}
            <option value={0}>新建同参数账户</option>
          </select>
          {a && <button onClick={() => account(a.id)}>账户明细 →</button>}
        </div>
      </div>
      {!id ? (
        <div>
          初始资金 CNY<b>{fmt(job.plan.capital)}</b>
        </div>
      ) : (
        a && (
          <div>
            {a.day}　权益 CNY<b>{fmt(a.nav)}</b>
          </div>
        )
      )}
      {a && !bound && !d?.active && (
        <div>
          运行模式
          <select
            aria-label="运行模式"
            value={mode}
            onChange={(e) => set(e.target.value)}
          >
            {access?.auto && <option value="auto">自动模拟</option>}
            {access?.observe && <option value="observe">仅观察</option>}
          </select>
        </div>
      )}
      {bound && (
        <div>
          {d.config?.mode === "auto" ? "自动模拟" : "仅观察"}
          <b>{d.active ? "运行中" : "已暂停"}</b>
        </div>
      )}
      <p>
        交易日收盘后检查，最早下一交易日开盘模拟成交。实测绑定本次回测的代码和模型，后续修改草稿不会影响运行。
      </p>
      <p>
        {bound
          ? "沿用账户既有风控参数。"
          : "默认单品种上限 80%，现金保留 5%，回撤 10% 暂停。"}{" "}
        可在账户明细中查看风控与成交记录。
      </p>
      {(!allowed || msg || list.error || state.error || d?.message) && (
        <p className="warning">
          {msg ||
            list.error ||
            state.error ||
            (!allowed ? "模拟实测需管理员授权" : d?.message)}
        </p>
      )}
      {d?.active && !bound ? (
        <p>此账户已有其他策略运行，请先在账户明细中暂停。</p>
      ) : !id ? (
        <button
          className="primary"
          disabled={!allowed || busy || !list.value}
          onClick={() => submit("create")}
        >
          按回测参数开户
        </button>
      ) : (
        d &&
        a && (
          <div className="hc-row">
            {d.active ? (
              <>
                <button disabled={busy} onClick={() => submit("/sync")}>
                  立即检查
                </button>
                <button disabled={busy} onClick={() => submit("/pause")}>
                  暂停实测
                </button>
              </>
            ) : (
              <button
                className="primary"
                disabled={!allowed || busy || a.pending}
                onClick={() => submit("")}
              >
                {a.pending
                  ? "账户有待执行指令"
                  : bound
                    ? "恢复实测"
                    : "确认启用模拟实测"}
              </button>
            )}
            <button onClick={refresh}>刷新</button>
          </div>
        )
      )}
      {bound && d.events.length > 0 && (
        <Grid
          headers={["日期", "状态", "目标仓位"]}
          rows={d.events
            .filter(
              (e) => e.config?.source === "python" && e.config.job === job.id,
            )
            .slice(0, 8)
            .map((e) => [
              e.day,
              eventLabels[e.state] ?? e.state,
              e.target
                ? Object.entries(e.target)
                    .map(([k, w]) => k + " " + pct(w))
                    .join(" / ") || "现金"
                : "—",
            ])}
        />
      )}
    </div>
  );
}
export function originLabel(m: Member) {
  return tr(
    m.origin === "invite"
      ? "邀请码注册"
      : m.origin === "public"
        ? "自主注册"
        : "已有账户",
  );
}
export function grantLabel(m: Member) {
  return tr(
    !m.rights.research
      ? "未授权"
      : m.rights.expires && m.rights.expires * 1000 <= Date.now()
        ? "已过期"
        : "已授权",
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
          修改授权会取消运行中的任务并暂停每日计划。撤销研究权限会使已有令牌失效。管理员不能读取用户代码或持仓。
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
                    {m.login} · {originLabel(m)} · {grantLabel(m)} · {m.active}{" "}
                    个任务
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
export function Grant({ user, done }: { user: Member; done: () => void }) {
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
        <button
          onClick={() =>
            set({
              ...r,
              research: true,
              python: true,
              observe: true,
              auto: true,
              local: true,
              expires: 0,
            })
          }
        >
          全部开通
        </button>
        <button
          onClick={() =>
            set({
              ...r,
              research: false,
              python: false,
              observe: false,
              auto: false,
              local: false,
              expires: 0,
            })
          }
        >
          全部撤销
        </button>
        {(["research", "python", "observe", "auto", "local"] as const).map(
          (k, i) => (
            <label key={k} className="et-check">
              <input
                type="checkbox"
                checked={r[k]}
                onChange={(e) =>
                  set(
                    k === "research" && !e.target.checked
                      ? {
                          ...r,
                          research: false,
                          python: false,
                          observe: false,
                          auto: false,
                          local: false,
                        }
                      : { ...r, research: true, [k]: e.target.checked },
                  )
                }
              />
              {
                ["研究工作区", "Python 回测", "仅观察", "自动模拟", "本地策略"][
                  i
                ]
              }
            </label>
          ),
        )}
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
        labels={{ daily: "每日回测次数", slots: "同时运行账户数" }}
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

function Segments({
  parts,
  capital,
}: {
  parts: { name: string; data: Result; color: string }[];
  capital: number;
}) {
  const [chart, pick] = useState("累计收益");
  let nav = 1,
    benchmark = 1,
    high = 1;
  const series = parts.flatMap(({ data }) => {
    const points = data.series.map((p) => {
      const value = (nav * p.nav) / capital;
      high = Math.max(high, value);
      return {
        d: p.d,
        nav: value,
        benchmark: (benchmark * p.benchmark) / capital,
        dd: value / high - 1,
      };
    });
    nav = points.at(-1)!.nav;
    benchmark = points.at(-1)!.benchmark;
    return points;
  });
  return (
    <div className="studio-report">
      <div className="hc-row">
        <Tabs options={["累计收益", "回撤"]} value={chart} onChange={pick} />
        <small>
          各段按相同本金独立起算，图中按收益率衔接。训练集为样本内拟合，不能代表未来收益。
        </small>
      </div>
      <Timeline
        key={chart}
        dates={series.map((r) => r.d)}
        bands={parts.map(({ name, data, color }) => ({
          name,
          color,
          start: data.series[0].d,
          end: data.series.at(-1)!.d,
        }))}
        lines={
          chart === "回撤"
            ? [{ name: "回撤 %", data: series.map((r) => 100 * r.dd) }]
            : [
                { name: "策略 %", data: series.map((r) => 100 * (r.nav - 1)) },
                {
                  name: "基准 %",
                  data: series.map((r) => 100 * (r.benchmark - 1)),
                },
              ]
        }
      />
      <Grid
        headers={[
          "区间",
          "起始日",
          "结束日",
          "策略收益",
          "基准收益",
          "年化",
          "最大回撤",
          "夏普比率",
          "成交笔数",
        ]}
        rows={parts.map(({ name, data: r }) => [
          name,
          r.series[0].d,
          r.series.at(-1)!.d,
          pct(r.stats.gain),
          pct(r.benchmark.gain),
          pct(r.stats.annual),
          pct(r.stats.dd),
          fmt(r.stats.sharpe ?? undefined, 3),
          r.orders.length,
        ])}
      />
    </div>
  );
}
