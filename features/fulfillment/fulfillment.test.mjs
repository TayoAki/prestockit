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
import {
  decide,
  holdPrefix,
  limits,
  ownHolds,
  queries,
  relevant,
  settleWindow,
  unsafe,
  verify,
} from "./engine.js";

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
//
// It follows the Admin GraphQL 2026-10 reference for every mutation the
// engine sends (checked on shopify.dev, see docs/verification/fulfillment.md):
//   fulfillmentOrderOpen        only a SCHEDULED fulfillment order (or one in
//                               progress) opens; plain UserError, no code
//   fulfillmentOrderReschedule  only SCHEDULED, only a future time; may MERGE
//                               with another fulfillment order of the same time
//   fulfillmentOrderHold        several holds per fulfillment order, a handle
//                               is unique per app and fulfillment order, line
//                               items cannot be named on one already on hold
//   fulfillmentOrderReleaseHold without holdIds EVERY hold is released; the
//                               fulfillment order is OPEN after its last hold
//   fulfillmentOrderSplit       the named lines move to a NEW fulfillment order
// Where the reference is silent (which actions a scheduled fulfillment order
// supports, what a split does to holds) the fake takes the outcome that is
// worst for the engine, or the test sets it explicitly.
function fakeShopify() {
  const orders = new Map();
  const sent = [];
  const calls = [];
  const reads = [];
  const faults = [];
  const fulfillments = [];
  const options = { merge: false, holdMovesLines: false };
  let serial = 5000;
  let clock = Date.parse("2026-01-01T00:00:00Z");
  const next = (kind) => "gid://shopify/" + kind + "/" + ++serial;
  const stamp = () => new Date((clock += 1000)).toISOString();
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
    updatedAt: stamp(),
    requestStatus: "UNSUBMITTED",
    holds: [],
    service: null,
    lines,
    ...extra,
  });
  function order(id, groups, extra = {}) {
    const record = {
      id,
      name: "#" + id,
      cancelledAt: null,
      updatedAt: stamp(),
      groups,
      ...extra,
    };
    orders.set("gid://shopify/Order/" + id, record);
    return record;
  }
  const actions = (fo) =>
    fo.actions ??
    {
      SCHEDULED: ["MARK_AS_OPEN"],
      OPEN: ["CREATE_FULFILLMENT", "HOLD", "SPLIT", "MOVE", "REPORT_PROGRESS"],
      ON_HOLD: ["RELEASE_HOLD", "HOLD"],
    }[fo.status] ??
    [];
  const find = (id) => {
    for (const record of orders.values())
      for (const fo of record.groups) if (fo.id === id) return { record, fo };
    return {};
  };
  const touch = (record, ...groups) => {
    record.updatedAt = stamp();
    for (const fo of groups) fo.updatedAt = record.updatedAt;
  };
  const errors = (code) =>
    Response.json({ errors: [{ extensions: { code } }] });
  // A typed user error, as every payload but fulfillmentOrderOpen has.
  const refuse = (field, code, message = "No") => ({
    [field]: { userErrors: [{ field: ["id"], message, code }] },
  });
  // Lines and quantities named in an input, checked like Shopify does.
  function pick(fo, items) {
    const seen = new Set();
    for (const item of items) {
      const found = fo.lines.find((entry) => entry.id === item.id);
      if (seen.has(item.id)) return "DUPLICATED_FULFILLMENT_ORDER_LINE_ITEMS";
      seen.add(item.id);
      if (!(item.quantity > 0)) return "GREATER_THAN_ZERO";
      if (!found || item.quantity > found.remainingQuantity)
        return "INVALID_LINE_ITEM_QUANTITY";
    }
    return null;
  }
  // Move the named units out of a fulfillment order into a new one.
  function carve(record, fo, items) {
    const moved = [];
    for (const item of items) {
      const found = fo.lines.find((entry) => entry.id === item.id);
      moved.push({
        ...found,
        id: next("FulfillmentOrderLineItem"),
        remainingQuantity: item.quantity,
      });
      found.remainingQuantity -= item.quantity;
    }
    fo.lines = fo.lines.filter((entry) => entry.remainingQuantity > 0);
    const created = group(fo.status, moved, {
      fulfillAt: fo.fulfillAt,
      service: fo.service,
    });
    record.groups.push(created);
    touch(record, fo, created);
    return created;
  }
  function apply(name, v) {
    if (name === "FulfillmentOpen") {
      const { record, fo } = find(v.id);
      // Plain UserError: field and message only.
      const no = (message) => ({
        fulfillmentOrderOpen: {
          fulfillmentOrder: null,
          userErrors: [{ field: ["id"], message }],
        },
      });
      if (!fo) return no("Fulfillment order does not exist.");
      if (!["SCHEDULED", "IN_PROGRESS"].includes(fo.status))
        return no("Fulfillment order must be scheduled.");
      fo.status = "OPEN";
      touch(record, fo);
      return {
        fulfillmentOrderOpen: {
          fulfillmentOrder: { id: fo.id, status: fo.status },
          userErrors: [],
        },
      };
    }
    if (name === "FulfillmentReschedule") {
      const field = "fulfillmentOrderReschedule";
      const { record, fo } = find(v.id);
      if (!fo) return refuse(field, "FULFILLMENT_ORDER_NOT_FOUND");
      if (fo.status !== "SCHEDULED") return refuse(field, null);
      if (!(Date.parse(v.at) > Date.now())) return refuse(field, null);
      fo.fulfillAt = v.at;
      touch(record, fo);
      let result = fo;
      const twin =
        options.merge &&
        record.groups.find(
          (other) =>
            other !== fo &&
            other.status === "SCHEDULED" &&
            Date.parse(other.fulfillAt) === Date.parse(v.at),
        );
      if (twin) {
        // "Fulfillment orders may be merged if they have the same fulfillAt
        // datetime": the rescheduled one disappears into the other.
        twin.lines.push(
          ...fo.lines.map((item) => ({
            ...item,
            id: next("FulfillmentOrderLineItem"),
          })),
        );
        record.groups.splice(record.groups.indexOf(fo), 1);
        touch(record, twin);
        result = twin;
      }
      return {
        [field]: {
          fulfillmentOrder: { id: result.id, fulfillAt: result.fulfillAt },
          userErrors: [],
        },
      };
    }
    if (name === "FulfillmentReleaseHold") {
      const field = "fulfillmentOrderReleaseHold";
      const { record, fo } = find(v.id);
      if (!fo) return refuse(field, "FULFILLMENT_ORDER_NOT_FOUND");
      // Shopify releases every hold when holdIds is left out.
      fo.holds =
        v.holds == null
          ? []
          : fo.holds.filter((hold) => !v.holds.includes(hold.id));
      // The reference shows OPEN after the last hold. Whether a fulfillment
      // order held while scheduled goes back to SCHEDULED is not documented,
      // so a test can ask for that with `resume`.
      if (!fo.holds.length && fo.status === "ON_HOLD")
        fo.status = fo.resume ?? "OPEN";
      touch(record, fo);
      return {
        [field]: {
          fulfillmentOrder: { id: fo.id, status: fo.status },
          userErrors: [],
        },
      };
    }
    if (name === "FulfillmentHold") {
      const field = "fulfillmentOrderHold";
      const { record, fo } = find(v.id);
      const input = v.hold;
      assert.ok(input.reason, "reason is required");
      if (!fo) return refuse(field, "FULFILLMENT_ORDER_NOT_FOUND");
      if (!actions(fo).includes("HOLD")) return refuse(field, null);
      const handle = input.handle ?? "";
      assert.ok(handle.length <= 64);
      const own = fo.holds.filter((hold) => hold.heldByRequestingApp);
      if (own.some((hold) => hold.handle === handle))
        return refuse(field, "DUPLICATE_FULFILLMENT_HOLD_HANDLE");
      if (own.length >= 10)
        return refuse(field, "FULFILLMENT_ORDER_HOLD_LIMIT_REACHED");
      const items = input.fulfillmentOrderLineItems ?? [];
      let held = fo;
      let remaining = null;
      if (items.length) {
        if (fo.status === "ON_HOLD")
          return refuse(field, "FULFILLMENT_ORDER_NOT_SPLITTABLE");
        const problem = pick(fo, items);
        if (problem) return refuse(field, problem);
        if (options.holdMovesLines) {
          // The held lines get the new fulfillment order.
          held = carve(record, fo, items);
          remaining = fo;
        } else {
          const rest = fo.lines
            .map((entry) => ({
              id: entry.id,
              quantity:
                entry.remainingQuantity -
                (items.find((item) => item.id === entry.id)?.quantity ?? 0),
            }))
            .filter((item) => item.quantity > 0);
          remaining = rest.length ? carve(record, fo, rest) : null;
        }
      }
      const hold = {
        id: next("FulfillmentHold"),
        handle,
        heldByRequestingApp: true,
      };
      held.holds.push(hold);
      held.status = "ON_HOLD";
      touch(record, held);
      return {
        [field]: {
          fulfillmentHold: { id: hold.id, handle },
          fulfillmentOrder: { id: held.id, status: held.status },
          remainingFulfillmentOrder: remaining && { id: remaining.id },
          userErrors: [],
        },
      };
    }
    if (name === "FulfillmentSplit") {
      const field = "fulfillmentOrderSplit";
      const results = [];
      for (const split of v.splits) {
        const { record, fo } = find(split.fulfillmentOrderId);
        if (!fo) return refuse(field, "FULFILLMENT_ORDER_NOT_FOUND");
        if (!split.fulfillmentOrderLineItems.length)
          return refuse(field, "NO_LINE_ITEMS_PROVIDED_TO_SPLIT");
        if (!actions(fo).includes("SPLIT"))
          return refuse(field, "FULFILLMENT_ORDER_NOT_FOUND");
        const problem = pick(fo, split.fulfillmentOrderLineItems);
        if (problem) return refuse(field, problem);
        // The reference does not say what happens to holds. Worst case:
        // the new fulfillment order starts without any.
        const created = carve(record, fo, split.fulfillmentOrderLineItems);
        if (created.status === "ON_HOLD") created.status = "OPEN";
        results.push({
          fulfillmentOrder: { id: fo.id },
          remainingFulfillmentOrder: { id: created.id },
          replacementFulfillmentOrder: null,
        });
      }
      return { [field]: { fulfillmentOrderSplits: results, userErrors: [] } };
    }
    if (name === "FulfillmentCreate") {
      // fulfillmentCreate: plain UserError. Only a fulfillment order that
      // offers CREATE_FULFILLMENT is fulfilled. A group without line items
      // fulfills everything that is left on its fulfillment order.
      const no = (message) => ({
        fulfillmentCreate: {
          fulfillment: null,
          userErrors: [{ field: ["fulfillment"], message }],
        },
      });
      const input = v.fulfillment;
      const work = [];
      for (const part of input.lineItemsByFulfillmentOrder) {
        const { record, fo } = find(part.fulfillmentOrderId);
        if (!fo) return no("Fulfillment order does not exist.");
        if (!actions(fo).includes("CREATE_FULFILLMENT"))
          return no("Fulfillment order is not in a fulfillable state.");
        const items =
          part.fulfillmentOrderLineItems ??
          fo.lines.map((item) => ({
            id: item.id,
            quantity: item.remainingQuantity,
          }));
        if (pick(fo, items)) return no("Invalid fulfillment order line item.");
        work.push({ record, fo, items });
      }
      const id = next("Fulfillment");
      for (const { record, fo, items } of work) {
        for (const item of items)
          fo.lines.find((entry) => entry.id === item.id).remainingQuantity -=
            item.quantity;
        if (fo.lines.every((entry) => entry.remainingQuantity === 0))
          fo.status = "CLOSED";
        touch(record, fo);
      }
      fulfillments.push({
        id,
        notifyCustomer: input.notifyCustomer ?? false,
        trackingInfo: input.trackingInfo ?? null,
        lines: work.flatMap(({ items }) => items),
      });
      return {
        fulfillmentCreate: {
          fulfillment: { id, status: "SUCCESS" },
          userErrors: [],
        },
      };
    }
    throw Error("Unexpected mutation " + name);
  }
  const slice = (list, after, size) => {
    const from = after == null ? 0 : Number(after.slice(1));
    return {
      pageInfo: {
        hasNextPage: from + size < list.length,
        endCursor: list.length
          ? "c" + Math.min(from + size, list.length)
          : null,
      },
      nodes: list.slice(from, from + size),
    };
  };
  const groupNode = (fo, location) => ({
    id: fo.id,
    status: fo.status,
    fulfillAt: fo.fulfillAt,
    updatedAt: fo.updatedAt,
    requestStatus: fo.requestStatus,
    supportedActions: actions(fo).map((action) => ({ action })),
    fulfillmentHolds: fo.holds,
    ...(location
      ? {
          assignedLocation: {
            location: {
              fulfillmentService: fo.service && { type: fo.service },
            },
          },
        }
      : {}),
    lineItems: slice(fo.lines, null, 20),
  });
  // Like Shopify without the third-party scope: a fulfillment order at a
  // fulfillment service location is not returned.
  const visible = (record) =>
    record.groups.filter((fo) => fo.visible !== false);
  // Every line of the order, whoever ships it.
  const orderLines = (record) =>
    record.groups.flatMap((fo) =>
      fo.lines.map((item) => ({
        ...item.lineItem,
        currentQuantity: item.remainingQuantity,
        unfulfilledQuantity: item.remainingQuantity,
      })),
    );
  function read(name, variables) {
    if (name === "FulfillmentStateLines") {
      const { fo } = find(variables.id);
      return {
        fulfillmentOrder: fo && {
          id: fo.id,
          status: fo.status,
          updatedAt: fo.updatedAt,
          lineItems: slice(fo.lines, variables.after, 50),
        },
      };
    }
    const record = orders.get(variables.id);
    if (!record) return { order: null };
    const location = !/Basic$/.test(name);
    const base = { id: variables.id, updatedAt: record.updatedAt };
    const groups = (after) => {
      const part = slice(visible(record), after, 8);
      return {
        ...part,
        nodes: part.nodes.map((fo) => groupNode(fo, location)),
      };
    };
    if (/^FulfillmentStatePage/.test(name))
      return { order: { ...base, fulfillmentOrders: groups(variables.after) } };
    if (name === "FulfillmentStateOrderLines")
      return {
        order: {
          ...base,
          lineItems: slice(orderLines(record), variables.after, 50),
        },
      };
    return {
      order: {
        ...base,
        name: record.name,
        cancelledAt: record.cancelledAt,
        displayFinancialStatus: record.finance ?? "PAID",
        lineItems: slice(orderLines(record), null, 50),
        fulfillmentOrders: groups(null),
      },
    };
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
      assert.match(
        name,
        /^FulfillmentState(Basic|Page|PageBasic|Lines|OrderLines)?$/,
      );
      reads.push(name);
      const at = faults.findIndex(
        (fault) => fault.read && (!fault.name || fault.name === name),
      );
      if (at >= 0) {
        const [fault] = faults.splice(at, 1);
        if (fault.read === "down") return new Response("", { status: 500 });
        if (fault.read === "denied") return errors("ACCESS_DENIED");
        // Something else changes the order between two pages of one read.
        if (fault.read === "change") fault.change();
      }
      if (faults.noLocation && /^FulfillmentState(Page)?$/.test(name))
        return errors("ACCESS_DENIED");
      return Response.json({ data: read(name, variables) });
    }
    sent.push(name);
    calls.push({ name, variables });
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
    // Something else changes the order between our read and this write.
    if (fault?.write === "change") fault.change(variables);
    const data = apply(name, variables);
    if (fault?.write === "lost") throw new TypeError("fetch failed");
    return Response.json({ data });
  }
  return {
    orders,
    sent,
    calls,
    reads,
    faults,
    fulfillments,
    options,
    fetch,
    order,
    group,
    line,
  };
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
                : "read_inventory,read_products,read_purchase_options,read_orders," +
                  (sessionToken === "reporter"
                    ? "read_merchant_managed_fulfillment_orders"
                    : "write_merchant_managed_fulfillment_orders"),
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
      "fulfillmentMoney",
      "fulfillmentCancel",
      "fulfillmentRefund",
    ])
      await admin({ action, order: "1", job: "a".repeat(16) }).expect(400);
    const load = await admin({ action: "load" });
    assert.equal(load.body.features?.fulfillment, undefined);
    assert.deepEqual(store.sent, []);
    // Tables exist either way, so switching the flag never meets a gap.
    assert.equal(d.one("select count(*) n from fulfillment_jobs").n, 0);
  }
});

