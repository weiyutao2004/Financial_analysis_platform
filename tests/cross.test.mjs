import assert from "node:assert/strict";
import test from "node:test";
import {
  creditCell,
  creditHistory,
  rates,
  codes,
  pairName,
} from "../client/src/cross.ts";
import { sourceData, sourceCatalog } from "../client/src/sourceData.ts";

const day = "2024-01-19";
const snapshot = {
  onshore: {
    series: {
      h10: { [day]: 7 },
      EUR: { [day]: 0.8, "2024-01-22": 0.91 },
      JPY: { [day]: 150 },
    },
  },
  credit: {
    tenors: [1, 3],
    reports: { AAA: { name: "AAA", state: "格式通过", count: 2 } },
    series: {
      AAA: {
        "2022-01-17": [1, 1.2],
        "2024-01-18": [1.01, 1.68],
        [day]: [1, 1.65],
      },
      AA: {
        "2022-01-17": [1, 1.64],
        "2024-01-18": [1.32, 1.94],
        [day]: [1.5, 2.02],
        "2024-01-22": [1, 1.8],
      },
      国债: {
        "2022-01-17": [1, 1.1],
        "2024-01-18": [1, 1.09],
        [day]: [1, 1.09],
        "2024-01-22": [1, 1.12],
      },
      国开债: { [day]: [1.29, 1.35] },
    },
  },
  reports: {},
};

test("FX direction and same-day alignment match server quotations", () => {
  assert.equal(codes.length, 13);
  const pair = { origin: "USD", target: "EUR" };
  assert.equal(pairName(pair), "EUR/USD");
  assert.equal(rates(snapshot, pair)[0].value, 1.25);
  assert.deepEqual(rates(snapshot, { origin: "EUR", target: "JPY" }), [
    { day, value: 0.8 / 150 },
  ]);
  assert.equal(rates(snapshot, { origin: "CNY", target: "USD" })[0].value, 7);
  assert.deepEqual(rates({}, pair), []);
});

test("credit uses shared dates, exact tenor, benchmark and trailing percentiles", () => {
  const h = creditHistory(snapshot, "国债");
  assert.equal(h.dates.at(-1), day);
  const aaa = creditCell(h, "国债", "AAA", 1, 1);
  assert.equal(aaa.spread, 56);
  assert.equal(aaa.rank, 50);
  assert.equal(aaa.move(1), -3);
  assert.equal(aaa.move(5), undefined);
  assert.equal(creditCell(h, "国债", "AAA", 1, 3).n, 3);
  assert.equal(creditCell(h, "国债", "AA", 1, 1).rank, 100);
  assert.equal(creditCell(h, "国债", "AA+", 1, 1), undefined);
  assert.equal(
    creditCell(creditHistory(snapshot, "国开债"), "国开债", "AAA", 1, 1).spread,
    30,
  );
  assert.equal(creditHistory({}, "国债").dates.length, 0);
});

test("credit and currency exports include exact columns, units and normalized values", () => {
  assert.deepEqual(sourceData(snapshot, "onshore", "EUR").rows[1], [day, 0.8]);
  assert.deepEqual(sourceData(snapshot, "onshore", "EUR").columns, [
    "日期",
    "USD/EUR 参考价",
  ]);
  assert.deepEqual(sourceData(snapshot, "credit", "AAA").rows[0], [
    day,
    1,
    1.65,
  ]);
  assert.deepEqual(sourceData(snapshot, "credit", "AAA").columns, [
    "日期",
    "1Y（%）",
    "3Y（%）",
  ]);
  assert.equal(sourceCatalog(snapshot)[1][2], "信用债");
});

test("local NAV and money market income carry their units in previews", () => {
  const key = "LOCAL-EUR-EU01";
  const data = {
    research: {
      funds: {
        [key]: {
          source: key,
          kind: "nav",
          currency: "EUR",
          name: "EU01",
          rows: [{ day, index: 100.31 }],
        },
      },
    },
  };
  const out = sourceData(data, "research", key);
  assert.deepEqual(out.rows[0], [day, key, "EU01", "EUR", 100.31]);
  assert.equal(out.columns.at(-1), "总回报指数");
});
