import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { database } from "./db.js";
import { sync } from "./shop.js";
import {
  saveDraft,
  guardOffer,
  finishOffer,
  verifyPlacement,
  requireChannelReview,
  catalogInfo,
} from "./campaigns.js";
const shop = "demo.myshopify.com",
  body = { date: "2099-04-01", name: "Wave", revision: 0, id: "10" },
  env = {
    PLACEMENT_URL: "http://127.0.0.1:9810",
    PLACEMENT_TOKEN: "x".repeat(32),
  };
const row = (id) => ({
  id: "gid://shopify/ProductVariant/" + id,
  sku: "size-" + id,
  price: "29.25",
  displayName: "Tee " + id,
  inventoryItem: { tracked: true },
  sellableOnlineQuantity: 0,
  inventoryPolicy: "DENY",
  sellingPlanGroups: { nodes: [] },
  product: {
    id: "gid://shopify/Product/5",
    variantsCount: { count: 2 },
    handle: "tee",
    onlineStoreUrl: "https://demo.myshopify.com/products/tee",
    templateSuffix: "summer",
  },
});
const render = (diff) => async (_, options) =>
  Response.json({
    ...JSON.parse(options.body),
    theme: "12",
    total: 1,
    visible: 1,
    mounted: true,
    ...diff,
  });
async function setup() {
  const d = database(":memory:");
  for (const s of [shop, "b"]) {
    d.run("insert into stores(shop) values(?)", s);
    await sync(d, s, async () => ({
      shop: { currencyCode: "USD" },
      productVariants: {
        nodes: [row(10), row(11)],
        pageInfo: { hasNextPage: false },
      },
    }));
  }
  const item = () =>
    d.one("select * from items where shop=? and id='10'", shop);
  return { d, item };
}
test("PS-03-03/12 failed sync retains SKU, prior snapshot and successful time", async () => {
  const { d, item } = await setup();
  const [i] = catalogInfo(d, shop, [item()]);
  assert.equal(i.sku, "size-10");
  assert.equal(i.currency, "USD");
  assert.equal(i.price, "29.25");
  const old = d.one("select completed from catalog_health where shop=?", shop);
  await assert.rejects(
    sync(d, shop, async () => {
      throw Error();
    }),
  );
  assert.deepEqual(
    {
      ...d.one("select state,completed from catalog_health where shop=?", shop),
    },
    { state: "failed", ...old },
  );
  assert.equal(catalogInfo(d, shop, [item()])[0].sku, "size-10");
});
test("PS-04-11/17 draft reload, stale tab and shop isolation without remote writes", async () => {
  const { d, item } = await setup();
  const draft = saveDraft(d, shop, item(), body);
  assert.equal(draft.revision, 1);
  assert.deepEqual(catalogInfo(d, shop, [item()])[0].draft, draft);
  assert.equal(catalogInfo(d, "b", [item()])[0].draft, null);
  assert.throws(() => saveDraft(d, shop, item(), body), /draft_conflict/);
  assert.throws(
    () => saveDraft(d, shop, item(), { ...body, date: "2001-01-01" }),
    /elapsed_date/,
  );
  assert.equal(d.all("select * from plans").length, 0);
  assert.equal(
    saveDraft(d, shop, item(), { ...body, revision: 1 }).revision,
    2,
  );
});
test("PS-01-09/10 reject hidden, duplicate, wrong target, disconnected, stale or preview proof", async () => {
  const { d, item } = await setup();
  saveDraft(d, shop, item(), body);
  const approve = {
    ...body,
    capacity: true,
    channels: true,
    revision: 1,
    action: "protect",
  };
  for (const patch of [
    { total: 2 },
    { visible: 0 },
    { product: "4" },
    { handle: "different" },
    { template: "product" },
    { nonce: "stale" },
    { mounted: false },
    { surface: "preview" },
  ]) {
    await assert.rejects(
      guardOffer(d, shop, item(), approve, env, render(patch)),
      /placement_required/,
    );
  }
  assert.equal(
    (await verifyPlacement(d, shop, item(), env, "12", render({}))).surface,
    "preview",
  );
  await assert.rejects(
    guardOffer(d, shop, item(), approve, {}),
    /placement_unavailable/,
  );
  assert.equal(d.all("select * from offer_changes").length, 0);
});
test("PS-04-15/16 guards and replay across protection", async () => {
  const { d, item } = await setup();
  const approve = {
    ...body,
    capacity: true,
    channels: true,
    revision: 1,
    action: "protect",
  };
  const guard = (b) => guardOffer(d, shop, item(), b, env, render({}));
  await assert.rejects(guard(approve), /draft_conflict/);
  saveDraft(d, shop, item(), body);
  await assert.rejects(
    guard({ ...approve, capacity: false }),
    /capacity_required/,
  );
  d.run("update items set stock=1 where shop=? and id='11'", shop);
  await assert.rejects(guard(approve), /draft_conflict/);
  d.run("update items set stock=0 where shop=?", shop);
  assert.equal(await guard(approve), true);
  await assert.rejects(guard(approve), /repair_required/);
  d.run("update items set planonly=1 where shop=?", shop);
  d.run("insert into protections values(?,'10')", shop);
  assert.throws(() => finishOffer(d, shop, "10", approve), /repair_required/);
  d.run("insert into protections values(?,'11')", shop);
  finishOffer(d, shop, "10", approve);
  assert.equal(await guard(approve), false);
});

