import test from "node:test";
import assert from "node:assert/strict";
import {
  defaults,
  watchKeys,
  toggleKey,
  moveKey,
} from "../client/src/watchlist.ts";

test("Watchlist is ordered, shared by asset pages, and may be empty", () => {
  assert.ok(!defaults.includes("USD/CNH"));
  assert.deepEqual(watchKeys({ watchlist: [] }), []);
  const keys = ["etf:511090", "USD/CNH", "yield:us:10"];
  const sorted = moveKey(keys, 1, 0);
  assert.deepEqual(watchKeys(toggleKey({ watchlist: sorted }, "USD/CNH")), [
    "etf:511090",
    "yield:us:10",
  ]);
  assert.equal(keys[0], "etf:511090");
  assert.deepEqual(toggleKey({ watchlist: [] }, "USD/CNH").watchlist, [
    "USD/CNH",
  ]);
});
