import { useEffect, useState, type FormEvent } from "react";
import { api, Panel, time } from "./common";
import { tr } from "./i18n";
import { Grant, grantLabel, originLabel, type Member } from "./Studio";
import { Dialog } from "./Dialog";

type Profile = {
  login: string;
  created: string;
  seen?: string;
  deadline?: number | null;
};
type Invite = {
  id: string;
  suffix: string;
  usage?: string;
  research: boolean;
  issuer?: string;
  used?: number;
  login?: string;
  created?: number;
  expires: number;
  revoked?: number;
  status: string;
};
const flags: Record<string, string> = {
  active: "待使用",
  used: "已使用",
  expired: "已过期",
  revoked: "已作废",
};
function stamp(t?: number | null) {
  return t ? time(new Date(t * 1000).toISOString()) : "—";
}
export function Invitations() {
  const [rows, set] = useState<Invite[]>([]),
    [code, share] = useState(""),
    [error, fail] = useState(""),
    [busy, wait] = useState(false),
    [hours, period] = useState(24),
    [view, filter] = useState(""),
    [copied, copy] = useState(false);
  async function refresh() {
    set(await api<Invite[]>("admin/invites"));
  }
  useEffect(() => {
    const load = () => refresh().catch((e) => fail(e.message));
    void load();
    const id = setInterval(load, 30000);
    return () => clearInterval(id);
  }, []);
  async function change(id?: string, upgrade = false) {
    if (
      id &&
      !confirm(
        tr(
          upgrade
            ? "确认允许此旧邀请码开通全部研究权限？"
            : "确认作废这个邀请码？",
        ),
      )
    )
      return;
    wait(true);
    fail("");
    share("");
    copy(false);
    try {
      if (id)
        await api(
          "admin/invites/" + id + (upgrade ? "/upgrade" : "/revoke"),
          {},
        );
      else {
        share((await api<{ code: string }>("admin/invites", { hours })).code);
        filter("");
      }
      await refresh();
    } catch (e) {
      fail((e as Error).message);
      await refresh().catch(() => {});
    } finally {
      wait(false);
    }
  }
  return (
    <div className="stack">
      <Panel title="邀请开通策略研究">
        <div className="tools">
          <label>
            有效期（小时）{" "}
            <input
              type="number"
              min={1}
              max={720}
              value={hours || ""}
              onChange={(e) => period(Number(e.target.value))}
            />
          </label>
          <button
            className="primary"
            disabled={
              busy || !Number.isInteger(hours) || hours < 1 || hours > 720
            }
            onClick={() => change()}
          >
            生成邀请码
          </button>
        </div>
        <p>
          每个邀请码可在注册时或注册后开通一次完整策略研究权限。完整码只显示一次。有效期可设
          1 至 720 小时。
        </p>
        {code && (
          <div className="strategy-info">
            <div className="tools">
              <input
                className="invite-secret"
                readOnly
                translate="no"
                onFocus={(e) => e.target.select()}
                value={code}
              />
              <button
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(code);
                    copy(true);
                  } catch {
                    fail("请选择邀请码并手动复制");
                  }
                }}
              >
                {copied ? "已复制" : "复制邀请码"}
              </button>
              <button onClick={() => share("")}>我已保存</button>
            </div>
          </div>
        )}
        {error && (
          <p role="alert" className="warning">
            {error}
          </p>
        )}
      </Panel>
      <Panel
        title="发放记录"
        actions={
          <div className="tools">
            <select value={view} onChange={(e) => filter(e.target.value)}>
              <option value="">全部状态</option>
              {Object.entries(flags).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <button onClick={() => refresh().catch((e) => fail(e.message))}>
              刷新
            </button>
          </div>
        }
      >
        <div className="scroll">
          <table>
            <thead>
              <tr>
                {[
                  "尾号",
                  "发放人",
                  "生成时间",
                  "到期时间",
                  "状态",
                  "使用方式",
                  "使用者",
                  "使用或作废时间",
                  "操作",
                ].map((k) => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows
                .filter((r) => !view || r.status === view)
                .map((r) => (
                  <tr key={r.id}>
                    <td title={r.id}>{"…" + r.suffix}</td>
                    <td translate="no">{r.issuer || "—"}</td>
                    <td>{stamp(r.created)}</td>
                    <td>{stamp(r.expires)}</td>
                    <td>
                      <span
                        className={
                          "tag " + (r.status === "active" ? "" : "neutral")
                        }
                      >
                        {flags[r.status]}
                      </span>
                    </td>
                    <td>
                      {r.usage === "register"
                        ? "注册时开通"
                        : r.usage === "redeem"
                          ? "注册后兑换"
                          : r.research
                            ? "完整研究权限"
                            : "旧版邀请码"}
                    </td>
                    <td translate="no">
                      {r.login || (r.used ? tr("已注销") : "—")}
                    </td>
                    <td>{stamp(r.used || r.revoked)}</td>
                    <td>
                      {!r.research && r.status === "active" && (
                        <button
                          disabled={busy}
                          onClick={() => change(r.id, true)}
                        >
                          确认授权
                        </button>
                      )}
                      {r.status === "active" && (
                        <button
                          className="danger"
                          disabled={busy}
                          onClick={() => change(r.id)}
                        >
                          作废
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
        <small>全部时间为北京时间。</small>
      </Panel>
    </div>
  );
}

export function ConfirmClosure({
  profile,
  back,
  done,
  self = false,
}: {
  profile: Pick<Profile, "login" | "created">;
  back: () => void;
  done: () => void;
  self?: boolean;
}) {
  const [busy, wait] = useState(false),
    [error, fail] = useState("");
  const restore = !!(profile as Profile).deadline;
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    if (f.get("login") !== profile.login) {
      fail("用户名不一致");
      return;
    }
    wait(true);
    fail("");
    try {
      await api(self ? "close-account" : "admin/members", {
        login: profile.login,
        created: profile.created,
        password: f.get("password"),
        otp: f.get("otp") || "",
        restore,
      });
      done();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  return (
    <div className="login-bg modal-layer">
      <form className="auth panel" onSubmit={submit}>
        <h2>
          {restore ? "恢复账户" : self ? "注销账户" : "删除账户"}　
          <span translate="no">{profile.login}</span>
        </h2>
        <small>
          {restore
            ? "恢复后由用户本人确认继续模拟计息及风控。"
            : "请先导出重要资料。立即退出所有设备并冻结模拟账本，待成交指令将撤销。7 天内管理员可恢复，到期永久清理个人数据。"}
        </small>
        <label>
          输入目标用户名
          <input required name="login" autoComplete="off" />
        </label>
        <label>
          你的当前密码
          <input
            required
            name="password"
            type="password"
            autoComplete="current-password"
          />
        </label>
        <label>
          动态验证码（已启用时填写）
          <input
            name="otp"
            maxLength={6}
            inputMode="numeric"
            autoComplete="one-time-code"
          />
        </label>
        <small>启用动态验证码后请使用新一期验证码。</small>
        {error && (
          <div className="warning" role="alert">
            {error}
          </div>
        )}
        <button disabled={busy} className={restore ? "primary" : "danger"}>
          {restore ? "确认恢复" : "确认注销"}
        </button>
        <button type="button" disabled={busy} onClick={back}>
          取消
        </button>
      </form>
    </div>
  );
}

export function Profiles() {
  const [rows, set] = useState<Profile[]>([]),
    [profile, pick] = useState<Profile>(),
    [directory, list] = useState(new Map<string, Member>()),
    [grant, edit] = useState<Member>(),
    [error, fail] = useState("");
  const load = () => {
    fail("");
    api<Profile[]>("admin/members")
      .then(set)
      .catch((e) => fail(e.message));
    api<{ members: Member[] }>("admin/strategy")
      .then(({ members }) => list(new Map(members.map((m) => [m.login, m]))))
      .catch((e) => fail(e.message));
  };
  useEffect(load, []);
  return (
    <Panel
      title="普通用户基本资料"
      actions={<button onClick={load}>刷新</button>}
    >
      {error && <p role="alert">{error}</p>}
      <div className="scroll">
        <table>
          <thead>
            <tr>
              {[
                "用户名",
                "注册来源",
                "策略研究",
                "注册时间",
                "最近登录",
                "状态",
                "永久清理时间",
                "操作",
              ].map((k) => (
                <th key={k}>{k}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const info = directory.get(p.login);
              const member = info?.created === p.created ? info : undefined;
              return (
                <tr key={p.login}>
                  <td translate="no">{p.login}</td>
                  <td>{member ? originLabel(member) : "—"}</td>
                  <td>
                    {member && p.deadline == null ? (
                      <button onClick={() => edit(member)}>
                        {grantLabel(member)}
                      </button>
                    ) : (
                      "—"
                    )}
                  </td>
                  <td>{time(p.created)}</td>
                  <td>{p.seen ? time(p.seen) : "—"}</td>
                  <td>
                    {p.deadline
                      ? "待清理"
                      : p.deadline === 0
                        ? "等待本人恢复"
                        : "正常"}
                  </td>
                  <td>{stamp(p.deadline)}</td>
                  <td>
                    <button
                      className={p.deadline ? "" : "danger"}
                      onClick={() => pick(p)}
                    >
                      {p.deadline ? "恢复账户" : "删除账户"}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {grant && (
        <Dialog
          wide
          title={tr("策略授权") + " · " + grant.login}
          close={() => edit(undefined)}
        >
          <div className="et stack">
            <p>
              修改授权会取消运行中的任务并暂停每日计划。撤销研究权限会使已有令牌失效。管理员不能读取用户代码或持仓。
            </p>
            <Grant
              user={grant}
              done={() => {
                edit(undefined);
                load();
              }}
            />
          </div>
        </Dialog>
      )}
      <p>不显示个人密钥、研究记录、模拟资产或交易明细。</p>
      {profile && (
        <ConfirmClosure
          profile={profile}
          back={() => pick(undefined)}
          done={() => {
            pick(undefined);
            load();
          }}
        />
      )}
    </Panel>
  );
}
