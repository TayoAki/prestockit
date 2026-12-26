import test from "node:test";
import assert from "node:assert/strict";
import { vault, database } from "./db.js";
const v = vault(Buffer.alloc(32));
test("ciphertext bound to shop", () => {
  const x = v.seal("a", "secret");
  assert.equal(v.open("a", x), "secret");
  assert.throws(() => v.open("b", x));
});
test("tenant deletion isolates identical variant IDs", () => {
  const d = database(":memory:");
  for (const s of ["a", "b"]) {
    d.run("insert into stores(shop) values(?)", s);
    d.run("insert into items(shop,id) values(?,?)", s, "1");
  }
  d.run("delete from stores where shop='a'");
  assert.equal(d.one("select shop from items").shop, "b");
});
import { sync, publish, client } from "./shop.js";
test("SDK rejects unsigned sessions", async () => {
  const api = client({
    APP_URL: "https://example.org",
    SHOPIFY_API_KEY: "test",
    SHOPIFY_API_SECRET: "test",
  });
  await assert.rejects(api.session.decodeSessionToken("invalid"));
});
test("sync and publish a tracked variant once", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values('s')");
  await sync(d, "s", async () => ({
    productVariants: {
      nodes: [
        {
          id: "gid://shopify/ProductVariant/2",
          sellingPlanGroups: { nodes: [] },
          displayName: "Blue",
          inventoryItem: { tracked: true },
          inventoryPolicy: "CONTINUE",
          sellableOnlineQuantity: 0,
          product: {
            variantsCount: { count: 1 },
            requiresSellingPlan: true,
            onlineStoreUrl: "https://example.org",
          },
        },
      ],
      pageInfo: { hasNextPage: false },
    },
  }));
  const item = () => d.one("select * from items");
  const g = async (q, x) => {
    assert.equal(
      x.input.sellingPlansToCreate[0].billingPolicy.fixed.checkoutCharge.value
        .percentage,
      100,
    );
    return {
      sellingPlanGroupCreate: {
        sellingPlanGroup: {
          id: "g",
          sellingPlans: { nodes: [{ id: "gid://shopify/SellingPlan/3" }] },
        },
        userErrors: [],
      },
    };
  };
  await publish(d, "s", g, item(), "2099-04-01");
  assert.equal(item().plan, "3");
  await assert.rejects(publish(d, "s", g, item(), "2099-04-01"));
});
import { notifications } from "./alerts.js";
test("deduplicate signups, retry failed delivery, erase address and handle replay", async () => {
  const d = database(":memory:"),
    n = notifications(d, v, { DATA_KEY: "test", QA_INBOX: "me@example.org" });
  d.run("insert into stores(shop) values('a')");
  d.run(
    "insert into items(shop,id,url,title,stock) values('a','1','https://example.org','Blue',0)",
  );
  for (const email of ["me@example.org", "ME@example.org"])
    n.subscribe("a", "1", email);
  assert.equal(d.one("select count(*) n from alerts").n, 1);
  let calls = 0;
  const deliver = async () =>
    ++calls > 1
      ? Response.json({ id: "receipt" })
      : new Response("", { status: 429 });
  await n.send("a", deliver);
  assert.equal(calls, 0);
  n.hook("a", "inventory_levels/update", {});
  d.run("update items set stock=1");
  await n.send("a", deliver);
  await n.send("a", deliver);
  assert.equal(calls, 1);
  d.run("update alerts set retry=0");
  await n.send("a", deliver);
  await n.send("a", deliver);
  assert.equal(calls, 2);
  assert.equal(d.one("select email from alerts").email, "");
  n.hook("a", "app/uninstalled", {});
  assert.equal(d.one("select count(*) n from alerts").n, 0);
});
import { build } from "./server.js";
import request from "supertest";
test("HTTP trust boundaries", async () => {
  const { app } = build({
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32).toString("base64"),
    APP_URL: "https://example.org",
    SHOPIFY_API_KEY: "test",
    SHOPIFY_API_SECRET: "test",
  });
  await request(app)
    .get("/?shop=demo.myshopify.com")
    .expect(200, /Preorders/);
  for (const p of ["/admin", "/proxy/status", "/hooks"])
    await request(app).post(p).send({}).expect(401);
});
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
test("storefront submits the correct plan, checks allocation and restores normal variant controls", async () => {
  const html = readFileSync(
    "extensions/preorder/blocks/preorder.liquid",
    "utf8",
  )
    .split("{% schema")[0]
    .replace("{{ section.id | escape }}", "s")
    .replace("{{ routes.root_url | escape }}", "/")
    .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options");
  const { window: w } = new JSDOM(
    '<form id="product-form-s"><input name="id" value="1"><button type="submit">Buy</button></form>' +
      html,
    { runScripts: "outside-only", url: "https://shop.example.org" },
  );
  try {
    let cart,
      active = true;
    w.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.pathname.endsWith("/status"))
        return Response.json(
          active && body.id === "1" ? { plan: "3", eta: "2099-01-01" } : {},
        );
      cart = body;
      return Response.json({ items: [{}] });
    };
    w.eval(readFileSync("extensions/preorder/assets/stock.js", "utf8"));
    await new Promise((resolve) => setTimeout(resolve, 15));
    const block = w.document.querySelector("stock-options");
    assert.ok(w.document.querySelector("[data-stock-suppressed]"));
    await block.submit(true);
    assert.equal(cart.items[0].selling_plan, "3");
    assert.match(
      block.querySelector("[data-panel] [role=status]").textContent,
      /could not be confirmed/,
    );
    w.document.querySelector("[name=id]").value = "2";
    await block.update();
    assert.equal(w.document.querySelector("[data-stock-suppressed]"), null);
    assert.ok(block.querySelector("[data-panel]").hidden);
  } finally {
    w.close();
  }
});
import { entitlement } from "./billing.js";
test("beta publishing requires matching store, plan and zero price", async () => {
  const env = {
    PARTNER_ID: "123",
    PARTNER_TOKEN: "test",
    APP_ID: "1",
    APP_HANDLE: "example",
    BETA_PLAN: "beta",
  };
  const check = async (amount, domain) =>
    entitlement(
      env,
      "a.myshopify.com",
      async () => ({ shop: { id: "shop" } }),
      async () =>
        Response.json({
          data: {
            activeSubscription: {
              shop: { id: "shop", myshopifyDomain: domain },
              items: [
                {
                  handle: "beta",
                  price: { active: true, currency: "USD", amount },
                },
              ],
            },
          },
        }),
    );
  assert.ok((await check("0.00", "a.myshopify.com")).allowed);
  assert.ok(!(await check("10", "a.myshopify.com")).allowed);
  assert.ok(!(await check("0", "b.myshopify.com")).allowed);
});
import { createHmac } from "node:crypto";
test("valid Shopify proxy and webhook signatures route to one merchant", async () => {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32).toString("base64"),
    APP_URL: "https://example.org",
    SHOPIFY_API_KEY: "test",
    SHOPIFY_API_SECRET: "secret",
    RESEND_API_KEY: "test",
    QA_INBOX: "me@example.org",
    MAIL_FROM: "test@example.org",
  };
  const { app, d } = build(env);
  const shop = "demo.myshopify.com";
  d.run("insert into stores(shop) values(?)", shop);
  d.run(
    "insert into items(shop,id,stock,url) values(?,'1',0,'https://example.org')",
    shop,
  );
  const params = {
    logged_in_customer_id: "",
    path_prefix: "/apps/stock-options",
    shop,
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
  const signature = createHmac("sha256", "secret")
    .update(
      Object.entries(params)
        .map((p) => p.join("="))
        .join(""),
    )
    .digest("hex");
  await request(app)
    .post("/proxy/subscribe")
    .query({ ...params, signature })
    .send({ id: "1", email: "me@example.org" })
    .expect(202);
  assert.equal(d.one("select shop from alerts").shop, shop);
  await request(app)
    .post("/proxy/subscribe")
    .query({ ...params, signature })
    .send({ id: "1", email: "other@example.org" })
    .expect(403);
  const payload = '{"id":1}';
  await request(app)
    .post("/hooks")
    .set({
      "X-Shopify-Topic": "inventory_levels/update",
      "X-Shopify-Shop-Domain": shop,
      "X-Shopify-API-Version": "2026-10",
      "X-Shopify-Webhook-Id": "event",
      "X-Shopify-Hmac-Sha256": createHmac("sha256", "secret")
        .update(payload)
        .digest("base64"),
    })
    .type("json")
    .send(payload)
    .expect(200);
  assert.equal(d.one("select dirty from stores").dirty, 2);
});
import { sessionManager } from "./shop.js";
test("offline expiry rotates refresh token and caches the replacement", async () => {
  const d = database(":memory:");
  let count = 0;
  const api = {
    auth: {
      tokenExchange: async ({ shop }) => ({
        session: {
          shop,
          expires: new Date(Date.now() + 1000),
          accessToken: "expired",
          refreshToken: "old",
        },
      }),
      refreshToken: async ({ shop, refreshToken }) => {
        assert.equal(refreshToken, "old");
        count++;
        return {
          session: {
            shop,
            expires: new Date(Date.now() + 3600000),
            accessToken: "fresh",
            refreshToken: "next",
          },
        };
      },
    },
  };
  const access = sessionManager(api, d, v);
  await access("a", "session");
  assert.equal(await access("a"), "fresh");
  assert.equal(await access("a"), "fresh");
  assert.equal(count, 1);
  assert.equal(
    v.open("a", d.one("select token from stores").token).refreshToken,
    "next",
  );
  await assert.rejects(access("b"));
});
test("privacy request is encrypted and redaction removes the matching shop records", () => {
  const d = database(":memory:"),
    n = notifications(d, v, { DATA_KEY: "test", QA_INBOX: "me@example.org" });
  const email = "privacy@example.org";
  for (const shop of ["a", "b"]) {
    d.run("insert into stores(shop) values(?)", shop);
    d.run(
      "insert into items(shop,id,stock,url) values(?,'2',0,'https://example.org')",
      shop,
    );
    n.subscribe(shop, "2", email);
    n.hook(shop, "customers/data_request", {
      customer: { email },
      data_request: { id: 1 },
    });
  }
  assert.ok(!d.one("select payload from requests").payload.includes(email));
  n.hook("a", "customers/redact", { customer: { email } });
  assert.deepEqual(
    d.all("select shop from alerts").map((r) => r.shop),
    ["b"],
  );
  assert.deepEqual(
    d.all("select shop from requests").map((r) => r.shop),
    ["b"],
  );
  n.hook("b", "shop/redact", {});
  assert.equal(d.one("select count(*) n from requests").n, 0);
});
import { ensureInventory } from "./inventory.js";
test("updates stale tunnel once without touching unrelated subscriptions", async () => {
  const nodes = [
    { id: "other", uri: "https://host.test/other" },
    { id: "ours", uri: "https://old.test/hooks/inventory" },
  ];
  let updates = 0;
  const g = async (q, args) => {
    if (!args.id) return { webhookSubscriptions: { nodes } };
    assert.equal(args.id, "ours");
    nodes[1].uri = args.uri;
    updates++;
    return {
      webhookSubscriptionUpdate: {
        userErrors: [],
        webhookSubscription: nodes[1],
      },
    };
  };
  await ensureInventory(g, "https://new.test");
  await ensureInventory(g, "https://new.test");
  assert.equal(updates, 1);
});
test("one inventory event triggers one refresh even if delivered twice", async () => {
  const d = database(":memory:"),
    n = notifications(d, v, {});
  d.run("insert into stores(shop,dirty) values('a',0)");
  for (const path of ["/hooks", "/hooks/inventory"])
    n.hook("a", "inventory_levels/update", {}, "evt", path);
  assert.equal(d.one("select dirty from stores").dirty, 1);
  await n.tick("a", async () => ({
    productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
  }));
  assert.ok(d.one("select processed from inventory_events").processed);
  assert.equal(d.one("select dirty from stores").dirty, 0);
});
test("failed inventory refresh preserves unprocessed receipt for retry", async () => {
  const d = database(":memory:"),
    n = notifications(d, v, {});
  d.run("insert into stores(shop,dirty) values('a',0)");
  n.hook("a", "inventory_levels/update", {}, "evt", "/hooks/inventory");
  await assert.rejects(
    n.tick("a", async () => {
      throw Error("throttled");
    }),
  );
  assert.equal(d.one("select processed from inventory_events").processed, null);
  assert.equal(d.one("select dirty from stores").dirty, 1);
});
test("new installation requests an inventory webhook with the authenticated origin", async () => {
  const g = async (q, args) => {
    if (!args.uri) return { webhookSubscriptions: { nodes: [] } };
    assert.equal(args.uri, "https://host.test/hooks/inventory");
    return {
      webhookSubscriptionCreate: {
        userErrors: [],
        webhookSubscription: { uri: args.uri },
      },
    };
  };
  await ensureInventory(g, "https://host.test/");
  await assert.rejects(ensureInventory(g, "http://host.test"));
});
import { report, recent } from "./reports.js";
import { graphql } from "./shop.js";
test("native plan reports separate test orders and paginate without trusting tags", async () => {
  const d = database(":memory:");
  for (const key of ["a", "b"]) {
    d.run("insert into stores(shop) values(?)", key);
    d.run("insert into plans values(?,?)", key, key);
  }
  const line = (id) => ({
    quantity: 2,
    sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/" + id },
  });
  const page = (nodes, after) => ({
    nodes,
    pageInfo: { hasNextPage: !!after, endCursor: after },
  });
  const g = async (q, x) =>
    q !== recent
      ? { order: { lineItems: page([line("a")]) } }
      : {
          orders: x.after
            ? page([{ test: true, lineItems: page([line("a")]) }])
            : page(
                [
                  {
                    id: "1",
                    test: false,
                    lineItems: page(
                      [
                        line("b"),
                        { quantity: 99, properties: { _preorder_plan: "a" } },
                      ],
                      "more",
                    ),
                  },
                ],
                "next",
              ),
        };
  assert.deepEqual(await report(d, "a", g), { orders: 1, units: 2, tests: 1 });
});
test("read throttling retries boundedly but plan mutations are never replayed", async () => {
  let calls = 0;
  const g = graphql(
    "sample.myshopify.com",
    "test",
    async () =>
      ++calls === 1
        ? new Response("", { status: 429 })
        : calls === 2
          ? Response.json({ errors: [{ extensions: { code: "THROTTLED" } }] })
          : Response.json({ data: { ok: true } }),
    async () => {},
  );
  assert.ok((await g("query Lookup { shop { id } }", {})).ok);
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(g("mutation Change { test }", {}));
  assert.equal(calls, 1);
});
test("catalog paginates 5000 variants, preserves the snapshot on failure and excludes deleted variants", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values('a')");
  const page = (n, next) => ({
    productVariants: {
      nodes: Array.from({ length: 100 }, (_, i) => ({
        id: String(n * 100 + i),
        displayName: "SKU",
        product: {
          requiresSellingPlan: true,
          onlineStoreUrl: "https://example.org",
        },
        inventoryItem: { tracked: true },
        sellableOnlineQuantity: 1,
        inventoryPolicy: "DENY",
      })),
      pageInfo: { hasNextPage: next, endCursor: String(n + 1) },
    },
  });
  await sync(d, "a", async (q, x) =>
    page(Number(x.after), Number(x.after) < 49),
  );
  const count = () =>
    d.one("select count(*) n from items where url is not null").n;
  assert.equal(count(), 5000);
  await assert.rejects(
    sync(d, "a", async (q, x) => {
      if (x.after) throw Error();
      return page(0, true);
    }),
  );
  assert.equal(count(), 5000);
  await sync(d, "a", async () => page(0, false));
  assert.equal(count(), 100);
});
test("lost create response is recovered without a second plan or changed terms", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values('a')");
  d.run(
    "insert into items(shop,id,url,stock,policy,planonly,variant_count,has_group) values('a','8','https://example.org',0,'CONTINUE',1,1,0)",
  );
  const row = () => d.one("select * from items");
  let code,
    creates = 0;
  const g = async (q, v) => {
    if (v.input) {
      code = v.input.merchantCode;
      creates++;
      throw Error("Response lost");
    }
    return {
      sellingPlanGroups: {
        nodes: [{ id: "gid://shopify/SellingPlanGroup/7", merchantCode: code }],
        pageInfo: { hasNextPage: false },
      },
      productVariant: {
        sellingPlanGroups: {
          pageInfo: { hasNextPage: false },
          nodes: [
            {
              merchantCode: code,
              id: "gid://shopify/SellingPlanGroup/7",
              sellingPlans: {
                nodes: [
                  {
                    category: "PRE_ORDER",
                    id: "gid://shopify/SellingPlan/6",
                    deliveryPolicy: {
                      fulfillmentExactTime: "2099-06-01T12:00:00Z",
                    },
                  },
                ],
              },
            },
          ],
        },
      },
    };
  };
  await assert.rejects(publish(d, "a", g, row(), "2099-06-01"));
  await publish(d, "a", g, row(), "2099-06-01");
  assert.equal(creates, 1);
  assert.equal(row().plan, "6");
  assert.equal(d.one("select count(*) n from pending_plans").n, 0);
});
test("daily recipient limit preserves duplicate requests and QA delivery blocks older addresses", async () => {
  const d = database(":memory:"),
    n = notifications(d, v, { DATA_KEY: "test", QA_INBOX: "qa@example.org" });
  d.run("insert into stores(shop) values('a')");
  for (let i = 1; i <= 6; i++) {
    d.run(
      "insert into items(shop,id,url,title,stock) values('a',?,'https://example.org','Blue',0)",
      String(i),
    );
    assert.equal(
      n.subscribe("a", String(i), "other@example.org") === false,
      i === 6,
    );
  }
  assert.equal(n.subscribe("a", "1", "OTHER@example.org").changes, 0);
  d.run("update items set stock=1");
  let calls = 0;
  await n.send("a", async () => {
    calls++;
    return Response.json({ id: "receipt" });
  });
  assert.equal(calls, 0);
  assert.equal(d.one("select count(*) n from alerts where sent is null").n, 5);
});
import { protect, inspectProduct, protectProduct } from "./shop.js";
test("plan-only protection refuses sibling variants, unrelated offers and unconfirmed writes", async () => {
  const item = { id: "9", url: "https://example.org" };
  const variant = {
    product: {
      id: "p",
      variantsCount: { count: 2 },
      requiresSellingPlan: false,
      sellingPlanGroupsCount: { count: 0 },
      sellingPlanGroups: { nodes: [] },
    },
    inventoryPolicy: "DENY",
    sellableOnlineQuantity: 0,
    sellingPlanGroups: { nodes: [] },
  };
  let writes = 0;
  const g = async (q, args) => {
    if (q === inspectProduct) return { productVariant: variant };
    assert.equal(q, protectProduct);
    assert.deepEqual(args.product, { id: "p", requiresSellingPlan: true });
    writes++;
    return {
      productUpdate: {
        product: { id: "p", requiresSellingPlan: false },
        userErrors: [],
      },
    };
  };
  await assert.rejects(protect(g, item));
  variant.product.variantsCount.count = 1;
  variant.sellingPlanGroups.nodes.push({ id: "other" });
  await assert.rejects(protect(g, item));
  assert.equal(writes, 0);
  variant.sellingPlanGroups.nodes = [];
  variant.inventoryPolicy = "CONTINUE";
  await assert.rejects(protect(g, item));
  variant.inventoryPolicy = "DENY";
  variant.product.sellingPlanGroupsCount.count = 1;
  await assert.rejects(protect(g, item));
  assert.equal(writes, 0);
  variant.product.sellingPlanGroupsCount.count = 0;
  await assert.rejects(protect(g, item));
  assert.equal(writes, 1);
  variant.product.requiresSellingPlan = true;
  await protect(g, item);
  assert.equal(writes, 1);
});
test("ordinary checkout eligibility blocks publishing before Shopify writes", async () => {
  await assert.rejects(
    publish(
      null,
      "s",
      null,
      { url: "https://example.org", stock: 0, policy: "CONTINUE", planonly: 0 },
      "2099-10-10",
    ),
    /Ineligible/,
  );
});
import { restoreSales } from "./shop.js";
test("ordinary checkout restoration requires ownership, no offers and DENY", async () => {
  const d = database(":memory:"),
    item = { id: "1" };
  d.run("insert into stores(shop) values('a')");
  d.run("insert into items(shop,id) values('a','1')");
  const variant = {
    inventoryPolicy: "CONTINUE",
    product: {
      id: "p",
      variantsCount: { count: 1 },
      sellingPlanGroupsCount: { count: 0 },
      sellingPlanGroups: { nodes: [] },
      requiresSellingPlan: true,
    },
    sellingPlanGroups: { nodes: [] },
  };
  let writes = 0;
  const g = async (q, args) => {
    if (q === inspectProduct) return { productVariant: variant };
    writes++;
    assert.equal(args.product.requiresSellingPlan, false);
    return { productUpdate: { userErrors: [], product: args.product } };
  };
  await assert.rejects(restoreSales(d, "a", g, item));
  d.run("insert into protections values('a','1')");
  await assert.rejects(restoreSales(d, "b", g, item));
  await assert.rejects(restoreSales(d, "a", g, item));
  variant.inventoryPolicy = "DENY";
  await assert.rejects(restoreSales(d, "a", g, { ...item, plan: "2" }));
  variant.sellingPlanGroups.nodes.push({ id: "other" });
  await assert.rejects(restoreSales(d, "a", g, item));
  assert.equal(writes, 0);
  variant.sellingPlanGroups.nodes = [];
  await restoreSales(d, "a", g, item);
  assert.equal(writes, 1);
  assert.equal(d.one("select * from protections"), undefined);
});
test("checkout changes need a complete fresh group check on the expected product", async () => {
  assert.equal(inspectProduct.match(/\bsellingPlanGroups\s*\(/g)?.length, 2);
  const d = database(":memory:");
  const item = { id: "1", product_gid: "p", url: "https://example.org" };
  d.run("insert into stores(shop) values('a')");
  d.run("insert into items(shop,id) values('a','1')");
  d.run("insert into protections values('a','1')");
  const product = {
    id: "p",
    variantsCount: { count: 1 },
    sellingPlanGroupsCount: { count: 0 },
    sellingPlanGroups: { nodes: [] },
  };
  let writes = 0;
  for (const { variantGroups = { nodes: [] }, ...patch } of [
    { variantGroups: null },
    { variantGroups: { nodes: [null] } },
    { id: "different-product" },
    { id: undefined },
    { sellingPlanGroupsCount: null },
    { sellingPlanGroupsCount: { count: 1 } },
    { sellingPlanGroups: undefined },
    { sellingPlanGroups: { nodes: null } },
    { sellingPlanGroups: { nodes: { length: 0 } } },
    { sellingPlanGroups: { nodes: [{ id: "foreign" }] } },
    { requiresSellingPlan: undefined },
  ]) {
    let restoring = false;
    const g = async (q) => {
      if (q !== inspectProduct) writes++;
      return {
        productVariant: {
          inventoryPolicy: "DENY",
          sellableOnlineQuantity: 0,
          sellingPlanGroups: variantGroups,
          product: { ...product, requiresSellingPlan: restoring, ...patch },
        },
      };
    };
    await assert.rejects(protect(g, item), /not eligible/);
    restoring = true;
    await assert.rejects(restoreSales(d, "a", g, item), {
      name: "RestoreInventoryConflict",
    });
    assert.equal(writes, 0);
    assert.equal(d.one("select count(*) n from protections").n, 1);
  }
});

import { expirePlans, checkGroup } from "./shop.js";
test("expiry respects noon UTC, retries uncertain deletion and preserves unrelated plans", async () => {
  const d = database(":memory:");
  for (const shop of ["a", "b"]) {
    d.run("insert into stores(shop) values(?)", shop);
    d.run(
      "insert into items(shop,id,groupid,plan,eta,planonly) values(?,'1','group','22','2027-01-10',1)",
      shop,
    );
    d.run("insert into plans values(?,'22')", shop);
  }
  const group = {
    id: "group",
    products: { nodes: [] },
    productVariants: { nodes: [{ id: "gid://shopify/ProductVariant/1" }] },
    sellingPlans: {
      nodes: [
        {
          id: "gid://shopify/SellingPlan/23",
          category: "PRE_ORDER",
          deliveryPolicy: { fulfillmentExactTime: "2027-01-10T12:00Z" },
        },
      ],
    },
  };
  let calls = 0,
    deletes = 0;
  const g = async (q) => {
    calls++;
    if (q === checkGroup) return { sellingPlanGroup: deletes ? null : group };
    deletes++;
    throw Error("lost");
  };
  const now = Date.parse("2027-01-10T12:00Z");
  await expirePlans(d, "a", g, now - 1);
  assert.equal(calls, 0);
  await expirePlans(d, "a", g, now);
  assert.equal(deletes, 0);
  group.sellingPlans.nodes[0].id = "gid://shopify/SellingPlan/22";
  await expirePlans(d, "a", g, now);
  await expirePlans(d, "a", g, now);
  assert.equal(deletes, 1);
  assert.equal(d.one("select plan from items where shop='a'").plan, null);
  assert.equal(d.one("select plan from items where shop='b'").plan, "22");
  assert.equal(d.one("select count(*) n from plans").n, 2);
});
test("restock waits for ordinary sales to reopen before sending", async () => {
  const d = database(":memory:"),
    n = notifications(d, v, { DATA_KEY: "unit", QA_INBOX: "me@example.org" });
  d.run("insert into stores(shop) values('a')");
  d.run(
    "insert into items(shop,id,stock,url,planonly) values('a','1',0,'https://example.org',1)",
  );
  n.subscribe("a", "1", "me@example.org");
  let calls = 0;
  const deliver = async () => {
    calls++;
    return Response.json({ id: "receipt" });
  };
  d.run("update items set stock=4");
  await n.send("a", deliver);
  assert.equal(calls, 0);
  d.run("update items set planonly=0");
  await n.send("a", deliver);
  await n.send("a", deliver);
  assert.equal(calls, 1);
});
test("dashboard paginates all variants, resets search and requires channel consent", async () => {
  const { window: w } = new JSDOM(readFileSync("admin.html", "utf8"), {
    runScripts: "outside-only",
  });
  const items = Array.from({ length: 101 }, (_, i) => ({
    title: "Item " + i,
    id: String(i),
    stock: 0,
    policy: "DENY",
    url: "https://example.org/products/test",
    sku: "shirt-" + i,
    draft: { date: "2099-03-05", revision: 1, name: "Spring", saved: 1000 },
    has_group: 0,
    variant_count: 1,
    planonly: 0,
  }));
  const actions = [];
  w.shopify = { idToken: async () => "test" };
  w.fetch = async (_, opts) => {
    actions.push(JSON.parse(opts.body));
    return {
      ok: true,
      json: async () => ({
        items,
        billing: { allowed: true, mode: "test" },
        stats: { waiting: 0, sent: 0, failed: 0 },
        shop: "a",
      }),
    };
  };
  const el = (id) => w.document.getElementById(id);
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  assert.equal(el("previous").disabled, true);
  el("next").click();
  el("next").click();
  assert.equal(el("next").disabled, true);
  assert.equal(el("range").textContent, "101–101 of 101");
  el("previous").click();
  assert.equal(el("range").textContent, "51–100 of 101");
  el("search").value = "Item 100";
  el("search").oninput();
  assert.equal(el("pages").hidden, true);
  el("search").value = "SHIRT-100";
  el("search").oninput();
  assert.equal(el("list").querySelectorAll("article").length, 1);
  const button = el("list").querySelector(
    '[aria-label="Require selling plan for Item 100"]',
  );
  assert.equal(button.disabled, true);
  button.click();
  assert.equal(actions.length, 1);
  const [capacity, channels] = el("list").querySelectorAll(
    'input[type="checkbox"]',
  );
  capacity.click();
  assert.equal(button.disabled, true);
  channels.click();
  assert.equal(button.disabled, false);
  button.click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(actions[1], {
    action: "protect",
    id: "100",
    revision: 1,
    date: "2099-03-05",
    channels: true,
    capacity: true,
  });
  w.close();
});
test("product form wins over installment form and honors associated quantity and delayed checkout controls", async () => {
  const html = readFileSync(
    "extensions/preorder/blocks/preorder.liquid",
    "utf8",
  )
    .split("{% schema")[0]
    .replace("{{ section.id | escape }}", "s")
    .replace("{{ routes.root_url | escape }}", "/")
    .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options");
  const { window: w } = new JSDOM(
    `<div class="shopify-section"><form action="/cart/add"><input name="id" value="22"></form><input form="ProductForm-s" type="number" min="1" name="quantity" value="3"><form id="ProductForm-s" action="/cart/add"><select name="id"><option value="33">Ocean</option></select><button type="submit">Add</button></form>${html}</div>`,
    { runScripts: "outside-only", url: "https://shop.example.org" },
  );
  try {
    let cart;
    w.fetch = async (url, opts) => {
      const body = JSON.parse(opts.body);
      if (url.pathname.endsWith("/status"))
        return Response.json(
          body.id === "33" ? { plan: "4", eta: "2099-01-01" } : {},
        );
      cart = body;
      return Response.json({ items: [{}] });
    };
    const doc = w.document;
    const css = doc.createElement("style");
    css.textContent = readFileSync(
      "extensions/preorder/assets/stock.css",
      "utf8",
    );
    doc.head.append(css);
    w.eval(readFileSync("extensions/preorder/assets/stock.js", "utf8"));
    await new Promise((r) => setTimeout(r, 20));
    const block = doc.querySelector("stock-options"),
      late = doc.createElement("shopify-accelerated-checkout");
    doc.querySelector("#ProductForm-s").append(late);
    assert.equal(w.getComputedStyle(late).display, "none");
    await block.submit(true);
    assert.equal(cart.items[0].id, "33");
    assert.equal(cart.items[0].quantity, 3);
    cart = null;
    doc.querySelector("[name=quantity]").value = "0";
    await block.submit(true);
    assert.equal(cart, null);
    block.remove();
    assert.notEqual(w.getComputedStyle(late).display, "none");
  } finally {
    w.close();
  }
});
test("guarded product hides accelerated checkout before JavaScript without hiding a neighboring section", () => {
  const { window: w } = new JSDOM(
    "<style>" +
      readFileSync("extensions/preorder/assets/stock.css", "utf8") +
      "</style>" +
      ["data-plan-required", ""]
        .map(
          (attr) =>
            '<section class="shopify-section"><form action="/cart/add"><button type="submit">Buy</button><shopify-accelerated-checkout></shopify-accelerated-checkout></form><stock-options ' +
            attr +
            "></stock-options></section>",
        )
        .join(""),
  );
  try {
    const controls = w.document.querySelectorAll(
      "button,shopify-accelerated-checkout",
    );
    assert.deepEqual(
      [...controls].map((c) => w.getComputedStyle(c).display === "none"),
      [true, true, false, false],
    );
  } finally {
    w.close();
  }
});
import { inventoryReconciler } from "./inventory.js";
test("inventory repair after restart retries per tenant without blocking other work", async () => {
  let clock = 1,
    reads = 0;
  const reconcile = inventoryReconciler("https://host.test", () => clock);
  const g = async () => {
    if (++reads === 1) throw Error("temporary");
    return {
      webhookSubscriptions: {
        nodes: [{ uri: "https://host.test/hooks/inventory" }],
      },
    };
  };
  await reconcile("a", g);
  await reconcile("a", g);
  assert.equal(reads, 1);
  await reconcile("b", g);
  assert.equal(reads, 2);
  clock += 60000;
  await reconcile("a", g);
  await reconcile("b", g);
  assert.equal(reads, 3);
  clock += 21600000;
  await reconcile("b", g);
  assert.equal(reads, 4);
});
import { confirmAvailability } from "./alerts.js";
test("worker checks live stock again on a subsequent tick before delivering", async () => {
  const d = database(":memory:");
  let sends = 0,
    checks = 0;
  const n = notifications(
    d,
    v,
    {
      DATA_KEY: "test",
      MAIL_FROM: "qa@example.org",
      RESEND_API_KEY: "test",
      QA_INBOX: "me@example.org",
    },
    async () => {
      sends++;
      return Response.json({ id: "receipt" });
    },
  );
  d.run("insert into stores(shop,dirty) values('a',0)");
  d.run(
    "insert into items(shop,id,url,stock) values('a','1','https://example.org',0)",
  );
  n.subscribe("a", "1", "me@example.org");
  d.run("update items set stock=1");
  let qty = 0,
    only = false;
  const g = async (q, { ids }) => {
    assert.equal(q, confirmAvailability);
    assert.deepEqual(ids, ["gid://shopify/ProductVariant/1"]);
    checks++;
    return {
      nodes: [
        {
          id: ids[0],
          sellableOnlineQuantity: qty,
          inventoryItem: { tracked: true },
          product: {
            status: "ACTIVE",
            publishedAt: "2026-12-22",
            requiresSellingPlan: only,
          },
        },
      ],
    };
  };
  await n.tick("a", g);
  assert.equal(checks, 0);
  await n.tick("a", g);
  qty = 1;
  only = true;
  await n.tick("a", g);
  assert.equal(sends, 0);
  assert.equal(d.one("select attempt from alerts").attempt, 0);
  only = false;
  await n.tick("a", g);
  await n.tick("a", g);
  assert.equal(sends, 1);
  assert.equal(checks, 3);
});

test("two locations and sibling variants use online availability, not webhook quantities", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop,dirty) values('a',0)");
  let sends = 0;
  const n = notifications(
    d,
    v,
    {
      DATA_KEY: "test",
      MAIL_FROM: "qa@example.org",
      RESEND_API_KEY: "test",
      QA_INBOX: "me@example.org",
    },
    async () => {
      sends++;
      return Response.json({ id: "receipt" });
    },
  );
  const nodes = ["1", "2"].map((id) => ({
    id: "gid://shopify/ProductVariant/" + id,
    displayName: "Color " + id,
    inventoryItem: { tracked: true },
    inventoryPolicy: "CONTINUE",
    sellableOnlineQuantity: 0,
    product: {
      variantsCount: { count: 2 },
      onlineStoreUrl: "https://example.org",
      status: "ACTIVE",
      publishedAt: "2026-12-22",
      requiresSellingPlan: false,
    },
  }));
  const g = async (q, args) =>
    q === confirmAvailability
      ? { nodes: nodes.filter((x) => args.ids.includes(x.id)) }
      : { productVariants: { nodes, pageInfo: { hasNextPage: false } } };
  await sync(d, "a", g);
  for (const id of ["1", "2"]) n.subscribe("a", id, "me@example.org");
  const row = () => d.one("select * from items where id='1'");
  assert.equal(row().variant_count, 2);
  await assert.rejects(
    publish(d, "a", g, { ...row(), planonly: 1 }, "2099-01-01"),
    /Ineligible/,
  );
  const event = (location_id, eventId) =>
    n.hook(
      "a",
      "inventory_levels/update",
      { location_id, inventory_item_id: 11, available: 7 },
      eventId,
      "/hooks/inventory",
    );
  event(1, "offline");
  event(1, "offline");
  await n.tick("a", g);
  await n.tick("a", g);
  assert.equal(sends, 0);
  event(2, "online");
  nodes[0].sellableOnlineQuantity = 1;
  await n.tick("a", g);
  await n.tick("a", g);
  assert.equal(sends, 1);
  assert.equal(d.one("select id from alerts where sent is null").id, "2");
  assert.equal(d.one("select count(*) n from inventory_events").n, 2);
});