test("staff with read-only orders cannot queue or resume a fulfillment write", async (t) => {
  const { admin, start, d, store } = fixture(t);
  const readOnly = (body) => admin(body, "reporter");
  await readOnly({
    action: "fulfillmentStart",
    request: "k".repeat(20),
    kind: "release",
    orders: ["1"],
  }).expect(403, { error: "staff_access" });
  assert.equal(d.one("select count(*) n from fulfillment_jobs").n, 0);
  const { body } = await start("release", [1]).expect(200);
  await readOnly({ action: "fulfillmentRun", job: body.job }).expect(403, {
    error: "staff_access",
  });
  assert.deepEqual(store.sent, []);
  const { body: loaded } = await readOnly({ action: "load" }).expect(200);
  assert.equal(loaded.features.fulfillment.canAct, false);
  assert.deepEqual(loaded.features.fulfillment.jobs, []);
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
  // This session can fulfill orders but cannot cancel or refund.
  assert.deepEqual(load.body.features.fulfillment, {
    canAct: true,
    canFulfill: true,
    money: { enabled: false, canAct: false },
    jobs: [],
  });
  // Staff without order access see no jobs and no controls.
  const viewer = await admin({ action: "load" }, "viewer").expect(200);
  assert.deepEqual(viewer.body.features.fulfillment, {
    canAct: false,
    jobs: [],
  });
});

