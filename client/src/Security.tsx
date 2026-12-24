import { useState } from "react";
import { api, Panel, time } from "./common";
import { useGet } from "./EtfShared";
import { tr } from "./i18n";
import { Challenge } from "./Turnstile";
type Config = {
  open: boolean;
  enabled: boolean;
  site: string;
  configured: boolean;
  hosts: string;
  actions: string[];
  revision: string;
  locked: string[];
};
type Event = { member?: string; login?: string; stamp: number; event: string };
const labels: Record<string, string> = {
  "security-update": "登录防护设置变更",
  "research-apply": "提交研究申请",
  "research-approve": "批准研究权限",
  "research-deny": "拒绝研究申请",
  "research-register": "邀请码注册",
  "research-redeem": "注册后兑换",
  "strategy-grant": "修改策略授权",
  "invite-upgrade": "确认旧邀请码",
  "invite-issue": "生成邀请码",
  "invite-revoke": "作废邀请码",
  close: "注销账户",
  restore: "恢复账户",
  purge: "清理账户",
};
export function Events() {
  const [rev, change] = useState(0);
  const { value, error } = useGet<Event[]>("admin/security-events", rev);
  return (
    <Panel
      title="安全操作记录"
      actions={<button onClick={() => change(rev + 1)}>刷新</button>}
    >
      <p className="muted">最近 100 条操作记录</p>
      {error && <p role="alert">{tr(error)}</p>}
      <div className="scroll">
        <table>
          <thead>
            <tr>
              <th>时间</th>
              <th>操作</th>
              <th>操作人</th>
              <th>关联账户</th>
            </tr>
          </thead>
          <tbody>
            {value?.map((e, i) => (
              <tr key={i}>
                <td>{time(new Date(e.stamp * 1000).toISOString())}</td>
                <td>{tr(labels[e.event] ?? e.event)}</td>
                <td translate="no">{e.login ?? "—"}</td>
                <td translate="no">{e.member ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}
export function Security() {
  const [rev, bump] = useState(0);
  const { value, error } = useGet<Config>("admin/security", rev);
  return (
    <div className="stack security-center">
      {error && <p role="alert">{tr(error)}</p>}
      {rev > 0 && <p className="strategy-info">安全设置已保存</p>}
      {value && (
        <Settings
          key={value.revision + rev}
          initial={value}
          saved={() => bump(rev + 1)}
        />
      )}
    </div>
  );
}
function Settings({ initial, saved }: { initial: Config; saved: () => void }) {
  const { configured, locked, ...defaults } = initial;
  const [cfg, change] = useState(defaults),
    [secret, setSecret] = useState(""),
    [proof, done] = useState(""),
    [rev, bump] = useState(0),
    [busy, wait] = useState(false),
    [error, warn] = useState(""),
    [tested, success] = useState(false);
  const lock = (key: string) => locked.includes(key);
  const set = (part: Partial<typeof defaults>) => {
    change({ ...cfg, ...part });
    success(false);
    warn("");
  };
  async function submit(op: "save" | "test", form?: FormData) {
    wait(true);
    warn("");
    success(false);
    try {
      await api("admin/security/" + op, {
        ...cfg,
        secret,
        proof: proof || undefined,
        password: form?.get("password"),
        otp: form?.get("otp") || "",
      });
      if (op === "save") saved();
      else success(true);
    } catch (e) {
      warn((e as Error).message);
    } finally {
      wait(false);
      done("");
      bump((x) => x + 1);
    }
  }
  return (
    <form
      className="et stack"
      onSubmit={(e) => {
        e.preventDefault();
        void submit("save", new FormData(e.currentTarget));
      }}
    >
      <Panel title="登录与注册安全">
        <div className="stack">
          {locked.length > 0 && (
            <p className="strategy-info">
              {tr("环境变量已接管")}　{locked.join(", ")}
            </p>
          )}
          <label className="et-check">
            <input
              type="checkbox"
              checked={cfg.open}
              disabled={lock("open")}
              onChange={(e) => set({ open: e.target.checked })}
            />
            开放普通用户注册
          </label>
          <label className="et-check">
            <input
              type="checkbox"
              checked={cfg.enabled}
              disabled={lock("enabled")}
              onChange={(e) => set({ enabled: e.target.checked })}
            />
            启用 Cloudflare Turnstile
          </label>
          <p className="muted">
            公网管理员始终需要密码和动态验证码。关闭注册不影响现有账户登录和兑换邀请码。
          </p>
          <div className="et-fields">
            <label>
              Site Key
              <input
                value={cfg.site}
                disabled={lock("site")}
                maxLength={200}
                onChange={(e) => {
                  done("");
                  set({ site: e.target.value.trim() });
                }}
              />
            </label>
            <label>
              Secret Key
              <input
                type="password"
                autoComplete="new-password"
                value={secret}
                disabled={lock("secret")}
                maxLength={512}
                onChange={(e) => {
                  setSecret(e.target.value);
                  success(false);
                }}
                placeholder={tr(configured ? "已配置，留空保留" : "未配置")}
              />
            </label>
            <label>
              允许的域名
              <input
                value={cfg.hosts}
                placeholder="research.example.com"
                disabled={lock("hosts")}
                onChange={(e) => set({ hosts: e.target.value })}
              />
            </label>
          </div>
          <small>多个域名用英文逗号分隔，仅填写主机名。</small>
          {cfg.enabled && (
            <>
              <div className="tools">
                {["login", "register", "redeem"].map((name, i) => (
                  <label className="et-check" key={name}>
                    <input
                      type="checkbox"
                      checked={cfg.actions.includes(name)}
                      onChange={(e) =>
                        set({
                          actions: e.target.checked
                            ? [...cfg.actions, name]
                            : cfg.actions.filter((k) => k !== name),
                        })
                      }
                    />
                    {tr(["登录（含管理员）", "注册", "邀请码兑换"][i])}
                  </label>
                ))}
              </div>
              <Challenge
                key={rev}
                site={cfg.site}
                action="admin_test"
                done={done}
              />
              <div className="tools">
                <button
                  type="button"
                  disabled={busy || !proof}
                  onClick={() => submit("test")}
                >
                  测试配置
                </button>
                {tested && <b>测试通过</b>}
                <small>启用时，测试和保存分别需要一次安全验证。</small>
              </div>
            </>
          )}
        </div>
      </Panel>
      <Panel title="确认更改">
        <div className="et-fields">
          <label>
            管理员密码
            <input
              type="password"
              autoComplete="current-password"
              required
              name="password"
            />
          </label>
          <label>
            动态验证码（已启用时填写）
            <input
              name="otp"
              autoComplete="one-time-code"
              inputMode="numeric"
              maxLength={6}
            />
          </label>
        </div>
        {error && (
          <p className="warning" role="alert">
            {tr(error)}
          </p>
        )}
        <button className="primary" disabled={busy || (cfg.enabled && !proof)}>
          保存并应用
        </button>
      </Panel>
    </form>
  );
}