import { batchDrafts, scheduleEnd } from "./campaigns.js";
import { expirePlans } from "./shop.js";
test("PS-03-15 + PS-04-23 batch preview is scoped, atomic and cannot overwrite stale revisions", async () => {
  const { d, item } = await setup();
  const req = {
    name: "Spring",
    rows: ["10", "11"].map((id) => ({
      id,
      sku: "size-" + id,
      date: body.date,
    })),
  };
  const run = (b, actor = "owner") => batchDrafts(d, shop, actor, b, "secret");
  const preview = run(req);
  assert.equal(preview.eligible, 2);
  assert.equal(d.all("select * from draft_history").length, 0);
  const commit = { ...req, proof: preview.proof };
  assert.throws(() => run(commit, "another"), /preview_changed/);
  assert.throws(() => run({ ...commit, name: "other" }), /preview_changed/);
  saveDraft(d, shop, item(), body);
  assert.throws(() => run(commit), /preview_changed/);
  assert.equal(d.all("select * from draft_history").length, 1);
  const next = { ...req, proof: run(req).proof };
  assert.equal(run(next).saved, 2);
  assert.throws(() => run(next), /preview_changed/);
  assert.throws(
    () => run({ ...req, rows: [...req.rows, req.rows[0]] }),
    /duplicate_variant/,
  );
  assert.equal(d.all("select * from draft_history where shop='b'").length, 0);
  assert.equal(d.all("select * from plans").length, 0);
});
test("PS-04-20 scheduled end is bound to a single allocation and never changes an order", async () => {
  const { d } = await setup();
  const now = Date.now();
  d.run(
    "update items set plan='44',groupid='g',eta='2099-05-06',planonly=1 where shop=? and id='10'",
    shop,
  );
  const req = { id: "10", plan: "44", end: now + 3600000, previousEnd: null };
  assert.throws(
    () => scheduleEnd(d, shop, { ...req, end: now }, now),
    /invalid_end/,
  );
  assert.throws(() => scheduleEnd(d, "b", req), /draft_conflict/);
  scheduleEnd(d, shop, req, now);
  assert.throws(() => scheduleEnd(d, shop, req), /draft_conflict/);
  let calls = 0;
  const g = async (q) => {
    calls++;
    if (q.startsWith("query"))
      return {
        sellingPlanGroup: {
          id: "g",
          products: { nodes: [] },
          productVariants: { nodes: [{ id: row(10).id }] },
          sellingPlans: {
            nodes: [
              {
                id: "gid://shopify/SellingPlan/44",
                category: "PRE_ORDER",
                deliveryPolicy: {
                  fulfillmentExactTime: "2099-05-06T12:00:00Z",
                },
              },
            ],
          },
        },
      };
    return {
      sellingPlanGroupDelete: {
        deletedSellingPlanGroupId: "g",
        userErrors: [],
      },
    };
  };
  await expirePlans(d, shop, g, now);
  assert.equal(calls, 0);
  await expirePlans(d, shop, g, req.end);
  await expirePlans(d, shop, g, req.end);
  assert.equal(calls, 2);
  assert.equal(d.all("select * from end_schedule").length, 0);
});

