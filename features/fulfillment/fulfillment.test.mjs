import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { signLink } from "../../feature-kit.js";
import { decide, settleWindow, verify } from "./engine.js";

const shop = "demo.myshopify.com";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "fulfillment",
);
const plan = "gid://shopify/SellingPlan/77";
const day = 86400000;
const noon = (date) => Date.parse(date + "T12:00:00Z");
const soon = new Date(Date.now() + 20 * day).toISOString().slice(0, 10);
const later = new Date(Date.now() + 40 * day).toISOString().slice(0, 10);

// An in-memory Shopify. Nothing in this file reaches the network.
function fakeShopify() {
  const orders = new Map();
  const sent = [];
  const reads = [];
  const faults = [];
  let serial = 5000;
  const next = (kind) => "gid://shopify/" + kind + "/" + ++serial;
  const line = (variant, quantity, preorder = true) => ({
    id: next("FulfillmentOrderLineItem"),
    remainingQuantity: quantity,
    lineItem: {
      id: next("LineItem"),
      variant: { id: "gid://shopify/ProductVariant/" + variant },
      sellingPlan: preorder ? { sellingPlanId: plan } : null,
    },
  });
  const group = (status, lines, extra = {}) => ({
    id: next("FulfillmentOrder"),
    status,
    fulfillAt: null,
    requestStatus: "UNSUBMITTED",
    holds: [],
    service: null,
    lines,
    ...extra,
  });
  function order(id, groups, extra = {}) {
    const record = { id, name: "#" + id, cancelledAt: null, groups, ...extra };
    orders.set("gid://shopify/Order/" + id, record);
    return record;
  }
  const actions = (fo) =>
    fo.actions ??
    {
      SCHEDULED: ["MARK_AS_OPEN"],
      OPEN: ["CREATE_FULFILLMENT", "HOLD", "SPLIT", "MOVE"],
      ON_HOLD: ["RELEASE_HOLD", "HOLD"],
    }[fo.status] ??
    [];
  const find = (id) => {
    for (const record of orders.values())
      for (const fo of record.groups) if (fo.id === id) return { record, fo };
    return {};
  };
  const errors = (code) =>
    Response.json({ errors: [{ extensions: { code } }] });
  function apply(name, v) {
    if (name === "FulfillmentOpen") {
      find(v.id).fo.status = "OPEN";
      return { fulfillmentOrderOpen: { userErrors: [] } };
    }
    if (name === "FulfillmentReschedule") {
      find(v.id).fo.fulfillAt = v.at;
      return { fulfillmentOrderReschedule: { userErrors: [] } };
    }
    if (name === "FulfillmentReleaseHold") {
      const { fo } = find(v.id);
      fo.holds = fo.holds.filter((hold) => !v.holds.includes(hold.id));
      if (!fo.holds.length) fo.status = "OPEN";
      return { fulfillmentOrderReleaseHold: { userErrors: [] } };
    }
    const move = (record, fo, picked, keepPicked) => {
      const ids = new Set(picked.map((item) => item.id));
      const chosen = fo.lines.filter((item) => ids.has(item.id));
      const rest = fo.lines.filter((item) => !ids.has(item.id));
      const moved = (keepPicked ? rest : chosen).map((item) => ({
        ...item,
        id: next("FulfillmentOrderLineItem"),
      }));
      fo.lines = keepPicked ? chosen : rest;
      const created = group(fo.status, moved, { fulfillAt: fo.fulfillAt });
      record.groups.push(created);
      return created;
    };
    if (name === "FulfillmentHold") {
      const { record, fo } = find(v.id);
      if (v.hold.fulfillmentOrderLineItems)
        move(record, fo, v.hold.fulfillmentOrderLineItems, true);
      fo.holds.push({
        id: next("FulfillmentHold"),
        handle: v.hold.handle,
        heldByRequestingApp: true,
      });
      fo.status = "ON_HOLD";
      return { fulfillmentOrderHold: { userErrors: [] } };
    }
    if (name === "FulfillmentSplit") {
      const [{ fulfillmentOrderId, fulfillmentOrderLineItems }] = v.splits;
      const { record, fo } = find(fulfillmentOrderId);
      move(record, fo, fulfillmentOrderLineItems, false);
      return { fulfillmentOrderSplit: { userErrors: [] } };
    }
    throw Error("Unexpected mutation " + name);
  }
  async function fetch(url, { body }) {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
    if (/webhookSubscriptions/.test(query))
      return Response.json({
        data: {
          webhookSubscriptions: {
            nodes: [{ id: "1", uri: "https://test.invalid/hooks/inventory" }],
          },
        },
      });
    if (/accessScopes/.test(query))
      return Response.json({
        data: { currentAppInstallation: { accessScopes: [] } },
      });
    if (/productVariants/.test(query))
      return Response.json({
        data: {
          productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      });
    const [, type, name] = /^(query|mutation)\s+(\w+)/.exec(query);
    if (type === "query") {
      assert.match(name, /^FulfillmentState(Basic)?$/);
      reads.push(name);
      const at = faults.findIndex((fault) => fault.read);
      if (at >= 0) {
        const [fault] = faults.splice(at, 1);
        if (fault.read === "down") return new Response("", { status: 500 });
        if (fault.read === "denied") return errors("ACCESS_DENIED");
      }
      if (faults.noLocation && name === "FulfillmentState")
        return errors("ACCESS_DENIED");
      const record = orders.get(variables.id);
      return Response.json({
        data: {
          order: record && {
            id: variables.id,
            name: record.name,
            cancelledAt: record.cancelledAt,
            displayFinancialStatus: record.finance ?? "PAID",
            // Every line of the order, whoever ships it.
            lineItems: {
              nodes: record.groups.flatMap((fo) =>
                fo.lines.map((item) => ({
                  ...item.lineItem,
                  currentQuantity: item.remainingQuantity,
                  unfulfilledQuantity: item.remainingQuantity,
                })),
              ),
            },
            fulfillmentOrders: {
              pageInfo: { hasNextPage: Boolean(record.more) },
              // Like Shopify without the third-party scope: a fulfillment
              // order at a fulfillment service location is not returned.
              nodes: record.groups
                .filter((fo) => fo.visible !== false)
                .map((fo) => ({
                  id: fo.id,
                  status: fo.status,
                  fulfillAt: fo.fulfillAt,
                  requestStatus: fo.requestStatus,
                  supportedActions: actions(fo).map((action) => ({ action })),
                  fulfillmentHolds: fo.holds,
                  ...(name === "FulfillmentState"
                    ? {
                        assignedLocation: {
                          location: {
                            fulfillmentService: fo.service && {
                              type: fo.service,
                            },
                          },
                        },
                      }
                    : {}),
                  lineItems: {
                    pageInfo: { hasNextPage: false },
                    nodes: fo.lines,
                  },
                })),
            },
          },
        },
      });
    }
    sent.push(name);
    const fault = faults.find(
      (item) => item.write && (!item.name || item.name === name),
    );
    if (fault) faults.splice(faults.indexOf(fault), 1);
    if (fault?.write === "denied") return errors("ACCESS_DENIED");
    if (fault?.write === "throttled") return errors("THROTTLED");
    if (fault?.write === "drop") throw new TypeError("fetch failed");
    if (fault?.write === "refuse") {
      const field = query.match(/\{(\w+)\(/)[1];
      return Response.json({
        data: { [field]: { userErrors: [{ message: "No" }] } },
      });
    }
    const data = apply(name, variables);
    if (fault?.write === "lost") throw new TypeError("fetch failed");
    return Response.json({ data });
  }
  return { orders, sent, reads, faults, fetch, order, group, line };
}

function fixture(t, { flag = "1" } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    ...(flag === null ? {} : { FEATURE_FULFILLMENT: flag }),
  };
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (token === "forged") throw Error("Invalid signature");
        return {
          sub: "1",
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
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: true,
              email_verified: true,
            },
            associated_user_scope:
              sessionToken === "viewer"
                ? "read_inventory,write_products,write_purchase_options"
                : "read_inventory,read_products,read_purchase_options,read_orders",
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
  const store = fakeShopify();
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = store.fetch;
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, () => {});
  const { app, d, work } = build(env, () => api, { features });
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    v.seal(shop, {
      accessToken: "offline",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  d.run("insert into plans values(?,?)", shop, "77");
  const admin = (body, token = "staff") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  let keys = 0;
  const start = (kind, orders, rest = {}) =>
    admin({
      action: "fulfillmentStart",
      request: "request-key-" + String(++keys).padStart(6, "0"),
      kind,
      orders: orders.map(String),
      ...rest,
    });
  const runJob = (job) => admin({ action: "fulfillmentRun", job });
  // Start a job and run it until nothing is left to plan.
  async function perform(kind, orders, rest) {
    const begun = await start(kind, orders, rest).expect(200);
    assert.equal(begun.body.ok, true);
    let report;
    for (let pass = 0; pass < 30; pass++) {
      report = (await runJob(begun.body.job).expect(200)).body;
      if (report.finished || report.stalled || !report.counts.planned) break;
    }
    return report;
  }
  const hook = (topic, payload, signed = true) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-" + ++keys)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "invalid")
      .send(payload);
  return { app, d, work, admin, start, runJob, perform, hook, store, v, env };
}
const tailOf = (gid) => gid.replace(/^.*\//, "");
const outcome = (report) =>
  report.results.map(({ state, reason }) =>
    reason ? state + ":" + reason : state,
  );

test("the feature is inert with its flag off", async (t) => {
  for (const flag of ["0", null, "true"]) {
    const { admin, d, store, app } = fixture(t, { flag });
    const shell = await request(app)
      .get("/?shop=" + shop)
      .expect(200);
    assert.doesNotMatch(shell.text, /fulfillmentPanel/);
    for (const action of [
      "fulfillmentStart",
      "fulfillmentRun",
      "fulfillmentStatus",
      "fulfillmentOrder",
    ])
      await admin({ action, order: "1", job: "a".repeat(16) }).expect(400);
    const load = await admin({ action: "load" });
    assert.equal(load.body.features?.fulfillment, undefined);
    assert.deepEqual(store.sent, []);
    // Tables exist either way, so switching the flag never meets a gap.
    assert.equal(d.one("select count(*) n from fulfillment_jobs").n, 0);
  }
});

test("actions need a session with order access and a valid body", async (t) => {
  const { admin, start, store, app } = fixture(t);
  const shell = await request(app)
    .get("/?shop=" + shop)
    .expect(200);
  assert.match(shell.text, /id="fulfillmentPanel" hidden/);
  store.order(1, [
    store.group("SCHEDULED", [store.line(10, 1)], { fulfillAt: later }),
  ]);
  const body = {
    action: "fulfillmentStart",
    request: "k".repeat(20),
    kind: "release",
    orders: ["1"],
  };
  await admin(body, null).expect(401);
  await admin(body, "forged").expect(401);
  for (const action of [
    body,
    { action: "fulfillmentRun", job: "k".repeat(20) },
    { action: "fulfillmentStatus", job: "k".repeat(20) },
    { action: "fulfillmentOrder", order: "1" },
  ])
    await admin(action, "viewer").expect(403, { error: "staff_access" });
  // The shop comes from the session. A shop in the body is rejected.
  await admin({ ...body, shop: "other.myshopify.com" }).expect(400);
  await admin({ ...body, orders: [] }).expect(400);
  await admin({ ...body, orders: ["1", "1"] }).expect(400);
  await admin({ ...body, orders: ["gid://shopify/Order/1"] }).expect(400);
  await admin({ ...body, kind: "cancel" }).expect(400);
  await admin({ ...body, date: soon }).expect(400);
  await admin({ ...body, kind: "reschedule" }).expect(400);
  await admin({ ...body, request: "short" }).expect(400);
  await admin({ action: "fulfillmentRun", job: "k".repeat(20) }).expect(404);
  await admin({ action: "fulfillmentStatus", job: "k".repeat(20) }).expect(404);
  const past = await start("reschedule", [1], { date: "2020-01-01" });
  assert.deepEqual(past.body, { ok: false, reason: "date_range" });
  assert.deepEqual(store.sent, []);
  const load = await admin({ action: "load" }).expect(200);
  assert.deepEqual(load.body.features.fulfillment, { canAct: true, jobs: [] });
});

test("a batch is released in bulk with per-order results and is idempotent", async (t) => {
  const { admin, start, runJob, perform, store, d } = fixture(t);
  for (const id of [1, 2, 3])
    store.order(id, [
      store.group("SCHEDULED", [store.line(10, 2)], {
        fulfillAt: soon + "T12:00:00Z",
      }),
    ]);
  // Order 3 also has another variant scheduled for a different day.
  store.orders.get("gid://shopify/Order/3").groups.push(
    store.group("SCHEDULED", [store.line(11, 1)], {
      fulfillAt: later + "T12:00:00Z",
    }),
  );
  const begun = await start("release", [1, 2, 3, 4], {
    variant: "10",
    release: soon,
  }).expect(200);
  assert.equal(begun.body.total, 4);
  assert.equal(begun.body.counts.planned, 4);
  // Intent is stored before any Shopify request.
  assert.deepEqual(store.sent, []);
  assert.deepEqual(store.reads, []);
  let report;
  do report = (await runJob(begun.body.job).expect(200)).body;
  while (!report.finished);
  assert.deepEqual(outcome(report), [
    "done",
    "done",
    "done",
    "refused:order_not_found",
  ]);
  assert.equal(report.results[0].label, "#1");
  assert.equal(
    report.results[0].adminUrl,
    "https://admin.shopify.com/store/demo/orders/1",
  );
  assert.deepEqual(store.sent, Array(3).fill("FulfillmentOpen"));
  assert.deepEqual(
    store.orders.get("gid://shopify/Order/3").groups.map((fo) => fo.status),
    ["OPEN", "SCHEDULED"],
  );
  assert.deepEqual(
    d.all("select state from fulfillment_writes").map((row) => row.state),
    Array(3).fill("confirmed"),
  );
  // Running a finished job, or asking for its status, sends nothing.
  await runJob(begun.body.job).expect(200);
  const status = await admin({
    action: "fulfillmentStatus",
    job: begun.body.job,
  }).expect(200);
  assert.equal(status.body.finished, true);
  // Repeating the start request finds the same job.
  const again = await admin({
    action: "fulfillmentStart",
    request: begun.body.job,
    kind: "release",
    orders: ["1", "2", "3", "4"],
    variant: "10",
    release: soon,
  }).expect(200);
  assert.equal(again.body.finished, true);
  await admin({
    action: "fulfillmentStart",
    request: begun.body.job,
    kind: "hold",
    orders: ["1"],
  }).expect(409, { error: "request_reused" });
  // A new job over the same orders finds the work already done.
  const repeat = await perform("release", [1, 2]);
  assert.deepEqual(outcome(repeat), ["already", "already"]);
  assert.equal(store.sent.length, 3);
  const load = await admin({ action: "load" }).expect(200);
  const jobs = load.body.features.fulfillment.jobs;
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every((job) => job.finished && !("results" in job)));
});

test("hold separates preorder items so the rest of a mixed order ships now", async (t) => {
  const { perform, admin, store } = fixture(t);
  const mixed = store.order(1, [
    store.group("OPEN", [store.line(10, 2), store.line(20, 1, false)]),
  ]);
  // Scheduled, and Shopify offers neither a hold nor opening it.
  store.order(2, [
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: later,
      actions: [],
    }),
  ]);
  store.order(3, [
    store.group("ON_HOLD", [store.line(10, 1)], {
      holds: [
        {
          id: "gid://shopify/FulfillmentHold/1",
          handle: null,
          heldByRequestingApp: false,
        },
      ],
      actions: ["RELEASE_HOLD"],
    }),
  ]);
  const inspect = await admin({ action: "fulfillmentOrder", order: "1" });
  assert.deepEqual(inspect.body.groups, [
    {
      status: "OPEN",
      fulfillAt: null,
      preorderUnits: 2,
      otherUnits: 1,
      heldByApp: false,
      thirdParty: false,
      can: {
        hold: "ok",
        release: "already",
        split: "ok",
        reschedule: "not_scheduled",
      },
    },
  ]);
  const held = await perform("hold", [1, 2, 3]);
  assert.deepEqual(outcome(held), [
    "done",
    "refused:scheduled",
    "refused:not_supported",
  ]);
  assert.deepEqual(store.sent, ["FulfillmentHold"]);
  assert.deepEqual(
    mixed.groups.map((fo) => [
      fo.status,
      fo.lines.map((item) => Boolean(item.lineItem.sellingPlan)),
    ]),
    [
      ["ON_HOLD", [true]],
      ["OPEN", [false]],
    ],
  );
  assert.match(mixed.groups[0].holds[0].handle, /^prestockit-[0-9a-f]{24}$/);
  // Holding again does nothing. Releasing removes only this app's hold.
  assert.deepEqual(outcome(await perform("hold", [1])), ["already"]);
  mixed.groups[0].holds.push({
    id: "gid://shopify/FulfillmentHold/2",
    handle: "fraud",
    heldByRequestingApp: false,
  });
  const released = await perform("release", [1, 3]);
  // Order 1 stays held by the other hold, and the result says so.
  assert.deepEqual(outcome(released), [
    "done:held_by_other",
    "refused:held_by_other",
  ]);
  assert.deepEqual(store.sent, ["FulfillmentHold", "FulfillmentReleaseHold"]);
  assert.deepEqual(
    mixed.groups[0].holds.map((hold) => hold.handle),
    ["fraud"],
  );
});

test("split moves preorder lines to their own fulfillment order", async (t) => {
  const { perform, store } = fixture(t);
  const mixed = store.order(1, [
    store.group("OPEN", [store.line(10, 2), store.line(20, 1, false)]),
  ]);
  store.order(2, [store.group("OPEN", [store.line(10, 1)])]);
  store.order(3, [
    store.group("OPEN", [store.line(10, 1), store.line(20, 1, false)], {
      actions: ["CREATE_FULFILLMENT"],
    }),
  ]);
  store.order(4, [store.group("OPEN", [store.line(20, 1, false)])]);
  store.order(5, [store.group("OPEN", [store.line(10, 1)])], {
    cancelledAt: "2026-01-01T00:00:00Z",
  });
  store.order(6, [store.group("OPEN", [store.line(10, 1)])], { more: true });
  const report = await perform("split", [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(outcome(report), [
    "done",
    "already",
    "refused:not_supported",
    "refused:nothing_to_do",
    "refused:order_cancelled",
    "refused:too_large",
  ]);
  assert.deepEqual(store.sent, ["FulfillmentSplit"]);
  assert.equal(mixed.groups.length, 2);
  assert.deepEqual(outcome(await perform("split", [1])), ["already"]);
});

test("reschedule moves only scheduled preorder items to the new date", async (t) => {
  const { perform, store } = fixture(t);
  const one = store.order(1, [
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: soon + "T12:00:00Z",
    }),
    store.group("SCHEDULED", [store.line(11, 1)], {
      fulfillAt: soon + "T12:00:00Z",
    }),
  ]);
  store.order(2, [store.group("OPEN", [store.line(10, 1)])]);
  const report = await perform("reschedule", [1, 2], {
    date: later,
    variant: "10",
    release: soon,
  });
  assert.deepEqual(outcome(report), ["done", "refused:nothing_to_do"]);
  assert.equal(report.date, later);
  assert.deepEqual(store.sent, ["FulfillmentReschedule"]);
  assert.deepEqual(
    one.groups.map((fo) => Date.parse(fo.fulfillAt)),
    [noon(later), noon(soon)],
  );
  // The same batch again: the moved item is recognised, not reported missing.
  const again = await perform("reschedule", [1], {
    date: later,
    variant: "10",
    release: soon,
  });
  assert.deepEqual(outcome(again), ["already"]);
  assert.deepEqual(outcome(await perform("reschedule", [2], { date: later })), [
    "refused:not_scheduled",
  ]);
  assert.equal(store.sent.length, 1);
});

test("a variant batch never changes other lines of a shared fulfillment order", async (t) => {
  const { perform, admin, store } = fixture(t);
  // Two preorder variants with the same ship date share one fulfillment order.
  const shared = (id, actions) =>
    store.order(id, [
      store.group("SCHEDULED", [store.line(11, 1), store.line(22, 2)], {
        fulfillAt: soon + "T12:00:00Z",
        ...(actions ? { actions } : {}),
      }),
    ]);
  const variants = (record) =>
    record.groups.map((fo) => [
      fo.lines.map((item) => tailOf(item.lineItem.variant.id)).join("+"),
      fo.status,
      Date.parse(fo.fulfillAt),
    ]);
  const one = shared(1, ["MARK_AS_OPEN", "SPLIT"]);
  const two = shared(2);
  const moved = await perform("reschedule", [1, 2], {
    date: later,
    variant: "11",
    release: soon,
  });
  assert.deepEqual(outcome(moved), ["done", "refused:mixed_fulfillment_order"]);
  // Only the selected variant moved. Variant 22 keeps its date, so its
  // buyers get no delay email.
  assert.deepEqual(store.sent, ["FulfillmentSplit", "FulfillmentReschedule"]);
  assert.deepEqual(variants(one), [
    ["22", "SCHEDULED", noon(soon)],
    ["11", "SCHEDULED", noon(later)],
  ]);
  assert.deepEqual(variants(two), [["11+22", "SCHEDULED", noon(soon)]]);
  assert.deepEqual(
    outcome(
      await perform("reschedule", [1], {
        date: later,
        variant: "11",
        release: soon,
      }),
    ),
    ["already"],
  );
  // Releasing one variant opens only that variant's units.
  const three = shared(3, ["MARK_AS_OPEN", "SPLIT"]);
  shared(4);
  store.sent.length = 0;
  const released = await perform("release", [3, 4], {
    variant: "22",
    release: soon,
  });
  assert.deepEqual(outcome(released), [
    "done",
    "refused:mixed_fulfillment_order",
  ]);
  assert.deepEqual(store.sent, ["FulfillmentSplit", "FulfillmentOpen"]);
  assert.deepEqual(variants(three), [
    ["11", "SCHEDULED", noon(soon)],
    ["22", "OPEN", noon(soon)],
  ]);
  // So does holding a scheduled variant, which has to open it first.
  const five = shared(5, ["MARK_AS_OPEN", "SPLIT"]);
  store.sent.length = 0;
  assert.deepEqual(outcome(await perform("hold", [5], { variant: "11" })), [
    "done",
  ]);
  assert.deepEqual(store.sent, [
    "FulfillmentSplit",
    "FulfillmentOpen",
    "FulfillmentHold",
  ]);
  assert.deepEqual(variants(five), [
    ["22", "SCHEDULED", noon(soon)],
    ["11", "ON_HOLD", noon(soon)],
  ]);
  // The whole order selected: nothing is outside, so nothing is separated.
  store.sent.length = 0;
  assert.deepEqual(outcome(await perform("release", [2, 4])), ["done", "done"]);
  assert.deepEqual(store.sent, ["FulfillmentOpen", "FulfillmentOpen"]);
  const inspect = await admin({ action: "fulfillmentOrder", order: "1" });
  assert.equal(inspect.body.groups.length, 2);
  // The decision itself, for each kind that acts on a whole fulfillment order.
  const fo = (extra) => ({
    id: "fo1",
    status: "SCHEDULED",
    at: noon(soon),
    actions: new Set(["MARK_AS_OPEN"]),
    holds: [],
    selected: [{ id: "a", remainingQuantity: 1, lineItem: { id: "L11" } }],
    others: [{ id: "b", remainingQuantity: 1, lineItem: { id: "L22" } }],
    thirdParty: false,
    ...extra,
  });
  const held = {
    status: "ON_HOLD",
    holds: [{ id: "H1", heldByRequestingApp: true }],
  };
  for (const [job, group] of [
    [{ kind: "reschedule", fulfill_at: noon(later) }, fo()],
    [{ kind: "release" }, fo()],
    [{ kind: "hold" }, fo()],
    [{ kind: "release" }, fo({ ...held, actions: new Set(["RELEASE_HOLD"]) })],
  ]) {
    assert.deepEqual(decide(job, group), { refuse: "mixed_fulfillment_order" });
    group.actions.add("SPLIT");
    const plan = decide(job, group);
    assert.equal(plan.op, "split");
    assert.deepEqual(plan.variables.splits, [
      {
        fulfillmentOrderId: "fo1",
        fulfillmentOrderLineItems: [{ id: "a", quantity: 1 }],
      },
    ]);
  }
});

test("scheduled preorder items are opened and then held until release", async (t) => {
  const { perform, start, runJob, admin, work, store } = fixture(t);
  const scheduled = (id, extra = {}) =>
    store.order(id, [
      store.group("SCHEDULED", [store.line(10, 1)], {
        fulfillAt: soon + "T12:00:00Z",
        ...extra,
      }),
    ]);
  // Shopify lists no hold on order 1's scheduled fulfillment order, and
  // lists one on order 2's.
  const one = scheduled(1);
  const two = scheduled(2, { actions: ["MARK_AS_OPEN", "HOLD"] });
  const inspect = await admin({ action: "fulfillmentOrder", order: "1" });
  assert.equal(inspect.body.groups[0].can.hold, "ok");
  assert.deepEqual(outcome(await perform("hold", [1, 2])), ["done", "done"]);
  assert.deepEqual(store.sent, [
    "FulfillmentOpen",
    "FulfillmentHold",
    "FulfillmentHold",
  ]);
  for (const record of [one, two]) {
    assert.equal(record.groups[0].status, "ON_HOLD");
    assert.equal(record.groups[0].holds.length, 1);
  }
  assert.deepEqual(outcome(await perform("hold", [1, 2])), [
    "already",
    "already",
  ]);
  // Opened, but Shopify refuses the hold: the result says the items are
  // now ready, and a repeat only places the hold.
  const three = scheduled(3);
  store.sent.length = 0;
  store.faults.push({ write: "refuse", name: "FulfillmentHold" });
  assert.deepEqual(outcome(await perform("hold", [3])), [
    "failed:opened_not_held",
  ]);
  assert.equal(three.groups[0].status, "OPEN");
  assert.deepEqual(outcome(await perform("hold", [3])), ["done"]);
  assert.deepEqual(store.sent, [
    "FulfillmentOpen",
    "FulfillmentHold",
    "FulfillmentHold",
  ]);
  assert.equal(three.groups[0].status, "ON_HOLD");
  // The response to the open is lost: the worker proves it by reading and
  // sends nothing. The job stays unfinished, and continuing it places the
  // hold without opening again.
  const four = scheduled(4);
  store.sent.length = 0;
  store.faults.push({ write: "lost" });
  const begun = await start("hold", [4]).expect(200);
  assert.deepEqual(outcome((await runJob(begun.body.job)).body), [
    "uncertain:awaiting_confirmation",
  ]);
  await work();
  const load = await admin({ action: "load" }).expect(200);
  assert.deepEqual(
    load.body.features.fulfillment.jobs
      .filter((job) => !job.finished)
      .map((job) => job.job),
    [begun.body.job],
  );
  assert.deepEqual(outcome((await runJob(begun.body.job)).body), ["done"]);
  assert.deepEqual(store.sent, ["FulfillmentOpen", "FulfillmentHold"]);
  assert.equal(four.groups[0].status, "ON_HOLD");
  // Release removes the hold. It does not return to the old schedule.
  assert.deepEqual(outcome(await perform("release", [1])), ["done"]);
  assert.equal(one.groups[0].status, "OPEN");
});

test("release refuses an order that is not fully paid", async (t) => {
  const { perform, admin, store } = fixture(t);
  const group = () =>
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: soon + "T12:00:00Z",
    });
  const unpaid = store.order(1, [group()], { finance: "PARTIALLY_PAID" });
  store.order(2, [group()], { finance: "PENDING" });
  store.order(3, [group()]);
  const inspect = await admin({ action: "fulfillmentOrder", order: "1" });
  assert.equal(inspect.body.paid, false);
  assert.equal(inspect.body.groups[0].can.release, "payment_pending");
  assert.equal(inspect.body.groups[0].can.reschedule, "ok");
  const paid = await admin({ action: "fulfillmentOrder", order: "3" });
  assert.equal(paid.body.paid, true);
  assert.equal(paid.body.groups[0].can.release, "ok");
  assert.deepEqual(outcome(await perform("release", [1, 2, 3])), [
    "refused:payment_pending",
    "refused:payment_pending",
    "done",
  ]);
  assert.deepEqual(store.sent, ["FulfillmentOpen"]);
  assert.equal(unpaid.groups[0].status, "SCHEDULED");
  // A hold placed by this app is not released on an unpaid order either.
  assert.deepEqual(outcome(await perform("hold", [1])), ["done"]);
  assert.deepEqual(outcome(await perform("release", [1])), [
    "refused:payment_pending",
  ]);
  assert.equal(unpaid.groups[0].status, "ON_HOLD");
  // Other actions do not depend on payment.
  assert.deepEqual(outcome(await perform("reschedule", [2], { date: later })), [
    "done",
  ]);
});

