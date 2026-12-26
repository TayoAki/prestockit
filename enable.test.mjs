// Workstream ENABLE: each finished feature behind an environment flag must
// work for any production shop when its flag is "1", and stay unreachable
// when the flag is unset. Nothing here reaches the network: Shopify, the
// Partner API and the mail provider are replaced by local stand-ins.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { build } from "./server.js";
import { vault } from "./db.js";
import { signingGate, acceptanceReview } from "./agreement.js";
import { orderTagQueries } from "./order-tags.js";
import { readFileSync } from "node:fs";
import { requireChannelReview } from "./campaigns.js";

// Deliberately not the pilot shop.
const shop = "any-merchant.myshopify.com",
  other = "second-merchant.myshopify.com";
const gid = (n) => "gid://shopify/Order/" + n;
const owner = {
  id: "1",
  email: "owner@example.test",
  account_owner: true,
  email_verified: true,
};

// "live": production with in-app terms acceptance, the configuration an App
// Store install uses. "open": a deployment with no agreement gate at all.
function fixture(t, mode, flags = {}) {
  const live = mode === "live";
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    ...(live
      ? {
          NODE_ENV: "production",
          APP_URL: "https://app.example.test",
          BETA_PLAN: "free",
          RESEND_API_KEY: "synthetic",
          MAIL_FROM: "from@example.test",
          PARTNER_TOKEN: "synthetic",
          PARTNER_ID: "1",
          APP_ID: "2",
          APP_HANDLE: "prestockit",
          ACCEPTANCE_MODE: "live",
          APPROVED_AGREEMENT_SHA256: acceptanceReview().revision,
          // Production refuses to start without the buyer's own
          // cancellation link (server.js build()).
          FEATURE_CANCELLATION: "1",
          FEATURE_ORDER_MAIL: "1",
        }
      : { NODE_ENV: "test", APP_URL: "https://test.invalid" }),
    ...flags,
  };
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  const tenant = (token) => (token?.startsWith("other") ? other : shop);
  const api = {
    session: {
      decodeSessionToken: async (token) => ({
        sub: token.endsWith("staff") ? "2" : "1",
        dest: "https://" + tenant(token),
        iss: "https://" + tenant(token) + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async ({ sessionToken }) => ({
        session: {
          shop: tenant(sessionToken),
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user: sessionToken.endsWith("staff")
              ? { id: "2" }
              : owner,
            associated_user_scope:
              "read_inventory,write_products,write_purchase_options,write_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest: r }) => ({
        valid: r.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  const { app, d, work } = build(env, () => api, { features: [] });
  const since = Date.now() - 100000;
  const writes = [];
  const unknown = [];
  let orderAt = since + 30000;
  const g = async (query, args, host) => {
    if (query === orderTagQueries.access)
      return {
        shop: { myshopifyDomain: host },
        currentAppInstallation: {
          id: "gid://shopify/AppInstallation/12",
          createdAt: new Date(since).toISOString(),
          accessScopes: [{ handle: "write_orders" }],
        },
      };
    if (query === orderTagQueries.order) {
      const at = new Date(orderAt).toISOString();
      return {
        order: {
          id: args.id,
          createdAt: at,
          updatedAt: at,
          // Production tags real orders. Every other environment tags tests.
          test: !live,
          cancelledAt: null,
          displayFinancialStatus: "PAID",
          tags: ["existing"],
          lineItems: {
            nodes: [
              {
                id: "gid://shopify/LineItem/4",
                currentQuantity: 1,
                sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/77" },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    }
    if (query === orderTagQueries.add) {
      writes.push(args);
      return {
        tagsAdd: {
          node: { id: args.id, tags: ["existing", "PreStockIt:PaidPreorder"] },
          userErrors: [],
        },
      };
    }
    if (/webhookSubscriptions/.test(query))
      return {
        webhookSubscriptions: {
          nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
        },
      };
    if (/accessScopes/.test(query))
      return {
        currentAppInstallation: { accessScopes: [{ handle: "write_orders" }] },
      };
    if (/productVariants/.test(query))
      return {
        productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
      };
    if (/\bshop\s*\{\s*id\s*\}/.test(query))
      return { shop: { id: "gid://shopify/Shop/9" } };
    unknown.push(query);
    return {};
  };
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  globalThis.fetch = async (url, { body }) => {
    const { hostname } = new URL(url);
    const { query, variables } = JSON.parse(body);
    if (hostname === "partners.shopify.com")
      return Response.json({
        data: {
          activeSubscription: {
            cancelAtEndOfCycle: false,
            currentBillingCycle: null,
            shop: { id: "gid://shopify/Shop/9", myshopifyDomain: shop },
            items: [
              {
                handle: "free",
                price: { active: true, currency: "USD", amount: "0" },
              },
            ],
          },
        },
      });
    assert.ok([shop, other].includes(hostname), "no outside request");
    return Response.json({ data: await g(query, variables, hostname) });
  };
  for (const s of [shop, other]) {
    d.run(
      "insert into stores(shop,dirty,token) values(?,0,?)",
      s,
      v.seal(s, {
        accessToken: "offline",
        refreshToken: "refresh",
        expires: Date.now() + 86400000,
      }),
    );
    d.run("update installations set installed=? where shop=?", since, s);
  }
  d.run("insert into plans values(?,?)", shop, "77");
  const accept = (s = shop) => {
    if (!live) return;
    const gate = signingGate(env, d, v);
    gate.forShop(s).handle(s, { owner }, "agreementStart", {
      authorized: true,
      reviewedShop: s,
      revision: acceptanceReview().revision,
    });
    assert.ok(gate.accepted(s));
  };
  const admin = (body, token = "owner") =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + token)
      .send(body);
  const proxy = (path, body, s = shop, signature = "good") =>
    request(app)
      .post("/proxy/" + path)
      .query({ shop: s, signature })
      .send(body);
  const hook = (id, s = shop) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", s)
      .set("X-Shopify-Topic", "orders/paid")
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", "signed")
      .send({ admin_graphql_api_id: gid(id) });
  return {
    env,
    d,
    v,
    work,
    admin,
    proxy,
    hook,
    accept,
    writes,
    unknown,
    live,
    placeOrder: () => (orderAt = Date.now()),
  };
}
const modes = ["live", "open"];
const label = (mode) =>
  mode === "live"
    ? "production with in-app terms"
    : "a deployment with no agreement gate";

test("ENABLE row 55: REQUESTED_UNITS=1 lets any production shop collect the quantity wanted", async (t) => {
  const seed = (d) => {
    for (const s of [shop, other])
      d.run(
        "insert into items(shop,id,product_gid,title,stock,url) values(?,'10','gid://shopify/Product/22','Test',0,'https://example.test/item')",
        s,
      );
  };
  const units = (d) =>
    d.all("select units from alert_quantities").map((r) => r.units);
  const body = (requestedUnits) => ({
    id: "10",
    version: 2,
    email: "shopper@example.test",
    requestedUnits,
  });
  // On for every shop.
  const on = fixture(t, "live", { REQUESTED_UNITS: "1" });
  seed(on.d);
  // The storefront never bypasses the merchant terms.
  await on.proxy("status", { id: "10", version: 2 }).expect(200, {});
  await on.proxy("subscribe", body(3)).expect(403);
  // The owner's own switch does not bypass them either.
  await on
    .admin({ action: "requestedUnits", enabled: true })
    .expect(403, { error: "agreement_required" });
  on.accept(shop);
  on.accept(other);
  // The flag makes the option available. Each shop's owner switches it on:
  // until then the server offers and accepts no quantity for that shop,
  // whatever its theme block shows.
  for (const s of [shop, other]) {
    const status = await on
      .proxy("status", { id: "10", version: 2 }, s)
      .expect(200);
    assert.equal(status.body.requestedUnits, undefined);
    await on.proxy("subscribe", body(3), s).expect(400);
  }
  assert.equal(on.d.one("select count(*) n from alerts").n, 0);
  const choose = (enabled, token = "owner") =>
    on.admin({ action: "requestedUnits", enabled }, token);
  // Only the owner, only a boolean, and never through the scoped endpoint.
  await choose(true, "staff").expect(403, { error: "staff_access" });
  await choose("yes").expect(400);
  await on
    .admin({ action: "requestedUnits", enabled: true, shop: other })
    .expect(400);
  assert.equal(on.d.one("select count(*) n from requested_units_shops").n, 0);
  await choose(true).expect(200, { requestedUnits: { enabled: true } });
  await choose(true).expect(200, { requestedUnits: { enabled: true } });
  // One shop's choice is not another's.
  assert.equal(
    (await on.proxy("status", { id: "10", version: 2 }, other)).body
      .requestedUnits,
    undefined,
  );
  await on.proxy("subscribe", body(7), other).expect(400);
  await choose(true, "other-owner").expect(200);
  for (const s of [shop, other]) {
    const status = await on
      .proxy("status", { id: "10", version: 2 }, s)
      .expect(200);
    assert.equal(status.body.requestedUnits, true);
  }
  // The legacy widget contract never sees the field.
  assert.equal(
    (await on.proxy("status", { id: "10", version: 1 })).body.requestedUnits,
    undefined,
  );
  await on.proxy("subscribe", body(3), shop, "forged").expect(401);
  for (const bad of [0, 11, 1.5, "2", null])
    await on.proxy("subscribe", body(bad)).expect(400);
  await on.proxy("subscribe", { ...body(2), version: 1 }).expect(400);
  assert.deepEqual(units(on.d), []);
  await on.proxy("subscribe", body(3)).expect(202);
  await on.proxy("subscribe", body(7), other).expect(202);
  // A repeated signup keeps the first answer instead of adding a second.
  await on.proxy("subscribe", body(5)).expect(202);
  assert.deepEqual(units(on.d).sort(), [3, 7]);
  assert.equal(on.d.one("select count(*) n from alerts").n, 2);
  // Switching it off stops new quantities at once and keeps the answers
  // already given. The signup itself still works without a quantity.
  await choose(false).expect(200, { requestedUnits: { enabled: false } });
  assert.equal(
    (await on.proxy("status", { id: "10", version: 2 })).body.requestedUnits,
    undefined,
  );
  await on
    .proxy("subscribe", { ...body(4), email: "second@example.test" })
    .expect(400);
  assert.deepEqual(units(on.d).sort(), [3, 7]);
  assert.equal(
    (await on.proxy("status", { id: "10", version: 2 }, other)).body
      .requestedUnits,
    true,
  );

  // Off by default, in production as everywhere else.
  const off = fixture(t, "live");
  seed(off.d);
  off.accept(shop);
  assert.equal(
    (await off.proxy("status", { id: "10", version: 2 }).expect(200)).body
      .requestedUnits,
    undefined,
  );
  await off.proxy("subscribe", body(3)).expect(400);
  assert.equal(off.d.one("select count(*) n from alerts").n, 0);
  // Without the flag the switch does not exist, and a stored choice from
  // an earlier run changes nothing.
  await off.admin({ action: "requestedUnits", enabled: true }).expect(400);
  off.d.run(
    "insert into requested_units_shops(shop,changed) values(?,0)",
    shop,
  );
  await off.proxy("subscribe", body(3)).expect(400);
  for (const value of ["0", "true", ""]) {
    const x = fixture(t, "live", { REQUESTED_UNITS: value });
    seed(x.d);
    x.accept(shop);
    await x.proxy("subscribe", body(3)).expect(400);
  }

  // A staged rollout can still name one shop, now in production too. The
  // operator's choice needs no dashboard switch.
  const one = fixture(t, "live", { REQUESTED_UNITS_SHOP: other });
  seed(one.d);
  one.accept(shop);
  one.accept(other);
  await one.proxy("subscribe", body(3)).expect(400);
  await one.proxy("subscribe", body(4), other).expect(202);
  assert.deepEqual(units(one.d), [4]);
});

for (const mode of modes)
  test(
    "ENABLE row 9: LAUNCH_SCHEDULER=1 reaches the timed launch in " +
      label(mode),
    async (t) => {
      const cancel = { action: "launch", mode: "cancel", id: "10" };
      const off = fixture(t, mode);
      off.accept();
      await off.admin({ ...cancel, run: randomUUID() }).expect(404);

      const { admin, accept, d, work, live } = fixture(t, mode, {
        LAUNCH_SCHEDULER: "1",
      });
      if (live)
        await admin({ ...cancel, run: randomUUID() }).expect(403, {
          error: "agreement_required",
        });
      accept();
      // Only the verified owner of the session's own shop reaches it.
      await admin({ ...cancel, run: randomUUID() }, "staff").expect(404);
      await admin({ ...cancel, run: "not-a-run" }).expect(400);
      // An unknown run is refused by the scheduler itself, not hidden.
      await admin({ ...cancel, run: randomUUID() }).expect(409, {
        error: "draft_conflict",
      });
      // A queued launch survives the worker and can be cancelled once.
      const run = randomUUID();
      d.run("pragma foreign_keys=off");
      d.run(
        `insert into launches(shop,id,run,revision,starts,zone,eta,confirmed,authorization,actor,state)
         values(?,'10',?,1,?,'UTC','2099-01-01',0,'a','b','queued')`,
        shop,
        run,
        Date.now() + 3600000,
      );
      d.run("pragma foreign_keys=on");
      await work();
      assert.deepEqual(
        { ...d.one("select state,reason from launches where run=?", run) },
        { state: "queued", reason: null },
      );
      // Another shop's session cannot cancel it.
      accept(other);
      await admin({ ...cancel, run }, "other").expect(409);
      await admin({ ...cancel, run }).expect(200, { cancelled: true });
      await admin({ ...cancel, run }).expect(409);
    },
  );

test("ENABLE row 9: switching LAUNCH_SCHEDULER off skips queued launches instead of running them", async (t) => {
  const { d, work } = fixture(t, "open");
  const run = randomUUID();
  d.run("pragma foreign_keys=off");
  d.run(
    `insert into launches(shop,id,run,revision,starts,zone,eta,confirmed,authorization,actor,state)
     values(?,'10',?,1,?,'UTC','2099-01-01',0,'a','b','queued')`,
    shop,
    run,
    Date.now() - 1000,
  );
  d.run("pragma foreign_keys=on");
  await work();
  assert.deepEqual(
    { ...d.one("select state,reason from launches where run=?", run) },
    { state: "skipped", reason: "disabled" },
  );
});

// Row 9. Without the channels feature, scheduling (like ordinary publishing)
// needs a review that only the operator can record in PILOT_CHANNEL_REVIEWS.
// With FEATURE_CHANNELS=1 the merchant's own channel check replaces it for
// the timed launch only. This test pins both halves and what docs/flags.md
// says about them. The self-serve launch itself (scheduling with no operator
// review, the launch-time re-check and the hold) runs in launches.test.mjs,
// tests named "row 9".
test("ENABLE row 9: a timed launch is self-serve only with the channels feature, and docs/flags.md says so", () => {
  const item = { id: "10", product_gid: "gid://shopify/Product/21" };
  const starts = Date.now() + 3600000;
  for (const NODE_ENV of ["production", "staging"])
    for (const reviews of [undefined, "[]"])
      assert.throws(
        () =>
          requireChannelReview(
            null,
            shop,
            item,
            { NODE_ENV, LAUNCH_SCHEDULER: "1", PILOT_CHANNEL_REVIEWS: reviews },
            null,
            starts,
          ),
        /channel_review_required/,
        NODE_ENV + " " + reviews,
      );
  // The scheduler really goes through that check before it queues a launch,
  // unless the channels feature is on: then it asks for the merchant's check.
  const scheduler = readFileSync(
    new URL("./launches.js", import.meta.url),
    "utf8",
  );
  assert.match(
    scheduler,
    /if \(selfServe\(env\)\) \{[^}]*clearanceState\(d, shop, r\.id, now\)\.ok\) deny\("channels_check_required"\);\s*\} else requireChannelReview\(d, shop, r, env, null, x\.start\);/,
  );
  assert.match(
    scheduler,
    /const selfServe = \(env\) => env\.FEATURE_CHANNELS === "1";/,
  );
  // An ordinary publication never passes a merchant check in its place.
  assert.match(
    readFileSync(new URL("./campaigns.js", import.meta.url), "utf8"),
    /if \(launchRun && channelGate\) channelGate\(\);\s*else requireChannelReview\(d, shop, item, env, placement\);/,
  );
  assert.doesNotMatch(
    readFileSync(new URL("./server.js", import.meta.url), "utf8"),
    /channelGate/,
  );

  const docs = readFileSync(
    new URL("./docs/flags.md", import.meta.url),
    "utf8",
  );
  const cells = docs
    .split("\n")
    .find((line) => line.startsWith("| `LAUNCH_SCHEDULER`"))
    .split("|")
    .map((cell) => cell.trim());
  const [, , , depends, safe, recommended, before] = cells;
  assert.match(depends, /^`FEATURE_CHANNELS=1` for self-serve use/);
  assert.match(depends, /otherwise `PILOT_CHANNEL_REVIEWS`/);
  assert.match(safe, /^Self-serve only with `FEATURE_CHANNELS=1`/);
  assert.equal(recommended, "unset");
  assert.match(before, /verification\/channels\.md/);
  // Not in the recommended production set either.
  const block = docs.slice(docs.indexOf("## 6."));
  assert.doesNotMatch(block, /^LAUNCH_SCHEDULER=1$/m);
  assert.match(block, /^CAMPAIGN_TOOLS=1$/m);
  // The section no longer claims every flag works for any production shop.
  assert.doesNotMatch(docs, /Each one now works for any production shop/);
  assert.match(
    docs,
    /\*\*With `FEATURE_CHANNELS` unset it is not self-serve\*\*/,
  );
  assert.match(docs, /the launch is \*\*held\*\*/);
});

for (const mode of modes)
  test(
    "ENABLE: ORDER_TAGS=1 tags a paid preorder once in " + label(mode),
    async (t) => {
      const off = fixture(t, mode);
      off.accept();
      await off.admin({ action: "orderTags", mode: "status" }).expect(404);
      await off.hook(501).expect(400);

      const f = fixture(t, mode, { ORDER_TAGS: "1" });
      const tags = (m, details = {}, token) =>
        f.admin({ action: "orderTags", mode: m, ...details }, token);
      const queue = () =>
        f.d.all("select * from order_tag_inbox where shop=?", shop);
      if (f.live)
        await tags("status").expect(403, { error: "agreement_required" });
      f.accept();
      await tags("status", {}, "staff").expect(403, { error: "staff_access" });
      // No rule yet: a signed event is acknowledged and nothing is stored.
      await f.hook(501).expect(200);
      assert.equal(queue().length, 0);
      const { body: before } = await tags("status").expect(200);
      assert.equal(before.enabled, false);
      const args = { order: "123", revision: before.revision };
      const { body: preview } = await tags("preview", args).expect(200);
      assert.equal(preview.matched, 1, preview.reason);
      const { body: on } = await tags("enable", {
        ...args,
        proof: preview.proof,
      }).expect(200);
      assert.equal(on.enabled, true);
      assert.equal(f.writes.length, 0);
      f.placeOrder();
      await f.hook(501).expect(200);
      await f.hook(501).expect(200);
      assert.equal(queue().length, 1);
      // Neither the order ID nor any buyer detail is stored in the clear.
      assert.doesNotMatch(JSON.stringify(queue()), /gid:|@|Order\//);
      await f.work();
      assert.deepEqual(f.writes, [
        { id: gid(501), tags: ["PreStockIt:PaidPreorder"] },
      ]);
      // A redelivered event and another worker pass never repeat the write.
      await f.hook(501).expect(200);
      await f.work();
      await f.work();
      assert.equal(f.writes.length, 1);
      assert.equal(queue().length, 0);
      // The other shop has no rule, so its events are never queued.
      f.accept(other);
      await f.hook(777, other).expect(200);
      assert.equal(
        f.d.one("select count(*) n from order_tag_inbox").n,
        0,
        "no cross-shop tagging",
      );
    },
  );

test("ENABLE rows 9, 40, 67: flag-only tools answer any production shop and stay hidden without their flag", async (t) => {
  const cases = [
    // Selling-window cutoff and batch tools.
    ["CAMPAIGN_TOOLS", { action: "scheduleEnd" }],
    ["CAMPAIGN_TOOLS", { action: "batchDrafts" }],
    ["CAMPAIGN_TOOLS", { action: "draftHistory" }],
    ["CAMPAIGN_TOOLS", { action: "targetDrafts" }],
    ["DASHBOARD_TOOLS", { action: "workspace" }],
    ["INBOUND_PLANNING", { action: "inbound" }],
    ["INVENTORY_RULES", { action: "stockRules" }],
  ];
  const off = fixture(t, "live");
  off.accept();
  for (const [, body] of cases) await off.admin(body).expect(404);
  for (const flag of new Set(cases.map(([name]) => name))) {
    const on = fixture(t, "live", { [flag]: "1" });
    await on
      .admin(cases.find(([name]) => name === flag)[1])
      .expect(403, { error: "agreement_required" });
    on.accept();
    // A malformed request reaches the tool's own validation (the workspace
    // tool answers a malformed area with 403 invalid_area).
    for (const [name, body] of cases)
      await on
        .admin(body)
        .expect(name !== flag ? 404 : body.action === "workspace" ? 403 : 400);
  }

  // The selling-window cutoff end to end, on a shop that is not the pilot.
  const { admin, accept, d } = fixture(t, "live", { CAMPAIGN_TOOLS: "1" });
  accept();
  d.run(
    "insert into items(shop,id,product_gid,title,stock,plan,groupid,eta) values(?,'10','gid://shopify/Product/22','Test',0,'77','5','2099-01-01')",
    shop,
  );
  const end = Date.now() + 86400000;
  const cutoff = { action: "scheduleEnd", id: "10", plan: "77" };
  await admin({ ...cutoff, end, previousEnd: null }).expect(200);
  assert.equal(
    d.one("select ends from end_schedule where shop=?", shop).ends,
    end,
  );
  // A stale second submission is refused instead of overwriting.
  await admin({ ...cutoff, end: end + 1, previousEnd: null }).expect(409);
  // The other shop cannot touch it.
  accept(other);
  await admin({ ...cutoff, end: null, previousEnd: end }, "other").expect(409);
  assert.equal(d.one("select count(*) n from end_schedule").n, 1);

  // Stock rules load for the same shop with only their flag set.
  const rules = fixture(t, "live", { INVENTORY_RULES: "1" });
  rules.accept();
  await rules.admin({ action: "stockRules", mode: "load" }).expect(200);

  // The template editor: owner only, production, any shop.
  const template = {
    action: "mailTemplate",
    kind: "restock",
    mode: "load",
    locale: "en",
  };
  const mail = fixture(t, "live", { MAIL_TEMPLATES: "1" });
  mail.accept();
  await mail.admin(template, "staff").expect(403);
  const loaded = await mail.admin(template).expect(200);
  assert.equal(
    loaded.body.editor.configuration.design.subject,
    "Back in stock",
    "the editor receives a design to edit",
  );
  const noMail = fixture(t, "live");
  noMail.accept();
  const refused = await noMail.admin(template);
  assert.notEqual(refused.status, 200);
});
const everyFlag = {
  CAMPAIGN_TOOLS: "1",
  LAUNCH_SCHEDULER: "1",
  ENABLE_ORDER_EXPORTS: "1",
  MAIL_TEMPLATES: "1",
  ORDER_TAGS: "1",
  DASHBOARD_TOOLS: "1",
  INBOUND_PLANNING: "1",
  INVENTORY_RULES: "1",
  ENABLE_DEMAND_PLANNER: "1",
  REQUESTED_UNITS: "1",
};
const switches = (body) => ({
  launches: Array.isArray(body.launches),
  orderTags: Boolean(body.orderTags),
  campaignTools: body.campaignTools === true,
  stockRules: body.stockRules === true,
  inboundPlanning: body.inboundPlanning === true,
  mailTemplates: body.mailTemplates === true,
  preferences: body.preferences !== undefined,
  inventorySignal: body.inventorySignal !== undefined,
  canExportRegistrations: body.canExportRegistrations === true,
});
for (const mode of modes)
  test(
    "ENABLE rows 9, 37, 40, 67, 95: the dashboard offers every enabled tool to the owner in " +
      label(mode),
    async (t) => {
      const on = fixture(t, mode, everyFlag);
      on.accept();
      const { body } = await on.admin({ action: "load" }).expect(200);
      assert.equal(body.shop, shop);
      assert.deepEqual(
        switches(body),
        Object.fromEntries(Object.keys(switches({})).map((key) => [key, true])),
      );
      // Production tags real orders. Elsewhere the panel says tests only.
      assert.deepEqual(body.orderTags, { testsOnly: !on.live });
      // Staff who are not the owner never see the owner-only tools.
      const staff = (await on.admin({ action: "load" }, "staff").expect(200))
        .body;
      assert.deepEqual(
        [
          staff.launches,
          staff.orderTags,
          staff.mailTemplates,
          staff.inboundPlanning,
          staff.canExportRegistrations,
          staff.inventorySignal,
        ],
        [undefined, undefined, false, false, false, undefined],
      );
      // Every switch is off unless its flag is set.
      const off = fixture(t, mode);
      off.accept();
      const plain = (await off.admin({ action: "load" }).expect(200)).body;
      assert.deepEqual(
        switches(plain),
        Object.fromEntries(
          Object.keys(switches({})).map((key) => [key, false]),
        ),
      );
    },
  );

// The merchant documents, the dashboard guide, the help page and the theme
// text of this release promise the buyer's own cancellation link. Production
// must not run with the promise and without the link.
test("production does not start without buyer self-cancellation, and docs/flags.md says so", (t) => {
  for (const flags of [
    { FEATURE_CANCELLATION: undefined, FEATURE_ORDER_MAIL: undefined },
    { FEATURE_CANCELLATION: "1", FEATURE_ORDER_MAIL: undefined },
    { FEATURE_CANCELLATION: undefined, FEATURE_ORDER_MAIL: "1" },
    { FEATURE_CANCELLATION: "true", FEATURE_ORDER_MAIL: "1" },
  ])
    assert.throws(
      () => fixture(t, "live", flags),
      /Buyer self-cancellation is required: set FEATURE_CANCELLATION=1 and FEATURE_ORDER_MAIL=1/,
    );
  assert.ok(fixture(t, "live").d);
  // Outside production the flags stay optional.
  assert.ok(
    fixture(t, "open", {
      FEATURE_CANCELLATION: undefined,
      FEATURE_ORDER_MAIL: undefined,
    }).d,
  );
  const flagsDoc = readFileSync("docs/flags.md", "utf8").replace(/\s+/g, " ");
  for (const phrase of [
    "## 0. Required in production by this release",
    "`FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1`",
    "does not start",
    "`APPROVED_AGREEMENT_SHA256`",
    "every installed shop must accept the new documents",
  ])
    assert.ok(flagsDoc.includes(phrase), phrase);
});

test("production never runs without an agreement gate, which is what order tags and timed launches rely on", () => {
  // server.js binds order-tag and launch records to a fixed marker when no
  // gate exists, and its stand-in gate accepts every shop. That is safe only
  // because production cannot start without a real gate. If this ever stops
  // throwing, both would run for shops that accepted nothing.
  const production = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    NODE_ENV: "production",
    APP_URL: "https://app.example.test",
    BETA_PLAN: "free",
    RESEND_API_KEY: "synthetic",
    MAIL_FROM: "from@example.test",
    PARTNER_TOKEN: "synthetic",
    PARTNER_ID: "1",
    APP_ID: "2",
    APP_HANDLE: "prestockit",
    FEATURE_CANCELLATION: "1",
    FEATURE_ORDER_MAIL: "1",
    ORDER_TAGS: "1",
    LAUNCH_SCHEDULER: "1",
  };
  const start = (extra) => () => build({ ...production, ...extra }, () => ({}));
  assert.throws(start({}), /Configure approved merchant agreements/);
  assert.throws(
    start({ SIGNUDOC_SHOPS: "{}" }),
    /Configure approved merchant agreements/,
  );
  // With in-app acceptance configured it starts.
  assert.doesNotThrow(
    start({
      ACCEPTANCE_MODE: "live",
      APPROVED_AGREEMENT_SHA256: acceptanceReview().revision,
    }),
  );
});