test("every reason the engine can report is explained in three languages", () => {
  const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
  const source =
    readFileSync(new URL("engine.js", import.meta.url), "utf8") +
    readFileSync(new URL("index.js", import.meta.url), "utf8");
  const reasons = new Set([
    ...[...source.matchAll(/refuse: "([a-z_]+)"/g)].map((match) => match[1]),
    ...[...source.matchAll(/reason: "([a-z_]+)"/g)].map((match) => match[1]),
    ...[
      ...source.matchAll(
        /"(?:refused|failed|review|uncertain)",\s*"([a-z_]+)"/g,
      ),
    ].map((match) => match[1]),
    "not_visible",
    "nothing_to_do",
    "changed_meanwhile",
    "hold_limit",
    "shopify_refused",
    "awaiting_confirmation",
    "unconfirmed_write",
    "throttled",
    "shopify_unavailable",
    "scope",
    "opened_not_held",
    "hold_removed_scheduled",
  ]);
  for (const expected of [
    "held_together",
    "date_passed",
    "changed_meanwhile",
    "hold_limit",
    "not_applied",
    "check_in_shopify",
    "awaiting_confirmation",
    "unconfirmed_write",
    "too_large",
    "mixed_fulfillment_order",
  ])
    assert.ok(reasons.has(expected), expected);
  for (const reason of reasons)
    assert.equal(
      html.split("r_" + reason + ":").length - 1,
      3,
      "r_" + reason + " in en, fr and es",
    );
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
        fulfill: "ok",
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
  // More fulfillment orders than are read page by page (48).
  store.order(
    6,
    Array.from({ length: 49 }, () =>
      store.group("OPEN", [store.line(10, 1), store.line(20, 1, false)]),
    ),
  );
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
    canOpen: true,
    actions: new Set(["MARK_AS_OPEN"]),
    holds: [],
    selected: [{ id: "a", remainingQuantity: 1, lineItem: { id: "L11" } }],
    others: [{ id: "b", remainingQuantity: 1, lineItem: { id: "L22" } }],
    thirdParty: false,
    ...extra,
  });
  const held = {
    status: "ON_HOLD",
    holds: [{ id: "H1", handle: "prestockit-a", heldByRequestingApp: true }],
  };
  // On hold together with lines outside the selection: neither released
  // (that would free the other lines) nor split (the reference does not say
  // which part keeps the hold), whatever Shopify lists as supported.
  for (const kind of ["release", "split"])
    assert.deepEqual(
      decide(
        { kind },
        fo({ ...held, actions: new Set(["RELEASE_HOLD", "SPLIT", "HOLD"]) }),
      ),
      { refuse: "held_together" },
    );
  for (const [job, group] of [
    [{ kind: "reschedule", fulfill_at: noon(later) }, fo()],
    [{ kind: "release" }, fo()],
    [{ kind: "hold" }, fo()],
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

test("a separate open shipment blocks implicit opening on hold and release", async (t) => {
  const { perform, admin, store } = fixture(t);
  const group = () =>
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: soon + "T12:00:00Z",
    });
  // ThemeLizard #1011: Shopify merged a ready-to-ship line into the
  // scheduled group on Open. A later partial hold changed the regular date.
  const regular = store.group("OPEN", [store.line(20, 1, false)], {
    fulfillAt: "2026-12-26T19:00:00Z",
  });
  const mixed = store.order(1, [group(), regular]);
  const before = structuredClone(regular);
  assert.deepEqual(outcome(await perform("reschedule", [1], { date: later })), [
    "done",
  ]);
  const inspect = await admin({ action: "fulfillmentOrder", order: "1" });
  assert.equal(inspect.body.groups[0].can.hold, "open_merge_risk");
  assert.equal(inspect.body.groups[0].can.release, "open_merge_risk");
  // Another preorder outside the batch is also unrelated. Filtering it
  // out before checking the order could make it look safe to open.
  store.order(2, [group(), store.group("OPEN", [store.line(11, 1)])]);
  store.order(3, [
    group(),
    store.group("OPEN", [store.line(20, 1, false)], { visible: false }),
  ]);
  store.order(4, [group(), store.group("UNKNOWN", [store.line(20, 1, false)])]);
  for (const kind of ["hold", "release"])
    assert.deepEqual(
      outcome(await perform(kind, [1, 2, 3, 4], { variant: "10" })),
      Array(4).fill("refused:open_merge_risk"),
    );
  assert.deepEqual(store.sent, ["FulfillmentReschedule"]);
  assert.deepEqual(regular, before);
  assert.equal(mixed.groups[0].status, "SCHEDULED");
  assert.equal(Date.parse(mixed.groups[0].fulfillAt), noon(later));
});

test("direct hold and release stay available but a resumed mixed preorder stays scheduled, including after a lost response", async (t) => {
  const { perform, start, runJob, work, store } = fixture(t);
  for (const id of [1, 2]) {
    const preorder = store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: soon + "T12:00:00Z",
      actions: ["HOLD", "MARK_AS_OPEN"],
      resume: "SCHEDULED",
    });
    const regular = store.group("OPEN", [store.line(20, 1, false)]);
    const before = structuredClone(regular);
    store.order(id, [preorder, regular]);
    store.sent.length = 0;
    assert.deepEqual(outcome(await perform("hold", [id])), ["done"]);
    delete preorder.actions;
    if (id === 2)
      store.faults.push({ write: "lost", name: "FulfillmentReleaseHold" });
    const begun = await start("release", [id]).expect(200);
    let report = (await runJob(begun.body.job)).body;
    if (id === 2) {
      assert.deepEqual(outcome(report), ["uncertain:awaiting_confirmation"]);
      await work();
      report = (await runJob(begun.body.job)).body;
    }
    assert.deepEqual(outcome(report), ["done:hold_removed_scheduled"]);
    assert.equal(report.results[0].applied, 1);
    assert.equal(preorder.holds.length, 0);
    assert.equal(preorder.status, "SCHEDULED");
    assert.deepEqual(outcome(await perform("release", [id])), [
      "refused:open_merge_risk",
    ]);
    assert.deepEqual(store.sent, ["FulfillmentHold", "FulfillmentReleaseHold"]);
    assert.deepEqual(regular, before);
  }
});

test("a retry checks for new open siblings and never follows a raced merge with a hold", async (t) => {
  const { start, runJob, work, store } = fixture(t);
  const make = (id) =>
    store.order(id, [
      store.group("SCHEDULED", [store.line(10, 1)], { fulfillAt: soon }),
    ]);
  const first = make(1);
  store.faults.push({ name: "FulfillmentOpen", write: "throttled" });
  const a = (await start("hold", [1])).body.job;
  assert.equal((await runJob(a)).body.stalled, "throttled");
  first.groups.push(store.group("OPEN", [store.line(20, 1, false)]));
  assert.deepEqual(outcome((await runJob(a)).body), [
    "refused:open_merge_risk",
  ]);
  assert.equal(first.groups[0].status, "SCHEDULED");

  // If a concurrent change happens after the safety read, Shopify can
  // already have pulled the regular line into this group on Open.
  const second = make(2);
  store.faults.push({
    name: "FulfillmentOpen",
    write: "change",
    change() {
      second.groups[0].lines.push(store.line(20, 1, false));
    },
  });
  const b = (await start("hold", [2])).body.job;
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(outcome((await runJob(b)).body), [
      "uncertain:awaiting_confirmation",
    ]);
    await work();
  }
  assert.deepEqual(store.sent, ["FulfillmentOpen", "FulfillmentOpen"]);
  assert.equal(second.groups[0].holds.length, 0);
});

test("an implicit open needs complete evidence for every outstanding unit", () => {
  const page = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
  const line = {
    id: "L",
    variant: { id: "V" },
    sellingPlan: { sellingPlanId: plan },
  };
  const base = {
    lineItems: page({ ...line, currentQuantity: 1, unfulfilledQuantity: 1 }),
    fulfillmentOrders: page({
      id: "fo",
      status: "SCHEDULED",
      fulfillAt: soon,
      supportedActions: [{ action: "MARK_AS_OPEN" }],
      fulfillmentHolds: [],
      lineItems: page({ id: "fo-line", lineItem: line, remainingQuantity: 1 }),
    }),
  };
  const group = (o) => relevant(o, new Set([plan]), {})[0];
  for (const kind of ["hold", "release"]) {
    assert.equal(decide({ kind }, group(base)).op, "open");
    for (const corrupt of [
      (o) => delete o.lineItems,
      (o) => delete o.lineItems.pageInfo,
      (o) => (o.lineItems.pageInfo.hasNextPage = true),
      (o) => (o.fulfillmentOrders.pageInfo.hasNextPage = true),
      (o) => delete o.fulfillmentOrders.nodes[0].lineItems.pageInfo,
      (o) => delete o.lineItems.nodes[0].unfulfilledQuantity,
      (o) => (o.lineItems.nodes[0].unfulfilledQuantity = 2),
      (o) => o.lineItems.nodes.push({ ...o.lineItems.nodes[0], id: "hidden" }),
      (o) =>
        o.fulfillmentOrders.nodes.push({
          id: "other",
          status: "OPEN",
          lineItems: page(),
        }),
    ]) {
      const o = structuredClone(base);
      corrupt(o);
      assert.deepEqual(decide({ kind }, group(o)), {
        refuse: "open_merge_risk",
      });
    }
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
          handle: "prestockit-x",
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
        "insert into fulfillment_jobs values(?,?,?,?,?,?,?,?,?,?,?,?)",
        ...[shop, "j".repeat(16), "release", null, null, null, "x", 2],
        ...[Date.now(), Date.now(), 0, null],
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
      "insert into fulfillment_jobs values(?,?,?,?,?,?,?,?,?,?,?,?)",
      ...[shop, "r".repeat(16), "hold", null, null, null, "x", 0],
      ...[Date.now(), Date.now() - 29 * day, 0, null],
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
  assert.equal(verify("open", record, order()), null);
  assert.equal(
    verify("open", record, order(node("A", { status: "CLOSED" }))),
    null,
  );
  // A replacement ID is safe only if the selected lines are open alone.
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
    verify("releaseHold", record, order(node("A", { fulfillmentHolds: null }))),
    null,
  );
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
  // The same handle on a fulfillment order without the recorded lines, on a
  // finished one, or placed by another app, proves nothing.
  for (const other of [
    node("B", {
      fulfillmentHolds: [{ handle: "h" }],
      lineItems: { nodes: [{ remainingQuantity: 1, lineItem: { id: "L2" } }] },
    }),
    node("A", { status: "CLOSED", fulfillmentHolds: [{ handle: "h" }] }),
    node("A", {
      fulfillmentHolds: [{ handle: "h", heldByRequestingApp: false }],
    }),
  ])
    assert.equal(verify("hold", record, order(other)), false);
  // A fulfillment order whose lines were not all read proves nothing.
  assert.equal(
    verify(
      "split",
      record,
      order(
        node("A", {
          lineItems: {
            pageInfo: { hasNextPage: true },
            nodes: [{ remainingQuantity: 1, lineItem: { id: "L1" } }],
          },
        }),
      ),
    ),
    null,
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
        { id: "H1", handle: "prestockit-a", heldByRequestingApp: true },
        { id: "H2", handle: "prestockit-b", heldByRequestingApp: false },
        // This app's, but not placed by this feature.
        { id: "H3", handle: "balance-due", heldByRequestingApp: true },
        { id: "H4", handle: null, heldByRequestingApp: true },
      ],
      selected: [],
      others: [],
      thirdParty: false,
    },
  );
  assert.deepEqual(plan.variables, { id: "A", holds: ["H1"] });
});

