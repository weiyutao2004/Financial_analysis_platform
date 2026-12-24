import { useEffect, useRef, useState } from "react";
import { api } from "./common";
import { tr } from "./i18n";
type TurnstileAPI = {
  render: (container: HTMLElement, options: Record<string, unknown>) => string;
  remove: (id: string) => void;
};
declare global {
  interface Window {
    turnstile?: TurnstileAPI;
  }
}
let loading: Promise<TurnstileAPI> | undefined;
function script() {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!loading) {
    loading = new Promise<TurnstileAPI>((resolve, reject) => {
      const tag = document.createElement("script");
      const fail = () => {
        tag.remove();
        loading = undefined;
        reject(Error("安全验证服务不可用，请稍后重试"));
      };
      const timeout = window.setTimeout(fail, 15000);
      tag.src =
        "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      tag.async = true;
      tag.onload = () => {
        clearTimeout(timeout);
        if (window.turnstile) resolve(window.turnstile);
        else fail();
      };
      tag.onerror = () => {
        clearTimeout(timeout);
        fail();
      };
      document.head.appendChild(tag);
    });
  }
  return loading;
}
export function Challenge({
  site,
  action,
  done,
}: {
  site: string;
  action: string;
  done: (v: string) => void;
}) {
  const target = useRef<HTMLDivElement>(null);
  const [error, warn] = useState("");
  const [rev, bump] = useState(0);
  useEffect(() => {
    done("");
    warn("");
    if (!site) return;
    let active = true,
      id: string | undefined;
    const failed = () => {
      if (active) {
        done("");
        warn("安全验证失败或已过期，请重新验证");
      }
    };
    script()
      .then((api) => {
        if (!active || !target.current) return;
        id = api.render(target.current, {
          sitekey: site,
          action,
          theme: "light",
          size: "flexible",
          language: document.documentElement.lang === "en" ? "en" : "zh-cn",
          callback: (v: string) => {
            if (active) {
              warn("");
              done(v);
            }
          },
          "expired-callback": failed,
          "timeout-callback": failed,
          "error-callback": failed,
        });
      })
      .catch(failed);
    return () => {
      active = false;
      if (id !== undefined) window.turnstile?.remove(id);
    };
  }, [site, action, rev, done]);
  if (!site) return null;
  return (
    <div className="challenge" translate="no">
      <div ref={target} />
      {error && (
        <button
          type="button"
          className="text"
          onClick={() => bump((n) => n + 1)}
        >
          {tr(error)}
        </button>
      )}
    </div>
  );
}

type Policy = { open: boolean; actions: string[]; site: string };
export function useProtection(active: boolean, action: string) {
  const [config, set] = useState<Policy>(),
    [error, warn] = useState(""),
    [proof, done] = useState(""),
    [rev, bump] = useState(0);
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    api<Policy>("auth/config", undefined, "GET", controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) {
          warn("");
          set(value);
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) warn(e.message);
      });
    return () => controller.abort();
  }, [active, rev]);
  const reset = () => {
    done("");
    bump((n) => n + 1);
  };
  const site = config?.actions.includes(action) ? config.site : "";
  return {
    proof: proof || undefined,
    open: config?.open,
    blocked: !config || !!error || Boolean(site && !proof),
    reset,
    widget: error ? (
      <button type="button" className="text" onClick={reset}>
        {tr(error)} · {tr("重试")}
      </button>
    ) : (
      <Challenge key={rev} site={site} action={action} done={done} />
    ),
  };
}