import { recoverPlan } from "./shop.js";
import { operations } from "./campaigns.js";
test("PS-04-16 ambiguous writes retain review after charge verification until an independent sync", async () => {
  const { d, item } = await setup();
  saveDraft(d, shop, item(), body);
  const pending = {
    id: "10",
    code: "unique",
    eta: body.date,
    created: Date.now(),
  };
  d.run(
    "insert into pending_plans values(?,?,?,?,?)",
    shop,
    pending.id,
    pending.code,
    pending.eta,
    pending.created,
  );
  d.run(
    "insert into offer_changes values(?, '10',1,'publish','pending',?,NULL)",
    shop,
    pending.created,
  );
  const fixed = {
    remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
    checkoutCharge: { type: "PERCENTAGE", value: { percentage: 50 } },
  };
  const group = {
    id: "gid://shopify/SellingPlanGroup/54",
    merchantCode: pending.code,
    products: { nodes: [] },
    productVariants: { nodes: [{ id: row(10).id }] },
    sellingPlans: {
      nodes: [
        {
          id: "gid://shopify/SellingPlan/42",
          category: "PRE_ORDER",
          deliveryPolicy: { fulfillmentExactTime: body.date + "T12:00Z" },
          billingPolicy: fixed,
        },
      ],
    },
  };
  const g = async () => ({
    sellingPlanGroups: { nodes: [group], pageInfo: { hasNextPage: false } },
    productVariant: {
      sellingPlanGroups: { nodes: [group], pageInfo: { hasNextPage: false } },
    },
    sellingPlanGroup: group,
  });
  await assert.rejects(recoverPlan(d, shop, g, pending), /charge/);
  assert.equal(operations(d, shop).needsReview.length, 1);
  assert.equal(item().plan, null);
  fixed.checkoutCharge.value.percentage = 100;
  assert.equal(await recoverPlan(d, shop, g, pending), true);
  assert.equal(operations(d, shop).needsReview.length, 1);
  assert.equal(item().plan, "42");
  assert.equal(
    d.one("select plan from offer_changes where shop=?", shop).plan,
    "42",
  );
});
test("PS-04-15 stock returning while the inspector runs invalidates publication", async () => {
  const { d, item } = await setup();
  const req = {
    ...body,
    capacity: true,
    channels: true,
    revision: 1,
    action: "protect",
  };
  saveDraft(d, shop, item(), body);
  const inventory = async () =>
    sync(d, shop, async () => ({
      shop: { currencyCode: "USD" },
      productVariants: {
        nodes: [row(10), { ...row(11), sellableOnlineQuantity: 1 }],
        pageInfo: { hasNextPage: false },
      },
    }));
  await assert.rejects(
    guardOffer(d, shop, item(), req, env, render({}), inventory),
    /draft_conflict/,
  );
  assert.equal(d.all("select * from offer_changes").length, 0);
});
test("PS-04-14 outside plan-only restrictions cannot be adopted after sync", async () => {
  const { d, item } = await setup();
  d.run("insert into protections select shop,id from items where shop=?", shop);
  await sync(d, shop, async () => ({
    shop: { currencyCode: "USD" },
    productVariants: {
      nodes: [row(10), row(11)],
      pageInfo: { hasNextPage: false },
    },
  }));
  assert.equal(d.all("select * from protections where shop=?", shop).length, 0);
  d.run("update items set policy='CONTINUE',planonly=1 where shop=?", shop);
  saveDraft(d, shop, item(), body);
  const req = {
    ...body,
    capacity: true,
    channels: true,
    revision: 1,
    action: "publish",
  };
  await assert.rejects(
    guardOffer(d, shop, item(), req, env, render({})),
    /unowned_protection/,
  );
  assert.equal(d.all("select * from offer_changes").length, 0);
});
import { discardReview } from "./campaigns.js";
test("PS-17-07 dry runs reject ambiguous consent, discard by editor and reject replay after rollback", async () => {
  const { d } = await setup();
  const req = {
    action: "batchDrafts",
    name: "Transfer",
    rows: [{ id: "10", sku: "size-10", date: body.date }],
  };
  const run = (r, now) => batchDrafts(d, shop, "owner", r, "secret", now);
  assert.throws(() => run({ ...req, consent: true }));
  assert.throws(() =>
    run({
      ...req,
      rows: [
        {
          ...req.rows[0],
          email: "qa@example.test",
          permission: "refused",
          consent: true,
        },
      ],
    }),
  );
  assert.equal(d.all("select * from draft_reviews").length, 0);
  const { proof } = run(req);
  const discard = { action: "discardReview", proof };
  assert.throws(
    () => discardReview(d, shop, "someone", "secret", discard),
    /preview_changed/,
  );
  assert.equal(
    discardReview(d, shop, "owner", "secret", discard).discarded,
    true,
  );
  assert.throws(() => run({ ...req, proof }), /preview_changed/);
  assert.equal(d.all("select * from draft_history").length, 0);
  assert.equal(d.all("select * from alerts").length, 0);
  const next = run(req);
  assert.notEqual(next.proof, proof);
  assert.equal(run({ ...req, proof: next.proof }).saved, 1);
  assert.throws(
    () =>
      discardReview(d, shop, "owner", "secret", {
        ...discard,
        proof: next.proof,
      }),
    /preview_changed/,
  );
});
test("PS-01-09/14 template changes invalidate cached placement until fresh live inspection", async () => {
  const { d, item } = await setup();
  await verifyPlacement(d, shop, item(), env, null, render({}));
  assert.equal(catalogInfo(d, shop, [item()])[0].placement.outcome, "verified");
  const changed = row(10);
  changed.product.templateSuffix = "winter";
  await sync(d, shop, async () => ({
    shop: { currencyCode: "USD" },
    productVariants: {
      nodes: [changed, row(11)],
      pageInfo: { hasNextPage: false },
    },
  }));
  assert.equal(catalogInfo(d, shop, [item()])[0].placement, null);
});
test("PS-02-07 pending request and address counts differ across sizes and exclude withdrawals, expired rows and other shops", async () => {
  const { d } = await setup();
  for (const [s, id, who, ts] of [
    [shop, "10", "same", 0],
    [shop, "11", "same", 0],
    ["b", "10", "other", 0],
    [shop, "10", "old", 91],
  ])
    d.run(
      "insert into alerts(shop,id,recipient,code,created)values(?,?,?,?,?)",
      s,
      id,
      who,
      who + id,
      Date.now() - ts * 86400000,
    );
  assert.deepEqual(operations(d, shop, true).waiting, {
    requests: 2,
    addresses: 1,
  });
  assert.equal(operations(d, shop, false).waiting, undefined);
  d.run("delete from alerts where shop=? and id='10'", shop);
  assert.deepEqual(operations(d, shop, true).waiting, {
    requests: 1,
    addresses: 1,
  });
  d.run("update alerts set sent=1 where shop=?", shop);
  assert.deepEqual(operations(d, shop, true).waiting, {
    requests: 0,
    addresses: 0,
  });
});

