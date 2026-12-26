import assert from "node:assert/strict";
import test from "node:test";
import {
  sourceData,
  matches,
  sourceCatalog,
} from "../client/src/sourceData.ts";

const day = "2024-04-03";
const first = "2024-04-02";
const report = {
  name: "海内外货基",
  count: 2,
  url: "https://example.org",
  state: "缓存",
  last: day,
};
const market = {
  id: 3,
  asof: "2024-04-05T00:00:00Z",
  reports: {},
  tenors: [1, 2, 3, 5, 7, 10, 20, 30],
  series: {
    cn: { [day]: [1, 2, 3, 4, 5, 6, 7, 8] },
    china: { [day]: [1, 2, 3, 4, 5, 6] },
    inverse: { [day]: [0.14] },
    fx: { [day]: [7.1] },
  },
  history: { [day]: [7.12] },
  onshore: {
    reports: {},
    series: {
      boc: { [day]: [7.11, 7.2] },
      h10: { [first]: 7.11, [day]: 7.09 },
      "000198": { [day]: 0.198 },
    },
  },
  research: {
    reports: { cny: report },
    spot: { [day]: 7.2 },
    contracts: {
      "SGX-202405": [
        {
          day,
          spot: 7.2,
          mark: 7.24,
          open: 7.23,
          high: 7.25,
          low: 7.21,
          count: 8,
        },
      ],
    },
    funds: {
      VMFXX: {
        name: "Vanguard",
        source: "usd",
        currency: "USD",
        kind: "rate",
        rows: [
          { day, rate: 3.25 },
          { day: first, rate: 3.2 },
        ],
      },
      "000198": {
        name: "余额宝",
        source: "000198",
        currency: "CNY",
        kind: "domestic",
        rows: [{ day, rate: 1.2, income: 0.31, buy: "开放申购" }],
      },
    },
    alternateFunds: {
      cny: {
        "000198": {
          name: "余额宝",
          source: "cny",
          currency: "CNY",
          kind: "domestic",
          rows: [{ day, rate: 1.3, income: 0.32 }],
        },
      },
    },
  },
};
test("snapshot fields retain dates, currency direction and tenors", () => {
  assert.equal(sourceData(market, "market", "cn").columns.length, 9);
  assert.equal(sourceData(market, "market", "china").columns[2], "3Y（%）");
  assert.equal(sourceData(market, "market", "inverse").columns[1], "CNH/USD");
  assert.deepEqual(sourceData(market, "market", "history").rows, [[day, 7.12]]);
  assert.deepEqual(sourceData(market, "onshore", "boc").rows, [
    [day, 7.11, 7.2],
  ]);
  assert.deepEqual(sourceData(market, "onshore", "h10").rows, [
    [day, 7.09],
    [first, 7.11],
  ]);
  assert.deepEqual(sourceData(market, "onshore", "000198").rows, [
    [day, "000198", 0.198],
  ]);
});
test("fund exports keep each source's observations even with duplicate fund codes", () => {
  const before = structuredClone(market);
  const active = sourceData(market, "research", "000198");
  const alternate = sourceData(market, "research", "cny");
  assert.deepEqual(active.rows[0], [
    day,
    "000198",
    "余额宝",
    "CNY",
    1.2,
    0.31,
    "开放申购",
    undefined,
  ]);
  assert.deepEqual(alternate.rows[0], [
    day,
    "000198",
    "余额宝",
    "CNY",
    1.3,
    0.32,
  ]);
  const legacy = {
    ...market,
    research: { ...market.research, alternateFunds: undefined },
  };
  assert.deepEqual(sourceData(legacy, "research", "cny").rows, []);
  assert.deepEqual(sourceData(legacy, "onshore", "000009").rows, []);
  assert.deepEqual(market, before);
});
test("search dates, funds and contracts over the full export", () => {
  const { rows } = sourceData(market, "research", "usd");
  assert.equal(matches(rows, " vmfxx ").length, 2);
  assert.equal(matches(rows, day).length, 1);
  assert.equal(matches(rows, "000198").length, 0);
  assert.deepEqual(sourceData(market, "research", "spot").rows, [[day, 7.2]]);
  assert.deepEqual(
    matches(sourceData(market, "research", "sgx").rows, "202405"),
    [[day, "SGX-202405", 7.23, 7.25, 7.21, 7.24, 7.2, 8]],
  );
  assert.deepEqual(sourceCatalog(market)[1], [
    3,
    market.asof,
    "基金与期货",
    report.name,
    "缓存",
    day,
    2,
    undefined,
    report.url,
  ]);
});

test("freshness export keeps original and evaluated statuses distinct", () => {
  const m = {
    ...market,
    quality: {
      asof: "2026-12-20",
      rows: { "research.cny": { status: "已过期", age: 12, limit: 5 } },
    },
  };
  const [header, row] = sourceCatalog(m);
  assert.equal(row.length, header.length);
  assert.equal(row[4], "缓存");
  assert.deepEqual(row.slice(-5, -1), ["2026-12-20", "已过期", 12, 5]);
});

test("a rate repair keeps the core timestamp and exposes retry and source diagnostics", () => {
  const m = {
    ...market,
    market_asof: "2026-12-01",
    asof: "2026-12-02",
    rates: {
      reports: {
        TIPS5: {
          name: "TIPS",
          state: "缓存",
          last: "2026-11-26",
          count: 10,
          retry: 10,
          success: 1,
          gaps: 2,
          fallback: "HTTP 503",
        },
      },
    },
  };
  const [header, ...rows] = sourceCatalog(m);
  assert.ok(rows.every((r) => r.length === header.length));
  const rate = rows.find((r) => r[3] === "TIPS");
  assert.equal(rate[1], m.asof);
  assert.equal(rows.find((r) => r[3] !== "TIPS")[1], m.market_asof);
  assert.equal(
    rate[header.indexOf("下次重试（UTC）")],
    "1970-01-01T00:00:10.000Z",
  );
  assert.equal(rate[header.indexOf("备源说明")], "HTTP 503");
});
