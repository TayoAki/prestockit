import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "./server.js";
import { sync } from "./shop.js";
import { publicPlans } from "./campaigns.js";
import { vault } from "./db.js";

const shop = "selection.myshopify.com";
const product = (id) => "gid://shopify/Product/" + id;
const variant = (id, patch = {}) => ({
  id: String(id),
  product_gid: product(id),
  title: "Product " + id,
  sku: "SKU-" + id,
  url: "https://" + shop + "/products/product-" + id,
  price: "11.00",
  currency: "USD",
  stock: 0,
  policy: "DENY",
  planonly: 0,
  owned: 0,
  has_group: 0,
  variant_count: 1,
  waitlistEnabled: true,
  ...patch,
});
const date = "2099-03-05";
const draft = { name: "Spring", date, revision: 1, saved: 1713000000000 };
const siblings = (a = {}, b = {}) => [
  variant(11, {
    title: "Tee / S",
    product_gid: product(5),
    variant_count: 2,
    ...a,
  }),
  variant(12, {
    title: "Tee / M",
    product_gid: product(5),
    variant_count: 2,
    ...b,
  }),
];
const settle = () => new Promise((resolve) => setImmediate(resolve));

async function view(t, items, patch = {}) {
  const data = {
    shop,
    items,
    canEdit: true,
    canViewAlerts: true,
    mail: true,
    billing: { allowed: true, mode: "QA" },
    stats: { waiting: 0, sent: 0, failed: 0 },
    catalogHealth: {
      state: "ready",
      attempted: Date.now() - 1000,
      completed: Date.now(),
    },
    ...patch,
  };
  const w = new JSDOM(
    readFileSync(new URL("./admin.html", import.meta.url), "utf8"),
    { runScripts: "outside-only" },
  ).window;
  t.after(() => w.close());
  const requests = [];
  const replies = {};
  w.shopify = { idToken: async () => "qa" };
  w.fetch = async (path, init) => {
    assert.equal(path, "/admin");
    const input = JSON.parse(init.body);
    requests.push(input);
    if (replies[input.action]) return replies[input.action](input);
    assert.ok(["load", "sync"].includes(input.action), input.action);
    return Response.json(data);
  };
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  const find = (selector) => w.document.querySelector(selector);
  const all = (selector) => Array.from(w.document.querySelectorAll(selector));
  const row = (id) => find('#list article[data-variant="' + id + '"]');
  const button = (label, parent = w.document) =>
    Array.from(parent.querySelectorAll("button")).find(
      (b) => b.textContent === label,
    );
  const search = (value) => {
    find("#search").value = value;
    find("#search").oninput();
  };
  const shown = () =>
    all("#list article").map((el) => el.getAttribute("aria-label"));
  return { w, find, all, button, row, search, shown, requests, replies, data };
}

test("PS-03-02 title tokens are literal and order-independent with stable numeric tie breaks and page reset", async (t) => {
  const items = Array.from({ length: 52 }, (_, i) => variant(101 + i));
  const name = "Cotton 100% / A_B";
  items.push(
    variant(91, { title: name }),
    variant(9, { title: name }),
    variant(99, { title: "Cotton 100 / AAB" }),
  );
  const { find, button, search, shown, all, requests } = await view(t, items);
  find("#next").click();
  search("A_B Cotton %");
  assert.deepEqual(shown(), [name, name]);
  assert.deepEqual(
    all("#list article").map((r) => r.dataset.variant),
    ["9", "91"],
  );
  search("<img src=x>%_");
  assert.match(find("#list").textContent, /<img src=x>%_/);
  assert.equal(find("#list img"), null);
  button("Clear filters").click();
  assert.equal(find("#range").textContent, "1–50 of 55");
  assert.equal(requests.length, 1);
});

