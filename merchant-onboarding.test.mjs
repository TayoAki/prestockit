import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { acceptanceReview } from "./agreement.js";
import { build } from "./server.js";
import request from "supertest";

const shop = "sample.myshopify.com";
const billing = {
  allowed: false,
  mode: "Free plan required",
  url: "https://admin.shopify.com/store/sample/charges/prestockit/pricing_plans",
};
const active = { ...billing, allowed: true, mode: "Free plan verified" };
const dashboard = {
  shop,
  items: [],
  stats: {},
  billing,
  canEdit: true,
  canManagePlan: true,
  themeEditorAccess: "owner",
};
const { bundle, revision } = acceptanceReview();
const agreement = { ...bundle, revision, shop, canSign: true, state: "ready" };
const acceptance = {
  ...bundle,
  revision,
  shop,
  completed: Date.parse("2026-01-07T00:00Z"),
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

async function mount(t, responses, suffix = "") {
  const w = new JSDOM(readFileSync("admin.html", "utf8"), {
    runScripts: "outside-only",
    url: "https://app.example.test/" + suffix,
  }).window;
  t.after(() => w.close());
  const calls = [];
  const timers = [];
  w.shopify = { idToken: async () => "fixture" };
  w.fetch = async (url, { body }) => {
    calls.push(JSON.parse(body));
    const next = responses.shift();
    if (next instanceof Error) throw next;
    if (next instanceof Response) return next;
    return Response.json(next);
  };
  w.setTimeout = (cb, ms) => {
    timers.push([cb, ms]);
    return timers.length;
  };
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  return { w, calls, timers, el: (id) => w.document.getElementById(id) };
}

test("PS-01-04 incomplete electronic documents cannot request authority or fall back to SignuDoc", async (t) => {
  for (const documents of [
    null,
    [],
    bundle.documents.slice(1),
    [...bundle.documents.slice(0, 2), ["Data Processing Agreement", []]],
  ]) {
    const { el } = await mount(t, [{ agreement: { ...agreement, documents } }]);
    assert.ok(
      el("invite").hidden &&
        el("agreementPDF").hidden &&
        el("authority").hidden,
    );
    assert.ok(!el("refreshAgreement").hidden && el("dashboard").hidden);
    assert.match(el("agreementError").textContent, /incomplete/i);
  }
});

test("PS-01-04 interrupted acceptance retries only a read and verifies the current receipt", async (t) => {
  const { calls, el } = await mount(t, [
    { agreement },
    new Error("Response lost"),
    { ...dashboard, acceptance },
    new Response(null, { status: 401 }),
  ]);
  el("authorized").click();
  el("invite").click();
  await tick();
  assert.ok(el("invite").disabled && el("authority").hidden);
  assert.ok(!el("authorized").checked && !el("refreshAgreement").hidden);
  el("refreshAgreement").click();
  await tick();
  assert.deepEqual(
    calls.map((c) => c.action),
    ["load", "agreementStart", "load"],
  );
  assert.equal(calls[1].reviewedShop, shop);
  assert.equal(el("receipt").querySelectorAll("details").length, 3);
  assert.match(el("receipt").textContent, /2026-01-07/);
  assert.ok(el("receipt").textContent.includes(agreement.version));
  assert.ok(!el("receipt").textContent.includes(revision));
  assert.equal(el("documents").textContent, "");
  await el("sync").onclick();
  assert.equal(el("receipt").textContent, "");
  assert.equal(el("progress").textContent, "");
  assert.match(el("notice").textContent, /Session expired/);
});

test("PS-01-04 failed consent never exposes the previous store after authentication changes", async (t) => {
  const { el } = await mount(t, [
    { ...dashboard, acceptance },
    Response.json({ error: "agreement_unavailable" }, { status: 503 }),
    { agreement: { ...agreement, canSign: false } },
  ]);
  await el("sync").onclick();
  assert.equal(el("receipt").textContent, "");
  assert.equal(el("billing").textContent, "");
  assert.ok(el("dashboard").hidden && el("invite").hidden);
  await el("refreshAgreement").onclick();
  assert.ok(el("dashboard").hidden && el("authority").hidden);
  assert.match(el("refreshAgreement").textContent, /acceptance/i);
});

test("PS-01-05 pricing redirects trigger one bounded verification and grant nothing by themselves", async (t) => {
  const { el, timers, calls } = await mount(
    t,
    [dashboard, { ...dashboard, billing: active }],
    "?plan_handle=free&charge_id=1",
  );
  assert.equal(el("billing").querySelector("a").href, billing.url);
  assert.equal(el("billing").querySelector("a").target, "_top");
  assert.doesNotMatch(el("progress").textContent, /✓ Plan/);
  assert.equal(timers.length, 1);
  await timers[0][0]();
  await tick();
  assert.deepEqual(calls, [{ action: "load" }, { action: "load" }]);
  assert.match(el("progress").textContent, /✓ Plan/);
  assert.equal(timers.length, 1);
});

test("PS-15-07 plan outage preserves help while an owner retries and sees the cancellation date", async (t) => {
  const ends = Date.parse("2099-01-01T00:00:00Z");
  const { el, calls } = await mount(t, [
    { ...dashboard, billing: { allowed: false, mode: "Billing unavailable." } },
    { ...dashboard, billing: { ...active, ending: true, ends } },
  ]);
  assert.equal(el("billing").querySelector("a"), null);
  assert.ok(!el("buyerHelp").hidden);
  el("billing").querySelector("button").click();
  await tick();
  assert.deepEqual(calls, [{ action: "load" }, { action: "load" }]);
  assert.match(el("billing").textContent, /2099-01-01/);
  assert.match(el("billing").textContent, /Reselect free plan/);
});

test("PS-01-05 staff cannot manage plans and unrelated store links never render", async (t) => {
  for (const payload of [
    { ...dashboard, canManagePlan: false, themeEditorAccess: "unverified" },
    {
      ...dashboard,
      billing: { ...billing, url: billing.url.replace("sample", "other") },
    },
    { ...dashboard, billing: { ...billing, url: "https://example.test" } },
  ]) {
    const { el } = await mount(t, [payload]);
    assert.equal(el("billing").querySelector("a"), null);
    assert.ok(!el("buyerHelp").hidden);
  }
});

test("PS-01-06 stale or unsafe product families cannot show setup as published", async (t) => {
  const now = Date.now();
  const item = {
    id: "1",
    product_gid: "gid://shopify/Product/1",
    title: "Sample",
    plan: "1",
    policy: "CONTINUE",
    url: "https://sample.myshopify.com/products/test",
    eta: "2099-01-01",
    draft: { name: "Sample", revision: 1, date: "2099-01-01" },
    placement: { checked: now, theme: "123", outcome: "verified" },
    owned: 1,
    planonly: 1,
    variant_count: 1,
    has_group: 1,
    stock: 0,
  };
  const fixture = {
    ...dashboard,
    catalogHealth: { state: "ready", completed: now },
    billing: active,
    items: [item],
  };
  const { el } = await mount(t, [
    fixture,
    { ...fixture, items: [{ ...item, variant_count: 2 }] },
    {
      ...fixture,
      catalogHealth: { ...fixture.catalogHealth, attempted: now + 1 },
    },
  ]);
  assert.match(el("progress").textContent, /✓ Published/);
  await el("sync").onclick();
  assert.doesNotMatch(el("progress").textContent, /✓ Published/);
  await el("sync").onclick();
  assert.doesNotMatch(el("progress").textContent, /✓ Catalog|✓ Published/);
});

test("PS-01-04/05 test-only two-store install, decision, approval, staff access and uninstall stay isolated", async (t) => {
  const other = "second.myshopify.com";
  const env = {
    NODE_ENV: "production",
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32, 3).toString("base64"),
    APP_URL: "https://example.test",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    BETA_PLAN: "free",
    APP_ID: "3",
    APP_HANDLE: "prestockit",
    PARTNER_ID: "4",
    PARTNER_TOKEN: "fixture",
    MAIL_FROM: "qa@example.test",
    RESEND_API_KEY: "fixture",
    DASHBOARD_TOOLS: "1",
    ACCEPTANCE_MODE: "live",
    APPROVED_AGREEMENT_SHA256: revision,
    FEATURE_CANCELLATION: "1",
    FEATURE_ORDER_MAIL: "1",
  };
  const sites = new Map([
    [shop, "gid://shopify/Shop/1"],
    [other, "gid://shopify/Shop/2"],
  ]);
  const owners = new Map([
    ["first", shop],
    ["second", other],
    ["staff", shop],
  ]);
  const subscriptions = new Set();
  let orderScope = true;
  const registered = new Set();
  const api = {
    session: {
      async decodeSessionToken(token) {
        const dest = "https://" + owners.get(token);
        return {
          dest,
          iss: dest + "/admin",
          aud: env.SHOPIFY_API_KEY,
          exp: Math.floor(Date.now() / 1000) + 120,
          sub: token === "staff" ? "2" : "1",
        };
      },
    },
    auth: {
      async tokenExchange({ shop, sessionToken, requestedTokenType }) {
        assert.equal(shop, owners.get(sessionToken));
        const isOnline = requestedTokenType.endsWith(":online-access-token");
        const user =
          sessionToken === "staff"
            ? { id: 2 }
            : {
                id: 1,
                account_owner: true,
                email_verified: true,
                email: "owner@example.test",
              };
        return {
          session: {
            shop,
            isOnline,
            accessToken: shop,
            expires: new Date(Date.now() + 3600000),
            refreshToken: "offline",
            onlineAccessInfo: {
              associated_user: user,
              associated_user_scope:
                "write_products,write_purchase_options,read_inventory,read_orders",
            },
          },
        };
      },
    },
    webhooks: { validate: async () => ({ valid: true }) },
  };
  const saved = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = saved;
  });
  globalThis.fetch = async (url, { headers, body }) => {
    const { query, variables } = JSON.parse(body);
    const hostname = new URL(url).hostname;
    const ok = (data) => Response.json({ data });
    if (hostname === "partners.shopify.com") {
      assert.equal(variables.appId, "gid://shopify/App/3");
      const domain = Array.from(sites.keys()).find(
        (d) => sites.get(d) === variables.shopId,
      );
      assert.ok(domain);
      return ok({
        activeSubscription: subscriptions.has(domain)
          ? {
              shop: { id: sites.get(domain), myshopifyDomain: domain },
              items: [
                {
                  handle: "free",
                  price: { currency: "USD", active: true, amount: "0" },
                },
              ],
              cancelAtEndOfCycle: false,
              currentBillingCycle: null,
            }
          : null,
      });
    }
    assert.ok(sites.has(hostname));
    assert.equal(headers["X-Shopify-Access-Token"], hostname);
    const uri = env.APP_URL + "/hooks/inventory";
    if (query.includes("query Hooks"))
      return ok({
        webhookSubscriptions: {
          nodes: registered.has(hostname) ? [{ id: "1", uri }] : [],
        },
      });
    if (query.includes("mutation Register")) {
      assert.equal(variables.uri, uri);
      registered.add(hostname);
      return ok({
        webhookSubscriptionCreate: {
          webhookSubscription: { id: "1", uri },
          userErrors: [],
        },
      });
    }
    if (query.includes("query Store"))
      return ok({ shop: { id: sites.get(hostname) } });
    if (query.includes("query Access"))
      return ok({
        currentAppInstallation: {
          accessScopes: orderScope ? [{ handle: "read_orders" }] : [],
        },
      });
    throw Error("Unexpected offline operation");
  };
  const { app, d } = build(env, () => api);
  const load = (token, body = { action: "load" }) =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + token)
      .send(body);
  assert.equal((await load("first")).body.agreement.shop, shop);
  const consent = {
    action: "agreementStart",
    revision,
    authorized: true,
    reviewedShop: shop,
  };
  await load("staff", consent).expect(403);
  const stale = await load("second", consent).expect(200);
  assert.equal(stale.body.agreement.shop, other);
  assert.equal(stale.body.agreement.stale, true);
  assert.equal(d.all("select * from stores").length, 0);
  assert.equal(registered.size, 0);
  const declined = (await load("first", consent).expect(200)).body;
  assert.equal(declined.billing.allowed, false);
  assert.equal(declined.planUsage, undefined);
  assert.equal(declined.billing.url, billing.url);
  assert.equal(declined.canManagePlan, true);
  assert.equal(declined.acceptance.shop, shop);
  assert.equal(declined.acceptance.ownerId, undefined);
  assert.equal(JSON.stringify(declined).includes("owner@example.test"), false);
  assert.deepEqual(Array.from(registered), [shop]);
  const staff = (await load("staff").expect(200)).body;
  assert.equal(staff.canManagePlan, false);
  assert.equal(staff.billing.url, undefined);
  const second = (
    await load("second", { ...consent, reviewedShop: other }).expect(200)
  ).body;
  assert.equal(second.acceptance.shop, other);
  subscriptions.add(shop);
  const verified = (await load("first").expect(200)).body;
  assert.equal(verified.billing.allowed, true);
  assert.equal(verified.planUsage.beta, false);
  assert.equal(verified.planUsage.restock.jobs, 0);
  assert.equal(verified.stats.orders, 0);
  assert.equal(verified.inventorySignal.latest, null);
  assert.equal(
    (await load("staff").expect(200)).body.inventorySignal,
    undefined,
  );
  assert.equal((await load("staff").expect(200)).body.planUsage, undefined);
  orderScope = false;
  assert.equal((await load("first").expect(200)).body.planUsage, undefined);
  orderScope = true;
  assert.equal((await load("second")).body.billing.allowed, false);
  await request(app)
    .post("/hooks")
    .set("X-Shopify-Shop-Domain", shop)
    .set("X-Shopify-Topic", "app/uninstalled")
    .send({})
    .expect(200);
  assert.equal((await load("first")).body.agreement.shop, shop);
  assert.equal((await load("second")).body.acceptance.shop, other);
  assert.deepEqual(
    d.all("select shop from stores").map((r) => r.shop),
    [other],
  );
});

