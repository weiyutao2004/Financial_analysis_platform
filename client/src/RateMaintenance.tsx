import { useEffect, useRef, useState } from "react";
import { Settings2, RefreshCw, RotateCcw, ChevronLeft } from "lucide-react";
import { api, Panel, Tabs, time, type RateReport } from "./common";
import { tr } from "./i18n";
import "./rate-maintenance.css";

const fields = [
  [
    "请求与限流",
    [
      ["fred", "FRED 并发", 1, 3],
      ["parallel", "其他来源并发", 1, 10],
      ["connect", "连接超时（秒）", 1, 30],
      ["read", "读取超时（秒）", 3, 120],
      ["retries", "失败重试次数", 0, 5],
      ["backoff", "重试初始间隔（秒）", 1, 15],
      ["budget", "单轮总时限（秒）", 30, 900],
    ],
  ],
  [
    "自动恢复",
    [
      ["first", "首次补全（分钟）", 1, 720],
      ["second", "再次补全（分钟）", 5, 1440],
      ["cooldown", "持续失败间隔（分钟）", 15, 4320],
    ],
  ],
  [
    "时效与历史",
    [
      ["maxAge", "日度时效（天）", 1, 30],
      ["lprAge", "LPR 时效（天）", 28, 90],
      ["startYear", "TIPS 采集起始年", 2020, new Date().getUTCFullYear()],
      ["reviewYears", "复查历史年数", 1, 8],
    ],
  ],
] as const;
type Field = (typeof fields)[number][1][number][0];
type Config = Record<Field, number> & {
  ice: boolean | null;
  repair: boolean;
  backfill: boolean;
  weekly: boolean;
};
type Status = {
  config: Config;
  defaults: Config;
  revision: number;
  ice: boolean;
  iceDefault: boolean;
  iceLocked: boolean;
  snapshot: number | null;
  needsBackfill: boolean;
  run: {
    running?: boolean;
    queued?: object;
    keys?: string[];
    completed?: string[];
    ok?: number;
    start?: number;
    ended?: number;
    error?: string;
  };
  reports: Record<string, RateReport>;
};
const endpoint = "admin/rates";
const stamp = (n?: number) =>
  n ? time(new Date(n * 1000).toISOString()) : "—";