test("staging restricts admin to ThemeLizard and production still requires pricing", async () => {
  const env = {
    NODE_ENV: "staging",
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32).toString("base64"),
    APP_URL: "https://example.org",
    SHOPIFY_API_KEY: "test",
    SHOPIFY_API_SECRET: "test",
  };
  const { app } = build(env);
  await request(app).get("/health").expect(200, { ok: 1 });
  await request(app).get("/?shop=themelizard.myshopify.com").expect(200);
  await request(app).get("/?shop=other.myshopify.com").expect(400);
  assert.throws(() => build({ ...env, LOCAL_QA_INBOX: "1" }), /Staging/);
  assert.throws(() => build({ ...env, NODE_ENV: "production" }), /beta plan/);
});

test("an existing Shopify group blocks duplicate publication after migration", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values('a')");
  const entry = {
    id: "gid://shopify/ProductVariant/3",
    sellingPlanGroups: { nodes: [{ id: "group" }] },
    displayName: "Ocean",
    inventoryItem: { tracked: true },
    inventoryPolicy: "CONTINUE",
    sellableOnlineQuantity: 0,
    product: {
      variantsCount: { count: 1 },
      requiresSellingPlan: true,
      onlineStoreUrl: "https://example.org",
    },
  };
  await sync(d, "a", async () => ({
    productVariants: { nodes: [entry], pageInfo: { hasNextPage: false } },
  }));
  const item = d.one("select * from items");
  assert.equal(item.has_group, 1);
  await assert.rejects(
    publish(
      d,
      "a",
      () => assert.fail("unexpected mutation"),
      item,
      "2099-01-01",
    ),
    /existing Shopify/,
  );
  assert.equal(d.one("select count(*) n from pending_plans").n, 0);
});
import { family } from "./shop.js";
test("multi-variant protection, independent publication and product-wide restoration", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values('a')");
  const variants = ["11", "12"].map((id) => ({
    id: "gid://shopify/ProductVariant/" + id,
    displayName: id,
    inventoryItem: { tracked: true },
    inventoryPolicy: "DENY",
    sellingPlanGroups: { nodes: [] },
    sellableOnlineQuantity: 0,
    product: {
      id: "p",
      variantsCount: { count: 2 },
      onlineStoreUrl: "https://example.org",
    },
  }));
  const refresh = () =>
    sync(d, "a", async () => ({
      productVariants: { nodes: variants, pageInfo: { hasNextPage: false } },
    }));
  const item = () => d.one("select * from items where id='11'");
  let only = false;
  const productGroups = [];
  const g = async (q, a) => {
    if (q === inspectProduct)
      return {
        productVariant: {
          ...variants[0],
          product: {
            ...variants[0].product,
            requiresSellingPlan: only,
            sellingPlanGroupsCount: { count: 0 },
            sellingPlanGroups: { nodes: productGroups },
          },
        },
      };
    if (q === protectProduct) {
      only = a.product.requiresSellingPlan;
      return { productUpdate: { product: a.product, userErrors: [] } };
    }
    assert.deepEqual(a.resources.productVariantIds, [variants[0].id]);
    return {
      sellingPlanGroupCreate: {
        userErrors: [],
        sellingPlanGroup: {
          id: "g",
          sellingPlans: { nodes: [{ id: "gid://shopify/SellingPlan/4" }] },
        },
      },
    };
  };
  variants[1].sellableOnlineQuantity = 1;
  await refresh();
  await assert.rejects(protect(g, item(), family(d, "a", item())));
  variants[1].sellableOnlineQuantity = 0;
  await refresh();
  // A sibling acquired an allocation after sync. Shopify can still report a
  // product count of zero and no selling plans on the selected variant.
  productGroups.push({ id: "late-sibling-group" });
  await assert.rejects(
    protect(g, item(), family(d, "a", item())),
    /not eligible/,
  );
  assert.equal(only, false);
  productGroups.pop();
  assert.equal(await protect(g, item(), family(d, "a", item())), true);
  d.run("insert into protections select shop,id from items");
  variants.forEach((x) => (x.product.requiresSellingPlan = true));
  variants[0].inventoryPolicy = "CONTINUE";
  await refresh();
  await publish(d, "a", g, item(), "2099-01-01");
  const sibling = () => d.one("select * from items where id='12'");
  assert.equal(sibling().plan, null);
  await assert.rejects(restoreSales(d, "a", g, sibling()));
  d.run("update items set plan=null,groupid=null");
  variants[0].inventoryPolicy = "DENY";
  await refresh();
  productGroups.push({ id: "late-sibling-group" });
  await assert.rejects(restoreSales(d, "a", g, sibling()), {
    name: "RestoreInventoryConflict",
  });
  assert.equal(only, true);
  assert.equal(d.one("select count(*) n from protections").n, 2);
  productGroups.pop();
  await restoreSales(d, "a", g, sibling());
  assert.equal(only, false);
  assert.equal(d.one("select count(*) n from protections").n, 0);
});
test("health fails closed on overdue events and repeated worker failures without exposing shop details", async () => {
  const { app, d, work } = build({
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32).toString("base64"),
    APP_URL: "https://example.org",
    SHOPIFY_API_KEY: "test",
    SHOPIFY_API_SECRET: "test",
  });
  d.run("insert into stores(shop) values('a')");
  d.run(
    "insert into inventory_events(shop,event,received) values('a','evt',?)",
    Date.now() - 301000,
  );
  await request(app).get("/health").expect(503, { ok: 0 });
  d.run("update inventory_events set processed=1");
  await request(app).get("/health").expect(200, { ok: 1 });
  for (let i = 0; i < 3; i++) await work();
  await request(app).get("/health").expect(503, { ok: 0 });
  d.run("delete from stores");
  await work();
  await request(app).get("/health").expect(200, { ok: 1 });
});
test("mixed cart counts two owned plans once per order and excludes ordinary merchandise", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values('test')");
  for (const id of ["11", "12"])
    d.run("insert into plans(shop,plan) values('test',?)", id);
  const lineItems = {
    nodes: [
      { quantity: 1, sellingPlan: null },
      ...["11", "12", "13"].map((id) => ({
        quantity: 1,
        sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/" + id },
      })),
    ],
    pageInfo: { hasNextPage: false },
  };
  const g = async () => ({
    orders: {
      nodes: [
        { test: true, lineItems },
        { test: false, lineItems },
      ],
      pageInfo: { hasNextPage: false },
    },
  });
  assert.deepEqual(await report(d, "test", g), {
    orders: 1,
    units: 2,
    tests: 1,
  });
});
import { staffSession } from "./shop.js";
test("staff sessions bind Shopify identity and enforce product, inventory and order scopes", async () => {
  const shop = "example.myshopify.com";
  const session = {
    isOnline: true,
    shop,
    accessToken: "unit",
    onlineAccessInfo: {
      associated_user: { id: 9 },
      associated_user_scope:
        "read_products,read_purchase_options,read_inventory",
    },
  };
  const access = () =>
    staffSession(
      {
        auth: {
          tokenExchange: async (opts) => {
            assert.match(opts.requestedTokenType, /:online-access-token$/);
            return { session };
          },
        },
      },
      shop,
      "session",
      "9",
    );
  assert.deepEqual(await access(), {
    token: "unit",
    canEdit: false,
    canReport: false,
    canTagOrders: false,
    canFulfill: false,
  });
  session.onlineAccessInfo.associated_user_scope =
    "write_products,write_purchase_options,read_orders";
  assert.equal(await access(), null);
  session.onlineAccessInfo.associated_user_scope += ",read_inventory";
  assert.equal((await access()).canEdit, true);
  assert.equal((await access()).canReport, true);
  assert.equal((await access()).canTagOrders, false);
  session.onlineAccessInfo.associated_user_scope =
    "write_products,write_purchase_options,read_inventory,write_orders";
  assert.equal((await access()).canReport, true);
  assert.equal((await access()).canTagOrders, true);
  session.onlineAccessInfo.associated_user.id = 10;
  assert.equal(await access(), null);
  session.onlineAccessInfo.associated_user.id = 9;
  session.isOnline = false;
  assert.equal(await access(), null);
});
test("read-only dashboard hides mutations and clears stale data on permission loss", async () => {
  const { window: w } = new JSDOM(readFileSync("admin.html", "utf8"), {
    runScripts: "outside-only",
  });
  w.shopify = { idToken: async () => "test" };
  w.fetch = async () => ({
    ok: true,
    json: async () => ({
      canEdit: false,
      shop: "s",
      items: [{ title: "Slate", stock: 0, plan: "22", eta: "2099-04-01" }],
      billing: { mode: "unit", allowed: true },
      stats: { waiting: 0, sent: 0, failed: 0 },
    }),
  });
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  const list = w.document.getElementById("list");
  assert.match(list.textContent, /Read only/);
  assert.equal(list.querySelectorAll("button").length, 0);
  w.fetch = async () => ({
    status: 403,
    json: async () => ({ error: "staff_access" }),
  });
  await w.document.getElementById("sync").onclick();
  assert.equal(list.textContent, "");
  assert.match(
    w.document.getElementById("notice").textContent,
    /Access denied/,
  );
  w.close();
});

