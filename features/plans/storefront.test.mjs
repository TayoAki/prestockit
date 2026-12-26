// End to end: the storefront routes of server.js at a plan limit, in pause
// mode and in overage mode. The routes pause because server.js consults
// planGate() through its `withinPlan` helper, in /proxy/cart, /proxy/status
// and /proxy/subscribe. These tests are unconditional: removing one of those
// calls fails them, and the first test names the missing wiring.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import * as meter from "./meter.js";

const wired = /\bplanGate\s*\(/.test(
  readFileSync(new URL("../../server.js", import.meta.url), "utf8"),
);
const shop = "plans-storefront.myshopify.com";
const day = 86400000;
const eta = "2099-01-01";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "plans",
);
const lite = (now) => ({
  allowed: true,
  tier: "lite",
  limits: { orders: 2, alerts: 2 },
  price: 10,
  cycle: { start: now - day, end: now + 29 * day },
  overage: { orders: 0.2, alerts: 0.01 },
  billingPeriod: "EVERY_30_DAYS",
  charge: { plan: 10 },
});

test("server.js consults the plan gate where new preorders and new alert signups start", () => {
  assert.equal(wired, true, "server.js no longer calls planGate()");
  const server = readFileSync(
    new URL("../../server.js", import.meta.url),
    "utf8",
  );
  // The batch status, the product status (preorder and alert) and the signup.
  assert.equal((server.match(/withinPlan\([^)]*"orders"\)/g) ?? []).length, 2);
  assert.equal((server.match(/withinPlan\([^)]*"alerts"\)/g) ?? []).length, 3);
});

// Variant 1 is an active preorder. Variant 4 is sold out with alerts on.
function fixture(flag = "1") {
  const env = {
    APP_URL: "https://example.test",
    SHOPIFY_API_KEY: "client",
    SHOPIFY_API_SECRET: "fixture",
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32, 1).toString("base64"),
    RESEND_API_KEY: "fixture",
    MAIL_FROM: "alerts@example.test",
    QA_INBOX: "test@example.test",
    FEATURE_PLANS: flag,
  };
  const { app, d } = build(env, undefined, { features });
  const now = Date.now();
  d.run("insert into stores(shop,dirty) values(?,0)", shop);
  d.run("insert into catalog_health values(?,?,?,'ready')", shop, now, now);
  for (const id of ["1", "4"]) {
    d.run(
      `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group)
       values(?,?,'https://example.test/product',0,'CONTINUE',?,1,?,0)`,
      shop,
      id,
      Number(id === "1"),
      "gid://shopify/Product/" + id,
    );
    d.run(
      "insert into catalog_meta(shop,id,template,group_ref) values(?,?,'product','g')",
      shop,
      id,
    );
  }
  d.run("insert into protections(shop,id) values(?,'1')", shop);
  d.run(
    "update items set plan='81',eta=?,groupid='g',has_group=1 where shop=? and id='1'",
    eta,
    shop,
  );
  const post = (path, body) => {
    const params = {
      path_prefix: "/apps/stock-options",
      shop,
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const signature = createHmac("sha256", env.SHOPIFY_API_SECRET)
      .update(
        Object.entries(params)
          .map((p) => p.join("="))
          .join(""),
      )
      .digest("hex");
    return request(app)
      .post(path)
      .query({ ...params, signature })
      .send(body);
  };
  let n = 0;
  const use = (kind, count) => {
    for (let i = 0; i < count; i++)
      meter.recordUsage(d, shop, kind, String(5000 + ++n), now - 1000, now);
  };
  const choose = (orders, alerts, cap = null) =>
    d.run(
      "update plans_state set orders_mode=?,alerts_mode=?,cap=?,consent=? where shop=?",
      orders,
      alerts,
      cap,
      JSON.stringify({ orders: 0.2, alerts: 0.01, at: now - 1000 }),
      shop,
    );
  const status = async (id) =>
    (await post("/proxy/status", { id, version: 2 }).expect(200)).body;
  const cart = async () =>
    (
      await post("/proxy/cart", { version: 2, variants: ["1", "4"] }).expect(
        200,
      )
    ).body.variants;
  const subscribe = () =>
    post("/proxy/subscribe", {
      id: "4",
      email: "test@example.test",
      version: 2,
    });
  const signups = () => d.one("select count(*) n from alerts").n;
  return { d, env, now, post, use, choose, status, cart, subscribe, signups };
}

