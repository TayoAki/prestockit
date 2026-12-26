import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import {
  checkOffer,
  productStructure,
  saveDraft,
  publicPlans,
  reconcileKnownOffers,
} from "./campaigns.js";
import { sync, catalog, create, planContents, recoveryOwner } from "./shop.js";
import {
  launchAction,
  scheduled,
  runLaunches,
  launchTimezone,
} from "./launches.js";
import channels, { recheck } from "./features/channels/index.js";
import {
  b2bQuery,
  inspectQuery,
  publicationsQuery,
} from "./features/channels/shopify.js";
const at = Date.parse("2027-03-14T06:58:00Z"),
  start = at + 120000;
const shop = "sample.myshopify.com",
  agreement = "current",
  date = "2027-04-15";
const env = {
  LAUNCH_SCHEDULER: "1",
  DATA_KEY: "x".repeat(32),
  PLACEMENT_URL: "https://inspector.example.test",
  PLACEMENT_TOKEN: "q".repeat(32),
};
const preview = {
  action: "launch",
  id: "10",
  revision: 1,
  start,
  mode: "preview",
};
const approve = (proof) => ({
  ...preview,
  mode: "confirm",
  proof,
  capacity: true,
  channels: true,
});
async function fixture(t, sibling) {
  t.mock.timers.enable({ apis: ["Date"], now: at });
  const d = database(":memory:", [channels.migrate]);
  d.run("insert into stores(shop,dirty) values(?,0)", shop);
  const row = {
    id: "gid://shopify/ProductVariant/10",
    price: "23.50",
    displayName: "Rain",
    sku: "S",
    sellableOnlineQuantity: 0,
    inventoryPolicy: "CONTINUE",
    inventoryItem: { tracked: true },
    sellingPlanGroups: { nodes: [] },
    product: {
      variantsCount: { count: 1 },
      requiresSellingPlan: true,
      id: "gid://shopify/Product/21",
      handle: "rain",
      onlineStoreUrl: "https://sample.myshopify.com/products/rain",
    },
  };
  const nodes = [row];
  if (sibling) {
    const second = structuredClone(row);
    second.id = "gid://shopify/ProductVariant/11";
    if (sibling === "same") {
      second.product.variantsCount.count = 2;
      row.product.variantsCount.count = 2;
    } else second.product.id = "gid://shopify/Product/55";
    nodes.push(second);
  }
  const group = {
    id: "gid://shopify/SellingPlanGroup/2",
    productVariants: { nodes: [{ id: row.id }] },
    products: { nodes: [] },
    sellingPlans: {
      nodes: [
        {
          id: "gid://shopify/SellingPlan/42",
          category: "PRE_ORDER",
          deliveryPolicy: { fulfillmentExactTime: date + "T12:00Z" },
          billingPolicy: {
            remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
            checkoutCharge: { type: "PERCENTAGE", value: { percentage: 100 } },
          },
        },
      ],
    },
  };
  const state = {
    calls: 0,
    reads: 0,
    ownershipReads: 0,
    zone: "America/New_York",
    shown: 1,
    afterReads: 0,
  };
  const g = async (q, v) => {
    if (q === launchTimezone) return { shop: { ianaTimezone: state.zone } };
    if (q === productStructure) {
      if (state.structureUnavailable) throw Error("unreachable");
      const empty = { nodes: [], pageInfo: { hasNextPage: false } };
      return {
        product: {
          id: v.id,
          combinedListingRole: null,
          hasVariantsThatRequiresComponents: false,
          productComponents: empty,
          productParents: empty,
          ...state.structure,
        },
      };
    }
    if (q === catalog) {
      if (state.calls) {
        state.afterReads++;
        state.onCatalog?.(nodes);
      }
      return {
        shop: { currencyCode: "USD" },
        productVariants: { nodes, pageInfo: { hasNextPage: false } },
      };
    }
    if (q === create) {
      state.calls++;
      row.sellingPlanGroups.nodes = [{ id: group.id }];
      assert.equal(
        v.input.sellingPlansToCreate[0].billingPolicy.fixed.checkoutCharge.value
          .percentage,
        100,
      );
      return {
        sellingPlanGroupCreate: { userErrors: [], sellingPlanGroup: group },
      };
    }
    if (q === planContents) {
      state.reads++;
      state.onRead?.();
      return { sellingPlanGroup: group };
    }
    if (q === recoveryOwner) {
      state.ownershipReads++;
      assert.equal(v.filter, "app_id:CURRENT AND id:2");
      return {
        sellingPlanGroups: {
          nodes: state.foreign ? [] : [{ id: group.id }],
          pageInfo: { hasNextPage: false },
        },
      };
    }
    if (state.shopify) return state.shopify(q, v);
    throw Error("Unexpected request");
  };
  const render = async (_, o) => {
    state.onInspect?.();
    return Response.json({
      ...JSON.parse(o.body),
      theme: "123",
      total: 1,
      mounted: true,
      visible: state.shown,
    });
  };
  await sync(d, shop, g);
  d.run("insert into protections values(?,'10')", shop);
  if (sibling) d.run("insert into protections values(?,'11')", shop);
  const current = () =>
    d.one("select * from items where shop=? and id='10'", shop);
  const draft = saveDraft(d, shop, current(), {
    name: "Test",
    id: "10",
    date,
    revision: 0,
  });
  if (sibling)
    saveDraft(
      d,
      shop,
      d.one("select * from items where shop=? and id='11'", shop),
      { name: "Second", id: "11", date, revision: 0 },
    );
  const action = (input, sub = "owner", config = env) =>
    launchAction(d, shop, sub, agreement, config, g, input);
  const queue = async () => action(approve((await action(preview)).proof));
  return {
    d,
    row,
    group,
    state,
    current,
    draft,
    action,
    queue,
    tick: (config = env, contract = agreement) =>
      runLaunches(d, shop, contract, config, g, render),
    result: () => scheduled(d, shop)[0],
    g,
    refresh: () => sync(d, shop, g),
    resolve: (tenant = shop) => reconcileKnownOffers(d, tenant, g),
    visible: () =>
      publicPlans(d, shop, ["21"], Date.now()).map((row) => row.id),
    receipt: () =>
      d.one("select * from offer_changes where shop=? and id='10'", shop),
  };
}
test("PS-14-11 DST preview is actor and term bound, stale catalog and cap rejected before queueing", async (t) => {
  const { action, row, d } = await fixture(t);
  const info = await action(preview);
  assert.match(info.local, /3:00:00 AM/);
  const confirm = approve(info.proof);
  await assert.rejects(action(confirm, "staff"), /preview_changed/);
  await assert.rejects(
    action({ ...confirm, start: start + 10000 }),
    /preview_changed/,
  );
  await assert.rejects(action({ ...confirm, cap: 5 }), /Unrecognized/);
  await assert.rejects(action({ ...preview, start: at }), /launch_time/);
  await assert.rejects(action(preview, "owner", {}), /launch_blocked/);
  row.price = "24.00";
  await assert.rejects(action(confirm), /draft_conflict/);
  assert.deepEqual(scheduled(d, shop), []);
});
test("PS-04-19/14-11 due launches require inspector, activation readback and single use", async (t) => {
  const { d, action, queue, state, tick, current, result } = await fixture(t);
  await queue();
  await assert.rejects(action(preview), /launch_conflict/);
  assert.deepEqual(scheduled(d, "another"), []);
  await tick();
  assert.equal(result().state, "queued");
  t.mock.timers.tick(120000);
  await tick();
  assert.equal(result().state, "published", JSON.stringify(result()));
  assert.equal(current().plan, "42");
  assert.equal(d.one("select phase from offer_changes").phase, "verified");
  await tick();
  assert.equal(state.calls, 1);
  assert.equal(state.reads, 1);
  assert.equal(state.ownershipReads, 0);
  assert.equal(state.afterReads, 1);
  d.run("delete from stores where shop=?", shop);
  assert.equal(d.one("select count(*) as n from launches").n, 0);
});