test("rotating addresses hits a persistent per-store hourly cap", () => {
  const d = database(":memory:"),
    env = { DATA_KEY: "test" },
    n = notifications(d, v, env);
  for (const shop of ["a", "b"]) {
    d.run("insert into stores(shop) values(?)", shop);
    d.run(
      "insert into items(shop,id,url,stock) values(?,'1','https://example.org',0)",
      shop,
    );
  }
  for (let i = 0; i < 500; i++)
    assert.equal(n.subscribe("a", "1", i + "@example.org").changes, 1);
  const fresh = notifications(d, v, env);
  assert.equal(fresh.subscribe("a", "1", "new@example.org"), false);
  assert.equal(fresh.subscribe("a", "1", "0@example.org").changes, 0);
  assert.equal(fresh.subscribe("b", "1", "new@example.org").changes, 1);
  d.run("update alerts set created=created-3600001 where shop='a'");
  assert.equal(fresh.subscribe("a", "1", "new@example.org").changes, 1);
});

test("stale first batch cannot starve another variant or consume attempts", async () => {
  const d = database(":memory:"),
    n = notifications(d, v, { DATA_KEY: "test", QA_INBOX: "qa@example.org" });
  d.run("insert into stores(shop) values('a')");
  for (const id of ["1", "2"])
    d.run(
      "insert into items(shop,id,url,stock) values('a',?,'https://example.org',0)",
      id,
    );
  for (let i = 0; i < 20; i++) n.subscribe("a", "1", i + "@example.org");
  n.subscribe("a", "2", "qa@example.org");
  d.run("update alerts set created=?+cast(id as integer)", Date.now() - 1000);
  d.run("update items set stock=1");
  let sent = 0;
  const g = async (_, { ids }) => ({
    nodes: ids.map((id) => ({
      id,
      inventoryItem: { tracked: true },
      sellableOnlineQuantity: id.endsWith("/2") ? 1 : 0,
      product: {
        status: "ACTIVE",
        publishedAt: "2026",
        requiresSellingPlan: false,
      },
    })),
  });
  for (let i = 0; i < 4; i++)
    await n.send(
      "a",
      async () => {
        sent++;
        return Response.json({ id: "receipt" });
      },
      g,
    );
  assert.equal(sent, 1);
  assert.equal(d.one("select sum(attempt) n from alerts where id='1'").n, 0);
});

