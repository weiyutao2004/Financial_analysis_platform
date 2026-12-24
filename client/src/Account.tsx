import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Globe2, KeyRound, LogOut, ShieldCheck } from "lucide-react";
import { api, setWorkspace, workspace } from "./common";
import { locale, type Language, tr } from "./i18n";
import "./workspace.css";
import { useProtection } from "./Turnstile";
import { AccessHero } from "./AccessHero";
import { UserRound, LockKeyhole } from "lucide-react";
import { ConfirmClosure } from "./Members";

export type Preferences = {
  watchlist?: string[] | null;
  focus?: string;
  pinned?: string;
  etfPlan?: string;
  fxMode?: import("./homeFx").FxMode;
  language?: Language;
  days?: number;
};
export type Session = {
  session: string;
  paused?: boolean;
  role: "user" | "admin" | "both";
  login: string;
  prefs: Preferences;
};
type PreferenceChange = Preferences | ((latest: Preferences) => Preferences);
export type Update = (changes: PreferenceChange) => Promise<boolean>;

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
  const [otp, showOtp] = useState(false);
  const protection = useProtection(!user, invite ? "register" : "login");
  const [language, change] = useState<Language>("system");
  const [closing, close] = useState(false);
  const [dialog, show] = useState(false);
  const [queue] = useState(() => ({
    current: Promise.resolve(),
    prefs: {} as Preferences,
  }));
  function accept(s: Session) {
    queue.prefs = s.prefs;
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
      queue.prefs = {};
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
      if (!user) protection.reset();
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
        if (invite && f.get("password") !== f.get("confirm"))
          throw Error("两次输入的密码不一致");
        const s = await api<Session>(invite ? "register" : "login", {
          login: f.get("login"),
          proof: protection.proof,
          password: f.get("password"),
          ...(!invite ? { otp: f.get("otp") || "" } : {}),
          code: f.get("code") || undefined,
        });
        const prefs = { ...s.prefs };
        if (language !== "system" && !s.prefs.language)
          prefs.language = language;
        if (prefs.language !== s.prefs.language) {
          setWorkspace(s.session);
          try {
            await api("preferences", { language }, "PUT");
          } catch (e) {
            fail((e as Error).message);
          }
        }
        accept({ ...s, prefs });
      }
    });
  }
  if (!ready) return <div className="empty">{tr("正在连接…")}</div>;
  if (!user) {
    function mode(value: boolean) {
      register(value);
      protection.reset();
      showOtp(false);
      fail("");
    }
    return (
      <div className="access-page">
        <AccessHero />
        <div className="access-pane">
          <LanguagePicker value={language} select={change} />
          <form
            key={setup ? "setup" : invite ? "new" : "login"}
            className="access-form"
            onSubmit={submit}
          >
            {!setup && (protection.open || invite) && (
              <div className="access-tabs">
                {[false, true].map((value) => (
                  <button
                    key={String(value)}
                    type="button"
                    disabled={busy}
                    aria-pressed={value === invite}
                    onClick={() => mode(value)}
                  >
                    {tr(value ? "注册" : "登录")}
                  </button>
                ))}
              </div>
            )}
            <div>
              <h2>
                {tr(
                  setup ? "初始化工作区" : invite ? "创建个人账户" : "欢迎回来",
                )}
              </h2>
              <p>
                {tr(
                  setup
                    ? "使用启动窗口的一次性初始化码"
                    : invite
                      ? "无需邀请码即可注册。"
                      : "登录衡川研究工作区",
                )}
              </p>
            </div>
            {setup && (
              <label>
                {tr("启动窗口的一次性初始化码")}
                <span>
                  <KeyRound />
                  <input required name="code" autoComplete="off" />
                </span>
              </label>
            )}
            <label>
              {tr("用户名")}
              <span>
                <UserRound />
                <input
                  required
                  name="login"
                  minLength={2}
                  maxLength={40}
                  autoComplete="username"
                  placeholder={tr("2–40 位字母、数字、中文或 ._-")}
                />
              </span>
            </label>
            <label>
              {tr("密码")}
              <span>
                <LockKeyhole />
                <input
                  name="password"
                  type="password"
                  minLength={setup || invite ? 10 : 1}
                  maxLength={160}
                  autoComplete={
                    setup || invite ? "new-password" : "current-password"
                  }
                  placeholder={tr(
                    setup || invite ? "至少 10 个字符" : "请输入密码",
                  )}
                  required
                />
              </span>
            </label>
            {invite ? (
              <>
                <label>
                  {tr("确认密码")}
                  <span>
                    <LockKeyhole />
                    <input
                      type="password"
                      name="confirm"
                      required
                      minLength={10}
                      maxLength={160}
                      autoComplete="new-password"
                    />
                  </span>
                </label>
                <label>
                  {tr("邀请码（选填）")}
                  <span>
                    <KeyRound />
                    <input
                      name="code"
                      autoComplete="off"
                      maxLength={100}
                      placeholder={tr(
                        "填写有效邀请码，同时开通全部策略研究功能。",
                      )}
                    />
                  </span>
                </label>
              </>
            ) : (
              !setup &&
              (otp ? (
                <label>
                  {tr("动态验证码")}
                  <span>
                    <ShieldCheck />
                    <input
                      name="otp"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      pattern="[0-9]{6}"
                      maxLength={6}
                      placeholder={tr("管理员必填")}
                    />
                  </span>
                </label>
              ) : (
                <button
                  type="button"
                  className="text"
                  onClick={() => showOtp(true)}
                >
                  {tr("使用动态验证码")}
                </button>
              ))
            )}
            {error && (
              <div role="alert" className="warning">
                {tr(error)}
              </div>
            )}
            {protection.widget}
            <button disabled={busy || protection.blocked} className="primary">
              {tr(
                setup
                  ? "创建首个兼具管理权限的账户"
                  : invite
                    ? "注册并登录"
                    : "登录",
              )}
            </button>
            {!setup && (protection.open || invite) && (
              <small>
                {tr(invite ? "已有账户？" : "还没有账户？")}{" "}
                <button
                  type="button"
                  disabled={busy}
                  className="text"
                  onClick={() => mode(!invite)}
                >
                  {tr(invite ? "返回登录" : "注册")}
                </button>
              </small>
            )}
          </form>
        </div>
      </div>
    );
  }
  function update(part: PreferenceChange) {
    const current = user;
    if (!current) return Promise.resolve(false);
    const saved = queue.current.then(async () => {
      if (workspace !== current.session) return false;
      try {
        // Resolve quick successive stars against the preceding acknowledged list.
        const delta = typeof part === "function" ? part(queue.prefs) : part;
        const prefs = await api<Preferences>("preferences", delta, "PUT");
        if (workspace !== current.session) return false;
        fail("");
        accept({ ...current, prefs });
        return true;
      } catch (e) {
        if (workspace === current.session) fail((e as Error).message);
        return false;
      }
    });
    queue.current = saved.then(() => {});
    return saved;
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