test("preorder items in no visible fulfillment order are reported as not visible", async (t) => {
  const { perform, admin, store } = fixture(t);
  // The app's scope does not return fulfillment orders that are assigned to
  // a fulfillment service, so Shopify shows none for order 1.
  store.order(1, [
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: later,
      service: "THIRD_PARTY",
      visible: false,
    }),
  ]);
  // Mixed: the in-stock item is visible, the preorder item is not.
  store.order(2, [
    store.group("OPEN", [store.line(20, 1, false)]),
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: later,
      visible: false,
    }),
  ]);
  // Nothing hidden: only an in-stock item, or the preorder already shipped.
  store.order(3, [store.group("OPEN", [store.line(20, 1, false)])]);
  store.order(4, [store.group("CLOSED", [store.line(10, 0)])]);
  // Hidden, but of another variant than the batch.
  store.order(5, [
    store.group("SCHEDULED", [store.line(11, 1)], {
      fulfillAt: later,
      visible: false,
    }),
  ]);
  for (const kind of ["release", "hold", "split"])
    assert.deepEqual(outcome(await perform(kind, [1, 2, 3, 4])), [
      "refused:not_visible",
      "refused:not_visible",
      "refused:nothing_to_do",
      "refused:nothing_to_do",
    ]);
  assert.deepEqual(
    outcome(await perform("reschedule", [1, 5], { date: soon, variant: "10" })),
    ["refused:not_visible", "refused:nothing_to_do"],
  );
  assert.deepEqual(store.sent, []);
  const hiddenOrder = await admin({ action: "fulfillmentOrder", order: "1" });
  assert.equal(hiddenOrder.body.hidden, true);
  assert.deepEqual(hiddenOrder.body.groups, []);
  const plain = await admin({ action: "fulfillmentOrder", order: "3" });
  assert.equal(plain.body.hidden, false);
});