import { alertStats } from "./alerts.js";
test("seventh failure moves pending to failed and no eighth request is made", async () => {
  const d = database(":memory:"),
    n = notifications(d, v, { DATA_KEY: "test", QA_INBOX: "qa@example.org" });
  d.run("insert into stores(shop) values('a')");
  d.run(
    "insert into items(shop,id,url,stock) values('a','1','https://example.org',0)",
  );
  n.subscribe("a", "1", "qa@example.org");
  d.run("update items set stock=1");
  const keys = [];
  for (let i = 0; i < 8; i++) {
    await n.send("a", async (_, req) => {
      keys.push(req.headers["Idempotency-Key"]);
      return { ok: false, status: 429 };
    });
    if (i < 6) assert.equal(alertStats(d, "a").waiting, 1);
    d.run("update alerts set retry=0");
  }
  assert.equal(keys.length, 7);
  assert.equal(new Set(keys).size, 1);
  assert.deepEqual(
    { ...alertStats(d, "a") },
    { sent: 0, waiting: 0, failed: 1 },
  );
  assert.equal(alertStats(d, "b").failed, 0);
});
test("large catalog survives a truncated or cyclic next sync", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values('a')");
  let pages = 0;
  await sync(d, "a", async (_, { after }) => {
    assert.equal(Number(after), pages);
    const nodes = Array.from({ length: 100 }, (_, i) => ({
      id: "gid://shopify/ProductVariant/" + (pages * 100 + i),
      displayName: "Test",
      inventoryItem: { tracked: true },
      inventoryPolicy: "DENY",
      sellableOnlineQuantity: 0,
      product: { onlineStoreUrl: "https://example.org" },
    }));
    pages++;
    return {
      productVariants: {
        nodes,
        pageInfo: { hasNextPage: pages < 100, endCursor: String(pages) },
      },
    };
  });
  for (const endCursor of [null, "repeat"])
    await assert.rejects(
      sync(d, "a", async () => ({
        productVariants: {
          nodes: [],
          pageInfo: { hasNextPage: true, endCursor },
        },
      })),
      /cursor/,
    );
  assert.equal(
    d.one("select count(*) n from items where url is not null").n,
    10000,
  );
});
test("production refuses partial billing and delivery configuration", () => {
  assert.throws(
    () =>
      build({
        NODE_ENV: "production",
        APP_URL: "https://example.org",
        BETA_PLAN: "beta",
      }),
    /Incomplete production/,
  );
});