import { verifyOwnedGroup, recoveryOwner } from "./shop.js";
test("PS-03-13 recovery needs an exact app-owned group even if a merchant code was copied", async () => {
  const id = "gid://shopify/SellingPlanGroup/7821";
  const row = { id, merchantCode: "code" };
  const client =
    (nodes, next = false) =>
    async (query, input) => {
      assert.equal(query, recoveryOwner);
      assert.deepEqual(input, { filter: "app_id:CURRENT AND id:7821" });
      return { sellingPlanGroups: { nodes, pageInfo: { hasNextPage: next } } };
    };
  assert.equal(await verifyOwnedGroup(client([row]), id, "code"), true);
  for (const [nodes, next] of [
    [[]],
    [[row, row]],
    [[{ ...row, id: id + "9" }]],
    [[{ id, merchantCode: "other" }]],
    [[row], true],
  ]) {
    assert.equal(
      await verifyOwnedGroup(client(nodes, next), id, "code"),
      false,
    );
  }
  for (const bad of [
    "gid://shopify/Product/7821",
    id + " OR id:1",
    undefined,
    "0",
  ])
    assert.equal(
      await verifyOwnedGroup(
        () => assert.fail("Invalid group must stay local"),
        bad,
      ),
      false,
    );
});

test("PS-01-08 editor shortcuts require a checked theme, an assigned template and a trusted key", async () => {
  const { d, item } = await setup();
  const key = "a".repeat(32);
  const check = (diff, theme, apiKey = key) =>
    verifyPlacement(
      d,
      shop,
      item(),
      { ...env, SHOPIFY_API_KEY: apiKey },
      theme,
      render(diff),
    );
  const missing = await check({ total: 0, visible: 0, mounted: false }, "12");
  const root =
    "https://admin.shopify.com/store/demo/themes/12/editor?template=product.summer";
  assert.equal(
    missing.editor,
    root + "&addAppBlockId=" + key + "/preorder&target=mainSection",
  );
  assert.equal(missing.total, 0);
  assert.equal(missing.visible, 0);
  assert.equal((await check({ total: 2 })).editor, root);
  assert.equal((await check({})).editor, root);
  assert.equal((await check({}, "13")).editor, undefined);
  assert.equal((await check({ template: "product.fake" })).editor, undefined);
  assert.equal(
    (await check({}, null, "unsafe&target=other")).editor,
    undefined,
  );
  await assert.rejects(check({ visible: 2 }), /placement_unavailable/);
  assert.equal(d.all("select * from offer_changes").length, 0);
});

