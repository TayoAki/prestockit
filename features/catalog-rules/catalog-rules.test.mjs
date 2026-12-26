import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { sync } from "../../shop.js";
import { targetDrafts } from "../../targeting.js";
import {
  advance,
  editorKey,
  expireJobs,
  findJob,
  limits,
  startJob,
  summary,
} from "./engine.js";

const shop = "demo.myshopify.com",
  other = "other.myshopify.com";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "catalog-rules",
);
const date = "2099-04-02";

// A fake shop catalog. Product n has two variants numbered n*10+1 and n*10+2.
function catalog(count) {
  const products = [];
  for (let n = 1; n <= count; n++)
    products.push({
      id: "gid://shopify/Product/" + n,
      title: "Style " + n,
      status: "ACTIVE",
      handle: "style-" + n,
      templateSuffix: null,
      onlineStoreUrl: "https://" + shop + "/products/style-" + n,
      publishedAt: "2025-11-09T00:00:00Z",
      requiresSellingPlan: false,
      variantsCount: { count: 2 },
      tags: n % 3 === 0 ? ["Winter", "sale"] : ["sale"],
      vendor: n % 2 === 0 ? "Acme" : "Other",
      productType: n % 5 === 0 ? "Boots" : "Shoes",
    });
  const variants = products.flatMap((product, index) =>
    [1, 2].map((v) => ({
      id: "gid://shopify/ProductVariant/" + ((index + 1) * 10 + v),
      sku: "S-" + (index + 1) + "-" + v,
      price: "20.00",
      displayName: product.title + " / " + v,
      selectedOptions: [{ name: "Size", value: String(v) }],
      product,
      inventoryItem: { tracked: true },
      inventoryPolicy: "DENY",
      sellableOnlineQuantity: 0,
      sellingPlanGroups: { nodes: [] },
    })),
  );
  return { products, variants, collection: new Set() };
}

// Answers every Shopify query the feature and the worker send. Nothing here
// reaches the network.
function shopify(store, { page = 250 } = {}) {
  const calls = [];
  const state = { fail: null };
  const slice = (list, after, size) => {
    const start = after ? Number(after) : 0;
    const nodes = list.slice(start, start + size);
    const more = start + size < list.length;
    return {
      nodes,
      pageInfo: {
        hasNextPage: more,
        endCursor: more ? String(start + size) : null,
      },
    };
  };
  const info = { currencyCode: "USD" };
  const reader = async (query, variables = {}) => {
    const name = /^\s*query\s+(\w+)/.exec(query)?.[1];
    calls.push({ name, variables });
    assert.ok(/^\s*query\b/.test(query), "only queries are sent");
    if (state.fail) {
      const error = state.fail(name);
      if (error) throw error;
    }
    if (name === "Catalog")
      return {
        shop: info,
        productVariants: slice(store.variants, variables.after, 100),
      };
    if (name === "TargetTags")
      return {
        shop: info,
        products: {
          nodes: store.products.slice(0, 250),
          pageInfo: { hasNextPage: store.products.length > 250 },
        },
      };
    if (name === "CatalogRulesScan")
      return {
        shop: info,
        products: slice(store.products, variables.after, page),
      };
    if (name === "CatalogRulesCollection")
      return {
        shop: info,
        collection: store.collectionGone
          ? null
          : {
              id: variables.id,
              title: "Spring picks",
              products: slice(
                store.products.filter((p) => store.collection.has(p.id)),
                variables.after,
                page,
              ),
            },
      };
    if (name === "TargetVariants")
      return {
        nodes: variables.ids.map(
          (id) => store.variants.find((v) => v.id === id) ?? null,
        ),
      };
    if (name === "CatalogRulesRecheck" || name === "CatalogRulesMembers")
      return {
        shop: info,
        nodes: variables.ids.map((id) => {
          const p = store.products.find((x) => x.id === id);
          return p ? { ...p, inCollection: store.collection.has(p.id) } : null;
        }),
      };
    if (name === "Access")
      return { currentAppInstallation: { accessScopes: [] } };
    if (/webhookSubscriptions/.test(query))
      return {
        webhookSubscriptions: {
          nodes: [{ id: "1", uri: "https://test.invalid/hooks/inventory" }],
        },
      };
    throw Error("Unexpected Shopify request " + name);
  };
  return { reader, calls, state };
}

