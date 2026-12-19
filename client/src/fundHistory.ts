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

// Long income histories can have only a handful of reported annual rates.
export function historyView(lines: FundLines) {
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

export function fundChart(history: FundRow[], metric: string) {
  const values = history.map((r) =>
    metric === "七日年化"
      ? r.rate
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
      metric === "万份收益" &&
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