test("PS-01-15 denied staff get template-specific owner instructions and can recheck without editing", async (t) => {
  const item = {
    id: "9",
    product_gid: "gid://shopify/Product/2",
    title: "Moss",
    plan: "21",
    policy: "CONTINUE",
    url: "https://sample.myshopify.com/products/moss",
    eta: "2099-01-01",
    owned: 1,
    planonly: 1,
    template: "product.summer",
    variant_count: 1,
    has_group: 1,
    stock: 0,
  };
  const outcomes = [
    ["missing", /add one Preorder block/i],
    ["duplicate", /keep one Preorder block/i],
    ["disconnected", /App proxy path/i],
    ["hidden", /visible product information/i],
    ["wrong_target", /assigned template in Shopify Products/i],
  ];
  const checked = Date.now();
  const response = (outcome) => ({
    placement: {
      template: item.template,
      theme: "123",
      surface: "live",
      outcome,
      checked,
      editor:
        outcome === "wrong_target"
          ? undefined
          : "https://admin.shopify.com/store/sample/themes/123/editor?template=product.summer",
    },
  });
  const { el, calls, w } = await mount(t, [
    {
      ...dashboard,
      canManagePlan: false,
      themeEditorAccess: "denied",
      items: [item],
      billing: active,
      catalogHealth: { state: "ready", completed: checked },
    },
    ...outcomes.map(([outcome]) => response(outcome)),
    response("verified"),
  ]);
  const check = el("list").querySelector(".livePlacement .checkRow button");
  const help = el("list").querySelector(".livePlacement .editorHelp");
  for (const [, expectation] of outcomes) {
    await check.onclick();
    assert.match(help.textContent, /ask the store owner/i);
    assert.match(help.textContent, /product\.summer/);
    assert.match(help.textContent, expectation);
    assert.equal(help.querySelector("a"), null);
    assert.doesNotMatch(el("progress").textContent, /✓ Live block/);
    help.querySelector("button").click();
    assert.ok(el("setup").open);
    assert.equal(
      w.document.activeElement,
      el("setup").querySelector("summary"),
    );
    el("setup").open = false;
  }
  await check.onclick();
  assert.match(el("progress").textContent, /✓ Live block/);
  assert.equal(help.querySelector("button"), null);
  assert.deepEqual(
    calls.slice(1),
    Array.from({ length: 6 }, () => ({ action: "verifyPlacement", id: "9" })),
  );
});

