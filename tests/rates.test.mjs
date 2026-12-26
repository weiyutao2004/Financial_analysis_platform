import test from "node:test";
import assert from "node:assert/strict";
import {
  creditHistory,
  creditCell,
  creditValues,
  rollingRank,
  offsetMonths,
  statistics,
} from "../client/src/cross.ts";
const dates = ["2023-02-28", "2024-02-28", "2024-02-29", "2024-03-01"];
const rows = (vs) => Object.fromEntries(vs.map((v, i) => [dates[i], [v]]));
const m = {
  credit: {
    series: {
      AAA: rows([1, 2, 2, 1.5]),
      AA: rows([2, 2, 3]),
      国债: rows([1, 1, 1, 1]),
    },
  },
};
test("Credit matrix as-of dates and historical detail use the selected observations", () => {
  const h = creditHistory(m, "国债"),
    a = creditHistory(m, "国债", "AAA");
  assert.deepEqual(h.dates, dates.slice(0, 3));
  assert.deepEqual(a.dates, dates);
  const c = creditCell(a, "国债", "AAA", 0, 1);
  const f = (metric) => creditValues(c, [1, 2, 2, 1.5], metric, 1);
  assert.deepEqual(f("信用利差"), [0, 100, 100, 50]);
  assert.deepEqual(f("到期收益率"), [1, 2, 2, 1.5]);
  assert.deepEqual(f("1 期变化"), [null, 100, 0, -50]);
  assert.deepEqual(f("5 期变化"), [null, null, null, null]);
  assert.equal(f("历史分位").at(-1), c.rank);
  assert.deepEqual(statistics([3, 4, 8, 1]), {
    low: 1,
    high: 8,
    median: 3.5,
    mean: 4,
    sd: Math.sqrt(6.5),
  });
});
test("Trailing percentiles use (cutoff, date], inclusive ties and no future rows", () => {
  assert.equal(offsetMonths("2024-02-29", 12), "2023-02-28");
  const d = Array.from({ length: 1510 }, (_, i) =>
      new Date(Date.UTC(2021, 0, 1 + i)).toISOString().slice(0, 10),
    ),
    v = d.map((_, i) => i % 11);
  for (const y of [1, 3, 5]) {
    const r = rollingRank(d, v, y);
    for (let i = 0; i < d.length; i += 7) {
      const from = offsetMonths(d[i], 12 * y),
        a = v.slice(0, i + 1).filter((_, j) => d[j] > from);
      assert.equal(r[i], (100 * a.filter((x) => x <= v[i]).length) / a.length);
    }
    assert.deepEqual(
      rollingRank(d.slice(0, 700), v.slice(0, 700), y),
      r.slice(0, 700),
    );
  }
});
import { sameDayDifference, rollingWindow } from "../client/src/cross.ts";
test("Paired spreads align exact dates, retain zeros and signs, and quantile lines are causal", () => {
  assert.deepEqual(
    sameDayDifference({ a: 1.2, b: 3, c: 4, d: 0 }, { a: 2, c: 4, d: 0.001 }),
    { a: -80, c: 0, d: -0.1 },
  );
  assert.deepEqual(
    rollingWindow(dates, [99, 3, 2, 5], 1, (v) => v[0]),
    [99, 3, 2, 2],
  );
});

import { observationAxis } from "../client/src/cross.ts";
import { sourceData } from "../client/src/sourceData.ts";
test("Peer dates mark interior gaps without otherwise altering raw observations", () => {
  const days = observationAxis(
    [dates[1], dates[3]],
    [dates, dates.slice(0, 2)],
  );
  assert.deepEqual(days, dates.slice(1));
  const series = { IG: { [dates[1]]: 0, [dates[3]]: 25 } };
  assert.deepEqual(
    days.map((d) => series.IG[d] ?? null),
    [0, null, 25],
  );
  const reports = { IG: { name: "IG", unit: "bp", source: "FRED" } };
  const table = sourceData({ rates: { series, reports } }, "rates", "IG");
  assert.deepEqual(table.rows, [
    [dates[3], 25, "IG", "FRED"],
    [dates[1], 0, "IG", "FRED"],
  ]);
  assert.equal(table.columns[1], "IG (bp)");
  assert.deepEqual(sourceData({}, "rates", "IG").rows, []);
});
