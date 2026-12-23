import { useEffect, useState } from "react";
import { Download, KeyRound, Plus } from "lucide-react";
import { api, Panel, workspace } from "./common";
import { Grid, useGet } from "./EtfShared";
import { Dialog } from "./Dialog";
import { ResearchDocs } from "./ResearchLab";
import { tr } from "./i18n";
import "./research-tools.css";

const root = "local/v1/";
type Release = {
  sdk: string;
  engine: string;
  python: string;
  api: number;
  report: number;
  runtime: string;
  sha256: string;
  size: number;
};
type KeyKind = "hc" | "hcs" | "hca";
type Key = {
  id: string;
  kind: KeyKind;
  label: string;
  scopes: string[];
  last?: number;
  expires: number;
  run?: string;
};
type Run = { id: string; version: string; book: number; state: string };
type LocalVersion = { id: string; mode: string; number: number; name: string };
const purpose = { hc: "研究数据", hcs: "策略管理", hca: "Agent 执行" };
const envName = {
  hc: "HENGCHUAN_TOKEN",
  hcs: "HENGCHUAN_STRATEGY_TOKEN",
  hca: "HENGCHUAN_AGENT_TOKEN",
};
const scopeNames: Record<string, string> = {
  read: "读取",
  upload: "上传",
  freeze: "冻结",
  deploy: "管理实测",
};
const keyPath = (kind: KeyKind) =>
  (kind === "hc" ? "research/v1/" : root) + "tokens";
const dateText = (n?: number) =>
  n ? new Date(n * 1000).toLocaleString() : "—";

export function Modes() {
  return (
    <div className="kit-modes">
      <section>
        <b>A · 云端托管</b>
        <p>
          上传源码、参数和 JSON 模型。云端用 WASI
          独立复跑，托管后无需电脑在线。需要 Python 权限。
        </p>
      </section>
      <section>
        <b>B · 本地执行</b>
        <p>
          源码和模型留在本机。Agent
          在调仓日提交目标权重，云端重放信号核对账本，无法独立复核私有模型。
        </p>
      </section>
    </div>
  );
}

export function KitCenter({ tokens }: { tokens: () => void }) {
  const current = useGet<Release>("sdk/manifest"),
    all = useGet<Release[]>("sdk/releases");
  const [error, warn] = useState(""),
    [busy, set] = useState(false);
  const info = current.value;
  async function download(r: Release) {
    set(true);
    warn("");
    try {
      const response = await fetch("/api/sdk/download/" + r.sdk, {
        headers: { "X-Workspace": workspace },
      });
      if (!response.ok) throw Error(tr("下载失败"));
      const data = await response.arrayBuffer();
      if (crypto.subtle) {
        const hash = Array.from(
          new Uint8Array(await crypto.subtle.digest("SHA-256", data)),
          (n) => n.toString(16).padStart(2, "0"),
        ).join("");
        if (hash !== r.sha256) throw Error(tr("Kit 校验失败"));
      }
      const el = document.createElement("a");
      el.href = URL.createObjectURL(
        new Blob([data], { type: "application/zip" }),
      );
      el.download = "Hengchuan-Research-Kit-" + r.sdk + ".zip";
      el.click();
      setTimeout(() => URL.revokeObjectURL(el.href), 3000);
    } catch (e) {
      warn((e as Error).message);
    } finally {
      set(false);
    }
  }
  const issue = error || current.error || all.error;
  return (
    <div className="stack kit-center">
      <Panel
        title="衡川官方 Python SDK"
        actions={
          <div className="tools">
            <button onClick={tokens}>
              <KeyRound size={15} /> 令牌管理
            </button>
            <button
              disabled={!info || busy}
              className="primary"
              onClick={() => info && download(info)}
            >
              <Download size={15} /> 下载完整 Kit
            </button>
          </div>
        }
      >
        {issue && (
          <p role="alert" className="warning">
            {issue}
          </p>
        )}
        {info && (
          <div className="kit-versions">
            <strong>SDK {info.sdk}</strong>
            <b>
              {tr("回测引擎")} {info.engine}
            </b>
            <span>Python {info.python}</span>
            <span>{info.runtime}</span>
            <span className="tag">与当前服务器匹配</span>
          </div>
        )}
        <ol className="kit-steps">
          <li>
            解压 Kit，在 Linux 或 WSL2 中运行 <code>sh install.sh</code>
            。Windows 原生调试用 <code>install.bat --native</code>。
          </li>
          <li>
            复制 <code>.env.example</code> 为 <code>.env</code>
            ，填写本站地址和研究数据令牌。激活虚拟环境。
          </li>
          <li>
            运行 <code>python examples/run_backtest.py</code>，打开{" "}
            <code>reports/latest/report.html</code> 查看三段结果。
          </li>
        </ol>
        <details>
          <summary>历史版本与校验值</summary>
          {(all.value ?? []).map((r) => (
            <div key={r.sdk} className="hc-row">
              <button onClick={() => download(r)} disabled={busy}>
                SDK {r.sdk} ↓
              </button>
              <span>
                {tr("回测引擎")} {r.engine}
              </span>
              <code>SHA256 {r.sha256}</code>
            </div>
          ))}
        </details>
      </Panel>
      <Panel title="转模拟实测">
        <Modes />
        <small>
          两种模式共用 ETF
          模拟账本。冻结后参数不可修改，历史回测、云端复核和模拟实测分别保存。
        </small>
      </Panel>
      <ResearchDocs />
    </div>
  );
}