test("every request has the shape of the 2026-10 Admin GraphQL reference", () => {
  // fulfillmentOrderOpen(id:) returns plain UserError: no code field.
  assert.match(
    queries.open,
    /fulfillmentOrderOpen\(id:\$id\)\{fulfillmentOrder\{id status\} userErrors\{field message\}\}/,
  );
  // The other payloads have their own typed errors with a code.
  for (const [name, call] of [
    ["hold", "fulfillmentOrderHold(id:$id,fulfillmentHold:$hold)"],
    ["releaseHold", "fulfillmentOrderReleaseHold(id:$id,holdIds:$holds)"],
    ["split", "fulfillmentOrderSplit(fulfillmentOrderSplits:$splits)"],
    ["reschedule", "fulfillmentOrderReschedule(id:$id,fulfillAt:$at)"],
  ]) {
    assert.ok(queries[name].includes(call), name);
    assert.ok(queries[name].includes("userErrors{field message code}"), name);
  }
  assert.match(queries.hold, /\$hold:FulfillmentOrderHoldInput!/);
  assert.match(
    queries.hold,
    /fulfillmentHold\{id handle\} fulfillmentOrder\{id status\} remainingFulfillmentOrder\{id\}/,
  );
  assert.match(queries.split, /\$splits:\[FulfillmentOrderSplitInput!\]!/);
  assert.match(
    queries.split,
    /fulfillmentOrderSplits\{fulfillmentOrder\{id\} remainingFulfillmentOrder\{id\} replacementFulfillmentOrder\{id\}\}/,
  );
  assert.match(queries.reschedule, /\$at:DateTime!/);
  // Shopify releases every hold when holdIds is missing, so here it is a
  // required variable and a plan without IDs never leaves the process.
  assert.match(queries.releaseHold, /\$holds:\[ID!\]!/);
  for (const holds of [undefined, null, [], [null], [""]])
    assert.equal(
      unsafe({ op: "releaseHold", variables: { id: "A", holds } }),
      true,
    );
  assert.equal(
    unsafe({ op: "releaseHold", variables: { id: "A", holds: ["H"] } }),
    false,
  );
  for (const fulfillmentOrderLineItems of [[], [{ id: "a", quantity: 0 }]])
    assert.equal(
      unsafe({
        op: "split",
        variables: {
          splits: [{ fulfillmentOrderId: "A", fulfillmentOrderLineItems }],
        },
      }),
      true,
    );
  assert.equal(
    unsafe({ op: "hold", variables: { hold: { handle: "" } } }),
    true,
  );
  // The hold input: a documented reason, no merchant notification, a
  // handle of at most 64 characters with this feature's prefix.
  const group = {
    id: "A",
    status: "OPEN",
    at: null,
    actions: new Set(["HOLD"]),
    holds: [],
    selected: [{ id: "a", remainingQuantity: 2, lineItem: { id: "L1" } }],
    others: [],
    thirdParty: false,
  };
  const plan = decide({ kind: "hold", id: "j".repeat(64) }, group);
  assert.deepEqual(Object.keys(plan.variables.hold).sort(), [
    "handle",
    "notifyMerchant",
    "reason",
    "reasonNotes",
  ]);
  assert.equal(plan.variables.hold.reason, "INVENTORY_OUT_OF_STOCK");
  assert.equal(plan.variables.hold.notifyMerchant, false);
  assert.ok(plan.variables.hold.handle.startsWith(holdPrefix));
  assert.ok(plan.variables.hold.handle.length <= 64);
  // The same intent has the same handle, another job another one.
  assert.equal(
    decide({ kind: "hold", id: "j".repeat(64) }, group).variables.hold.handle,
    plan.variables.hold.handle,
  );
  assert.notEqual(
    decide({ kind: "hold", id: "k".repeat(64) }, group).variables.hold.handle,
    plan.variables.hold.handle,
  );
  assert.equal(ownHolds([{ heldByRequestingApp: true, handle: "" }]).length, 0);
});

test("large orders are read page by page, and a read that changed midway is not used", async (t) => {
  const { perform, start, runJob, admin, store } = fixture(t);
  // Ten fulfillment orders (pages of 8). One of them has 45 lines (first
  // page 20): preorder units on every page, in-stock units between them.
  const big = store.group(
    "OPEN",
    Array.from({ length: 45 }, (_, at) => store.line(10, 1, at % 3 === 0)),
  );
  const wide = store.order(1, [
    ...Array.from({ length: 9 }, () =>
      store.group("SCHEDULED", [store.line(10, 1)], {
        fulfillAt: soon + "T12:00:00Z",
      }),
    ),
    big,
  ]);
  const inspect = await admin({ action: "fulfillmentOrder", order: "1" });
  assert.equal(inspect.body.complete, true);
  assert.equal(inspect.body.groups.length, 10);
  assert.deepEqual(
    [inspect.body.groups[9].preorderUnits, inspect.body.groups[9].otherUnits],
    [15, 30],
  );
  assert.ok(store.reads.includes("FulfillmentStatePage"));
  assert.ok(store.reads.includes("FulfillmentStateLines"));
  // The open group on the second page blocks an implicit open on page one.
  assert.ok(
    inspect.body.groups
      .slice(0, 9)
      .every((fo) => fo.can.hold === "open_merge_risk"),
  );
  // When Shopify permits a direct hold, all ten can still be held. Every
  // preorder unit of the large fulfillment order is named, so the 30
  // in-stock units are left ready to ship.
  for (const fo of wide.groups.slice(0, 9))
    fo.actions = ["HOLD", "MARK_AS_OPEN"];
  assert.deepEqual(outcome(await perform("hold", [1])), ["done"]);
  const holdCalls = store.calls.filter(
    (call) => call.name === "FulfillmentHold",
  );
  assert.equal(
    holdCalls.find((call) => call.variables.id === big.id).variables.hold
      .fulfillmentOrderLineItems.length,
    15,
  );
  assert.equal(big.status, "ON_HOLD");
  assert.equal(big.lines.length, 15);
  assert.ok(big.lines.every((item) => item.lineItem.sellingPlan));
  const rest = wide.groups.at(-1);
  assert.deepEqual(
    [rest.status, rest.lines.length, rest.holds.length],
    ["OPEN", 30, 0],
  );
  assert.equal(wide.groups.filter((fo) => fo.status === "ON_HOLD").length, 10);
  assert.ok(!store.sent.includes("FulfillmentOpen"));
  for (const fo of wide.groups.slice(0, 9)) delete fo.actions;
  // Release finds all ten again and nothing is sent twice.
  store.sent.length = 0;
  assert.deepEqual(outcome(await perform("release", [1])), ["done"]);
  assert.deepEqual(store.sent, Array(10).fill("FulfillmentReleaseHold"));
  assert.deepEqual(outcome(await perform("release", [1])), ["already"]);
  // An order with more lines than one page: the hidden-item check sees all.
  store.order(2, [
    store.group(
      "OPEN",
      Array.from({ length: 60 }, () => store.line(20, 1, false)),
    ),
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: later,
      visible: false,
    }),
  ]);
  assert.deepEqual(outcome(await perform("release", [2])), [
    "refused:not_visible",
  ]);
  assert.ok(store.reads.includes("FulfillmentStateOrderLines"));
  // Beyond the limits nothing is decided.
  store.order(3, [
    store.group(
      "OPEN",
      Array.from({ length: 20 + 50 * limits.groupLinePages + 1 }, (_, at) =>
        store.line(10, 1, at === 0),
      ),
    ),
  ]);
  store.sent.length = 0;
  assert.deepEqual(outcome(await perform("hold", [3])), ["refused:too_large"]);
  assert.equal(
    (await admin({ action: "fulfillmentOrder", order: "3" })).body.complete,
    false,
  );
  // Another actor changes the order between two pages. Once: the whole
  // read is repeated. Every time: the order waits, nothing is sent.
  const four = store.order(
    4,
    Array.from({ length: 9 }, () => store.group("OPEN", [store.line(10, 1)])),
  );
  const bump = () => {
    four.updatedAt = new Date(Date.parse(four.updatedAt) + 5000).toISOString();
  };
  for (const name of ["FulfillmentStatePage", "FulfillmentStatePage"])
    store.faults.push({ read: "change", name, change: bump });
  const begun = await start("hold", [4]).expect(200);
  let report = (await runJob(begun.body.job)).body;
  assert.equal(report.stalled, "shopify_unavailable");
  assert.deepEqual(outcome(report), ["planned"]);
  assert.deepEqual(store.sent, []);
  store.faults.push({
    read: "change",
    name: "FulfillmentStatePage",
    change: bump,
  });
  report = (await runJob(begun.body.job)).body;
  assert.deepEqual(outcome(report), ["done"]);
  assert.deepEqual(store.sent, Array(9).fill("FulfillmentHold"));
  // A line that moves between two pages of one fulfillment order.
  const five = store.order(5, [
    store.group(
      "OPEN",
      Array.from({ length: 30 }, () => store.line(10, 1)),
    ),
  ]);
  store.sent.length = 0;
  for (let n = 0; n < 2; n++)
    store.faults.push({
      read: "change",
      name: "FulfillmentStateLines",
      change() {
        five.groups[0].updatedAt = new Date(
          Date.parse(five.groups[0].updatedAt) + 5000,
        ).toISOString();
      },
    });
  const last = await start("hold", [5]).expect(200);
  report = (await runJob(last.body.job)).body;
  assert.equal(report.stalled, "shopify_unavailable");
  assert.deepEqual(store.sent, []);
});