function reviewedProduct(d) {
  return {
    shop,
    product: "5",
    variants: ["11", "10"],
    theme: "12",
    template: "product.summer",
    generation: d.one("select generation from installations where shop=?", shop)
      .generation,
    reviewed: Date.now() - 2000,
    expires: Date.now() + 60000,
    channels: ["online_store"],
    evidence: "qa-approved-01",
    paths: {
      product: "protected",
      quickAdd: "absent",
      accelerated: "blocked",
      cart: "protected",
      savedCheckout: "blocked",
      permalink: "blocked",
      noScript: "blocked",
    },
  };
}

test("PS-07-13/03-11 pilot channel evidence cannot cross products, installs, themes or the review window", async () => {
  const { d, item } = await setup();
  saveDraft(d, shop, item(), body);
  const commit = {
    ...body,
    capacity: true,
    channels: true,
    revision: 1,
    action: "protect",
  };
  const reviews = reviewedProduct(d);
  const run = (value, extra = {}) =>
    guardOffer(
      d,
      shop,
      item(),
      commit,
      {
        ...env,
        PILOT_CHANNEL_REVIEWS: value,
        ...extra,
      },
      render(),
    );
  for (const NODE_ENV of ["staging", "production"])
    await assert.rejects(
      run(undefined, { NODE_ENV }),
      /channel_review_required/,
    );
  for (const patch of [
    { shop: "other.myshopify.com" },
    { product: "6" },
    { variants: undefined },
    { variants: [] },
    { variants: ["10"] },
    { variants: ["10", "10"] },
    { variants: ["10", "11", "11"] },
    { variants: ["10", "12"] },
    { variants: ["10", "11", "12"] },
    { variants: ["10", "011"] },
    { variants: [10, 11] },
    { theme: "123" },
    { template: "product" },
    { generation: "old" },
    { channels: ["online_store", "pos"] },
    { channels: [] },
    { reviewed: Date.now() + 1000 },
    { expires: Date.now() - 1 },
    { evidence: "" },
    { paths: { ...reviews.paths, savedCheckout: "unchecked" } },
    { paths: { ...reviews.paths, permalink: "bypass" } },
    { paths: { ...reviews.paths, quickAdd: undefined } },
    { paths: { ...reviews.paths, cart: "absent" } },
  ]) {
    await assert.rejects(
      run(JSON.stringify([{ ...reviews, ...patch }])),
      /channel_review_required/,
    );
  }
  for (const value of ["", "{", "[]", JSON.stringify([reviews, reviews])])
    await assert.rejects(run(value), /channel_review_required/);
  assert.equal(d.one("select count(*) n from offer_changes").n, 0);
  assert.equal(await run(JSON.stringify([reviews])), true);
});

