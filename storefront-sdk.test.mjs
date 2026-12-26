import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import request from "supertest";
import { build } from "./server.js";
import * as sdk from "./storefront-sdk/index.js";

const shop = "one.myshopify.com",
  other = "two.myshopify.com";
const prefix = "/apps/stock-options";
const env = {
  NODE_ENV: "test",
  APP_URL: "https://app.example.test",
  SHOPIFY_API_KEY: "fixture",
  SHOPIFY_API_SECRET: "fixture",
  DATA_KEY: Buffer.alloc(32, 5).toString("base64"),
  DB_PATH: ":memory:",
  RESEND_API_KEY: "fixture",
  QA_INBOX: "buyer@example.test",
  MAIL_FROM: "alerts@example.test",
  MAIL_TEMPLATES: "1",
};
const signup = {
  variantId: "12",
  email: env.QA_INBOX,
  locale: "fr",
  confirmed: true,
};
const withdraw = (receipt) => sdk.withdrawRestock({ receipt, confirmed: true });
const code = (code) => (err) =>
  err instanceof sdk.StorefrontError &&
  err.code === code &&
  err.message === "PreStockIt: " + code;

function browser(t, fetch) {
  const userActivation = { isActive: true };
  const location = new URL(
    "https://store.example.test/fr-ca/products/product?variant=11",
  );
  for (const [key, value] of Object.entries({
    location,
    navigator: { userActivation },
  })) {
    const before = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() =>
      before
        ? Object.defineProperty(globalThis, key, before)
        : Reflect.deleteProperty(globalThis, key),
    );
  }
  t.mock.method(globalThis, "fetch", fetch);
  return { userActivation, location };
}