test("PS-03-03 exact SKU search returns every normalized duplicate without selecting a variant", async (t) => {
  const rows = Array.from({ length: 52 }, (_, i) => variant(i + 100));
  rows.push(
    variant(90, { title: "Zed", sku: "  Tee-％_1 " }),
    variant(9, { title: "Alpha", sku: "TEE-%_1" }),
    variant(6, { sku: "TEE-%_10" }),
  );
  const { find, row, search, shown, requests } = await view(t, rows);
  find("#catalogField").value = "sku";
  search(" tee-%_1 ");
  assert.deepEqual(shown(), ["Alpha", "Zed"]);
  assert.match(row(90).textContent, /Tee-％_1/);
  assert.match(row(90).textContent, /Product 90 · Variant 90/);
  assert.match(find("#catalogResult").textContent, /choose/i);
  assert.equal(find("#list .campaign[open]"), null);
  assert.equal(requests.length, 1);
});

test("PS-03-04 and PS-02-14 choose a sibling during a placement check, keep edits separate, save only the chosen size", async (t) => {
  const { find, row, button, requests, replies } = await view(
    t,
    siblings({ stock: -2 }, { stock: 0 }),
  );
  button("Create first draft").click();
  const review = row(11).querySelector(".catalogFamily");
  review.open = true;
  await new Promise((resolve) => setTimeout(resolve, 15));
  button("Choose Tee / S", review).click();
  const first = row(11).querySelector(".campaign");
  const field = first.querySelector("input[type=date]");
  field.value = date;
  field.oninput();
  assert.match(first.querySelector(".preview").textContent, /2099-03-05/);
  let finish;
  replies.verifyPlacement = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const pending = button("Check placement", first).onclick();
  await settle();
  button("Choose Tee / M", row(11).querySelector(".catalogFamily")).click();
  const next = row(12).querySelector(".campaign");
  assert.equal(next.open, true);
  assert.equal(next.querySelector("input[type=date]").value, "");
  assert.match(next.querySelector(".preview").textContent, /Tee \/ M/);
  assert.match(row(12).textContent, /0 online/);
  finish(
    Response.json({
      placement: {
        outcome: "verified",
        surface: "live",
        template: "product",
        theme: "3",
        checked: Date.now(),
      },
    }),
  );
  await pending;
  assert.doesNotMatch(next.textContent, /visible connected block/);
  assert.deepEqual(
    requests.map((x) => x.action),
    ["load", "verifyPlacement"],
  );
  assert.equal(requests[1].id, "11");
  const second = next.querySelector("input[type=date]");
  second.value = "2099-06-06";
  second.oninput();
  replies.saveDraft = (input) =>
    Response.json({ draft: { ...input, revision: 1, saved: Date.now() } });
  await button("Save draft", next).onclick();
  assert.deepEqual(requests.at(-1), {
    action: "saveDraft",
    name: "Tee / M",
    id: "12",
    date: "2099-06-06",
    revision: 0,
  });
  assert.equal(row(11).querySelector("input[type=date]").value, date);
});

test("PS-02-14 closing a local draft is read-only, stale writes keep local edits and demotion drops them", async (t) => {
  const { find, row, button, requests, search, replies, data } = await view(t, [
    variant(1),
  ]);
  const panel = row(1).querySelector(".campaign");
  panel.querySelector("summary").click();
  panel.querySelector("summary").click();
  assert.equal(requests.length, 1);
  const field = panel.querySelector("input[type=date]");
  field.value = date;
  field.oninput();
  replies.saveDraft = () =>
    Response.json({ error: "draft_conflict" }, { status: 409 });
  await button("Save draft", panel).onclick();
  assert.equal(field.value, date);
  search("sku-1");
  assert.equal(row(1).querySelector("input[type=date]").value, date);
  data.canEdit = false;
  await find("#sync").onclick();
  assert.equal(find("#list .campaign"), null);
  assert.equal(button("Create first draft"), undefined);
  assert.match(find("#list").textContent, /Read only/);
  assert.doesNotMatch(find("#list").textContent, /2099-03-05/);
});