test("every unfinished job is listed so each one can be continued", async (t) => {
  const { start, runJob, admin, store } = fixture(t);
  for (let id = 1; id <= 8; id++)
    store.order(id, [
      store.group("SCHEDULED", [store.line(10, 1)], { fulfillAt: later }),
    ]);
  const jobs = [];
  for (let id = 1; id <= 8; id++)
    jobs.push((await start("release", [id]).expect(200)).body.job);
  // Recorded, none run: nothing was sent, and all eight can be continued.
  assert.deepEqual(store.sent, []);
  let load = await admin({ action: "load" }).expect(200);
  let listed = load.body.features.fulfillment.jobs;
  assert.equal(listed.length, 8);
  assert.deepEqual(listed.map((job) => job.job).sort(), [...jobs].sort());
  assert.ok(listed.every((job) => !job.finished && !("results" in job)));
  for (const job of jobs.slice(0, 7)) await runJob(job).expect(200);
  load = await admin({ action: "load" }).expect(200);
  listed = load.body.features.fulfillment.jobs;
  // The unfinished one is always there, beside the five most recent.
  assert.deepEqual(
    listed.filter((job) => !job.finished).map((job) => job.job),
    [jobs[7]],
  );
  assert.ok(listed.length <= 6);
});

test("third-party fulfillment is detected and refused before any write", async (t) => {
  const { perform, admin, store } = fixture(t);
  store.order(1, [
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: later,
      service: "THIRD_PARTY",
    }),
  ]);
  store.order(2, [
    store.group("OPEN", [store.line(10, 1)], { requestStatus: "SUBMITTED" }),
  ]);
  store.order(3, [
    store.group("OPEN", [store.line(10, 1)], {
      actions: ["REQUEST_FULFILLMENT", "HOLD"],
    }),
  ]);
  // A legacy manual service is still the merchant's own fulfillment.
  store.order(4, [
    store.group("OPEN", [store.line(10, 1)], { service: "MANUAL" }),
  ]);
  for (const kind of ["release", "hold", "split"])
    assert.deepEqual(
      outcome(await perform(kind, [1, 2, 3])),
      Array(3).fill("refused:third_party"),
    );
  assert.deepEqual(outcome(await perform("reschedule", [1], { date: soon })), [
    "refused:third_party",
  ]);
  assert.deepEqual(store.sent, []);
  const inspect = await admin({ action: "fulfillmentOrder", order: "1" });
  assert.equal(inspect.body.groups[0].thirdParty, true);
  assert.equal(inspect.body.groups[0].can.release, "third_party");
  assert.deepEqual(outcome(await perform("hold", [4])), ["done"]);
  // Without location access the other signals still work.
  store.faults.noLocation = true;
  assert.deepEqual(outcome(await perform("hold", [2, 3])), [
    "refused:third_party",
    "refused:third_party",
  ]);
  assert.ok(store.reads.includes("FulfillmentStateBasic"));
});

