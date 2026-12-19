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
export function creditHistory(m: Market, benchmark: string) {
  const data = m.credit?.series ?? {};
  const present = grades.filter((g) => Object.keys(data[g] ?? {}).length);
  const dates = present.length
    ? Object.keys(data[benchmark] ?? {})
        .filter((d) => present.every((g) => data[g][d]))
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
  if (!end || !data[grade]?.[end]) return;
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
  const begin = new Date(end);
  begin.setUTCFullYear(begin.getUTCFullYear() - years);
  const cutoff = begin.toISOString().slice(0, 10);
  const sample = points.slice(dates.findIndex((d) => d > cutoff));
  const rank = (sample.filter((x) => x <= spread).length * 100) / sample.length;
  const move = (n: number) =>
    points.length > n ? spread - points.at(-n - 1)! : undefined;
  return {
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
