import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { entitlement } from "./billing.js";
import { freePlanUsage } from "./reports.js";

const shop = "free-one.myshopify.com",
  other = "free-two.myshopify.com",
  now = Date.parse("2027-02-10T12:00Z"),
  since = now - 30 * 86400000;

async function access(plan = "free", tenant = shop) {
  const id = "gid://shopify/Shop/1";
  const billing = await entitlement(
    {
      PARTNER_ID: "123",
      PARTNER_TOKEN: "fixture",
      APP_ID: "345",
      APP_HANDLE: "prestockit",
      BETA_PLAN: plan,
    },
    tenant,
    async () => ({ shop: { id } }),
    async () =>
      Response.json({
        data: {
          activeSubscription: {
            shop: { id, myshopifyDomain: tenant },
            currentBillingCycle: null,
            cancelAtEndOfCycle: false,
            items: [
              {
                handle: plan,
                price: { amount: "0", active: true, currency: "USD" },
              },
            ],
          },
        },
      }),
  );
  return {
    owner: { id: "77", email: "sensitive@example.test" },
    ordersEnabled: true,
    billing,
    plan,
  };
}
function setup() {
  const d = database(":memory:");
  for (const tenant of [shop, other]) {
    d.run("insert into stores(shop) values(?)", tenant);
    d.run("insert into items(shop,id,title) values(?,'1','Shirt')", tenant);
  }
  let count = 0;
  function add(
    kind,
    state,
    { tenant = shop, started = now - 500, attempts = 1, receipt = true } = {},
  ) {
    const key = "private-" + ++count;
    if (kind === "restock")
      d.run(
        "insert into alerts(shop,id,recipient,code,created) values(?,'1',?,?,?)",
        tenant,
        key,
        key,
        started,
      );
    if (kind === "delay")
      d.run(
        "insert into delays(shop,key,created) values(?,?,?)",
        tenant,
        key,
        started,
      );
    d.run(
      "insert into mail_jobs(shop,job,kind,state,alert_code,delay_key,provider_tag,started,updated,attempts) values(?,?,?,?,?,?,?,?,?,?)",
      tenant,
      key,
      kind,
      state,
      kind === "restock" ? key : null,
      kind === "delay" ? key : null,
      receipt ? "tag-" + key : null,
      started,
      now,
      attempts,
    );
    return key;
  }
  return { d, add };
}

test("PS-01-05/15-07 plan activity reads only for an authenticated owner with order access and a shop-bound free entitlement", async () => {
  const verified = await access();
  const blocked = {
    all() {
      assert.fail("must not read mail");
    },
  };
  for (const patch of [
    { owner: undefined },
    { owner: {} },
    { ordersEnabled: false },
    { billing: { allowed: true, mode: "Unmetered development" } },
    { billing: { ...verified.billing, allowed: false } },
    { plan: "" },
    { billing: (await access("free", other)).billing },
  ]) {
    assert.equal(
      freePlanUsage(blocked, shop, { ...verified, ...patch }, now),
      undefined,
    );
  }
  const { d } = setup();
  const beta = freePlanUsage(d, shop, await access("test"), now);
  assert.equal(beta.beta, true);
  assert.equal(beta.restock.jobs, 0);
  assert.equal(beta.delay.jobs, 0);
});
test("PS-13-14/16 usage groups current retained jobs by type and first recorded start, independently of retries and delivery callbacks", async () => {
  const { d, add } = setup();
  const removed = add("restock", "delivered", { started: since, attempts: 3 });
  add("restock", "bounced", { attempts: null });
  add("restock", "suppressed", { receipt: false });
  add("restock", "delivered", { started: since - 1 });
  add("restock", "accepted", { tenant: other });
  add("delay", "uncertain", { receipt: false, attempts: 2 });
  add("delay", "accepted", { started: now });
  add("delay", "accepted", { started: now + 1 });
  add("test", "accepted");
  for (const event of ["private-accepted", "private-confirmed"])
    d.run(
      "insert into mail_events values(?,?,?,?,?)",
      shop,
      removed,
      event,
      "delivered",
      now,
    );
  const auth = await access();
  const first = freePlanUsage(d, shop, auth, now);
  assert.deepEqual(first.restock, {
    jobs: 3,
    receipts: 2,
    delivered: 1,
    retried: 1,
    unknown: 1,
  });
  assert.deepEqual(first.delay, {
    jobs: 2,
    receipts: 1,
    delivered: 0,
    retried: 1,
    unknown: 0,
  });
  assert.equal(first.from, since);
  assert.equal(first.checked, now);
  assert.doesNotMatch(
    JSON.stringify(first),
    /private|sensitive|tag-|recipient|token|shopify|billing|invoice|quota|charge/,
  );
  d.run("delete from alerts where shop=? and code=?", shop, removed);
  assert.equal(freePlanUsage(d, shop, auth, now).restock.jobs, 2);
});

const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
test("PS-01-05/13-16 plan activity discloses coverage, resets on role change and preserves unavailable order counts", async (t) => {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  t.after(() => w.close());
  const { d, add } = setup(),
    auth = await access();
  add("restock", "accepted", { attempts: null });
  const data = {
    shop,
    canManagePlan: true,
    canViewAlerts: true,
    ordersEnabled: true,
    billing: auth.billing,
    stats: { orders: 8, units: 16, tests: 9, unattributed: true },
    planUsage: freePlanUsage(d, shop, auth, now),
  };
  const panel = w.document.getElementById("ps-usage");
  w.renderOrders(data);
  assert.equal(panel.hidden, false);
  panel.open = true;
  assert.match(panel.textContent, /Free plan/);
  assert.match(panel.textContent, /30 days/);
  assert.match(panel.textContent, /Test orders/);
  assert.match(panel.textContent, /Partial/);
  assert.match(panel.textContent, /unknown/i);
  assert.match(panel.textContent, /retention/i);
  assert.deepEqual(
    [...panel.querySelectorAll(".summary b")].map((el) => el.textContent),
    ["8", "16", "9"],
  );
  assert.equal(panel.querySelector("button,a,td:not([data-label])"), null);
  w.renderOrders({
    ...data,
    ordersEnabled: false,
    reportFailed: true,
    stats: {},
  });
  assert.match(panel.textContent, /unavailable/i);
  assert.equal(panel.querySelector(".summary"), null);
  for (const patch of [
    { canManagePlan: false },
    { canViewAlerts: false },
    { planUsage: null },
    { billing: { allowed: false } },
  ]) {
    w.renderOrders({ ...data, ...patch });
    assert.equal(panel.hidden, true);
    assert.equal(panel.open, false);
    assert.equal(panel.querySelector("table"), null);
  }
});