test("a split is sent once whatever is lost, and a job resumes after a crash at every step", async (t) => {
  const { start, runJob, perform, work, store, d } = fixture(t);
  const mixed = (id) =>
    store.order(id, [
      store.group("SCHEDULED", [store.line(11, 3), store.line(22, 2)], {
        fulfillAt: soon + "T12:00:00Z",
        actions: ["MARK_AS_OPEN", "SPLIT"],
      }),
    ]);
  const shape = (record) =>
    record.groups.map((fo) => [
      fo.lines
        .map(
          (item) =>
            tailOf(item.lineItem.variant.id) + "x" + item.remainingQuantity,
        )
        .join("+"),
      fo.status,
      Date.parse(fo.fulfillAt),
    ]);
  const job = (ids) =>
    start("reschedule", ids, { date: later, variant: "11", release: soon });
  const moved = [
    ["22x2", "SCHEDULED", noon(soon)],
    ["11x3", "SCHEDULED", noon(later)],
  ];
  // 1. The split is applied but its response is lost.
  const one = mixed(1);
  store.faults.push({ write: "lost", name: "FulfillmentSplit" });
  let begun = await job([1]).expect(200);
  let report = (await runJob(begun.body.job)).body;
  assert.deepEqual(outcome(report), ["uncertain:awaiting_confirmation"]);
  assert.deepEqual(store.sent, ["FulfillmentSplit"]);
  // Continuing proves the split by reading and goes on to the reschedule.
  report = (await runJob(begun.body.job)).body;
  assert.deepEqual(outcome(report), ["done"]);
  assert.deepEqual(store.sent, ["FulfillmentSplit", "FulfillmentReschedule"]);
  assert.deepEqual(shape(one), moved);
  // 2. The split never reaches Shopify. It is not sent again by this job,
  // by the worker, or by another job, until a read can count as proof.
  const two = mixed(2);
  store.sent.length = 0;
  store.faults.push({ write: "drop", name: "FulfillmentSplit" });
  begun = await job([2]).expect(200);
  for (let pass = 0; pass < 3; pass++) {
    report = (await runJob(begun.body.job)).body;
    await work();
  }
  assert.deepEqual(outcome(report), ["uncertain:awaiting_confirmation"]);
  assert.deepEqual(outcome(await perform("split", [2])), [
    "refused:unconfirmed_write",
  ]);
  assert.deepEqual(store.sent, ["FulfillmentSplit"]);
  d.run(
    "update fulfillment_writes set created=created-? where state='uncertain'",
    settleWindow + 1000,
  );
  await work();
  report = (await runJob(begun.body.job)).body;
  assert.deepEqual(outcome(report), ["failed:not_applied"]);
  assert.deepEqual(shape(two), [["11x3+22x2", "SCHEDULED", noon(soon)]]);
  assert.deepEqual(store.sent, ["FulfillmentSplit"]);
  // A deliberate new job then does both steps, once each.
  assert.deepEqual(
    outcome(
      await perform("reschedule", [2], {
        date: later,
        variant: "11",
        release: soon,
      }),
    ),
    ["done"],
  );
  assert.deepEqual(shape(two), moved);
  assert.deepEqual(store.sent, [
    "FulfillmentSplit",
    "FulfillmentSplit",
    "FulfillmentReschedule",
  ]);
  // 3. The process dies right after sending: the write is still recorded
  // as "sending" and the order as waiting. Applied or not, the next run
  // reads first and does not send that step again.
  const crash = () => {
    d.run(
      "update fulfillment_writes set state='sending' where state='uncertain'",
    );
    d.run("update fulfillment_targets set state='planned',reason=null");
  };
  for (const [id, fault, name, after, sentAfter] of [
    // Split applied, then crash: resume goes straight to the reschedule.
    [3, "lost", "FulfillmentSplit", ["done"], ["FulfillmentReschedule"]],
    // Split not applied, then crash: resume waits, sends nothing.
    [4, "drop", "FulfillmentSplit", ["uncertain:awaiting_confirmation"], []],
    // Reschedule applied, then crash: resume finds it done.
    [5, "lost", "FulfillmentReschedule", ["done"], []],
    // Reschedule not applied, then crash: resume waits, sends nothing.
    [
      6,
      "drop",
      "FulfillmentReschedule",
      ["uncertain:awaiting_confirmation"],
      [],
    ],
  ]) {
    d.run("delete from fulfillment_jobs");
    const record = mixed(id);
    store.faults.push({ write: fault, name });
    begun = await job([id]).expect(200);
    await runJob(begun.body.job);
    crash();
    store.sent.length = 0;
    for (let pass = 0; pass < 3; pass++) {
      report = (await runJob(begun.body.job)).body;
      await work();
    }
    assert.deepEqual(outcome(report), after, "order " + id);
    assert.deepEqual(store.sent, sentAfter, "order " + id);
    // Units are never duplicated or lost by a repeat.
    assert.equal(
      record.groups
        .flatMap((fo) => fo.lines)
        .reduce((sum, item) => sum + item.remainingQuantity, 0),
      5,
    );
    assert.ok(record.groups.length <= 2);
  }
  // 4. The process dies after a step was confirmed, before the order's
  // result was stored: the next run decides from a fresh read.
  d.run("delete from fulfillment_jobs");
  const seven = mixed(7);
  begun = await job([7]).expect(200);
  await runJob(begun.body.job);
  assert.deepEqual(shape(seven), moved);
  d.run("update fulfillment_targets set state='planned',reason=null,applied=0");
  store.sent.length = 0;
  report = (await runJob(begun.body.job)).body;
  assert.equal(report.finished, true);
  assert.deepEqual(store.sent, []);
});

test("release only ever removes the hold this feature placed", async (t) => {
  const { perform, start, runJob, work, store } = fixture(t);
  const foreign = (id, handle, own = false) => ({
    id: "gid://shopify/FulfillmentHold/" + id,
    handle,
    heldByRequestingApp: own,
  });
  // 1: held by this feature and, later, also by the merchant and by
  // another part of this app.
  const one = store.order(1, [store.group("OPEN", [store.line(10, 1)])]);
  // 2: only held by others. 3: by this app, but not by this feature.
  const two = store.order(2, [
    store.group("ON_HOLD", [store.line(10, 1)], {
      holds: [foreign(21, "prestockit-looks-like-ours")],
    }),
  ]);
  const three = store.order(3, [
    store.group("ON_HOLD", [store.line(10, 1)], {
      holds: [foreign(31, "balance-due", true), foreign(32, "", true)],
    }),
  ]);
  assert.deepEqual(outcome(await perform("hold", [1])), ["done"]);
  one.groups[0].holds.push(foreign(11, "fraud"), foreign(12, "other", true));
  const mine = one.groups[0].holds[0].id;
  // The response to the release is lost. It is proven by reading.
  store.sent.length = 0;
  store.faults.push({ write: "lost", name: "FulfillmentReleaseHold" });
  const begun = await start("release", [1, 2, 3]).expect(200);
  let report;
  for (let pass = 0; pass < 4; pass++) {
    report = (await runJob(begun.body.job)).body;
    await work();
  }
  assert.deepEqual(outcome(report), [
    "done:held_by_other",
    "refused:held_by_other",
    "refused:held_by_other",
  ]);
  assert.deepEqual(store.sent, ["FulfillmentReleaseHold"]);
  const releases = store.calls.filter(
    (call) => call.name === "FulfillmentReleaseHold",
  );
  assert.deepEqual(
    releases.map((call) => call.variables),
    [{ id: one.groups[0].id, holds: [mine] }],
  );
  // Every other hold is still in place and the orders are still on hold.
  assert.deepEqual(
    one.groups[0].holds.map((hold) => hold.handle),
    ["fraud", "other"],
  );
  for (const record of [one, two, three])
    assert.equal(record.groups[0].status, "ON_HOLD");
  assert.equal(two.groups[0].holds.length, 1);
  assert.equal(three.groups[0].holds.length, 2);
  // No other kind of job releases or opens a held order.
  store.sent.length = 0;
  assert.deepEqual(outcome(await perform("split", [1, 2, 3])), [
    "already",
    "already",
    "already",
  ]);
  assert.deepEqual(
    outcome(await perform("reschedule", [1, 2, 3], { date: later })),
    Array(3).fill("refused:not_scheduled"),
  );
  // Holding an order someone else holds adds this feature's hold beside
  // theirs (Shopify allows several holds since 2025-01).
  assert.deepEqual(outcome(await perform("hold", [2])), ["done"]);
  assert.deepEqual(store.sent, ["FulfillmentHold"]);
  assert.equal(two.groups[0].holds.length, 2);
  assert.deepEqual(outcome(await perform("release", [2])), [
    "done:held_by_other",
  ]);
  assert.deepEqual(
    two.groups[0].holds.map((hold) => hold.handle),
    ["prestockit-looks-like-ours"],
  );
  assert.equal(two.groups[0].status, "ON_HOLD");
  // If Shopify puts a released fulfillment order back on its schedule, the
  // release job opens it as its next recorded step.
  const four = store.order(4, [
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: later + "T12:00:00Z",
      actions: ["MARK_AS_OPEN", "HOLD"],
      resume: "SCHEDULED",
    }),
  ]);
  store.sent.length = 0;
  assert.deepEqual(outcome(await perform("hold", [4])), ["done"]);
  delete four.groups[0].actions;
  assert.deepEqual(outcome(await perform("release", [4])), ["done"]);
  assert.deepEqual(store.sent, [
    "FulfillmentHold",
    "FulfillmentReleaseHold",
    "FulfillmentOpen",
  ]);
  assert.equal(four.groups[0].status, "OPEN");
  // Not one release without hold IDs was ever sent.
  for (const call of store.calls)
    if (call.name === "FulfillmentReleaseHold")
      assert.ok(call.variables.holds.length > 0);
});

