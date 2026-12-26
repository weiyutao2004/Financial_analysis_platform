import { useRef, useState, useEffect } from "react";
import { Clock3, RefreshCw } from "lucide-react";
import { api, Panel, Metrics, fmt, time } from "./common";
import { RateMaintenance } from "./RateMaintenance";
import { tr } from "./i18n";
type Pair = {
  symbol: string;
  home: boolean;
  archive: boolean;
  repair: boolean;
  keep: number;
};
type Config = {
  enabled: boolean;
  pairs: Pair[];
  lookback: number;
  interval: number;
  daily: string;
  audit: string;
  recent: number;
  weekly: number;
  snapshots: boolean;
  snapshotAt: string;
};
type RecordRow = {
  symbol: string;
  at: number;
  day: string;
  kind: string;
  status: string;
  error?: string;
  retry?: number;
  bars?: number;
  added?: number;
  changed?: number;
  checked?: number;
  bad?: number;
  missing?: number;
  ranges?: number[][];
  absent?: number[];
  different?: number[];
  absentCount?: number;
  diff?: number;
  before?: number;
  removed?: number;
  snapshot?: number;
  problems?: string[];
};
type Report = {
  config: Config;
  symbols: string[];
  current?: RecordRow;
  manual: boolean;
  queued: boolean;
  logs: RecordRow[];
  issues: RecordRow[];
  errors: RecordRow[];
  summary: Record<
    string,
    {
      size?: number;
      last?: number;
      reviews: number;
      checked: number;
      bad: number;
    }
  >;
  free: number;
  total: number;
};
const labels: Record<string, string> = {
  minutes: "盘中增量",
  daily: "每日归档",
  audit: "近期核对",
  weekly: "每周深度核对",
  purge: "到期清理",
  snapshot: "多市场快照",
  ok: "已完成",
  idle: "暂无新增",
  closed: "周末空白",
  review: "待核实",
  repaired: "已修复",
  error: "等待处理",
};
const moment = (stamp?: number) =>
  stamp ? time(new Date(stamp * 1000).toISOString()) : "—";