const states = [
  "格式通过",
  "缓存",
  "已过期",
  "不可用",
  "尚未首次同步",
  "待核对",
  "未启用",
];
export function stateName(s: string) {
  return tr(
    s === "格式通过"
      ? "正常"
      : s === "不可用"
        ? "获取失败"
        : s === "缓存"
          ? "使用缓存"
          : s,
  );
}
function badge(s: string) {
  return (
    <span className={"rate-status rs" + states.indexOf(s)}>{stateName(s)}</span>
  );
}
export function RateMaintenance({
  schedule,
  back,
}: {
  schedule: string;
  back: () => void;
}) {
  const [data, update] = useState<Status>(),
    [draft, edit] = useState<Config>(),
    [base, rev] = useState(0),
    [confirmed, confirm] = useState(false);
  const [error, warn] = useState(""),
    [notice, say] = useState(""),
    [busy, lock] = useState(false),
    [filter, pick] = useState(""),
    [search, query] = useState(""),
    [group, select] = useState("全部");
  const sequence = useRef(0);
  async function request(action: string, key?: string) {
    const n = ++sequence.current,
      saving = action === "save";
    if (action) {
      lock(true);
      warn("");
      say("");
    }
    try {
      const result = await api<Status>(
        endpoint + (action && !saving ? "/run" : ""),
        saving
          ? { revision: base, config: draft, confirmed }
          : action
            ? { mode: action, key }
            : undefined,
        saving ? "PUT" : "POST",
      );
      if (sequence.current !== n) return;
      update(result);
      if (saving) {
        edit(undefined);
        say("参数已保存");
        confirm(false);
      } else if (action) say(action === "check" ? "已重新检查" : "任务已提交");
    } catch (e) {
      if (sequence.current === n) warn((e as Error).message);
    } finally {
      if (action) lock(false);
    }
  }
  useEffect(() => {
    if (busy) return;
    void request("");
    const timer = setInterval(() => {
      if (!document.hidden) void request("");
    }, 5000);
    return () => clearInterval(timer);
  }, [busy]);
  if (!data)
    return (
      <div>
        <button onClick={back}>返回维护计划</button>
        <p>{error || tr("读取中")}</p>
      </div>
    );
  const { run, reports } = data,
    rows = Object.entries(reports);
  const working = !!(run.running || run.queued),
    frozen = working || busy;
  const current = new Set(
    run.running ? run.keys?.filter((k) => !run.completed?.includes(k)) : [],
  );
  const categories = [
    "全部",
    "美国信用债",
    "美国实际利率",
    "美国货币市场",
    "中国货币市场",
    "美国债券 ETF",
  ];
  const matching = rows.filter(
    ([code, r]) =>
      (group === "全部" ||
        (group === "美国信用债"
          ? code.startsWith("BAML")
          : r.group === group)) &&
      (code + r.name + tr(r.name))
        .toLowerCase()
        .includes(search.trim().toLowerCase()),
  );
  const shown = matching.filter(([, r]) => !filter || r.state === filter);
  const total = run.queued ? 0 : run.keys?.length || 0,
    done = run.queued ? 0 : run.completed?.length || 0;
  const enabled = matching.filter(([, r]) => r.state !== "未启用");
  const healthy = enabled.filter(([, r]) => r.state === "格式通过").length;
  const change = (patch: Partial<Config>) => {
    edit({ ...draft!, ...patch });
    confirm(false);
    say("");
    warn("");
  };
  const ice = (draft?.ice ?? data.iceDefault) && !data.iceLocked;
  const mustConfirm = ice && !data.ice;
  function open() {
    edit(
      data!.iceLocked && data!.config.ice
        ? { ...data!.config, ice: null }
        : data!.config,
    );
    rev(data!.revision);
    confirm(false);
    say("");
    warn("");
  }
  return (
    <div className="stack rate-admin">
      <div className="toolbar">
        <div className="tools">
          <button onClick={back}>
            <ChevronLeft size={14} />
            {tr("维护计划")}
          </button>
          <b>{tr("行情健康与参数")}</b>
        </div>
        <div className="tools">
          <button disabled={busy} onClick={() => request("check")}>
            <RefreshCw size={14} />
            {tr("重新检查")}
          </button>
          <button
            disabled={frozen || !!draft}
            onClick={() => request("failed")}
          >
            {tr("仅重试失败项")}
          </button>
          <button disabled={frozen || !!draft} onClick={() => request("fill")}>
            {tr("立即补全缺失数据")}
          </button>
          <button className="primary" disabled={busy || !!draft} onClick={open}>
            <Settings2 size={14} />
            {tr("调整参数")}
          </button>
        </div>
      </div>
      {data.needsBackfill && !working && (
        <p className="strategy-info">
          {tr("当前快照缺少新版指标，可立即补全。")}
        </p>
      )}
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice">
          {tr(notice)}
        </p>
      )}
      {draft && (
        <form
          className="stack"
          onSubmit={(e) => {
            e.preventDefault();
            if (
              draft.first > draft.second ||
              draft.second > draft.cooldown ||
              draft.budget < draft.read
            ) {
              warn(tr("请检查补全间隔顺序和总时限"));
              return;
            }
            void request("save");
          }}
        >
          <Panel
            title="利率数据维护参数"
            actions={
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => change(data.defaults)}
                >
                  <RotateCcw size={14} />
                  {tr("恢复默认值")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    edit(undefined);
                    warn("");
                  }}
                >
                  {tr("取消")}
                </button>
                <button
                  type="submit"
                  className="primary"
                  disabled={
                    frozen ||
                    (mustConfirm && !confirmed) ||
                    base !== data.revision
                  }
                >
                  {tr("保存参数")}
                </button>
              </>
            }
          >
            <div className="rate-checks">
              {(
                [
                  ["backfill", "启动时检查并补全"],
                  ["repair", "自动重试缺失与过期项"],
                  ["weekly", "每周复查历史"],
                ] as const
              ).map(([key, label]) => (
                <label key={key}>
                  <input
                    type="checkbox"
                    checked={draft[key]}
                    disabled={key === "weekly" && !draft.repair}
                    onChange={(e) => change({ [key]: e.target.checked })}
                  />
                  {tr(label)}
                </label>
              ))}
              <label>
                {tr("ICE 指数")}
                <select
                  disabled={data.iceLocked}
                  value={draft.ice === null ? "default" : String(draft.ice)}
                  onChange={(e) =>
                    change({
                      ice:
                        e.target.value === "default"
                          ? null
                          : e.target.value === "true",
                    })
                  }
                >
                  <option value="default">
                    {tr("跟随服务器")} · {tr(data.iceDefault ? "启用" : "关闭")}
                  </option>
                  <option value="true">{tr("启用")}</option>
                  <option value="false">{tr("关闭")}</option>
                </select>
              </label>
            </div>
            {mustConfirm && (
              <label className="rate-consent">
                <input
                  type="checkbox"
                  checked={confirmed}
                  onChange={(e) => confirm(e.target.checked)}
                />
                {tr("我已确认拥有 ICE 数据展示、下载、API 和模型使用授权。")}
              </label>
            )}
            {data.iceLocked && (
              <p>{tr("服务器已强制关闭 ICE。请先检查 BOND_ICE_ENABLED。")}</p>
            )}
            {fields.map(([title, items]) => (
              <fieldset key={title}>
                <legend>{tr(title)}</legend>
                <div className="rate-settings">
                  {items.map(([key, label, min, max]) => (
                    <label key={key}>
                      {tr(label)}
                      <input
                        type="number"
                        min={min}
                        max={max}
                        required
                        value={Number.isFinite(draft[key]) ? draft[key] : ""}
                        onChange={(e) =>
                          change({ [key]: e.target.valueAsNumber })
                        }
                      />
                      <small>
                        {min} – {max} · {tr("默认")} {data.defaults[key]}
                      </small>
                    </label>
                  ))}
                </div>
              </fieldset>
            ))}
            <p>
              {tr(
                "补全间隔按先后顺序递增。单轮总时限须覆盖读取超时。历史起始年仅限制下载，已有数据保留。",
              )}
            </p>
            <p>
              {tr("利率补全独立于每日全量计划。全量时间在维护计划中设置。")}
            </p>
            {base !== data.revision && (
              <p className="warning">
                {tr("参数已由其他管理员更新，请取消后重新编辑。")}
              </p>
            )}
            {working && <p>{tr("正在采集，任务结束后可保存参数。")}</p>}
          </Panel>
        </form>
      )}
      <Panel
        title="利率数据健康"
        actions={
          <small>
            {tr("多市场快照")} · {schedule}　#{data.snapshot ?? "—"}
          </small>
        }
      >
        <div className="rate-progress">
          <b>{tr(run.queued ? "已排队" : working ? "正在补全" : "最近任务")}</b>
          <progress value={done} max={total || 1} />
          <span>
            {done} / {total}
          </span>
          <span>
            {tr("成功率")}{" "}
            {done ? (((run.ok || 0) * 100) / done).toFixed(1) + "%" : "—"}
          </span>
          <span>
            {stamp(run.queued ? undefined : working ? run.start : run.ended)} ·
            UTC+8
          </span>
          <span>ICE · {tr(data.ice ? "启用" : "关闭")}</span>
        </div>
        {run.error && <p className="warning">{tr(run.error)}</p>}
        <div className="toolbar">
          <Tabs
            value={group}
            options={categories}
            onChange={(v) => {
              select(v);
              pick("");
            }}
          />
          <input
            type="search"
            placeholder={tr("搜索代码或指标")}
            value={search}
            onChange={(e) => query(e.target.value)}
          />
        </div>
        <div className="rate-badges">
          <button aria-pressed={!filter} onClick={() => pick("")}>
            {tr("全部")} · {tr("正常")} {healthy} / {enabled.length}
          </button>
          {states.map((s) => {
            const count = matching.filter(([, r]) => r.state === s).length;
            return !count && filter !== s ? null : (
              <button
                aria-pressed={filter === s}
                key={s}
                onClick={() => pick(filter === s ? "" : s)}
              >
                {badge(s)} {count}
              </button>
            );
          })}
        </div>
        <div className="scroll rate-list">
          <table>
            <thead>
              <tr>
                {[
                  "指标",
                  "状态",
                  "最近观测",
                  "最近成功采集",
                  "下次重试",
                  "来源与检查",
                  "操作",
                ].map((k) => (
                  <th key={k}>{tr(k)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shown.map(([k, r]) => (
                <tr key={k}>
                  <td>
                    <b>{tr(r.name)}</b>
                    <small>
                      {k} · {r.unit} · {r.count} {tr("条")}
                    </small>
                  </td>
                  <td>
                    {current.has(k) ? badge("正在补全") : badge(r.state)}
                    {r.failures ? (
                      <small>
                        {tr("连续异常")} {r.failures}
                      </small>
                    ) : null}
                  </td>
                  <td>{r.last || "—"}</td>
                  <td>
                    {stamp(r.success)}
                    <small>
                      {tr("最近尝试")} {stamp(r.attempt)}
                    </small>
                  </td>
                  <td>{data.config.repair ? stamp(r.retry) : "—"}</td>
                  <td>
                    {tr(r.source)}{" "}
                    {r.gaps > 0 && (
                      <small>
                        {tr("同组空缺")} {r.gaps} · {r.latestGap}
                      </small>
                    )}
                    <small>{tr(r.error || r.fallback || "")}</small>
                    {!!r.missingYears?.length && (
                      <small>{r.missingYears.join(" / ")}</small>
                    )}
                    {r.years && Object.keys(r.years).length > 0 && (
                      <details>
                        <summary>{tr("年度文件")}</summary>
                        {Object.entries(r.years).map(([y, row]) => (
                          <div key={y}>
                            {y} · {row.count}{" "}
                            {row.pages.map((p) => (
                              <a
                                key={p.url}
                                href={p.url}
                                title={p.sha256}
                                target="_blank"
                                rel="noreferrer"
                              >
                                {p.sha256.slice(0, 12)} ↗{" "}
                              </a>
                            ))}
                          </div>
                        ))}
                      </details>
                    )}
                  </td>
                  <td>
                    <button
                      disabled={frozen || !!draft || r.state === "未启用"}
                      onClick={() => request("one", k)}
                    >
                      {tr("重试")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {!shown.length && <p>{tr("无匹配指标")}</p>}
        <p>
          {tr(
            "成功率仅统计本轮已完成的指标。最近成功采集时间与上游观测日期分别记录，旧快照未记录的时间显示横线。",
          )}
        </p>
      </Panel>
    </div>
  );
}