test("at the order limit the storefront stops offering new preorders, unless the owner chose overage", async () => {
  const f = fixture();
  meter.saveSnapshot(f.d, shop, lite(f.now), f.now);
  // Under the limit: offered.
  f.use("orders", 1);
  assert.equal((await f.status("1")).mode, "preorder");
  assert.equal((await f.status("1")).plan, "81");
  assert.equal((await f.cart())[0].mode, "preorder");
  // At the limit, pause mode (the default): not offered, and no plan ID
  // reaches the storefront.
  f.use("orders", 1);
  let product = await f.status("1");
  assert.equal(product.mode, "blocked");
  assert.equal(product.plan, undefined);
  assert.equal(product.eta, undefined);
  assert.deepEqual((await f.cart())[0], { id: "1", mode: "blocked" });
  // Only new preorders pause: alert signups are a separate meter.
  assert.equal((await f.status("4")).mode, "alert");
  await f.subscribe().expect(202);
  // Existing orders are untouched: nothing was deleted or rewritten.
  assert.equal(
    f.d.one("select count(*) n from plans_usage where kind='orders'").n,
    2,
  );
  assert.equal(
    f.d.one("select plan from items where shop=? and id='1'", shop).plan,
    "81",
  );
  // Overage mode: offered again, and the next order is billed.
  f.choose("overage", "pause");
  product = await f.status("1");
  assert.equal(product.mode, "preorder");
  assert.equal(product.plan, "81");
  assert.equal((await f.cart())[0].mode, "preorder");
  f.use("orders", 1);
  assert.equal(f.d.one("select count(*) n from plans_charges").n, 1);
  // The owner's cap is reached: paused again.
  f.choose("overage", "pause", 0.2);
  assert.equal((await f.status("1")).mode, "blocked");
  // The next period starts: offered again without anyone acting.
  f.d.run("update plans_usage set at=at-?", 40 * day);
  f.choose("pause", "pause");
  assert.equal((await f.status("1")).mode, "preorder");
});

test("at the alert limit new signups are refused, unless the owner chose overage", async () => {
  const f = fixture();
  meter.saveSnapshot(f.d, shop, lite(f.now), f.now);
  f.use("alerts", 1);
  assert.equal((await f.status("4")).mode, "alert");
  assert.equal((await f.status("4")).mail, true);
  await f.subscribe().expect(202);
  assert.equal(f.signups(), 1);
  f.d.run("delete from alerts");
  // At the limit, pause mode: not offered and not accepted.
  f.use("alerts", 1);
  const product = await f.status("4");
  assert.equal(product.mode, "native");
  assert.equal(product.mail, false);
  assert.deepEqual((await f.cart())[1], { id: "4", mode: "native" });
  await f.subscribe().expect(409);
  assert.equal(f.signups(), 0);
  // Preorders are a separate meter.
  assert.equal((await f.status("1")).mode, "preorder");
  // Overage mode: accepted again.
  f.choose("pause", "overage");
  assert.equal((await f.status("4")).mode, "alert");
  assert.deepEqual((await f.cart())[1], { id: "4", mode: "alert" });
  await f.subscribe().expect(202);
  assert.equal(f.signups(), 1);
});

test("with the flag off, or without a verified plan, the storefront routes never pause", async () => {
  for (const flag of ["0", "1"]) {
    const f = fixture(flag);
    if (flag === "0") meter.saveSnapshot(f.d, shop, lite(f.now), f.now);
    f.use("orders", 5);
    f.use("alerts", 5);
    assert.equal((await f.status("1")).mode, "preorder");
    assert.equal((await f.status("4")).mode, "alert");
    await f.subscribe().expect(202);
  }
});

test("at the alert limit existing subscribers stay, and a plan that could not be verified for a day pauses nothing", async () => {
  const f = fixture();
  meter.saveSnapshot(f.d, shop, lite(f.now), f.now);
  await f.subscribe().expect(202);
  const existing = JSON.stringify(f.d.all("select * from alerts"));
  f.use("orders", 2);
  f.use("alerts", 2);
  assert.equal((await f.status("1")).mode, "blocked");
  await f.subscribe().expect(409);
  // The subscriber who signed up before the limit is exactly as stored.
  assert.equal(JSON.stringify(f.d.all("select * from alerts")), existing);
  // Shopify's billing could not be reached for more than a day: the app
  // no longer knows the plan, so it stops pausing (and bills nothing).
  f.d.run(
    "update plans_state set checked=? where shop=?",
    f.now - meter.FRESH - 1000,
    shop,
  );
  assert.equal((await f.status("1")).mode, "preorder");
  assert.equal((await f.status("4")).mode, "alert");
  await f.subscribe().expect(202);
  f.use("orders", 1);
  assert.equal(f.d.one("select count(*) n from plans_charges").n, 0);
});

test("the dashboard and the storefront agree on whether a limit pauses anything", async () => {
  assert.equal(meter.wiring.enforced, wired);
  const f = fixture();
  meter.saveSnapshot(f.d, shop, lite(f.now), f.now);
  f.use("orders", 2);
  f.use("alerts", 2);
  const view = meter.summary(f.d, f.env, shop, f.now);
  assert.equal(view.enforced, wired);
  // What the storefront really does at the limit.
  const offered = (await f.status("1")).mode === "preorder";
  const accepted = (await f.subscribe()).status === 202;
  assert.equal(view.usage.orders.paused, !offered);
  assert.equal(view.usage.alerts.paused, !accepted);
  assert.equal(offered, !wired);
  assert.equal(accepted, !wired);
});