for (const reason of ["stock", "policy", "foreign", "offline"]) {
  test(
    "PS-03-10/14-11 timed launch remains hidden after " +
      reason +
      " on final Shopify read until deliberate verification",
    async (t) => {
      const {
        queue,
        tick,
        state,
        visible,
        receipt,
        refresh,
        resolve,
        result,
        row,
      } = await fixture(t, "same");
      await queue();
      t.mock.timers.tick(120000);
      state.onCatalog = (nodes) => {
        if (reason === "offline") throw Error("offline");
        if (reason === "stock") nodes[1].sellableOnlineQuantity = 3;
        if (reason === "policy") nodes[1].inventoryPolicy = "DENY";
        if (reason === "foreign")
          nodes[0].sellingPlanGroups.nodes.push({
            id: "gid://shopify/SellingPlanGroup/98",
          });
      };
      await tick();
      assert.equal(result().state, "review");
      assert.equal(result().reason, "check_shopify");
      assert.equal(receipt().phase, "pending");
      assert.equal(receipt().plan, "42");
      assert.deepEqual(visible(), []);
      assert.equal(await resolve(), 0);
      await tick();
      assert.equal(state.calls, 1);
      state.onCatalog = (nodes) => {
        nodes[1].inventoryPolicy = "CONTINUE";
        nodes[1].sellableOnlineQuantity = 0;
        row.sellingPlanGroups.nodes.length = 1;
      };
      await refresh();
      assert.deepEqual(visible(), []);
      assert.equal(await resolve("other.myshopify.com"), 0);
      assert.equal(await resolve(), 1);
      assert.equal(result().state, "published");
      assert.equal(result().reason, null);
      assert.equal(receipt().phase, "verified");
      assert.deepEqual(visible(), ["10"]);
      const changed = receipt().changed;
      t.mock.timers.tick(1);
      assert.equal(await resolve(), 0);
      assert.equal(receipt().changed, changed);
      await tick();
      assert.equal(state.calls, 1);
      assert.equal(state.reads, 2);
      assert.equal(state.ownershipReads, 1);
    },
  );
}

