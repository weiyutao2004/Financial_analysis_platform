import test from "node:test";
import assert from "node:assert/strict";
import {
  groupPositions,
  liveGroups,
  positionCount,
} from "../client/src/positions.ts";
import {
  anchorZoom,
  latestRange,
  followLatest,
  candleInside,
} from "../client/src/candleZoom.ts";

test("live positions use remaining units and preserve both sides and other pairs", () => {
  const one = {
    symbol: "EUR_USD",
    side: 1,
    ticket: 1,
    lots: 0.1,
    units: 1000,
    price: 1.1,
    leverage: 10,
    margin: 110,
    floatPnl: 34.56,
    fees: 2,
    financing: 0.34,
    notional: 1100,
    exitPrice: 1.14,
  };
  const legs = [
    one,
    { ...one, ticket: 2, side: -1, exitPrice: 1.1402 },
    { ...one, ticket: 3, symbol: "GBP_USD" },
    {
      ...one,
      ticket: 4,
      lots: 0.2,
      units: 2000,
      price: 1.16,
      margin: 232,
      notional: 2320,
      floatPnl: -42.83,
      stale: true,
    },
  ];
  const [buy, sell, other] = liveGroups(legs);
  assert.equal(positionCount(legs), 3);
  assert.equal(buy.lots, 0.3);
  assert.ok(Math.abs(buy.price - 1.14) < 1e-10);
  assert.equal(buy.margin, 342);
  assert.equal(buy.floatPnl, -8.27);
  assert.equal(buy.financing, 0.68);
  assert.equal(buy.notional, 3420);
  assert.equal(buy.fees, 4);
  assert.ok(buy.stale);
  assert.deepEqual(buy.tickets, [legs[0], legs[3]]);
  assert.deepEqual(sell.tickets, [legs[1]]);
  assert.deepEqual(other.tickets, [legs[2]]);
  assert.equal(sell.exitPrice, 1.1402);
  assert.equal(one.lots, 0.1);
  assert.deepEqual(liveGroups([]), []);
});

test("blind exercises weight anonymous prices and keep opposing entries separate", () => {
  const first = { side: 1, price: 100, margin: 50, leverage: 2, floatPnl: 3 };
  const [buy, sell] = groupPositions([
    first,
    { ...first, price: 110, margin: 55, leverage: 4 },
    { ...first, side: -1 },
  ]);
  assert.equal(buy.price, 320 / 3);
  assert.equal(buy.margin, 105);
  assert.equal(buy.floatPnl, 6);
  assert.equal(sell.price, 100);
});

test("wheel zoom keeps the last bar while pan and slider override the anchor", () => {
  const full = { start: 0, end: 100 };
  assert.deepEqual(latestRange(1, 76), full);
  assert.deepEqual(latestRange(101, 21), { start: 80, end: 100 });
  const zoom = anchorZoom(full, { start: 5, end: 35 }, true);
  assert.deepEqual(zoom, { start: 70, end: 100 });
  const pan = { start: 35, end: 65 };
  assert.deepEqual(anchorZoom(zoom, pan, true), pan);
  assert.deepEqual(anchorZoom(full, pan, false), pan);
  const inspect = { start: 37, end: 50 };
  assert.deepEqual(anchorZoom(pan, inspect, true), inspect);
  assert.deepEqual(anchorZoom(zoom, { start: 30, end: 90 }, true), {
    start: 40,
    end: 100,
  });
});

test("linked chart axes use one silent correction and remember a manual slider selection", () => {
  const sent = [],
    changes = [];
  let listener;
  const chart = {
    on(name, fn) {
      listener = fn;
    },
    off(name, fn) {
      assert.equal(fn, listener);
      listener = undefined;
    },
    dispatchAction(action, options) {
      sent.push({ action, options });
    },
  };
  const stop = followLatest(chart, { start: 0, end: 100 }, (range) =>
    changes.push(range),
  );
  const wheel = () =>
    listener({ batch: [{ dataZoomId: candleInside, start: 30, end: 60 }] });
  wheel();
  listener({ dataZoomId: "slider", start: 10, end: 70 });
  wheel();
  assert.deepEqual(sent, [
    {
      action: {
        type: "dataZoom",
        dataZoomId: candleInside,
        start: 70,
        end: 100,
      },
      options: { silent: true },
    },
  ]);
  assert.deepEqual(changes.at(-1), { start: 30, end: 60 });
  stop();
  assert.equal(listener, undefined);
});
