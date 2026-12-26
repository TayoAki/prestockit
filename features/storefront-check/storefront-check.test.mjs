import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { database, vault } from "../../db.js";
import { sync } from "../../shop.js";
import { loadFeatures } from "../../registry.js";
import { signingGate, acceptanceReview } from "../../agreement.js";
import feature, { storefrontCheck } from "./index.js";

const shop = "themelizard.myshopify.com";
const day = 86400000;
const panelSource = readFileSync(
  new URL("./panel.html", import.meta.url),
  "utf8",
);
const baseEnv = {
  NODE_ENV: "staging",
  PLACEMENT_URL: "https://inspector.invalid/check",
  PLACEMENT_TOKEN: "x".repeat(32),
  SHOPIFY_API_KEY: "a".repeat(32),
  RESEND_API_KEY: "fixture",
  MAIL_FROM: "PreStockIt <alerts@example.test>",
  QA_INBOX: "qa@example.test",
};
const variant = (id, product = 5, more = {}) => ({
  id: "gid://shopify/ProductVariant/" + id,
  sku: "size-" + id,
  price: "29.25",
  displayName: "Tee " + id,
  inventoryItem: { tracked: true },
  sellableOnlineQuantity: 0,
  inventoryPolicy: "DENY",
  sellingPlanGroups: { nodes: [] },
  selectedOptions: [{ name: "Size", value: "S" + id }],
  ...more,
  product: {
    id: "gid://shopify/Product/" + product,
    variantsCount: { count: 2 },
    handle: "tee-" + product,
    onlineStoreUrl: "https://" + shop + "/products/tee-" + product,
    templateSuffix: "summer",
  },
});
const catalogRows = () => [
  variant(10),
  variant(11),
  variant(20, 6, { sellableOnlineQuantity: 4 }),
];
// A fake inspector. It echoes the request like the real one and records it.
function inspector(answer = () => ({})) {
  const calls = [];
  const transport = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url: String(url), auth: options.headers.Authorization, body });
    const diff = answer(body);
    if (diff === "down") return new Response("", { status: 503 });
    return Response.json({
      ...body,
      theme: "12",
      total: 1,
      visible: 1,
      mounted: true,
      ...diff,
    });
  };
  return { calls, transport };
}

// Hooks driven directly, with the real placement code and catalog tables.
async function direct(t, { env = {}, answer, rows = catalogRows() } = {}) {
  const probe = inspector(answer);
  const item = storefrontCheck({ transport: probe.transport });
  const d = database(":memory:", [(db) => item.migrate(db)]);
  d.run("insert into stores(shop) values(?)", shop);
  await sync(d, shop, async () => ({
    shop: { currencyCode: "USD" },
    productVariants: { nodes: rows, pageInfo: { hasNextPage: false } },
  }));
  const ctx = (extra = {}) => ({
    d,
    shop,
    env: { ...baseEnv, ...env },
    now: Date.now(),
    staff: { canEdit: true },
    ...extra,
  });
  const results = () =>
    Object.fromEntries(
      d
        .all("select id,outcome from storefront_check_results order by id")
        .map((r) => [r.id, r.outcome]),
    );
  // The worker never asks twice inside a receipt's lifetime. Age the stored
  // receipts so the next pass reaches the inspector again.
  const age = () => {
    d.run("update placement_checks set checked=checked-700000");
    d.run("update storefront_check_results set due=0");
  };
  return { ...probe, item, d, ctx, results, age };
}

test("checks every active offer and enrolled sold-out variant on its assigned template, offers first", async (t) => {
  const f = await direct(t);
  f.d.run("update items set plan='77' where id='11'");
  for (let pass = 0; pass < 4; pass++) await f.item.tick(f.ctx());
  // Variant 20 is in stock: no offer, no alert, so nothing to check.
  assert.deepEqual(f.results(), { 10: "verified", 11: "verified" });
  assert.deepEqual(
    f.calls.map((c) => c.body.variant),
    ["11", "10"],
  );
  const [first] = f.calls;
  assert.equal(first.url, baseEnv.PLACEMENT_URL);
  assert.equal(first.auth, "Bearer " + baseEnv.PLACEMENT_TOKEN);
  assert.deepEqual(
    {
      shop: first.body.shop,
      product: first.body.product,
      handle: first.body.handle,
      template: first.body.template,
      surface: first.body.surface,
      theme: first.body.theme,
    },
    {
      shop,
      product: "5",
      handle: "tee-5",
      template: "product.summer",
      surface: "live",
      theme: null,
    },
  );
  // The built-in placement status sees the same evidence.
  assert.equal(
    f.d.one("select outcome from placement_checks where id='11'").outcome,
    "verified",
  );
  const view = f.item.load(f.ctx());
  assert.deepEqual(
    [view.total, view.checked, view.passing, view.waiting, view.problems],
    [2, 2, 2, 0, []],
  );
});

