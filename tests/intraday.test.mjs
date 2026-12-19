import test from "node:test";
import assert from "node:assert/strict";
import { candles, withLatest, spans } from "../client/src/intraday.ts";

function row(i) {
  return {
    t: i * 60,
    bid: [100 + i, 104 + i, 97 + i, 101 + i],
    ask: [101 + i, 105 + i, 98 + i, 102 + i],
    mid: [100.5 + i, 104.5 + i, 97.5 + i, 101.5 + i],
    count: 7,
    complete: true,
    official: true,
  };
}

test("UTC aggregation across minutes and sides preserves OHLC", () => {
  for (const [span, n] of Object.entries(spans)) {
    const rows = Array.from({ length: n }, (_, i) => row(i));
    const [bar] = candles(rows, span, "bid");
    assert.deepEqual(bar, {
      t: 0,
      open: 100,
      high: 103 + n,
      low: 97,
      close: 100 + n,
      count: 7 * n,
      minutes: n,
      confirmed: true,
    });
    assert.equal(candles(rows, span, "ask")[0].close, bar.close + 1);
    assert.equal(candles(rows, span, "mid")[0].low, bar.low + 0.5);
  }
});
test("a missing minute or sampled candle remains unconfirmed", () => {
  const bars = candles([row(0), row(1), row(3), row(4), row(5)], "M5", "mid");
  assert.equal(bars.length, 2);
  assert.deepEqual(
    bars.map((x) => [x.t, x.minutes, x.confirmed]),
    [
      [0, 4, false],
      [300, 1, false],
    ],
  );
  assert.equal(
    candles([{ ...row(1), official: false }], "M1", "ask")[0].confirmed,
    false,
  );
});
test("live update replaces only the last forming bar and never overwrites confirmed data", () => {
  const partial = { ...row(1), complete: false, official: false };
  const updated = withLatest([row(0)], partial);
  assert.equal(updated.length, 2);
  assert.equal(withLatest(updated, { ...partial, count: 9 })[1].count, 9);
  assert.deepEqual(withLatest(updated, row(1)), [row(0), row(1)]);
  assert.deepEqual(withLatest([row(1)], partial), [row(1)]);
  assert.deepEqual(withLatest([row(1)], row(0)), [row(1)]);
});
