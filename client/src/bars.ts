export type Bar = {
  start: string;
  end: string;
  open: number;
  high: number;
  low: number;
  close: number;
  count: number;
};
export function aggregate(input: Bar[], period: string) {
  const bars: Bar[] = [];
  let previous = "";
  for (const row of input) {
    const date = new Date(row.start);
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    const key =
      period === "周 K"
        ? date.toISOString().slice(0, 10)
        : period === "月 K"
          ? row.start.slice(0, 7)
          : row.start;
    if (key !== previous) {
      bars.push({ ...row });
      previous = key;
    } else {
      const bar = bars[bars.length - 1];
      bar.end = row.end;
      bar.close = row.close;
      bar.high = Math.max(row.high, bar.high);
      bar.low = Math.min(row.low, bar.low);
      bar.count += row.count;
    }
  }
  return bars;
}
export function average(rows: Bar[], period: number) {
  return rows.map((_, i) =>
    i + 1 < period
      ? null
      : rows.slice(i + 1 - period, i + 1).reduce((a, b) => a + b.close, 0) /
        period,
  );
}

// Changes are based on bar closes, including a possibly incomplete last period.
export function closeChange(
  base: Bar | undefined,
  latest: Bar | undefined,
  yieldSeries = false,
) {
  if (
    !base ||
    !latest ||
    !Number.isFinite(base.close) ||
    !Number.isFinite(latest.close)
  )
    return;
  if (yieldSeries) return (latest.close - base.close) * 100;
  if (base.close <= 0) return;
  return (latest.close / base.close - 1) * 100;
}

export function barExport(bars: Bar[], yieldSeries = false) {
  const last = bars.at(-1);
  return [
    [
      "起始",
      "截止",
      "开",
      "高",
      "低",
      "收",
      "观测数",
      "比较截止日",
      yieldSeries ? "至最新变化 bp" : "至最新变动率 %",
    ],
    ...bars.map((b) => [
      b.start,
      b.end,
      b.open,
      b.high,
      b.low,
      b.close,
      b.count,
      last?.end,
      closeChange(b, last, yieldSeries),
    ]),
  ];
}