test("is idempotent: nothing is inspected again until it is due", async (t) => {
  const f = await direct(t, { env: { STOREFRONT_CHECK_BATCH: "5" } });
  await f.item.tick(f.ctx());
  assert.equal(f.calls.length, 2);
  for (let pass = 0; pass < 5; pass++) await f.item.tick(f.ctx());
  assert.equal(f.calls.length, 2);
  // Due again after the interval.
  f.age();
  await f.item.tick(f.ctx());
  assert.equal(f.calls.length, 4);
  assert.equal(f.d.one("select count(*) n from storefront_check_results").n, 2);
});

test("reports each broken placement with a deep link and never blames the merchant for an outage", async (t) => {
  const answers = {
    10: { total: 0, visible: 0 },
    11: { visible: 0 },
  };
  let down = false;
  const f = await direct(t, {
    env: { STOREFRONT_CHECK_BATCH: "5" },
    answer: (body) => (down ? "down" : answers[body.variant]),
  });
  await f.item.tick(f.ctx());
  assert.deepEqual(f.results(), { 10: "missing", 11: "hidden" });
  const view = f.item.load(f.ctx());
  assert.equal(view.passing, 0);
  const missing = view.problems.find((p) => p.id === "10");
  assert.equal(missing.kind, "alert");
  assert.equal(missing.template, "product.summer");
  assert.equal(
    missing.editor,
    "https://admin.shopify.com/store/themelizard/themes/12/editor?template=product.summer&addAppBlockId=" +
      baseEnv.SHOPIFY_API_KEY +
      "/preorder&target=mainSection",
  );
  assert.doesNotMatch(
    view.problems.find((p) => p.id === "11").editor,
    /addAppBlockId/,
  );

  // The inspector goes down. Earlier answers stay, the shop backs off, and
  // the dashboard says so instead of reporting a broken storefront.
  down = true;
  f.age();
  const before = f.calls.length;
  await f.item.tick(f.ctx());
  assert.equal(f.calls.length, before + 1);
  for (let pass = 0; pass < 5; pass++) await f.item.tick(f.ctx());
  assert.equal(f.calls.length, before + 1, "backs off after one failure");
  assert.deepEqual(f.results(), { 10: "missing", 11: "hidden" });
  assert.ok(f.item.load(f.ctx()).paused);
  // It recovers by itself after the pause.
  down = false;
  f.d.run("update storefront_check_state set paused_until=0");
  await f.item.tick(f.ctx());
  assert.equal(f.item.load(f.ctx()).paused, null);
});

test("classifies duplicate, disconnected and wrong-target pages", async (t) => {
  for (const [patch, outcome] of [
    [{ total: 2, visible: 2 }, "duplicate"],
    [{ mounted: false }, "disconnected"],
    [{ product: "4" }, "wrong_target"],
  ]) {
    const f = await direct(t, { rows: [variant(10)], answer: () => patch });
    await f.item.tick(f.ctx());
    assert.deepEqual(f.results(), { 10: outcome });
  }
});

test("an unconfigured inspector checks nothing and records no false alarm", async (t) => {
  const f = await direct(t, {
    env: { PLACEMENT_URL: "", PLACEMENT_TOKEN: "" },
  });
  await f.item.tick(f.ctx());
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.results(), {});
  const view = f.item.load(f.ctx());
  assert.ok(view.paused);
  assert.equal(view.problems.length, 0);
});