for (const issue of [
  "partial",
  "different variant",
  "wrong plan",
  "wrong ETA",
  "missing receipt",
  "stale placement",
  "draft",
  "different install",
  "ownership",
  "foreign app",
  "sibling write",
  "dirty catalog",
  "concurrent stock",
  "failed check",
  "replaced receipt",
  "renamed sibling",
]) {
  test(
    "PS-04-19/14-11 explicit recovery retains uncertainty on " + issue,
    async (t) => {
      const {
        d,
        queue,
        tick,
        state,
        receipt,
        group,
        refresh,
        resolve,
        result,
        current,
        visible,
      } = await fixture(t, "same");
      await queue();
      t.mock.timers.tick(120000);
      state.onCatalog = () => {
        throw Error("offline");
      };
      await tick();
      state.onCatalog = (nodes) => {
        if (issue === "renamed sibling") nodes[1].displayName = "New title";
      };
      await refresh();
      const plan = group.sellingPlans.nodes[0];
      if (issue === "foreign app") state.foreign = true;
      if (issue === "sibling write")
        d.run(
          "insert into pending_plans values(?,'11','other',?,?)",
          shop,
          date,
          start,
        );
      if (issue === "dirty catalog")
        d.run("update stores set dirty=1 where shop=?", shop);
      if (issue === "partial")
        plan.billingPolicy.checkoutCharge.value.percentage = 75;
      if (issue === "wrong ETA")
        plan.deliveryPolicy.fulfillmentExactTime = "2027-04-16T12:00Z";
      if (issue === "different variant")
        group.productVariants.nodes = [
          { id: "gid://shopify/ProductVariant/11" },
        ];
      if (issue === "wrong plan") plan.id = "gid://shopify/SellingPlan/420";
      if (issue === "missing receipt")
        d.run("update offer_changes set plan=null");
      if (issue === "stale placement") {
        t.mock.timers.tick(600001);
        await refresh();
      }
      if (issue === "draft")
        saveDraft(d, shop, current(), {
          id: "10",
          date,
          name: "Replacement",
          revision: 1,
        });
      if (issue === "ownership") d.run("delete from protections where id='11'");
      if (issue === "failed check")
        state.onRead = () => {
          throw Error("unavailable");
        };
      if (issue === "different install")
        state.onRead = () =>
          d.run("update installations set generation='different'");
      if (issue === "concurrent stock")
        state.onRead = () => d.run("update items set stock=3 where id='11'");
      if (issue === "replaced receipt")
        state.onRead = () => d.run("update offer_changes set plan='5555'");
      assert.equal(await resolve(), 0);
      assert.equal(receipt().phase, "pending");
      assert.equal(result().state, "review");
      assert.deepEqual(visible(), []);
      assert.equal(state.calls, 1);
    },
  );
}
test("PS-14-11 cancelling immediately before the window is scoped and prevents mutation", async (t) => {
  const { d, queue, state, action, tick, result } = await fixture(t);
  const { run } = await queue();
  const cancel = { action: "launch", mode: "cancel", id: "10", run };
  t.mock.timers.tick(119999);
  await assert.rejects(
    launchAction(d, "other", "owner", agreement, env, null, cancel),
    /draft_conflict/,
  );
  await action(cancel);
  t.mock.timers.tick(1);
  await tick();
  assert.equal(result().state, "cancelled");
  assert.equal(state.calls, 0);
});
for (const scenario of [
  "disabled",
  "agreement",
  "expired",
  "unmounted",
  "edited",
  "timezone",
  "changed",
  "stopped",
  "interrupted after approval",
  "tampered",
  "disabled during inspection",
  "reinstalled during inspection",
  "uncertain",
]) {
  test("PS-14-11 fail closed on " + scenario, async (t) => {
    const { d, row, group, state, tick, result, queue, current } =
      await fixture(t);
    await queue();
    const reason = {
      disabled: "disabled",
      agreement: "approval_changed",
      expired: "missed_window",
      unmounted: "placement_required",
      edited: "draft_conflict",
      timezone: "approval_changed",
      changed: "draft_conflict",
      stopped: "interrupted",
      "interrupted after approval": "interrupted",
      tampered: "approval_changed",
      "disabled during inspection": "approval_changed",
      "reinstalled during inspection": "approval_changed",
      uncertain: "check_shopify",
    };
    t.mock.timers.tick(scenario === "expired" ? 240000 : 120000);
    if (scenario === "unmounted") state.shown = 0;
    if (scenario === "edited")
      state.onInspect = () => (row.sellableOnlineQuantity = 4);
    if (scenario === "changed") row.price = "45.00";
    if (scenario === "timezone") state.zone = "UTC";
    if (scenario === "tampered")
      d.run("update launches set starts=starts-1500");
    if (scenario === "stopped") d.run("update launches set state='checking'");
    if (scenario === "interrupted after approval")
      d.run(`CREATE TRIGGER interrupted_guard AFTER INSERT ON offer_changes BEGIN
        UPDATE launches SET state='review',reason='interrupted'
        WHERE shop=new.shop AND id=new.id AND state='checking';
      END`);
    if (scenario === "uncertain")
      group.sellingPlans.nodes[0].billingPolicy.checkoutCharge.value.percentage = 50;
    const config = { ...env };
    if (scenario === "disabled during inspection")
      state.onInspect = () => (config.LAUNCH_SCHEDULER = "0");
    if (scenario === "reinstalled during inspection")
      state.onInspect = () =>
        d.run("update installations set generation='rotated'");
    await tick(
      scenario === "disabled" ? {} : config,
      scenario === "agreement" ? "other" : agreement,
    );
    await tick();
    assert.equal(result().reason, reason[scenario]);
    assert.equal(current().plan, null);
    assert.equal(state.calls, scenario === "uncertain" ? 1 : 0);
  });
}
test("PS-14-11 owner UI previews, confirms once, refreshes and cancels a real local schedule", async (t) => {
  const { action, draft, current, result, d } = await fixture(t);
  const dom = new JSDOM(
    "<main></main>" + readFileSync("launch-admin.html", "utf8"),
    { runScripts: "dangerously" },
  );
  const wrap = dom.window.document.querySelector("main");
  const refresh = () => {
    wrap.replaceChildren();
    dom.window.renderLaunches(
      wrap,
      {
        items: [{ ...current(), draft, owned: true }],
        launches: scheduled(d, shop),
      },
      action,
      refresh,
    );
  };
  refresh();
  const find = (label) =>
    [...wrap.querySelectorAll("button")].find((e) => e.textContent === label);
  wrap.querySelector("input").value = "2027-03-14T07:00";
  await find("Preview start").onclick();
  assert.match(wrap.textContent, /America\/New_York/);
  const button = find("Schedule preorder");
  assert.equal(button.disabled, true);
  for (const el of wrap.querySelectorAll("input[type=checkbox]")) el.click();
  assert.equal(button.disabled, false);
  await button.onclick();
  assert.equal(result().state, "queued");
  await find("Cancel scheduled start").onclick();
  assert.equal(result().state, "cancelled");
  dom.window.close();
});