test("a lost response is confirmed by reading and never sent twice", async (t) => {
  const { start, runJob, perform, store, d } = fixture(t);
  store.order(1, [
    store.group("SCHEDULED", [store.line(10, 1)], { fulfillAt: later }),
  ]);
  store.order(2, [
    store.group("SCHEDULED", [store.line(10, 1)], { fulfillAt: later }),
  ]);
  // Order 1: Shopify applied the change but the response never arrived.
  // Order 2: the request never reached Shopify.
  store.faults.push({ write: "lost" }, { write: "drop" });
  const begun = await start("release", [1, 2]).expect(200);
  let report = (await runJob(begun.body.job)).body;
  assert.deepEqual(outcome(report), [
    "uncertain:awaiting_confirmation",
    "uncertain:awaiting_confirmation",
  ]);
  assert.equal(report.finished, false);
  assert.deepEqual(
    d
      .all("select state from fulfillment_writes order by created")
      .map((row) => row.state),
    ["uncertain", "uncertain"],
  );
  // The next run reads. Order 1 is proven done. Order 2 has no proof yet,
  // and is not sent again however often the job runs.
  for (let pass = 0; pass < 3; pass++)
    report = (await runJob(begun.body.job)).body;
  assert.deepEqual(outcome(report), [
    "done",
    "uncertain:awaiting_confirmation",
  ]);
  assert.deepEqual(store.sent, ["FulfillmentOpen", "FulfillmentOpen"]);
  // Another job may not touch the order while that write is unsettled.
  assert.deepEqual(outcome(await perform("reschedule", [2], { date: soon })), [
    "refused:unconfirmed_write",
  ]);
  assert.equal(store.sent.length, 2);
  // After the settle window a negative read is proof it never happened.
  d.run(
    "update fulfillment_writes set created=created-? where state='uncertain'",
    settleWindow + 1000,
  );
  report = (await runJob(begun.body.job)).body;
  assert.deepEqual(outcome(report), ["done", "failed:not_applied"]);
  assert.equal(report.finished, true);
  assert.equal(store.sent.length, 2);
  assert.equal(
    store.orders.get("gid://shopify/Order/2").groups[0].status,
    "SCHEDULED",
  );
  // A deliberate new job is then allowed and works.
  assert.deepEqual(outcome(await perform("release", [2])), ["done"]);
});