async function fixture(t, { flag = "1", count = 40, tools = "1", page } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    CAMPAIGN_TOOLS: tools,
    FEATURE_CATALOG_RULES: flag,
  };
  const store = catalog(count);
  const remote = shopify(store, { page });
  // Tokens: owner and staff may edit. viewer may not.
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (token === "forged") throw Error("Invalid signature");
        return {
          sub: token === "owner" ? "1" : "2",
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          exp: Math.ceil(Date.now() / 1000) + 300,
          aud: "fixture",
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
            associated_user:
              sessionToken === "owner"
                ? {
                    id: "1",
                    email: "owner@example.test",
                    account_owner: true,
                    email_verified: true,
                  }
                : { id: "2" },
            associated_user_scope:
              sessionToken === "viewer"
                ? "read_inventory,read_products,read_purchase_options"
                : "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest }) => ({
        valid: rawRequest.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  globalThis.fetch = async (url, { body }) => {
    assert.ok([shop, other].includes(new URL(url).hostname));
    const { query, variables } = JSON.parse(body);
    try {
      return Response.json({ data: await remote.reader(query, variables) });
    } catch (error) {
      if (error.name === "Throttle")
        return Response.json({
          errors: [{ extensions: { code: "ACCESS_DENIED" } }],
        });
      return new Response("", { status: 500 });
    }
  };
  const { app, d, work } = build(env, () => api, { features });
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  for (const name of [shop, other]) {
    d.run(
      "insert into stores(shop,token) values(?,?)",
      name,
      v.seal(name, {
        accessToken: "offline-secret",
        refreshToken: "refresh",
        expires: Date.now() + 3600000,
      }),
    );
    await sync(d, name, remote.reader);
  }
  remote.calls.length = 0;
  const admin = (action, rest = {}, token = "owner") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send({ action, ...rest });
  };
  const ok = async (action, rest, token) =>
    (await admin(action, rest, token).expect(200)).body;
  // Drive the job the way an open panel does.
  const run = async (job, token) => {
    for (let turn = 0; turn < 500; turn++) {
      const { job: view } = await ok("catalogRulesAdvance", { job }, token);
      if (!["collecting", "checking", "applying"].includes(view.state))
        return view;
    }
    assert.fail("job did not settle");
  };
  const drafts = (name = shop) =>
    d.all(
      "select id,revision,name,date from draft_history where shop=? order by length(id),id",
      name,
    );
  const editor = (subject) => editorKey(env.DATA_KEY, shop, subject);
  return { env, app, d, work, store, remote, admin, ok, run, drafts, editor };
}
const start = (extra = {}) => ({
  kind: "vendor",
  value: " ACME ",
  name: "Spring batch",
  date,
  ...extra,
});
const stock = (d, product, units) =>
  d.run(
    "update items set stock=? where shop=? and product_gid=?",
    units,
    shop,
    "gid://shopify/Product/" + product,
  );

test("a vendor job reads, checks, reviews and drafts a store beyond the 25-product review", async (t) => {
  const { d, store, remote, ok, run, drafts, admin } = await fixture(t, {
    count: 600,
  });
  // The small-store review still refuses this vendor.
  await assert.rejects(
    targetDrafts(d, shop, "1", "key", remote.reader, {
      action: "targetDrafts",
      kind: "vendor",
      value: "Acme",
      name: "x",
      date,
      mode: "preview",
    }),
    /targeting_limit/,
  );
  remote.calls.length = 0;
  stock(d, 2, 4); // in stock in the synced catalog
  store.products[3].status = "DRAFT"; // product 4
  store.variants.find((x) => x.id.endsWith("/61")).price = "25.00"; // product 6 moved
  const started = await ok("catalogRulesStart", start());
  assert.equal(started.ok, true);
  assert.equal(started.job.state, "collecting");
  assert.equal(started.job.estimate, 600);
  assert.equal(drafts().length, 0);
  const review = await run(started.job.id);
  assert.equal(review.state, "review");
  assert.equal(review.label, "acme");
  assert.deepEqual(review.products, { matched: 300, checked: 300, applied: 0 });
  assert.deepEqual(review.reasons, {
    stock: { products: 1, variants: 2 },
    unpublished: { products: 1, variants: 2 },
    changed: { products: 1, variants: 2 },
  });
  assert.deepEqual(review.included, { variants: 594, products: 297 });
  // Nothing is written before the explicit confirmation.
  assert.equal(drafts().length, 0);
  // The in-stock and unpublished products were never read variant by variant.
  const read = remote.calls
    .filter((c) => c.name === "TargetVariants")
    .flatMap((c) => c.variables.ids);
  assert.equal(read.length, 596);
  assert.ok(!read.some((id) => /\/(21|22|41|42)$/.test(id)));
  assert.ok(
    remote.calls.every(
      (c) => c.name !== "TargetVariants" || c.variables.ids.length <= 100,
    ),
  );

  const excluded = await ok("catalogRulesRows", {
    job: review.id,
    view: "excluded",
  });
  assert.deepEqual(
    excluded.rows.map((r) => [r.id, r.reason]),
    [
      ["2", "stock"],
      ["4", "unpublished"],
      ["6", "changed"],
    ],
  );
  const first = await ok("catalogRulesRows", {
    job: review.id,
    view: "included",
  });
  assert.equal(first.rows.length, 50);
  assert.ok(first.next);
  const second = await ok("catalogRulesRows", {
    job: review.id,
    view: "included",
    after: first.next,
  });
  assert.equal(second.rows.length, 50);
  assert.ok(!second.rows.some((r) => first.rows.some((x) => x.id === r.id)));
  const detail = await ok("catalogRulesRows", { job: review.id, product: "8" });
  assert.deepEqual(
    detail.rows.map((r) => [r.id, r.sku, r.reason]),
    [
      ["81", "S-8-1", null],
      ["82", "S-8-2", null],
    ],
  );

  // Excluding a product changes the review, so the old stamp cannot confirm.
  const trimmed = await ok("catalogRulesExclude", {
    job: review.id,
    product: "8",
    excluded: true,
  });
  assert.equal(trimmed.job.stamp, review.stamp + 1);
  assert.deepEqual(trimmed.job.reasons.excluded, { products: 1, variants: 2 });
  assert.deepEqual(trimmed.job.included, { variants: 592, products: 296 });
  const outdated = await ok("catalogRulesConfirm", {
    job: review.id,
    stamp: review.stamp,
    reviewed: true,
  });
  assert.deepEqual([outdated.ok, outdated.reason], [false, "changed"]);
  await admin("catalogRulesConfirm", {
    job: review.id,
    stamp: trimmed.job.stamp,
  }).expect(400);
  assert.equal(drafts().length, 0);

  const confirm = {
    job: review.id,
    stamp: trimmed.job.stamp,
    reviewed: true,
  };
  assert.equal(
    (await ok("catalogRulesConfirm", confirm)).job.state,
    "applying",
  );
  // A repeated confirmation is accepted and changes nothing.
  assert.equal((await ok("catalogRulesConfirm", confirm)).ok, true);
  const done = await run(review.id);
  assert.equal(done.state, "done");
  assert.equal(done.saved, 592);
  assert.equal(done.skipped, 0);
  assert.equal((await ok("catalogRulesConfirm", confirm)).ok, true);
  await run(review.id);
  const saved = drafts();
  assert.equal(saved.length, 592);
  assert.ok(
    saved.every(
      (r) => r.revision === 1 && r.name === "Spring batch" && r.date === date,
    ),
  );
  assert.ok(!saved.some((r) => ["21", "41", "61", "81", "11"].includes(r.id)));
  assert.equal(drafts(other).length, 0);
  // A draft is local. No purchase option or protection was created.
  assert.equal(d.all("select * from pending_plans").length, 0);
  assert.equal(d.all("select * from protections").length, 0);

  // A second run keeps every existing draft.
  const again = await ok("catalogRulesStart", start({ name: "Second" }));
  const kept = await run(again.job.id);
  assert.equal(kept.reasons.drafted.variants, 592);
  assert.deepEqual(kept.included, { variants: 2, products: 1 });
  await ok("catalogRulesCancel", { job: again.job.id });
  assert.equal(drafts().length, 592);
});