test("PS-03-11/07-13 channel evidence follows the full current variant set, including unselected siblings", async () => {
  const { d, item } = await setup();
  const review = reviewedProduct(d);
  const approved = {
    NODE_ENV: "staging",
    PILOT_CHANNEL_REVIEWS: JSON.stringify([review]),
  };
  const check = () =>
    requireChannelReview(d, shop, item(), approved, { theme: "12" });
  const refresh = async (ids, count = ids.length) =>
    sync(d, shop, async () => ({
      shop: { currencyCode: "USD" },
      productVariants: {
        nodes: ids.map((id) => {
          const variant = row(id);
          variant.product.variantsCount.count = count;
          return variant;
        }),
        pageInfo: { hasNextPage: false },
      },
    }));
  assert.doesNotThrow(check);
  for (const ids of [[10], [10, 11, 12], [10, 12]]) {
    await refresh(ids);
    assert.throws(check, /channel_review_required/);
  }
  await refresh([10, 11], 3);
  assert.throws(check, /channel_review_required/);
  await refresh([11, 10]);
  d.run(
    "UPDATE catalog_meta SET template='product.alternate' WHERE shop=? AND id='11'",
    shop,
  );
  assert.throws(check, /channel_review_required/);
  await refresh([11, 10]);
  assert.doesNotThrow(check);
  assert.equal(d.one("select count(*) n from offer_changes").n, 0);
});

// Identical wall times and products are intentional. Ordering comes from
// claiming the target before inspection, never from response arrival time.
function pendingInspection(d, item, preview = null) {
  const gate = Promise.withResolvers();
  const result = verifyPlacement(
    d,
    shop,
    item,
    env,
    preview,
    async (url, options) => render(await gate.promise)(url, options),
  );
  return { result, finish: gate.resolve, fail: gate.reject };
}
const latest = (d, surface = "live") =>
  d.one(
    "select outcome,theme from placement_checks where shop=? and id='10' and surface=?",
    shop,
    surface,
  );
const refreshCatalog = (d, patch = {}) =>
  sync(d, shop, async () => ({
    shop: { currencyCode: "USD" },
    productVariants: {
      nodes: [10, 11].map((id) => {
        const variant = row(id);
        Object.assign(variant.product, patch);
        return variant;
      }),
      pageInfo: { hasNextPage: false },
    },
  }));

test("PS-01-15 starting a live recheck withdraws the old receipt without disturbing another shop, size or preview", async () => {
  const { d, item } = await setup();
  const line = item();
  const cached = (s, i) => catalogInfo(d, s, [i])[0].placement;
  const sibling = d.one("select * from items where shop=? and id='11'", shop);
  for (const [s, i, p] of [
    [shop, line, null],
    [shop, sibling, null],
    ["b", line, null],
    [shop, line, "12"],
  ])
    await verifyPlacement(d, s, i, env, p, render({}));
  const pending = pendingInspection(d, line);
  assert.equal(cached(shop, line), null);
  assert.equal(cached(shop, sibling).outcome, "verified");
  assert.equal(cached("b", line).outcome, "verified");
  assert.equal(latest(d, "preview").outcome, "verified");
  pending.fail(new Error("timeout"));
  await assert.rejects(pending.result, /placement_unavailable/);
  assert.equal(cached(shop, line), null);
});