test("PS-03-09/13 waitlist decisions are separate from sibling stock, incomplete tracking and plan ownership", async (t) => {
  const items = [
    ...siblings({}, { stock: 4 }),
    variant(20, { stock: null }),
    variant(21, { variant_count: 2 }),
    variant(22, { planonly: 1 }),
    variant(23, { has_group: 1 }),
    variant(24, { waitlistEnabled: false }),
  ];
  const { find, row, shown } = await view(t, items);
  assert.match(row(11).textContent, /in stock/i);
  assert.match(row(11).textContent, /alerts enabled/i);
  assert.match(row(12).textContent, /4 online/);
  assert.match(row(20).textContent, /quantity unknown/i);
  assert.doesNotMatch(row(20).textContent, /null online/);
  assert.match(row(21).textContent, /1 of 2/);
  assert.match(row(22).textContent, /outside PreStockIt/);
  assert.match(row(23).textContent, /existing selling plan/i);
  assert.match(row(24).textContent, /alerts paused/i);
  for (const id of [11, 12, 20, 21, 22, 23])
    assert.equal(row(id).querySelector(".campaign"), null);
  find("#catalogEligibility").value = "unknown";
  find("#catalogEligibility").onchange();
  assert.deepEqual(shown(), ["Product 20", "Product 21"]);
});

test("PS-03-13 a changed group on another protected size disables enrollment and restoration", async (t) => {
  const owned = { planonly: 1, owned: 1, policy: "CONTINUE" };
  const { row, find } = await view(
    t,
    siblings(owned, {
      ...owned,
      has_group: 1,
      plan: "41",
      eta: date,
      groupMismatch: true,
    }),
  );
  assert.match(row(11).textContent, /selling plan/i);
  assert.equal(row(11).querySelector(".campaign"), null);
  assert.equal(find('[aria-label^="Allow ordinary purchases"]'), null);
});

test("PS-03-10/11 disclose channel effects, require fresh confirmations and offer status check after uncertainty", async (t) => {
  const { find, row, button, all, replies, requests } = await view(t, [
    variant(1, { draft }),
  ]);
  const box = row(1).querySelector(".campaign");
  assert.match(box.textContent, /Shopify POS/);
  assert.match(box.textContent, /manually republish/i);
  assert.match(box.textContent, /cannot verify/i);
  assert.equal(
    box.querySelector("a").getAttribute("href"),
    "shopify://admin/products/1",
  );
  const commit = button("Require selling plan", box);
  assert.ok(commit.disabled);
  const [capacity, channels] = all(".campaign input[type=checkbox]");
  capacity.click();
  assert.ok(commit.disabled);
  channels.click();
  assert.ok(!commit.disabled);
  replies.protect = () => {
    throw Error("Timeout");
  };
  await commit.onclick();
  assert.ok(commit.disabled);
  await button("Check status", box).onclick();
  assert.deepEqual(
    requests.map((r) => r.action),
    ["load", "protect", "sync"],
  );
  assert.ok(button("Require selling plan", row(1)).disabled);
  assert.match(find("#psChecks").textContent, /Last sync attempt/);
});

test("PS-03-12 failed sync preserves the complete snapshot and blocks paid changes until fresh sync", async (t) => {
  const { find, row, button, replies, data } = await view(t, [
    variant(1, { draft }),
  ]);
  const previous = new Date(data.catalogHealth.completed).toLocaleString();
  replies.sync = () => Response.json({ error: "unavailable" }, { status: 500 });
  await find("#sync").onclick();
  assert.ok(find("#psChecks").textContent.includes(previous));
  assert.match(find("#psChecks").textContent, /failed|unconfirmed/i);
  const panel = row(1).querySelector(".campaign");
  for (const box of panel.querySelectorAll("input[type=checkbox]")) box.click();
  assert.equal(button("Require selling plan", panel).disabled, true);
  delete replies.sync;
  await find("#sync").onclick();
  assert.doesNotMatch(find("#psChecks").textContent, /failed|unconfirmed/i);
});