test("two tabs or two staff members driving the same work change each order once", async (t) => {
  const { admin, runJob, store } = fixture(t);
  const ids = [1, 2, 3, 4, 5, 6, 7];
  for (const id of ids)
    store.order(id, [
      store.group("OPEN", [store.line(10, 1), store.line(20, 1, false)]),
    ]);
  const body = (request) => ({
    action: "fulfillmentStart",
    request,
    kind: "hold",
    orders: ids.map(String),
  });
  // A double click: the same request key twice, at the same time.
  const key = "double-click-key-0001";
  const begun = await Promise.all([admin(body(key)), admin(body(key))]);
  assert.deepEqual(
    begun.map((response) => [response.status, response.body.job]),
    [
      [200, key],
      [200, key],
    ],
  );
  // A second tab submits the same selection under its own key.
  const other = "second-tab-key-00002";
  assert.equal((await admin(body(other))).body.job, other);
  // Both jobs are driven at once, several requests each.
  let reports;
  for (let round = 0; round < 6; round++)
    reports = await Promise.all(
      [key, key, other, key, other].map(
        async (job) => (await runJob(job)).body,
      ),
    );
  assert.ok(reports.every((report) => report.finished));
  assert.deepEqual(store.sent, Array(ids.length).fill("FulfillmentHold"));
  for (const id of ids) {
    const groups = store.orders.get("gid://shopify/Order/" + id).groups;
    assert.equal(groups.length, 2);
    assert.equal(groups.filter((fo) => fo.holds.length === 1).length, 1);
  }
  const states = reports
    .slice(2, 4)
    .flatMap((report) => report.results.map((result) => result.state));
  assert.equal(states.filter((state) => state === "done").length, ids.length);
  assert.equal(
    states.filter((state) => state === "already").length,
    ids.length,
  );
});

test("an order that changed since the job was recorded is skipped with a reason", async (t) => {
  const { start, runJob, perform, store } = fixture(t);
  const ids = [1, 2, 3, 4, 5, 6, 7];
  const records = ids.map((id) =>
    store.order(id, [
      store.group("SCHEDULED", [store.line(10, 1)], {
        fulfillAt: soon + "T12:00:00Z",
      }),
    ]),
  );
  const begun = await start("release", ids).expect(200);
  // Before anyone runs the job:
  records[0].cancelledAt = "2026-01-01T00:00:00Z"; // cancelled
  Object.assign(records[1].groups[0], { status: "CLOSED" }); // fulfilled
  records[1].groups[0].lines[0].remainingQuantity = 0;
  records[2].groups[0].lines = []; // edited: the preorder line was removed
  // merged with in-stock items into another fulfillment order
  records[3].groups = [
    store.group(
      "SCHEDULED",
      [...records[3].groups[0].lines, store.line(20, 1, false)],
      { fulfillAt: soon + "T12:00:00Z" },
    ),
  ];
  records[4].groups[0].status = "OPEN"; // released by someone else
  Object.assign(records[5].groups[0], {
    status: "ON_HOLD", // held by the merchant
    holds: [
      {
        id: "gid://shopify/FulfillmentHold/1",
        handle: "",
        heldByRequestingApp: false,
      },
    ],
  });
  records[6].finance = "REFUNDED"; // refunded
  let report;
  do report = (await runJob(begun.body.job)).body;
  while (!report.finished);
  assert.deepEqual(outcome(report), [
    "refused:order_cancelled",
    "refused:nothing_to_do",
    "refused:nothing_to_do",
    "refused:mixed_fulfillment_order",
    "already",
    "refused:held_by_other",
    "refused:payment_pending",
  ]);
  assert.deepEqual(store.sent, []);
  // The fulfillment order is replaced between our read and our write:
  // Shopify refuses, the step is reported, and nothing is forced.
  const eight = store.order(8, [
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: soon + "T12:00:00Z",
    }),
  ]);
  store.faults.push({
    write: "change",
    change() {
      eight.groups = [
        store.group("SCHEDULED", eight.groups[0].lines, {
          fulfillAt: soon + "T12:00:00Z",
        }),
      ];
    },
  });
  assert.deepEqual(outcome(await perform("reschedule", [8], { date: later })), [
    "failed:changed_meanwhile",
  ]);
  assert.equal(Date.parse(eight.groups[0].fulfillAt), noon(soon));
  assert.deepEqual(store.sent, ["FulfillmentReschedule"]);
  // Held or opened by someone else in that same moment: also refused.
  const nine = store.order(9, [
    store.group("SCHEDULED", [store.line(10, 1)], { fulfillAt: later }),
  ]);
  store.faults.push({
    write: "change",
    change() {
      nine.groups[0].status = "ON_HOLD";
    },
  });
  assert.deepEqual(outcome(await perform("release", [9])), [
    "failed:shopify_refused",
  ]);
  assert.equal(nine.groups[0].status, "ON_HOLD");
});

test("nothing becomes ready to ship unless release was chosen", async (t) => {
  const { perform, start, runJob, store, d } = fixture(t);
  const snapshot = (fo) =>
    JSON.stringify([
      fo.status,
      fo.fulfillAt,
      fo.holds,
      fo.lines.map((item) => [item.lineItem.id, item.remainingQuantity]),
    ]);
  // Where Shopify offers a hold on a scheduled fulfillment order, hold,
  // split and reschedule never send an open.
  for (const [id, kind, rest] of [
    [1, "hold", {}],
    [2, "split", {}],
    [3, "reschedule", { date: later }],
  ]) {
    store.order(id, [
      store.group("SCHEDULED", [store.line(10, 1), store.line(20, 1, false)], {
        fulfillAt: soon + "T12:00:00Z",
        actions: ["MARK_AS_OPEN", "HOLD", "SPLIT"],
      }),
    ]);
    await perform(kind, [id], rest);
  }
  assert.ok(!store.sent.includes("FulfillmentOpen"));
  assert.ok(!store.sent.includes("FulfillmentReleaseHold"));
  for (const record of store.orders.values())
    for (const fo of record.groups) assert.notEqual(fo.status, "OPEN");
  // A partial hold leaves the other lines exactly as they were, whichever
  // part Shopify gives the new fulfillment order to.
  for (const holdMovesLines of [false, true]) {
    store.options.holdMovesLines = holdMovesLines;
    const id = holdMovesLines ? 11 : 10;
    const others = [store.line(20, 2, false), store.line(21, 1, false)];
    const record = store.order(id, [
      store.group("OPEN", [store.line(10, 2), ...others]),
    ]);
    const before = JSON.stringify(
      others.map((item) => [item.lineItem.id, item.remainingQuantity]),
    );
    assert.deepEqual(outcome(await perform("hold", [id])), ["done"]);
    const [held] = record.groups.filter((fo) => fo.holds.length);
    const [free] = record.groups.filter((fo) => !fo.holds.length);
    assert.equal(record.groups.length, 2);
    assert.deepEqual(
      held.lines.map((item) => tailOf(item.lineItem.variant.id)),
      ["10"],
    );
    assert.deepEqual(
      [free.status, free.fulfillAt, free.holds],
      ["OPEN", null, []],
    );
    assert.equal(
      JSON.stringify(
        free.lines.map((item) => [item.lineItem.id, item.remainingQuantity]),
      ),
      before,
    );
    // Releasing the held part does not touch the other part either.
    const untouched = snapshot(free);
    assert.deepEqual(outcome(await perform("release", [id])), ["done"]);
    assert.equal(snapshot(free), untouched);
  }
  store.options.holdMovesLines = false;
  // Two preorder variants held together in one fulfillment order: a
  // release of one variant would free both, so nothing is sent.
  const together = store.order(20, [
    store.group("OPEN", [store.line(11, 1), store.line(22, 1)]),
  ]);
  assert.deepEqual(outcome(await perform("hold", [20])), ["done"]);
  together.groups[0].actions = ["RELEASE_HOLD", "HOLD", "SPLIT"];
  const held = snapshot(together.groups[0]);
  store.sent.length = 0;
  assert.deepEqual(outcome(await perform("release", [20], { variant: "11" })), [
    "refused:held_together",
  ]);
  assert.deepEqual(outcome(await perform("split", [20], { variant: "11" })), [
    "refused:held_together",
  ]);
  assert.deepEqual(store.sent, []);
  assert.equal(snapshot(together.groups[0]), held);
  assert.equal(together.groups.length, 1);
  // The whole order selected: one release, of this feature's hold.
  assert.deepEqual(outcome(await perform("release", [20])), ["done"]);
  // A reschedule job continued after its date has passed changes nothing.
  const late = store.order(30, [
    store.group("SCHEDULED", [store.line(10, 1), store.line(20, 1, false)], {
      fulfillAt: soon + "T12:00:00Z",
      actions: ["MARK_AS_OPEN", "SPLIT"],
    }),
  ]);
  const before = snapshot(late.groups[0]);
  const begun = await start("reschedule", [30], { date: later }).expect(200);
  d.run("update fulfillment_jobs set fulfill_at=?", Date.now() - 1000);
  store.sent.length = 0;
  assert.deepEqual(outcome((await runJob(begun.body.job)).body), [
    "refused:date_passed",
  ]);
  assert.deepEqual(store.sent, []);
  assert.equal(snapshot(late.groups[0]), before);
});

