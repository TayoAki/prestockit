import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { sync } from "../../shop.js";
import { targetDrafts } from "../../targeting.js";
import {
  advance,
  confirmJob,
  editorKey,
  expireJobs,
  findJob,
  limits,
  migrate,
  readVariants,
  recheckMembers,
  recheckProducts,
  retryJob,
  scanCollection,
  scanProducts,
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
// `sizes(n)` gives another variant count: a product with more than nine
// variants numbers them n*1000000+v.
function catalog(count, sizes = () => 2) {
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
      variantsCount: { count: sizes(n) },
      tags: n % 3 === 0 ? ["Winter", "sale"] : ["sale"],
      vendor: n % 2 === 0 ? "Acme" : "Other",
      productType: n % 5 === 0 ? "Boots" : "Shoes",
    });
  const variants = products.flatMap((product, index) =>
    Array.from({ length: sizes(index + 1) }, (_, at) => at + 1).map((v) => ({
      id:
        "gid://shopify/ProductVariant/" +
        (sizes(index + 1) > 9
          ? (index + 1) * 1_000_000 + v
          : (index + 1) * 10 + v),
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
  // A product list the way Shopify pages it with sortKey ID: the cursor is
  // a position in the ID order, `first` is at most 250, and a list cannot be
  // paged deeper than `store.depth` objects (25,000 at Shopify).
  const byId = (list, { first, after, query }) => {
    assert.ok(Number.isInteger(first) && first >= 1 && first <= 250);
    const filter = query == null ? null : /^id:>([1-9]\d*)$/.exec(query);
    assert.ok(query == null || filter, "a documented id range filter");
    const number = (p) => BigInt(p.id.split("/").at(-1));
    const sorted = list
      .filter((p) => !filter || number(p) > BigInt(filter[1]))
      .sort((a, b) => (number(a) < number(b) ? -1 : 1));
    const rest = sorted.filter((p) => !after || number(p) > BigInt(after));
    const size = Math.min(first, page);
    if (sorted.length - rest.length + size > (store.depth ?? Infinity))
      throw Error("Pagination limit");
    const nodes = rest.slice(0, size);
    const more = rest.length > size;
    return {
      nodes,
      pageInfo: {
        hasNextPage: more,
        endCursor: nodes.length ? String(number(nodes.at(-1))) : null,
      },
    };
  };
  const info = {
    get currencyCode() {
      return store.currency ?? "USD";
    },
  };
  const reader = async (query, variables = {}) => {
    const name = /^\s*query\s+(\w+)/.exec(query)?.[1];
    calls.push({ name, variables, query });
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
        products: byId(store.products, variables),
      };
    if (name === "CatalogRulesCollection")
      return {
        shop: info,
        collection: store.collectionGone
          ? null
          : {
              id: variables.id,
              title: "Spring picks",
              products: byId(
                store.products.filter((p) => store.collection.has(p.id)),
                variables,
              ),
            },
      };
    if (name === "TargetVariants") {
      // Input arrays hold 250 items at most on every Shopify API.
      assert.ok(variables.ids.length >= 1 && variables.ids.length <= 250);
      return {
        nodes: variables.ids.map(
          (id) => store.variants.find((v) => v.id === id) ?? null,
        ),
      };
    }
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

async function fixture(
  t,
  { flag = "1", count = 40, tools = "1", page, sizes, path = ":memory:" } = {},
) {
  const env = {
    DB_PATH: path,
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    CAMPAIGN_TOOLS: tools,
    FEATURE_CATALOG_RULES: flag,
  };
  const store = catalog(count, sizes);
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
      // A request that never gets an answer.
      if (error.name === "Dropped") throw error;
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
  // A process restart: a new app over the same database file.
  const restart = () => build(env, () => api, { features });
  return {
    env,
    app,
    d,
    work,
    store,
    remote,
    admin,
    ok,
    run,
    drafts,
    editor,
    restart,
  };
}
// Wait for the panel without a deadline a busy machine can miss: the wait
// ends when the condition holds and gives up only after a full minute.
async function settled(done, describe) {
  const end = Date.now() + 60_000;
  while (!done()) {
    if (Date.now() > end) assert.fail(describe());
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
// The panel's pauses (400 ms between steps, seconds of upload backoff) are
// kept in order and recorded, without their real duration.
function quick(w) {
  const timer = w.setTimeout.bind(w),
    waits = [];
  w.setTimeout = (run, ms) => {
    if (ms >= 1000) waits.push(ms);
    return timer(run, Math.min(ms, 2));
  };
  return waits;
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
  // A pass stops at its time budget, so the number of passes depends on the
  // machine. Only the outcome is asserted.
  const passes = async (state) => {
    for (
      let pass = 0;
      pass < 200 && findJob(d, shop, id).state !== state;
      pass++
    )
      await work();
  };
  await passes("review");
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
  await passes("done");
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
  quick(w);
  const settle = (done) => settled(done, () => el("Status").textContent);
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
    const waits = quick(w);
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
    const settle = (done) => settled(done, () => el("Status").textContent);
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

// ------------------------------------------------------------ query cost

// The requested cost of a query under the rules Shopify documents
// (https://shopify.dev/docs/apps/build/apis/graphql-admin/rate-limits,
// "Cost calculation"): a scalar or enum costs 0, an object 1, a connection
// is "sized by `first`", and one query may request 1,000 points at most.
// The page gives no formula for a connection, so this estimate takes the
// expensive reading of every case the page leaves open:
//   - a connection costs 2 + first x (1 + the node's fields), plus 1 for
//     pageInfo;
//   - `nodes(ids:)` costs one object and its fields per requested ID;
//   - a list of objects (selectedOptions) costs one object.
// The true figure is `extensions.cost.requestedQueryCost` of a real answer:
// see docs/verification/catalog-rules.md, step 1.
function requestedCost(query, variables) {
  const tokens = query.match(/\.\.\.|[{}()]|\$?\w+|"[^"]*"/g);
  let at = tokens.indexOf("{", tokens.indexOf(")"));
  const value = (token) =>
    token.startsWith("$") ? variables[token.slice(1)] : Number(token);
  function selection() {
    assert.equal(tokens[at++], "{");
    const fields = [];
    while (tokens[at] !== "}") {
      if (tokens[at] === "...") {
        assert.equal(tokens[at + 1], "on");
        at += 3;
        fields.push({ fragment: true, fields: selection() });
        continue;
      }
      const field = { name: tokens[at++], args: {}, fields: null };
      if (tokens[at] === "(") {
        at++;
        while (tokens[at] !== ")") {
          field.args[tokens[at]] = tokens[at + 1];
          at += 2;
        }
        at++;
      }
      if (tokens[at] === "{") field.fields = selection();
      fields.push(field);
    }
    at++;
    return fields;
  }
  const sum = (fields) => fields.reduce((n, f) => n + cost(f), 0);
  function cost(field) {
    if (field.fragment) return sum(field.fields);
    if (!field.fields) return 0;
    if (field.args.first !== undefined) {
      const first = value(field.args.first);
      assert.ok(Number.isInteger(first) && first >= 1 && first <= 250);
      let node = 0,
        extra = 0;
      for (const child of field.fields)
        if (child.name === "nodes") node = 1 + sum(child.fields);
        else extra += cost(child);
      return 2 + first * node + extra;
    }
    if (field.args.ids !== undefined) {
      const ids = value(field.args.ids);
      // Input arrays hold 250 items at most on every Shopify API.
      assert.ok(ids.length <= 250);
      return ids.length * (1 + sum(field.fields));
    }
    return 1 + sum(field.fields);
  }
  const total = sum(selection());
  assert.equal(at, tokens.length);
  return total;
}

test("every query stays under the single-query cost limit at its largest page size", () => {
  const ids = (n) => Array.from({ length: n }, (_, i) => "gid://x/" + i);
  // The page sizes the engine can send at most.
  assert.deepEqual(
    [
      limits.page,
      limits.variantsPerRead,
      limits.productsPerStep,
      limits.variantsPerStep,
    ],
    [250, 100, 50, 100],
  );
  const costs = {
    // shop 1 + 2 + 250 x (product 1 + variantsCount 1) + pageInfo 1
    scan: requestedCost(scanProducts, { first: limits.page }),
    // the same, plus the collection object
    collection: requestedCost(scanCollection, { first: limits.page }),
    // 100 x (variant 1 + selectedOptions 1 + inventoryItem 1 + product 1
    //   + sellingPlanGroups(first:1) 2 + 1)
    variants: requestedCost(readVariants, {
      ids: ids(limits.variantsPerRead),
    }),
    // shop 1 + 50 x (product 1 + variantsCount 1)
    recheck: requestedCost(recheckProducts, {
      ids: ids(limits.productsPerStep),
    }),
    members: requestedCost(recheckMembers, {
      ids: ids(limits.productsPerStep),
    }),
  };
  assert.deepEqual(costs, {
    scan: 504,
    collection: 505,
    variants: 700,
    recheck: 101,
    members: 101,
  });
  for (const [name, cost] of Object.entries(costs))
    assert.ok(cost <= 1000, name + " requests " + cost + " points");
  // One ordinary step (a product recheck and one variant read) fits the
  // smallest documented bucket, 2,000 points on the Standard plan, at once.
  assert.ok(costs.recheck + costs.variants <= 2000);
  assert.ok(costs.scan <= 2000);
  // Every query selects the sort key or IDs it relies on.
  assert.match(scanProducts, /products\(first:\$first,sortKey:ID,/);
  assert.match(scanCollection, /products\(first:\$first,sortKey:ID,/);
  assert.match(recheckMembers, /inCollection\(id:\$collection\)/);
});

// ------------------------------------------------------------ resuming

// How many answered variant nodes are stored for unfinished steps.
const held = (d) =>
  d.one(
    `select count(*) n from catalog_rules_products p, json_each(p.live)
     where p.live is not null`,
  ).n;
// Drive a job with the engine alone, one step per call.
async function drive(d, reader, id, state, budget = 600_000) {
  for (let turn = 0; turn < 400; turn++) {
    const now = findJob(d, shop, id).state;
    if (now === state) return;
    assert.ok(
      ["collecting", "checking", "applying"].includes(now),
      "job stopped in " + now,
    );
    await advance(d, shop, reader, { steps: 1, budget });
  }
  assert.fail("job did not reach " + state);
}
const confirmed = (d, me, id) =>
  confirmJob(d, shop, me, { job: id, stamp: findJob(d, shop, id).stamp });
const whole = { kind: "catalog", value: "all", name: "All", date };

test("a job interrupted at any request continues without redoing or skipping work", async (t) => {
  // One run without a fault is the reference.
  async function runJob(fault) {
    const { d, remote, drafts, editor } = await fixture(t, {
      count: 130,
      page: 20,
    });
    const me = editor("1");
    let seen = 0;
    const failed = [];
    remote.state.fail = (name) => {
      const error = fault?.(seen++, name);
      if (error) failed.push(remote.calls.length - 1);
      return error;
    };
    const { id } = startJob(d, shop, me, whole);
    await drive(d, remote.reader, id, "review");
    assert.deepEqual(confirmed(d, me, id), { ok: true });
    await drive(d, remote.reader, id, "done");
    const answered = remote.calls.filter((_, index) => !failed.includes(index));
    return {
      job: findJob(d, shop, id),
      view: summary(d, findJob(d, shop, id), me),
      drafts: drafts(),
      answered,
      pages: answered
        .filter((c) => c.name === "CatalogRulesScan")
        .map((c) => c.variables.after),
      variants: answered
        .filter((c) => c.name === "TargetVariants")
        .flatMap((c) => c.variables.ids),
      left: held(d),
    };
  }
  const clean = await runJob();
  assert.equal(clean.view.saved, 260);
  assert.equal(clean.drafts.length, 260);
  assert.deepEqual(clean.pages, [null, "20", "40", "60", "80", "100", "120"]);
  // Each variant is read once for the review and once before its draft.
  assert.equal(clean.variants.length, 520);
  const total = clean.answered.length;
  assert.equal(total, 7 + 3 + 3 * 2);
  const faults = {
    // A thrown fetch or a lost response: no answer arrives.
    lost: () => Object.assign(Error("socket"), { name: "Dropped" }),
    // Shopify refuses the request for lack of rate-limit points.
    throttled: () => Object.assign(Error("slow"), { name: "ShopifyThrottled" }),
  };
  for (const [mode, make] of Object.entries(faults))
    for (let nth = 0; nth < total; nth++) {
      const run = await runJob((seen) => (seen === nth ? make() : null));
      const where = mode + " at request " + nth;
      assert.equal(run.job.state, "done", where);
      assert.equal(run.job.failures, 0, where);
      // The same drafts, each written once.
      assert.deepEqual(run.drafts, clean.drafts, where);
      assert.ok(
        run.drafts.every((r) => r.revision === 1),
        where,
      );
      assert.deepEqual(run.view.products, clean.view.products, where);
      assert.deepEqual(run.view.rows, clean.view.rows, where);
      // No page of the source was answered twice and none was skipped.
      assert.deepEqual(run.pages, clean.pages, where);
      // No variant was read more often than in the clean run.
      assert.deepEqual(
        [...run.variants].sort(),
        [...clean.variants].sort(),
        where,
      );
      // At most the one product recheck of the interrupted step is repeated.
      assert.ok(run.answered.length <= total + 2, where);
      assert.equal(run.left, 0, where);
    }
});

test("a job continues after a process restart over the same database file", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "catalog-rules-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const first = await fixture(t, {
    count: 90,
    page: 20,
    path: join(folder, "app.db"),
    sizes: (n) => (n === 50 ? 250 : 2),
  });
  const { remote, editor, restart } = first;
  const me = editor("1");
  const step = (d, steps = 1) =>
    advance(d, shop, remote.reader, { steps, budget: 600_000 });
  const { id } = startJob(first.d, shop, me, whole);
  await step(first.d, 2);
  assert.equal(findJob(first.d, shop, id).cursor, "40");
  // Restart while the source is being read.
  let { d } = restart();
  assert.equal(findJob(d, shop, id).cursor, "40");
  await step(d, 3);
  assert.equal(findJob(d, shop, id).state, "checking");
  await step(d, 1);
  const pending = () =>
    d.one("select count(*) n from catalog_rules_products where state='pending'")
      .n;
  const afterOne = pending();
  assert.ok(afterOne > 0 && afterOne < 90);
  // Restart between two check steps.
  ({ d } = restart());
  assert.equal(pending(), afterOne);
  // Restart inside one step: product 50 needs three requests and the third
  // one is never answered.
  let reads = 0;
  remote.state.fail = (name) => {
    if (name !== "TargetVariants") return null;
    if (remote.calls.at(-1).variables.ids[0].endsWith("/50000001")) reads = 1;
    else if (reads) reads++;
    return reads === 3 ? Error("down") : null;
  };
  for (let turn = 0; turn < 20 && !reads; turn++) await step(d, 1);
  assert.equal(reads, 3);
  assert.equal(held(d), 200);
  remote.state.fail = null;
  ({ d } = restart());
  const before = remote.calls.length;
  await step(d, 1);
  // Only the 50 variants that were never answered are read after it.
  assert.deepEqual(
    remote.calls
      .slice(before)
      .map((c) => [c.name, c.variables.ids.length, c.variables.ids[0]]),
    [["TargetVariants", 50, "gid://shopify/ProductVariant/50000201"]],
  );
  // The 250 variants are compared with each other in two parts. Restart
  // between them: the second part needs no request at all.
  assert.equal(held(d), 250);
  assert.equal(
    d.one("select count(*) n from catalog_rules_rows where product='50'").n,
    200,
  );
  ({ d } = restart());
  await step(d, 1);
  assert.equal(remote.calls.length, before + 1);
  assert.equal(
    d.one("select count(*) n from catalog_rules_rows where product='50'").n,
    250,
  );
  assert.equal(held(d), 0);
  await drive(d, remote.reader, id, "review");
  // Restart while the review waits: the stamp the merchant saw still holds.
  const stamp = findJob(d, shop, id).stamp;
  ({ d } = restart());
  assert.equal(findJob(d, shop, id).state, "review");
  assert.deepEqual(confirmJob(d, shop, me, { job: id, stamp }), { ok: true });
  await step(d, 1);
  const count = () => d.one("select count(*) n from draft_history").n;
  const partial = count();
  assert.ok(partial > 0 && partial < 426);
  // Restart while drafts are being saved.
  ({ d } = restart());
  assert.equal(count(), partial);
  await drive(d, remote.reader, id, "done");
  assert.equal(count(), 89 * 2 + 250);
  assert.equal(
    d.one("select count(*) n from draft_history where revision<>1").n,
    0,
  );
  assert.deepEqual(
    remote.calls
      .filter((c) => c.name === "CatalogRulesScan")
      .map((c) => c.variables.after),
    [null, "20", "40", "60", "80"],
  );
});

// A product with `size` variants (a multiple of 100, at least 300) between
// two ordinary ones, from the scan to the last draft.
async function large(t, size, { finish = true } = {}) {
  const { d, remote, drafts, editor } = await fixture(t, {
    count: 3,
    sizes: (n) => (n === 2 ? size : 2),
  });
  const pages = size / 100,
    part = Math.floor(limits.factWork / size);
  const me = editor("1");
  const { id } = startJob(d, shop, me, whole);
  const step = (budget = 600_000) =>
    advance(d, shop, remote.reader, { steps: 1, budget });
  const reads = (from = 0) =>
    remote.calls.slice(from).filter((c) => c.name === "TargetVariants");
  const count = (table, where = "1") =>
    d.one(`select count(*) n from catalog_rules_${table} where ${where}`).n;
  await step(); // the source
  await step(); // product 1
  assert.equal(reads().length, 1);
  // Product 2 is one step of `pages` requests. One of them is not answered.
  const lost = pages - 1;
  let seen = 0;
  remote.state.fail = (name) =>
    name === "TargetVariants" && ++seen === lost ? Error("down") : null;
  await step();
  assert.deepEqual(
    reads()
      .slice(1)
      .map((c) => c.variables.ids.length),
    Array(lost).fill(100),
  );
  assert.equal(findJob(d, shop, id).failures, 1);
  assert.equal(held(d), (lost - 1) * 100);
  assert.equal(count("rows", "product='2'"), 0);
  remote.state.fail = null;
  // The next attempt asks for half as much per request and reads only the
  // 200 variants that are still missing.
  let from = remote.calls.length;
  await step();
  assert.deepEqual(
    reads(from).map((c) => [c.variables.ids.length, c.variables.ids[0]]),
    [1, 51, 101, 151].map((at) => [
      50,
      "gid://shopify/ProductVariant/" + (2_000_000 + size - 200 + at),
    ]),
  );
  // Each variant is compared with all its siblings, so the product is
  // checked in parts. The answered nodes are kept until the last part.
  assert.equal(count("rows", "product='2'"), part);
  assert.equal(count("products", "product='2' and state='pending'"), 1);
  assert.equal(held(d), size);
  if (!finish) return;
  from = remote.calls.length;
  await drive(d, remote.reader, id, "review");
  assert.equal(reads(from).length, 1); // product 3 only
  assert.equal(held(d), 0);
  const review = summary(d, findJob(d, shop, id), me);
  assert.deepEqual({ ...review.included }, { variants: size + 4, products: 3 });
  assert.deepEqual(confirmed(d, me, id), { ok: true });
  await step(); // product 1
  // With no time left a long step hands the shop lock back after every
  // answered request and continues behind it on the next call.
  from = remote.calls.length;
  await step(0);
  assert.deepEqual(
    remote.calls.slice(from).map((c) => c.name),
    ["CatalogRulesRecheck", "TargetVariants"],
  );
  assert.equal(findJob(d, shop, id).failures, 0);
  assert.equal(drafts().length, 2);
  // Stored nodes older than five minutes are not trusted: they are read again.
  d.run(
    "update catalog_rules_products set live_read=live_read-?",
    limits.liveAge + 1,
  );
  for (let turn = 0; turn < 60 && drafts().length === 2; turn++) await step(0);
  const applied = reads(from).map((c) => c.variables.ids);
  assert.equal(applied.length, pages + 1);
  assert.deepEqual(applied[0], applied[1]);
  assert.equal(new Set(applied.slice(1).flat()).size, size);
  assert.equal(applied.slice(1).flat().length, size);
  // The first part is saved. The product stays queued for the rest, which
  // needs no further variant read.
  assert.equal(drafts().length, 2 + part);
  assert.equal(count("products", "product='2' and state='checked'"), 1);
  from = remote.calls.length;
  await drive(d, remote.reader, id, "done");
  assert.equal(
    reads(from).filter((c) => c.variables.ids[0].includes("/2000")).length,
    0,
  );
  assert.equal(drafts().length, size + 4);
  assert.ok(drafts().every((r) => r.revision === 1 && r.name === "All"));
  assert.equal(new Set(drafts().map((r) => r.id)).size, size + 4);
  assert.equal(held(d), 0);
  assert.equal(summary(d, findJob(d, shop, id), me).skipped, 0);
}

test("a product with 2,000 variants is read in 20 requests of 100 and never starts over", async (t) => {
  // The local check of 2,000 siblings against each other takes half a
  // minute of processor time, so the whole job runs only on request:
  // CATALOG_RULES_LARGE=1 node --test features/catalog-rules/
  await large(t, 2000, { finish: process.env.CATALOG_RULES_LARGE === "1" });
});

test("a product with 600 variants is checked and saved in parts, each variant once", async (t) => {
  await large(t, 600);
});

test("a scan restarts behind the last product before Shopify's paging depth and lowers its page size after a failed read", async (t) => {
  const saved = { ...limits };
  t.after(() => Object.assign(limits, saved));
  const { d, store, remote, editor, ok, run } = await fixture(t, {
    count: 130,
  });
  const me = editor("1");
  // Shopify pages 25,000 objects deep. The fake refuses to page past 60.
  Object.assign(limits, { page: 20, pageDepth: 60 });
  store.depth = 60;
  const { id } = startJob(d, shop, me, whole);
  await drive(d, remote.reader, id, "review");
  const scans = remote.calls.filter((c) => c.name === "CatalogRulesScan");
  assert.deepEqual(
    scans.map((c) => [c.variables.query, c.variables.after]),
    [
      [null, null],
      [null, "20"],
      [null, "40"],
      ["id:>60", null],
      ["id:>60", "80"],
      ["id:>60", "100"],
      ["id:>120", null],
    ],
  );
  const view = summary(d, findJob(d, shop, id), me);
  assert.equal(view.products.matched, 130);
  assert.equal(view.scanned, 130);
  assert.deepEqual({ ...view.included }, { variants: 260, products: 130 });
  await ok("catalogRulesCancel", { job: id });

  // A collection has no ID filter: one that is deeper is refused whole.
  for (const p of store.products) store.collection.add(p.id);
  const big = await ok(
    "catalogRulesStart",
    start({ kind: "collection", value: "7" }),
  );
  const refused = await run(big.job.id);
  assert.deepEqual(
    [refused.state, refused.fault, refused.retryable],
    ["failed", "collection_limit", false],
  );
  // One of exactly the depth is read to its end.
  store.collection.clear();
  for (const p of store.products.slice(0, 60)) store.collection.add(p.id);
  const fits = await ok(
    "catalogRulesStart",
    start({ kind: "collection", value: "7" }),
  );
  const read = await run(fits.job.id);
  assert.deepEqual([read.state, read.products.matched], ["review", 60]);
  await ok("catalogRulesCancel", { job: read.id });

  // After a failed read the next request asks for half the page.
  Object.assign(limits, saved);
  delete store.depth;
  remote.calls.length = 0;
  const next = startJob(d, shop, me, whole);
  const step = () => advance(d, shop, remote.reader, { steps: 1, budget: 0 });
  remote.state.fail = () => Error("down");
  for (let n = 0; n < 5; n++) await step();
  // A page that is not in ascending ID order is a failed read as well, and
  // nothing of it is stored.
  remote.state.fail = null;
  store.products.reverse();
  const reader = async (query, variables) => {
    const data = await remote.reader(query, variables);
    data.products?.nodes.reverse();
    return data;
  };
  await advance(d, shop, reader, { steps: 1, budget: 0 });
  store.products.reverse();
  assert.equal(findJob(d, shop, next.id).state, "failed");
  assert.equal(
    d.one("select count(*) n from catalog_rules_products where job=?", next.id)
      .n,
    0,
  );
  assert.deepEqual(retryJob(d, shop, me, { job: next.id }), { ok: true });
  await step();
  assert.deepEqual(
    remote.calls.map((c) => c.variables.first),
    [250, 125, 62, 31, 25, 25, 250],
  );
  assert.equal(findJob(d, shop, next.id).scanned, 130);
});

test("the migration adds the scan columns to a database of the first release", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE stores(shop TEXT PRIMARY KEY);
    CREATE TABLE catalog_rules_jobs(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL, editor TEXT NOT NULL, kind TEXT NOT NULL,
      value TEXT NOT NULL, label TEXT NOT NULL, name TEXT NOT NULL, date TEXT,
      generation TEXT NOT NULL, state TEXT NOT NULL, resume TEXT, fault TEXT,
      cursor TEXT, currency TEXT, scanned INTEGER NOT NULL DEFAULT 0,
      duplicates INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0, stamp INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, reviewed INTEGER,
      PRIMARY KEY(shop,id));
    INSERT INTO stores VALUES('${shop}');
    INSERT INTO catalog_rules_jobs(shop,id,editor,kind,value,label,name,generation,state,cursor,created,updated)
      VALUES('${shop}','j','e','catalog','all','','n','g','collecting','c',1,1);`);
  migrate(db);
  migrate(db);
  assert.deepEqual(
    {
      ...db.prepare("SELECT cursor,anchor,paged FROM catalog_rules_jobs").get(),
    },
    { cursor: "c", anchor: null, paged: 0 },
  );
  db.close();
});

// ------------------------------------------------------------ safety at apply

const product = (store, n) =>
  store.products.find((p) => p.id.endsWith("/" + n));
const variant = (store, id) =>
  store.variants.find((v) => v.id.endsWith("/" + id));
const item = (d, id, set) =>
  d.run(`update items set ${set} where shop=? and id=?`, shop, String(id));
const meta = (d, id, set) =>
  d.run(
    `update catalog_meta set ${set} where shop=? and id=?`,
    shop,
    String(id),
  );
const draftElsewhere = (d, id) =>
  d.run(
    "insert into draft_history(shop,id,revision,name,date,saved,fingerprint) values(?,?,?,?,?,?,?)",
    shop,
    String(id),
    1,
    "Manual",
    date,
    1,
    "x",
  );
const pendingPlan = (d, id) =>
  d.run(
    "insert into pending_plans(shop,id,code,eta,created) values(?,?,?,?,?)",
    shop,
    String(id),
    "code-" + id,
    date,
    1,
  );

// Every check the engine applies before it writes a draft, each broken for
// one product after the merchant reviewed it and before the job saves it.
// "live" is what Shopify answers at that moment, "local" the synced catalog.
const changes = {
  "left the source (vendor changed)": (n, { store }) =>
    (product(store, n).vendor = "Elsewhere"),
  "product deleted": (n, { store }) =>
    store.products.splice(store.products.indexOf(product(store, n)), 1),
  "product archived": (n, { store }) => (product(store, n).status = "ARCHIVED"),
  "product set to draft": (n, { store }) =>
    (product(store, n).status = "DRAFT"),
  "removed from the online store": (n, { store }) =>
    Object.assign(product(store, n), {
      onlineStoreUrl: null,
      publishedAt: null,
    }),
  "a variant was added": (n, { store }) =>
    (product(store, n).variantsCount = { count: 3 }),
  "now sold with a selling plan only": (n, { store }) =>
    (product(store, n).requiresSellingPlan = true),
  "handle changed": (n, { store }) => (product(store, n).handle = "renamed"),
  "theme template changed": (n, { store }) =>
    (product(store, n).templateSuffix = "special"),
  "product title changed": (n, { store }) => (product(store, n).title = "New"),
  "live: not sold out any more": (n, { store }) =>
    (variant(store, n * 10 + 1).sellableOnlineQuantity = 5),
  "live: overselling enabled": (n, { store }) =>
    (variant(store, n * 10 + 2).inventoryPolicy = "CONTINUE"),
  "live: inventory no longer tracked": (n, { store }) =>
    (variant(store, n * 10 + 1).inventoryItem = { tracked: false }),
  "live: price changed": (n, { store }) =>
    (variant(store, n * 10 + 1).price = "21.00"),
  "live: SKU changed": (n, { store }) =>
    (variant(store, n * 10 + 2).sku = "NEW"),
  "live: SKU removed": (n, { store }) =>
    (variant(store, n * 10 + 2).sku = null),
  "live: variant renamed": (n, { store }) =>
    (variant(store, n * 10 + 1).displayName = "Other"),
  "live: option value changed": (n, { store }) =>
    (variant(store, n * 10 + 1).selectedOptions = [
      { name: "Size", value: "XL" },
    ]),
  "live: already in another offer (selling plan group)": (n, { store }) =>
    (variant(store, n * 10 + 1).sellingPlanGroups = {
      nodes: [{ id: "gid://shopify/SellingPlanGroup/9" }],
    }),
  "live: variant deleted": (n, { store }) =>
    store.variants.splice(
      store.variants.indexOf(variant(store, n * 10 + 2)),
      1,
    ),
  "live: variant belongs to another product": (n, { store }) =>
    (variant(store, n * 10 + 1).product = { id: "gid://shopify/Product/1" }),
  "local: restocked": (n, { d }) => stock(d, n, 3),
  "local: stock unknown": (n, { d }) => item(d, n * 10 + 1, "stock=null"),
  "local: one variant has this app's offer": (n, { d }) =>
    item(d, n * 10 + 1, "plan='gid://shopify/SellingPlan/1'"),
  "local: an offer is being created": (n, { d }) => pendingPlan(d, n * 10 + 2),
  "local: another app's selling plan group": (n, { d }) =>
    item(d, n * 10 + 1, "has_group=1"),
  "local: selling plan state unknown": (n, { d }) =>
    item(d, n * 10 + 1, "has_group=null"),
  "local: selling plan only": (n, { d }) => item(d, n * 10 + 1, "planonly=1"),
  "local: overselling enabled": (n, { d }) =>
    item(d, n * 10 + 2, "policy='CONTINUE'"),
  "local: a variant is unpublished": (n, { d }) =>
    item(d, n * 10 + 1, "url=null"),
  "local: a variant left the catalog": (n, { d }) =>
    d.run("delete from items where shop=? and id=?", shop, String(n * 10 + 2)),
  "local: SKU changed in the sync": (n, { d }) =>
    meta(d, n * 10 + 1, "sku='SYNCED'"),
  "local: price changed in the sync": (n, { d }) =>
    meta(d, n * 10 + 2, "price='99.00'"),
  "local: variant count changed in the sync": (n, { d }) =>
    d.run(
      "update items set variant_count=3 where shop=? and product_gid=?",
      shop,
      "gid://shopify/Product/" + n,
    ),
  "local: a draft was saved elsewhere": (n, { d }) =>
    draftElsewhere(d, n * 10 + 1),
};

test("no draft is written for a variant that fails any safety check when the job saves", async (t) => {
  const names = Object.keys(changes);
  const fx = await fixture(t, { count: 2 * (names.length + 12) });
  const { d, ok, run, drafts } = fx;
  const { job } = await ok("catalogRulesStart", start());
  let review = await run(job.id);
  // Acme sells the even products. Every one of them passed the review.
  const acme = names.length + 12;
  assert.deepEqual(review.included, { variants: 2 * acme, products: acme });
  // The first even products each fail one check. The next one is excluded
  // by the merchant. The rest stay as reviewed.
  const cases = names.map((name, index) => [name, 2 * (index + 1)]);
  const removed = 2 * (names.length + 1);
  review = (
    await ok("catalogRulesExclude", {
      job: job.id,
      product: String(removed),
      excluded: true,
    })
  ).job;
  for (const [name, n] of cases) changes[name](n, fx);
  const before = drafts().length; // the one saved elsewhere
  assert.equal(before, 1);
  assert.equal(
    (
      await ok("catalogRulesConfirm", {
        job: job.id,
        stamp: review.stamp,
        reviewed: true,
      })
    ).ok,
    true,
  );
  const done = await run(job.id);
  assert.equal(done.state, "done");
  const saved = drafts().filter((r) => r.name === "Spring batch");
  const productOf = (id) => Number(id.slice(0, -1));
  for (const [name, n] of cases)
    assert.deepEqual(
      saved.filter((r) => productOf(r.id) === n),
      [],
      name,
    );
  assert.deepEqual(
    saved.filter((r) => productOf(r.id) === removed),
    [],
    "excluded by the merchant",
  );
  // Exactly the untouched products were drafted, both variants, once.
  const expected = [];
  for (let n = removed + 2; n <= 2 * acme; n += 2)
    expected.push(String(n * 10 + 1), String(n * 10 + 2));
  assert.deepEqual(saved.map((r) => r.id).sort(), expected.sort());
  assert.ok(saved.every((r) => r.revision === 1));
  assert.equal(done.saved, 22);
  // Every reviewed variant of a failed product is reported as skipped.
  assert.equal(done.skipped, 2 * names.length);
  assert.deepEqual(done.reasons.excluded, { products: 1, variants: 2 });
  assert.equal(d.all("select * from protections").length, 0);

  // A change of the shop currency skips everything.
  const next = await ok(
    "catalogRulesStart",
    start({ kind: "vendor", value: "other", name: "Odd" }),
  );
  const second = await run(next.job.id);
  assert.ok(second.included.variants > 0);
  fx.store.currency = "EUR";
  await ok("catalogRulesConfirm", {
    job: next.job.id,
    stamp: second.stamp,
    reviewed: true,
  });
  const none = await run(next.job.id);
  assert.deepEqual(
    [none.state, none.saved, none.skipped],
    ["done", 0, second.included.variants],
  );
  assert.equal(drafts().filter((r) => r.name === "Odd").length, 0);
});

test("a CSV job checks every row again when it saves", async (t) => {
  const { d, ok, run, drafts } = await fixture(t, { count: 30 });
  const rows = [];
  for (let n = 1; n <= 30; n++)
    for (const v of [1, 2])
      rows.push([String(n * 10 + v), `S-${n}-${v}`, date]);
  const { job } = await ok("catalogRulesStart", { kind: "csv", name: "File" });
  for (let at = 0; at < rows.length; at += 30)
    await ok("catalogRulesUpload", {
      job: job.id,
      offset: at + 2,
      rows: rows.slice(at, at + 30),
      last: at + 30 >= rows.length,
    });
  const review = await run(job.id);
  assert.equal(review.included.variants, 60);
  // One change per product, after the review. The whole family is refused:
  // the reviewed fingerprint covers every sibling.
  const local = {
    restocked: (n) => item(d, n * 10 + 1, "stock=4"),
    "stock unknown": (n) => item(d, n * 10 + 1, "stock=null"),
    "this app's offer": (n) => item(d, n * 10 + 1, "plan='gid://x/1'"),
    "an offer is being created": (n) => pendingPlan(d, n * 10 + 1),
    "another selling plan group": (n) => item(d, n * 10 + 1, "has_group=1"),
    unpublished: (n) => item(d, n * 10 + 1, "url=null"),
    "left the catalog": (n) =>
      d.run(
        "delete from items where shop=? and id=?",
        shop,
        String(n * 10 + 1),
      ),
    "SKU changed": (n) => meta(d, n * 10 + 1, "sku='OTHER'"),
    "price changed": (n) => meta(d, n * 10 + 1, "price='1.00'"),
    "overselling enabled": (n) => item(d, n * 10 + 1, "policy='CONTINUE'"),
    "a draft was saved elsewhere": (n) => draftElsewhere(d, n * 10 + 1),
  };
  const names = Object.keys(local);
  names.forEach((name, index) => local[name](index + 1));
  await ok("catalogRulesConfirm", {
    job: job.id,
    stamp: review.stamp,
    reviewed: true,
  });
  const done = await run(job.id);
  const saved = drafts().filter((r) => r.name === "File");
  const sibling = {};
  names.forEach((name, index) => {
    const mine = saved
      .filter((r) => Number(r.id.slice(0, -1)) === index + 1)
      .map((r) => r.id);
    // The changed variant itself is never drafted.
    assert.ok(!mine.includes(String((index + 1) * 10 + 1)), name);
    sibling[name] = mine.length === 1;
  });
  // The sibling in the same file is refused too, because the reviewed
  // fingerprint covers the whole family. The two exceptions are the rule of
  // the shared batch check (batchFact in campaigns.js, also used by the
  // 25-row CSV): a pending offer and a draft belong to one variant only.
  assert.deepEqual(
    names.filter((name) => sibling[name]),
    ["an offer is being created", "a draft was saved elsewhere"],
  );
  assert.equal(done.state, "done");
  assert.equal(saved.length, (30 - names.length) * 2 + 2);
  assert.ok(saved.every((r) => r.revision === 1));
});

test("a dispatch date that passes while the job waits is never drafted", async (t) => {
  const { d, remote, editor, drafts } = await fixture(t, { count: 6 });
  const me = editor("1");
  const real = Date.now();
  const soon = new Date(real + 2 * 86_400_000).toISOString().slice(0, 10);
  const { id } = startJob(d, shop, me, { ...whole, date: soon });
  await drive(d, remote.reader, id, "review");
  const { stamp } = findJob(d, shop, id);
  // Half a day later the review can still be confirmed.
  t.mock.timers.enable({ apis: ["Date"], now: real + 43_200_000 });
  assert.deepEqual(confirmJob(d, shop, me, { job: id, stamp }), { ok: true });
  // The job is then held up until the date has passed.
  t.mock.timers.setTime(real + 4 * 86_400_000);
  await drive(d, remote.reader, id, "done");
  assert.equal(drafts().length, 0);
  const view = summary(d, findJob(d, shop, id), me);
  assert.deepEqual([view.saved, view.skipped], [0, 12]);
  // And a review cannot be confirmed once its date has passed.
  t.mock.timers.setTime(real);
  const again = startJob(d, shop, me, { ...whole, date: soon });
  await drive(d, remote.reader, again.id, "review");
  d.run("update catalog_rules_jobs set date='2001-01-01' where id=?", again.id);
  assert.deepEqual(confirmed(d, me, again.id), { ok: false, reason: "date" });
  assert.equal(drafts().length, 0);
});

// ------------------------------------------------------------ stale reviews

test("only the latest review of a job can be confirmed, once", async (t) => {
  const { d, ok, run, drafts, admin, remote, editor } = await fixture(t, {
    count: 20,
  });
  const me = editor("1");
  const confirm = (job, stamp, token) =>
    ok("catalogRulesConfirm", { job, stamp, reviewed: true }, token);
  const { job } = await ok("catalogRulesStart", start());
  // Before the review exists nothing can be confirmed, whatever the stamp.
  for (const stamp of [0, 1, 2])
    assert.equal((await confirm(job.id, stamp)).reason, "changed");
  const review = await run(job.id);
  assert.equal(review.stamp, 1);
  // A stamp the server never issued, or one of an earlier review.
  for (const stamp of [0, 2, 99])
    assert.equal((await confirm(job.id, stamp)).reason, "changed");
  // The stamp is a non-negative integer and the acknowledgement is required.
  for (const body of [
    { job: job.id, stamp: "1", reviewed: true },
    { job: job.id, stamp: -1, reviewed: true },
    { job: job.id, stamp: 1.5, reviewed: true },
    { job: job.id, stamp: 1, reviewed: false },
    { job: job.id, stamp: 1 },
    { job: "x", stamp: 1, reviewed: true },
    { job: job.id, stamp: 1, reviewed: true, force: true },
  ])
    await admin("catalogRulesConfirm", body).expect(400);
  // Excluding and including again gives the same selection but two newer
  // reviews: the tab that still shows the first one cannot confirm.
  const toggle = (excluded) =>
    ok("catalogRulesExclude", { job: job.id, product: "2", excluded });
  assert.equal((await toggle(true)).job.stamp, 2);
  // A repeated request (a lost response) changes nothing.
  assert.deepEqual(
    [(await toggle(true)).changed, (await toggle(true)).job.stamp],
    [false, 2],
  );
  assert.equal((await toggle(false)).job.stamp, 3);
  assert.equal((await confirm(job.id, 1)).reason, "changed");
  assert.equal((await confirm(job.id, 2)).reason, "changed");
  assert.equal(drafts().length, 0);
  // The merchant scans again: the old job is cancelled and a new one made.
  await ok("catalogRulesCancel", { job: job.id });
  const second = await ok("catalogRulesStart", start({ name: "Second" }));
  const next = await run(second.job.id);
  // Both reviews carry stamp 1. The old job still cannot be confirmed, and
  // its stamp does not confirm the new job for someone else.
  assert.equal(next.stamp, 1);
  assert.equal((await confirm(job.id, 3)).reason, "changed");
  assert.equal((await confirm(job.id, 1)).reason, "changed");
  assert.equal((await confirm(second.job.id, 1, "staff")).reason, "missing");
  assert.equal(drafts().length, 0);
  // A reinstall replaced the catalog under the review: refused and ended.
  const { generation } = d.one(
    "select generation from installations where shop=?",
    shop,
  );
  d.run("update installations set generation='next' where shop=?", shop);
  const reinstalled = await confirm(second.job.id, 1);
  assert.deepEqual(
    [reinstalled.reason, reinstalled.job.state, reinstalled.job.fault],
    ["reinstalled", "failed", "reinstalled"],
  );
  assert.equal(
    (await ok("catalogRulesRetry", { job: second.job.id })).ok,
    false,
  );
  d.run("update installations set generation=? where shop=?", generation, shop);
  assert.equal((await confirm(second.job.id, 1)).reason, "changed");
  assert.equal(drafts().length, 0);

  // A double submit: both requests are answered, the drafts are written once.
  const third = await ok("catalogRulesStart", start({ name: "Third" }));
  const last = await run(third.job.id);
  const [a, b] = await Promise.all([
    confirm(third.job.id, last.stamp),
    confirm(third.job.id, last.stamp),
  ]);
  assert.deepEqual([a.ok, b.ok], [true, true]);
  // Once confirmed the selection is fixed.
  assert.equal(
    (
      await ok("catalogRulesExclude", {
        job: third.job.id,
        product: "2",
        excluded: true,
      })
    ).ok,
    false,
  );
  // The read fails until the job stops, and the review ages meanwhile:
  // saving does not continue under a review that could not be confirmed.
  remote.state.fail = () => Error("down");
  const stopped = await run(third.job.id);
  assert.deepEqual([stopped.state, stopped.retryable], ["failed", true]);
  remote.state.fail = null;
  const reviewed = findJob(d, shop, third.job.id).reviewed;
  d.run(
    "update catalog_rules_jobs set reviewed=? where id=?",
    Date.now() - limits.reviewAge - 1,
    third.job.id,
  );
  assert.deepEqual(retryJob(d, shop, me, { job: third.job.id }), {
    ok: false,
    reason: "stale",
  });
  assert.equal(drafts().length, 0);
  d.run(
    "update catalog_rules_jobs set reviewed=? where id=?",
    reviewed,
    third.job.id,
  );
  assert.equal((await ok("catalogRulesRetry", { job: third.job.id })).ok, true);
  const done = await run(third.job.id);
  assert.equal(done.saved, 20);
  assert.equal((await confirm(third.job.id, last.stamp)).ok, true);
  await run(third.job.id);
  assert.equal(drafts().length, 20);
  assert.ok(drafts().every((r) => r.revision === 1 && r.name === "Third"));
});

// ------------------------------------------------------------ CSV in and out

test("CSV rows are validated, bounded and never reach another shop's catalog", async (t) => {
  const saved = { ...limits };
  t.after(() => Object.assign(limits, saved));
  const { d, ok, run, drafts, admin } = await fixture(t, { count: 12 });
  const { job } = await ok("catalogRulesStart", { kind: "csv", name: "File" });
  const upload = (rest, token) =>
    admin("catalogRulesUpload", { job: job.id, offset: 2, ...rest }, token);
  const row = ["11", "S-1-1", date];
  // Shape: strict keys, numeric IDs without sign, zero or formula, a SKU of
  // at most 120 characters, a real calendar date, at most 60 rows a request.
  for (const body of [
    { rows: [row], shop: other },
    { rows: [row], editor: "x" },
    { rows: [["011", "S", date]] },
    { rows: [["-11", "S", date]] },
    { rows: [["=11", "S", date]] },
    { rows: [["1e3", "S", date]] },
    { rows: [[11, "S", date]] },
    { rows: [["11", "S".repeat(121), date]] },
    { rows: [["11", "S", "2099-02-31"]] },
    { rows: [["11", "S", date + "T00:00"]] },
    { rows: [["11", "S", date, "extra"]] },
    { rows: [["11", "S"]] },
    { rows: Array(61).fill(row) },
    { rows: [row], offset: 1 },
    { rows: [row], offset: 1.5 },
    { rows: [row], job: "not-a-job" },
    { rows: "11,S," + date },
  ])
    await upload(body).expect(400);
  // A request body over 4 kB is refused by the server before the feature
  // sees it (the panel sends at most 3 kB of rows a request).
  const oversized = await upload({
    rows: Array(60).fill(["11", "S".repeat(120), date]),
  });
  assert.ok(oversized.status >= 400 && oversized.body.ok !== true);
  // Roles: no session, a forged one, staff without edit access.
  await upload({ rows: [row] }, null).expect(401);
  await upload({ rows: [row] }, "forged").expect(401);
  await upload({ rows: [row] }, "viewer").expect(403);
  // Another editor cannot add rows to this job.
  assert.deepEqual((await upload({ rows: [row] }, "staff").expect(200)).body, {
    ok: false,
    reason: "missing",
  });
  assert.equal(d.one("select count(*) n from catalog_rules_rows").n, 0);
  // The row limit refuses the whole request that passes it.
  limits.csvRows = 3;
  assert.equal(
    (await upload({ rows: [row, ["12", "S-1-2", date]] })).body.rows,
    2,
  );
  assert.deepEqual(
    (
      await upload({
        offset: 4,
        rows: [
          ["21", "S-2-1", date],
          ["22", "S-2-2", date],
        ],
      })
    ).body,
    { ok: false, reason: "too_many_rows" },
  );
  assert.equal(d.one("select count(*) n from catalog_rules_rows").n, 2);
  Object.assign(limits, saved);
  // Variant 51 exists in the other shop's catalog only. Its row, the same
  // variant on a second line, a SKU that a spreadsheet would run, and a
  // SKU with an undecodable byte are stored as text and fail the check.
  d.run("delete from items where shop=? and id='51'", shop);
  assert.ok(d.one("select 1 from items where shop=? and id='51'", other));
  const rest = [
    ["51", "S-5-1", date],
    ["61", '=HYPERLINK("http://x.invalid")', date],
    ["62", "S-6-\uFFFD", date],
    ["11", "S-1-1", "2099-12-31"],
  ];
  const closed = (await upload({ offset: 4, rows: rest, last: true })).body;
  assert.deepEqual(closed, { ok: true, rows: 5 });
  const review = await run(job.id);
  assert.equal(review.duplicates, 1);
  assert.deepEqual({ ...review.included }, { variants: 2, products: 0 });
  const bad = await ok("catalogRulesRows", { job: job.id, view: "excluded" });
  assert.deepEqual(
    bad.rows.map((r) => [r.id, r.line, r.reason]),
    [
      ["51", 4, "facts"],
      ["61", 5, "facts"],
      ["62", 6, "facts"],
    ],
  );
  await ok("catalogRulesConfirm", {
    job: job.id,
    stamp: review.stamp,
    reviewed: true,
  });
  await run(job.id);
  // The first line of a repeated variant wins, with its own date.
  assert.deepEqual(
    drafts().map((r) => [r.id, r.date]),
    [
      ["11", date],
      ["12", date],
    ],
  );
  assert.equal(drafts(other).length, 0);
});

test("the exclusion list is exported in pages to editors of the shop only", async (t) => {
  const { d, store, ok, run, admin } = await fixture(t, { count: 12 });
  stock(d, 2, 4);
  product(store, 2).title = '=cmd|" /C calc"!A0';
  draftElsewhere(d, 41);
  const { job } = await ok("catalogRulesStart", start());
  const review = await run(job.id);
  await ok("catalogRulesExclude", {
    job: review.id,
    product: "6",
    excluded: true,
  });
  const part = (name, rest = {}, token) =>
    admin("catalogRulesExport", { job: job.id, part: name, ...rest }, token);
  assert.deepEqual((await part("products").expect(200)).body, {
    ok: true,
    next: null,
    rows: [
      {
        product: "2",
        title: '=cmd|" /C calc"!A0',
        variants: 2,
        reason: "stock",
      },
      { product: "6", title: "Style 6", variants: 2, reason: "excluded" },
    ],
  });
  assert.deepEqual((await part("variants").expect(200)).body, {
    ok: true,
    next: null,
    rows: [
      {
        id: "41",
        product: "4",
        title: "Style 4 / 1",
        sku: "S-4-1",
        date,
        line: null,
        reason: "drafted",
      },
    ],
  });
  // Any editor of the shop may read it. Nobody else.
  assert.equal((await part("products", {}, "staff").expect(200)).body.ok, true);
  await part("products", {}, "viewer").expect(403);
  await part("products", {}, null).expect(401);
  await part("products", {}, "forged").expect(401);
  for (const body of [
    { part: "everything" },
    { shop: other },
    { after: "x" },
    { after: "1 OR 1=1" },
    { job: "x" },
  ])
    await part("products", body).expect(400);
  assert.deepEqual(
    (
      await part("products", {
        job: "5f0c1b9e-4f52-4c4b-9f5e-1d2a3b4c5d6e",
      }).expect(200)
    ).body,
    { ok: false, reason: "missing" },
  );
  await ok("catalogRulesCancel", { job: job.id });

  // A long list arrives in pages of 400, each row once.
  const file = await ok("catalogRulesStart", { kind: "csv", name: "File" });
  const rows = Array.from({ length: 450 }, (_, i) => [
    String(900_000 + i),
    "X-" + i,
    date,
  ]);
  for (let at = 0; at < rows.length; at += 50)
    await ok("catalogRulesUpload", {
      job: file.job.id,
      offset: at + 2,
      rows: rows.slice(at, at + 50),
      last: at + 50 >= rows.length,
    });
  await run(file.job.id);
  const first = await ok("catalogRulesExport", {
    job: file.job.id,
    part: "variants",
  });
  assert.equal(first.rows.length, 400);
  assert.equal(first.next, "900399");
  const second = await ok("catalogRulesExport", {
    job: file.job.id,
    part: "variants",
    after: first.next,
  });
  assert.equal(second.rows.length, 50);
  assert.equal(second.next, null);
  assert.equal(
    new Set([...first.rows, ...second.rows].map((r) => r.id)).size,
    450,
  );
  assert.deepEqual(first.rows[0], {
    id: "900000",
    product: null,
    title: null,
    sku: "X-0",
    date,
    line: 2,
    reason: "facts",
  });

  // Flag off, or without the campaign tools, the action does not exist.
  const off = await fixture(t, { flag: "0" });
  await off
    .admin("catalogRulesExport", { job: job.id, part: "products" })
    .expect(400);
  const bare = await fixture(t, { tools: "0" });
  await bare
    .admin("catalogRulesExport", { job: job.id, part: "products" })
    .expect(404);
});

// A panel in JSDOM with a scripted server.
function panel(t, reply, { locale = "en", data = { canEdit: true } } = {}) {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const dom = new JSDOM(
    `<!doctype html><html lang="en"><body><div id="cards"></div>${html}</body></html>`,
    {
      runScripts: "dangerously",
      url: "https://test.invalid/?locale=" + locale,
    },
  );
  t.after(() => dom.window.close());
  const w = dom.window,
    el = (name) => w.document.getElementById("catalogRules" + name);
  quick(w);
  const sent = [];
  const render = (job = null) =>
    w.psFeatures["catalog-rules"](
      w.document.getElementById("cards"),
      { available: true, job },
      data,
      async (body) => {
        sent.push(JSON.parse(JSON.stringify(body)));
        return reply(body);
      },
    );
  const text = Function(
    "return " + /const text = (\{[\s\S]*?\n    \});\n/.exec(html)[1],
  )();
  return { w, el, sent, render, text: text[locale] };
}

test("the panel exports the exclusion list as a CSV no spreadsheet will run", async (t) => {
  const job = {
    id: "5f0c1b9e-4f52-4c4b-9f5e-1d2a3b4c5d6e",
    kind: "vendor",
    label: "acme",
    name: "Lot",
    date,
    state: "review",
    mine: true,
    stamp: 1,
    updated: 1,
    scanned: 3,
    estimate: null,
    duplicates: 0,
    retrying: 0,
    waiting: false,
    products: { matched: 3, checked: 3, applied: 0 },
    rows: { total: 4, pending: 0, saved: 0, skipped: 0 },
    included: { variants: 2, products: 1 },
    saved: 0,
    skipped: 0,
    reasons: { stock: { products: 1, variants: 2 } },
  };
  let fail = false;
  const { w, el, sent, render, text } = panel(
    t,
    (body) => {
      if (body.action === "catalogRulesRows")
        return { ok: true, next: null, rows: [] };
      if (body.action !== "catalogRulesExport") return { ok: true, job };
      if (fail) throw Error("network");
      if (body.part === "products")
        return body.after
          ? {
              ok: true,
              next: null,
              rows: [
                {
                  product: "9",
                  title: 'Say "hi", twice',
                  variants: 1,
                  reason: "excluded",
                },
              ],
            }
          : {
              ok: true,
              next: "2",
              rows: [
                {
                  product: "2",
                  title: '=cmd|" /C calc"!A0',
                  variants: 2,
                  reason: "stock",
                },
              ],
            };
      return {
        ok: true,
        next: null,
        rows: [
          {
            id: "41",
            product: "4",
            title: " \u200b+SUM(A1)",
            sku: "-1\r\n@x\tend",
            date,
            line: null,
            reason: "drafted",
          },
          {
            id: "42",
            product: "4",
            title: "＝1",
            sku: "plain",
            date,
            line: null,
            reason: "unknown_code",
          },
        ],
      };
    },
    { locale: "fr" },
  );
  const files = [];
  w.URL.createObjectURL = (blob) => {
    files.push(blob);
    return "blob:fixture";
  };
  w.URL.revokeObjectURL = () => {};
  let name;
  w.HTMLAnchorElement.prototype.click = function () {
    name = this.download;
  };
  render(job);
  assert.equal(el("Export").textContent, text.export);
  assert.ok(!el("Review").hidden && !el("Export").disabled);
  el("Export").click();
  await settled(
    () => files.length === 1,
    () => el("Status").textContent,
  );
  const body = await new Promise((resolve) => {
    const reader = new w.FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result));
    reader.readAsArrayBuffer(files[0]);
  });
  assert.equal(files[0].type, "text/csv;charset=utf-8");
  assert.equal(name, "preorder-draft-exclusions.csv");
  const csv = new TextDecoder("utf-8", { ignoreBOM: true }).decode(body);
  const h = text.exportHead;
  assert.equal(
    csv,
    "\uFEFF" +
      [
        `"${h.product}","${h.variant}","${h.title}","${h.sku}","${h.line}","${h.count}","${h.code}","${h.reason}"`,
        `"2","","'=cmd|"" /C calc""!A0","","","2","stock","${text.reasons.stock}"`,
        `"9","","Say ""hi"", twice","","","1","excluded","${text.reasons.excluded}"`,
        `"4","41","' \u200b+SUM(A1)","'-1  @x end","","","drafted","${text.reasons.drafted}"`,
        `"4","42","'＝1","plain","","","unknown_code","unknown_code"`,
      ].join("\r\n") +
      "\r\n",
  );
  // No cell can start a formula, and no cell holds a line break.
  for (const line of csv.slice(1).trimEnd().split("\r\n"))
    for (const cell of line.slice(1, -1).split('","'))
      assert.ok(!/^[\s\u200b]*[=+@\-＝＋＠－]/u.test(cell), cell);
  assert.deepEqual(
    sent.filter((b) => b.action === "catalogRulesExport"),
    [
      { action: "catalogRulesExport", job: job.id, part: "products" },
      {
        action: "catalogRulesExport",
        job: job.id,
        part: "products",
        after: "2",
      },
      { action: "catalogRulesExport", job: job.id, part: "variants" },
    ],
  );
  assert.equal(w.document.querySelectorAll("#catalogRulesReview a").length, 0);
  assert.equal(el("Status").textContent, "");
  // A failed page produces no file and a translated message.
  fail = true;
  el("Export").click();
  await settled(
    () => el("Status").textContent === text.failed,
    () => el("Status").textContent,
  );
  assert.equal(files.length, 1);
  assert.ok(!el("Export").disabled);
});

test("the panel refuses an unsafe or oversized CSV before anything is sent", async (t) => {
  const id = "5f0c1b9e-4f52-4c4b-9f5e-1d2a3b4c5d6e";
  const view = (state) => ({
    id,
    kind: "csv",
    label: "",
    name: "Lot",
    date: null,
    state,
    mine: true,
    stamp: 1,
    updated: 1,
    scanned: 0,
    estimate: null,
    duplicates: 0,
    retrying: 0,
    waiting: false,
    products: { matched: 0, checked: 0, applied: 0 },
    rows: { total: 0, pending: 0, saved: 0, skipped: 0 },
    included: { variants: 0, products: 0 },
    saved: 0,
    skipped: 0,
    reasons: {},
  });
  async function choose(file) {
    let state = "uploading";
    const { el, sent, render, text } = panel(t, (body) => {
      if (body.action === "catalogRulesUpload") {
        if (body.last) state = "review";
        return { ok: true, rows: body.rows.length };
      }
      if (body.action === "catalogRulesRows")
        return { ok: true, next: null, rows: [] };
      return { ok: true, job: view(state) };
    });
    render();
    el("Kind").value = "csv";
    el("Name").value = "Lot";
    Object.defineProperty(el("File"), "files", { value: [file] });
    el("Start").click();
    await settled(
      () => el("Status").textContent || state === "review",
      () => "nothing happened",
    );
    return { status: el("Status").textContent, sent, text };
  }
  const of = (content) => ({ size: content.length, text: async () => content });
  const head = "variant,sku,dispatch\n";
  // Never read: the size is checked first.
  let read = false;
  const huge = await choose({
    size: 4194305,
    text: async () => ((read = true), head),
  });
  assert.equal(huge.status, huge.text.csvSize);
  assert.ok(!read && !huge.sent.length);
  const refused = [
    [head + `11,S,${date}\n`.repeat(50001), "csvSize"],
    [head, "csvSize"],
    ["", "csvHeader"],
    ["id,sku,date\n11,S," + date, "csvHeader"],
    // A UTF-16 file read as UTF-8.
    [
      new TextDecoder().decode(
        new Uint8Array([0xff, 0xfe, 0x76, 0x00, 0x61, 0x00, 0x72, 0x00]),
      ),
      "csvHeader",
    ],
    [head + `=11,S,${date}`, "csvRow"],
    [head + `+11,S,${date}`, "csvRow"],
    [head + `011,S,${date}`, "csvRow"],
    [head + `11,S,${date},extra`, "csvRow"],
    [head + `11,${"S".repeat(121)},${date}`, "csvRow"],
    [head + "11,S,2001-01-01", "csvDate"],
    [head + "11,S,tomorrow", "csvDate"],
    [head + `11,"S,${date}`, "csvQuote"],
    // A line break inside a quoted cell ends the line.
    [head + `11,"S\nT",${date}`, "csvQuote"],
  ];
  for (const [content, key] of refused) {
    const result = await choose(of(content));
    const expected = result.text[key].replace("{n}", "2");
    assert.equal(result.status, expected, JSON.stringify(content.slice(0, 40)));
    assert.equal(result.sent.length, 0);
  }
  // A byte order mark, Windows line ends, quoted cells and a SKU that looks
  // like a formula are data: the SKU travels unchanged and is only compared.
  const good = await choose(
    of(
      "\uFEFFvariant,sku,dispatch\r\n" +
        `11,"A,""B""",${date}\r\n` +
        `12,=1+1,${date}\r\n` +
        `11,dup,${date}\r\n`,
    ),
  );
  assert.equal(good.status, "");
  assert.deepEqual(
    good.sent.find((b) => b.action === "catalogRulesUpload"),
    {
      action: "catalogRulesUpload",
      job: id,
      offset: 2,
      rows: [
        ["11", 'A,"B"', date],
        ["12", "=1+1", date],
        ["11", "dup", date],
      ],
      last: true,
    },
  );
});

test("the panel names the plan for collection and whole-catalog sources where plans are enforced", async (t) => {
  for (const [plans, shown] of [
    [true, true],
    [undefined, false],
  ]) {
    const { w, el, render, text } = panel(t, () => ({ ok: true, job: null }), {
      locale: "es",
      data: { canEdit: true, features: plans ? { plans: {} } : {} },
    });
    render();
    assert.equal(el("PlanNote").textContent, text.planNote);
    for (const [kind, visible] of [
      ["vendor", false],
      ["collection", shown],
      ["catalog", shown],
      ["csv", false],
      ["tag", false],
    ]) {
      el("Kind").value = kind;
      el("Kind").dispatchEvent(new w.Event("change"));
      assert.equal(!el("PlanNote").hidden, visible, kind);
    }
  }
});

test("CSV retries keep duplicate counts stable and do not accept changed product facts", async (t) => {
  const { ok, run, drafts } = await fixture(t, { count: 4 });
  const { job } = await ok("catalogRulesStart", {
    kind: "csv",
    name: "Stock launch",
  });
  const send = (offset, rows, last = false) =>
    ok("catalogRulesUpload", { job: job.id, offset, rows, last });
  const first = ["11", "S-1-1", date],
    second = ["12", "S-1-2", date];
  const chunk = [first, first];
  assert.deepEqual(await send(2, chunk), { ok: true, rows: 1 });
  assert.deepEqual(await send(2, chunk), { ok: true, rows: 1 });
  assert.equal(
    (await send(2, [[first[0], "Different", date], first])).ok,
    false,
  );
  assert.equal((await send(2, [second, first])).ok, false);
  const last = [second, first];
  assert.deepEqual(await send(4, last, true), { ok: true, rows: 2 });
  const reviewed = await run(job.id);
  assert.equal(reviewed.duplicates, 2);
  assert.deepEqual(await send(4, last, true), { ok: true, rows: 2 });
  assert.equal(
    (await send(4, [[second[0], second[1], "2099-01-02"], first], true)).ok,
    false,
  );
  assert.equal((await send(2, [[first[0], "Changed", date]], true)).ok, false);
  assert.equal(drafts().length, 0);
  await ok("catalogRulesConfirm", {
    job: job.id,
    stamp: reviewed.stamp,
    reviewed: true,
  });
  const done = await run(job.id);
  assert.equal(done.saved, 2);
  assert.equal(drafts().length, 2);
});