test("the worker settles an unconfirmed write by reading only", async (t) => {
  const { start, runJob, admin, work, store, d } = fixture(t);
  store.order(1, [
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: soon + "T12:00:00Z",
    }),
  ]);
  store.faults.push({ write: "lost" });
  const begun = await start("reschedule", [1], { date: later }).expect(200);
  const first = (await runJob(begun.body.job)).body;
  assert.deepEqual(outcome(first), ["uncertain:awaiting_confirmation"]);
  await work();
  const status = await admin({
    action: "fulfillmentStatus",
    job: begun.body.job,
  }).expect(200);
  assert.deepEqual(outcome(status.body), ["done"]);
  assert.equal(status.body.finished, true);
  assert.deepEqual(store.sent, ["FulfillmentReschedule"]);
  assert.equal(
    d.one("select state from fulfillment_writes").state,
    "confirmed",
  );
  // A write that can never be proven is handed to the merchant after a day.
  store.order(2, [
    store.group("ON_HOLD", [store.line(10, 1)], {
      holds: [
        {
          id: "gid://shopify/FulfillmentHold/9",
          handle: "x",
          heldByRequestingApp: true,
        },
      ],
    }),
  ]);
  store.faults.push({ write: "drop" });
  const second = await start("release", [2]).expect(200);
  await runJob(second.body.job);
  store.orders.get("gid://shopify/Order/2").groups = [];
  d.run(
    "update fulfillment_writes set created=created-? where state='uncertain'",
    day + 1000,
  );
  await work();
  const review = await admin({
    action: "fulfillmentStatus",
    job: second.body.job,
  });
  assert.deepEqual(outcome(review.body), ["review:check_in_shopify"]);
  assert.equal(review.body.finished, true);
  assert.equal(store.sent.length, 2);
});