test("tag, product type and whole-catalog sources use exact normalized matching", async (t) => {
  const { ok, run, d } = await fixture(t, { count: 30 });
  const counts = {};
  for (const [kind, value] of [
    ["tag", " WINTER "],
    ["productType", "boots"],
    ["catalog", "all"],
  ]) {
    const { job } = await ok("catalogRulesStart", start({ kind, value }));
    counts[kind] = (await run(job.id)).products.matched;
    await ok("catalogRulesCancel", { job: job.id });
  }
  assert.deepEqual(counts, { tag: 10, productType: 6, catalog: 30 });
  // "win" is not a tag. A partial string matches nothing.
  const { job } = await ok(
    "catalogRulesStart",
    start({ kind: "tag", value: "win" }),
  );
  const empty = await run(job.id);
  assert.equal(empty.products.matched, 0);
  const refused = await ok("catalogRulesConfirm", {
    job: job.id,
    stamp: empty.stamp,
    reviewed: true,
  });
  assert.equal(refused.reason, "empty");
  assert.equal(d.all("select * from draft_history").length, 0);
});

test("a job resumes from its cursor after failed reads, a restart or a closed panel", async (t) => {
  const { d, remote, work, drafts, editor, ok } = await fixture(t, {
    count: 120,
    page: 25,
  });
  const me = editor("1");
  const { id } = startJob(d, shop, me, {
    kind: "catalog",
    value: "all",
    name: "All",
    date,
  });
  const step = (steps = 1) =>
    advance(d, shop, remote.reader, { steps, budget: 60000 });
  await step(2);
  assert.equal(findJob(d, shop, id).cursor, "50");
  assert.equal(findJob(d, shop, id).scanned, 50);
  // Throttling keeps the position and is not counted as a failure.
  remote.state.fail = () =>
    Object.assign(Error("slow"), { name: "ShopifyThrottled" });
  await step(3);
  assert.deepEqual(
    [findJob(d, shop, id).cursor, findJob(d, shop, id).failures],
    ["50", 0],
  );
  // Failed reads repeat the same page. After six in a row the job stops.
  remote.state.fail = () => Error("down");
  for (let n = 1; n < limits.failures; n++) {
    await step(5);
    assert.equal(findJob(d, shop, id).failures, n);
    assert.equal(findJob(d, shop, id).state, "collecting");
  }
  await step();
  const stopped = summary(d, findJob(d, shop, id), me);
  assert.deepEqual(
    [stopped.state, stopped.fault, stopped.retryable],
    ["failed", "read", true],
  );
  await step(10);
  assert.equal(findJob(d, shop, id).state, "failed");
  remote.state.fail = null;
  // Another editor cannot resume it. The editor who started it can.
  assert.equal((await ok("catalogRulesRetry", { job: id }, "staff")).ok, false);
  assert.equal((await ok("catalogRulesRetry", { job: id })).ok, true);
  assert.equal(findJob(d, shop, id).cursor, "50");
  // A malformed page is a failed read too, and one good read clears the count.
  remote.state.fail = (name) =>
    name === "CatalogRulesScan" ? null : Error("down");
  await step();
  assert.equal(findJob(d, shop, id).cursor, "75");
  remote.state.fail = null;
  // No panel is open: the worker continues the job on its passes.
  for (
    let pass = 0;
    pass < 3 && findJob(d, shop, id).state !== "review";
    pass++
  )
    await work();
  const review = summary(d, findJob(d, shop, id), me);
  assert.equal(review.state, "review");
  assert.equal(review.products.matched, 120);
  assert.equal(review.included.variants, 240);
  // The worker never confirms a review by itself.
  await work();
  assert.equal(drafts().length, 0);
  await ok("catalogRulesConfirm", {
    job: id,
    stamp: review.stamp,
    reviewed: true,
  });
  await step(1);
  const partial = drafts().length;
  assert.ok(partial > 0 && partial < 240);
  remote.state.fail = () => Error("down");
  await step(1);
  assert.equal(drafts().length, partial);
  remote.state.fail = null;
  await work();
  assert.equal(findJob(d, shop, id).state, "done");
  assert.equal(drafts().length, 240);
  assert.equal(new Set(drafts().map((r) => r.id)).size, 240);
});

