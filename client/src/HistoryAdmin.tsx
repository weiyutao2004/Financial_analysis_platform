import { useEffect, useState } from "react";
import { api, Panel, Metrics, fmt } from "./common";
import { tr } from "./i18n";

type Stats = {
  bars: number;
  empty: number;
  skipped: number;
  missing: number;
  diff: number;
  checked: number;
  bad: number;
  flagged: string[];
};
type Job = {
  mode: string;
  state: string;
  error: string;
  summary: Record<string, Stats>;
  index: number;
  total: number;
  current: string;
  start: string;
  end: string;
};
type Inventory = {
  symbols: string[];
  catalog: {
    symbol: string;
    first: number;
    last: number;
    bars: number;
    size: number;
    days: number;
    gaps: number;
  }[];
  job: Job | null;
};
const date = (n: number) =>
  new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const utc = (n: number) =>
  new Date(n * 1000).toISOString().slice(0, 16).replace("T", " ");
const states: Record<string, string> = {
  running: "下载任务进行中",
  paused: "已暂停",
  done: "已完成",
  error: "任务中断",
};
const modes: Record<string, string> = {
  download: "增量下载",
  check: "核对源数据",
  repair: "重拉补缺",
};

export function HistoryAdmin() {
  const [data, show] = useState<Inventory>(),
    [selected, pick] = useState<string[]>([]),
    [start, from] = useState(date(365)),
    [end, to] = useState(date(1)),
    [error, fail] = useState(""),
    [busy, set] = useState(false);
  const job = data?.job,
    running = job?.state === "running",
    catalog = data?.catalog || [];
  async function load() {
    show(await api<Inventory>("admin/history"));
  }
  useEffect(() => {
    const reload = () => load().catch((e) => fail(e.message));
    reload();
    const timer = setInterval(reload, running ? 1500 : 20000);
    return () => clearInterval(timer);
  }, [running]);
  const warn = selected.some((s) => !data?.symbols.includes(s));
  const blocked =
    busy ||
    running ||
    !selected.length ||
    !start ||
    !end ||
    end < start ||
    end > date(1);
  async function send(op: string) {
    const command = ["pause", "resume", "remove"].includes(op);
    if (
      op === "remove" &&
      !confirm(
        tr("确认清理所选日期的共享分钟数据？已建立的训练副本保留。") +
          "\n" +
          selected.join(", ") +
          "\n" +
          start +
          " — " +
          end,
      )
    )
      return;
    if (
      !command &&
      job &&
      ["paused", "error"].includes(job.state) &&
      !confirm(tr("新建任务将替换当前续传进度，已保存的数据保留。"))
    )
      return;
    set(true);
    fail("");
    try {
      const range = { start, end, symbols: selected };
      await api(
        "admin/history" + (command ? "/" + op : ""),
        !command
          ? { ...range, mode: op }
          : op === "remove"
            ? { ...range, confirm: "DELETE" }
            : {},
      );
      await load();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      set(false);
    }
  }
  return (
    <div className="stack">
      <Metrics
        items={[
          ["已存品种", String(catalog.length)],
          [
            "分钟记录",
            fmt(
              catalog.reduce((n, r) => n + r.bars, 0),
              0,
            ),
          ],
          [
            "压缩数据量",
            fmt(catalog.reduce((n, r) => n + r.size, 0) / 1048576) + " MiB",
          ],
          [
            "日内缺口（分钟）",
            fmt(
              catalog.reduce((n, r) => n + r.gaps, 0),
              0,
            ),
          ],
        ]}
      />
      <Panel
        title="历史行情管理"
        actions={<span className="tag">OANDA Practice · M1 · UTC</span>}
      >
        <div className="lab-form">
          {!data?.symbols.length && (
            <div className="warning">请先在行情接入配置所选品种</div>
          )}
          <div className="tools">
            {[
              ...new Set([
                ...(data?.symbols || []),
                ...catalog.map((x) => x.symbol),
              ]),
            ].map((s) => (
              <button
                className={selected.includes(s) ? "primary" : ""}
                aria-pressed={selected.includes(s)}
                key={s}
                onClick={() =>
                  pick(
                    selected.includes(s)
                      ? selected.filter((t) => t !== s)
                      : [...selected, s],
                  )
                }
              >
                {s.replace("_", "/")}
                {!data?.symbols.includes(s) ? " *" : ""}
              </button>
            ))}
          </div>
          <div className="tools">
            <label>
              开始日期
              <input
                type="date"
                max={end}
                value={start}
                onChange={(e) => from(e.target.value)}
              />
            </label>
            <label>
              结束日期
              <input
                type="date"
                max={date(1)}
                value={end}
                onChange={(e) => to(e.target.value)}
              />
            </label>
            {[7, 30, 90, 365].map((n) => (
              <button
                key={n}
                onClick={() => {
                  from(date(n));
                  to(date(1));
                }}
              >
                {n} 天
              </button>
            ))}
          </div>
          <div className="tools">
            {Object.entries(modes).map(([mode, label]) => (
              <button
                key={mode}
                disabled={blocked || warn}
                className={mode === "download" ? "primary" : ""}
                onClick={() => send(mode)}
              >
                {label}
              </button>
            ))}
            <button
              disabled={blocked}
              className="danger"
              onClick={() => send("remove")}
            >
              清理所选区间
            </button>
          </div>
          <small>
            仅下载选中品种的完整 UTC
            日期。增量下载跳过已存日期，补缺会重新请求并合并。核对时比较本地与重拉的
            M1，并对照独立 M5
            的买价、卖价及中间价。星号品种已取消订阅，仅可清理。
          </small>
          {error && (
            <p className="warning" role="alert">
              {error}
            </p>
          )}
        </div>
      </Panel>
      {job && (
        <Panel
          title={tr(modes[job.mode]) + " · " + tr(states[job.state])}
          actions={
            <div className="tools">
              <span>
                {job.index} / {job.total}
              </span>
              {running ? (
                <button disabled={busy} onClick={() => send("pause")}>
                  暂停
                </button>
              ) : job.state !== "done" ? (
                <button disabled={busy} onClick={() => send("resume")}>
                  继续任务
                </button>
              ) : null}
            </div>
          }
        >
          <div className="lab-form">
            <small>
              {job.start} — {job.end}　{job.current}
            </small>
            <progress max={job.total} value={job.index} />
          </div>
          {job.error && <p className="warning">{job.error}</p>}
          <div className="scroll">
            <table>
              <thead>
                <tr>
                  {[
                    "货币对",
                    "读取根数",
                    "空白日",
                    "跳过日",
                    "缺口分钟",
                    "M1 差异",
                    "M5 对照数",
                    "M5 差异",
                    "待核日期（前 20 天）",
                  ].map((k) => (
                    <th key={k}>{k}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {Object.entries(job.summary).map(([s, v]) => (
                  <tr key={s}>
                    <td>{s.replace("_", "/")}</td>
                    <td>{v.bars}</td>
                    <td>{v.empty}</td>
                    <td>{v.skipped}</td>
                    <td>{v.missing}</td>
                    <td>{job.mode === "check" ? v.diff : "—"}</td>
                    <td>{v.checked || "—"}</td>
                    <td>{v.checked ? v.bad : "—"}</td>
                    <td>{v.flagged.join(" · ") || "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <small>
            没有对照样本时无法验证一致性。空白日可能包含周末或休市日。
          </small>
        </Panel>
      )}
      <Panel title="存储明细">
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "货币对",
                  "首条 UTC",
                  "末条 UTC",
                  "有数据天数",
                  "分钟记录",
                  "缺口分钟",
                  "MiB",
                ].map((k) => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {catalog.map((r) => (
                <tr key={r.symbol}>
                  <td>{r.symbol.replace("_", "/")}</td>
                  <td>{utc(r.first)}</td>
                  <td>{utc(r.last)}</td>
                  <td>{r.days}</td>
                  <td>{r.bars}</td>
                  <td>{r.gaps}</td>
                  <td>{fmt(r.size / 1048576, 3)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <small>
          按每日首末报价之间缺少的分钟计数，不插值。数据量只含压缩行情，不含索引和个人训练副本。
        </small>
      </Panel>
    </div>
  );
}