for (const relation of ["same", "other"])
  test(
    "PS-14-11 prevent conflicts across " +
      relation +
      " product and immediate publishing",
    async (t) => {
      const { d, current, action, queue } = await fixture(t, relation);
      const competing = { ...preview, id: "11" };
      const { proof } = await action(competing);
      await queue();
      await assert.rejects(
        action({ ...approve(proof), id: "11" }),
        /launch_conflict/,
      );
      assert.throws(
        () =>
          checkOffer(d, shop, current(), {
            action: "publish",
            id: "10",
            date,
            revision: 1,
            capacity: true,
            channels: true,
          }),
        /launch_conflict/,
      );
      const later = () => action({ ...competing, start: start + 120000 });
      if (relation === "same") await assert.rejects(later(), /launch_conflict/);
      else assert((await later()).proof);
    },
  );

test("PS-07-13 already queued publication stops before Shopify if channel coverage is revoked", async (t) => {
  const { queue, tick, d, result, state, current } = await fixture(t);
  await queue();
  t.mock.timers.tick(120000);
  await tick({ ...env, PILOT_CHANNEL_REVIEWS: "[]" });
  assert.equal(result().state, "skipped");
  assert.equal(result().reason, "channel_review_required");
  assert.equal(state.calls, 0);
  assert.equal(current().plan, null);
  assert.equal(d.one("select count(*) n from offer_changes").n, 0);
});

