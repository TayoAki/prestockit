import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "./server.js";
import { database, vault } from "./db.js";
import { sync, publish, create } from "./shop.js";
import { saveDraft, batchDrafts, guardOffer } from "./campaigns.js";

const shop = "boundary.myshopify.com",
  dest = "https://" + shop;
const env = {
  APP_URL: "https://example.test",
  SHOPIFY_API_KEY: "client",
  SHOPIFY_API_SECRET: "fixture",
  DB_PATH: ":memory:",
  DATA_KEY: Buffer.alloc(32, 1).toString("base64"),
};
const date = "2099-03-14",
  resource = "gid://shopify/ProductVariant/11";
const draft = {
  action: "saveDraft",
  name: "Spring",
  id: "11",
  revision: 0,
  date,
};
const activation = {
  action: "publish",
  id: "11",
  capacity: true,
  channels: true,
  revision: 1,
  date,
};
const unsupported = [
  { cap: 1 },
  { pool: "shared" },
  { customerLimit: 1 },
  { guestLimit: 1 },
  { mode: "deferred" },
  { minor: 500 },
  { bps: 2500 },
  { options: { limit: 1 } },
  { inventoryPolicy: { reserve: "ON_SALE" } },
  { allowMixed: true },
];
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
async function seed(d, stock = 0, protectedOffer = true) {
  d.run(
    "insert into stores(shop,token,dirty) values(?,?,0)",
    shop,
    vault(Buffer.from(env.DATA_KEY, "base64")).seal(shop, {
      accessToken: "test",
      expires: Date.now() + 600000,
    }),
  );
  await sync(d, shop, async () => ({
    shop: { currencyCode: "USD" },
    productVariants: {
      pageInfo: { hasNextPage: false },
      nodes: ["11", "12"].map((id) => ({
        id: "gid://shopify/ProductVariant/" + id,
        displayName: "Tee " + id,
        sku: "size-" + id,
        price: "15.00",
        inventoryItem: { tracked: true },
        inventoryPolicy: protectedOffer ? "CONTINUE" : "DENY",
        sellableOnlineQuantity: id === "11" ? 0 : stock,
        sellingPlanGroups: { nodes: [] },
        product: {
          id: "gid://shopify/Product/8",
          handle: "tee",
          variantsCount: { count: 2 },
          requiresSellingPlan: protectedOffer,
          onlineStoreUrl: dest + "/products/tee",
        },
      })),
    },
  }));
  if (protectedOffer)
    d.run(
      "INSERT INTO protections SELECT shop,id FROM items WHERE shop=?",
      shop,
    );
  return d.one("select * from items where id='11' and shop=?", shop);
}
function authenticated() {
  const claims = {
    dest,
    iss: dest + "/admin",
    sub: "1",
    exp: Math.floor(Date.now() / 1000) + 120,
    aud: "client",
  };
  const staff = {
    associated_user: { id: 1 },
    associated_user_scope:
      "write_products,read_inventory,write_purchase_options",
  };
  const { app, d } = build(env, () => ({
    session: { decodeSessionToken: async () => claims },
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
  return {
    d,
    post: (path, payload) =>
      request(app).post(path).set("Authorization", "Bearer QA").send(payload),
  };
}
test("PS-05-06/07/08 both admin routes reject finite, guest, deposit or mixed terms before Shopify work", async (t) => {
  const { d, post } = authenticated();
  await seed(d);
  let calls = 0;
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async () => {
    calls++;
    throw Error("No remote requests expected");
  };
  for (const path of ["/admin", "/admin/plans"]) {
    const extra = path === "/admin" ? {} : { resource };
    const change = {
      action: "changeDate",
      id: "11",
      date,
      previous: "2099-01-01",
      plan: "321",
    };
    for (const command of [
      draft,
      activation,
      { ...activation, action: "protect" },
      ...(extra.resource ? [change] : []),
    ]) {
      for (const terms of unsupported) {
        const response = await post(path, {
          ...command,
          ...extra,
          ...terms,
        }).expect(400);
        assert.equal(response.body.error, "unsupported_terms");
      }
    }
  }
  await post("/admin", { ...draft, resource }).expect(400);
  assert.equal(calls, 0);
  assert.equal(d.all("select * from draft_history").length, 0);
  assert.equal(d.all("select * from offer_changes").length, 0);
  assert.equal(d.all("select * from pending_plans").length, 0);
});
test("PS-17-04 direct draft, batch and publication APIs cannot silently reinterpret capacity or charge settings", async () => {
  const d = database(":memory:");
  const item = await seed(d);
  const rows = [{ id: "11", sku: "size-11", date }];
  const batch = { action: "batchDrafts", name: "March", rows };
  for (const terms of unsupported) {
    assert.throws(
      () => saveDraft(d, shop, item, { ...draft, ...terms }),
      /unsupported_terms/,
    );
    assert.throws(() =>
      batchDrafts(d, shop, "1", { ...batch, ...terms }, env.DATA_KEY),
    );
    assert.throws(() =>
      batchDrafts(
        d,
        shop,
        "1",
        { ...batch, rows: [{ ...rows[0], ...terms }] },
        env.DATA_KEY,
      ),
    );
  }
  assert.equal(d.all("select * from draft_history").length, 0);
  saveDraft(d, shop, item, draft);
  for (const terms of unsupported)
    await assert.rejects(
      guardOffer(d, shop, item, { ...activation, ...terms }, {}),
      /unsupported_terms/,
    );
  for (const capacity of [1, 5, "true", { cap: 2 }, null, false])
    await assert.rejects(
      guardOffer(d, shop, item, { ...activation, capacity }, {}),
      /capacity_required/,
    );
  assert.equal(d.all("select * from offer_changes").length, 0);
});
test("PS-05-06/07 mixed, missing and unverified stock block protection, publication and the lower-level Shopify writer", async () => {
  let writes = 0;
  const transport = async () => {
    writes++;
    throw Error("Unexpected write");
  };
  for (const [action, protectedOffer] of [
    ["protect", false],
    ["publish", true],
  ]) {
    for (const stock of [1, null, "unlisted"]) {
      const d = database(":memory:");
      const item = await seed(
        d,
        stock === "unlisted" ? 0 : stock,
        protectedOffer,
      );
      if (stock === "unlisted")
        d.run("update items set url=null where id='12'");
      saveDraft(d, shop, item, draft);
      await assert.rejects(
        guardOffer(d, shop, item, { ...activation, action }, {}, transport),
        stock === "unlisted" && protectedOffer
          ? /unowned_protection/
          : /ineligible/,
      );
      if (protectedOffer)
        await assert.rejects(
          publish(d, shop, transport, item, date),
          /Ineligible/,
        );
      assert.equal(d.all("select * from pending_plans").length, 0);
      assert.equal(d.all("select * from offer_changes").length, 0);
    }
  }
  assert.equal(writes, 0);
});
test("PS-05-06 a sibling restock during placement invalidates the activation before any mutation", async () => {
  const d = database(":memory:"),
    item = await seed(d);
  saveDraft(d, shop, item, draft);
  let refreshes = 0;
  const verify = async (_, info) =>
    Response.json({
      ...JSON.parse(info.body),
      mounted: true,
      visible: 1,
      total: 1,
      theme: "123",
    });
  await assert.rejects(
    guardOffer(
      d,
      shop,
      item,
      activation,
      {
        PLACEMENT_URL: "https://example.test",
        PLACEMENT_TOKEN: "x".repeat(32),
      },
      verify,
      () => {
        refreshes++;
        d.run("update items set stock=1 where shop=? and id='12'", shop);
      },
    ),
    /draft_conflict/,
  );
  assert.equal(refreshes, 1);
  assert.equal(d.all("select * from offer_changes").length, 0);
  assert.equal(d.all("select * from pending_plans").length, 0);
});
test("PS-05-06/07 only a full-payment, on-fulfillment selling plan for one selected variant is constructed", async () => {
  const d = database(":memory:"),
    item = await seed(d);
  let calls = 0;
  await publish(
    d,
    shop,
    async (query, variables) => {
      calls++;
      assert.equal(query, create);
      assert.deepEqual(variables.resources, { productVariantIds: [resource] });
      assert.equal(variables.input.sellingPlansToCreate.length, 1);
      const plan = variables.input.sellingPlansToCreate[0];
      assert.equal(plan.category, "PRE_ORDER");
      assert.deepEqual(plan.billingPolicy, {
        fixed: {
          checkoutCharge: { type: "PERCENTAGE", value: { percentage: 100 } },
          remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
        },
      });
      assert.deepEqual(plan.inventoryPolicy, { reserve: "ON_FULFILLMENT" });
      assert.equal(plan.deliveryPolicy.fixed.fulfillmentTrigger, "EXACT_TIME");
      assert.doesNotMatch(
        JSON.stringify(variables),
        /"(?:cap|pool|limit|quantity|customerLimit|holds)"/i,
      );
      return {
        sellingPlanGroupCreate: {
          sellingPlanGroup: {
            id: "gid://shopify/SellingPlanGroup/5",
            sellingPlans: { nodes: [{ id: "gid://shopify/SellingPlan/321" }] },
          },
          userErrors: [],
        },
      };
    },
    item,
    date,
  );
  assert.equal(calls, 1);
  assert.equal(d.one("select plan from items where id='12'").plan, null);
});
test("PS-06-20 public status exposes only eligibility, plan, dispatch and optional cutoff metadata across stock transitions", async () => {
  const { app, d } = build(env);
  await seed(d);
  d.run(
    "update items set plan='321',groupid='g',has_group=1,eta=?,stock=-8437 where shop=? and id='11'",
    date,
    shop,
  );
  d.run("update catalog_meta set group_ref='g' where shop=? and id='11'", shop);
  const status = async (version) => {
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
    const { body } = await request(app)
      .post("/proxy/status")
      .query({ ...params, signature })
      .send({
        id: "11",
        version,
        capacity: 8437,
        pool: "something",
        remaining: 8437,
      })
      .expect(200);
    assert.doesNotMatch(
      JSON.stringify(body),
      /remaining|8437|capacit|limited|stock|quantity|pool|reserved|available/i,
    );
    return body;
  };
  assert.deepEqual(await status(1), { mail: false, plan: "321", eta: date });
  assert.deepEqual(await status(2), {
    mail: false,
    plan: "321",
    mode: "preorder",
    eta: date,
  });
  d.run("update items set stock=8437 where id='12'");
  assert.deepEqual(await status(2), { mode: "blocked", mail: false });
  assert.deepEqual(await status(1), { mail: false });
  d.run("update items set stock=0 where id='12'");
  d.run("update catalog_health set state='failed'");
  assert.deepEqual(await status(2), { mode: "blocked", mail: false });
  d.run("update items set stock=8437 where id='11'");
  assert.deepEqual(await status(2), { mode: "blocked", mail: false });
});
test("PS-06-20 default storefront and locales have no production counter or reservation guarantee, even with extraneous response fields", async (t) => {
  const liquid = read("./extensions/preorder/blocks/preorder.liquid").replace(
    /{% render 'preorder-charges'.*?%}/,
    read("./extensions/preorder/snippets/preorder-charges.liquid"),
  );
  const staticClaims =
    /inventory_quantity|data-(?:capacity|remaining|reserved)|\bonly\s+\d+\s+left\b|\d+\s+(?:units?|places?)\s+(?:left|remaining)\b|stock guaranteed|guaranteed allocation|reserved for you|réservé pour vous|reservado para ti/i;
  assert.doesNotMatch(liquid, staticClaims);
  for (const file of readdirSync(
    new URL("./extensions/preorder/locales/", import.meta.url),
  ).filter((name) => name.endsWith(".json"))) {
    const locale = JSON.parse(read("./extensions/preorder/locales/" + file));
    assert.doesNotMatch(JSON.stringify(locale), staticClaims);
  }
  const markup = liquid
    .split("{% schema")[0]
    .replace(/{%.*?%}/g, "")
    .replaceAll("{{ section.id | escape }}", "s")
    .replace("{{ product.id }}", "8")
    .replace("{{ product.selected_or_first_available_variant.id }}", "11")
    .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options")
    .replace("{{ allocation.selling_plan.id }}", "321")
    .replace(
      "{{ allocation.checkout_charge_amount | money_with_currency | strip_html | escape }}",
      "15.00 USD",
    );
  const { window: w } = new JSDOM(markup, {
    runScripts: "outside-only",
    url: dest + "/products/tee",
    pretendToBeVisual: true,
  });
  t.after(() => w.close());
  w.fetch = async () =>
    Response.json({
      mode: "preorder",
      plan: "321",
      eta: date,
      mail: true,
      remaining: 8437,
      inventoryQuantity: 8437,
      cap: 8437,
      hold: "reserved for you",
    });
  w.eval(read("./extensions/preorder/assets/stock.js"));
  await new Promise((resolve) => setImmediate(resolve));
  const block = w.document.querySelector("stock-options");
  assert.equal(block.getAttribute("data-mounted"), "true");
  assert.match(
    block.querySelector("[data-terms]").textContent,
    /Pay in full today/,
  );
  assert.match(block.textContent, /does not reserve stock/);
  assert.doesNotMatch(block.outerHTML, /8437|reserved for you/);
  assert.match(read("./admin.html"), /There is no quantity cap/);
  assert.match(
    read("./extensions/shared-admin/Plans.jsx"),
    /There is no quantity limit/,
  );
});
test("PS-06-18 signed badges return only public identifiers, earliest deadline and partial flag", async () => {
  const { app, d } = build(env);
  await seed(d);
  const path = "/proxy/badges",
    payload = { version: 2, products: ["9", "8"] };
  await request(app).post(path).send(payload).expect(401);
  const post = (body, store = shop) => {
    const params = {
      path_prefix: "/apps/stock-options",
      shop: store,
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
  for (const products of [
    [],
    ["0"],
    ["8", "8"],
    [8],
    ["9'"],
    Array.from({ length: 26 }, (_, j) => String(j + 1)),
  ]) {
    await post({ version: 2, products }).expect(400);
  }
  await post({ ...payload, shop: "other.myshopify.com" }).expect(400);
  d.run(
    "update items set plan='321',groupid='g',has_group=1,eta=?,stock=-55 where shop=? and id='11'",
    date,
    shop,
  );
  d.run("update catalog_meta set group_ref='g' where shop=? and id='11'", shop);
  const one = await post(payload).expect(200);
  assert.equal(one.headers["cache-control"], "no-store");
  assert.ok(Number.isSafeInteger(one.body.serverNow));
  assert.deepEqual(one.body, {
    serverNow: one.body.serverNow,
    badges: [
      { product: "8", partial: true, ends: Date.parse(date + "T12:00Z") },
    ],
  });
  assert.deepEqual(
    (await post(payload, "other.myshopify.com")).body.badges,
    [],
  );
  d.run(
    "update items set plan='322',groupid='h',has_group=1,eta=? where shop=? and id='12'",
    date,
    shop,
  );
  d.run("update catalog_meta set group_ref='h' where shop=? and id='12'", shop);
  const ends = Date.now() + 90000;
  d.run("insert into end_schedule values(?,'12','322',?)", shop, ends);
  assert.deepEqual((await post(payload)).body.badges, [
    { product: "8", partial: false, ends },
  ]);
  d.run("update end_schedule set ends=1");
  assert.deepEqual((await post(payload)).body.badges, one.body.badges);
  for (const stmt of [
    "update items set stock=1 where id='12'",
    "update items set stock=null",
    "update items set url=null where id='12'",
    "update items set variant_count=1 where id='11'",
    "update catalog_meta set group_ref='wrong'",
    "delete from protections where id='12'",
    "delete from protections where id='11'",
    "update catalog_health set completed=0",
    "update catalog_health set state='syncing'",
    "update catalog_health set completed=completed+100000",
  ]) {
    d.run("savepoint stale");
    d.run(stmt);
    assert.deepEqual((await post(payload)).body.badges, [], stmt);
    d.run("rollback to stale");
    d.run("release stale");
  }
});