async function api(
  t,
  { drift = true, protectedProduct = false, sibling = false, reviews } = {},
) {
  const key = randomBytes(32),
    v = vault(key),
    other = "other.myshopify.com";
  const env = {
    PILOT_CHANNEL_REVIEWS: reviews,
    APP_URL: "https://example.test",
    SHOPIFY_API_KEY: "client",
    SHOPIFY_API_SECRET: "test",
    DB_PATH: ":memory:",
    DATA_KEY: key.toString("base64"),
    PLACEMENT_URL: "https://placement.example.test/",
    PLACEMENT_TOKEN: randomBytes(32).toString("hex"),
  };
  const dest = "https://" + shop;
  const staff = {
    associated_user: {
      id: 1,
      account_owner: true,
      email_verified: true,
      email: "owner@example.test",
    },
    associated_user_scope:
      "write_products,write_purchase_options,read_inventory",
  };
  const requests = [];
  const catalog = (policy = "DENY", tenant = shop) => ({
    shop: { currencyCode: "USD" },
    productVariants: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: "gid://shopify/ProductVariant/21",
          displayName: tenant === shop ? "Top / M" : "Different title",
          sku: "SKU_1%",
          price: "10",
          selectedOptions: [{ name: "Size", value: "M" }],
          inventoryItem: { tracked: true },
          sellableOnlineQuantity: 0,
          inventoryPolicy: policy,
          sellingPlanGroups: { nodes: [] },
          product: {
            id: product(9),
            variantsCount: { count: 1 },
            handle: "top",
            publishedAt: "2026-12-01",
            requiresSellingPlan: false,
          },
        },
      ],
    },
  });
  const state = {
    policy: protectedProduct ? "CONTINUE" : "DENY",
    protected: protectedProduct,
    group: null,
    after: null,
  };
  const plan = {
    id: "gid://shopify/SellingPlan/501",
    category: "PRE_ORDER",
    deliveryPolicy: { fulfillmentExactTime: date + "T12:00:00Z" },
    billingPolicy: {
      remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
      checkoutCharge: { type: "PERCENTAGE", value: { percentage: 100 } },
    },
  };
  const group = {
    id: "gid://shopify/SellingPlanGroup/91",
    sellingPlans: { nodes: [plan] },
    productVariants: { nodes: [{ id: "gid://shopify/ProductVariant/21" }] },
    products: { nodes: [] },
  };
  const current = () => {
    const page = catalog(state.policy),
      line = page.productVariants.nodes[0];
    line.product.requiresSellingPlan = state.protected;
    if (state.group) line.sellingPlanGroups.nodes.push({ id: state.group });
    if (sibling) {
      line.product.variantsCount.count = 2;
      const second = structuredClone(line);
      second.id = "gid://shopify/ProductVariant/22";
      second.displayName = "Top / L";
      second.selectedOptions[0].value = "L";
      second.sellingPlanGroups.nodes = [
        { id: "gid://shopify/SellingPlanGroup/92" },
      ];
      if (state.written && state.after === "sibling-policy")
        second.inventoryPolicy = "DENY";
      if (state.written && state.after === "sibling-stock")
        second.sellableOnlineQuantity = 2;
      page.productVariants.nodes.push(second);
    }
    return page;
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const params = JSON.parse(options.body);
    if (String(url) === env.PLACEMENT_URL) {
      requests.push("placement");
      // Drift between the preflight and the second read before a protected write.
      if (drift) state.policy = "CONTINUE";
      return Response.json({
        ...params,
        total: 1,
        visible: 1,
        mounted: true,
        theme: "7",
      });
    }
    assert.equal(url, dest + "/admin/api/2026-10/graphql.json");
    const name = /^(?:query|mutation) (\w+)/.exec(params.query)?.[1];
    requests.push(name);
    if (name === "ProductStructure") {
      assert.deepEqual(params.variables, { id: product(9) });
      const empty = { nodes: [], pageInfo: { hasNextPage: false } };
      return Response.json({
        data: {
          product: {
            id: product(9),
            combinedListingRole: null,
            hasVariantsThatRequiresComponents: false,
            productComponents: empty,
            productParents: empty,
          },
        },
      });
    }
    if (name === "Catalog") {
      if (state.written && state.after === "unavailable")
        return Response.json({}, { status: 400 });
      const page = current(),
        line = page.productVariants.nodes[0];
      if (state.written && state.after === "policy")
        line.inventoryPolicy = state.policy === "DENY" ? "CONTINUE" : "DENY";
      if (state.written && state.after === "foreign")
        line.sellingPlanGroups.nodes.push({ id: group.id + "6" });
      return Response.json({ data: page });
    }
    if (name === "Inspect") {
      const line = current().productVariants.nodes[0];
      line.product.sellingPlanGroupsCount = { count: 0 };
      line.product.sellingPlanGroups = { nodes: [] };
      return Response.json({ data: { productVariant: line } });
    }
    if (name === "Protect") {
      state.written = true;
      state.protected = true;
      return Response.json({
        data: {
          productUpdate: {
            userErrors: [],
            product: { id: product(9), requiresSellingPlan: true },
          },
        },
      });
    }
    if (name === "Create") {
      state.written = true;
      state.group = group.id;
      return Response.json({
        data: {
          sellingPlanGroupCreate: { userErrors: [], sellingPlanGroup: group },
        },
      });
    }
    if (name === "PlanContents")
      return Response.json({ data: { sellingPlanGroup: group } });
    if (name === "RecoverOwner") {
      assert.equal(params.variables.filter, "app_id:CURRENT AND id:91");
      return Response.json({
        data: {
          sellingPlanGroups: {
            nodes: [{ id: group.id }],
            pageInfo: { hasNextPage: false },
          },
        },
      });
    }
    if (name === "Access")
      return Response.json({
        data: { currentAppInstallation: { accessScopes: [] } },
      });
    if (name === "Hooks")
      return Response.json({
        data: {
          webhookSubscriptions: {
            nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
          },
        },
      });
    assert.fail("Unexpected remote operation");
  });
  const { app, d } = build(env, () => ({
    session: {
      decodeSessionToken: async () => ({
        dest,
        iss: dest + "/admin",
        sub: "1",
        aud: "client",
        exp: Math.floor(Date.now() / 1000) + 99,
      }),
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online",
          onlineAccessInfo: staff,
        },
      }),
    },
  }));
  for (const tenant of [shop, other]) {
    d.run(
      "insert into stores(shop,token,dirty) values(?,?,0)",
      tenant,
      v.seal(tenant, { accessToken: "offline", expires: Date.now() + 999999 }),
    );
    await sync(d, tenant, async () =>
      tenant === shop ? current() : catalog("DENY", tenant),
    );
    if (tenant === shop && protectedProduct)
      d.run("insert into protections values(?,'21')", shop);
    if (tenant === shop && sibling) {
      d.run("insert into protections values(?,'22')", shop);
      d.run("insert into plans values(?,'502')", shop);
      d.run(
        "update items set plan='502',eta=?,groupid='gid://shopify/SellingPlanGroup/92' where shop=? and id='22'",
        date,
        shop,
      );
    }
  }
  d.run(
    "insert into alert_preferences(shop,id,enabled,revision) values(?,'21',0,1)",
    other,
  );
  const post = async (body, status = 200) =>
    (
      await request(app)
        .post("/admin")
        .set("Authorization", "Bearer qa")
        .send(body)
        .expect(status)
    ).body;
  return { d, post, state, staff, requests, other, catalog };
}