test("a reschedule is sent once, survives a merge, and its notice is queued once", async (t) => {
  const { app, start, runJob, perform, work, store, d } = fixture(t);
  // Shopify may merge the rescheduled fulfillment order into another one
  // of the same date. The result is recognised by its order lines.
  store.options.merge = true;
  const record = store.order(1, [
    store.group("SCHEDULED", [store.line(10, 1)], {
      fulfillAt: soon + "T12:00:00Z",
    }),
    store.group("SCHEDULED", [store.line(11, 1)], {
      fulfillAt: later + "T12:00:00Z",
    }),
  ]);
  const original = record.groups[0].id;
  store.faults.push({ write: "lost" });
  const begun = await start("reschedule", [1], {
    date: later,
    variant: "10",
    release: soon,
  }).expect(200);
  let report;
  for (let pass = 0; pass < 4; pass++) {
    report = (await runJob(begun.body.job)).body;
    await work();
  }
  assert.deepEqual(outcome(report), ["done"]);
  assert.deepEqual(store.sent, ["FulfillmentReschedule"]);
  assert.equal(record.groups.length, 1);
  assert.notEqual(record.groups[0].id, original);
  assert.equal(record.groups[0].lines.length, 2);
  // The same batch again, or the same date again: nothing more is sent, so
  // Shopify has exactly one reschedule to announce.
  for (const rest of [
    { date: later, variant: "10", release: soon },
    { date: later },
  ])
    assert.deepEqual(outcome(await perform("reschedule", [1], rest)), [
      "already",
    ]);
  assert.equal(store.sent.length, 1);
  // Shopify delivers that one event more than once (retries, and once per
  // subscription). The delay notice is queued once.
  const deliver = (event) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", "fulfillment_orders/rescheduled")
      .set("X-Shopify-Event-Id", event)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", "signed")
      .send({
        fulfillment_order: {
          id: record.groups[0].id,
          status: "scheduled",
          fulfill_at: later + "T12:00:00Z",
        },
      });
  for (let n = 0; n < 3; n++) await deliver("event-reschedule-1").expect(200);
  assert.equal(d.one("select count(*) n from delays").n, 1);
});

test("Shopify's own duplicate-hold refusal counts as proof, and its limits are reported", async (t) => {
  const { perform, store } = fixture(t);
  // The hold is already there although our read did not show it (applied
  // by an earlier attempt of the same intent). Shopify refuses the
  // duplicate handle, and the read proves the hold exists.
  const one = store.order(1, [store.group("OPEN", [store.line(10, 1)])]);
  store.faults.push({
    write: "change",
    change(variables) {
      one.groups[0].holds.push({
        id: "gid://shopify/FulfillmentHold/77",
        handle: variables.hold.handle,
        heldByRequestingApp: true,
      });
      one.groups[0].status = "ON_HOLD";
    },
  });
  assert.deepEqual(outcome(await perform("hold", [1])), ["done"]);
  assert.equal(one.groups[0].holds.length, 1);
  assert.deepEqual(outcome(await perform("hold", [1])), ["already"]);
  assert.deepEqual(store.sent, ["FulfillmentHold"]);
  // Ten holds by this app already (none by this feature).
  store.order(2, [
    store.group("ON_HOLD", [store.line(10, 1)], {
      holds: Array.from({ length: 10 }, (_, at) => ({
        id: "gid://shopify/FulfillmentHold/" + (100 + at),
        handle: "other-" + at,
        heldByRequestingApp: true,
      })),
    }),
  ]);
  assert.deepEqual(outcome(await perform("hold", [2])), ["failed:hold_limit"]);
});

