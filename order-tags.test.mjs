import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { delayOrderTag } from "./mail.js";
import {
  migrateOrderTags,
  orderTags,
  tagSettings,
  tagPaidOrder,
  eraseOrderTags,
  tagErased,
  cleanOrderTags,
  orderTagQueries as queries,
} from "./order-tags.js";

const tenant = "alpha.myshopify.com",
  other = "beta.myshopify.com",
  actor = "9888123",
  agreement = "accepted-version-4";
const env = {
  DATA_KEY: Buffer.alloc(32, 9).toString("base64"),
  ORDER_TAGS: "1",
  NODE_ENV: "staging",
};
const now = Date.parse("2027-01-15T00:00:00Z");
const iso = (stamp) => new Date(stamp).toISOString();
const tag = "PreStockIt:PaidPreorder",
  number = "883391940032118401";
const gid = (id) => "gid://shopify/Order/" + id;
const page = (nodes, endCursor = null) => ({
  nodes,
  pageInfo: { hasNextPage: !!endCursor, endCursor },
});
const line = (id, plan = "71", currentQuantity = 1) => ({
  id: "gid://shopify/LineItem/" + id,
  currentQuantity,
  sellingPlan: plan
    ? { sellingPlanId: "gid://shopify/SellingPlan/" + plan }
    : null,
});
function fixture(t) {
  let time = now;
  t.mock.method(Date, "now", () => time);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON;
 CREATE TABLE stores(shop TEXT PRIMARY KEY);
 CREATE TABLE installations(shop TEXT PRIMARY KEY REFERENCES stores ON DELETE CASCADE,generation TEXT,installed INTEGER);
 CREATE TABLE plans(shop TEXT REFERENCES stores ON DELETE CASCADE,plan TEXT,PRIMARY KEY(shop,plan));`);
  migrateOrderTags(db);
  migrateOrderTags(db);
  const d = {
    run: (sql, ...args) => db.prepare(sql).run(...args),
    one: (sql, ...args) => db.prepare(sql).get(...args),
    all: (sql, ...args) => db.prepare(sql).all(...args),
    atomic(fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        fn();
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
  for (const shop of [tenant, other]) {
    d.run("INSERT INTO stores VALUES(?)", shop);
    d.run(
      "INSERT INTO installations VALUES(?,?,?)",
      shop,
      "generation-" + shop,
      now - 120000,
    );
    d.run("INSERT INTO plans VALUES(?,?)", shop, shop === tenant ? "71" : "72");
  }
  const control = {
    scope: true,
    shop: tenant,
    remoteId: 1,
    remoteTime: now - 100000,
    tags: ["merchant-special", "internal-note"],
    test: true,
    patch: {},
    orderTime: now - 10000,
    failRead: false,
    mutations: [],
    calls: [],
  };
  const g = async (q, x) => {
    control.calls.push(q);
    if (q === queries.access) {
      if (control.scopeError) throw Error("private scope error");
      return {
        shop: { myshopifyDomain: control.shop },
        currentAppInstallation: {
          id: "gid://shopify/AppInstallation/" + control.remoteId,
          createdAt: iso(control.remoteTime),
          accessScopes: [
            { handle: control.scope ? "write_orders" : "read_orders" },
          ],
        },
      };
    }
    if (q === queries.order) {
      if (control.failRead) throw Error("confidential");
      if (control.duringRead) await control.duringRead();
      return {
        order: {
          id: x.id,
          createdAt: iso(control.orderTime),
          updatedAt: iso(control.orderTime),
          displayFinancialStatus: "PAID",
          test: control.test,
          cancelledAt: null,
          tags: [...control.tags],
          lineItems: control.page ? control.page(x.after) : page([line(1)]),
          ...control.patch,
        },
      };
    }
    if (q === queries.add) {
      control.mutations.push(structuredClone(x));
      if (control.write) return control.write(x);
      control.tags.push(...x.tags);
      return {
        tagsAdd: {
          node: { id: x.id, tags: [...control.tags] },
          userErrors: [],
        },
      };
    }
    throw Error("Unexpected API read");
  };
  const send = (mode, fields = {}, opts = {}) =>
    orderTags(
      d,
      opts.shop ?? tenant,
      g,
      opts.actor ?? actor,
      opts.env ?? env,
      { action: "orderTags", mode, ...fields },
      opts.agreement ?? agreement,
    );
  const preview = (fields = {}, opts) =>
    send("preview", { order: "23001", revision: 0, ...fields }, opts);
  const enable = (proof, fields = {}, opts) =>
    send("enable", { order: "23001", revision: 0, proof, ...fields }, opts);
  const activate = async () => {
    const p = await preview();
    const a = await enable(p.proof);
    control.calls.length = 0;
    time = now + 10000;
    control.orderTime = now;
    return a;
  };
  const worker = (opts = {}) =>
    tagPaidOrder(
      d,
      opts.shop ?? tenant,
      g,
      opts.env ?? env,
      opts.id ?? number,
      opts.agreement ?? agreement,
      opts.revision,
    );
  return {
    d,
    control,
    send,
    preview,
    enable,
    activate,
    worker,
    tick: (ms) => (time += ms),
  };
}
const stale = { status: 409, message: "dry_run_stale" };
test("PS-08-21 dark by default. Only shop-matched, explicitly write-authorized owners can inspect one recipient", async (t) => {
  const { control, d, send, preview, worker } = fixture(t);
  for (const invalid of [
    {},
    { ...env, ORDER_TAGS: "0" },
    { ...env, DATA_KEY: "" },
  ]) {
    await assert.rejects(preview({}, { env: invalid }), { status: 404 });
    assert.equal((await worker({ env: invalid })).state, "disabled");
    assert.equal(tagSettings(d, tenant, invalid).enabled, false);
  }
  await assert.rejects(preview({ tag: "merchant" }), { name: "ZodError" });
  await assert.rejects(preview({ order: "#1004" }), { name: "ZodError" });
  await assert.rejects(preview({}, { agreement: "" }), { status: 403 });
  await assert.rejects(preview({}, { actor: "" }), { status: 403 });
  assert.equal(control.calls.length, 0);
  control.scope = false;
  await assert.rejects(preview(), { status: 403 });
  assert.equal((await send("status")).writeAccess, false);
  control.scope = true;
  control.shop = other;
  await assert.rejects(preview(), { status: 403 });
  assert.deepEqual(new Set(control.calls), new Set([queries.access]));
});
test("PS-08-21 actor, shop, exact order, acceptance, generation, target change and expiry invalidate a dry run", async (t) => {
  const { d, control, preview, enable, tick } = fixture(t);
  const p = await preview();
  assert.equal(p.reason, "eligible");
  assert.equal(p.matched, 1);
  assert.doesNotMatch(
    JSON.stringify(p),
    /23001|merchant-special|internal-note|9888123/,
  );
  for (const [patch, opts] of [
    [{ order: "23002" }, {}],
    [{ revision: 1 }, {}],
    [{}, { actor: "4" }],
    [{}, { shop: other }],
    [{}, { agreement: "new" }],
  ])
    await assert.rejects(enable(p.proof, patch, opts), stale);
  control.patch.updatedAt = iso(now - 300);
  await assert.rejects(enable(p.proof), stale);
  control.patch = {};
  control.remoteId = 2;
  await assert.rejects(enable(p.proof), stale);
  control.remoteId = 1;
  control.duringRead = () => {
    control.scope = false;
  };
  await assert.rejects(enable(p.proof), { status: 403 });
  control.scope = true;
  control.duringRead = null;
  d.run(
    "UPDATE installations SET generation='reinstalled' WHERE shop=?",
    tenant,
  );
  await assert.rejects(enable(p.proof), stale);
  const fresh = await preview();
  tick(300000);
  await assert.rejects(enable(fresh.proof), stale);
  assert.equal(control.mutations.length, 0);
  assert.equal(tagSettings(d, tenant, env).enabled, false);
});
test("PS-08-21 paid native eligibility excludes test/live mismatches, removed quantities, missing and other-shop plans", async (t) => {
  const { control, preview } = fixture(t);
  for (const [patch, reason] of [
    [{ test: false }, "live_order"],
    [{ cancelledAt: iso(now) }, "cancelled"],
    [{ displayFinancialStatus: "PARTIALLY_PAID" }, "not_paid"],
    [{ createdAt: iso(now - 110000) }, "outside_installation"],
    [
      { lineItems: page([line(1, "71", 0), line(2, "72"), line(3, null)]) },
      "not_preorder",
    ],
    [{ lineItems: page([line(1), line(1)]) }, "incomplete"],
    [{ id: gid("0001") }, "incomplete"],
    [{ tags: [tag.toLowerCase()] }, "already_tagged"],
  ]) {
    control.patch = patch;
    const r = await preview();
    assert.equal(r.reason, reason);
    assert.equal(r.matched, 0);
    assert.equal(r.proof, undefined);
  }
  control.patch = {};
  assert.equal(
    (await preview({}, { env: { ...env, NODE_ENV: "production" } })).reason,
    "test_order",
  );
  control.test = false;
  assert.equal(
    (await preview({}, { env: { ...env, NODE_ENV: "production" } })).matched,
    1,
  );
  for (const NODE_ENV of ["test", "development", undefined]) {
    assert.equal(
      (await preview({}, { env: { ...env, NODE_ENV } })).reason,
      "live_order",
    );
  }
  control.test = true;
  control.page = (after) =>
    after ? page([line(2)]) : page([line(1, null)], "next");
  assert.equal((await preview()).matched, 1);
  control.page = (after) => page([line(after ? 2 : 1)], "repeated");
  assert.equal((await preview()).reason, "incomplete");
});
test("PS-08-21 preview cannot tag an order and replay after merchant removal never rewrites any tags", async (t) => {
  const { control, activate, worker, d, send } = fixture(t);
  const a = await activate();
  assert.equal(a.enabled, true);
  assert.equal(a.activeFrom, now);
  assert.equal(control.mutations.length, 0);
  assert.equal(
    d.one("SELECT agreement FROM order_tag_rules").agreement,
    agreement,
  );
  control.orderTime = now - 1;
  assert.equal((await worker()).state, "ignored");
  control.orderTime = now;
  assert.equal(
    (await worker({ id: gid(number), revision: 1 })).state,
    "applied",
  );
  assert.deepEqual(control.mutations, [{ id: gid(number), tags: [tag] }]);
  assert.match(queries.add, /tagsAdd\s*\(/);
  assert.doesNotMatch(queries.add, /orderUpdate|tagsRemove/);
  assert.doesNotMatch(queries.order, /customer|email|address|name/i);
  assert.deepEqual(control.tags, ["merchant-special", "internal-note", tag]);
  control.tags.splice(0);
  assert.equal((await worker()).state, "ignored");
  assert.deepEqual(control.tags, []);
  control.tags.push(tag);
  assert.equal((await worker({ id: "789" })).state, "present");
  control.tags = [];
  assert.equal((await worker({ id: "789" })).state, "ignored");
  assert.equal(control.mutations.length, 1);
  assert.deepEqual((await send("status")).runs, {
    applied: 1,
    present: 1,
    review: 0,
    rejected: 0,
  });
  const records = d.all("SELECT * FROM order_tag_runs");
  assert.equal(
    records[0].order_tag,
    delayOrderTag(env.DATA_KEY, tenant, gid(number)),
  );
  assert.doesNotMatch(
    JSON.stringify(records),
    /883391940032118401|gid:|merchant-special|internal-note|9888123/,
  );
});
test("PS-08-21 worker refuses changed permissions, installations, environment, acceptance and revision, and still allows owner disable", async (t) => {
  const { control, activate, send, worker, enable } = fixture(t);
  const a = await activate();
  await assert.rejects(enable(a.disableProof), stale);
  for (const opts of [
    { revision: 2 },
    { agreement: "new" },
    { shop: other },
    { env: { ...env, NODE_ENV: "production" } },
    { env: { ...env, ORDER_TAGS: "0" } },
  ])
    assert.equal((await worker(opts)).state, "disabled");
  control.remoteId = 7;
  assert.equal((await worker()).state, "disabled");
  control.remoteId = 1;
  control.duringRead = () => {
    control.scope = false;
  };
  assert.equal((await worker()).state, "disabled");
  control.scopeError = true;
  const s = await send("status", {}, { agreement: "new" });
  assert.equal(s.writeAccess, false);
  assert.equal(s.agreementCurrent, false);
  const disable = { revision: 1, proof: s.disableProof };
  await assert.rejects(send("disable", disable), stale);
  const off = await send("disable", disable, { agreement: "new" });
  assert.equal(off.enabled, false);
  assert.equal(off.revision, 2);
  await assert.rejects(send("disable", disable, { agreement: "new" }), stale);
  assert.equal((await worker()).state, "disabled");
  assert.equal(control.mutations.length, 0);
});

test("PS-08-21 retry only reads. Timeout, missing acknowledgment, pending claim and wrong recipient remain quarantined", async (t) => {
  const { control, activate, worker, d, send } = fixture(t);
  await activate();
  control.failRead = true;
  assert.equal((await worker()).state, "retry");
  assert.equal(d.one("SELECT COUNT(*) n FROM order_tag_runs").n, 0);
  control.failRead = false;
  for (const [i, write] of [
    () => {
      throw Error("confidential");
    },
    () => ({}),
    () => ({
      tagsAdd: { node: { id: gid(number), tags: [tag] }, userErrors: [] },
    }),
    ({ id }) => ({
      tagsAdd: { node: { id, tags: ["merchant"] }, userErrors: [] },
    }),
    ({ id }) => ({
      tagsAdd: {
        node: { id, tags: [tag] },
        userErrors: [{ message: "confidential" }],
      },
    }),
  ].entries()) {
    const opts = { id: String(i + 1000) };
    control.write = write;
    assert.equal((await worker(opts)).state, "review");
    assert.equal((await worker(opts)).state, "review");
    assert.equal(control.mutations.length, i + 1);
  }
  control.write = () => ({
    tagsAdd: { node: null, userErrors: [{ message: "private" }] },
  });
  assert.equal((await worker()).state, "rejected");
  assert.equal((await worker()).state, "rejected");
  assert.equal(control.mutations.length, 6);
  d.run("UPDATE order_tag_runs SET state='pending' WHERE state='rejected'");
  assert.equal((await worker()).state, "review");
  assert.equal((await send("status")).runs.review, 6);
  assert.doesNotMatch(
    JSON.stringify(d.all("SELECT * FROM order_tag_runs")),
    /private|confidential/,
  );
});
test("PS-08-21 competing events reserve one durable claim and disable during an in-flight read prevents writes", async (t) => {
  const { control, activate, worker, send } = fixture(t);
  const a = await activate();
  let complete;
  const started = new Promise((resolve) => {
    control.write = ({ id }) =>
      new Promise((finish) => {
        complete = () =>
          finish({ tagsAdd: { node: { id, tags: [tag] }, userErrors: [] } });
        resolve();
      });
  });
  const first = worker();
  await started;
  assert.equal((await worker()).state, "review");
  assert.equal(control.mutations.length, 1);
  complete();
  assert.equal((await first).state, "applied");
  control.duringRead = () =>
    send("disable", { revision: 1, proof: a.disableProof });
  assert.equal((await worker({ id: "8" })).state, "disabled");
  assert.equal(control.mutations.length, 1);
});
test("PS-08-21 privacy wipe suppresses in-flight and replayed orders, respects separate shop and clears at day 30", async (t) => {
  const { control, activate, worker, d, tick } = fixture(t);
  eraseOrderTags(d, tenant, env, number);
  assert.equal(tagErased(d, tenant, env, number), false);
  await activate();
  await worker();
  assert.equal(d.one("SELECT COUNT(*) n FROM order_tag_runs").n, 1);
  eraseOrderTags(d, tenant, env, gid(number));
  assert.equal(tagErased(d, tenant, env, number), true);
  assert.equal(tagErased(d, other, env, number), false);
  assert.equal(d.one("SELECT COUNT(*) n FROM order_tag_runs").n, 0);
  const before = control.calls.length;
  assert.equal((await worker()).state, "ignored");
  assert.equal(control.calls.length, before);
  control.tags = [];
  control.duringRead = () => eraseOrderTags(d, tenant, env, "9");
  assert.equal((await worker({ id: "9" })).state, "ignored");
  assert.equal(control.mutations.length, 1);
  control.duringRead = null;
  assert.equal((await worker({ id: "10" })).state, "applied");
  const limit = Date.now() + 30 * 86400000;
  assert.equal(cleanOrderTags(d, tenant, limit - 1), false);
  assert.equal(d.one("SELECT COUNT(*) n FROM order_tag_runs").n, 1);
  assert.equal(d.one("SELECT COUNT(*) n FROM order_tag_erasures").n, 2);
  tick(30 * 86400000);
  cleanOrderTags(d, tenant);
  assert.equal(d.one("SELECT COUNT(*) n FROM order_tag_runs").n, 0);
  assert.equal(d.one("SELECT COUNT(*) n FROM order_tag_erasures").n, 0);
  assert.equal((await worker({ id: "9" })).state, "ignored");
  assert.equal(control.mutations.length, 2);
});
test("PS-08-21 delay erasure guards and uninstall cascade, including quarantined writes", async (t) => {
  const { control, activate, worker, d } = fixture(t);
  await activate();
  d.run("CREATE TABLE delay_erasures(shop text,order_tag text,until_ms int)");
  d.run(
    "INSERT INTO delay_erasures VALUES(?,?,?)",
    tenant,
    delayOrderTag(env.DATA_KEY, tenant, gid(number)),
    Date.now() + 12000,
  );
  assert.equal((await worker()).state, "ignored");
  control.write = () => {
    throw Error("ambiguous");
  };
  assert.equal((await worker({ id: "110" })).state, "review");
  eraseOrderTags(d, tenant, env, number);
  d.run("DELETE FROM stores WHERE shop=?", tenant);
  for (const table of [
    "order_tag_runs",
    "order_tag_rules",
    "order_tag_erasures",
  ])
    assert.equal(d.one("SELECT count(*) n FROM " + table).n, 0);
});
test("PS-08-21 verified paid production activity preserves merchant tags and rechecks plan ownership before claim", async (t) => {
  const { d, control, preview, enable, worker, tick } = fixture(t);
  const production = { env: { ...env, NODE_ENV: "production" } };
  control.test = false;
  const p = await preview({}, production);
  await enable(p.proof, {}, production);
  tick(1000);
  control.orderTime = now + 1;
  assert.equal((await worker(production)).state, "applied");
  control.tags = [];
  control.test = true;
  assert.equal((await worker({ ...production, id: "9001" })).state, "ignored");
  control.test = false;
  control.duringRead = () => d.run("DELETE FROM plans WHERE shop=?", tenant);
  assert.equal((await worker({ ...production, id: "9002" })).state, "ignored");
  assert.equal(control.mutations.length, 1);
});

test("PS-08-21 malformed Shopify IDs cannot authorize tagging and erasure halts pagination", async (t) => {
  const { d, control, preview, worker, activate } = fixture(t);
  const item = line(1);
  item.sellingPlan.sellingPlanId = [item.sellingPlan.sellingPlanId];
  control.patch = { lineItems: page([item]) };
  assert.equal((await preview()).reason, "incomplete");
  control.patch = { lineItems: page([{ ...line(1), id: [line(1).id] }]) };
  assert.equal((await preview()).reason, "incomplete");
  control.patch = {};
  await activate();
  control.page = (after) => {
    if (after) throw Error("read after erasure");
    eraseOrderTags(d, tenant, env, number);
    return page([line(1)], "next");
  };
  assert.equal((await worker()).state, "ignored");
  assert.equal(control.calls.filter((q) => q === queries.order).length, 1);
  assert.equal(control.mutations.length, 0);
});
