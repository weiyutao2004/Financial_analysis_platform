import { useRef, useState } from "react";
import { ChevronLeft, KeyRound, Download } from "lucide-react";
import { api, fmt, Panel, Tabs, Metrics } from "./common";
import { Grid, useGet, pct, Timeline } from "./EtfShared";
import { saveJson, Trades, type Order } from "./ResearchLab";
import { Modes } from "./ResearchTools";
import { eventLabels } from "./EtfPaper";
import type { Access, PaperSummary } from "./Studio";
import { tr } from "./i18n";

const root = "local/v1/";
const id = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4)), (v) =>
    v.toString(16).padStart(8, "0"),
  ).join("");
type Summary = {
  matched?: boolean | null;
  scope?: string;
  id: string;
  name: string;
  number: number;
  project: string;
  mode: "A" | "B";
  symbol: string;
  benchmark: string;
  start: string;
  end: string;
  created: string;
  frozen?: string;
};
type Mark = {
  d: string;
  nav: number;
  benchmark?: number;
  cash?: number;
  due?: number;
  fees?: number;
  orders?: Order[];
};
type Signal = { d: string; target: Record<string, number> | null };
type Diff = {
  match: boolean;
  scope: string;
  days: number;
  first: string | null;
  differences: {
    day: string;
    segment: string;
    group: string;
    field: string;
    local: unknown;
    cloud: unknown;
  }[];
};
type Segment = {
  series: Mark[];
  signals: Signal[];
  orders: Order[];
  stats: Record<string, unknown>;
  spec?: { features: [string, number, number][] };
};
type Version = {
  verification?: Diff;
  id: string;
  number: number;
  digest: string;
  frozen?: string;
  manifest: {
    packet?: string;
    project: string;
    mode: "A" | "B";
    capital: number;
    costs: Record<string, number>;
    versions: Record<string, number>;
    source?: string;
    code_sha256: string;
    every: number;
    end: string;
  };
  report: Segment & {
    train?: Segment;
    validation?: Segment;
    test?: Segment;
    trace?: Record<
      string,
      {
        d: string;
        x: (number | null)[];
        decision: boolean;
        fees: number;
        impact: number;
      }[]
    >;
    provenance?: Record<string, unknown>;
  };
};
type Run = {
  id: string;
  version: string;
  book: number;
  state: string;
  message: string;
  created: string;
};
type Result = Run & {
  settings: Record<string, unknown>;
  series: Mark[];
  decisions: {
    day: string;
    next: string;
    target: Signal["target"];
    state: string;
  }[];
};
const modeName = { A: "A · 云端托管", B: "B · 本地执行" };
const states: Record<string, string> = {
  auto: "自动模拟",
  observe: "仅观察",
  paused: "已暂停",
  stopped: "已停止",
};
const weights = (target: Signal["target"]) =>
  target
    ? Object.entries(target)
        .map(([key, v]) => key + " " + pct(v))
        .join(" / ") || "清仓"
    : "跳过";
