export type Side = "bid" | "ask" | "mid";
export type Minute = {
  t: number;
  bid: number[];
  ask: number[];
  mid: number[];
  count: number;
  complete: boolean;
  official: boolean;
};
export const spans = { M1: 1, M5: 5, M15: 15, M30: 30, H1: 60, H4: 240 };
export type Span = keyof typeof spans;
export function candles(rows: Minute[], span: Span, side: Side) {
  const n = spans[span],
    step = n * 60;
  type Bar = {
    t: number;
    open: number;
    high: number;
    low: number;
    close: number;
    count: number;
    minutes: number;
    confirmed: boolean;
  };
  const result: Bar[] = [];
  for (const row of rows) {
    const t = Math.floor(row.t / step) * step;
    const [open, high, low, close] = row[side];
    const latest = result.at(-1);
    if (latest && latest.t === t) {
      latest.high = Math.max(high, latest.high);
      latest.low = Math.min(low, latest.low);
      latest.close = close;
      latest.minutes++;
      latest.confirmed &&= row.complete && row.official;
      latest.count += row.count;
    } else
      result.push({
        t,
        open,
        high,
        low,
        close,
        count: row.count,
        minutes: 1,
        confirmed: row.complete && row.official,
      });
  }
  for (const r of result) r.confirmed &&= r.minutes === n;
  return result;
}
export function withLatest(rows: Minute[], last?: Minute | null) {
  if (!last || (rows.at(-1)?.t ?? 0) > last.t) return rows;
  if (rows.at(-1)?.t === last.t) {
    if (rows.at(-1)?.complete && !last.complete) return rows;
    return [...rows.slice(0, -1), last];
  }
  return [...rows, last];
}