function setupReceipt(t, outcome = "missing", access = "owner") {
  const now = Date.now();
  const item = {
    id: "444",
    title: "Orchid",
    product_gid: "gid://shopify/Product/55",
    plan: "12",
    url: "https://sample.myshopify.com/products/orchid",
    eta: "2099-04-01",
    template: "product.qa",
    policy: "CONTINUE",
    owned: 1,
    planonly: 1,
    variant_count: 1,
    stock: 0,
    has_group: 1,
    placement: { checked: now, theme: "12", outcome: "verified" },
  };
  const row = {
    ...dashboard,
    billing: active,
    items: [item],
    themeEditorAccess: access,
    catalogHealth: { completed: now, state: "ready" },
  };
  const response = {
    surface: "live",
    outcome,
    theme: "12",
    template: "product.qa",
    checked: now,
    editor:
      "https://admin.shopify.com/store/sample/themes/12/editor?template=product.qa",
  };
  return { row, response, now };
}
test("PS-01-15 pending recheck suspends live evidence and moves focus to an available repair only when requested", async (t) => {
  for (const role of ["owner", "denied", "unverified"]) {
    const { row, response } = setupReceipt(t, "missing", role);
    const { w, el } = await mount(t, [row]);
    const box = el("list").querySelector(".livePlacement");
    box.open = true;
    const check = box.querySelector("button"),
      wait = Promise.withResolvers();
    w.fetch = () => wait.promise;
    assert.match(el("psChecks").textContent, /✓ Live block/);
    check.focus();
    const pending = check.onclick();
    await tick();
    assert.doesNotMatch(el("psChecks").textContent, /✓ Live block/);
    wait.resolve(Response.json({ placement: response }));
    await pending;
    const expected = box.querySelector(
      ".editorHelp " +
        (role === "owner" ? "a" : role === "denied" ? "button" : "summary"),
    );
    assert.ok(expected);
    assert.equal(w.document.activeElement, expected);
    check.focus();
    w.fetch = async () => Response.json({ placement: response });
    const retry = check.onclick();
    el("search").focus();
    await retry;
    assert.equal(w.document.activeElement, el("search"));
  }
});
test("PS-01-15 stale, mismatched and malformed inspector replies never verify live or offer an unsafe destination", async (t) => {
  const { row, response, now } = setupReceipt(t, "verified");
  for (const bad of [
    { surface: "preview" },
    { template: "product.changed" },
    { checked: now - 600001 },
    { expires: now + 123 },
    { total: 2, visible: 1 },
    { visible: 0 },
    { theme: "not-a-theme" },
  ]) {
    const { el } = await mount(t, [
      row,
      { placement: { ...response, ...bad } },
    ]);
    const box = el("list").querySelector(".livePlacement");
    await box.querySelector("button").onclick();
    assert.doesNotMatch(el("psChecks").textContent, /✓ Live block/);
    assert.doesNotMatch(box.textContent, /One visible connected block/);
    assert.equal(box.querySelector(".editorHelp a"), null);
    assert.match(box.textContent, /check again|check placement again|recheck/i);
  }
});
test("PS-01-15 expiry removes old repair links, restores focus and never clears unrelated edits", async (t) => {
  const { row, response, now } = setupReceipt(t, "verified");
  const { el, w, timers } = await mount(t, [row, { placement: response }]);
  const box = el("list").querySelector(".livePlacement");
  box.open = true;
  const check = box.querySelector("button");
  await check.onclick();
  const link = box.querySelector(".editorHelp a");
  assert.ok(link);
  link.focus();
  const original = w.Date.now;
  try {
    w.Date.now = () => now + 600001;
    for (const [cb, ms] of timers.slice())
      if (ms > 599000 && ms <= 600001) cb();
    assert.equal(box.querySelector(".editorHelp a"), null);
    assert.match(box.textContent, /expired/i);
    assert.equal(w.document.activeElement, check);
    assert.doesNotMatch(el("psChecks").textContent, /✓ Live block/);
  } finally {
    w.Date.now = original;
  }
});