test("PS-01-15 an older success or failure cannot replace a newer inspection on either surface", async (t) => {
  const at = Date.now();
  t.mock.method(Date, "now", () => at);
  const { d, item } = await setup();
  for (const preview of [null, "12"]) {
    for (const failure of [false, true]) {
      const old = pendingInspection(d, item(), preview);
      const surface = preview ? "preview" : "live";
      const winner = await verifyPlacement(
        d,
        shop,
        item(),
        env,
        preview ? "13" : null,
        render({ theme: "13", visible: failure ? 1 : 0 }),
      );
      if (failure) old.fail(new Error("timeout"));
      else old.finish({});
      await assert.rejects(old.result, /placement_required/);
      assert.equal(latest(d, surface).outcome, winner.outcome);
      assert.equal(latest(d, surface).theme, "13");
    }
  }
  const live = pendingInspection(d, item());
  const preview = pendingInspection(d, item(), "12");
  preview.finish({ visible: 0 });
  live.finish({});
  assert.equal((await live.result).outcome, "verified");
  assert.equal((await preview.result).outcome, "hidden");
  assert.equal(latest(d).outcome, "verified");
  assert.equal(latest(d, "preview").outcome, "hidden");
});

test("PS-01-15 stale replies do not cross changed handles, templates, products or reinstalls", async () => {
  for (const change of ["url", "handle", "template", "product", "install"]) {
    const { d, item } = await setup();
    const old = pendingInspection(d, item());
    if (change === "install") {
      d.run("delete from stores where shop=?", shop);
      d.run("insert into stores(shop) values(?)", shop);
      await refreshCatalog(d);
    } else {
      await refreshCatalog(
        d,
        {
          url: { onlineStoreUrl: "https://example.test/products/tee" },
          handle: { handle: "renamed" },
          template: { templateSuffix: "winter" },
          product: { id: "gid://shopify/Product/6" },
        }[change],
      );
    }
    old.finish({});
    await assert.rejects(old.result, /placement_required/, change);
    assert.equal(catalogInfo(d, shop, [item()])[0].placement, null, change);
  }
});
test("PS-01-15 old receipts stay invalid when a handle changes back, and an overdue inspector cannot issue fresh proof", async (t) => {
  const { d, item } = await setup();
  await verifyPlacement(d, shop, item(), env, null, render({}));
  await refreshCatalog(d, { handle: "winter" });
  assert.equal(catalogInfo(d, shop, [item()])[0].placement, null);
  await refreshCatalog(d);
  assert.equal(catalogInfo(d, shop, [item()])[0].placement, null);
  let at = Date.now();
  t.mock.method(Date, "now", () => at);
  const late = pendingInspection(d, item());
  at += 600000;
  late.finish({});
  await assert.rejects(late.result, /placement_required/);
  assert.equal(catalogInfo(d, shop, [item()])[0].placement, null);
});
const approval = {
  ...body,
  revision: 1,
  action: "protect",
  capacity: true,
  channels: true,
};
test("PS-04-16 final refresh needs the exact live inspection, even when two verified outcomes share a millisecond", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  for (const change of [
    "replace",
    "remove",
    "reinsert",
    "expired",
    "changed installation",
    "failed recheck",
    "handle",
  ]) {
    const { d, item } = await setup();
    saveDraft(d, shop, item(), body);
    const refresh = async () => {
      if (change === "replace")
        await verifyPlacement(d, shop, item(), env, null, render({}));
      if (change === "remove")
        d.run("delete from placement_checks where shop=?", shop);
      if (change === "reinsert") {
        const old = d.one("SELECT * FROM placement_checks WHERE shop=?", shop);
        d.run("DELETE FROM placement_checks WHERE shop=?", shop);
        d.run(
          "INSERT INTO placement_checks VALUES(?,?,?,?,?,?,?,?)",
          ...Object.values(old),
        );
      }
      if (change === "expired") now += 600000;
      if (change === "changed installation")
        d.run("update installations set generation='new' where shop=?", shop);
      if (change === "handle") await refreshCatalog(d, { handle: "renamed" });
      if (change === "failed recheck")
        await assert.rejects(
          verifyPlacement(d, shop, item(), {}, null),
          /placement_unavailable/,
        );
    };
    await assert.rejects(
      guardOffer(d, shop, item(), approval, env, render({}), refresh),
      /placement_required/,
      change,
    );
    assert.equal(d.one("select count(*) n from offer_changes").n, 0);
  }
});
test("PS-04-16 same-catalog refresh and preview changes preserve the live launch guard", async () => {
  const { d, item } = await setup();
  saveDraft(d, shop, item(), body);
  const refresh = async () => {
    await refreshCatalog(d);
    await verifyPlacement(d, shop, item(), env, "12", render({ visible: 0 }));
  };
  assert.equal(
    await guardOffer(d, shop, item(), approval, env, render({}), refresh),
    true,
  );
  assert.equal(latest(d).outcome, "verified");
  assert.equal(latest(d, "preview").outcome, "hidden");
  assert.equal(d.one("select count(*) n from offer_changes").n, 1);
});
test("PS-01-15 database reopen clears unbound proofs, keeps bound ones and orders checks across connections", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "prestockit-placement-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "fixture.sqlite");
  const a = database(path);
  a.run("INSERT INTO stores(shop) values(?)", shop);
  await refreshCatalog(a);
  const line = a.one("SELECT * FROM items WHERE shop=? AND id='10'", shop);
  a.run(
    "INSERT INTO placement_checks VALUES(?,?,?,?,?,?,?,?)",
    shop,
    line.id,
    "12",
    "product.summer",
    line.product_gid,
    "live",
    Date.now(),
    "verified",
  );
  assert.equal(catalogInfo(a, shop, [line])[0].placement, null);
  await verifyPlacement(a, shop, line, env, "12", render({}));
  const b = database(path);
  assert.equal(latest(b), undefined);
  assert.equal(latest(b, "preview").outcome, "verified");
  const earlier = pendingInspection(a, line);
  await refreshCatalog(b);
  const winner = await verifyPlacement(
    b,
    shop,
    line,
    env,
    null,
    render({ theme: "15" }),
  );
  assert.equal(Object.hasOwn(winner, "nonce"), false);
  earlier.finish({});
  await assert.rejects(earlier.result, /placement_required/);
  const c = database(path);
  assert.equal(latest(c).theme, "15");
  assert.equal(latest(c, "preview").outcome, "verified");
  assert.equal(c.one("SELECT COUNT(*) AS n FROM placement_attempts").n, 2);
  c.run("DELETE FROM stores WHERE shop=?", shop);
  assert.equal(a.one("SELECT COUNT(*) AS n FROM placement_attempts").n, 0);
  assert.equal(b.one("SELECT COUNT(*) AS n FROM placement_checks").n, 0);
});

