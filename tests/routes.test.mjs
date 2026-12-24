import assert from "node:assert/strict";
import test from "node:test";
import { navigation, readRoute, routes } from "../client/src/routes.ts";

test("Every view has a unique bookmark and round-trips by role", () => {
  for (const key of ["path", "page"]) {
    assert.equal(new Set(routes.map((r) => r[key])).size, routes.length);
  }
  for (const role of ["user", "admin", "both"]) {
    const visible = navigation(role);
    for (const r of visible) {
      assert.match(r.path, /^#\/[a-z]+\/[a-z]+$/);
      assert.equal(readRoute(visible, r.path), r);
    }
  }
});

test("Admin and personal links resolve within the current workspace", () => {
  const users = navigation("user");
  const admins = navigation("admin");
  for (const name of [
    "access",
    "applications",
    "security",
    "invitations",
    "events",
  ]) {
    const path = "#/admin/" + name;
    assert.equal(readRoute(users, path).page, "研究工作台");
    assert.equal(readRoute(admins, path).path, path);
  }
  assert.equal(readRoute(admins, "#/research/studio").page, "代码策略");
  assert.equal(readRoute(admins, "#/market/sources").page, "数据源");
  assert.equal(navigation("both").length, routes.length);
  assert.deepEqual(
    [
      ...new Set(
        users.filter((r) => r.prefix !== "settings").map((r) => r.area),
      ),
    ],
    ["行情", "快捷分析", "策略研究", "模拟交易", "智能体"],
  );
});

test("Ongoing accounts and historical practice never share a route", () => {
  const trade = routes.filter((r) => r.prefix === "trade");
  assert.deepEqual(
    [...new Set(trade.map((r) => r.section))],
    ["我的账户", "历史训练"],
  );
  assert.equal(readRoute(trade, "#/trade/etf").section, "我的账户");
  assert.equal(readRoute(trade, "#/trade/replay").section, "历史训练");
  assert.equal(readRoute(trade, "#/trade/match").section, "历史训练");
});
