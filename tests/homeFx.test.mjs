import test from "node:test";
import assert from "node:assert/strict";
import { display } from "../client/src/homeFx.ts";

const time = Date.parse("2026-03-13T12:00:00Z") / 1000;
const ref = Object.freeze([{ day: "2026-03-10", value: 1.01 }]);
const price = (bid, ask, ts = time) => ({ state: "live", bid, ask, ts });
function fixture() {
  return {
    time,
    pairs: {
      EUR_USD: price(1.24, 1.26),
      USD_JPY: price(149, 151, time - 0.15),
      USD_CNH: price(7.2, 7.25),
    },
    daily: {
      EUR_USD: {
        "2026-03-10": 1.1,
        "2026-03-11": 1.16,
        "2026-03-12": 1.2,
        "2026-03-14": 12,
      },
      USD_JPY: { "2026-03-12": 151 },
    },
  };
}
test("blend keeps historical points, appends UTC closes once, patches today's dot", () => {
  const u = fixture();
  const d = display("EUR/USD", ref, "blend", u);
  assert.deepEqual(
    d.data.map((x) => x.value),
    [1.01, 1.16, 1.2, 1.25],
  );
  assert.equal(d.basis, "2026-03-12");
  assert.equal(d.change, (1.25 / 1.2 - 1) * 100);
  u.pairs.EUR_USD = price(1.29, 1.31);
  const next = display("EUR/USD", d.data, "blend", u);
  assert.equal(next.data.length, 4);
  assert.equal(next.data.at(-1).value, 1.3);
  assert.equal(ref.length, 1);
  assert.deepEqual(display("EUR/USD", ref, "history", u).data, ref);
  assert.equal(display("EUR/USD", ref, "oanda", u).data[0].value, 1.1);
});
test("cross uses synchronized executable legs and prefers direct quotes", () => {
  const u = fixture();
  const d = display("EUR/JPY", [], "blend", u);
  assert.deepEqual(
    d.data.map((p) => p.value),
    [1.2 * 151, (1.24 * 149 + 1.26 * 151) / 2],
  );
  assert.ok(d.tick.cross);
  const inverse = display("JPY/EUR", [], "blend", u);
  assert.equal(inverse.tick.bid, (1 / 151) * (1 / 1.26));
  assert.equal(inverse.tick.ask, (1 / 149) * (1 / 1.24));
  u.pairs.EUR_JPY = price(179, 181);
  assert.equal(display("EUR/JPY", [], "blend", u).data.at(-1).value, 180);
});
test("offshore never supplies onshore RMB and missing data is not quoted as zero", () => {
  const u = fixture();
  assert.equal(display("USD/CNH", [], "blend", u).data.at(-1).value, 7.225);
  assert.deepEqual(display("USD/CNY", [], "blend", u).data, []);
  assert.deepEqual(display("EUR/CNY", ref, "blend", u).data, ref);
  assert.deepEqual(display("EUR/CNY", ref, "oanda", u).data, []);
});
test("stale, asynchronous, invalid, future and closed legs cannot produce a live cross", () => {
  for (const q of [
    price(1, 1.1, time - 2.5),
    price(1, 1.1, time - 6),
    price(1.2, 1.1),
    price(0, 1),
    price(1, 1, time + 1),
    { state: "closed" },
    { state: "offline" },
  ]) {
    const u = fixture();
    u.pairs.EUR_USD = q;
    const d = display("EUR/JPY", [], "blend", u);
    assert.notEqual(d.state, "live");
    assert.equal(d.tick, undefined);
  }
  const u = fixture();
  u.time += 30;
  assert.equal(display("EUR/USD", [], "blend", u).state, "live");
  u.time += 0.1;
  assert.equal(display("EUR/USD", [], "blend", u).state, "stale");
  u.quoteAge = 45;
  assert.equal(display("EUR/USD", [], "blend", u).state, "live");
  u.quoteAge = 5;
  assert.equal(display("EUR/USD", [], "blend", u).state, "stale");
});

test("a hidden pair cannot be reconstructed via USD on the home screen", () => {
  const u = fixture();
  u.hidden = ["EUR_JPY"];
  for (const code of ["EUR/JPY", "JPY/EUR"])
    assert.deepEqual(display(code, [], "blend", u).data, []);
});

test("CNH fills gaps before and after a public mark without changing it", async () => {
  const { offshoreReference } = await import("../client/src/homeFx.ts");
  const fx = Object.freeze({
    "2026-03-12": [7.1],
    "2026-03-09": [7.04],
    "2026-03-08": [0],
  });
  const ref = offshoreReference(fx);
  const u = fixture();
  u.daily.USD_CNH = { "2026-03-12": 7.09, "2026-03-10": 7.08 };
  const d = display("USD/CNH", ref, "blend", u);
  assert.deepEqual(
    d.data.map((p) => p.value),
    [7.04, 7.08, 7.1, 7.225],
  );
  assert.equal(d.basis, "2026-03-12");
  assert.deepEqual(display("USD/CNH", ref, "history", u).data, ref);
  assert.deepEqual(
    ref.map((p) => p.value),
    [7.04, 7.1],
  );
});
test("a stale quote cannot overwrite a current same-day reference", () => {
  const u = fixture();
  u.pairs.USD_CNH.ts -= 1000;
  const ref = [{ day: "2026-03-13", value: 7.11 }];
  const d = display("USD/CNH", ref, "blend", u);
  assert.equal(d.state, "stale");
  assert.deepEqual(d.data, ref);
});