function reviewForLaunch(d) {
  const permit = {
    shop,
    product: "21",
    variants: ["10"],
    theme: "123",
    template: "product",
    generation: d.one("select generation from installations where shop=?", shop)
      .generation,
    reviewed: at - 1000,
    expires: start + 60000,
    channels: ["online_store"],
    evidence: "qa01",
    paths: {
      product: "protected",
      quickAdd: "blocked",
      accelerated: "absent",
      cart: "protected",
      savedCheckout: "blocked",
      permalink: "blocked",
      noScript: "blocked",
    },
  };
  return (patch = {}) => ({
    ...env,
    PILOT_CHANNEL_REVIEWS: JSON.stringify([{ ...permit, ...patch }]),
  });
}

test("PS-07-13 launch preview needs approval lasting through the start and runs only on the reviewed live theme", async (t) => {
  const { d, action, tick, result, state } = await fixture(t);
  const config = reviewForLaunch(d);
  await assert.rejects(
    action(preview, "owner", config({ variants: ["11"] })),
    /channel_review_required/,
  );
  await assert.rejects(
    action(preview, "owner", config({ expires: start })),
    /channel_review_required/,
  );
  const receipt = await action(preview, "owner", config());
  await action(approve(receipt.proof), "owner", config());
  t.mock.timers.tick(120000);
  await tick(config());
  assert.equal(result().state, "published");
  assert.equal(state.calls, 1);
});

test("PS-07-13 queued activation rechecks unselected sibling coverage before publication", async (t) => {
  const { d, action, tick, state, current, result } = await fixture(t, "same");
  const config = reviewForLaunch(d);
  const approved = config({ variants: ["11", "10"] });
  const review = await action(preview, "owner", approved);
  await assert.rejects(
    action(approve(review.proof), "owner", config()),
    /channel_review_required/,
  );
  await action(approve(review.proof), "owner", approved);
  t.mock.timers.tick(120000);
  await tick(config({ variants: ["10", "12"] }));
  assert.equal(result().state, "skipped");
  assert.equal(result().reason, "channel_review_required");
  assert.equal(state.calls, 0);
  assert.equal(current().plan, null);
  assert.equal(d.one("select count(*) n from offer_changes").n, 0);
});