test("PS-03-03/09/10/11/12 API binds option and alert eligibility to the shop and rejects a policy change before protection", async (t) => {
  const { d, post, staff, requests, other, catalog } = await api(t);
  const record = async () => (await post({ action: "load" })).items;
  const rows = await record();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, "Top / M");
  assert.equal(rows[0].sku, "SKU_1%");
  assert.deepEqual(rows[0].options, [{ name: "Size", value: "M" }]);
  assert.equal(rows[0].waitlistEnabled, true);
  await post({ action: "enroll", id: "21", enabled: false, revision: 0 });
  assert.equal((await record())[0].waitlistEnabled, false);
  staff.associated_user.account_owner = false;
  assert.equal(Object.hasOwn((await record())[0], "waitlistEnabled"), false);
  const change = {
    action: "protect",
    id: "21",
    date,
    revision: 1,
    capacity: true,
    channels: true,
  };
  await post({
    action: "saveDraft",
    id: "21",
    name: "Wave",
    date,
    revision: 0,
  });
  requests.length = 0;
  assert.equal(
    (await post({ ...change, channels: false }, 409)).error,
    "capacity_required",
  );
  assert.deepEqual(requests, ["Catalog"]);
  requests.length = 0;
  assert.equal((await post(change, 409)).error, "draft_conflict");
  assert.deepEqual(requests, [
    "Catalog",
    "placement",
    "Catalog",
    "ProductStructure",
  ]);
  assert.equal(d.one("select count(*) n from offer_changes").n, 0);
  assert.equal(d.one("select count(*) n from protections").n, 0);
  assert.equal(
    d.one("select policy from items where shop=?", shop).policy,
    "CONTINUE",
  );
  assert.equal(
    d.one("select policy from items where shop=?", other).policy,
    "DENY",
  );
  const last = d.one("select completed from catalog_health where shop=?", shop);
  await assert.rejects(
    sync(d, shop, async (_, variables) => {
      if (variables.after) throw Error("Interrupted on final page");
      const first = catalog("DENY");
      first.productVariants.pageInfo = {
        hasNextPage: true,
        endCursor: "cursor",
      };
      return first;
    }),
    /Interrupted/,
  );
  const next = await post({ action: "load" });
  assert.equal(next.catalogHealth.state, "failed");
  assert.equal(next.catalogHealth.completed, last.completed);
  assert.equal(next.items[0].policy, "CONTINUE");
});