function Raw({ value }: { value: unknown }) {
  return (
    <pre className="code-view" translate="no">
      {JSON.stringify(value, null, 2)}
    </pre>
  );
}
function Curve({ series, base }: { series: Mark[]; base: number }) {
  const gain = (nav: number) => (base > 0 ? 100 * (nav / base - 1) : null);
  return (
    <Timeline
      dates={series.map((p) => p.d)}
      lines={[
        { name: "策略 %", data: series.map((p) => gain(p.nav)) },
        ...(series.some((p) => typeof p.benchmark === "number")
          ? [
              {
                name: "基准 %",
                data: series.map((p) =>
                  typeof p.benchmark === "number" ? gain(p.benchmark) : null,
                ),
              },
            ]
          : []),
      ]}
    />
  );
}
function Daily({ points }: { points: Mark[] }) {
  return (
    <Grid
      headers={["日期", "权益", "可用现金", "应收分红", "佣金"]}
      rows={points
        .slice()
        .reverse()
        .map((p) => [p.d, fmt(p.nav), fmt(p.cash), fmt(p.due), fmt(p.fees)])}
    />
  );
}
function Backtest({ version: v }: { version: Version }) {
  const [view, select] = useState("调仓信号");
  const [part, pick] = useState("样本外");
  const segment =
    part === "训练" ? "train" : part === "验证" ? "validation" : "test";
  const r = v.manifest.packet ? v.report[segment]! : v.report,
    last = r.series.at(-1)!;
  const trace = v.manifest.packet ? v.report.trace?.[segment] : undefined;
  const value = (k: string) =>
    typeof r.stats[k] === "number" ? (r.stats[k] as number) : undefined;
  return (
    <>
      <div className="hc-row">
        {v.manifest.packet ? (
          <Tabs
            options={
              v.report.train ? ["训练", "验证", "样本外"] : ["验证", "样本外"]
            }
            value={part}
            onChange={pick}
          />
        ) : (
          <small>用户上传 · 使用本地成交假设</small>
        )}
        <button
          className="hc-end"
          onClick={() => saveJson("backtest-" + v.id, v.report)}
        >
          原始报告
        </button>
      </div>
      <Metrics
        items={[
          ["初始资金", fmt(v.manifest.capital)],
          ["期末权益", fmt(last.nav)],
          ["策略收益", pct(value("gain") ?? last.nav / v.manifest.capital - 1)],
          ["最大回撤", pct(value("dd"))],
          ["夏普比率", fmt(value("sharpe"), 3)],
        ]}
      />
      <Curve series={r.series} base={v.manifest.capital} />
      <Tabs
        options={[
          "调仓信号",
          ...(trace ? ["逐日因子"] : []),
          "成交明细",
          "每日净值",
          "绩效指标",
          "完整报告",
        ]}
        value={view}
        onChange={select}
      />
      {view === "逐日因子" && trace ? (
        <Grid
          headers={[
            "日期",
            "调仓日",
            ...(r.spec?.features ?? []).map(
              ([key, w, l], i) =>
                "x[" + i + "] " + key + " (" + w + ", " + l + ")",
            ),
          ]}
          rows={trace.map((t) => [
            t.d,
            t.decision ? "✓" : "—",
            ...t.x.map((x) => (x == null ? "—" : String(x))),
          ])}
        />
      ) : view === "完整报告" ? (
        <Raw value={r} />
      ) : view === "绩效指标" ? (
        <Raw value={r.stats} />
      ) : view === "每日净值" ? (
        <Daily
          points={r.series.map((row, i) => ({
            ...row,
            ...trace?.[i],
          }))}
        />
      ) : view === "成交明细" ? (
        <Trades rows={r.orders} />
      ) : (
        <Grid
          headers={["信号日", "目标仓位"]}
          rows={r.signals.map((row) => [row.d, weights(row.target)])}
        />
      )}
    </>
  );
}
type Submit = (
  key: string,
  path: string,
  args: object,
  done?: (result: Run) => void,
) => Promise<void>;
function Forward({
  v,
  runs,
  rev,
  submit,
  account,
  token,
  busy,
}: {
  v: Version;
  runs: Run[];
  rev: number;
  submit: Submit;
  account: (n: number) => void;
  token: (s: string) => void;
  busy: boolean;
}) {
  const [book, pick] = useState(0),
    [selected, show] = useState(""),
    [action, mode] = useState("observe");
  const accounts = useGet<PaperSummary[]>("etf-paper", rev);
  const choices = (accounts.value ?? []).filter(
    (a) =>
      a.mode === "daily" &&
      a.day >= v.manifest.end &&
      a.symbols.length === Object.keys(v.manifest.versions).length &&
      a.symbols.every((k) => k in v.manifest.versions),
  );
  const bound = runs.find((r) => r.book === book && r.state !== "stopped");
  const history = runs.filter((r) => r.version === v.id);
  const current = history.find((r) => r.id === selected) ?? history[0];
  const { value: r, error } = useGet<Result>(
    current ? root + "runs/" + current.id : "",
    rev,
  );
  const change = (op: string) =>
    current && submit("state", "runs/" + current.id + "/state", { action: op });
  const start = () => {
    if (!confirm(tr("确认绑定冻结版本？已有账户沿用账户成本与持仓。"))) return;
    void submit(
      "deploy",
      "runs",
      { version: v.id, book: book || null, replace: bound?.id, action },
      (run) => {
        show(run.id);
        pick(0);
      },
    );
  };
  const active = r && r.state !== "stopped";
  return (
    <>
      {v.frozen ? (
        <details open={!history.length} className="explain">
          <summary>新建或切换实测</summary>
          <div className="tools">
            <select
              aria-label="模拟账户"
              value={book}
              onChange={(e) => pick(+e.target.value)}
            >
              <option value="0">新建 ETF 日线账户</option>
              {choices.map((a) => (
                <option key={a.id} value={a.id} disabled={a.pending}>
                  #{a.id} · {a.name} · {fmt(a.nav)}
                </option>
              ))}
            </select>
            <select
              aria-label="运行方式"
              value={action}
              onChange={(e) => mode(e.target.value)}
            >
              <option value="observe">仅观察</option>
              <option value="auto">自动模拟</option>
            </select>
            <button
              className="primary"
              onClick={start}
              disabled={busy || !!(bound && bound.state !== "paused")}
            >
              {bound ? "切换至本版本" : "绑定账户"}
            </button>
          </div>
          <small>
            {bound && bound.state !== "paused" ? "请先暂停当前实测。" : ""}{" "}
            单只上限 80% · 预留现金 5% · 回撤 10% 暂停 · 换手上限 200%
          </small>
        </details>
      ) : (
        <p>冻结版本后可绑定模拟账户。</p>
      )}
      {(accounts.error || error) && (
        <p className="warning">{accounts.error || error}</p>
      )}
      {!!history.length && (
        <div className="tools">
          <select
            aria-label="实测记录"
            value={current?.id}
            onChange={(e) => show(e.target.value)}
          >
            {history.map((s) => (
              <option key={s.id} value={s.id}>
                #{s.book} · {states[s.state]} · {s.created.slice(0, 16)}
              </option>
            ))}
          </select>
          {active && (
            <>
              {r.state !== "observe" && (
                <button disabled={busy} onClick={() => change("observe")}>
                  仅观察
                </button>
              )}
              {r.state !== "auto" && (
                <button
                  disabled={busy}
                  onClick={() =>
                    confirm(tr("启用自动模拟？计划锁定后不可撤回。")) &&
                    change("auto")
                  }
                >
                  启用
                </button>
              )}
              {r.state !== "paused" && (
                <button disabled={busy} onClick={() => change("pause")}>
                  暂停
                </button>
              )}
              <button
                disabled={busy}
                onClick={() =>
                  confirm(tr("停止后保留历史记录，需重新绑定才能运行。")) &&
                  change("stop")
                }
              >
                停止
              </button>
              {v.manifest.mode === "B" && (
                <button onClick={() => token(r.id)}>Agent 令牌</button>
              )}
              <button onClick={() => account(r.book)}>查看账户 →</button>
            </>
          )}
        </div>
      )}
      {r && <Cloud r={r} />}
    </>
  );
}
function Cloud({ r }: { r: Result }) {
  const [view, pick] = useState("每日决策");
  const first = r.series[0],
    last = r.series.at(-1)!;
  return (
    <>
      <div className="hc-row">
        <small>云端模拟 · {r.message}</small>
        <button
          className="hc-end"
          onClick={() => saveJson("forward-" + r.id, r)}
        >
          导出实测
        </button>
      </div>
      <small translate="no">
        HENGCHUAN_VERSION={r.version}
        <br />
        HENGCHUAN_RUN={r.id}
      </small>
      <Metrics
        items={[
          ["起始权益", fmt(first.nav)],
          ["最新权益", fmt(last.nav)],
          ["实测盈亏", fmt(last.nav - first.nav)],
          ["实测收益", pct(first.nav ? last.nav / first.nav - 1 : null)],
          ["佣金", fmt((last.fees ?? 0) - (first.fees ?? 0))],
        ]}
      />
      {r.series.length > 1 && <Curve series={r.series} base={first.nav} />}
      <Tabs
        options={["每日决策", "每日净值", "成交明细", "实测配置"]}
        value={view}
        onChange={pick}
      />
      {view === "每日净值" ? (
        <Daily points={r.series} />
      ) : view === "成交明细" ? (
        <Trades rows={r.series.flatMap((p) => p.orders ?? [])} />
      ) : view === "实测配置" ? (
        <Raw value={r.settings} />
      ) : (
        <Grid
          headers={["信号日", "执行日", "状态", "目标仓位"]}
          rows={r.decisions
            .slice()
            .reverse()
            .map((d) => [
              d.day,
              d.next,
              eventLabels[d.state] ?? d.state,
              d.target === undefined ? "—" : weights(d.target),
            ])}
        />
      )}
    </>
  );
}
export function LocalStudio({
  account,
  token,
  go,
}: {
  account: (id: number) => void;
  token: (run: string) => void;
  go: (s: string) => void;
}) {
  const [rev, refresh] = useState(0),
    [selected, open] = useState(""),
    [tab, view] = useState("回测报告"),
    [busy, wait] = useState(false),
    [error, warn] = useState("");
  const requests = useRef(new Map<string, string>());
  const versions = useGet<Summary[]>(root + "versions", rev),
    runs = useGet<Run[]>(root + "runs", rev),
    access = useGet<Access>("studio/access", rev);
  const rows = versions.value ?? [],
    current = rows.find((r) => r.id === selected);
  const detail = useGet<Version>(
    selected ? root + "versions/" + selected : "",
    rev,
  );
  const v = detail.value;
  const canWrite =
    access.value?.local &&
    (!access.value.expires || Date.now() < access.value.expires * 1000);
  const needsRuntime =
    v?.manifest.mode === "A" &&
    (!access.value?.python || !access.value?.runtime);
  function select(value: string) {
    open(value);
    view("回测报告");
    warn("");
  }
  const submit: Submit = async (kind, path, args, done) => {
    const op = JSON.stringify([path, args]);
    const request_id = requests.current.get(op) ?? id();
    requests.current.set(op, request_id);
    wait(true);
    warn("");
    try {
      const r = await api<Run>(
        root + path,
        kind === "freeze" ? args : { ...args, request_id },
      );
      requests.current.delete(op);
      done?.(r);
      refresh((n) => n + 1);
    } catch (e) {
      warn((e as Error).message);
    } finally {
      wait(false);
    }
  };
  const projects = Array.from(new Set(rows.map((r) => r.project))).map(
    (k) =>
      rows
        .filter((r) => r.project === k)
        .sort((a, b) => b.number - a.number)[0],
  );
  const issue =
    error || versions.error || detail.error || runs.error || access.error;
  return (
    <div className="et stack local-studio">
      <div className="hc-row">
        {selected && (
          <button onClick={() => select("")}>
            <ChevronLeft size={16} /> 本地策略
          </button>
        )}
        <h2 translate="no">{current?.name || tr("本地策略")}</h2>
        {current && (
          <select
            aria-label="策略版本"
            value={selected}
            onChange={(e) => select(e.target.value)}
          >
            {rows
              .filter((r) => r.project === current.project)
              .map((r) => (
                <option key={r.id} value={r.id}>
                  V{r.number} · {modeName[r.mode]}
                </option>
              ))}
          </select>
        )}
        <button className="hc-end" onClick={() => refresh((n) => n + 1)}>
          刷新
        </button>
        <button onClick={() => token("")}>
          <KeyRound size={15} /> 令牌管理
        </button>
        <button onClick={() => go("Python SDK")}>
          <Download size={15} /> Python SDK
        </button>
      </div>
      {issue && <p className="warning">{issue}</p>}
      {access.value && !canWrite && (
        <p className="warning">上传与实测需管理员授权本地策略。</p>
      )}
      {access.value && needsRuntime && !v?.frozen && (
        <p className="warning">冻结托管版本需 Python 授权与 WASI 运行环境。</p>
      )}
      {!selected ? (
        <Panel title="策略项目">
          <Modes />
          {projects.length ? (
            <Grid
              headers={[
                "项目",
                "执行模式",
                "最新版本",
                "标的 / 基准",
                "回测区间",
                "一致性",
                "状态",
                "",
              ]}
              rows={projects.map((row) => [
                <button
                  className="fx-link"
                  onClick={() => select(row.id)}
                  translate="no"
                >
                  {row.name}
                </button>,
                modeName[row.mode],
                "V" + row.number,
                row.symbol + " / " + row.benchmark,
                row.start + " — " + row.end,
                tr(
                  row.matched == null
                    ? "未验证"
                    : row.matched
                      ? row.scope === "full"
                        ? "完整通过"
                        : "账本通过"
                      : "存在差异",
                ),
                row.frozen ? "已冻结" : "待确认",
                <button onClick={() => select(row.id)}>查看报告</button>,
              ])}
            />
          ) : (
            <div className="studio-empty">
              <h3>从本地 Python 上传策略</h3>
              <p>
                下载 SDK，创建策略令牌，在 IDE 中运行上传示例。A
                模式由云端托管，B 模式由本地 Agent 发送目标权重。
              </p>
            </div>
          )}
        </Panel>
      ) : (
        v && (
          <Panel
            title={modeName[v.manifest.mode]}
            actions={
              <div className="tools">
                {v.frozen ? (
                  <>
                    <span className="tag">已冻结</span>
                    <button
                      className="primary"
                      onClick={() => view("模拟实测")}
                    >
                      转模拟实测 →
                    </button>
                  </>
                ) : (
                  <button
                    disabled={busy || !canWrite || needsRuntime}
                    className="primary"
                    onClick={() =>
                      confirm(tr("冻结后不可修改。调整策略需上传新版本。")) &&
                      submit("freeze", "versions/" + v.id + "/freeze", {
                        digest: v.digest,
                      })
                    }
                  >
                    冻结版本
                  </button>
                )}
              </div>
            }
          >
            <div className="stack">
              <Tabs
                options={["回测报告", "一致性验证", "版本详情", "模拟实测"]}
                value={tab}
                onChange={view}
              />
              {tab === "回测报告" ? (
                <Backtest key={v.id} version={v} />
              ) : tab === "一致性验证" ? (
                <Verification
                  v={v}
                  disabled={busy || !canWrite || needsRuntime}
                  submit={() =>
                    submit("verify", "versions/" + v.id + "/verify", {})
                  }
                />
              ) : tab === "版本详情" ? (
                <>
                  <small translate="no">HENGCHUAN_VERSION={v.id}</small>
                  <small translate="no">SHA256 · {v.digest}</small>
                  <button onClick={() => saveJson("strategy-" + v.id, v)}>
                    下载完整版本
                  </button>
                  <Raw value={v.manifest} />
                </>
              ) : (
                <Forward
                  key={v.id}
                  {...{ v, submit, rev, account, token, busy }}
                  runs={runs.value ?? []}
                />
              )}
            </div>
          </Panel>
        )
      )}
    </div>
  );
}