test("the panel drives a job with a stable request key, in three languages", async () => {
  const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
  for (const [language, title, changed, scheduled] of [
    ["en-US", "Preorder fulfillment", "Changed", "still scheduled"],
    ["fr-CA", "Traitement des précommandes", "Modifiée", "reste planifiée"],
    ["es-MX", "Preparación de preventas", "Modificado", "sigue programada"],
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
          reason: state === "done" ? "hold_removed_scheduled" : null,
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
    draw({ canAct: true, canFulfill: true, jobs: [] });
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
    assert.match(el("fulfillmentResults").textContent, new RegExp(scheduled));
    // An unfinished job from an earlier visit can be continued.
    draw({
      canAct: true,
      canFulfill: true,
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
    { canAct: true, canFulfill: true, jobs: [] },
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
      canFulfill: true,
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

// ---- Mark as fulfilled (parity row 34) ------------------------------------

test("mark as fulfilled ships only ready preorder lines, with tracking, once", async (t) => {
  const { perform, start, hook, store, d, v } = fixture(t);
  // Order 1: one open fulfillment order with a preorder line and an
  // in-stock line. Order 2: on hold. Order 3: still scheduled. Order 4:
  // ready but unpaid.
  const mixed = store.order(1, [
    store.group("OPEN", [store.line(10, 2), store.line(20, 1, false)]),
  ]);
  store.order(2, [store.group("ON_HOLD", [store.line(10, 1)])]);
  store.order(3, [
    store.group("SCHEDULED", [store.line(10, 1)], { fulfillAt: later }),
  ]);
  store.order(4, [store.group("OPEN", [store.line(10, 1)])], {
    finance: "PENDING",
  });
  const tracking = {
    number: "1Z999",
    company: "UPS",
    url: "https://track.example.test/1Z999",
  };
  const report = await perform("fulfill", [1], { notify: true, tracking });
  assert.deepEqual(outcome(report), ["done"]);
  assert.deepEqual(store.sent, ["FulfillmentCreate"]);
  const [call] = store.calls;
  const [fo] = mixed.groups;
  // The preorder line is named with its quantity. The in-stock line of the
  // same fulfillment order is not part of the request and stays to ship.
  assert.deepEqual(call.variables, {
    fulfillment: {
      lineItemsByFulfillmentOrder: [
        {
          fulfillmentOrderId: fo.id,
          fulfillmentOrderLineItems: [{ id: fo.lines[0].id, quantity: 2 }],
        },
      ],
      notifyCustomer: true,
      trackingInfo: tracking,
    },
  });
  assert.equal(fo.lines[0].remainingQuantity, 0);
  assert.equal(fo.lines[1].remainingQuantity, 1);
  assert.equal(fo.status, "OPEN");
  assert.deepEqual(store.fulfillments[0].trackingInfo, tracking);
  // The tracking details are sealed at rest and never in the clear.
  const stored = d.one("select notify,tracking from fulfillment_jobs");
  assert.equal(stored.notify, 1);
  assert.doesNotMatch(stored.tracking, /1Z999/);
  assert.deepEqual(v.open(shop, stored.tracking), tracking);
  assert.equal(
    d.one("select state from fulfillment_writes where op='fulfill'").state,
    "confirmed",
  );
  // Again: nothing is left to fulfill, and nothing is sent.
  const again = await perform("fulfill", [1], { notify: true });
  assert.deepEqual(outcome(again), ["refused:nothing_to_do"]);
  // Nothing is released or opened to make it fulfillable, and an unpaid
  // order is not shipped. No buyer notification unless it was asked for.
  const rest = await perform("fulfill", [2, 3, 4]);
  assert.deepEqual(outcome(rest), [
    "refused:on_hold",
    "refused:still_scheduled",
    "refused:payment_pending",
  ]);
  assert.deepEqual(store.sent, ["FulfillmentCreate"]);
  // Tracking belongs to one parcel, and to this kind of job only.
  await start("fulfill", [2, 3], { tracking }).expect(400);
  await start("release", [2], { notify: true }).expect(400);
  await start("hold", [2], { tracking }).expect(400);
  await start("fulfill", [2], {
    tracking: { number: "1", url: "javascript:alert(1)" },
  }).expect(400);
  await start("fulfill", [2], { tracking: { company: "UPS" } }).expect(400);
  // Redaction of the order removes its tracking details as well.
  await hook("customers/redact", {
    shop_domain: shop,
    customer: { id: 7, email: "buyer@example.test" },
    orders_to_redact: [1],
  }).expect(200);
  assert.deepEqual(
    d
      .all("select tracking from fulfillment_jobs where tracking is not null")
      .map((row) => row.tracking),
    [],
  );
});

test("mark as fulfilled defaults to no notification and handles every ready group", async (t) => {
  const { perform, store } = fixture(t);
  store.order(1, [
    store.group("OPEN", [store.line(10, 1)]),
    store.group("OPEN", [store.line(11, 3)]),
    store.group("OPEN", [store.line(20, 1, false)]),
  ]);
  const report = await perform("fulfill", [1]);
  assert.deepEqual(outcome(report), ["done"]);
  assert.deepEqual(store.sent, ["FulfillmentCreate", "FulfillmentCreate"]);
  for (const call of store.calls) {
    assert.equal(call.variables.fulfillment.notifyCustomer, false);
    assert.equal("trackingInfo" in call.variables.fulfillment, false);
  }
  const groups = store.orders.get("gid://shopify/Order/1").groups;
  assert.deepEqual(
    groups.map((fo) => fo.status),
    ["CLOSED", "CLOSED", "OPEN"],
  );
});

test("a fulfillment whose answer was lost is confirmed by reading and never sent twice", async (t) => {
  const { perform, runJob, start, store, d, work } = fixture(t);
  store.order(1, [store.group("OPEN", [store.line(10, 1)])]);
  store.order(2, [store.group("OPEN", [store.line(10, 1)])]);
  // Applied, answer lost.
  store.faults.push({ write: "lost", name: "FulfillmentCreate" });
  const begun = await start("fulfill", [1]).expect(200);
  let report = (await runJob(begun.body.job).expect(200)).body;
  // The read after the lost answer cannot be told from a normal one here:
  // the write stays unproven until a read shows it.
  assert.ok(
    ["uncertain:awaiting_confirmation", "done"].includes(outcome(report)[0]),
  );
  for (let pass = 0; pass < 3 && !report.finished; pass++)
    report = (await runJob(begun.body.job).expect(200)).body;
  assert.deepEqual(outcome(report), ["done"]);
  assert.deepEqual(store.sent, ["FulfillmentCreate"]);
  assert.equal(store.fulfillments.length, 1);

  // Not applied, request dropped: never sent again by itself. After the
  // settle window a read proves it did not happen and the merchant decides.
  store.faults.push({ write: "drop", name: "FulfillmentCreate" });
  const second = await start("fulfill", [2]).expect(200);
  report = (await runJob(second.body.job).expect(200)).body;
  assert.deepEqual(outcome(report), ["uncertain:awaiting_confirmation"]);
  report = (await runJob(second.body.job).expect(200)).body;
  await work();
  // One request per order has left the process, the dropped one included.
  assert.equal(store.sent.length, 2);
  assert.equal(store.fulfillments.length, 1);
  d.run(
    "update fulfillment_writes set created=? where state='uncertain'",
    Date.now() - settleWindow - 1000,
  );
  report = (await runJob(second.body.job).expect(200)).body;
  assert.deepEqual(outcome(report), ["failed:not_applied"]);
  assert.equal(store.sent.length, 2);
  // A deliberate new job then fulfills it, once.
  assert.deepEqual(outcome(await perform("fulfill", [2])), ["done"]);
  assert.equal(store.fulfillments.length, 2);
});

test("a fulfillment request always names its lines and has the documented shape", () => {
  assert.match(queries.fulfill, /\$fulfillment:FulfillmentInput!/);
  assert.ok(
    queries.fulfill.includes(
      "fulfillmentCreate(fulfillment:$fulfillment){fulfillment{id status} userErrors{field message}}",
    ),
  );
  const group = {
    id: "A",
    status: "OPEN",
    at: null,
    actions: new Set(["CREATE_FULFILLMENT"]),
    holds: [],
    selected: [{ id: "a", remainingQuantity: 2, lineItem: { id: "L1" } }],
    others: [{ id: "b", remainingQuantity: 1, lineItem: { id: "L2" } }],
    thirdParty: false,
  };
  const plan = decide({ kind: "fulfill" }, group);
  assert.equal(plan.op, "fulfill");
  assert.deepEqual(plan.variables.fulfillment, {
    lineItemsByFulfillmentOrder: [
      {
        fulfillmentOrderId: "A",
        fulfillmentOrderLineItems: [{ id: "a", quantity: 2 }],
      },
    ],
    notifyCustomer: false,
  });
  assert.equal(unsafe(plan), false);
  assert.deepEqual(
    decide({ kind: "fulfill" }, { ...group, thirdParty: true }),
    {
      refuse: "third_party",
    },
  );
  assert.deepEqual(
    decide({ kind: "fulfill" }, { ...group, actions: new Set() }),
    {
      refuse: "not_supported",
    },
  );
  // Without named lines Shopify would fulfill the whole fulfillment order.
  for (const fulfillmentOrderLineItems of [
    undefined,
    [],
    [{ id: "a", quantity: 0 }],
    [{ quantity: 1 }],
  ])
    assert.equal(
      unsafe({
        op: "fulfill",
        variables: {
          fulfillment: {
            lineItemsByFulfillmentOrder: [
              { fulfillmentOrderId: "A", fulfillmentOrderLineItems },
            ],
          },
        },
      }),
      true,
    );
  assert.equal(
    unsafe({
      op: "fulfill",
      variables: { fulfillment: { lineItemsByFulfillmentOrder: [] } },
    }),
    true,
  );
  // Proof: the recorded fulfillment order no longer has the lines to ship.
  const order = (status, remainingQuantity, cancelledAt = null) => ({
    cancelledAt,
    fulfillmentOrders: {
      nodes: [
        {
          id: "A",
          status,
          lineItems: { nodes: [{ remainingQuantity, lineItem: { id: "L1" } }] },
        },
      ],
    },
  });
  const record = { fo: "A", lines: ["L1"] };
  assert.equal(verify("fulfill", record, order("CLOSED", 0)), true);
  assert.equal(verify("fulfill", record, order("OPEN", 2)), false);
  assert.equal(verify("fulfill", record, order("CANCELLED", 0)), false);
  // A cancelled order has nothing left to ship either: no proof.
  assert.equal(
    verify("fulfill", record, order("CLOSED", 0, "2026-01-01")),
    null,
  );
  assert.equal(
    verify("fulfill", { fo: "B", lines: ["L1"] }, order("CLOSED", 0)),
    null,
  );
});

test("tables from before mark-as-fulfilled are widened without losing a row", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const { migrate } = await import("./engine.js");
  const db = new DatabaseSync(":memory:");
  // The definitions as they were shipped before.
  db.exec(`pragma foreign_keys=ON;
    CREATE TABLE stores(shop TEXT PRIMARY KEY);
    CREATE TABLE fulfillment_jobs(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN('hold','release','split','reschedule')),
      fulfill_at INTEGER,variant TEXT,release TEXT,digest TEXT NOT NULL,
      total INTEGER NOT NULL,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,id));
    CREATE TABLE fulfillment_targets(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      job TEXT NOT NULL,seq INTEGER NOT NULL,
      order_tag TEXT NOT NULL,payload TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'planned' CHECK(state IN
        ('planned','done','already','refused','failed','uncertain','review')),
      reason TEXT,applied INTEGER NOT NULL DEFAULT 0,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,job,seq),
      FOREIGN KEY(shop,job) REFERENCES fulfillment_jobs(shop,id) ON DELETE CASCADE);
    CREATE TABLE fulfillment_writes(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL,job TEXT NOT NULL,seq INTEGER NOT NULL,
      order_tag TEXT NOT NULL,op TEXT NOT NULL CHECK(op IN
        ('open','hold','releaseHold','split','reschedule')),
      payload TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN
        ('sending','confirmed','rejected','uncertain','absent','unknown')),
      created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,id),
      FOREIGN KEY(shop,job,seq) REFERENCES fulfillment_targets(shop,job,seq) ON DELETE CASCADE);
    INSERT INTO stores VALUES('${shop}');
    INSERT INTO fulfillment_jobs VALUES('${shop}','job-1','hold',NULL,'10','2027-01-01','digest',1,5,6);
    INSERT INTO fulfillment_targets VALUES('${shop}','job-1',0,'tag','sealed','uncertain','awaiting_confirmation',1,7);
    INSERT INTO fulfillment_writes VALUES('${shop}','write-1','job-1',0,'tag','hold','sealed','uncertain',8,9);`);
  assert.throws(() =>
    db.exec(
      `INSERT INTO fulfillment_jobs VALUES('${shop}','job-2','fulfill',NULL,NULL,NULL,'d',1,1,1)`,
    ),
  );
  migrate(db);
  migrate(db);
  const all = (sql) =>
    db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row }));
  assert.deepEqual(all("select * from fulfillment_jobs"), [
    {
      shop,
      id: "job-1",
      kind: "hold",
      fulfill_at: null,
      variant: "10",
      release: "2027-01-01",
      digest: "digest",
      total: 1,
      created: 5,
      updated: 6,
      notify: 0,
      tracking: null,
    },
  ]);
  assert.equal(all("select * from fulfillment_targets")[0].state, "uncertain");
  assert.deepEqual(all("select id,op,state,created from fulfillment_writes"), [
    { id: "write-1", op: "hold", state: "uncertain", created: 8 },
  ]);
  // The new kind and operation are accepted, and the references still hold.
  db.exec(
    `INSERT INTO fulfillment_jobs(shop,id,kind,digest,total,created,updated) VALUES('${shop}','job-2','fulfill','d',1,1,1);
     INSERT INTO fulfillment_targets VALUES('${shop}','job-2',0,'tag','sealed','planned',NULL,0,1);
     INSERT INTO fulfillment_writes VALUES('${shop}','write-2','job-2',0,'tag','fulfill','sealed','sending',1,1);`,
  );
  assert.deepEqual(all("pragma foreign_key_check"), []);
  assert.equal(all("pragma foreign_keys")[0].foreign_keys, 1);
  assert.throws(() =>
    db.exec(
      `INSERT INTO fulfillment_targets VALUES('${shop}','missing',0,'tag','sealed','planned',NULL,0,1)`,
    ),
  );
  db.exec(`DELETE FROM fulfillment_jobs WHERE id='job-1'`);
  assert.equal(all("select * from fulfillment_writes").length, 1);
  assert.equal(
    all("select name from sqlite_master where name like '%_copy'").length,
    0,
  );
  db.close();
});
