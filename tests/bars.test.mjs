// Run with Node.js 24 or node --experimental-strip-types on recent Node.js 22.
import assert from "node:assert/strict";
import test from "node:test";
import {
  aggregate,
  average,
  barExport,
  closeChange,
} from "../client/src/bars.ts";

const daily = (day, value) => ({
  start: day,
  end: day,
  open: value,
  high: value,
  low: value,
  close: value,
  count: 1,
});
test("Monday grouping across year boundary and month separation", () => {
  const data = [
    daily("2024-12-29", 2),
    daily("2024-12-30", 4),
    daily("2024-12-31", 6),
    daily("2025-01-02", 1),
    daily("2025-01-03", 3),
  ];
  const weeks = aggregate(data, "周 K");
  assert.equal(weeks.length, 2);
  assert.deepEqual(weeks[1], {
    start: "2024-12-30",
    end: "2025-01-03",
    open: 4,
    high: 6,
    low: 1,
    close: 3,
    count: 4,
  });
  const months = aggregate(data, "月 K");
  assert.equal(months[0].close, 6);
  assert.equal(months[1].open, 1);
  assert.deepEqual(average(data, 3), [null, null, 4, 11 / 3, 10 / 3]);
  assert.equal(data[1].count, 1);
});
test("sampled intraday high and low survive rollup", () => {
  const data = [
    { ...daily("2024-02-01", 7.1), open: 7, high: 7.3, low: 6.9, count: 9 },
    daily("2024-02-02", 7.2),
  ];
  assert.deepEqual(aggregate(data, "日 K"), data);
  assert.deepEqual(aggregate(data, "周 K"), [
    { ...data[0], end: data[1].end, close: 7.2, count: 10 },
  ]);
  assert.deepEqual(aggregate([], "周 K"), []);
});

test("comparison uses closes of the selected and latest aggregated bars", () => {
  const series = [
    daily("2025-01-14", 200),
    daily("2025-01-30", 100),
    daily("2025-02-03", 125),
    daily("2025-02-11", 120),
    daily("2025-02-12", 150),
  ];
  const week = aggregate(series, "周 K");
  const month = aggregate(series, "月 K");
  assert.equal(closeChange(series.at(-2), series.at(-1)), 25);
  assert.ok(Math.abs(closeChange(week.at(-2), week.at(-1)) - 20) < 1e-10);
  assert.equal(closeChange(month.at(-2), month.at(-1)), 50);
  assert.equal(closeChange(month.at(-1), month.at(-1)), 0);
  assert.equal(closeChange(undefined, month.at(-1)), undefined);
  assert.equal(closeChange(daily("2025-01-01", 0), series[1]), undefined);
  const exportRows = barExport(month);
  assert.deepEqual(exportRows[1].slice(-2), ["2025-02-12", 50]);
  assert.equal(exportRows[2].at(-1), 0);
});

test("yield changes across zero are measured in basis points", () => {
  const rows = [
    daily("2024-01-31", -0.5),
    daily("2024-02-29", 0),
    daily("2024-03-07", 0.25),
  ];
  assert.equal(closeChange(rows[0], rows[2], true), 75);
  assert.equal(closeChange(rows[1], rows[2], true), 25);
  assert.equal(barExport(rows, true)[0].at(-1), "至最新变化 bp");
});
