import type { Market } from "./common";

export const currencies = {
  USD: "美元",
  EUR: "欧元",
  CNY: "人民币",
  GBP: "英镑",
  JPY: "日元",
  CHF: "瑞郎",
  CAD: "加元",
  AUD: "澳元",
  NZD: "新西兰元",
  NOK: "挪威克朗",
  SEK: "瑞典克朗",
  HKD: "港元",
  SGD: "新加坡元",
};
export type Currency = keyof typeof currencies;
export type Pair = { origin: Currency; target: Currency };
export const codes = Object.keys(currencies) as Currency[];
export const priceDigits = (value: number) =>
  value < 0.1 ? 7 : value < 10 ? 5 : 4;
export const seriesKey = (c: Currency) => (c === "CNY" ? "h10" : c);
export const pairName = ({ origin, target }: Pair) => target + "/" + origin;
export function rates(m: Market, { origin, target }: Pair) {
  const leg = (c: Currency) => m.onshore?.series?.[seriesKey(c)] ?? {};
  const a = leg(origin),
    b = leg(target);
  const days = Object.keys(origin === "USD" ? b : a).sort();
  return days.flatMap((day) => {
    const left = origin === "USD" ? 1 : a[day],
      right = target === "USD" ? 1 : b[day];
    return typeof left === "number" &&
      typeof right === "number" &&
      left > 0 &&
      right > 0
      ? [{ day, value: left / right }]
      : [];
  });
}
export function fxReport(m: Market, pair: Pair) {
  return [pair.origin, pair.target]
    .filter((c) => c !== "USD")
    .map((c) => m.onshore?.reports[seriesKey(c)]);
}

export const grades = ["AAA", "AA+", "AA", "AA−", "A+", "A"];
export function creditHistory(m: Market, benchmark: string, only?: string) {
  const data = m.credit?.series ?? {};
  const present = grades.filter((g) => Object.keys(data[g] ?? {}).length);
  const required = only ? [only] : present;
  const dates = present.length
    ? Object.keys(data[benchmark] ?? {})
        .filter((d) => required.every((g) => data[g]?.[d]))
        .sort()
    : [];
  return { dates, present, data };
}

export function creditCell(
  history: ReturnType<typeof creditHistory>,
  benchmark: string,
  grade: string,
  termIndex: number,
  years: number,
) {
  const { dates, data } = history;
  const end = dates.at(-1);
  if (!end || !Number.isFinite(data[grade]?.[end]?.[termIndex])) return;
  const rate = data[grade][end][termIndex],
    ref = data[benchmark][end][termIndex];
  // Convert to hundredths of one basis point before comparing equal spreads.
  const points = dates.map(
    (d) =>
      Math.round(
        (data[grade][d][termIndex] - data[benchmark][d][termIndex]) * 10000,
      ) / 100,
  );
  const spread = points.at(-1)!;
  const cutoff = offsetMonths(end, years * 12);
  const sample = points.slice(dates.findIndex((d) => d > cutoff));
  const rank = (sample.filter((x) => x <= spread).length * 100) / sample.length;
  const move = (n: number) =>
    points.length > n ? spread - points.at(-n - 1)! : undefined;
  return {
    dates,
    grade,
    rate,
    ref,
    points,
    spread,
    rank,
    move,
    n: sample.length,
    short: dates[0] > cutoff,
  };
}

export const creditMetrics = [
  "信用利差",
  "到期收益率",
  "1 期变化",
  "5 期变化",
  "21 期变化",
  "历史分位",
];
export function offsetMonths(end: string, months: number) {
  const d = new Date(end),
    day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() - months);
  const last = new Date(
    Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0),
  ).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}
export function changeSeries(values: number[], lag: number) {
  return values.map((v, i) =>
    i < lag ? null : Math.round((v - values[i - lag]) * 1e6) / 1e6,
  );
}
// Each observation is ranked only against the trailing calendar window ending that day.
// Upper bound includes ties. Keep an ordered sample so long histories stay interactive.
export function rollingWindow(
  days: string[],
  values: number[],
  years: number,
  stat: (sorted: readonly number[], n: number) => number,
) {
  const sorted: number[] = [];
  let start = 0;
  const upper = (x: number) => {
    let lo = 0,
      hi = sorted.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sorted[mid] <= x) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return values.map((v, i) => {
    const cutoff = offsetMonths(days[i], years * 12);
    while (days[start] <= cutoff) {
      sorted.splice(upper(values[start++]) - 1, 1);
    }
    const n = upper(v) + 1;
    sorted.splice(n - 1, 0, v);
    return stat(sorted, n);
  });
}
export function rollingRank(days: string[], values: number[], years: number) {
  return rollingWindow(days, values, years, (s, n) => (n * 100) / s.length);
}
export function sameDayDifference(
  a: Record<string, number>,
  b: Record<string, number>,
  scale = 100,
) {
  return Object.fromEntries(
    Object.keys(a)
      .filter((d) => Number.isFinite(a[d]) && Number.isFinite(b[d]))
      .sort()
      .map((d) => [d, Math.round((a[d] - b[d]) * scale * 1e6) / 1e6]),
  );
}
export function creditValues(
  cell: NonNullable<ReturnType<typeof creditCell>>,
  rates: number[],
  metric: string,
  years: number,
) {
  if (metric === "历史分位") return rollingRank(cell.dates, cell.points, years);
  if (metric === "到期收益率") return rates;
  if (metric === "信用利差") return cell.points;
  return changeSeries(cell.points, parseInt(metric));
}
export function statistics(data: number[]) {
  const s = [...data].sort((a, b) => a - b),
    n = s.length;
  if (!n) return;
  const mean = s.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  return {
    low: s[0],
    high: s[n - 1],
    median: (s[Math.floor((n - 1) / 2)] + s[Math.floor(n / 2)]) / 2,
    mean,
    sd,
  };
}

// Add explicit null slots on dates when a peer index was published. Changes and
// rolling windows are still calculated on the index's actual observations.
export function observationAxis(primary: string[], peers: string[][]) {
  const last = primary.at(-1);
  if (!last) return [];
  return Array.from(
    new Set([
      ...primary,
      ...peers.flat().filter((d) => d >= primary[0] && d <= last),
    ]),
  ).sort();
}