test("products that change after the review are skipped, not drafted", async (t) => {
  const { d, store, ok, run, drafts } = await fixture(t, { count: 20 });
  const { job } = await ok("catalogRulesStart", start());
  const review = await run(job.id);
  assert.deepEqual(review.included, { variants: 20, products: 10 });
  store.products[1].vendor = "Elsewhere"; // product 2 left the vendor
  store.products.splice(3, 1); // product 4 was deleted
  stock(d, 6, 3); // product 6 was restocked
  store.variants.find((x) => x.id.endsWith("/81")).sku = "NEW"; // product 8
  d.run(
    "insert into draft_history(shop,id,revision,name,date,saved,fingerprint) values(?,?,?,?,?,?,?)",
    shop,
    "101",
    1,
    "Manual",
    date,
    1,
    "x",
  ); // product 10 got a draft elsewhere
  await ok("catalogRulesConfirm", {
    job: job.id,
    stamp: review.stamp,
    reviewed: true,
  });
  const done = await run(job.id);
  assert.equal(done.state, "done");
  assert.equal(done.saved, 10);
  assert.equal(done.skipped, 10);
  assert.deepEqual(done.reasons.moved, { products: 0, variants: 10 });
  assert.deepEqual(
    drafts()
      .filter((r) => r.name === "Spring batch")
      .map((r) => r.id),
    ["121", "122", "141", "142", "161", "162", "181", "182", "201", "202"],
  );
});

test("a collection job rechecks membership and stops when the collection is gone", async (t) => {
  const { store, ok, run, drafts, admin, remote } = await fixture(t, {
    count: 12,
  });
  for (const n of [1, 2, 3, 4])
    store.collection.add("gid://shopify/Product/" + n);
  await admin(
    "catalogRulesStart",
    start({ kind: "collection", value: "x" }),
  ).expect(400);
  const { job } = await ok(
    "catalogRulesStart",
    start({ kind: "collection", value: "42" }),
  );
  const review = await run(job.id);
  assert.equal(review.label, "Spring picks");
  assert.equal(review.estimate, null);
  assert.deepEqual(review.included, { variants: 8, products: 4 });
  assert.equal(
    remote.calls.find((c) => c.name === "CatalogRulesCollection").variables.id,
    "gid://shopify/Collection/42",
  );
  store.collection.delete("gid://shopify/Product/3");
  await ok("catalogRulesConfirm", {
    job: job.id,
    stamp: review.stamp,
    reviewed: true,
  });
  const done = await run(job.id);
  assert.deepEqual([done.saved, done.skipped], [6, 2]);
  assert.deepEqual(
    drafts().map((r) => r.id),
    ["11", "12", "21", "22", "41", "42"],
  );
  store.collectionGone = true;
  const next = await ok(
    "catalogRulesStart",
    start({ kind: "collection", value: "42" }),
  );
  const failed = await run(next.job.id);
  assert.deepEqual(
    [failed.state, failed.fault, failed.retryable],
    ["failed", "source", false],
  );
});

