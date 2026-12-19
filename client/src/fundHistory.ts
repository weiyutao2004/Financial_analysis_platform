import type { Market } from "./common";
import type { FundLines } from "./SpotChart";
import type { Fund, FundRow, Session } from "./Research";

// Source previews still read each unmodified feed through sourceData.
export function fundCatalog(m: Market, session: Session) {
  const products = {
    ...m.research?.funds,
    ...m.domesticHistory,
    ...session.extra.funds,
  };
  return Object.fromEntries(
    Object.entries(products).filter(([, f]) => f.rows.length),
  );
}

// Keep an explicit choice, including an empty choice after a file was removed.
export function fundChoice(
  keys: string[],
  selected: string,
  preferred: string,
  previous?: string,
  hasFile = false,
  hasBenchmark = false,
) {
  if (previous === undefined)
    return [selected, preferred].find((k) => keys.includes(k)) ?? keys[0] ?? "";
  if (
    previous === "cash" ||
    previous === "fixed" ||
    (previous === "benchmark" && hasBenchmark) ||
    (previous === "file" && hasFile)
  )
    return previous;
  return keys.includes(previous) ? previous : "";
}

export type YieldOrigin =
  | "reported"
  | "alternate"
  | "compound"
  | "simple"
  | "interpolated";
export type YieldSeries = Record<string, [number, YieldOrigin]>;
export type FundYields = Record<string, YieldSeries>;
export const yieldSource = {
  reported: "原始观测",
  alternate: "同日副本",
  simple: "单利复算",
  compound: "复利复算",
  interpolated: "线性插值",
  policy: "政策利率",
  sora: "SORA",
  cash: "现金",
  loan: "借款",
  fixed: "自定年率",
};
export type DisplayRow = FundRow & {
  displayRate?: number;
  rateOrigin?: YieldOrigin;
};

// Only the display rows include inferred dates. Source exports and settlement
// continue to use the original observations, including zero and negative rates.
export function yieldRows(rows: FundRow[], series?: YieldSeries): DisplayRow[] {
  const entries = new Map(rows.map((row) => [row.day, row]));
  for (const day of Object.keys(series ?? {})) {
    if (!entries.has(day)) entries.set(day, { day });
  }
  return [...entries.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .map((row) => {
      const point = series?.[row.day];
      return {
        ...row,
        displayRate: row.rate ?? point?.[0],
        rateOrigin: row.rate != null ? "reported" : point?.[1],
      };
    });
}

export function yieldCounts(series?: YieldSeries) {
  const counts = {
    reported: 0,
    alternate: 0,
    compound: 0,
    simple: 0,
    interpolated: 0,
    total: 0,
  };
  for (const [, origin] of Object.values(series ?? {})) {
    counts[origin]++;
    counts.total++;
  }
  return counts;
}

export function rateDifference(pair?: (number | null)[] | null) {
  if (pair?.[0] == null || pair[1] == null) return null;
  // Difference in basis points, target minus original currency.
  return Math.round((pair[1] - pair[0]) * 1e8) / 1e6;
}

export function historyView(lines: FundLines) {
  if (lines.displayAnnual !== undefined)
    return lines.displayAnnual ? "annual" : "cumulative";
  // Retain the old default for a server without presentation-only yields.
  const paired = (points: FundLines["cumulative"]) =>
    points.filter(([a, b]) => a != null && b != null).length;
  return !lines.annual || paired(lines.cumulative) > paired(lines.annual)
    ? "cumulative"
    : "annual";
}

export function sourceLabel(m: Market, code: string, product: Fund) {
  const report =
    m.research?.reports[
      product.source ?? (product.kind === "rate" ? "usd" : code)
    ];
  if (product.coverage) {
    const part = (name: string, state?: string) =>
      !state || state === "格式通过" ? name : name + "（" + state + "）";
    const long = part("长历史", m.onshore?.reports[code]?.state);
    return product.coverage.recent
      ? long + " + " + part("近期", report?.state)
      : long;
  }
  if (!report) return "CSV";
  const day = product.rows.at(-1)?.day;
  if (report.state !== "格式通过") return report.state;
  if (day && Date.parse(m.asof) - Date.parse(day) >= 6 * 86400000)
    return "已过期";
  return product.source === "cny" || product.kind === "rate"
    ? "公开副本"
    : code.startsWith("LOCAL-")
      ? "本地 CSV"
      : "直连";
}

export function fundChart(history: DisplayRow[], metric: string) {
  const values = history.map((r) =>
    metric === "七日年化"
      ? (r.displayRate ?? r.rate)
      : metric === "万份收益"
        ? r.income
        : r.index != null && history[0].index
          ? (r.index / history[0].index - 1) * 100
          : undefined,
  );
  const valid = values.filter(
    (v): v is number => v != null && Number.isFinite(v),
  );
  const labels: string[] = [];
  const points: (number | null)[] = [];
  // Trim only the missing ends of the plotted metric. Keep interior breaks visible.
  const first = values.findIndex((v) => v != null);
  let last = values.length - 1;
  while (last >= 0 && values[last] == null) last--;
  for (let i = first; i >= 0 && i <= last; i++) {
    const day = history[i].day;
    if (
      i > first &&
      (metric === "万份收益" || metric === "七日年化") &&
      Date.parse(day) - Date.parse(history[i - 1].day) > 86400000
    ) {
      labels.push(
        new Date(Date.parse(history[i - 1].day) + 86400000)
          .toISOString()
          .slice(0, 10),
      );
      points.push(null);
    }
    labels.push(day);
    points.push(values[i] ?? null);
  }
  return { labels, points, valid };
}