test("sold-out variants are only enrolled when alerts can be sent and are switched on", async (t) => {
  const off = await direct(t, { env: { RESEND_API_KEY: "" } });
  await off.item.tick(off.ctx());
  assert.equal(off.calls.length, 0);
  assert.equal(off.item.load(off.ctx()).total, 0);

  const f = await direct(t, { env: { STOREFRONT_CHECK_BATCH: "5" } });
  f.d.run(
    "insert into alert_preferences(shop,id,enabled,revision) values(?,?,0,1)",
    shop,
    "10",
  );
  await f.item.tick(f.ctx());
  assert.deepEqual(f.results(), { 11: "verified" });
  // A variant that stops qualifying is forgotten on the next pass.
  f.d.run("update items set stock=3 where id='11'");
  await f.item.tick(f.ctx());
  assert.deepEqual(f.results(), {});
});

test("a fresh receipt from the merchant or a launch is read, not replaced", async (t) => {
  const f = await direct(t, { rows: [variant(10)] });
  await f.item.actions.storefrontCheckRun.handler(
    f.ctx({ body: { action: "storefrontCheckRun", id: "10" } }),
  );
  const nonce = () =>
    f.d.one("select nonce from placement_attempts where id='10'").nonce;
  const proof = nonce();
  f.d.run("update storefront_check_results set due=0");
  await f.item.tick(f.ctx());
  assert.equal(f.calls.length, 1);
  assert.equal(nonce(), proof);
  assert.deepEqual(f.results(), { 10: "verified" });
});

test("a theme publish makes every answer due again, once per event", async (t) => {
  let total = 1;
  const f = await direct(t, {
    env: { STOREFRONT_CHECK_BATCH: "5" },
    answer: () => ({ total, visible: total }),
  });
  await f.item.tick(f.ctx());
  assert.equal(f.calls.length, 2);
  const publish = f.item.webhooks["themes/publish"];
  const due = () =>
    f.d.one("select count(*) n from storefront_check_results where due=0").n;
  // An unpublished theme changes nothing on the live storefront.
  publish(f.ctx(), { id: 9, role: "unpublished" }, { eventId: "e0" });
  assert.equal(due(), 0);
  publish(f.ctx(), { id: 12, role: "main" }, { eventId: "e1" });
  assert.equal(due(), 2);
  const view = f.item.load(f.ctx());
  assert.equal(view.waiting, 2);
  assert.ok(view.published);
  // The new theme has no block. The receipts written seconds ago describe
  // the old theme, so the inspector is asked again straight away.
  total = 0;
  await later();
  await f.item.tick(f.ctx());
  assert.equal(f.calls.length, 4);
  assert.equal(due(), 0);
  assert.deepEqual(f.results(), { 10: "missing", 11: "missing" });
  const after = f.item.load(f.ctx());
  assert.deepEqual([after.passing, after.waiting], [0, 0]);
  assert.equal(after.problems.length, 2);
  // Shopify delivers the same event again: no second round.
  publish(f.ctx(), { id: 12, role: "main" }, { eventId: "e1" });
  assert.equal(due(), 0);
  publish(f.ctx(), { id: 12, role: "main" }, { eventId: "e2" });
  assert.equal(due(), 2);
});

test("a merchant's own receipt from before a theme publish is not reused", async (t) => {
  let total = 1;
  const f = await direct(t, {
    rows: [variant(10)],
    answer: () => ({ total, visible: total }),
  });
  const run = () =>
    f.item.actions.storefrontCheckRun.handler(
      f.ctx({ body: { action: "storefrontCheckRun", id: "10" } }),
    );
  assert.equal((await run()).outcome, "verified");
  assert.equal(f.calls.length, 1);
  f.item.webhooks["themes/publish"](f.ctx(), { role: "main" }, {});
  total = 0;
  await f.item.tick(f.ctx());
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.results(), { 10: "missing" });
  // The same holds for the action: a passing receipt is only kept when it
  // was written on the theme that is live now.
  f.item.webhooks["themes/publish"](f.ctx(), { role: "main" }, {});
  total = 1;
  assert.equal((await run()).outcome, "verified");
  assert.equal(f.calls.length, 3);
});

test("an answer that was in flight during a theme publish stays due", async (t) => {
  const f = await direct(t, { rows: [variant(10)] });
  let item;
  // The webhook does not hold the shop's lock, so it can land mid-inspection.
  const verify = async () => {
    item.webhooks["themes/publish"](f.ctx(), { role: "main" }, {});
    return { outcome: "verified", theme: "12", template: "product.summer" };
  };
  item = storefrontCheck({ verify });
  await item.tick(f.ctx());
  const row = f.d.one("select outcome,due from storefront_check_results");
  assert.deepEqual({ ...row }, { outcome: "verified", due: 0 });
  const view = item.load(f.ctx());
  assert.ok(view.published, "the publish time survives the pass");
  assert.equal(view.waiting, 1);
});