test("PS-01-15 a backgrounded page refuses an expired editor shortcut before the timer runs", async (t) => {
  const { row, response, now } = setupReceipt(t);
  const { el, w } = await mount(t, [row, { placement: response }]);
  const box = el("list").querySelector(".livePlacement");
  box.open = true;
  await box.querySelector("button").onclick();
  const link = box.querySelector(".editorHelp a");
  const original = w.Date.now;
  try {
    w.Date.now = () => now + 600000;
    const event = new w.MouseEvent("click", {
      cancelable: true,
      bubbles: true,
    });
    link.dispatchEvent(event);
    assert.equal(event.defaultPrevented, true);
    assert.equal(box.querySelector(".editorHelp a"), null);
    assert.match(box.textContent, /expired/);
  } finally {
    w.Date.now = original;
  }
});
test("PS-01-15 a role downgrade during an inspection cannot resurrect a privileged link or mark the replacement theme ready", async (t) => {
  const { row, response } = setupReceipt(t, "verified");
  const { el, w } = await mount(t, [row]);
  const waiting = Promise.withResolvers();
  const view = {
    ...row,
    items: [{ ...row.items[0], template: "product.changed", placement: null }],
    canManagePlan: false,
    themeEditorAccess: "denied",
  };
  w.fetch = async (_, { body }) =>
    JSON.parse(body).action === "sync" ? Response.json(view) : waiting.promise;
  const old = el("list").querySelector(".livePlacement");
  old.open = true;
  const started = old.querySelector("button").onclick();
  await tick();
  await el("sync").onclick();
  waiting.resolve(Response.json({ placement: response }));
  await started;
  assert.equal(old.isConnected, false);
  assert.match(el("list").textContent, /product.changed/);
  assert.equal(el("list").querySelector(".editorHelp a"), null);
  assert.doesNotMatch(el("psChecks").textContent, /✓ Live block/);
});

