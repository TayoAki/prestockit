import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { JSDOM } from "jsdom";
import request from "supertest";
import { vault, expireRecords } from "./db.js";
import { build } from "./server.js";
import { paidTags } from "./tag-inbox.js";
import { signingGate, acceptanceReview } from "./agreement.js";
import { orderTagQueries } from "./order-tags.js";
import { privacyExport } from "./privacy-export.mjs";
import { checkExport } from "./privacy-check.mjs";

const shop = "themelizard.myshopify.com";
const gid = (n) => "gid://shopify/Order/" + n;
async function fixture(t, enabled = true) {
  const dir = mkdtempSync(join(tmpdir(), "ps-tagtest-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    NODE_ENV: "staging",
    DB_PATH: join(dir, "test.sqlite"),
    ORDER_TAGS: enabled ? "1" : "0",
    ACCEPTANCE_MODE: "test",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
  };
  const key = env.DATA_KEY,
    v = vault(Buffer.from(key, "base64"));
  const actor = {
    id: "1",
    email: "owner@example.test",
    account_owner: true,
    email_verified: true,
  };
  const api = {
    session: {
      decodeSessionToken: async (token) => ({
        sub: token === "staff" ? "2" : "1",
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async ({ sessionToken }) => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user: sessionToken === "staff" ? { id: "2" } : actor,
            associated_user_scope:
              "read_inventory,write_products,write_purchase_options," +
              (sessionToken === "readonly" ? "read_orders" : "write_orders"),
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest: r }) => ({
        valid: r.get("x-fixture") === "signed",
      }),
    },
  };
  const { app, d } = build(env, () => api);
  const signing = signingGate(env, d, v);
  const revision = acceptanceReview(true).revision;
  const since = Date.now() - 100000;
  const anchor = new Date(since).toISOString();
  const writes = [];
  let created = since + 30000;
  let unavailable = false;
  const g = async (q, args) => {
    if (q === orderTagQueries.access)
      return {
        shop: { myshopifyDomain: shop },
        currentAppInstallation: {
          id: "gid://shopify/AppInstallation/12",
          createdAt: anchor,
          accessScopes: [{ handle: "write_orders" }],
        },
      };
    if (q === orderTagQueries.order) {
      if (unavailable) throw Error("temporary");
      const at = new Date(created).toISOString();
      return {
        order: {
          id: args.id,
          createdAt: at,
          updatedAt: at,
          test: true,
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
    assert.equal(q, orderTagQueries.add);
    writes.push(args);
    return {
      tagsAdd: {
        node: { id: args.id, tags: ["existing", "PreStockIt:PaidPreorder"] },
        userErrors: [],
      },
    };
  };
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
    return Response.json({ data: await g(query, variables) });
  };
  const admin = (mode, details = {}, token = "owner") =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + token)
      .send({ action: "orderTags", mode, ...details });
  const hook = (id, ok = true, domain = shop, topic = "orders/paid", payload) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", domain)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", ok ? "signed" : "invalid")
      .send(payload || { admin_graphql_api_id: gid(id) });
  d.run("insert into stores(shop) values(?)", shop);
  d.run("update installations set installed=? where shop=?", since, shop);
  d.run("insert into plans values(?,?)", shop, "77");
  await admin("status").expect(403);
  signing.forShop(shop).handle(shop, { owner: actor }, "agreementStart", {
    authorized: true,
    reviewedShop: shop,
    revision,
  });
  async function start() {
    const { body: before } = await admin("status").expect(200);
    const args = { order: "123", revision: before.revision };
    const { body: preview } = await admin("preview", args).expect(200);
    assert.equal(preview.matched, 1, preview.reason);
    const { body: r } = await admin("enable", {
      ...args,
      proof: preview.proof,
    }).expect(200);
    assert.equal(r.enabled, true);
    created = Date.now();
    assert.equal(writes.length, 0);
  }
  const inbox = paidTags(d, v, env, signing);
  return {
    d,
    dir,
    key,
    writes,
    start,
    admin,
    hook,
    tick: (time) => inbox.tick(shop, g, time),
    fail: () => {
      unavailable = true;
    },
    queue: () => d.all("select * from order_tag_inbox where shop=?", shop),
  };
}
test("PS-08-21 disabled routes, unsigned events and unapproved owners cannot enable a rule", async (t) => {
  const { admin, hook, queue } = await fixture(t, false);
  await admin("status").expect(404);
  await hook(42).expect(400);
  assert.equal(queue().length, 0);
});
test("PS-08-21 eligible paid order webhooks are durable, scope-gated, and replay-safe", async (t) => {
  const { admin, hook, queue, start, tick, writes } = await fixture(t);
  await admin("status", {}, "staff").expect(403);
  await admin("preview", { order: "123", revision: 0 }, "readonly").expect(403);
  await hook(501).expect(200);
  assert.equal(queue().length, 0);
  await start();
  await hook(501, false).expect(401);
  await hook(501, true, "other.myshopify.com").expect(401);
  await hook("invalid").expect(200);
  assert.equal(queue().length, 0);
  await hook(501).expect(200);
  await hook(501).expect(200);
  assert.equal(queue().length, 1);
  assert.doesNotMatch(JSON.stringify(queue()), /gid:|@|Order\//);
  await tick();
  await hook(501);
  await tick();
  assert.equal(queue().length, 0);
  assert.deepEqual(writes, [
    { id: gid(501), tags: ["PreStockIt:PaidPreorder"] },
  ]);
  await hook(502);
  const { body: r } = await admin("status").expect(200);
  await admin(
    "disable",
    { proof: r.disableProof, revision: r.revision },
    "readonly",
  ).expect(200);
  assert.equal(queue().length, 0);
  await tick();
  assert.equal(writes.length, 1);
});
test("PS-08-21 pending and processed order tags follow privacy exports, erasure, replay and uninstall", async (t) => {
  const f = await fixture(t);
  await f.start();
  await f.hook(550);
  await f.tick();
  await f.hook(551);
  await f.hook(552);
  const customer = { id: 50, email: "qa@example.test" };
  await f
    .hook(0, true, shop, "customers/data_request", {
      customer,
      data_request: { id: 7 },
      orders_requested: [550, 551],
    })
    .expect(200);
  const path = join(f.dir, "test.sqlite");
  const out = join(f.dir, "out.json");
  privacyExport(path, f.key, shop, "7", out);
  const result = JSON.parse(readFileSync(out));
  assert.deepEqual(
    result.orderTagging.map((r) => [r.orderId, r.status]),
    [
      ["550", "applied"],
      ["551", "queued"],
    ],
  );
  assert.equal(checkExport(path, f.key, shop, "7").verified, true);
  await f
    .hook(0, true, shop, "customers/redact", {
      customer,
      orders_to_redact: [550, 551],
    })
    .expect(200);
  await f.hook(550);
  await f.hook(551);
  assert.equal(f.queue().length, 1);
  await f.tick();
  assert.deepEqual(
    f.writes.map((w) => w.id),
    [gid(550), gid(552)],
  );
  await f.hook(553);
  await f.hook(0, true, shop, "app/uninstalled", {}).expect(200);
  for (const table of [
    "order_tag_runs",
    "order_tag_inbox",
    "order_tag_rules",
    "order_tag_erasures",
  ])
    assert.equal(f.d.one("select count(*) n from " + table).n, 0);
});
test("PS-08-21 failed reads back off, discard encrypted references and expire", async (t) => {
  const f = await fixture(t);
  await f.start();
  await f.hook(600);
  f.fail();
  const now = Date.now();
  for (let i = 0; i < 5; i++) await f.tick(now + i * 3600000);
  assert.equal(f.queue()[0].payload, null);
  assert.equal(f.writes.length, 0);
  expireRecords(f.d, shop, now + 2 * 86400000);
  assert.equal(f.queue().length, 0);
});

test("PS-08-21 merchant rule UI confirms one future action and clears superseded approvals", async (t) => {
  const f = await fixture(t);
  const w = new JSDOM(
    "<main></main>" + readFileSync("tag-admin.html", "utf8"),
    { runScripts: "dangerously" },
  ).window;
  t.after(() => w.close());
  const parent = w.document.querySelector("main"),
    scope = {
      orderTags: { testsOnly: true },
      canManagePlan: true,
      billing: { allowed: true },
    };
  w.renderOrderTags(parent, { ...scope, canManagePlan: false }, () =>
    assert.fail("permission"),
  );
  assert.equal(parent.children.length, 0);
  let pending,
    viewer = "owner";
  const submit = ({ mode, ...args }) =>
    (pending = (async () => {
      const response = await f.admin(mode, args, viewer);
      assert.equal(response.status, 200);
      return response.body;
    })());
  w.renderOrderTags(parent, scope, submit);
  const box = parent.querySelector("details");
  const toggled = () =>
    new Promise((resolve) =>
      box.addEventListener("toggle", resolve, { once: true }),
    );
  const opened = toggled();
  box.open = true;
  await opened;
  await pending;
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(box.querySelector("input"), box.textContent);
  const find = (selector) => box.querySelector(selector);
  const button = (label) =>
    [...box.querySelectorAll("button")].find((b) => b.textContent === label);
  const flush = async () => {
    await pending;
    await new Promise((r) => setImmediate(r));
  };
  const preview = async () => {
    find("input").value = "123";
    button("Preview rule").click();
    await flush();
    const enable = button("Enable automatic tagging");
    assert.ok(enable.disabled);
    find("[type=checkbox]").click();
    assert.equal(enable.disabled, false);
    return enable;
  };
  const removed = await preview();
  const field = find("input");
  field.value = "321";
  field.dispatchEvent(new w.Event("input"));
  removed.click();
  await flush();
  assert.equal(button("Enable automatic tagging"), undefined);
  const active = await preview();
  active.click();
  await flush();
  assert.match(box.textContent, /On for eligible new orders/);
  assert.equal(f.writes.length, 0);
  viewer = "readonly";
  button("Refresh tagging status").click();
  await flush();
  assert.match(box.textContent, /Rule enabled.*may continue/);
  assert.doesNotMatch(box.textContent, /Paused/);
  button("Stop automatic tagging").click();
  await flush();
  assert.match(box.textContent, /Off\. Orders will stay unchanged/);
  const closed = toggled();
  box.open = false;
  await closed;
  assert.equal(box.querySelectorAll("input").length, 0);
});