test("check again asks the inspector again after a failed check", async (t) => {
  let total = 0;
  const f = await direct(t, {
    rows: [variant(10)],
    answer: () => ({ total, visible: total }),
  });
  await f.item.tick(f.ctx());
  assert.deepEqual(f.results(), { 10: "missing" });
  assert.equal(f.calls.length, 1);
  const run = () =>
    f.item.actions.storefrontCheckRun.handler(
      f.ctx({ body: { action: "storefrontCheckRun", id: "10" } }),
    );
  // Still broken: a real answer, and the theme editor link stays.
  const still = await run();
  assert.equal(f.calls.length, 2);
  assert.equal(still.outcome, "missing");
  assert.match(still.editor, /addAppBlockId/);
  // The merchant adds the block and presses the button at once.
  total = 1;
  const fixed = await run();
  assert.equal(f.calls.length, 3);
  assert.equal(fixed.ok, true);
  assert.equal(fixed.outcome, "verified");
  assert.deepEqual(f.results(), { 10: "verified" });
  assert.equal(f.item.load(f.ctx()).problems.length, 0);
  // A passing receipt is proof someone may depend on: it is read, not redone.
  assert.equal((await run()).outcome, "verified");
  assert.equal(f.calls.length, 3);
});

test("a reused failing receipt keeps the theme editor link", async (t) => {
  const f = await direct(t, {
    rows: [variant(10)],
    answer: () => ({ total: 0, visible: 0 }),
  });
  await f.item.tick(f.ctx());
  const link = f.item.load(f.ctx()).problems[0].editor;
  assert.match(link, /addAppBlockId/);
  f.item.actions.storefrontCheckRun.handler(
    f.ctx({ body: { action: "storefrontCheckRun" } }),
  );
  await f.item.tick(f.ctx());
  assert.equal(f.calls.length, 1);
  assert.equal(f.item.load(f.ctx()).problems[0].editor, link);
});

test("the editor link is withheld once its check is stale", async (t) => {
  const f = await direct(t, {
    rows: [variant(10)],
    answer: () => ({ total: 0, visible: 0 }),
  });
  await f.item.tick(f.ctx());
  assert.ok(f.item.load(f.ctx()).problems[0].editor);
  f.item.webhooks["themes/publish"](f.ctx(), { role: "main" }, {});
  assert.equal(f.item.load(f.ctx()).problems[0].editor, null);
});

test("retention and erasure remove stored answers, with the flag off too", async (t) => {
  const f = await direct(t, { env: { STOREFRONT_CHECK_BATCH: "5" } });
  await f.item.tick(f.ctx());
  f.d.run("insert into storefront_check_events values(?,?,?)", shop, "old", 1);
  f.d.run(
    "insert into storefront_check_events values(?,?,?)",
    shop,
    "new",
    Date.now(),
  );
  f.d.run(
    "update storefront_check_results set checked=? where id='10'",
    Date.now() - 31 * day,
  );
  assert.notEqual(f.item.expire(f.ctx({ env: {} })), true);
  assert.deepEqual(f.results(), { 11: "verified" });
  assert.deepEqual(
    f.d.all("select event from storefront_check_events").map((r) => r.event),
    ["new"],
  );
  // expire is idempotent.
  f.item.expire(f.ctx({ env: {} }));
  assert.deepEqual(f.results(), { 11: "verified" });

  f.item.erase.shop(f.ctx());
  for (const table of ["results", "state", "events"])
    assert.equal(
      f.d.one("select count(*) n from storefront_check_" + table).n,
      0,
    );
  // Uninstall removes the stores row and the tables cascade.
  await f.item.tick(f.ctx());
  f.d.run("delete from stores where shop=?", shop);
  assert.equal(f.d.one("select count(*) n from storefront_check_results").n, 0);
});

