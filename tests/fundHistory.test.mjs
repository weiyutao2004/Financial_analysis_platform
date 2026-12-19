import assert from "node:assert/strict";
import test from "node:test";
import {
  fundCatalog,
  fundChart,
  fundChoice,
  historyView,
  yieldCounts,
  yieldRows,
  rateDifference,
  sourceLabel,
} from "../client/src/fundHistory.ts";
import { sourceData } from "../client/src/sourceData.ts";

const code = "202301";
const rows = [
  { day: "2024-01-01", income: 0.3 },
  { day: "2024-01-02", income: 0 },
  { day: "2024-01-04", income: 0.4, rate: 1.4 },
  { day: "2024-01-05", income: 0.5, rate: 0 },
];
const recent = {
  source: code,
  name: "南方现金增利货币 A",
  currency: "CNY",
  kind: "domestic",
  rows: rows.slice(-2),
};
const full = {
  ...recent,
  rows,
  coverage: { recent: 2, long: 4, overlap: 2, income: 4, rates: 2 },
};
const session = { extra: { funds: {} } };

test("fund catalog uses merged dates while source previews keep the original rows", () => {
  const m = {
    research: {
      funds: { [code]: recent },
      reports: { [code]: { state: "格式通过" } },
    },
    onshore: {
      series: {
        [code]: Object.fromEntries(rows.map((r) => [r.day, r.income])),
      },
      reports: { [code]: { state: "缓存" } },
    },
    domesticHistory: { [code]: full },
  };
  assert.deepEqual(fundCatalog(m, session)[code].rows, rows);
  assert.equal(sourceLabel(m, code, full), "长历史（缓存） + 近期");
  assert.equal(sourceData(m, "research", code).rows.length, 2);
  assert.equal(sourceData(m, "onshore", code).rows.length, 4);
  assert.equal(fundCatalog({ research: m.research }, session)[code], recent);
  assert.equal(
    fundCatalog({ domesticHistory: m.domesticHistory }, session)[code],
    full,
  );
  assert.deepEqual(
    fundCatalog({ research: { funds: { empty: { rows: [] } } } }, session),
    {},
  );
});

test("chart counts distinguish gaps and explicit zero income or rates", () => {
  const income = fundChart(rows, "万份收益");
  assert.deepEqual(income.points, [0.3, 0, null, 0.4, 0.5]);
  assert.equal(income.labels[2], "2024-01-03");
  assert.equal(income.valid.length, 4);
  const rate = fundChart(rows, "七日年化");
  assert.deepEqual(rate.points, [1.4, 0]);
  assert.deepEqual(rate.labels, ["2024-01-04", "2024-01-05"]);
  assert.deepEqual(fundChart(rows.slice(0, 2), "七日年化"), {
    valid: [],
    labels: [],
    points: [],
  });
});

test("the spot subchart favors the longer comparable series for merged histories", () => {
  const cumulative = [
    [0, 0],
    [0.01, 0.02],
  ];
  assert.equal(
    historyView({
      cumulative,
      annual: [
        [null, 2],
        [1, 2],
      ],
    }),
    "cumulative",
  );
  assert.equal(
    historyView({
      cumulative,
      annual: [
        [0, 2],
        [1, 2],
      ],
    }),
    "annual",
  );
  assert.equal(historyView({ cumulative, annual: null }), "cumulative");
});

test("no fund, removed selection and removed file never default to zero-rate cash", () => {
  assert.equal(fundChoice([], "", ""), "");
  assert.equal(fundChoice([code], "", "", "missing"), "");
  assert.equal(fundChoice([code], "", "", "file", false), "");
  assert.equal(fundChoice([code], "", "", ""), "");
  assert.equal(fundChoice([], "", "", "file", true), "file");
  assert.equal(fundChoice([], "", "", "cash"), "cash");
  assert.equal(fundChoice([], "", "", "fixed"), "fixed");
  assert.equal(fundChoice(["000198", code], code, "000198"), code);
});

test("benchmarks stay separate from funds and require both a choice and coverage", () => {
  assert.equal(fundChoice([], "", "", undefined, false, true), "");
  assert.equal(fundChoice([code], "", "", undefined, false, true), code);
  assert.equal(fundChoice([], "", "", "benchmark", false, true), "benchmark");
  assert.equal(fundChoice([], "", "", "benchmark", false, false), "");
  const m = {
    benchmarks: {
      series: { EUR: { "2024-01-22": 0 }, SGD: { "2024-01-22": 3.5 } },
      soraDates: { "2024-01-22": "2024-01-19" },
    },
  };
  assert.deepEqual(fundCatalog(m, session), {});
  assert.equal(sourceData(m, "benchmarks", "EUR").rows[0][2], 0);
  assert.deepEqual(sourceData(m, "benchmarks", "SGD").rows[0].slice(0, 5), [
    "2024-01-22",
    "SGD",
    3.5,
    "2024-01-19",
    "公布日",
  ]);
  assert.equal(sourceData({}, "benchmarks", "EUR").rows.length, 0);
});

test("a display-only yield neither overwrites a reported zero nor adds income", () => {
  const original = structuredClone(rows);
  const extra = {
    "2024-01-02": [0.2, "simple"],
    "2024-01-03": [0.8, "interpolated"],
    "2024-01-04": [1.4, "reported"],
    "2024-01-05": [0, "reported"],
  };
  const display = yieldRows(rows, extra);
  assert.deepEqual(fundChart(display, "七日年化").points, [0.2, 0.8, 1.4, 0]);
  assert.equal(display[2].income, undefined);
  assert.equal(display[2].rate, undefined);
  assert.equal(display[2].rateOrigin, "interpolated");
  assert.equal(yieldCounts(extra).interpolated, 1);
  assert.equal(yieldCounts(extra).total, 4);
  assert.deepEqual(fundChart(display, "万份收益").valid, [0.3, 0, 0.4, 0.5]);
  assert.deepEqual(rows, original);
  assert.equal(
    yieldRows(rows, { "2024-01-05": [1, "compound"] }).at(-1).displayRate,
    0,
  );
});

test("long holes stay visibly broken even when the entire date is missing", () => {
  const chart = fundChart(
    [
      { day: "2024-01-01", displayRate: 2 },
      { day: "2024-01-12", displayRate: -1 },
    ],
    "七日年化",
  );
  assert.deepEqual(chart.points, [2, null, -1]);
});

test("completed yields are the default even with incomplete leading weeks", () => {
  const lines = {
    annual: null,
    cumulative: [
      [0, 0],
      [1, 2],
    ],
  };
  assert.equal(
    historyView({
      ...lines,
      displayAnnual: [
        [null, 0],
        [0.84, 3.86],
      ],
    }),
    "annual",
  );
  assert.equal(historyView({ ...lines, displayAnnual: null }), "cumulative");
});

test("spread in bp is target minus original even for negative and zero rates", () => {
  assert.equal(rateDifference([0.80806347, 3.885]), 307.693653);
  assert.equal(rateDifference([3.885, 0.80806347]), -307.693653);
  assert.equal(rateDifference([0, -0.3]), -30);
  assert.equal(rateDifference([0, 0]), 0);
  assert.equal(rateDifference([null, 0]), null);
  assert.equal(rateDifference([0, null]), null);
});
