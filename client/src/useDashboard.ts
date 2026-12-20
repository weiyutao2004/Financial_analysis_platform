import { useEffect, useState } from "react";
import { workspace } from "./common";
import type { Update } from "./homeFx";

export function useDashboard(enabled: boolean) {
  const [value, set] = useState<Update>();
  useEffect(() => {
    if (!enabled) {
      set(undefined);
      return;
    }
    let stopped = false,
      ws: WebSocket | undefined,
      timer = 0,
      watchdog = 0;
    function disconnected() {
      set(
        (v) =>
          v && {
            ...v,
            pairs: Object.fromEntries(
              Object.entries(v.pairs).map(([s, q]) => [
                s,
                { ...q, state: "offline" as const },
              ]),
            ),
          },
      );
    }
    function connect() {
      if (stopped) return;
      const url = new URL("/api/home/ws", location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      url.searchParams.set("workspace", workspace);
      const socket = (ws = new WebSocket(url));
      socket.onmessage = (e) => {
        if (stopped || ws !== socket) return;
        const data = JSON.parse(e.data);
        set((v) => ({ ...data, daily: data.daily ?? v?.daily ?? {} }));
        clearTimeout(watchdog);
        watchdog = window.setTimeout(() => {
          disconnected();
          socket.close();
        }, 5500);
      };
      socket.onclose = (e) => {
        clearTimeout(watchdog);
        if (stopped) return;
        disconnected();
        if (e.code !== 1008) timer = window.setTimeout(connect, 3000);
      };
    }
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearTimeout(watchdog);
      ws?.close();
    };
  }, [enabled]);
  return enabled ? value : undefined;
}