test("stores no buyer data and logs nothing", async (t) => {
  const lines = [];
  for (const level of ["log", "info", "warn", "error"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
  const f = await direct(t, { answer: () => ({ visible: 0 }) });
  await f.item.tick(f.ctx());
  assert.deepEqual(lines, []);
  assert.deepEqual(
    f.d.all("pragma table_info(storefront_check_results)").map((c) => c.name),
    [
      "shop",
      "id",
      "kind",
      "outcome",
      "theme",
      "template",
      "editor",
      "checked",
      "due",
    ],
  );
});

// The built application: sessions, roles, the flag, signed webhooks, worker.
async function fixture(t, { flag = "1", answer } = {}) {
  const probe = inspector(answer);
  const features = (await loadFeatures(new URL("..", import.meta.url)))
    .filter(({ name }) => name === "storefront-check")
    .map((entry) => ({
      ...entry,
      feature: storefrontCheck({ transport: probe.transport }),
    }));
  const env = {
    ...baseEnv,
    DB_PATH: ":memory:",
    ACCEPTANCE_MODE: "test",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_STOREFRONT_CHECK: flag,
  };
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  const owner = {
    id: "1",
    email: "owner@example.test",
    account_owner: true,
    email_verified: true,
  };
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (token === "forged") throw Error("Invalid signature");
        return {
          sub: token === "owner" ? "1" : "2",
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          exp: Math.ceil(Date.now() / 1000) + 300,
          aud: baseEnv.SHOPIFY_API_KEY,
        };
      },
    },
    auth: {
      tokenExchange: async ({ sessionToken }) => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online-secret",
          onlineAccessInfo: {
            associated_user: sessionToken === "owner" ? owner : { id: "2" },
            associated_user_scope:
              sessionToken === "viewer"
                ? "read_inventory,read_products,read_purchase_options"
                : "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest: r }) => ({
        valid: r.get("x-fixture") === "signed",
      }),
    },
    utils: {
      validateHmac: async (query) => query.get("signature") === "good",
    },
  };
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  // Shopify only. The inspector is reached through the injected transport.
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query } = JSON.parse(body);
    if (/webhookSubscriptions/.test(query))
      return Response.json({
        data: {
          webhookSubscriptions: {
            nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
          },
        },
      });
    if (/accessScopes/.test(query))
      return Response.json({
        data: { currentAppInstallation: { accessScopes: [] } },
      });
    if (/productVariants/.test(query))
      return Response.json({
        data: {
          shop: { currencyCode: "USD" },
          productVariants: {
            nodes: catalogRows(),
            pageInfo: { hasNextPage: false },
          },
        },
      });
    throw Error("Unexpected Shopify request");
  };
  const { app, d, work } = build(env, () => api, { features });
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    v.seal(shop, {
      accessToken: "offline-secret",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  signingGate(env, d, v)
    .forShop(shop)
    .handle(shop, { owner }, "agreementStart", {
      authorized: true,
      reviewedShop: shop,
      revision: acceptanceReview(true).revision,
    });
  const admin = (body, token = "owner") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  const hook = (topic, payload, { signed = true, event = "event-1" } = {}) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", event)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "invalid")
      .send(payload);
  return { ...probe, app, d, work, admin, hook };
}
// An answer started in the same millisecond as a publish is treated as stale.
const later = () => new Promise((resolve) => setTimeout(resolve, 5));
function silence(t) {
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, () => {});
}

test("the worker runs the check and the dashboard load reports it", async (t) => {
  silence(t);
  const f = await fixture(t, { answer: () => ({ total: 0, visible: 0 }) });
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.deepEqual(
    f.calls.map((c) => c.body.variant),
    ["10", "11"],
  );
  const { body } = await f.admin({ action: "load" }).expect(200);
  const view = body.features["storefront-check"];
  assert.equal(view.total, 2);
  assert.equal(view.problems.length, 2);
  assert.equal(view.problems[0].outcome, "missing");
  assert.equal(view.canEdit, true);
  await request(f.app).get("/health").expect(200);
  // A viewer sees the results but is not offered the action.
  const viewer = await f.admin({ action: "load" }, "viewer").expect(200);
  assert.equal(viewer.body.features["storefront-check"].canEdit, false);
  assert.equal(viewer.body.features["storefront-check"].problems.length, 2);
});