test("a CSV job accepts thousands of rows in chunks and applies the batch checks", async (t) => {
  const { d, ok, run, drafts, admin } = await fixture(t, { count: 700 });
  stock(d, 3, 9);
  const rows = [];
  for (let n = 1; n <= 700; n++)
    for (const v of [1, 2])
      rows.push([String(n * 10 + v), "S-" + n + "-" + v, date]);
  rows[10][1] = "WRONG"; // variant 61
  rows.push(["999999", "S-0", date]); // not in the catalog
  await admin("catalogRulesStart", start({ kind: "csv" })).expect(400);
  const { job } = await ok("catalogRulesStart", {
    kind: "csv",
    name: "From file",
  });
  assert.equal(job.state, "uploading");
  const upload = (offset, part, last = false) =>
    ok("catalogRulesUpload", { job: job.id, offset, rows: part, last });
  // Malformed rows never reach the job.
  await admin("catalogRulesUpload", {
    job: job.id,
    offset: 2,
    rows: [["12", "S", "tomorrow"]],
  }).expect(400);
  await admin("catalogRulesUpload", {
    job: job.id,
    offset: 2,
    rows: [["0x1", "S", date]],
  }).expect(400);
  let sent;
  for (let at = 0; at < rows.length; at += 40) {
    sent = await upload(at + 2, rows.slice(at, at + 40));
    // A repeated chunk (a lost response) is stored once.
    if (at === 80) sent = await upload(at + 2, rows.slice(at, at + 40));
  }
  assert.equal(sent.rows, 1401);
  // The same variant on another line is a duplicate and is ignored.
  const closed = await upload(5000, [rows[0]], true);
  assert.deepEqual(closed, { ok: true, rows: 1401 });
  assert.equal((await upload(5001, [rows[1]])).reason, "state");
  // The final chunk again, after a lost response: accepted, nothing added.
  assert.deepEqual(await upload(1402, rows.slice(1400), true), {
    ok: true,
    rows: 1401,
  });
  const review = await run(job.id);
  assert.equal(review.state, "review");
  assert.equal(review.duplicates, 1);
  // Product 3 is in stock: its own rows fail. Row 61 has the wrong SKU and
  // the unknown variant fails too.
  assert.deepEqual(review.reasons, { facts: { products: 0, variants: 4 } });
  assert.equal(review.included.variants, 1397);
  const bad = await ok("catalogRulesRows", { job: job.id, view: "excluded" });
  assert.deepEqual(
    bad.rows.map((r) => [r.id, r.line, r.reason]),
    [
      ["31", 6, "facts"],
      ["32", 7, "facts"],
      ["61", 12, "facts"],
      ["999999", 1402, "facts"],
    ],
  );
  assert.equal(drafts().length, 0);
  await ok("catalogRulesConfirm", {
    job: job.id,
    stamp: review.stamp,
    reviewed: true,
  });
  const done = await run(job.id);
  assert.deepEqual([done.state, done.saved, done.skipped], ["done", 1397, 0]);
  assert.equal(drafts().length, 1397);
  assert.ok(drafts().every((r) => r.name === "From file" && r.revision === 1));
});

test("only an authorized editor of the shop can run a job, and only its own review", async (t) => {
  const { d, admin, ok, run, drafts, editor, remote } = await fixture(t);
  await admin("catalogRulesStart", start(), null).expect(401);
  await admin("catalogRulesStart", start(), "forged").expect(401);
  const refused = await admin("catalogRulesStart", start(), "viewer").expect(
    403,
  );
  assert.equal(refused.body.error, "staff_access");
  await admin("catalogRulesStatus", {}, "viewer").expect(403);
  // The shop and the editor come from the session. Body fields are refused.
  await admin("catalogRulesStart", { ...start(), shop: other }).expect(400);
  await admin("catalogRulesStart", { ...start(), editor: "x" }).expect(400);
  await admin("catalogRulesStart", start({ date: "2001-01-01" })).expect(200, {
    ok: false,
    reason: "date",
    job: null,
  });
  const { job } = await ok("catalogRulesStart", start());
  // One unfinished job per shop.
  const busy = await ok("catalogRulesStart", start(), "staff");
  assert.deepEqual([busy.ok, busy.reason], [false, "active"]);
  const review = await run(job.id);
  // Another staff member sees the job but cannot change or confirm it.
  const seen = await ok("catalogRulesStatus", {}, "staff");
  assert.deepEqual([seen.job.id, seen.job.mine], [job.id, false]);
  const confirm = { job: job.id, stamp: review.stamp, reviewed: true };
  assert.equal(
    (await ok("catalogRulesConfirm", confirm, "staff")).reason,
    "missing",
  );
  assert.equal(
    (
      await ok(
        "catalogRulesExclude",
        { job: job.id, product: "2", excluded: true },
        "staff",
      )
    ).ok,
    false,
  );
  assert.equal(findJob(d, shop, job.id).state, "review");
  // A job of this shop does not exist for another shop.
  assert.equal(findJob(d, other, job.id), undefined);
  await advance(d, other, remote.reader, {});
  assert.equal(drafts(other).length, 0);
  // The stored editor is a keyed hash, not the staff ID.
  assert.equal(findJob(d, shop, job.id).editor, editor("1"));
  assert.notEqual(findJob(d, shop, job.id).editor, "1");
  // A review older than a day must be rebuilt.
  d.run("update catalog_rules_jobs set reviewed=?", Date.now() - 90_000_000);
  assert.equal((await ok("catalogRulesConfirm", confirm)).reason, "stale");
  assert.equal(drafts().length, 0);
  // Any editor may cancel.
  assert.equal(
    (await ok("catalogRulesCancel", { job: job.id }, "staff")).job.state,
    "cancelled",
  );
  assert.equal((await ok("catalogRulesConfirm", confirm)).reason, "changed");
});

test("a reinstall or an unfinished product sync halts the job safely", async (t) => {
  const { d, ok, run } = await fixture(t);
  d.run("update catalog_health set state='syncing' where shop=?", shop);
  assert.equal((await ok("catalogRulesStart", start())).reason, "sync");
  d.run("update catalog_health set state='ready' where shop=?", shop);
  const { job } = await ok("catalogRulesStart", start());
  d.run("update catalog_health set state='syncing' where shop=?", shop);
  const waiting = await ok("catalogRulesAdvance", { job: job.id });
  assert.deepEqual(
    [waiting.job.state, waiting.job.waiting, waiting.job.scanned],
    ["collecting", true, 0],
  );
  d.run("update catalog_health set state='ready' where shop=?", shop);
  d.run("update installations set generation='next' where shop=?", shop);
  const halted = await run(job.id);
  assert.deepEqual(
    [halted.state, halted.fault, halted.retryable],
    ["failed", "reinstalled", false],
  );
  assert.equal((await ok("catalogRulesRetry", { job: job.id })).ok, false);
});