for (const reason of ["structure_conflict", "structure_unverified"]) {
  test(
    "PS-03-13/14-11 scheduled publication stops before writes and offer receipts on " +
      reason,
    async (t) => {
      const { queue, state, tick, result, receipt } = await fixture(t);
      await queue();
      if (reason === "structure_unverified") state.structureUnavailable = true;
      else state.structure = { combinedListingRole: "CHILD" };
      t.mock.timers.tick(120000);
      await tick();
      assert.equal(state.calls, 0);
      assert.equal(receipt(), undefined);
      assert.equal(result().state, "skipped");
      assert.equal(result().reason, reason);
    },
  );
}

// Self-serve timed launch: with the channels feature on, the merchant's own
// channel check stands in for the operator review. A deployed environment
// with no PILOT_CHANNEL_REVIEWS throughout, so the operator path would
// refuse. (Staging: the review rule is the same as in production, which
// additionally needs a verified billing plan.)
const selfServe = { ...env, NODE_ENV: "staging", FEATURE_CHANNELS: "1" };
const channel = (title, handle) => ({
  isPublished: true,
  publication: {
    id: "gid://shopify/Publication/" + title.length,
    catalog: {
      __typename: "AppCatalog",
      id: "gid://shopify/AppCatalog/" + title.length,
      title,
      apps: { nodes: [{ handle, title }] },
    },
  },
});
// The three reads of features/channels/shopify.js (shapes as in
// features/channels/channels.test.mjs).
function shopifyChannels(f) {
  const facts = {
    publications: [channel("Online Store", "online_store")],
    inspected: 0,
    variant: true,
    down: false,
  };
  f.state.shopify = (q, v) => {
    if (facts.down) throw Error("unreachable");
    if (q === inspectQuery) {
      facts.inspected++;
      return {
        productVariant: facts.variant
          ? {
              id: v.id,
              requiresComponents: false,
              productVariantComponents: { nodes: [] },
              productParents: { nodes: [], pageInfo: { hasNextPage: false } },
              product: {
                id: "gid://shopify/Product/21",
                requiresSellingPlan: true,
                hasVariantsThatRequiresComponents: false,
                bundleComponents: { nodes: [] },
                tags: [],
                productType: "",
                metafields: { nodes: [] },
              },
            }
          : null,
      };
    }
    const page = { hasNextPage: false };
    if (q === publicationsQuery)
      return {
        product: {
          id: v.id,
          resourcePublicationsV2: { pageInfo: page, nodes: facts.publications },
        },
      };
    if (q === b2bQuery)
      return {
        product: {
          id: v.id,
          resourcePublicationsV2: { pageInfo: page, nodes: [] },
        },
        catalogs: { pageInfo: page, nodes: [] },
      };
    throw Error("Unexpected request");
  };
  return facts;
}
const confirmWarnings = (d) =>
  d.run(
    "update channels_checks set ack=json_extract(result,'$.digest') where shop=? and id='10'",
    shop,
  );
const untouched = (f) => {
  assert.equal(f.state.calls, 0);
  assert.equal(f.current().plan, null);
  assert.equal(f.d.one("select count(*) n from offer_changes").n, 0);
};

test("row 9: with the channels feature on, a merchant schedules a start and it publishes with no operator review", async (t) => {
  const f = await fixture(t);
  const facts = shopifyChannels(f);
  const act = (input) => f.action(input, "owner", selfServe);
  // No operator review exists. Without the feature that still refuses.
  await assert.rejects(
    f.action(preview, "owner", { ...selfServe, FEATURE_CHANNELS: undefined }),
    /channel_review_required/,
  );
  // With it, the merchant's own check is what is asked for.
  await assert.rejects(act(preview), /channels_check_required/);
  assert.deepEqual(
    { ...(await recheck(f.d, shop, f.g, "10")) },
    {
      ok: true,
      reason: null,
    },
  );
  const { proof } = await act(preview);
  await assert.rejects(
    f.action(approve(proof), "owner", {
      ...selfServe,
      FEATURE_CHANNELS: undefined,
    }),
    /channel_review_required/,
  );
  assert((await act(approve(proof))).run);
  assert.equal(f.result().state, "queued");
  t.mock.timers.tick(120000);
  const before = facts.inspected;
  await f.tick(selfServe);
  // The check was made again right before publishing.
  assert.equal(facts.inspected, before + 1);
  assert.equal(f.result().state, "published", JSON.stringify(f.result()));
  assert.equal(f.state.calls, 1);
  assert.equal(f.current().plan, "42");
  assert.equal(f.d.one("select phase from offer_changes").phase, "verified");
  assert.equal(
    f.d.one("select notice from launches where shop=?", shop).notice,
    null,
  );
});