test("the run action is authorized from the session and validates its body", async (t) => {
  silence(t);
  const f = await fixture(t);
  await f.work();
  const run = { action: "storefrontCheckRun" };
  await f.admin(run, null).expect(401);
  await f.admin(run, "forged").expect(401);
  await f.admin(run, "viewer").expect(403).expect({ error: "staff_access" });
  await f.admin({ ...run, id: "10; drop" }).expect(400);
  await f.admin({ ...run, shop: "other.myshopify.com" }).expect(400);
  const before = f.calls.length;
  // An ordinary refusal is a 200 object, so the panel can explain it.
  await f
    .admin({ ...run, id: "20" })
    .expect(200, { ok: false, reason: "not_tracked" });
  await f.admin({ ...run, id: "999" }).expect(200, {
    ok: false,
    reason: "not_tracked",
  });
  assert.equal(f.calls.length, before);
  f.d.run("update placement_checks set checked=checked-700000");
  const { body } = await f.admin({ ...run, id: "10" }).expect(200);
  assert.equal(body.ok, true);
  assert.equal(body.outcome, "verified");
  assert.match(
    body.editor,
    /^https:\/\/admin\.shopify\.com\/store\/themelizard\//,
  );
  assert.equal(f.calls.length, before + 1);
  const all = await f.admin(run).expect(200);
  assert.equal(all.body.ok, true);
  assert.equal(all.body.queued, 2);
});

test("the run action reports an unavailable inspector without failing", async (t) => {
  silence(t);
  const f = await fixture(t, { answer: () => "down" });
  await f.work();
  await f
    .admin({ action: "storefrontCheckRun", id: "10" })
    .expect(200, { ok: false, reason: "unavailable" });
});

test("themes/publish must be signed and queues a new round", async (t) => {
  silence(t);
  const f = await fixture(t);
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.equal(f.calls.length, 2);
  const due = () =>
    f.d.one("select count(*) n from storefront_check_results where due=0").n;
  await f
    .hook("themes/publish", { id: 12, role: "main" }, { signed: false })
    .expect(401);
  assert.equal(due(), 0);
  await f.hook("themes/publish", { id: 12, role: "main" }).expect(200);
  assert.equal(due(), 2);
  await later();
  for (let pass = 0; pass < 3; pass++) await f.work();
  assert.equal(f.calls.length, 4);
  // A redelivery of the same event is ignored.
  await f.hook("themes/publish", { id: 12, role: "main" }).expect(200);
  assert.equal(due(), 0);
});

test("with the flag off the feature is inert", async (t) => {
  silence(t);
  const f = await fixture(t, { flag: "0" });
  f.d.run(
    "insert into storefront_check_results values(?,?,?,?,?,?,?,?,?)",
    shop,
    "10",
    "alert",
    "missing",
    "12",
    "product",
    null,
    Date.now() - 40 * day,
    0,
  );
  await f.admin({ action: "storefrontCheckRun" }).expect(400);
  await f.hook("themes/publish", { id: 12, role: "main" }).expect(400);
  await f.work();
  assert.equal(f.calls.length, 0);
  const { body } = await f.admin({ action: "load" }).expect(200);
  assert.equal(body.features, undefined);
  const page = await request(f.app)
    .get("/?shop=" + shop)
    .expect(200);
  assert.ok(!page.text.includes("storefrontCheckPanel"));
  // Retention still runs, so old answers do not outlive the feature.
  assert.equal(f.d.one("select count(*) n from storefront_check_results").n, 0);
});

test("the default export follows the feature contract", () => {
  assert.equal(feature.name, "storefront-check");
  assert.equal(feature.flag, "FEATURE_STOREFRONT_CHECK");
});

// The panel renderer, in each language, with every outcome.
function panel(t, lang) {
  const w = new JSDOM(
    `<html lang="${lang}"><body><div id="cards"></div>${panelSource}</body></html>`,
    { runScripts: "outside-only" },
  ).window;
  t.after(() => w.close());
  w.eval(w.document.querySelector("script").textContent);
  return w;
}
const outcomeNames = [
  "missing",
  "hidden",
  "duplicate",
  "disconnected",
  "wrong_target",
  "ineligible",
];
const sample = (extra = {}) => ({
  total: 7,
  checked: 7,
  passing: 1,
  waiting: 0,
  problems: outcomeNames.map((outcome, index) => ({
    id: String(index + 1),
    title: "Tee <b>" + index,
    kind: index % 2 ? "alert" : "offer",
    outcome,
    template: "product.summer",
    editor:
      outcome === "missing"
        ? "https://admin.shopify.com/store/demo/themes/12/editor?template=product.summer&addAppBlockId=k/preorder&target=mainSection"
        : outcome === "hidden"
          ? "javascript:alert(1)"
          : null,
    checked: 1,
  })),
  more: 0,
  lastRun: 5,
  published: null,
  paused: null,
  canEdit: true,
  ...extra,
});