test("PS-03-12 stale generations and unresolved attempts prevent activating an old acknowledgment", async (t) => {
  const { find, row, button, data } = await view(t, [variant(1, { draft })]);
  const old = Date.now() - 601000;
  for (const snapshot of [
    { state: "ready", completed: old, attempted: old - 10 },
    { state: "ready", completed: Date.now() - 50, attempted: Date.now() },
  ]) {
    data.catalogHealth = snapshot;
    await find("#sync").onclick();
    const box = row(1).querySelector(".campaign");
    for (const confirm of box.querySelectorAll("input[type=checkbox]"))
      confirm.click();
    assert.equal(button("Require selling plan", box).disabled, true);
  }
});

test("PS-02-14 stale draft revision keeps the local copy until an explicit comparison", async (t) => {
  const { row, find, button, data, requests, replies } = await view(t, [
    variant(1, { draft }),
  ]);
  const local = row(1).querySelector("input[type=date]");
  local.value = "2099-09-05";
  local.oninput();
  data.items[0].draft = {
    ...draft,
    name: "Other tab",
    revision: 2,
    date: "2099-05-10",
  };
  await find("#sync").onclick();
  const box = row(1).querySelector(".campaign");
  assert.match(box.textContent, /Other tab.*2099-05-10/);
  assert.equal(box.querySelector("input[type=date]").value, local.value);
  assert.equal(button("Save draft", box).disabled, true);
  button("Keep my edits for the next revision", box).click();
  assert.deepEqual(
    requests.map((x) => x.action),
    ["load", "sync"],
  );
  replies.saveDraft = (input) =>
    Response.json({ draft: { ...input, saved: Date.now(), revision: 3 } });
  await button("Save draft", box).onclick();
  assert.equal(requests.at(-1).revision, 2);
  assert.equal(requests.at(-1).date, "2099-09-05");
});

test("PS-03-02/03/04 large catalog filters drop stale work and reselect a sibling outside the current results", async (t) => {
  const { search, find, row, button, shown, requests } = await view(t, [
    ...siblings(),
    ...Array.from({ length: 1000 }, (_, i) => variant(i + 100)),
  ]);
  search("SKU-110");
  search("SKU-11");
  find("#catalogField").value = "sku";
  find("#catalogField").onchange();
  assert.deepEqual(shown(), ["Tee / S"]);
  const review = row(11).querySelector(".catalogFamily");
  review.open = true;
  await new Promise((resolve) => setTimeout(resolve, 20));
  button("Choose Tee / M", review).click();
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(shown(), ["Tee / M"]);
  assert.equal(row(12).querySelector(".campaign").open, true);
  assert.equal(find("#search").value, "gid://shopify/ProductVariant/12");
  assert.equal(requests.length, 1);
});