test("row 9: scheduling needs a check under 24 hours old with its warnings confirmed", async (t) => {
  const f = await fixture(t);
  const facts = shopifyChannels(f);
  const act = (input) => f.action(input, "owner", selfServe);
  facts.publications.push(channel("Point of Sale", "pos"));
  assert.equal((await recheck(f.d, shop, f.g, "10")).reason, "attention");
  await assert.rejects(act(preview), /channels_check_required/);
  confirmWarnings(f.d);
  const { proof } = await act(preview);
  // A check that aged past 24 hours no longer counts, at preview or confirm.
  f.d.run("update channels_checks set checked=checked-86400001");
  await assert.rejects(act(preview), /channels_check_required/);
  await assert.rejects(act(approve(proof)), /channels_check_required/);
  f.d.run("update channels_checks set checked=checked+86400001");
  // A check made while an offer was live says nothing about publishing.
  const stored = f.d.one("select result from channels_checks").result;
  f.d.run(
    "update channels_checks set result=json_set(result,'$.phase','live')",
  );
  await assert.rejects(act(approve(proof)), /channels_check_required/);
  f.d.run("update channels_checks set result=?", stored);
  await act(approve(proof));
  t.mock.timers.tick(120000);
  await f.tick(selfServe);
  // Shopify still reports exactly the confirmed warnings: the confirmation
  // carries over to the launch-time check.
  assert.equal(f.result().state, "published", JSON.stringify(f.result()));
  assert.equal(f.state.calls, 1);
});

test("row 9: a new unconfirmed warning at launch time holds the launch, and it can be scheduled again once confirmed", async (t) => {
  const f = await fixture(t);
  const facts = shopifyChannels(f);
  const act = (input) => f.action(input, "owner", selfServe);
  await recheck(f.d, shop, f.g, "10");
  await act(approve((await act(preview)).proof));
  // After scheduling, the product is published to another sales channel.
  facts.publications.push(channel("Faire", "faire"));
  let inspections = 0;
  f.state.onInspect = () => inspections++;
  t.mock.timers.tick(120000);
  await f.tick(selfServe);
  const row = () => ({
    ...f.d.one("select state,reason,notice from launches where shop=?", shop),
  });
  assert.deepEqual(row(), {
    state: "held",
    reason: "channels_attention",
    notice: "pending",
  });
  // Held before the storefront inspection, any receipt and any Shopify write.
  assert.equal(inspections, 0);
  untouched(f);
  // A later pass neither retries nor publishes it.
  await f.tick(selfServe);
  t.mock.timers.tick(60000);
  await f.tick(selfServe);
  assert.equal(row().state, "held");
  untouched(f);
  // Still unconfirmed: scheduling again is refused.
  const again = { ...preview, start: Date.now() + 180000 };
  await assert.rejects(act(again), /channels_check_required/);
  confirmWarnings(f.d);
  const { proof } = await act(again);
  const { run } = await act({ ...approve(proof), start: again.start });
  // The same saved draft, one row: the held one was replaced.
  assert.deepEqual(
    f.d.all("select run,state from launches").map((r) => ({ ...r })),
    [{ run, state: "queued" }],
  );
  t.mock.timers.tick(180000);
  await f.tick(selfServe);
  assert.equal(f.result().state, "published", JSON.stringify(f.result()));
  assert.equal(f.state.calls, 1);
});