test("the panel explains every outcome in English, French and Spanish", (t) => {
  const seen = new Set();
  for (const lang of ["en", "fr-CA", "es", "de"]) {
    const w = panel(t, lang);
    const doc = w.document;
    w.psFeatures["storefront-check"](
      doc.getElementById("cards"),
      sample(),
      {},
      async () => ({}),
      async () => {},
    );
    const section = doc.getElementById("storefrontCheckPanel");
    assert.equal(section.hidden, false);
    const items = [...doc.querySelectorAll("#storefrontCheckList li")];
    assert.equal(items.length, outcomeNames.length);
    for (const item of items) {
      const text = item.querySelector("p").textContent;
      assert.ok(text.length > 60, text);
      assert.doesNotMatch(text, /\{|\bundefined\b/);
      assert.equal(item.querySelector("b"), null, "titles are text");
      assert.equal(item.querySelectorAll("button").length, 1);
    }
    // Only a Shopify admin address becomes a link.
    const links = [...doc.querySelectorAll("#storefrontCheckList a")];
    assert.equal(links.length, 1);
    assert.match(links[0].href, /^https:\/\/admin\.shopify\.com\/store\//);
    assert.equal(links[0].target, "_top");
    assert.match(items[0].textContent, /product\.summer/);
    seen.add(doc.getElementById("storefrontCheckTitle").textContent);
    assert.match(
      doc.getElementById("storefrontCheckSummary").textContent,
      /1.*7/,
    );
  }
  // en, fr and es differ. An unsupported language falls back to English.
  assert.equal(seen.size, 3);
});

test("the panel hides controls from staff who cannot run the check and states an outage plainly", (t) => {
  const w = panel(t, "en");
  const doc = w.document;
  const draw = (view) =>
    w.psFeatures["storefront-check"](
      doc.getElementById("cards"),
      view,
      {},
      async () => ({}),
      async () => {},
    );
  draw(sample({ canEdit: false, paused: { since: 1 } }));
  assert.equal(doc.querySelectorAll("#storefrontCheckList button").length, 0);
  assert.equal(doc.getElementById("storefrontCheckAll").hidden, true);
  assert.match(
    doc.getElementById("storefrontCheckNotice").textContent,
    /nothing for you to do/,
  );
  draw({ failed: true });
  assert.equal(doc.getElementById("storefrontCheckPanel").hidden, true);
  draw(sample({ total: 0, passing: 0, problems: [] }));
  assert.match(
    doc.getElementById("storefrontCheckSummary").textContent,
    /No active preorders/,
  );
  // Safe to call repeatedly: the list is rebuilt, never appended to.
  draw(sample());
  draw(sample());
  assert.equal(
    doc.querySelectorAll("#storefrontCheckList li").length,
    outcomeNames.length,
  );
});

test("the panel runs a check through the shell helpers and reports the answer", async (t) => {
  const w = panel(t, "en");
  const doc = w.document;
  const sent = [];
  let reloads = 0;
  const draw = (reply) =>
    w.psFeatures["storefront-check"](
      doc.getElementById("cards"),
      sample(),
      {},
      async (body) => {
        sent.push(body);
        if (reply instanceof Error) throw reply;
        return reply;
      },
      async () => {
        reloads++;
      },
    );
  const status = () => doc.getElementById("storefrontCheckStatus").textContent;
  const click = async (selector) => {
    doc.querySelector(selector).click();
    await new Promise((resolve) => setTimeout(resolve, 5));
  };
  draw({ ok: true, outcome: "verified" });
  await click("#storefrontCheckList button");
  assert.deepEqual({ ...sent[0] }, { action: "storefrontCheckRun", id: "1" });
  assert.match(status(), /Fixed/);
  assert.equal(reloads, 1);
  draw({ ok: true, outcome: "missing" });
  await click("#storefrontCheckList button");
  assert.match(status(), /Still not working/);
  draw({ ok: false, reason: "unavailable" });
  await click("#storefrontCheckList button");
  assert.match(status(), /not available right now/);
  draw(Error("rejected"));
  await click("#storefrontCheckAll");
  assert.deepEqual({ ...sent.at(-1) }, { action: "storefrontCheckRun" });
  assert.match(status(), /Could not start/);
});
