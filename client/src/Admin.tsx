import { useEffect, useState } from "react";
import { api, Panel, time, type Market } from "./common";
import { tr } from "./i18n";
import { RefreshCw, ShieldCheck } from "lucide-react";

import { Maintenance } from "./Maintenance";
import { HistoryAdmin } from "./HistoryAdmin";
import { Profiles, Invitations } from "./Members";
type Config = {
  quoteAge: number;
  configured: boolean;
  locked: boolean;
  connected: boolean;
  account: string;
  symbols: string;
  error: string;
};
function QuotePolicy({ seconds }: { seconds: number }) {
  const [age, change] = useState(seconds);
  const [saved, update] = useState(seconds);
  const [busy, wait] = useState(false);
  const [error, warn] = useState("");
  async function save() {
    wait(true);
    warn("");
    try {
      const r = await api<{ seconds: number }>(
        "admin/quote-policy",
        { seconds: age },
        "PUT",
      );
      update(r.seconds);
    } catch (e) {
      warn((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <Panel title="行情有效性">
      <div className="tools">
        <label>
          {tr("报价有效期（秒）")}{" "}
          <input
            type="number"
            min={1}
            max={120}
            step={1}
            value={age || ""}
            disabled={busy}
            onChange={(e) => change(e.target.valueAsNumber)}
          />
        </label>
        <button disabled={busy} onClick={() => change(30)}>
          恢复默认
        </button>
        <button
          disabled={
            busy ||
            age === saved ||
            !Number.isInteger(age) ||
            age < 1 ||
            age > 120
          }
          className="primary"
          onClick={save}
        >
          保存设置
        </button>
      </div>
      <p role="status">
        {tr("当前生效")} · {saved} {tr("秒")}
      </p>
      <p>
        适用于全站实时行情及盘中估值，范围 1–120
        秒。订单等待规则由投资者开户时选择。
      </p>
      {error && (
        <p role="alert" className="warning">
          {error}
        </p>
      )}
    </Panel>
  );
}
function Feed() {
  const [available, show] = useState<string[]>([]);
  const [config, set] = useState<Config>(),
    [token, secret] = useState(""),
    [busy, wait] = useState(false);
  const [error, fail] = useState(""),
    [note, tell] = useState("");
  async function read() {
    set(await api<Config>("admin/oanda"));
  }
  useEffect(() => {
    read().catch((e) => fail(e.message));
  }, []);
  const selected = (config?.symbols || "")
    .split(",")
    .map((s) => s.trim().toUpperCase().replace("/", "_"))
    .filter(Boolean);
  async function lookup() {
    if (!config) return;
    wait(true);
    fail("");
    tell("");
    try {
      const result = await api<{ symbols: string[] }>("admin/oanda", {
        lookup: true,
        account: config.account,
        token: token || undefined,
        symbols: "",
      });
      show(result.symbols);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  async function check(apply: boolean) {
    if (!config) return;
    wait(true);
    fail("");
    tell("");
    try {
      const result = await api<{ saved: boolean; fresh: boolean }>(
        "admin/oanda",
        {
          token: token || undefined,
          account: config.account,
          symbols: config.symbols,
          apply,
        },
      );
      if (result.saved) {
        secret("");
        await read();
      }
      tell(
        tr(result.saved ? "配置已应用" : "连接检查通过") +
          " · " +
          tr(result.fresh ? "已验证新鲜双边报价" : "已连接，等待新鲜报价"),
      );
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="admin-grid">
      <Panel
        title="OANDA Practice"
        actions={
          <span className={"tag " + (config?.connected ? "" : "neutral")}>
            {tr(
              config?.connected
                ? "已连接"
                : config?.configured
                  ? "已配置"
                  : "未配置",
            )}
          </span>
        }
      >
        {config && (
          <fieldset disabled={busy || config.locked} className="admin-fields">
            <label>
              API Token
              <input
                type="password"
                maxLength={512}
                autoComplete="off"
                placeholder={tr(
                  config.configured
                    ? "已配置，留空保留原密钥"
                    : "输入模拟账户令牌",
                )}
                value={token}
                onChange={(e) => {
                  show([]);
                  secret(e.target.value);
                }}
              />
            </label>
            <label>
              {tr("模拟账户 ID")}
              <input
                value={config.account}
                placeholder={tr("单一账户可留空")}
                onChange={(e) => {
                  show([]);
                  set({ ...config, account: e.target.value });
                }}
              />
            </label>
            <label>
              {tr("订阅品种")}
              <input
                value={config.symbols}
                onChange={(e) => set({ ...config, symbols: e.target.value })}
              />
            </label>
            <small>{tr("最多 16 个品种，使用英文逗号分隔")}</small>
            <button onClick={lookup} type="button">
              {tr("读取账户可用品种")}
            </button>
            {available.length > 0 && (
              <div className="tools instruments">
                {Array.from(new Set([...available, ...selected])).map((s) => {
                  const on = selected.includes(s);
                  return (
                    <button
                      type="button"
                      key={s}
                      className={on ? "primary" : ""}
                      aria-pressed={on}
                      disabled={!on && selected.length >= 16}
                      onClick={() =>
                        set({
                          ...config,
                          symbols: (on
                            ? selected.filter((x) => x !== s)
                            : [...selected, s]
                          ).join(","),
                        })
                      }
                    >
                      {s.replace("_", "/")}
                      {!available.includes(s) ? " ×" : ""}
                    </button>
                  );
                })}
              </div>
            )}
          </fieldset>
        )}
        <div className="tools">
          <button disabled={!config || busy} onClick={() => check(false)}>
            <ShieldCheck size={15} />
            {tr(busy ? "检查中…" : "测试连接")}
          </button>
          <button
            className="primary"
            disabled={!config || busy || config.locked}
            onClick={() => check(true)}
          >
            {tr("验证并应用")}
          </button>
        </div>
        {config?.locked && <p>{tr("配置由服务器环境变量锁定")}</p>}
        {note && (
          <p className="strategy-info" role="status">
            {note}
          </p>
        )}
        {(error || config?.error) && (
          <p className="warning" role="alert">
            {tr(error || config?.error || "")}
          </p>
        )}
      </Panel>
      {config && <QuotePolicy seconds={config.quoteAge} />}
      <Panel title="行情共享">
        <p>
          {tr(
            "仅获取 Practice 行情，个人模拟订单不会发送至 OANDA。服务器加密保存令牌，页面无法读回。",
          )}
        </p>
        <p>
          {tr(
            "应用前会验证账户、品种、分钟线和报价流。休市心跳不代表可以交易。有持仓或待成交订单时，不能移除依赖的品种。",
          )}
        </p>
      </Panel>
    </div>
  );
}

type Change = { day: string; before: unknown; after: unknown };
type Result = { count: number; preview: Change[]; id?: number };
type Props = {
  page: string;
  market?: Market;
  reload: () => Promise<void>;
  sync: () => Promise<void>;
  busy: boolean;
};

function Revise({ m, reload }: { m: Market; reload: Props["reload"] }) {
  const groups = [
    {
      id: "onshore",
      title: "即期汇率与万份收益",
      data: m.onshore?.series,
      labels: m.onshore?.reports,
    },
    {
      id: "benchmarks",
      title: "基准利率",
      data: m.benchmarks?.series,
      labels: m.benchmarks?.reports,
    },
    {
      id: "funds",
      title: "货币基金",
      data: m.research?.funds,
      labels: m.research?.funds,
    },
    { id: "market", title: "债券与汇率", data: m.series, labels: m.reports },
    {
      id: "credit",
      title: "信用债",
      data: m.credit?.series,
      labels: m.credit?.reports,
    },
  ];
  const [form, set] = useState({
    group: 0,
    code: "",
    rows: "",
    reason: "",
    restore: 0,
  });
  const group = groups[form.group],
    keys = Object.keys(group.data ?? {}),
    code = form.code || keys[0];
  const [result, preview] = useState<Result>(),
    [error, fail] = useState(""),
    [busy, wait] = useState(false);
  function change(part: Partial<typeof form>) {
    set({ ...form, ...part });
    preview(undefined);
    fail("");
  }
  const fund = m.research?.funds[code];
  const values = group.data?.[code];
  const last = values ? Object.keys(values).sort().at(-1) : undefined;
  const example = group.id === "funds" && fund ? fund.rows.at(-1) : undefined;
  const hint = example
    ? [example.day, example.income ?? example.rate ?? example.index].join(",")
    : last && values
      ? [last, (values as Record<string, unknown>)[last]].join(",")
      : "YYYY-MM-DD,0.00";
  async function send(publish: boolean) {
    wait(true);
    fail("");
    try {
      const response = await api<Result>("admin/revision", {
        ...{
          base: m.id,
          scope: group.id,
          code,
          restore: form.restore || null,
          rows: form.rows,
          reason: form.reason,
          publish,
        },
      });
      if (response.id) await reload();
      else preview(response);
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  if (m.versions[0]?.id !== m.id)
    return <button onClick={reload}>{tr("载入最新快照后再修订")}</button>;
  return (
    <div className="admin-grid">
      <Panel title={tr("修订数据") + " · #" + m.id}>
        <fieldset disabled={busy} className="admin-fields">
          <label>
            {tr("操作")}
            <select
              value={form.restore}
              onChange={(e) => change({ restore: +e.target.value })}
            >
              <option value="0">{tr("新增或修订观测")}</option>
              {m.versions.slice(1).map((v) => (
                <option key={v.id} value={v.id}>
                  {tr("从快照恢复")} #{v.id} · {time(v.asof)}
                </option>
              ))}
            </select>
          </label>
          {!form.restore && (
            <>
              <label>
                {tr("数据分组")}
                <select
                  value={form.group}
                  onChange={(e) =>
                    change({ group: +e.target.value, code: "", rows: "" })
                  }
                >
                  {groups.map((g, i) => (
                    <option key={g.id} value={i}>
                      {tr(g.title)}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {tr("指标")}
                <select
                  value={code}
                  onChange={(e) => change({ code: e.target.value, rows: "" })}
                >
                  {keys.map((k) => (
                    <option key={k} value={k}>
                      {k} · {group.labels?.[k]?.name}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                {tr("日期和数值，每行一条，无表头")}
                <textarea
                  rows={5}
                  placeholder={hint}
                  value={form.rows}
                  onChange={(e) => change({ rows: e.target.value })}
                />
              </label>
              <small>
                {tr("示例")}　{hint}　
                {group.id === "funds"
                  ? tr(
                      fund?.kind === "rate"
                        ? "七日年化 %"
                        : fund?.kind === "etf" || fund?.kind === "nav"
                          ? "复权值"
                          : "万份收益",
                    )
                  : group.id === "credit"
                    ? m.credit?.tenors.join(" / ")
                    : group.id === "market" &&
                        Array.isArray(m.series[code]?.[last || ""]) &&
                        m.series[code][last!].length > 1
                      ? (code === "china"
                          ? [1, 3, 5, 7, 10, 30]
                          : m.tenors
                        ).join(" / ")
                      : ""}
              </small>
              <input
                type="file"
                accept=".csv,.txt"
                onChange={async (e) => {
                  const file = e.target.files?.[0];
                  if (!file) return;
                  if (file.size > 250000) {
                    fail("CSV 超出 250 KB");
                    return;
                  }
                  change({ rows: await file.text() });
                }}
              />
            </>
          )}
          <label>
            {tr("来源与修订原因")}
            <input
              value={form.reason}
              maxLength={180}
              onChange={(e) => change({ reason: e.target.value })}
            />
          </label>
          <button
            disabled={
              form.reason.trim().length < 3 ||
              (!form.restore && !form.rows.trim())
            }
            onClick={() => send(false)}
          >
            {tr("预览差异")}
          </button>
        </fieldset>
        {error && (
          <p className="warning" role="alert">
            {tr(error)}
          </p>
        )}
      </Panel>
      <Panel title="发布新快照">
        <p>
          {tr(
            "保留原快照，恢复历史版本不会撤销已发生的模拟交易。后续上游同步可能更新手工值。",
          )}
        </p>
        {result && (
          <>
            <p>
              {tr("变更记录")} · {result.count}　{tr("最多预览 12 条")}
            </p>
            {result.preview.map((x) => (
              <div className="delta-row" key={x.day}>
                <b>{x.day}</b>
                <div>
                  {JSON.stringify(x.before)} → {JSON.stringify(x.after)}
                </div>
              </div>
            ))}
            <button
              disabled={busy}
              className="primary"
              onClick={() => send(true)}
            >
              {tr("确认发布")}
            </button>
          </>
        )}
      </Panel>
    </div>
  );
}
import { Security, Events } from "./Security";
import { Applications } from "./Enrollment";
export function Admin(props: Props) {
  if (props.page === "登录与注册") return <Security />;
  if (props.page === "安全操作记录") return <Events />;
  if (props.page === "研究权限申请") return <Applications />;
  if (props.page === "自动维护") return <Maintenance />;
  if (props.page === "行情接入") return <Feed />;
  if (props.page === "历史行情管理") return <HistoryAdmin />;
  if (props.page === "邀请码管理") return <Invitations />;
  if (props.page === "账户管理") return <Profiles />;
  return (
    <div className="stack">
      <div className="tools">
        <button disabled={props.busy} className="primary" onClick={props.sync}>
          <RefreshCw size={15} />
          {tr(props.busy ? "同步中" : "同步公开数据")}
        </button>
        <button disabled={props.busy} onClick={props.reload}>
          {tr("读取最新快照")}
        </button>
      </div>
      {props.market && (
        <Revise key={props.market.id} m={props.market} reload={props.reload} />
      )}
    </div>
  );
}