test("the feature is inert with its flag off and the small-store path is unchanged", async (t) => {
  const off = await fixture(t, { flag: "0" });
  await off.admin("catalogRulesStart", start()).expect(400);
  await off.admin("catalogRulesStatus").expect(400);
  const loaded = await off.ok("load");
  assert.equal(loaded.features, undefined);
  // The built-in review still answers, with its own limits.
  const preview = await off.ok("targetDrafts", {
    kind: "productType",
    value: "boots",
    name: "Small",
    date,
    mode: "preview",
  });
  assert.equal(preview.matched, 8);
  assert.equal(preview.eligible, 16);
  await off
    .admin("targetDrafts", {
      kind: "vendor",
      value: "acme",
      name: "Small",
      date,
      mode: "preview",
    })
    .expect(422);
  // A job left over from when the flag was on is not continued.
  startJob(off.d, shop, "e", {
    kind: "catalog",
    value: "all",
    name: "n",
    date,
  });
  await off.work();
  assert.equal(
    off.d.one("select state,scanned from catalog_rules_jobs").scanned,
    0,
  );

  // Batch drafts belong to the campaign tools.
  const bare = await fixture(t, { tools: "0" });
  await bare.admin("catalogRulesStart", start()).expect(404);
  assert.deepEqual((await bare.ok("load")).features, {
    "catalog-rules": { available: false },
  });
  const on = await fixture(t);
  assert.deepEqual((await on.ok("load")).features, {
    "catalog-rules": { available: true, job: null },
  });
});

test("old jobs expire and a shop purge removes every job row, flag on or off", async (t) => {
  const { d, work } = await fixture(t, { flag: "0" });
  const now = Date.now();
  const make = (state, age, name = shop) => {
    const id = randomUUID();
    d.run(
      `insert into catalog_rules_jobs(shop,id,editor,kind,value,label,name,date,generation,state,created,updated)
       values(?,?,'e','catalog','all','','n',?,'g',?,?,?)`,
      name,
      id,
      date,
      state,
      now - age,
      now - age,
    );
    d.run(
      "insert into catalog_rules_products(shop,job,product,title,facts,variants,state) values(?,?,?,?,?,?,?)",
      name,
      id,
      "1",
      "t",
      "{}",
      1,
      "checked",
    );
    d.run(
      "insert into catalog_rules_rows(shop,job,id,sku,date,state) values(?,?,?,?,?,?)",
      name,
      id,
      "11",
      "s",
      date,
      "checked",
    );
    return id;
  };
  const day = 86_400_000;
  const gone = [
    make("done", 8 * day),
    make("cancelled", 8 * day),
    make("review", 3 * day),
    make("uploading", 3 * day),
  ];
  const kept = [make("done", 6 * day), make("review", day)];
  const foreign = make("done", 30 * day, other);
  // The flag is off. Retention still runs in the worker.
  await work();
  const left = d.all("select id from catalog_rules_jobs where shop=?", shop);
  assert.deepEqual(left.map((r) => r.id).sort(), [...kept].sort());
  assert.ok(gone.every((id) => !findJob(d, shop, id)));
  assert.equal(
    d.one("select count(*) n from catalog_rules_rows where shop=?", shop).n,
    2,
  );
  // Each pass is bounded and reports that more remain.
  for (let n = 0; n < 7; n++) make("done", 9 * day);
  assert.equal(expireJobs(d, shop, now), true);
  assert.equal(expireJobs(d, shop, now), false);
  // The other shop was purged on its own pass.
  assert.equal(findJob(d, other, foreign), undefined);
  // Erasing the shop removes its jobs through the hook and the cascade.
  const [{ feature }] = features;
  feature.erase.shop({ d, shop });
  for (const table of ["jobs", "products", "rows"])
    assert.equal(
      d.one(`select count(*) n from catalog_rules_${table} where shop=?`, shop)
        .n,
      0,
    );
  make("done", 0, other);
  d.run("delete from stores where shop=?", other);
  for (const table of ["jobs", "products", "rows"])
    assert.equal(d.one(`select count(*) n from catalog_rules_${table}`).n, 0);
});

