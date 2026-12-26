import test from "node:test";
import assert from "node:assert/strict";
import { database } from "../../db.js";
import { freePlanUsage } from "../../reports.js";
import * as meter from "./meter.js";

const shop = "usage-one.myshopify.com",
  other = "usage-two.myshopify.com",
  now = Date.parse("2027-02-10T12:00Z"),
  day = 86400000;
const access = (billing) => ({
  owner: { id: "77" },
  ordersEnabled: true,
  plan: "free",
  billing: {
    allowed: true,
    url: "https://admin.shopify.com/store/usage-one/charges/prestockit/pricing_plans",
    ...billing,
  },
});

test("plan activity adds the tier, its included amounts and metered order counts", () => {
  const d = database(":memory:", [meter.migrate]);
  for (const tenant of [shop, other])
    d.run("insert into stores(shop) values(?)", tenant);
  meter.recordUsage(d, shop, "orders", "501", now - day, now);
  meter.recordUsage(d, shop, "orders", "502", now - 29 * day, now);
  meter.recordUsage(d, shop, "orders", "503", now - 31 * day, now);
  meter.recordUsage(d, shop, "alerts", "job-1", now - day, now);
  meter.recordUsage(d, other, "orders", "504", now - day, now);
  const usage = freePlanUsage(
    d,
    shop,
    access({ tier: "lite", limits: { orders: 100, alerts: 1000 } }),
    now,
  );
  assert.equal(usage.tier, "lite");
  assert.deepEqual(usage.limits, { orders: 100, alerts: 1000 });
  assert.deepEqual(usage.orders, { counted: 2 });
  assert.deepEqual(usage.alerts, { counted: 1 });
  assert.equal(usage.restock.jobs, 0);
  // No identifier of an order or a message leaves in the summary.
  assert.doesNotMatch(JSON.stringify(usage), /501|502|job-1/);
  const unlimited = freePlanUsage(
    d,
    shop,
    access({ tier: "unlimited", limits: { orders: null, alerts: null } }),
    now,
  );
  assert.deepEqual(unlimited.limits, { orders: null, alerts: null });
  // An entitlement without a tier keeps the earlier shape.
  const legacy = freePlanUsage(d, shop, access({}), now);
  for (const key of ["tier", "limits", "orders", "alerts"])
    assert.equal(key in legacy, false);
  // Still nothing for a caller who is not the owner or has no verified plan.
  for (const patch of [
    { owner: undefined },
    { ordersEnabled: false },
    { billing: { allowed: false, tier: "lite", limits: {} } },
  ])
    assert.equal(
      freePlanUsage(
        d,
        shop,
        {
          ...access({ tier: "lite", limits: { orders: 1, alerts: 1 } }),
          ...patch,
        },
        now,
      ),
      undefined,
    );
});

test("plan activity works before the plans tables exist", () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values(?)", shop);
  const usage = freePlanUsage(
    d,
    shop,
    access({ tier: "free", limits: { orders: 25, alerts: 100 } }),
    now,
  );
  assert.equal(usage.tier, "free");
  assert.equal(usage.orders, undefined);
});
