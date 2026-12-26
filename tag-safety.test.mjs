import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { build } from "./server.js";
import { database, vault } from "./db.js";
import { delayOrderTag } from "./mail.js";
import {
  orderTags,
  tagPaidOrder,
  tagErased,
  orderTagQueries,
} from "./order-tags.js";
import { paidTags } from "./tag-inbox.js";
import { privacyExport } from "./privacy-export.mjs";

const shop = "themelizard.myshopify.com",
  sibling = "second.myshopify.com";
const gid = (id) => "gid://shopify/Order/" + id;
const asISO = (value) => new Date(value).toISOString();
const key = () => randomBytes(32).toString("base64");
const exact = "9007199254740993",
  neighbor = "9007199254740992";

// Deliver an ordinary numeric order reference as written on the wire without
// first converting the order ID to a JavaScript Number in the fixture itself.
function privacy(t) {
  const dir = mkdtempSync(join(tmpdir(), "ps-tag-precision-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    NODE_ENV: "staging",
    DB_PATH: join(dir, "test.sqlite"),
    ORDER_TAGS: "1",
    ACCEPTANCE_MODE: "test",
    DATA_KEY: key(),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
  };
  const { app, d } = build(env, () => ({
    webhooks: { validate: async () => ({ valid: true }) },
  }));
  const marker = (tenant, id) => delayOrderTag(env.DATA_KEY, tenant, gid(id));
  for (const tenant of [shop, sibling]) {
    d.run("insert into stores(shop) values(?)", tenant);
    d.run(
      "insert into order_tag_rules(shop,generation,revision,enabled,active_from,agreement,installation) select shop,generation,1,1,?,?,? from installations where shop=?",
      Date.now() - 60000,
      "qa",
      "fixture",
      tenant,
    );
    for (const id of [exact, neighbor]) {
      d.run(
        "insert into orders(shop,id,units) values(?,?,?)",
        tenant,
        id,
        id === exact ? 5 : 7,
      );
      d.run(
        "insert into order_tag_runs(shop,order_tag,created,state,revision) values(?,?,?,?,1)",
        tenant,
        marker(tenant, id),
        Date.now(),
        id === exact ? "applied" : "review",
      );
    }
  }
  function hook(kind) {
    const redact = kind === "redact";
    const json =
      '{"customer":{"id":82,"email":"fixture@example.test"},' +
      (redact
        ? '"orders_to_redact"'
        : '"data_request":{"id":72},"orders_requested"') +
      ":[" +
      exact +
      "]}";
    return request(app)
      .post("/hooks")
      .set("Content-Type", "application/json")
      .set("X-Shopify-Topic", "customers/" + kind)
      .set("X-Shopify-Shop-Domain", shop)
      .send(json)
      .expect(200);
  }
  return { d, env, dir, hook };
}

test("PS-08-21 exact Shopify integers survive customer data request and order tag handoff", async (t) => {
  const { env, dir, hook } = privacy(t);
  await hook("data_request");
  const out = join(dir, "records.json");
  privacyExport(env.DB_PATH, env.DATA_KEY, shop, "72", out);
  const data = JSON.parse(readFileSync(out, "utf8"));
  assert.deepEqual(
    data.orderTagging.map((r) => [r.orderId, r.status]),
    [[exact, "applied"]],
  );
  assert.deepEqual(data.orders, [{ orderId: exact, units: 5 }]);
  assert.doesNotMatch(
    JSON.stringify(data),
    /9007199254740992|order_tag|generation|fixture.*revision/,
  );
});
test("PS-08-21 erasure suppresses only the exact order, preserving adjacent IDs and another store", async (t) => {
  const { d, env, hook } = privacy(t);
  await hook("redact");
  assert.deepEqual(
    d.all("select id from orders where shop=?", shop).map((r) => r.id),
    [neighbor],
  );
  assert.equal(tagErased(d, shop, env, exact), true);
  assert.equal(tagErased(d, shop, env, neighbor), false);
  assert.equal(tagErased(d, sibling, env, exact), false);
  assert.equal(
    d.one("select state from order_tag_runs where shop=?", shop).state,
    "review",
  );
  assert.equal(
    d.one("select count(*) n from order_tag_runs where shop=?", sibling).n,
    2,
  );
});
const day = 86400000,
  agreement = "approved-v1";
async function queue(t) {
  const env = { NODE_ENV: "test", DATA_KEY: key(), ORDER_TAGS: "1" };
  const d = database(":memory:"),
    v = vault(Buffer.from(env.DATA_KEY, "base64"));
  const inbox = paidTags(d, v, env, {
    accepted: () => true,
    forShop: () => ({ revision: agreement }),
  });
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  const changes = [],
    reads = [],
    controls = {};
  const api = (tenant) => async (q, args) => {
    reads.push(q);
    if (q === orderTagQueries.access)
      return {
        shop: { myshopifyDomain: tenant },
        currentAppInstallation: {
          id: "gid://shopify/AppInstallation/1",
          createdAt: asISO(base - 30000),
          accessScopes: [{ handle: "write_orders" }],
        },
      };
    if (q === orderTagQueries.order) {
      if (controls.hold) await controls.hold();
      const created = asISO(args.id === gid("41") ? base - 1000 : base);
      return {
        order: {
          id: args.id,
          createdAt: created,
          updatedAt: created,
          test: true,
          cancelledAt: null,
          displayFinancialStatus: "PAID",
          tags: [],
          lineItems: {
            nodes: [
              {
                id: "gid://shopify/LineItem/1",
                currentQuantity: 1,
                sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/17" },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      };
    }
    assert.equal(q, orderTagQueries.add);
    changes.push([tenant, args.id]);
    return {
      tagsAdd: { node: { id: args.id, tags: args.tags }, userErrors: [] },
    };
  };
  const base = time;
  for (const tenant of [shop, sibling]) {
    d.run("insert into stores(shop) values(?)", tenant);
    d.run(
      "update installations set installed=? where shop=?",
      base - 30000,
      tenant,
    );
    d.run("insert into plans values(?,'17')", tenant);
    const preview = {
      action: "orderTags",
      mode: "preview",
      order: "41",
      revision: 0,
    };
    const g = api(tenant);
    const { proof } = await orderTags(
      d,
      tenant,
      g,
      "owner",
      env,
      preview,
      agreement,
    );
    const enabled = await orderTags(
      d,
      tenant,
      g,
      "owner",
      env,
      { ...preview, mode: "enable", proof },
      agreement,
    );
    assert.ok(enabled.enabled);
  }
  reads.length = 0;
  return {
    d,
    inbox,
    env,
    changes,
    reads,
    controls,
    api,
    advance: (ms) => (time += ms),
  };
}

test("PS-08-21 expired paid events cannot start Shopify reads or claim a mutation", async (t) => {
  const { d, env, api, reads, changes } = await queue(t);
  const result = await tagPaidOrder(
    d,
    shop,
    api(shop),
    env,
    "42",
    agreement,
    1,
    Date.now(),
  );
  assert.equal(result.state, "ignored");
  assert.equal(reads.length, 0);
  assert.equal(changes.length, 0);
});
test("PS-08-21 paid event expiry during a Shopify read prevents a late mutation and recording a run", async (t) => {
  const { d, inbox, api, advance, controls, changes } = await queue(t);
  inbox.accept(shop, gid("42"), asISO(Date.now()));
  advance(day - 1);
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  controls.hold = () => {
    started.resolve();
    return finish.promise;
  };
  const pending = inbox.tick(shop, api(shop));
  await started.promise;
  advance(1);
  finish.resolve();
  await pending;
  assert.deepEqual(changes, []);
  assert.equal(d.one("select count(*) n from order_tag_runs").n, 0);
});
test("PS-08-21 overlapping workers and identical IDs in two shops each produce only their own confirmed mutation", async (t) => {
  const { d, inbox, api, changes } = await queue(t);
  for (const tenant of [shop, sibling]) {
    inbox.accept(tenant, gid("42"), asISO(Date.now()));
    inbox.accept(tenant, gid("42"), asISO(Date.now()));
  }
  await Promise.all(
    [shop, sibling, shop, sibling].map((tenant) =>
      inbox.tick(tenant, api(tenant)),
    ),
  );
  assert.deepEqual(
    changes.sort(),
    [
      [shop, gid("42")],
      [sibling, gid("42")],
    ].sort(),
  );
  assert.equal(
    d.one("select count(distinct order_tag) n from order_tag_runs").n,
    2,
  );
  assert.equal(d.one("select count(*) n from order_tag_inbox").n, 0);
});

test("PS-08-21 time spent verifying final write permission cannot extend an order's expiry", async (t) => {
  const { d, api, env, advance, changes } = await queue(t);
  const client = api(shop);
  let auth = 0;
  const g = async (q, args) => {
    const result = await client(q, args);
    if (q === orderTagQueries.access && ++auth === 2) advance(5);
    return result;
  };
  const stale = await tagPaidOrder(
    d,
    shop,
    g,
    env,
    "42",
    agreement,
    1,
    Date.now() + 5,
  );
  assert.equal(auth, 2);
  assert.equal(stale.state, "ignored");
  assert.equal(changes.length, 0);
  assert.equal(d.one("select count(*) n from order_tag_runs").n, 0);
});

test("PS-08-21 overlapping workers reaching the same paid event after lease expiry cannot duplicate a write", async (t) => {
  const { d, inbox, api, changes, advance, controls } = await queue(t);
  inbox.accept(shop, gid("42"), asISO(Date.now()));
  const started = Promise.withResolvers(),
    finish = Promise.withResolvers();
  controls.hold = () => {
    started.resolve();
    return finish.promise;
  };
  const pending = inbox.tick(shop, api(shop));
  await started.promise;
  controls.hold = null;
  advance(5 * 60000 + 1);
  await inbox.tick(shop, api(shop));
  finish.resolve();
  await pending;
  assert.deepEqual(changes, [[shop, gid("42")]]);
  assert.equal(d.one("select count(*) n from order_tag_runs").n, 1);
  assert.equal(d.one("select count(*) n from order_tag_inbox").n, 0);
});