const utc = (v: number) => new Date(v * 1000).toISOString().slice(11, 16);
const name = (v: string) => v.replace("_", "/");
const endpoint = "admin/maintenance";
function init(data: Report): Config {
  return {
    ...data.config,
    pairs: data.symbols.map(
      (symbol) =>
        data.config.pairs.find((p) => p.symbol === symbol) ?? {
          symbol,
          home: true,
          archive: false,
          repair: true,
          keep: 0,
        },
    ),
  };
}
function Check({
  value,
  label,
  change,
  disabled = false,
}: {
  value: boolean;
  label: string;
  change: (v: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <label className="maint-switch">
      <input
        aria-label={tr(label)}
        type="checkbox"
        checked={value}
        disabled={disabled}
        onChange={(e) => change(e.target.checked)}
      />
      {label.includes("/") ? null : tr(label)}
    </label>
  );
}
function columns(keys: string[]) {
  return (
    <thead>
      <tr>
        {keys.map((k) => (
          <th key={k}>{tr(k)}</th>
        ))}
      </tr>
    </thead>
  );
}
type Compare = {
  symbol: string;
  at: number;
  skew?: number;
  rest?: number;
  stream?: number;
  delta?: number;
};
export function Maintenance() {
  const [rates, openRates] = useState(false);
  const [comparison, compare] = useState<Compare[]>([]);
  const [report, show] = useState<Report>(),
    [draft, edit] = useState<Config>(),
    [error, fail] = useState(""),
    [notice, say] = useState(""),
    [busy, set] = useState(false),
    [filter, pick] = useState("");
  const version = useRef(0);
  async function load() {
    const id = ++version.current;
    const result = await api<Report>(endpoint);
    if (id === version.current) show(result);
  }
  useEffect(() => {
    let active = true;
    const refresh = () => {
      const id = ++version.current;
      api<Report>(endpoint)
        .then((r) => {
          if (active && id === version.current) show(r);
        })
        .catch((e) => {
          if (active && id === version.current) fail(e.message);
        });
    };
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  if (!report) return <p>{error || tr("读取中")}</p>;
  const cfg = draft ?? init(report);
  const runnable = cfg.snapshots || cfg.pairs.some((p) => p.archive);
  const patch = (next: Partial<Config>) => {
    if (busy) return;
    fail("");
    edit({ ...cfg, ...next });
    say("");
  };
  const pair = (s: string, next: Partial<Pair>) =>
    patch({
      pairs: cfg.pairs.map((p) => (p.symbol === s ? { ...p, ...next } : p)),
    });
  async function send(
    op: "compare" | "save" | "run" | "inspect" | "reload",
    row?: RecordRow,
  ) {
    const confirmRetention = cfg.pairs.some((p) => p.archive && p.keep > 0);
    if (
      (op === "save" || op === "run") &&
      confirmRetention &&
      !confirm(
        tr(
          "已设置有限保留期。确认每天自动删除到期的共享分钟数据？私人训练副本保留。",
        ),
      )
    )
      return;
    if (
      row &&
      !confirm(
        tr("重新核对当日数据并修复可确认的差异？") +
          " " +
          row.symbol +
          " " +
          row.day,
      )
    )
      return;
    version.current++;
    set(true);
    fail("");
    say("");
    try {
      if (op === "compare") {
        compare([]);
        compare(await api<Compare[]>(endpoint + "/compare", {}));
      } else if (op === "save" || op === "run") {
        await api(
          endpoint,
          { config: cfg, confirmRetention, runNow: op === "run" },
          "PUT",
        );
        say(
          op === "save" ? "维护设置已保存" : "已保存并提交任务，请查看维护日志",
        );
        await load();
        edit(undefined);
        return;
      } else if (op === "inspect" && row) {
        const result = await api<RecordRow>(endpoint + "/inspect", {
          symbol: row.symbol,
          day: row.day,
          repair: true,
        });
        say(labels[result.status]);
      }
      await load();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      set(false);
    }
  }
  const count = (n: number) => fmt(n / 1073741824, 1);
  const all = Object.values(report.summary);
  const current = report.current;
  const issues = report.issues.filter((x) => !filter || x.symbol === filter);
  const number = (
    key: "lookback" | "weekly" | "recent",
    title: string,
    min: number,
    max: number,
  ) => (
    <label>
      {tr(title)}
      <input
        type="number"
        required
        min={min}
        max={max}
        value={cfg[key] || cfg[key] === 0 ? cfg[key] : ""}
        onChange={(e) => patch({ [key]: e.target.valueAsNumber })}
      />
    </label>
  );
  const clock = (key: "daily" | "audit" | "snapshotAt", title: string) => (
    <label>
      {tr(title)}
      <input
        type="time"
        required
        value={cfg[key]}
        onChange={(e) => patch({ [key]: e.target.value })}
      />
    </label>
  );
  if (rates)
    return (
      <RateMaintenance
        schedule={
          report.config.snapshots && report.config.enabled
            ? report.config.snapshotAt + " UTC+8"
            : tr("未启用")
        }
        back={() => openRates(false)}
      />
    );
  return (
    <div className="stack maintenance">
      <div className="toolbar">
        <div className="market-caption">
          {tr("自动维护")} <span>{tr("北京时间")} · UTC+8</span>
        </div>
        <div className="tools">
          <button className="primary" onClick={() => openRates(true)}>
            {tr("行情健康与参数")}
          </button>
          <button
            disabled={busy || !report.symbols.length}
            onClick={() => send("compare")}
          >
            {tr("核对实时报价")}
          </button>
          <button disabled={busy} onClick={() => send("reload")}>
            <RefreshCw size={14} />
            {tr("读取状态")}
          </button>
          <button
            type="submit"
            form="maintenance-plan"
            disabled={busy || !draft}
            className="primary"
          >
            {tr("保存维护设置")}
          </button>
          <button
            type="submit"
            form="maintenance-plan"
            value="run"
            disabled={busy}
          >
            {tr(draft ? "保存并立即执行" : "立即执行")}
          </button>
        </div>
      </div>
      <div className="strategy-info" role="status">
        {draft && <b>{tr("有尚未保存的更改")} · </b>}
        {tr(
          !runnable
            ? "请先勾选历史存储或每日同步多市场快照"
            : report.queued
              ? "已排队或执行中"
              : !cfg.enabled
                ? "自动维护已暂停。立即执行仅运行一次，不会启用定时任务或清理历史。"
                : "首页实时报价与历史存储独立，公开参考价随多市场快照更新。",
        )}
      </div>
      {busy && (
        <small role="status">{tr("处理中，正在等待当前任务完成")}</small>
      )}
      <Metrics
        items={[
          [
            tr("自动存储品种"),
            String(
              report.config.pairs.filter(
                (p) => p.archive && report.symbols.includes(p.symbol),
              ).length,
            ),
          ],
          [tr("待核日期"), String(all.reduce((a, b) => a + b.reviews, 0))],
          [
            tr("M5 差异"),
            all.some((x) => x.checked > 0)
              ? fmt(
                  all.reduce((a, b) => a + b.bad, 0),
                  0,
                )
              : "—",
          ],
          [
            tr("数据目录可用空间"),
            count(report.free) + " / " + count(report.total) + " GiB",
          ],
        ]}
      />
      {comparison.length > 0 && (
        <Panel
          title="OANDA 双通道核对"
          actions={<button onClick={() => compare([])}>关闭</button>}
        >
          <div className="scroll">
            <table>
              {columns([
                "货币对",
                "执行时间",
                "推流中间价",
                "REST 中间价",
                "时间差（秒）",
                "偏差（bp）",
              ])}
              <tbody>
                {comparison.map((c) => (
                  <tr key={c.symbol}>
                    <td>{name(c.symbol)}</td>
                    <td>{moment(c.at)}</td>
                    <td>{c.stream != null ? fmt(c.stream, 6) : "—"}</td>
                    <td>{c.rest != null ? fmt(c.rest, 6) : "—"}</td>
                    <td>{c.skew != null ? fmt(c.skew, 3) : "—"}</td>
                    <td>
                      {c.delta != null ? fmt(c.delta, 4) : tr("无可比报价")}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <small>
            比较同一账户推流与 REST 买卖中间价。报价须在 5 秒内且相差不超过 2
            秒，时间差可能造成价格差异。
          </small>
        </Panel>
      )}
      {report.free < report.total * 0.1 && (
        <p className="warning">可用磁盘空间不足 10%</p>
      )}
      {report.errors.map((r, i) => (
        <p className="warning" key={i}>
          {name(r.symbol)} · {tr(labels[r.kind])} · {tr(r.error || "")} ·{" "}
          {report.config.enabled && (
            <>
              {tr("自动重试")} {moment(r.retry)}
            </>
          )}
        </p>
      ))}
      {error && (
        <p className="warning" role="alert">
          {tr(error)}
        </p>
      )}
      {notice && (
        <div className="strategy-info" role="status">
          {tr(notice)}
        </div>
      )}
      <form
        id="maintenance-plan"
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          const run =
            (
              (e.nativeEvent as SubmitEvent)
                .submitter as HTMLButtonElement | null
            )?.value === "run";
          if (run && !runnable) {
            fail("请先勾选历史存储或每日同步多市场快照");
            return;
          }
          void send(run ? "run" : "save");
        }}
      >
        <Panel
          title="维护品种"
          actions={
            <span className={"tag " + (report.config.enabled ? "" : "neutral")}>
              {tr(
                draft
                  ? "有尚未保存的更改"
                  : report.manual
                    ? "手动任务优先"
                    : current
                      ? labels[current.kind]
                      : report.config.enabled
                        ? "自动维护已启用"
                        : "自动维护已暂停",
              )}{" "}
              {current && name(current.symbol)} {current?.day}
            </span>
          }
        >
          <div className="lab-form">
            <div className="toolbar">
              <Check
                label="启用自动维护"
                value={cfg.enabled}
                change={(enabled) => patch({ enabled })}
              />
              <small>
                {tr(
                  "实时订阅在「行情接入」管理。首页展示与历史存储可分开选择。",
                )}
              </small>
            </div>
            <div className="tools">
              <Check
                value={cfg.snapshots}
                label="每日同步多市场快照"
                change={(snapshots) => patch({ snapshots })}
              />
              {cfg.snapshots && clock("snapshotAt", "快照时间")}
              <small>
                {tr("更新债券、基金和公开汇率，可独立于 OANDA 执行。")}
              </small>
            </div>
            {!cfg.pairs.length ? (
              <p className="muted">
                {tr("如需实时报价和分钟存储，请先在行情接入配置品种。")}
              </p>
            ) : (
              <div className="scroll">
                <table>
                  {columns([
                    "货币对",
                    "首页实时",
                    "历史存储",
                    "自动补缺",
                    "保留期限",
                    "最新分钟",
                    "压缩数据量",
                    "M5 差异 / 对照",
                    "待核日期",
                  ])}
                  <tbody>
                    {cfg.pairs.map((p) => {
                      const s = p.symbol,
                        r = report.summary[s];
                      return (
                        <tr key={s}>
                          <td>
                            <b>{name(s)}</b>
                          </td>
                          {(["home", "archive", "repair"] as const).map(
                            (k, i) => (
                              <td key={k}>
                                <Check
                                  value={p[k]}
                                  label={
                                    name(s) +
                                    " " +
                                    ["首页实时", "历史存储", "自动补缺"][i]
                                  }
                                  disabled={k === "repair" && !p.archive}
                                  change={(v) => pair(s, { [k]: v })}
                                />
                              </td>
                            ),
                          )}
                          <td>
                            <select
                              aria-label={name(s) + " " + tr("保留期限")}
                              value={p.keep}
                              disabled={!p.archive}
                              onChange={(e) =>
                                pair(s, { keep: +e.target.value })
                              }
                            >
                              {[0, 1, 3, 5, 10].map((n) => (
                                <option key={n} value={n}>
                                  {n ? n + " " + tr("年") : tr("永久")}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td>{moment(r?.last)}</td>
                          <td>
                            {r?.size ? fmt(r.size / 1048576, 2) + " MiB" : "—"}
                          </td>
                          <td>
                            {r?.checked
                              ? r.bad + " / " + fmt(r.checked, 0)
                              : "—"}
                          </td>
                          <td>
                            {r?.reviews ? (
                              <button
                                type="button"
                                onClick={() => {
                                  pick(s);
                                  document
                                    .getElementById("maintenance-issues")
                                    ?.scrollIntoView({ block: "center" });
                                }}
                              >
                                {r.reviews}
                              </button>
                            ) : (
                              "—"
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <small>
              只有已勾选历史存储的品种会自动入库。关闭存储保留已有记录。有限保留期按
              UTC 日期清理，默认永久保留。
            </small>
          </div>
        </Panel>
        <Panel
          title="任务计划"
          actions={
            <span className="tag neutral">
              <Clock3 size={13} /> UTC+8
            </span>
          }
        >
          <div className="lab-form">
            <div className="maint-fields">
              {number("lookback", "首次回补天数", 1, 3650)}
              <label>
                {tr("盘中间隔（分钟）")}
                <select
                  value={cfg.interval}
                  onChange={(e) => patch({ interval: +e.target.value })}
                >
                  {[5, 15, 30, 60].map((v) => (
                    <option key={v}>{v}</option>
                  ))}
                </select>
              </label>
              {clock("daily", "每日归档")}
              {clock("audit", "每日核对")}
              {number("recent", "每日核对天数", 1, 30)}
              {number("weekly", "周日核对天数（0 关闭）", 0, 365)}
            </div>
            <small>
              服务重启后自动追赶。启用后会立即处理到期任务。核对使用完整 UTC
              日期，不为无报价分钟插值。
            </small>
            <div className="toolbar">
              <small>{draft ? tr("有尚未保存的更改") : ""}</small>
              <div className="tools">
                {draft && (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => edit(undefined)}
                  >
                    取消
                  </button>
                )}
                <button
                  className="primary"
                  type="submit"
                  disabled={!draft || busy}
                >
                  {tr("保存维护设置")}
                </button>
              </div>
            </div>
          </div>
        </Panel>
      </form>
      <div id="maintenance-issues">
        <Panel
          title="需要核实的日期"
          actions={
            <select
              aria-label={tr("筛选货币对")}
              value={filter}
              onChange={(e) => pick(e.target.value)}
            >
              <option value="">{tr("全部")}</option>
              {report.symbols.map((s) => (
                <option key={s} value={s}>
                  {name(s)}
                </option>
              ))}
            </select>
          }
        >
          {issues.length ? (
            <div className="scroll">
              <table>
                {columns([
                  "货币对",
                  "日期 UTC",
                  "缺口分钟",
                  "M1 差异",
                  "M5 差异 / 对照",
                  "待核时段 UTC",
                  "操作",
                ])}
                <tbody>
                  {issues.map((row) => (
                    <tr key={row.symbol + row.day}>
                      <td>{name(row.symbol)}</td>
                      <td>{row.day}</td>
                      <td>{row.missing ?? "—"}</td>
                      <td>{row.diff ?? "—"}</td>
                      <td>
                        {row.checked ? row.bad + " / " + row.checked : "—"}
                      </td>
                      <td className="maint-times">
                        {[
                          ...(row.ranges ?? []).map(
                            ([a, b]) => utc(a) + "–" + utc(b),
                          ),
                          ...(row.different ?? []).map((x) => "M1 " + utc(x)),
                          ...(row.absent ?? []).map((x) => "M5 " + utc(x)),
                        ].join(" · ") ||
                          tr(!row.bars ? "空白日" : "核对源数据")}
                      </td>
                      <td>
                        <button
                          disabled={busy || report.manual}
                          onClick={() => send("inspect", row)}
                        >
                          核对并补缺
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="muted">暂无待核日期</p>
          )}
          <small>
            汇总最近一年已检查的日期，最多列出最新 100
            项。缺口可能由休市导致，缺少完整 M5 样本时不能判定通过。
          </small>
        </Panel>
      </div>
      <Panel
        title="维护日志"
        actions={<span className="tag neutral">UTC+8</span>}
      >
        <div className="scroll maint-log">
          <table>
            {columns([
              "执行时间",
              "任务",
              "货币对",
              "日期 UTC",
              "状态",
              "新增分钟",
              "修订分钟",
              "M1 差异",
              "M5 差异 / 对照",
              "详情",
            ])}
            <tbody>
              {report.logs.map((r, i) => (
                <tr key={i}>
                  <td>{moment(r.at)}</td>
                  <td>{tr(labels[r.kind])}</td>
                  <td>{name(r.symbol) || "—"}</td>
                  <td>{r.day}</td>
                  <td>
                    <span
                      className={
                        "tag " +
                        (["error", "review"].includes(r.status) ? "warn" : "")
                      }
                    >
                      {tr(labels[r.status])}
                    </span>
                  </td>
                  <td>{r.added ?? "—"}</td>
                  <td>{r.changed ?? "—"}</td>
                  <td>
                    {r.before != null
                      ? r.before + " → " + r.diff
                      : (r.diff ?? "—")}
                  </td>
                  <td>{r.checked ? r.bad + " / " + r.checked : "—"}</td>
                  <td>
                    {r.error ? (
                      tr(r.error)
                    ) : r.snapshot ? (
                      <span title={r.problems?.join(", ")}>
                        #{r.snapshot}{" "}
                        {r.problems?.length
                          ? " · " + tr("需关注") + " " + r.problems.length
                          : ""}
                      </span>
                    ) : r.removed != null ? (
                      tr("清理天数") + " " + r.removed
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!report.logs.length && <p className="muted">尚未执行维护任务</p>}
      </Panel>
    </div>
  );
}
