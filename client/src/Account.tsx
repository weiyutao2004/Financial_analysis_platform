import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Globe2, KeyRound, LogOut, ShieldCheck } from "lucide-react";
import { api, setWorkspace, workspace } from "./common";
import { locale, type Language, tr } from "./i18n";
import "./workspace.css";
import { ConfirmClosure } from "./Members";

export type Preferences = {
  etfs?: string[];
  etfPlan?: string;
  fxMode?: import("./homeFx").FxMode;
  language?: Language;
  watch?: string[] | null;
  cards?: string[] | null;
  days?: number;
};
export type Session = {
  session: string;
  paused?: boolean;
  role: "user" | "admin" | "both";
  login: string;
  prefs: Preferences;
};
export type Update = (changes: Preferences) => void;

function LanguagePicker({
  value,
  select,
}: {
  value: Language;
  select: (v: Language) => void;
}) {
  return (
    <label className="language">
      <Globe2 size={15} />
      <select
        aria-label="Language"
        value={value}
        onChange={(e) => select(e.target.value as Language)}
      >
        <option value="system">{tr("跟随系统")}</option>
        <option value="zh">简体中文</option>
        <option value="en">English</option>
      </select>
    </label>
  );
}

export function Gate({
  children,
}: {
  children: (user: Session, update: Update, tools: ReactNode) => ReactNode;
}) {
  const [ready, setReady] = useState(false),
    [user, enter] = useState<Session>(),
    [busy, wait] = useState(false);
  const [setup, first] = useState(false),
    [invite, register] = useState(false),
    [error, fail] = useState("");
  const [language, change] = useState<Language>("system");
  const [closing, close] = useState(false);
  const [dialog, show] = useState(false);
  const [queue] = useState(() => ({ current: Promise.resolve() }));
  function accept(s: Session) {
    enter(s);
    setWorkspace(s.session);
    change(s.prefs.language || "system");
  }
  useEffect(() => {
    api<Session & { setup?: boolean }>("session")
      .then((s) => {
        if (s.session) accept(s);
        else first(!!s.setup);
      })
      .catch((e) => fail(e.message))
      .finally(() => setReady(true));
    const expire = () => {
      setWorkspace("");
      enter(undefined);
      first(false);
      close(false);
      show(false);
      register(false);
      change("system");
      fail("会话已结束，请重新登录");
    };
    window.addEventListener("session-end", expire);
    const check = () => {
      if (document.visibilityState === "visible")
        void api("session/check").catch(() => {});
    };
    const timer = window.setInterval(check, 60000);
    document.addEventListener("visibilitychange", check);
    return () => {
      window.removeEventListener("session-end", expire);
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
    };
  }, []);
  locale(language);
  async function run(task: () => Promise<void>) {
    wait(true);
    fail("");
    try {
      await task();
    } catch (e) {
      fail((e as Error).message);
    } finally {
      wait(false);
    }
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    void run(async () => {
      if (user) {
        await api("password", { current: f.get("current"), new: f.get("new") });
        window.location.reload();
      } else {
        const s = await api<Session>("login", {
          login: f.get("login"),
          password: f.get("password"),
          otp: f.get("otp") || "",
          code: f.get("code") || undefined,
          claim_local: f.has("claim"),
        });
        const prefs = { ...s.prefs };
        if (language !== "system" && !s.prefs.language)
          prefs.language = language;
        if (setup && f.has("claim") && s.role === "both" && !prefs.watch) {
          try {
            const old: unknown = JSON.parse(
              localStorage.getItem("hengchuan.watch") || "null",
            );
            if (Array.isArray(old))
              prefs.watch = old
                .filter(
                  (p) =>
                    typeof p?.target === "string" &&
                    typeof p?.origin === "string" &&
                    /^[A-Z]{6}$/.test(p.target + p.origin),
                )
                .slice(0, 160)
                .map((p) => p.target + "/" + p.origin);
          } catch {
            /* Private browsing can disable local storage. */
          }
        }
        if (
          prefs.watch !== s.prefs.watch ||
          prefs.language !== s.prefs.language
        ) {
          setWorkspace(s.session);
          try {
            await api("preferences", prefs, "PUT");
          } catch (e) {
            fail((e as Error).message);
          }
        }
        accept({ ...s, prefs });
      }
    });
  }
  if (!ready) return <div className="empty">{tr("正在连接…")}</div>;
  if (!user)
    return (
      <div className="login-bg">
        <form className="auth panel" onSubmit={submit}>
          <div className="toolbar">
            <strong>
              <img src="/logo.svg" alt="" />
              {tr("衡川研究")}
            </strong>
            <LanguagePicker value={language} select={change} />
          </div>
          <h1>
            {tr(
              setup ? "初始化工作区" : invite ? "激活个人账户" : "登录工作区",
            )}
          </h1>
          {(setup || invite) && (
            <label>
              {tr(setup ? "启动窗口的一次性初始化码" : "邀请码")}
              <input required name="code" autoComplete="off" />
            </label>
          )}
          <label>
            {tr("用户名")}
            <input
              required
              name="login"
              minLength={2}
              maxLength={40}
              autoComplete="username"
              placeholder={tr("2–40 位字母、数字、中文或 ._-")}
            />
          </label>
          <label>
            {tr("密码")}
            <input
              type="password"
              name="password"
              minLength={setup || invite ? 10 : 1}
              maxLength={160}
              required
              autoComplete={
                setup || invite ? "new-password" : "current-password"
              }
              placeholder={tr("至少 10 个字符")}
            />
          </label>
          {setup ? (
            <label className="inline">
              <input type="checkbox" name="claim" />
              {tr("接管本机旧版 local 账本（限原使用者）")}
            </label>
          ) : (
            !invite && (
              <label>
                {tr("动态验证码（已启用时填写）")}
                <input
                  name="otp"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  maxLength={6}
                />
              </label>
            )
          )}
          {error && (
            <div role="alert" className="warning">
              {tr(error)}
            </div>
          )}
          <button disabled={busy} className="primary">
            {tr(
              setup
                ? "创建首个兼具管理权限的账户"
                : invite
                  ? "激活并登录"
                  : "登录",
            )}
          </button>
          {!setup && (
            <button
              type="button"
              className="text"
              onClick={() => {
                register(!invite);
                fail("");
              }}
            >
              {tr(invite ? "返回登录" : "使用邀请码激活")}
            </button>
          )}
          <small>HENGCHUAN RESEARCH　·　v0.14.0</small>
        </form>
      </div>
    );
  function update(part: Preferences) {
    if (!user) return;
    const prefs = { ...user.prefs, ...part };
    accept({ ...user, prefs });
    const id = user.session;
    queue.current = queue.current
      .then(async () => {
        if (workspace === id) await api("preferences", prefs, "PUT");
      })
      .catch((e) => fail(e.message));
  }
  const tools = (
    <div className="account-line">
      <LanguagePicker
        value={language}
        select={(v) => update({ language: v })}
      />
      <button translate="no" onClick={() => show(true)} title={tr("修改密码")}>
        <KeyRound size={14} />
        {user.login}
      </button>
      <button
        disabled={busy}
        onClick={() =>
          void run(async () => {
            await api("logout", {});
            window.location.reload();
          })
        }
      >
        <LogOut size={14} />
        {tr("退出")}
      </button>
    </div>
  );
  return (
    <>
      {user.paused ? (
        <div className="login-bg">
          <div className="auth panel">
            <h2>账户已恢复</h2>
            <p>
              模拟账本仍冻结。继续后按最新可用报价恢复风控，持仓费用含冻结时段。日度账户在下次同步时补估。
            </p>
            <button
              className="primary"
              disabled={busy}
              onClick={() =>
                run(async () => {
                  await api("resume", {});
                  window.location.reload();
                })
              }
            >
              恢复个人账本
            </button>
            <button
              onClick={() =>
                run(async () => {
                  await api("logout", {});
                  window.location.reload();
                })
              }
            >
              退出
            </button>
          </div>
        </div>
      ) : (
        children(user, update, tools)
      )}
      {closing && (
        <ConfirmClosure
          self
          profile={{ login: user.login, created: "" }}
          back={() => close(false)}
          done={() => window.location.reload()}
        />
      )}
      {error && !dialog && (
        <button className="toast" role="alert" onClick={() => fail("")}>
          {tr(error)} ×
        </button>
      )}
      {dialog && (
        <div className="login-bg modal-layer">
          <form className="auth panel" onSubmit={submit}>
            <h2>
              <ShieldCheck size={18} />
              {tr("修改密码")}
            </h2>
            <label>
              {tr("当前密码")}
              <input
                type="password"
                name="current"
                required
                autoComplete="current-password"
              />
            </label>
            <label>
              {tr("新密码（至少 10 个字符）")}
              <input
                type="password"
                name="new"
                minLength={10}
                required
                autoComplete="new-password"
              />
            </label>
            {error && <p className="warning">{tr(error)}</p>}
            <button className="primary" disabled={busy}>
              {tr("保存并重新登录")}
            </button>
            <button
              type="button"
              onClick={() => {
                show(false);
                fail("");
              }}
            >
              {tr("取消")}
            </button>
            {user.role === "user" && (
              <button
                type="button"
                className="danger"
                onClick={() => {
                  show(false);
                  close(true);
                }}
              >
                注销账户
              </button>
            )}
          </form>
        </div>
      )}
    </>
  );
}