test("PS-01-15 incomplete stored evidence never counts toward live setup", async (t) => {
  const { row, now } = setupReceipt(t);
  for (const invalid of [
    { theme: null },
    { theme: "abc" },
    { theme: undefined },
    { expires: now + 3 },
    { total: 1 },
    { visible: 0 },
    { checked: now + 120000 },
    { surface: "preview" },
  ]) {
    const item = row.items[0];
    const placement = { ...item.placement, ...invalid };
    const { el } = await mount(t, [
      { ...row, items: [{ ...item, placement }] },
    ]);
    assert.doesNotMatch(el("psChecks").textContent, /✓ Live block|✓ Published/);
  }
});

test("PS-01-15 fresh live, preview and stored inspections use server time across clock offsets", async (t) => {
  for (const offset of [3500, -720000]) {
    const { row, response, now } = setupReceipt(t, "verified");
    const checked = now + offset;
    const receipt = {
      ...response,
      checked,
      expires: checked + 600000,
      total: 1,
      visible: 1,
    };
    const serverNow = checked + 10;
    const { el } = await mount(t, [
      {
        ...row,
        serverNow,
        catalogHealth: { state: "ready", completed: checked },
        items: [
          {
            ...row.items[0],
            placement: { theme: "12", outcome: "verified", checked },
          },
        ],
      },
      {
        serverNow,
        placement: { ...receipt, outcome: "missing", total: 0, visible: 0 },
      },
      { serverNow, placement: { ...receipt, surface: "preview" } },
      { serverNow, placement: receipt },
    ]);
    const box = el("list").querySelector(".livePlacement"),
      check = box.querySelector("button");
    assert.match(el("psChecks").textContent, /✓ Live block/);
    await check.onclick();
    assert.match(box.textContent, /Add the Preorder block/);
    const input = box.querySelector("input");
    input.value = "12";
    await check.onclick();
    assert.match(box.textContent, /Preview checks never authorize publication/);
    assert.doesNotMatch(el("psChecks").textContent, /✓ Live block/);
    input.value = "";
    await check.onclick();
    assert.match(el("psChecks").textContent, /✓ Live block/);
  }
});