test("PS-03-11 PS-07-13 checkout review hints disclose only matched product windows in this installation", async () => {
  const { channelWindows } = await import("./campaigns.js");
  const { d } = await setup();
  const r = reviewedProduct(d);
  const list = (rows, current = shop) =>
    channelWindows(d, current, {
      NODE_ENV: "staging",
      PILOT_CHANNEL_REVIEWS: JSON.stringify(rows),
    });
  assert.deepEqual(channelWindows(d, shop, { NODE_ENV: "production" }), {});
  assert.deepEqual(channelWindows(d, shop, { PILOT_CHANNEL_REVIEWS: "{" }), {});
  assert.deepEqual(list([r]), { "gid://shopify/Product/5": r.expires });
  assert.deepEqual(list([r], "b"), {});
  assert.deepEqual(list([r, r]), {});
  for (const patch of [
    { generation: "previous" },
    { template: "product.other" },
    { product: "6" },
    { variants: ["10"] },
    { variants: ["11", "12"] },
    { expires: Date.now() },
    { reviewed: Date.now() + 30000 },
    { paths: { ...r.paths, noScript: "unchecked" } },
  ])
    assert.deepEqual(list([{ ...r, ...patch }]), {});
  d.run("UPDATE items SET variant_count=3 WHERE shop=? AND id='11'", shop);
  assert.deepEqual(list([r]), {});
  assert.equal(d.all("SELECT * FROM offer_changes").length, 0);
});