test("losing beta access removes publish controls and preserves pause", async () => {
  const { window: w } = new JSDOM(readFileSync("admin.html", "utf8"), {
    runScripts: "outside-only",
  });
  w.shopify = { idToken: async () => "test" };
  const variant = {
    id: "1",
    title: "Cedar",
    url: "https://example.org/products/cedar",
    owned: 1,
    draft: { date: "2099-01-02", revision: 1, name: "Launch", saved: 1000 },
    stock: 0,
    planonly: 1,
    policy: "CONTINUE",
    variant_count: 1,
    has_group: 0,
  };
  w.fetch = async () =>
    Response.json({
      shop: "s",
      items: [
        variant,
        { ...variant, id: "2", title: "Pine", plan: "42", eta: "2099-01-01" },
      ],
      billing: { allowed: true, mode: "verified" },
      stats: { waiting: 0, sent: 0, failed: 0 },
    });
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  const list = w.document.getElementById("list");
  assert.equal(list.querySelector("input[type=date]").value, "2099-01-02");
  list.querySelectorAll('input[type="checkbox"]').forEach((c) => c.click());
  const url = "https://admin.shopify.com/store/s/charges/test/pricing_plans";
  w.fetch = async () =>
    Response.json(
      {
        error: "billing_access",
        billing: { allowed: false, mode: "Free beta plan required", url },
      },
      { status: 403 },
    );
  await list
    .querySelector('[aria-label="Publish preorder for Cedar"]')
    .onclick();
  assert.equal(list.querySelector("input[type=date]"), null);
  assert.ok(list.querySelector('[aria-label="Pause preorder for Pine"]'));
  assert.equal(w.document.querySelector("#billing a").href, url);
  assert.match(
    w.document.querySelector("#notice").textContent,
    /No changes made/,
  );
  w.close();
});