test("the panel drives a job in the merchant's language and never renders markup", async (t) => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  // Every string ships in English, French and Spanish with the same keys.
  const shape = (value) =>
    Object.entries(value)
      .map(([k, v]) => (typeof v === "object" ? k + "{" + shape(v) + "}" : k))
      .join(",");
  const source = /const text = (\{[\s\S]*?\n    \});\n/.exec(html)[1];
  const text = Function("return " + source)();
  assert.deepEqual(Object.keys(text), ["en", "fr", "es"]);
  assert.equal(shape(text.fr), shape(text.en));
  assert.equal(shape(text.es), shape(text.en));
  assert.ok(!/innerHTML|insertAdjacentHTML|document\.write/.test(html));

  const dom = new JSDOM(
    `<!doctype html><html lang="en"><body><div id="cards"></div>${html}</body></html>`,
    { runScripts: "dangerously", url: "https://test.invalid/?locale=fr-FR" },
  );
  t.after(() => dom.window.close());
  const w = dom.window,
    el = (id) => w.document.getElementById("catalogRules" + id);
  const render = w.psFeatures["catalog-rules"];
  const sent = [];
  const job = (state, extra = {}) => ({
    id: "5f0c1b9e-4f52-4c4b-9f5e-1d2a3b4c5d6e",
    kind: "vendor",
    label: "acme <b>",
    name: "Lot",
    date,
    state,
    mine: true,
    stamp: 1,
    updated: sent.length,
    scanned: 500,
    estimate: 1000,
    duplicates: 0,
    retrying: 0,
    waiting: false,
    products: { matched: 3, checked: 3, applied: 0 },
    rows: { total: 4, pending: 0, saved: 0, skipped: 0 },
    included: { variants: 4, products: 2 },
    saved: 0,
    skipped: 0,
    reasons: { stock: { products: 1, variants: 2 } },
    ...extra,
  });
  let current = null;
  const reply = async (body) => {
    sent.push(body);
    if (body.action === "catalogRulesStart")
      return { ok: true, job: (current = job("review")) };
    if (body.action === "catalogRulesRows")
      return {
        ok: true,
        next: null,
        rows: [
          {
            id: "8",
            title: "Style <i>8</i>",
            variants: 2,
            ready: 2,
            excluded: 0,
            reason: null,
            state: "checked",
          },
          {
            id: "2",
            title: "Style 2",
            variants: 2,
            ready: 0,
            excluded: 0,
            reason: "stock",
            state: "checked",
          },
        ],
      };
    if (body.action === "catalogRulesConfirm")
      return { ok: true, job: (current = job("done", { saved: 4 })) };
    return { ok: true, job: current };
  };
  const settle = async (done) => {
    for (let turn = 0; turn < 300 && !done(); turn++)
      await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(done(), el("Status").textContent);
  };
  // Hidden for staff who cannot edit, when unavailable and on a failed load.
  render(
    w.document.getElementById("cards"),
    { available: true, job: null },
    { canEdit: false },
    reply,
  );
  assert.ok(el("Panel").hidden);
  render(
    w.document.getElementById("cards"),
    { available: false },
    { canEdit: true },
    reply,
  );
  assert.ok(el("Panel").hidden);
  render(
    w.document.getElementById("cards"),
    { failed: true },
    { canEdit: true },
    reply,
  );
  assert.ok(el("Panel").hidden);
  assert.equal(sent.length, 0);

  render(
    w.document.getElementById("cards"),
    { available: true, job: null },
    { canEdit: true },
    reply,
  );
  render(
    w.document.getElementById("cards"),
    { available: true, job: null },
    { canEdit: true },
    reply,
  );
  assert.ok(!el("Panel").hidden);
  assert.equal(el("Title").textContent, text.fr.title);
  assert.equal(el("Kind").options.length, 6);
  assert.ok(!el("Form").hidden && el("Job").hidden);
  el("Kind").value = "vendor";
  el("Value").value = "Acme";
  el("Name").value = "Lot";
  el("Date").value = date;
  el("Start").click();
  await settle(() => !el("Job").hidden && el("List").children.length === 2);
  const plain = (value) => JSON.parse(JSON.stringify(value));
  assert.deepEqual(plain(sent[0]), {
    action: "catalogRulesStart",
    kind: "vendor",
    name: "Lot",
    value: "Acme",
    date,
  });
  assert.match(el("Head").textContent, /Fournisseur · acme <b> · Lot/);
  assert.equal(
    w.document.querySelectorAll("#catalogRulesPanel b,#catalogRulesPanel i")
      .length,
    0,
  );
  assert.match(
    el("Summary").textContent,
    /Toutes les variantes ne sont pas suivies/,
  );
  assert.match(el("List").textContent, /Style <i>8<\/i>/);
  // The confirmation needs the explicit acknowledgement.
  assert.ok(el("Confirm").disabled);
  el("Ack").click();
  assert.ok(!el("Confirm").disabled);
  el("Confirm").click();
  await settle(() => /Terminé/.test(el("Head").textContent));
  assert.deepEqual(
    plain(sent.find((b) => b.action === "catalogRulesConfirm")),
    {
      action: "catalogRulesConfirm",
      job: current.id,
      stamp: 1,
      reviewed: true,
    },
  );
  assert.ok(el("Confirm").hidden && !el("New").hidden && el("Cancel").hidden);

  // A working job is advanced while the panel is open.
  current = job("collecting");
  const before = sent.length;
  render(
    w.document.getElementById("cards"),
    { available: true, job: current },
    { canEdit: true },
    async (body) => {
      sent.push(body);
      return { ok: true, job: (current = job("review")) };
    },
  );
  assert.match(
    el("Progress").textContent,
    /500 produits lus sur environ 1[\s\u202f\u00a0]000/,
  );
  await settle(
    () => sent.length > before && /Prêt/.test(el("Head").textContent),
  );
  assert.equal(sent[before].action, "catalogRulesAdvance");
});

