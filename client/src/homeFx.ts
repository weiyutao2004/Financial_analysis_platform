// Presentation only. Never append a live price to a research snapshot.
export type FxMode = "blend" | "history" | "oanda";
export type State =
  "live" | "closed" | "stale" | "offline" | "reference" | "none";
export type Price = { state: State; bid?: number; ask?: number; ts?: number };
export type Update = {
  quoteAge?: number;
  hidden?: string[];
  transport?: "ws" | "http" | "offline";
  time: number;
  pairs: Record<string, Price>;
  daily: Record<string, Record<string, number>>;
};
export type Point = { day: string; value: number; source?: string };
type Leg = { symbol: string; reverse: boolean };
type Tick = {
  bid: number;
  ask: number;
  ts: number;
  state: State;
  cross: boolean;
};
export type Display = {
  data: Point[];
  state: State;
  tick?: Tick;
  change?: number;
  basis?: string;
};

const valid = (v: number | undefined): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0;
function leg(u: Update, a: string, b: string): Leg | undefined {
  const direct = a + "_" + b,
    reverse = b + "_" + a;
  if (u.pairs[direct]) return { symbol: direct, reverse: false };
  if (u.pairs[reverse]) return { symbol: reverse, reverse: true };
}
function tick(u: Update, l: Leg): Tick | undefined {
  const { bid, ask, ts, state } = u.pairs[l.symbol];
  if (
    !valid(ts) ||
    !valid(bid) ||
    !valid(ask) ||
    bid > ask ||
    ts > u.time + 0.5
  )
    return;
  return {
    bid: l.reverse ? 1 / ask : bid,
    ask: l.reverse ? 1 / bid : ask,
    ts,
    state:
      state === "live" && u.time - ts > (u.quoteAge ?? 30) ? "stale" : state,
    cross: false,
  };
}
function route(u: Update, key: string) {
  const [a, b] = key.split("/");
  if (u.hidden?.includes(a + "_" + b) || u.hidden?.includes(b + "_" + a))
    return {
      prices: new Map<string, Point>(),
      value: undefined,
      state: "none" as State,
    };
  const direct = leg(u, a, b);
  const left = a !== "USD" && b !== "USD" ? leg(u, a, "USD") : undefined;
  const right = left ? leg(u, "USD", b) : undefined;
  const q = direct ? tick(u, direct) : undefined;
  let value = q;
  const both = left && right;
  let status: State = direct ? u.pairs[direct.symbol].state : "none";
  if (both && q?.state !== "live") {
    const x = tick(u, left),
      y = tick(u, right);
    const states = [u.pairs[left.symbol].state, u.pairs[right.symbol].state];
    if (!q)
      status = states.includes("offline")
        ? "offline"
        : states.includes("closed")
          ? "closed"
          : "stale";
    if (
      x?.state === "live" &&
      y?.state === "live" &&
      Math.abs(x.ts - y.ts) <= 2
    ) {
      value = {
        bid: x.bid * y.bid,
        ask: x.ask * y.ask,
        ts: Math.min(x.ts, y.ts),
        state: "live",
        cross: true,
      };
    }
  }
  const prices = new Map<string, Point>();
  function daily(l: Leg, d: string) {
    const n = u.daily[l.symbol]?.[d];
    if (valid(n)) return l.reverse ? 1 / n : n;
  }
  if (both)
    for (const day of Object.keys(u.daily[left.symbol] || {})) {
      const x = daily(left, day),
        y = daily(right, day);
      if (x && y)
        prices.set(day, { day, value: x * y, source: "OANDA · 交叉日收盘" });
    }
  if (direct)
    for (const day of Object.keys(u.daily[direct.symbol] || {})) {
      const v = daily(direct, day);
      if (v) prices.set(day, { day, value: v, source: "OANDA · 日收盘" });
    }
  return {
    value,
    prices,
    state: value?.state ?? (status === "live" ? "stale" : status),
  };
}
export function offshoreReference(series: Record<string, number[]> = {}) {
  return Object.entries(series)
    .filter(([, x]) => valid(x[0]))
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([day, x]) => ({ day, value: x[0] }));
}

export function display(
  key: string,
  history: Point[],
  mode: FxMode,
  u?: Update,
): Display {
  const data = mode === "oanda" ? [] : history.slice();
  if (mode === "history" || !u)
    return { data, state: data.length ? "reference" : "none" };
  const { value, prices, state } = route(u, key);
  const today = new Date(u.time * 1000).toISOString().slice(0, 10);
  // Preserve the snapshot for overlapping days, fill genuine holes as well
  // as the tail. A single recent public mark must not hide 90 daily closes.
  const existing = new Set(data.map((p) => p.day));
  for (const [day, point] of prices) {
    if (!existing.has(day) && day < today) data.push(point);
  }
  if (data.length > existing.size)
    data.sort((a, b) => a.day.localeCompare(b.day));
  if (value) {
    const day = new Date(value.ts * 1000).toISOString().slice(0, 10);
    const last = data.at(-1);
    if (
      (!last || day >= last.day) &&
      day <= today &&
      (value.state === "live" || !last || day > last.day) &&
      (day === today || !prices.has(day))
    ) {
      if (last?.day === day) data.pop();
      data.push({
        day,
        value: (value.bid + value.ask) / 2,
        source:
          value.state === "live"
            ? value.cross
              ? "OANDA · 实时交叉中间价"
              : "OANDA · 实时中间价"
            : "OANDA · 最后报价",
      });
    }
  }
  const last = data.at(-1);
  const previous =
    last &&
    [...prices.keys()]
      .filter((d) => d < last.day)
      .sort()
      .at(-1);
  const basis = last?.source && previous ? prices.get(previous) : undefined;
  return {
    data,
    state: state === "none" && data.length ? "reference" : state,
    tick: value,
    change: last && basis ? 100 * (last.value / basis.value - 1) : undefined,
    basis: basis?.day,
  };
}