test("definite refusals fail cleanly and a throttle is retried safely", async (t) => {
  const { start, runJob, perform, store } = fixture(t);
  for (const id of [1, 2, 3, 4])
    store.order(id, [
      store.group("SCHEDULED", [store.line(10, 1)], { fulfillAt: later }),
    ]);
  store.faults.push({ write: "refuse" }, { write: "denied" });
  assert.deepEqual(outcome(await perform("release", [1, 2])), [
    "failed:shopify_refused",
    "failed:scope",
  ]);
  store.faults.push({ read: "denied" }, { read: "denied" });
  assert.deepEqual(outcome(await perform("release", [3])), ["refused:scope"]);
  // Shopify unavailable on the read: nothing is decided, the target waits.
  store.faults.push({ read: "down" });
  const begun = await start("release", [3, 4]).expect(200);
  let report = (await runJob(begun.body.job)).body;
  assert.equal(report.stalled, "shopify_unavailable");
  assert.deepEqual(outcome(report), ["planned", "planned"]);
  // Throttled on the write: Shopify did nothing, so it is planned again.
  store.faults.push({ write: "throttled" });
  report = (await runJob(begun.body.job)).body;
  assert.equal(report.stalled, "throttled");
  assert.deepEqual(outcome(report), ["planned", "planned"]);
  report = (await runJob(begun.body.job)).body;
  assert.deepEqual(outcome(report), ["done", "done"]);
  assert.equal(report.finished, true);
});