test("billing declines missing, inactive and ambiguous plans and does not cache old access", async () => {
  const env = {
    APP_ID: "123",
    APP_HANDLE: "preorder-and-stock-alerts",
    PARTNER_ID: "987",
    PARTNER_TOKEN: "fixture",
    BETA_PLAN: "shopify-test",
  };
  const shop = {
    id: "gid://shopify/Shop/1",
    myshopifyDomain: "themelizard.myshopify.com",
  };
  const item = {
    handle: env.BETA_PLAN,
    price: { currency: "USD", amount: "0.00", active: true },
  };
  const check = (sub) =>
    entitlement(
      env,
      shop.myshopifyDomain,
      async () => ({ shop }),
      async (url, options) => {
        assert.deepEqual(JSON.parse(options.body).variables, {
          appId: "gid://shopify/App/123",
          shopId: shop.id,
        });
        return Response.json({ data: { activeSubscription: sub } });
      },
    );
  assert.equal((await check({ shop, items: [item] })).allowed, true);
  for (const sub of [
    null,
    { shop, items: [] },
    { shop, items: [item, item] },
    // A price that does not say it is the plan's current one. Without
    // FEATURE_PLANS this is refused, as it was before the plan tiers existed.
    { shop, items: [{ ...item, price: { ...item.price, active: false } }] },
    { shop, items: [{ ...item, price: { ...item.price, active: undefined } }] },
    { shop, items: [{ ...item, price: { ...item.price, active: "true" } }] },
    { shop, items: [{ ...item, handle: "other" }] },
    // An earlier price of the plan that was not free.
    {
      shop,
      items: [
        { ...item, price: { ...item.price, active: false, amount: "5.00" } },
      ],
    },
  ])
    assert.equal((await check(sub)).allowed, false);
  await assert.rejects(
    entitlement({ NODE_ENV: "production" }, shop.myshopifyDomain),
    /Missing billing/,
  );
});