function Verification({
  v,
  submit,
  disabled,
}: {
  v: Version;
  submit: () => void;
  disabled: boolean;
}) {
  const [error, warn] = useState("");
  const diff = v.verification;
  if (!v.manifest.packet)
    return <p>该版本没有官方快照清单。请使用新版 Kit 生成报告后上传。</p>;
  const scope =
    v.manifest.mode === "A"
      ? "云端独立运行相同源码、参数和冻结快照，逐日对比因子、信号、成交、费用和净值。"
      : "云端只使用提交的目标权重重放交易并核对账本。不会上传代码，也无法确认私有模型的信号。";
  return (
    <div className="stack">
      <p>{tr(scope)}</p>
      <div className="tools">
        {diff ? (
          <>
            <strong className={diff.match ? "" : "warning"}>
              {tr(
                diff.match
                  ? diff.scope === "full"
                    ? "完整一致性通过"
                    : "账本一致性通过"
                  : "存在差异",
              )}
            </strong>
            <span>
              {diff.days} {tr("个交易日")} · {diff.differences.length}{" "}
              {tr("处差异")}
            </span>
            {diff.first && (
              <b>
                {tr("首次差异")} {diff.first}
              </b>
            )}
            <button onClick={() => saveJson("comparison-" + v.id, diff)}>
              下载差异报告
            </button>
            <button
              onClick={async () => {
                try {
                  saveJson(
                    "verification-" + v.id,
                    await api(root + "versions/" + v.id + "/verification"),
                  );
                } catch (e) {
                  warn((e as Error).message);
                }
              }}
            >
              下载云端复核记录
            </button>
          </>
        ) : (
          <button className="primary" onClick={submit} disabled={disabled}>
            开始验证
          </button>
        )}
      </div>
      {error && <p className="warning">{error}</p>}
      {!!diff?.differences.length && (
        <Grid
          headers={["日期", "区间", "类别", "字段", "本地", "云端"]}
          rows={diff.differences.map((r) => [
            r.day || "—",
            r.segment,
            r.group,
            r.field,
            JSON.stringify(r.local),
            JSON.stringify(r.cloud),
          ])}
        />
      )}
      <details>
        <summary>运行清单</summary>
        <Raw value={v.report.provenance} />
      </details>
    </div>
  );
}