test("order data is sealed, erased on redaction and expired after retention", async (t) => {
  for (const flag of ["1", "0"]) {
    const { perform, hook, work, store, d, v, env } = fixture(t, { flag });
    if (flag === "1") {
      for (const id of [7001234, 7005678])
        store.order(id, [
          store.group("SCHEDULED", [store.line(10, 1)], { fulfillAt: later }),
        ]);
      await perform("release", [7001234, 7005678]);
    } else {
      // Rows written while the feature was on, before it was switched off.
      d.run(
        "insert into fulfillment_jobs values(?,?,?,?,?,?,?,?,?,?)",
        ...[shop, "j".repeat(16), "release", null, null, null, "x", 2],
        ...[Date.now(), Date.now()],
      );
      for (const [seq, id] of ["7001234", "7005678"].entries()) {
        const tag = signLink(env, "fulfillment", ["order", shop, id]);
        d.run(
          "insert into fulfillment_targets(shop,job,seq,order_tag,payload,updated) values(?,?,?,?,?,?)",
          ...[shop, "j".repeat(16), seq, tag, v.seal(shop, { id }), Date.now()],
        );
      }
    }
    const dump = JSON.stringify([
      d.all("select * from fulfillment_jobs"),
      d.all("select * from fulfillment_targets"),
      d.all("select * from fulfillment_writes"),
    ]);
    assert.doesNotMatch(dump, /7001234|7005678|FulfillmentOrder|#700/);
    const targets = () => d.one("select count(*) n from fulfillment_targets").n;
    assert.equal(targets(), 2);
    // Erasure runs with the flag off too.
    await hook(
      "customers/redact",
      { shop_domain: shop, customer: { id: 3 }, orders_to_redact: [7001234] },
      false,
    ).expect(401);
    assert.equal(targets(), 2);
    await hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 3 },
      orders_to_redact: [7001234],
    }).expect(200);
    assert.equal(targets(), 1);
    assert.equal(
      d.one("select count(*) n from fulfillment_writes").n,
      flag === "1" ? 1 : 0,
    );
    // Retention runs with the flag off too, and keeps recent jobs.
    d.run("update fulfillment_jobs set updated=?", Date.now() - 31 * day);
    d.run(
      "insert into fulfillment_jobs values(?,?,?,?,?,?,?,?,?,?)",
      ...[shop, "r".repeat(16), "hold", null, null, null, "x", 0],
      ...[Date.now(), Date.now() - 29 * day],
    );
    await work();
    assert.deepEqual(
      d.all("select id from fulfillment_jobs").map((row) => row.id),
      ["r".repeat(16)],
    );
    d.run("delete from fulfillment_jobs");
    assert.equal(d.one("select count(*) n from fulfillment_jobs").n, 0);
    assert.equal(targets(), 0);
    assert.equal(d.one("select count(*) n from fulfillment_writes").n, 0);
  }
});

test("verify only accepts proof from the order that was read", () => {
  const node = (id, extra = {}) => ({
    id,
    status: "SCHEDULED",
    fulfillAt: null,
    fulfillmentHolds: [],
    lineItems: { nodes: [{ remainingQuantity: 1, lineItem: { id: "L1" } }] },
    ...extra,
  });
  const order = (...nodes) => ({ fulfillmentOrders: { nodes } });
  const record = {
    fo: "A",
    lines: ["L1"],
    holds: ["H1"],
    handle: "h",
    was: 5,
    time: 9,
  };
  assert.equal(verify("open", record, null), null);
  assert.equal(verify("open", record, order(node("A"))), false);
  assert.equal(
    verify("open", record, order(node("A", { status: "OPEN" }))),
    true,
  );
  // Merged away: proven only when no scheduled group still carries the line.
  assert.equal(
    verify("open", record, order(node("B", { status: "OPEN" }))),
    true,
  );
  assert.equal(
    verify(
      "open",
      record,
      order(node("B", { fulfillAt: new Date(5).toISOString() })),
    ),
    false,
  );
  assert.equal(verify("releaseHold", record, order(node("B"))), null);
  assert.equal(
    verify(
      "releaseHold",
      record,
      order(node("A", { fulfillmentHolds: [{ id: "H1" }] })),
    ),
    false,
  );
  assert.equal(verify("releaseHold", record, order(node("A"))), true);
  assert.equal(verify("hold", record, order(node("A"))), false);
  assert.equal(
    verify(
      "hold",
      record,
      order(node("A", { fulfillmentHolds: [{ handle: "h" }] })),
    ),
    true,
  );
  assert.equal(verify("reschedule", record, order(node("A"))), false);
  assert.equal(
    verify(
      "reschedule",
      record,
      order(node("Z", { fulfillAt: new Date(9).toISOString() })),
    ),
    true,
  );
  assert.equal(
    verify("open", record, {
      fulfillmentOrders: { nodes: [], pageInfo: { hasNextPage: true } },
    }),
    null,
  );
  // A release never widens to holds placed by someone else.
  const plan = decide(
    { kind: "release" },
    {
      id: "A",
      status: "ON_HOLD",
      actions: new Set(["RELEASE_HOLD"]),
      holds: [
        { id: "H1", heldByRequestingApp: true },
        { id: "H2", heldByRequestingApp: false },
      ],
      selected: [],
      others: [],
      thirdParty: false,
    },
  );
  assert.deepEqual(plan.variables, { id: "A", holds: ["H1"] });
});