test("PS-03-09/11 catalog guidance never claims an active waitlist for inaccessible or unverified options", async (t) => {
  const { find, row, all } = await view(
    t,
    [variant(1, { waitlistEnabled: undefined }), variant(2, { has_group: 1 })],
    { canEdit: false, canViewAlerts: false },
  );
  assert.doesNotMatch(
    find("#list").textContent,
    /alerts enabled|alerts paused/i,
  );
  assert.match(row(1).textContent, /store owner/);
  assert.ok(find('#catalogEligibility option[value="alerts"]').disabled);
  assert.ok(find('#catalogEligibility option[value="draft"]').disabled);
  assert.equal(all("#list button").length, 0);
});

for (const action of ["protect", "publish"]) {
  for (const after of ["stable", "policy", "foreign", "unavailable"]) {
    test(
      "PS-03-10/13 " +
        action +
        " checks the post-write catalog once and preserves " +
        after +
        " evidence",
      async (t) => {
        const { d, post, requests, state, staff } = await api(t, {
          drift: false,
          protectedProduct: action === "publish",
        });
        state.after = after;
        const id = "21",
          expected = after === "stable";
        await post({
          action: "saveDraft",
          id,
          date,
          name: "March",
          revision: 0,
        });
        const command = {
          action,
          id,
          revision: 1,
          channels: true,
          capacity: true,
          date,
        };
        const result = await post(command, expected ? 200 : 409);
        const call = action === "publish" ? "Create" : "Protect";
        assert.equal(requests.filter((r) => r === call).length, 1);
        assert.equal(requests.filter((r) => r === "Catalog").length, 3);
        assert.equal(
          requests.filter((r) => r === "ProductStructure").length,
          1,
        );
        assert.ok(
          requests.indexOf("ProductStructure") < requests.indexOf(call),
        );
        assert.ok(requests.lastIndexOf("Catalog") > requests.indexOf(call));
        const acknowledgment = d.one(
          "select phase,plan from offer_changes where shop=?",
          shop,
        );
        assert.equal(acknowledgment.phase, expected ? "verified" : "pending");
        assert.equal(acknowledgment.plan, action === "publish" ? "501" : null);
        assert.ok(
          d.one("select 1 from protections where shop=? and id=?", shop, id),
        );
        if (!expected) assert.equal(result.error, "repair_required");
        // Only a deliberate editor sync can reconcile a known group and plan.
        // A product protection flag alone is never proof of write ownership.
        state.after = "stable";
        if (!expected) {
          const scope = staff.associated_user_scope;
          staff.associated_user_scope =
            "read_products,read_inventory,read_purchase_options";
          await post({ action: "sync" });
          staff.associated_user_scope = scope;
          await post({ action: "load" });
          assert.equal(
            d.one("select phase from offer_changes where shop=?", shop).phase,
            "pending",
          );
          assert.equal(
            requests.filter((r) => r === "PlanContents").length,
            action === "publish" ? 1 : 0,
          );
        }
        const refreshed = await post({ action: "sync" });
        const verified = expected || action === "publish";
        assert.deepEqual(
          refreshed.operations.needsReview.map((row) => row.id),
          verified ? [] : [id],
        );
        assert.equal(
          publicPlans(d, shop, ["9"], Date.now()).length,
          action === "publish" ? 1 : 0,
        );
        await post(command, verified ? 200 : 409);
        assert.equal(
          requests.filter((r) => r === "RecoverOwner").length,
          !expected && action === "publish" ? 1 : 0,
        );
        assert.equal(
          requests.filter((r) => r === "PlanContents").length,
          action === "publish" ? (expected ? 1 : 2) : 0,
        );
        assert.equal(requests.filter((r) => r === call).length, 1);
      },
    );
  }
}

for (const issue of ["sibling-policy", "sibling-stock"]) {
  test(
    "PS-03-10/13 post-write " +
      issue +
      " leaves the prior plan intact and blocks the whole family until reviewed",
    async (t) => {
      const { d, post, state } = await api(t, {
        drift: false,
        protectedProduct: true,
        sibling: true,
      });
      state.after = issue;
      const eligible = () =>
        publicPlans(d, shop, ["9"], Date.now()).map((row) => row.id);
      assert.deepEqual(eligible(), ["22"]);
      await post({
        action: "saveDraft",
        id: "21",
        date,
        name: "March",
        revision: 0,
      });
      const response = await post(
        {
          action: "publish",
          id: "21",
          date,
          revision: 1,
          channels: true,
          capacity: true,
        },
        409,
      );
      assert.equal(response.error, "repair_required");
      assert.deepEqual(eligible(), []);
      await post({ action: "sync" });
      assert.deepEqual(eligible(), []);
      state.after = "stable";
      await post({ action: "sync" });
      assert.deepEqual(eligible().sort(), ["21", "22"]);
      assert.equal(
        d.one("select plan from items where shop=? and id='22'", shop).plan,
        "502",
      );
      assert.equal(
        d.one("select count(*) n from plans where shop=?", shop).n,
        2,
      );
    },
  );
}