test("guarded Dawn forms stay blocked during repeated outages and retry gaps", async () => {
  const html = readFileSync(
    "extensions/preorder/blocks/preorder.liquid",
    "utf8",
  )
    .split("{% schema")[0]
    .replace(/{%.*?%}/g, "")
    .replace("{{ section.id | escape }}", "s")
    .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options");
  const { window: w } = new JSDOM(
    `<div class="shopify-section"><form id="ProductForm-s" action="/cart/add"><input name="id" value="33"></form>${html}</div>`,
    { runScripts: "outside-only", url: "https://shop.example.org" },
  );
  try {
    let retry,
      calls = 0;
    w.setInterval = () => 1;
    w.setTimeout = (fn, ms) => {
      if (ms === 30000) retry = fn;
      return 1;
    };
    w.fetch = async () =>
      ++calls <= 20
        ? new Response("", { status: 503 })
        : Response.json({ plan: "4", eta: "2099-01-01" });
    w.eval(readFileSync("extensions/preorder/assets/stock.js", "utf8"));
    await new Promise((r) => setImmediate(r));
    const block = w.document.querySelector("stock-options"),
      form = w.document.querySelector("form");
    const blocked = () =>
      assert.equal(
        form.dispatchEvent(
          new w.Event("submit", { bubbles: true, cancelable: true }),
        ),
        false,
      );
    for (let i = 0; i < 20; i++) {
      blocked();
      assert.equal(block.querySelector("[data-panel]").hidden, true);
      retry();
      blocked();
      await block.update();
    }
    assert.equal(calls, 21);
    assert.equal(block.querySelector("[data-sale]").hidden, false);
    blocked();
  } finally {
    w.close();
  }
});