test("PS-01-15 server timestamps cannot excuse a future or expired receipt", async (t) => {
  for (const offset of [-30000, 600000]) {
    const { row, response, now } = setupReceipt(t, "verified");
    const serverNow = now + offset;
    const { el } = await mount(t, [
      { ...row, serverNow },
      { placement: response, serverNow },
    ]);
    const box = el("list").querySelector(".livePlacement");
    await box.querySelector("button").onclick();
    assert.match(box.textContent, /result is stale/);
    assert.equal(box.querySelector(".editorHelp a"), null);
  }
});

test("with paid plan tiers the billing line no longer calls every choice the free plan", async (t) => {
  const ends = Date.parse("2099-01-01T00:00:00Z");
  const tiered = { ...dashboard, features: { plans: { verified: false } } };
  const ending = await mount(t, [
    { ...tiered, billing: { ...active, ending: true, ends } },
  ]);
  assert.match(ending.el("billing").textContent, /Choose a plan again/);
  assert.match(
    ending.el("billing").textContent,
    /Every plan, including the free one/,
  );
  assert.doesNotMatch(ending.el("billing").textContent, /Reselect free plan/);
  const none = await mount(t, [tiered]);
  assert.match(
    none.el("billing").querySelector("a").textContent,
    /^Choose a plan$/,
  );
});