test("PS-03-11 PS-07-13 missing channel review blocks checkout changes but allows draft edits and recovery", async (t) => {
  const { row, button, requests, find } = await view(
    t,
    [
      variant(1, { draft }),
      variant(2, { draft, planonly: 1, owned: 1, policy: "CONTINUE" }),
      variant(3, { planonly: 1, owned: 1 }),
    ],
    { channelWindows: {} },
  );
  for (const [id, title] of [
    [1, "Require selling plan"],
    [2, "Publish preorder"],
  ]) {
    const box = row(id).querySelector(".campaign");
    assert.match(
      box.querySelector(".channelReview").textContent,
      /Channel review required/,
    );
    assert.equal(button("Save draft", box).disabled, false);
    for (const field of box.querySelectorAll("input[type=checkbox]")) {
      assert.equal(field.disabled, true);
      field.click();
    }
    assert.equal(button(title, box).disabled, true);
    await button(title, box).onclick();
  }
  assert.ok(button("Allow ordinary purchases", row(3)));
  assert.match(find("#psChecks").textContent, /Channel review required/);
  assert.deepEqual(
    requests.map((r) => r.action),
    ["load"],
  );
});

test("PS-03-11 reviewed products expire independently and an open confirmation cannot outlive its window", async (t) => {
  const { w, row, button, requests } = await view(
    t,
    [variant(1, { draft }), variant(2, { draft })],
    { channelWindows: { [product(1)]: Date.now() + 60000 } },
  );
  const box = row(1).querySelector(".campaign");
  const approvals = box.querySelectorAll("input[type=checkbox]");
  for (const field of approvals) field.click();
  const commit = button("Require selling plan", box);
  assert.equal(commit.disabled, false);
  assert.match(
    row(2).querySelector(".channelReview").textContent,
    /Channel review required/,
  );
  w.Date.now = () => Date.now() + 60010;
  await commit.onclick();
  assert.equal(commit.disabled, true);
  assert.ok([...approvals].every((c) => !c.checked && c.disabled));
  assert.match(
    box.querySelector(".channelReview").textContent,
    /Channel review required/,
  );
  assert.deepEqual(
    requests.map((r) => r.action),
    ["load"],
  );
});

test("PS-03-11 the review filter includes all sizes of blocked products and excludes reviewed products", async (t) => {
  const { button, shown, find, requests } = await view(
    t,
    [...siblings({ draft }), variant(7, { draft }), variant(8)],
    { channelWindows: { [product(7)]: Date.now() + 20000 } },
  );
  button("Show products needing channel review").click();
  assert.deepEqual(shown().sort(), ["Tee / M", "Tee / S"]);
  assert.equal(find("#catalogEligibility").value, "channels");
  find("#clearCatalog").click();
  assert.equal(shown().length, 4);
  assert.deepEqual(
    requests.map((r) => r.action),
    ["load"],
  );
});

test("PS-03-11 channel evidence requires edit authority and must never disclose operator evidence", async (t) => {
  const reviews = "invalid-operator-evidence";
  const { post, staff } = await api(t, { reviews });
  const load = () => post({ action: "load" });
  const snapshot = await load();
  assert.deepEqual(snapshot.channelWindows, {});
  assert.ok(!JSON.stringify(snapshot).includes(reviews));
  staff.associated_user.account_owner = false;
  staff.associated_user_scope =
    "read_products,read_inventory,read_purchase_options";
  assert.ok(!Object.hasOwn(await load(), "channelWindows"));
});