test("the panel drives a job with a stable request key, in three languages", async () => {
  const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
  for (const [language, title, changed] of [
    ["en-US", "Preorder fulfillment", "Changed"],
    ["fr-CA", "Traitement des précommandes", "Modifiée"],
    ["es-MX", "Preparación de preventas", "Modificado"],
  ]) {
    const dom = new JSDOM("<main id=wrap></main>" + html, {
      runScripts: "dangerously",
      beforeParse(window) {
        Object.defineProperty(window.navigator, "language", {
          value: language,
        });
      },
    });
    const { window } = dom;
    const calls = [];
    let runs = 0;
    const result = (state) => ({
      ok: true,
      total: 1,
      counts: {
        planned: state === "planned" ? 1 : 0,
        done: state === "done" ? 1 : 0,
      },
      finished: state === "done",
      results: [
        {
          order: "5",
          label: "#5",
          adminUrl: "https://admin.shopify.com/store/demo/orders/5",
          state,
          reason: null,
        },
      ],
    });
    const requestAction = async (body) => {
      calls.push(body);
      if (body.action === "orders")
        return {
          rows: [
            {
              id: "gid://shopify/Order/5",
              label: "#5",
              adminUrl: "javascript:alert(1)",
            },
          ],
        };
      if (body.action === "fulfillmentStart") return result("planned");
      if (body.action === "fulfillmentRun")
        return result(++runs % 2 ? "planned" : "done");
      throw Error("Unexpected action");
    };
    const draw = (view) =>
      window.psFeatures.fulfillment(
        window.document.getElementById("wrap"),
        view,
        {},
        requestAction,
        async () => {},
      );
    const el = (id) => window.document.getElementById(id);
    draw({ failed: true });
    assert.equal(el("fulfillmentPanel").hidden, true);
    draw({ canAct: false, jobs: [] });
    assert.equal(el("fulfillmentPanel").hidden, true);
    draw({ canAct: true, jobs: [] });
    assert.equal(el("fulfillmentPanel").hidden, false);
    assert.equal(el("fulfillmentPanel").querySelector("h2").textContent, title);
    el("fulfillmentApply").click();
    assert.notEqual(el("fulfillmentStatus").textContent, "");
    assert.equal(el("fulfillmentConfirm").hidden, true);
    el("fulfillmentLoadOrders").click();
    await new Promise((done) => setTimeout(done, 10));
    // An unexpected link target is never rendered as a link.
    assert.equal(el("fulfillmentOrders").querySelector("a"), null);
    const box = el("fulfillmentOrders").querySelector("input[type=checkbox]");
    box.checked = true;
    box.onchange();
    el("fulfillmentApply").click();
    assert.equal(el("fulfillmentConfirm").hidden, false);
    assert.equal(calls.filter((call) => call.action !== "orders").length, 0);
    el("fulfillmentConfirm").click();
    el("fulfillmentConfirm").click();
    await new Promise((done) => setTimeout(done, 50));
    const [begun, ...rest] = JSON.parse(
      JSON.stringify(calls.filter((call) => call.action !== "orders")),
    );
    assert.equal(begun.action, "fulfillmentStart");
    assert.deepEqual(begun.orders, ["5"]);
    assert.equal(begun.kind, "release");
    assert.match(begun.request, /^[0-9a-f]{32}$/);
    assert.deepEqual(
      rest,
      Array(2).fill({ action: "fulfillmentRun", job: begun.request }),
    );
    assert.match(el("fulfillmentResults").textContent, new RegExp(changed));
    // An unfinished job from an earlier visit can be continued.
    draw({
      canAct: true,
      jobs: [
        {
          job: "j".repeat(16),
          kind: "hold",
          total: 3,
          finished: false,
          counts: { planned: 2 },
        },
        {
          job: "k".repeat(16),
          kind: "hold",
          total: 1,
          finished: true,
          counts: { planned: 0 },
        },
      ],
    });
    assert.equal(el("fulfillmentResume").querySelectorAll("button").length, 1);
    window.close();
  }
});

test("the panel records every job of a selection before it runs the first", async () => {
  const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
  const { window } = new JSDOM("<main id=wrap></main>" + html, {
    runScripts: "dangerously",
  });
  // The panel's retry pauses do not need real time here.
  window.setTimeout = (callback) => void callback();
  const el = (id) => window.document.getElementById(id);
  const wait = () => new Promise((done) => setTimeout(done, 30));
  const calls = [];
  let failing = false;
  let reloads = 0;
  const report = (finished) => ({
    ok: true,
    total: 1,
    counts: { planned: finished ? 0 : 1, done: finished ? 1 : 0 },
    finished,
    results: [],
  });
  const requestAction = async (body) => {
    if (body.action === "orders")
      return {
        groups: [10, 11].map((variant) => ({
          release: "2030-01-0" + (variant - 9),
          variant: "gid://shopify/ProductVariant/" + variant,
          title: "Variant " + variant,
          units: 1,
          orders: [{ id: "gid://shopify/Order/" + (variant - 5) }],
        })),
      };
    calls.push(JSON.parse(JSON.stringify(body)));
    if (body.action === "fulfillmentStart") {
      // The second batch cannot be recorded.
      if (failing && body.variant === "11") throw Error("offline");
      return report(false);
    }
    return report(true);
  };
  window.psFeatures.fulfillment(
    el("wrap"),
    { canAct: true, jobs: [] },
    {},
    requestAction,
    async () => void reloads++,
  );
  el("fulfillmentLoadBatches").click();
  await wait();
  for (const box of el("fulfillmentBatches").querySelectorAll("input")) {
    box.checked = true;
    box.onchange();
  }
  el("fulfillmentApply").click();
  failing = true;
  el("fulfillmentConfirm").click();
  await wait();
  // The save failed after four attempts. No job ran, and the selection
  // can be confirmed again.
  assert.deepEqual(
    calls.map((call) => call.action + "/" + call.variant),
    ["fulfillmentStart/10", ...Array(4).fill("fulfillmentStart/11")],
  );
  assert.equal(el("fulfillmentConfirm").hidden, false);
  assert.match(el("fulfillmentStatus").textContent, /Could not save/);
  const keys = [calls[0].request, calls[1].request];
  assert.notEqual(keys[0], keys[1]);
  calls.length = 0;
  failing = false;
  el("fulfillmentConfirm").click();
  await wait();
  // Both jobs are recorded, with the same keys as before, and only then
  // does the first one run.
  assert.deepEqual(
    calls.map((call) => [call.action, call.request ?? call.job]),
    [
      ["fulfillmentStart", keys[0]],
      ["fulfillmentStart", keys[1]],
      ["fulfillmentRun", keys[0]],
      ["fulfillmentRun", keys[1]],
    ],
  );
  assert.deepEqual(
    calls.slice(0, 2).map((call) => [call.variant, call.release, call.orders]),
    [
      ["10", "2030-01-01", ["5"]],
      ["11", "2030-01-02", ["6"]],
    ],
  );
  assert.equal(el("fulfillmentConfirm").hidden, true);
  assert.match(el("fulfillmentStatus").textContent, /^Finished/);
  assert.equal(reloads, 1);
  // Every unfinished job gets its own Continue button, however many.
  window.psFeatures.fulfillment(
    el("wrap"),
    {
      canAct: true,
      jobs: Array.from({ length: 7 }, (_, index) => ({
        job: String(index).repeat(16),
        kind: "release",
        total: 2,
        finished: false,
        counts: { planned: 2 },
      })),
    },
    {},
    requestAction,
    async () => {},
  );
  assert.equal(el("fulfillmentResume").querySelectorAll("button").length, 7);
  // Every reason the engine can report is worded in all three languages.
  const engine = readFileSync(new URL("engine.js", import.meta.url), "utf8");
  for (const reason of [
    "mixed_fulfillment_order",
    "not_visible",
    "payment_pending",
    "opened_not_held",
  ]) {
    assert.ok(engine.includes('"' + reason + '"'));
    assert.equal(html.split("r_" + reason + ":").length, 4);
  }
  window.close();
});