export function TokenCenter({
  initial,
  clear,
}: {
  initial: string;
  clear: () => void;
}) {
  useEffect(() => {
    clear();
  }, []);
  const [rev, bump] = useState(0),
    [filter, select] = useState(""),
    [open, show] = useState(!!initial),
    [kind, choose] = useState<KeyKind>(initial ? "hca" : "hc"),
    [label, name] = useState(initial ? "Agent" : "IDE"),
    [days, life] = useState(30),
    [scopes, allow] = useState(["read", "upload"]),
    [run, bind] = useState(initial),
    [secret, reveal] = useState(""),
    [error, warn] = useState(""),
    [busy, wait] = useState(false);
  const keys = useGet<Key[]>(root + "tokens/overview", rev),
    runs = useGet<Run[]>(root + "runs", rev),
    versions = useGet<LocalVersion[]>(root + "versions", rev);
  const version = (r: Run) => versions.value?.find((v) => v.id === r.version);
  const targets = (runs.value ?? []).filter(
    (r) => r.state !== "stopped" && version(r)?.mode === "B",
  );
  function describe(r?: Run) {
    return r
      ? version(r)?.name +
          " · V" +
          version(r)?.number +
          " · #" +
          r.book +
          " · " +
          r.id.slice(0, 8)
      : "—";
  }
  const selected = targets.find((r) => r.id === run);
  const issue = error || keys.error || runs.error || versions.error;
  function close() {
    if (!busy) {
      show(false);
      reveal("");
      warn("");
    }
  }
  async function change(op: "create" | "rotate" | "remove", key?: Key) {
    if (
      key &&
      !confirm(
        tr(
          op === "rotate"
            ? "轮换后原令牌立即失效，权限和到期时间不变。"
            : "撤销后该令牌立即失效。",
        ),
      )
    )
      return;
    wait(true);
    warn("");
    reveal("");
    try {
      if (op === "remove" && key)
        await api(keyPath(key.kind) + "/" + key.id, {}, "DELETE");
      else {
        const body = {
          label,
          days,
          ...(kind === "hca" ? { run } : kind === "hcs" ? { scopes } : {}),
        };
        const value = key
          ? await api<{ token: string }>(root + "tokens/rotate", {
              id: key.id,
              kind: key.kind,
            })
          : await api<{ token: string }>(keyPath(kind), body);
        if (key) {
          choose(key.kind);
          bind(key.run || "");
        }
        reveal(value.token);
        show(true);
      }
      bump((n) => n + 1);
    } catch (e) {
      warn((e as Error).message);
    } finally {
      wait(false);
    }
  }
  const visible = (keys.value ?? []).filter(
    (k) => !filter || filter === k.kind,
  );
  const kinds = Object.keys(purpose) as KeyKind[];
  return (
    <div className="stack kit-center">
      <Panel
        title="令牌管理"
        actions={
          <button
            className="primary"
            disabled={busy}
            onClick={() => {
              warn("");
              choose((filter || "hc") as KeyKind);
              show(true);
            }}
          >
            <Plus size={15} /> 创建令牌
          </button>
        }
      >
        <div className="tools">
          <select
            aria-label="令牌类型筛选"
            value={filter}
            onChange={(e) => select(e.target.value)}
          >
            <option value="">全部类型</option>
            {kinds.map((k) => (
              <option key={k} value={k}>
                {k}_ · {tr(purpose[k])}
              </option>
            ))}
          </select>
          <button onClick={() => bump((n) => n + 1)}>刷新</button>
          <small>令牌只显示一次。轮换或撤销后，原令牌立即失效。</small>
        </div>
        {issue && !open && <p className="warning">{issue}</p>}
        <Grid
          headers={[
            "名称",
            "类型",
            "权限 / 绑定实测",
            "最近使用",
            "到期时间",
            "状态",
            "操作",
          ]}
          rows={visible.map((k) => {
            const left = (k.expires * 1000 - Date.now()) / 86400000;
            return [
              k.label,
              <code>{k.kind}_</code>,
              k.kind === "hc"
                ? tr("只读数据")
                : k.kind === "hcs"
                  ? k.scopes.map((x) => tr(scopeNames[x])).join(" / ")
                  : describe(runs.value?.find((r) => r.id === k.run)),
              dateText(k.last),
              dateText(k.expires),
              <span className={left <= 7 ? "tag warn" : "tag"}>
                {tr(left <= 0 ? "已过期" : left <= 7 ? "即将到期" : "有效")}
              </span>,
              <div className="tools">
                <button
                  disabled={busy || left <= 0}
                  onClick={() => change("rotate", k)}
                >
                  轮换
                </button>
                <button disabled={busy} onClick={() => change("remove", k)}>
                  撤销
                </button>
              </div>,
            ];
          })}
        />
        {!visible.length && <p className="muted">暂无令牌</p>}
      </Panel>
      <Panel title="本地环境配置">
        <p>
          获取行情使用 hc_，上传和复核使用 hcs_。B 模式的 Agent 单独绑定
          hca_，行情下载仍需 hc_。
        </p>
        <textarea
          readOnly
          rows={6}
          aria-label=".env"
          onFocus={(e) => e.target.select()}
          value={[
            "HENGCHUAN_URL=" + location.origin,
            ...kinds.map((k) => envName[k] + "="),
            "HENGCHUAN_RUN=",
            "HENGCHUAN_VERSION=",
          ].join("\n")}
        />
      </Panel>
      {open && (
        <Dialog title={secret ? "保存令牌" : "创建令牌"} close={close}>
          {secret ? (
            <div className="stack">
              <p>仅显示一次，请保存到本地环境变量。</p>
              <textarea
                readOnly
                rows={selected && kind === "hca" ? 5 : 3}
                aria-label="令牌"
                translate="no"
                onFocus={(e) => e.target.select()}
                value={
                  envName[kind] +
                  "=" +
                  secret +
                  (selected && kind === "hca"
                    ? "\nHENGCHUAN_RUN=" +
                      run +
                      "\nHENGCHUAN_VERSION=" +
                      selected.version
                    : "")
                }
              />
              <button onClick={close}>完成</button>
            </div>
          ) : (
            <form
              className="hc-form"
              onSubmit={(e) => {
                e.preventDefault();
                void change("create");
              }}
            >
              <label>
                令牌类型
                <select
                  value={kind}
                  onChange={(e) => choose(e.target.value as KeyKind)}
                >
                  {kinds.map((k) => (
                    <option key={k} value={k}>
                      {k}_ · {tr(purpose[k])}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                名称
                <input
                  value={label}
                  onChange={(e) => name(e.target.value)}
                  required
                  maxLength={48}
                />
              </label>
              <label>
                有效天数
                <input
                  type="number"
                  value={days || ""}
                  onChange={(e) => life(e.target.valueAsNumber)}
                  min={1}
                  max={365}
                  required
                />
              </label>
              {kind === "hcs" && (
                <div>
                  <div className="tools">
                    {Object.entries(scopeNames).map(([s, title]) => (
                      <label key={s} className="et-check">
                        <input
                          type="checkbox"
                          checked={scopes.includes(s)}
                          onChange={(e) =>
                            allow(
                              e.target.checked
                                ? [...scopes, s]
                                : scopes.filter((k) => k !== s),
                            )
                          }
                        />
                        {tr(title)}
                      </label>
                    ))}
                  </div>
                  <small>独立复核需要读取及上传权限。</small>
                </div>
              )}
              {kind === "hca" && (
                <label>
                  绑定实测
                  <select
                    required
                    value={run}
                    onChange={(e) => bind(e.target.value)}
                  >
                    <option value="">请选择 B 模式实测</option>
                    {targets.map((r) => (
                      <option key={r.id} value={r.id}>
                        {describe(r)}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {issue && <p className="warning">{issue}</p>}
              <button
                className="primary"
                disabled={
                  busy ||
                  !label.trim() ||
                  (kind === "hcs" && !scopes.length) ||
                  (kind === "hca" && !selected)
                }
              >
                生成令牌
              </button>
            </form>
          )}
        </Dialog>
      )}
    </div>
  );
}