function fixture(t) {
  const { app, d } = build(env);
  const now = Date.now();
  for (const s of [shop, other]) {
    d.run("insert into stores(shop,dirty) values(?,0)", s);
    d.run("insert into catalog_health values(?,?,?,'ready')", s, now, now);
    for (const id of ["11", "12", "13"]) {
      const protectedOffer = id === "11" && s === shop;
      d.run(
        `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group)
      values(?,?,'https://store.example.test/products/product',?,'CONTINUE',?,1,?,?)`,
        s,
        id,
        id === "13" ? 2 : 0,
        Number(protectedOffer),
        "gid://shopify/Product/" + id,
        Number(protectedOffer),
      );
    }
  }
  d.run("insert into protections values(?,'11')", shop);
  d.run(
    "insert into catalog_meta(shop,id,template,group_ref) values(?,'11','product','g')",
    shop,
  );
  d.run(
    "update items set groupid='g',plan='101',eta='2099-01-01' where shop=? and id='11'",
    shop,
  );
  d.run("insert into end_schedule values(?,'11','101',?)", shop, now + 18000);
  const h = { shop, app, d, calls: [], unsigned: false };
  // Only the test adapter signs. The SDK sees a same-origin storefront URL,
  // and the real server validates every request before touching its database.
  const b = browser(t, async (url, options) => {
    const operation = url.pathname.split("/").at(-1);
    const params = {
      path_prefix: prefix,
      shop: h.shop,
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const signature = createHmac("sha256", env.SHOPIFY_API_SECRET)
      .update(
        Object.entries(params)
          .map((row) => row.join("="))
          .join(""),
      )
      .digest("hex");
    const { body, ...policy } = options;
    h.calls.push({
      operation,
      url,
      policy,
      keys: Object.keys(JSON.parse(body)).sort(),
    });
    const res = await request(app)
      .post("/proxy/" + operation)
      .query(h.unsigned ? {} : { ...params, signature })
      .send(JSON.parse(body));
    return new Response(res.text, {
      status: res.status,
      headers: { "Content-Type": res.type },
    });
  });
  return Object.assign(h, b, {
    count: (tenant) =>
      d.one("select count(*) n from alerts where shop=?", tenant).n,
  });
}

test("Storefront SDK stays outside runtime images and exposes only public display hints and explicit buyer actions", () => {
  const read = (path) => readFileSync(path, "utf8");
  assert.doesNotMatch(
    read("Dockerfile") + read("production/Dockerfile") + read(".dockerignore"),
    /storefront-sdk/,
  );
  assert.match(read(".dockerignore"), /^\*\n/);
  assert.doesNotMatch(
    read("storefront-sdk/index.js"),
    /\bimport\b|console\.|localStorage|sessionStorage|document\.cookie|\/cart\/|apiKey|accessToken/i,
  );
  assert.deepEqual(Object.keys(sdk).sort(), [
    "StorefrontError",
    "canRequestAlert",
    "productBadges",
    "purchaseOptions",
    "requestRestock",
    "withdrawRestock",
  ]);
});
test("Signed proxy reports a preorder and a separate alert for the same variant, then fails closed after catalog changes", async (t) => {
  const h = fixture(t);
  const badges = await sdk.productBadges(["11", "12"]);
  assert.equal(badges.length, 1);
  assert.equal(badges[0].coverage, "all");
  assert.equal(badges[0].productId, "11");
  assert.ok(badges[0].validForMs > 0 && badges[0].validForMs <= 18000);
  const [offer, ...rest] = await sdk.purchaseOptions(["11", "12", "13", "14"]);
  assert.deepEqual(offer, {
    variantId: "11",
    mode: "preorder",
    sellingPlanId: "101",
    expectedShipDate: "2099-01-01",
    validForMs: offer.validForMs,
  });
  assert.ok(offer.validForMs > 0 && offer.validForMs <= 18000);
  assert.deepEqual(rest, [
    { variantId: "12", mode: "alert" },
    { variantId: "13", mode: "native" },
    { variantId: "14", mode: "unmanaged" },
  ]);
  assert.equal(await sdk.canRequestAlert("11"), true);
  assert.equal(await sdk.canRequestAlert("13"), false);
  h.shop = other;
  assert.deepEqual(await sdk.productBadges(["11"]), []);
  assert.deepEqual(await sdk.purchaseOptions(["11"]), [
    { variantId: "11", mode: "alert" },
  ]);
  h.shop = shop;
  h.d.run("update end_schedule set ends=1");
  assert.deepEqual(await sdk.purchaseOptions(["11"]), [
    { variantId: "11", mode: "blocked" },
  ]);
  h.d.run("update stores set dirty=1");
  await assert.rejects(sdk.purchaseOptions(["11"]), code("unavailable"));
  h.unsigned = true;
  await assert.rejects(sdk.productBadges(["11"]), code("unavailable"));
  assert.equal(h.count(shop), 0);
});
test("Buyer consent, deduplication, language and private withdrawal survive the real signed alert lifecycle", async (t) => {
  const h = fixture(t);
  const result = await sdk.requestRestock(signup);
  const receipt = result.receipt;
  assert.ok(/^[\w-]{43}$/.test(receipt));
  assert.equal(JSON.stringify(result), "{}");
  assert.equal(h.count(shop), 1);
  assert.equal(
    h.d.one("select locale from mail_languages where shop=?", shop).locale,
    "fr",
  );
  const same = await sdk.requestRestock({
    ...signup,
    previousReceipt: receipt,
  });
  assert.ok(receipt === same.receipt);
  const neutral = await sdk.requestRestock(signup);
  assert.ok(receipt !== neutral.receipt);
  await withdraw(neutral.receipt);
  assert.equal(h.count(shop), 1);
  h.shop = other;
  await sdk.requestRestock(signup);
  await withdraw(receipt);
  assert.equal(h.count(shop), 1);
  assert.equal(h.count(other), 1);
  h.shop = shop;
  h.d.run("update items set stock=1 where shop=? and id='12'", shop);
  await assert.rejects(sdk.requestRestock(signup), code("alert_unavailable"));
  await withdraw(receipt);
  await withdraw(receipt);
  assert.equal(h.count(shop), 0);
  assert.equal(h.count(other), 1);
  for (const { operation, url, policy, keys } of h.calls) {
    assert.ok(["status", "subscribe", "withdraw"].includes(operation));
    assert.ok(url.href === h.location.origin + prefix + "/" + operation);
    assert.equal(policy.method, "POST");
    assert.equal(policy.mode, "same-origin");
    assert.equal(policy.redirect, "error");
    assert.equal(policy.credentials, "same-origin");
    assert.equal(policy.cache, "no-store");
    assert.equal(policy.referrerPolicy, "no-referrer");
    assert.equal(policy.headers["Content-Type"], "application/json");
    assert.ok(policy.signal instanceof AbortSignal);
    if (operation === "withdraw") assert.deepEqual(keys, ["receipt"]);
    if (operation === "subscribe")
      assert.deepEqual(
        keys.filter((k) => k !== "previousReceipt"),
        ["email", "id", "locale", "version"],
      );
  }
});
test("No request without fresh confirmation, strict input bounds or an HTTPS storefront", async (t) => {
  const h = fixture(t);
  for (const x of [
    [],
    ["1", "1"],
    [3],
    ["01"],
    ["0"],
    ["9".repeat(25)],
    ["1?shop=elsewhere"],
    Array.from({ length: 26 }, (_, i) => String(i + 1)),
  ])
    await assert.rejects(sdk.productBadges(x), code("invalid_input"));
  await assert.rejects(
    sdk.purchaseOptions(Array.from({ length: 51 }, (_, i) => String(i + 1))),
    code("invalid_input"),
  );
  await assert.rejects(sdk.canRequestAlert(11), code("invalid_input"));
  for (const patch of [
    { email: "bad" },
    { locale: "es_MX" },
    { marketing: true },
    { previousReceipt: "invalid" },
    { shop: other },
    { proxy: "https://other.test" },
  ])
    await assert.rejects(
      sdk.requestRestock({ ...signup, ...patch }),
      code("invalid_input"),
    );
  await assert.rejects(withdraw("invalid"), code("invalid_input"));
  await assert.rejects(
    sdk.requestRestock(Object.create(signup)),
    code("confirmation_required"),
  );
  await assert.rejects(
    sdk.requestRestock({ ...signup, confirmed: false }),
    code("confirmation_required"),
  );
  await assert.rejects(
    sdk.withdrawRestock({ receipt: "a".repeat(43) }),
    code("confirmation_required"),
  );
  h.userActivation.isActive = false;
  await assert.rejects(
    sdk.requestRestock(signup),
    code("confirmation_required"),
  );
  await assert.rejects(withdraw("a".repeat(43)), code("confirmation_required"));
  h.location.protocol = "http:";
  await assert.rejects(sdk.canRequestAlert("11"), code("unavailable"));
  assert.equal(h.calls.length, 0);
});
test("Waitlist disabled, concurrent sends and unconfirmed responses never trigger silent retries", async (t) => {
  const h = fixture(t);
  h.d.run(
    "insert into alert_preferences(shop,id,enabled,revision) values(?,'12',0,1)",
    shop,
  );
  assert.equal(await sdk.canRequestAlert("12"), false);
  await assert.rejects(sdk.requestRestock(signup), code("alert_unavailable"));
  assert.ok(h.calls.every((c) => c.operation === "status"));
  h.d.run("delete from alert_preferences");
  const signupPending = sdk.requestRestock(signup);
  await assert.rejects(sdk.requestRestock(signup), code("busy"));
  await assert.rejects(withdraw("a".repeat(43)), code("busy"));
  await signupPending;
  assert.equal(h.calls.filter((c) => c.operation === "subscribe").length, 1);
});
test("Malformed replies, elapsed deadlines and stale or unrequested records do not manufacture an offer", async (t) => {
  let payload;
  browser(t, async () => Response.json(payload));
  const serverNow = 100000;
  const offer = { id: "11", mode: "preorder", eta: "2099-01-01", plan: "101" };
  for (const patch of [
    { eta: "2099-02-29" },
    { mode: "something" },
    { id: "12" },
    { plan: 101 },
    { ends: serverNow - 1 },
    { ends: Date.parse("2100-01-01T12:00Z") },
    { mode: "native" },
  ]) {
    payload = { serverNow, variants: [{ ...offer, ...patch }] };
    await assert.rejects(sdk.purchaseOptions(["11"]), code("unavailable"));
  }
  const badge = { product: "11", partial: true, ends: serverNow + 60000 };
  for (const badges of [
    [{ ...badge, partial: "yes" }],
    [{ ...badge, product: "13" }],
    [badge, badge],
  ]) {
    payload = { serverNow, badges };
    await assert.rejects(sdk.productBadges(["11", "12"]), code("unavailable"));
  }
  payload = { serverNow, badges: [badge] };
  assert.equal((await sdk.productBadges(["11"]))[0].coverage, "some");
  for (const data of [
    {},
    { mode: "native", mail: true },
    { mode: "alert", mail: "true" },
  ]) {
    payload = data;
    await assert.rejects(sdk.canRequestAlert("11"), code("unavailable"));
  }
  const times = [0, 150, 200, 400];
  t.mock.method(performance, "now", () => times.shift() ?? 400);
  payload = { serverNow, badges: [{ ...badge, ends: serverNow + 50 }] };
  assert.deepEqual(await sdk.productBadges(["11"]), []);
  payload = { serverNow, variants: [{ ...offer, ends: serverNow + 50 }] };
  assert.deepEqual(await sdk.purchaseOptions(["11"]), [
    { variantId: "11", mode: "blocked" },
  ]);
});
test("Write failures have safe error codes and never echo the request, receipt or transport failure", async (t) => {
  let reply,
    writes = 0;
  browser(t, async (url, options) => {
    if (url.pathname.endsWith("/status"))
      return Response.json({ mode: "alert", mail: true });
    writes++;
    if (!reply) throw Error(options.body);
    return reply();
  });
  await assert.rejects(sdk.requestRestock(signup), code("write_unconfirmed"));
  await assert.rejects(withdraw("a".repeat(43)), code("write_unconfirmed"));
  reply = () => new Response(null, { status: 429 });
  await assert.rejects(sdk.requestRestock(signup), code("rate_limited"));
  reply = () => new Response(null, { status: 409 });
  await assert.rejects(sdk.requestRestock(signup), code("alert_unavailable"));
  reply = () =>
    Response.json(
      { accepted: true, receiptCurrent: false, receipt: "a".repeat(43) },
      { status: 202 },
    );
  await assert.rejects(sdk.requestRestock(signup), code("write_unconfirmed"));
  reply = () => new Response("ok", { status: 200 });
  await assert.rejects(withdraw("a".repeat(43)), code("write_unconfirmed"));
  assert.equal(writes, 6);
});
