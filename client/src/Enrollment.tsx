import { useState, useEffect, type ReactNode } from "react";
import { KeyRound, LockKeyhole, RefreshCw } from "lucide-react";
import { api, Panel, time } from "./common";
import { useGet } from "./EtfShared";
import { useProtection } from "./Turnstile";
import { tr } from "./i18n";

type Status = {
  research: boolean;
  expires: number;
  application?: { status: string; reviewed: number };
};
type Application = {
  id: string;
  login: string;
  reason: string;
  created: number;
};
function useRefresh() {
  const [rev, bump] = useState(0);
  const refresh = () => bump((r) => r + 1);
  useEffect(() => {
    const id = setInterval(() => {
      if (!document.hidden) refresh();
    }, 30000);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", refresh);
    };
  }, []);
  return [rev, refresh] as const;
}

export function ResearchBoundary({
  visible,
  children,
}: {
  visible: boolean;
  children: ReactNode;
}) {
  const [rev, refresh] = useRefresh();
  const { value, error } = useGet<Status>("studio/access", rev);
  if (value?.research) return <>{children}</>;
  if (!visible) return null;
  if (!value)
    return (
      <div className="empty">
        {tr(error || "正在连接…")}{" "}
        {error && <button onClick={refresh}>刷新</button>}
      </div>
    );
  return <RequestAccess status={value} refresh={refresh} />;
}

function RequestAccess({
  status,
  refresh,
}: {
  status: Status;
  refresh: () => void;
}) {
  const [code, enter] = useState(""),
    [reason, explain] = useState(""),
    [busy, wait] = useState(false),
    [error, fail] = useState("");
  const protection = useProtection(true, "redeem");
  const pending = status.application?.status === "pending";
  async function send(redeem: boolean) {
    wait(true);
    fail("");
    try {
      await api(
        "research-access/" + (redeem ? "redeem" : "apply"),
        redeem ? { code: code.trim(), proof: protection.proof } : { reason },
      );
      enter("");
      refresh();
    } catch (e) {
      if (redeem) protection.reset();
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="research-entry">
      <Panel
        title="开通策略研究"
        actions={
          <button onClick={refresh}>
            <RefreshCw size={15} />
            刷新
          </button>
        }
      >
        <div className="stack">
          <p className="muted">
            <LockKeyhole size={15} />{" "}
            {tr(
              status.expires && status.expires * 1000 <= Date.now()
                ? "研究权限已到期"
                : "基础账户",
            )}
          </p>
          <p>
            开通后可编写 Python 策略、下载官方 SDK
            并进行回测和模拟实测。你仍可使用市场行情、快捷分析和手动模拟交易。
          </p>
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void send(true);
            }}
          >
            <label>
              已有邀请码
              <input
                autoComplete="off"
                maxLength={100}
                value={code}
                onChange={(e) => enter(e.target.value)}
                placeholder={tr("输入邀请码")}
              />
            </label>
            <button
              disabled={busy || !code.trim() || protection.blocked}
              className="primary"
            >
              <KeyRound size={15} />
              立即开通
            </button>
          </form>
          {protection.widget}
          <hr />
          {pending ? (
            <p className="strategy-info">
              申请已提交，等待管理员审核。你也可以直接兑换邀请码。
            </p>
          ) : (
            <>
              {status.application?.status === "denied" && (
                <p className="warning">
                  申请未通过，审核 24 小时后可再次提交。
                </p>
              )}
              <label>
                申请理由（选填）
                <textarea
                  rows={3}
                  maxLength={300}
                  value={reason}
                  onChange={(e) => explain(e.target.value)}
                />
              </label>
              <button disabled={busy} onClick={() => send(false)}>
                向管理员申请
              </button>
            </>
          )}
          {error && (
            <p role="alert" className="warning">
              {tr(error)}
            </p>
          )}
        </div>
      </Panel>
    </div>
  );
}

export function Applications() {
  const [rev, refresh] = useRefresh();
  const path = "admin/research-requests";
  const { value, error } = useGet<Application[]>(path, rev);
  const [busy, wait] = useState(false),
    [message, note] = useState("");
  async function review(item: Application, approve: boolean) {
    if (
      !confirm(
        item.login +
          " · " +
          tr(approve ? "确认开通全部策略研究权限？" : "确认拒绝这次申请？"),
      )
    )
      return;
    wait(true);
    try {
      await api(path + "/" + item.id, { approve });
      note(approve ? "已授予完整研究权限" : "已拒绝申请");
    } catch (e) {
      note((e as Error).message);
    } finally {
      wait(false);
      refresh();
    }
  }
  return (
    <Panel
      title="研究权限申请"
      actions={<button onClick={refresh}>刷新</button>}
    >
      <p>
        通过申请将开通完整研究权限，每日回测 12 次，同时运行 2
        个账户。单独调整请前往策略授权。
      </p>
      {(error || message) && (
        <p className="strategy-info">{tr(error || message)}</p>
      )}
      {value?.length === 0 && <p className="muted">暂无待审核申请</p>}
      {value?.map((r) => (
        <div className="application-row" key={r.id}>
          <div>
            <b translate="no">{r.login}</b>　
            <small>{time(new Date(r.created * 1000).toISOString())}</small>
            <p translate="no">{r.reason || "—"}</p>
          </div>
          <div className="tools">
            <button disabled={busy} onClick={() => review(r, false)}>
              拒绝
            </button>
            <button
              disabled={busy}
              className="primary"
              onClick={() => review(r, true)}
            >
              通过申请
            </button>
          </div>
        </div>
      ))}
    </Panel>
  );
}