test("admin HTTP blocks all viewer mutations before offline access", async () => {
  const shop = "staff.myshopify.com",
    dest = "https://" + shop;
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32).toString("base64"),
    APP_URL: "https://example.org",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
  };
  const api = client(env);
  const { SignJWT } = await import("jose");
  const jwt = await new SignJWT({
    dest,
    iss: dest + "/admin",
    aud: "fixture",
    sub: "9",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("1m")
    .sign(new TextEncoder().encode("fixture"));
  let requests = 0;
  api.auth.tokenExchange = async (opts) => {
    assert.match(opts.requestedTokenType, /:online-access-token$/);
    requests++;
    return {
      session: {
        shop,
        isOnline: true,
        accessToken: "unit",
        onlineAccessInfo: {
          associated_user: { id: 9 },
          associated_user_scope:
            "read_products,read_inventory,read_purchase_options",
        },
      },
    };
  };
  const { app, d } = build(env, () => api);
  for (const action of ["protect", "publish", "restore", "pause"]) {
    await request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + jwt)
      .send({ action, id: "1", date: "2099-01-01" })
      .expect(403, { error: "staff_access" });
  }
  assert.equal(requests, 4);
  assert.equal(d.one("select count(*) n from stores").n, 0);
});

test("confirmed rate limit retries identical encrypted payload after product rename", async () => {
  const d = database(":memory:"),
    env = {
      DATA_KEY: "test",
      QA_INBOX: "qa@example.org",
      MAIL_FROM: "qa@example.org",
    };
  const n = notifications(d, v, env);
  d.run("insert into stores(shop) values('a')");
  d.run(
    "insert into items(shop,id,url,title,stock) values('a','1','https://example.org','Blue',0)",
  );
  n.subscribe("a", "1", env.QA_INBOX);
  d.run("update items set stock=1");
  let first;
  await n.send("a", async (_, opts) => {
    first = opts;
    return new Response("", { status: 429 });
  });
  assert.ok(first);
  assert.ok(
    !d.one("select delivery from alerts").delivery.includes(env.QA_INBOX),
  );
  d.run("update items set title='Red'");
  d.run("update alerts set retry=0");
  let second;
  await notifications(d, v, env).send("a", async (_, opts) => {
    second = opts;
    return Response.json({ id: "receipt" });
  });
  assert.equal(second.body, first.body);
  assert.equal(
    second.headers["Idempotency-Key"],
    first.headers["Idempotency-Key"],
  );
  assert.equal(d.one("select delivery from alerts").delivery, null);
});

test("expired delivery retries stop before the provider deduplication window closes", async () => {
  const d = database(":memory:"),
    env = { DATA_KEY: "test", QA_INBOX: "qa@example.org" };
  const n = notifications(d, v, env);
  d.run("insert into stores(shop) values('a')");
  d.run(
    "insert into items(shop,id,url,title,stock) values('a','1','https://example.org','Blue',0)",
  );
  n.subscribe("a", "1", env.QA_INBOX);
  d.run("update items set stock=1");
  d.run(
    "update alerts set attempt=1,delivery=?",
    v.seal("a", { started: Date.now() - 23 * 3600000 }),
  );
  let calls = 0;
  await n.send("a", async () => {
    calls++;
    return Response.json({ id: "receipt" });
  });
  assert.equal(calls, 0);
  assert.equal(alertStats(d, "a").failed, 1);
  assert.equal(d.one("select email from alerts").email, "");
  assert.equal(d.one("select delivery from alerts").delivery, null);
  d.run("update items set stock=0");
  assert.equal(n.subscribe("a", "1", env.QA_INBOX).changes, 1);
  assert.equal(d.one("select attempt from alerts").attempt, 0);
});
