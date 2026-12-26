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
            fulfillmentOrders: {
              pageInfo: { hasNextPage: Boolean(record.more) },
              nodes: record.groups.map((fo) => ({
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
    const fault = faults.find((item) => item.write);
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
  store.order(2, [
    store.group("SCHEDULED", [store.line(10, 1)], { fulfillAt: later }),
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
