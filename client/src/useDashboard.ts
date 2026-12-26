import { useEffect, useState } from "react";
import { api, workspace } from "./common";
import type { Market } from "./common";
import type { Update } from "./homeFx";

// A proxy may serve ordinary HTTP without forwarding WebSocket upgrades.
export function useDashboard(enabled: boolean) {
  const [value, set] = useState<Update>();
  useEffect(() => {
    set(undefined);
    if (!enabled) return;
    let stopped = false,
      ws: WebSocket | undefined,
      healthy = false;
    let retry = 0,
      watchdog = 0,
      polling = 0,
      pollId = 0,
      generation = 0;
    function disconnected() {
      set((v) =>
        !v
          ? {
              transport: "offline",
              time: Date.now() / 1000,
              pairs: {},
              daily: {},
            }
          : {
              ...v,
              transport: "offline",
              pairs: Object.fromEntries(
                Object.entries(v.pairs).map(([s, q]) => [
                  s,
                  { ...q, state: "offline" as const },
                ]),
              ),
            },
      );
    }
    async function poll() {
      if (stopped || healthy) return;
      const id = (pollId = ++generation);
      try {
        const data = await api<Update>(
          "home/quotes",
          undefined,
          "GET",
          AbortSignal.timeout(4000),
        );
        if (!stopped && !healthy && id === pollId)
          set({ ...data, transport: "http" });
      } catch {
        if (!stopped && !healthy && id === pollId) disconnected();
      }
      if (!stopped && !healthy && id === pollId)
        polling = window.setTimeout(poll, 2000);
    }
    function connect() {
      if (stopped) return;
      const url = new URL("/api/home/ws", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("workspace", workspace);
      let socket: WebSocket;
      function fallback() {
        if (stopped || ws !== socket) return;
        clearTimeout(watchdog);
        ws = undefined;
        socket?.close();
        if (healthy) disconnected();
        healthy = false;
        if (!pollId) void poll();
        retry = window.setTimeout(connect, 12000);
      }
      try {
        socket = ws = new WebSocket(url);
      } catch {
        fallback();
        return;
      }
      watchdog = window.setTimeout(fallback, 5500);
      socket.onmessage = (e) => {
        if (stopped || ws !== socket) return;
        let data: Update;
        try {
          data = JSON.parse(e.data);
        } catch {
          fallback();
          return;
        }
        healthy = true;
        clearTimeout(polling);
        pollId = 0;
        set((v) => ({
          ...data,
          transport: "ws",
          daily: data.daily ?? v?.daily ?? {},
        }));
        clearTimeout(watchdog);
        watchdog = window.setTimeout(fallback, 5500);
      };
      socket.onclose = (e) => {
        if (stopped || ws !== socket) return;
        if (e.code === 1008) {
          stop();
          set(undefined);
        } else fallback();
      };
    }
    function stop() {
      stopped = true;
      clearTimeout(retry);
      clearTimeout(watchdog);
      clearTimeout(polling);
      ws?.close();
    }
    connect();
    return stop;
  }, [enabled]);
  return enabled ? value : undefined;
}

// Keep a separate current view so a background sync cannot reset a form,
// reprice a research result, or replace a deliberately selected vintage.
export function useLatestMarket(base: Market | undefined, enabled: boolean) {
  const [latest, setLatest] = useState<Market>();
  const [failed, setFailed] = useState(false);
  const pinned = base && base.versions[0]?.id !== base.id;
  const current =
    latest &&
    (!base ||
      latest.id > base.id ||
      (latest.id === base.id &&
        ((latest.quality?.asof ?? "") > (base.quality?.asof ?? "") ||
          latest.rateStamp !== base.rateStamp)))
      ? latest
      : base;
  useEffect(() => {
    if (!enabled || pinned) return;
    let stopped = false,
      pending = false;
    async function check() {
      if (stopped || pending || document.hidden) return;
      pending = true;
      try {
        const { id, today, rateStamp } = await api<{
          id: number | null;
          today: string;
          rateStamp?: string;
        }>("market/latest", undefined, "GET", AbortSignal.timeout(8000));
        if (
          !stopped &&
          id &&
          (!current ||
            id > current.id ||
            current.quality?.asof !== today ||
            current.rateStamp !== rateStamp)
        ) {
          const next = await api<Market>(
            "market",
            undefined,
            "GET",
            AbortSignal.timeout(30000),
          );
          if (!stopped && next.id >= id) setLatest(next);
        }
        if (!stopped) setFailed(false);
      } catch {
        if (!stopped) setFailed(true);
      } finally {
        pending = false;
      }
    }
    void check();
    const timer = window.setInterval(check, 30000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("online", check);
    return () => {
      stopped = true;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("online", check);
    };
  }, [
    enabled,
    pinned,
    current?.id,
    current?.quality?.asof,
    current?.rateStamp,
  ]);
  return {
    latest: pinned ? base : current,
    failed: enabled && !pinned && failed,
  };
}