test("the panel retries a dropped CSV chunk and releases a job it cannot finish", async (t) => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const text = Function(
    "return " + /const text = (\{[\s\S]*?\n    \});\n/.exec(html)[1],
  )();
  const id = "5f0c1b9e-4f52-4c4b-9f5e-1d2a3b4c5d6e";
  const csv =
    "variant,sku,dispatch\n" +
    Array.from({ length: 150 }, (_, i) => `${i + 1},SKU-${i},${date}`).join(
      "\n",
    );
  const plain = (value) => JSON.parse(JSON.stringify(value));
  // `drop(body, attempt)` decides whether a request is lost.
  async function upload(drop) {
    const dom = new JSDOM(
      `<!doctype html><html lang="en"><body><div id="cards"></div>${html}</body></html>`,
      { runScripts: "dangerously", url: "https://test.invalid/?locale=en" },
    );
    t.after(() => dom.window.close());
    const w = dom.window,
      el = (name) => w.document.getElementById("catalogRules" + name);
    // Keep the backoff, without its real duration.
    const timer = w.setTimeout.bind(w),
      waits = [];
    w.setTimeout = (run, ms) => {
      if (ms >= 1000) waits.push(ms);
      return timer(run, Math.min(ms, 2));
    };
    const sent = [],
      stored = new Map();
    let state = "uploading";
    const job = () => ({
      id,
      kind: "csv",
      label: null,
      name: "Lot",
      date: null,
      state,
      mine: true,
      stamp: 1,
      updated: sent.length,
      scanned: stored.size,
      estimate: null,
      duplicates: 0,
      retrying: 0,
      waiting: false,
      products: { matched: 0, checked: 0, applied: 0 },
      rows: { total: stored.size, pending: 0, saved: 0, skipped: 0 },
      included: { variants: 0, products: 0 },
      saved: 0,
      skipped: 0,
      reasons: {},
    });
    const attempts = new Map();
    const reply = async (body) => {
      const key = JSON.stringify(body),
        attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      sent.push(plain(body));
      if (drop(body, attempt)) throw Error("network");
      if (body.action === "catalogRulesUpload") {
        body.rows.forEach(([variant], index) =>
          stored.set(variant, body.offset + index),
        );
        if (body.last) state = "review";
        return { ok: true, rows: stored.size };
      }
      if (body.action === "catalogRulesCancel") state = "cancelled";
      if (body.action === "catalogRulesRows")
        return { ok: true, next: null, rows: [] };
      return { ok: true, job: job() };
    };
    w.psFeatures["catalog-rules"](
      w.document.getElementById("cards"),
      { available: true, job: null },
      { canEdit: true },
      reply,
    );
    el("Kind").value = "csv";
    el("Name").value = "Lot";
    Object.defineProperty(el("File"), "files", {
      value: [{ size: csv.length, text: async () => csv }],
    });
    el("Start").click();
    const settle = async (done) => {
      for (let turn = 0; turn < 600 && !done(); turn++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      assert.ok(done(), el("Status").textContent);
    };
    return { el, sent, stored, waits, settle };
  }

  // One request for the second chunk is lost once: the same chunk is sent
  // again and the upload finishes.
  {
    const { el, sent, stored, waits, settle } = await upload(
      (body, attempt) =>
        body.action === "catalogRulesUpload" &&
        body.offset === 62 &&
        attempt === 1,
    );
    await settle(() =>
      new RegExp(text.en.states.review).test(el("Head").textContent),
    );
    const chunks = sent.filter((b) => b.action === "catalogRulesUpload");
    assert.deepEqual(
      chunks.map((b) => [b.offset, b.rows.length, b.last]),
      [
        [2, 60, false],
        [62, 60, false],
        [62, 60, false],
        [122, 30, true],
      ],
    );
    assert.deepEqual(chunks[1], chunks[2]);
    assert.deepEqual(waits, [1000]);
    assert.equal(stored.size, 150);
    assert.equal(stored.get("150"), 151);
    assert.ok(!sent.some((b) => b.action === "catalogRulesCancel"));
    assert.equal(el("Status").textContent, "");
  }

  // Every request for a chunk is lost: after the backoff the job is
  // cancelled, so it does not block the next job for the shop.
  {
    const { el, sent, waits, settle } = await upload(
      (body) => body.action === "catalogRulesUpload" && body.offset === 62,
    );
    await settle(() => el("Status").textContent === text.en.uploadStopped);
    assert.equal(
      sent.filter((b) => b.action === "catalogRulesUpload" && b.offset === 62)
        .length,
      5,
    );
    assert.deepEqual(waits, [1000, 2000, 4000, 8000]);
    assert.deepEqual(sent.at(-1), { action: "catalogRulesCancel", job: id });
    assert.match(el("Head").textContent, new RegExp(text.en.states.cancelled));
    assert.ok(el("Cancel").hidden && !el("Start").disabled);
  }

  // Nothing gets through any more: the merchant is told to cancel the job.
  {
    let down = false;
    const { el, sent, settle } = await upload((body) => {
      if (body.action === "catalogRulesUpload" && body.offset === 62)
        down = true;
      return down;
    });
    await settle(() => el("Status").textContent === text.en.uploadStuck);
    assert.ok(!sent.some((b) => b.action === "catalogRulesCancel"));
    assert.ok(!el("Cancel").hidden && !el("Cancel").disabled);
  }
});