for (const [name, apply] of [
  ["Shopify cannot be read", (facts) => (facts.down = true)],
  ["Shopify no longer has the variant", (facts) => (facts.variant = false)],
])
  test(
    "row 9: the launch is held when the launch-time check fails because " +
      name,
    async (t) => {
      const f = await fixture(t);
      const facts = shopifyChannels(f);
      const act = (input) => f.action(input, "owner", selfServe);
      await recheck(f.d, shop, f.g, "10");
      await act(approve((await act(preview)).proof));
      // The stored check is still clean and fresh. It must not be reused.
      apply(facts);
      t.mock.timers.tick(120000);
      await f.tick(selfServe);
      assert.deepEqual(
        { ...f.d.one("select state,reason,notice from launches") },
        { state: "held", reason: "channels_unavailable", notice: "pending" },
      );
      untouched(f);
    },
  );

test("row 9: a check that changes while the storefront is inspected still holds the launch", async (t) => {
  const f = await fixture(t);
  shopifyChannels(f);
  const act = (input) => f.action(input, "owner", selfServe);
  await recheck(f.d, shop, f.g, "10");
  await act(approve((await act(preview)).proof));
  // The six-hourly worker check lands a new warning between the launch-time
  // check and the guarded write.
  f.state.onInspect = () =>
    f.d.run(
      "update channels_checks set result=json_set(result,'$.attention',json('true'),'$.digest','changed')",
    );
  t.mock.timers.tick(120000);
  await f.tick(selfServe);
  assert.deepEqual(
    { ...f.d.one("select state,reason,notice from launches") },
    { state: "held", reason: "channels_attention", notice: "pending" },
  );
  untouched(f);
});

test("row 9: switching the channels feature off before the start brings the operator review back", async (t) => {
  const f = await fixture(t);
  const facts = shopifyChannels(f);
  const act = (input) => f.action(input, "owner", selfServe);
  await recheck(f.d, shop, f.g, "10");
  await act(approve((await act(preview)).proof));
  const before = facts.inspected;
  t.mock.timers.tick(120000);
  await f.tick({ ...selfServe, FEATURE_CHANNELS: undefined });
  assert.equal(f.result().state, "skipped");
  assert.equal(f.result().reason, "channel_review_required");
  assert.equal(facts.inspected, before);
  untouched(f);
});

test("row 9: with the channels feature off nothing asks for, makes or accepts a merchant check", async (t) => {
  const f = await fixture(t);
  const facts = shopifyChannels(f);
  // A clean, confirmed merchant check exists and is ignored.
  await recheck(f.d, shop, f.g, "10");
  await assert.rejects(
    f.action(preview, "owner", { ...env, NODE_ENV: "staging" }),
    /channel_review_required/,
  );
  // Outside production the launch runs as before, without a channel read.
  await f.queue();
  const before = facts.inspected;
  f.d.run("delete from channels_checks");
  t.mock.timers.tick(120000);
  await f.tick();
  assert.equal(f.result().state, "published");
  assert.equal(facts.inspected, before);
  assert.equal(f.d.one("select count(*) n from channels_checks").n, 0);
});

test("row 9: the owner UI explains a held launch and offers the same draft again", async (t) => {
  const f = await fixture(t);
  const facts = shopifyChannels(f);
  const act = (input) => f.action(input, "owner", selfServe);
  await recheck(f.d, shop, f.g, "10");
  await act(approve((await act(preview)).proof));
  facts.publications.push(channel("Faire", "faire"));
  t.mock.timers.tick(120000);
  await f.tick(selfServe);
  const dom = new JSDOM(
    "<main></main>" + readFileSync("launch-admin.html", "utf8"),
    { runScripts: "dangerously" },
  );
  t.after(() => dom.window.close());
  const wrap = dom.window.document.querySelector("main");
  dom.window.renderLaunches(
    wrap,
    {
      items: [{ ...f.current(), draft: f.draft, owned: true }],
      launches: scheduled(f.d, shop),
    },
    act,
    () => {},
  );
  assert.match(wrap.textContent, /held/);
  assert.match(wrap.textContent, /found a warning you have not confirmed/);
  assert.match(wrap.querySelector("p.warning").textContent, /was held/);
  // The held draft is offered for a new start.
  assert.equal(wrap.querySelector("select").value, "10");
});
