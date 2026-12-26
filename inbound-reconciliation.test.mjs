import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "./server.js";
import { database } from "./db.js";
import { sync } from "./shop.js";
import { inbound } from "./inbound.js";

const shop = "one.myshopify.com",
  other = "two.myshopify.com",
  variant = "90071992547409993111",
  product = "gid://shopify/Product/1";
const list = { action: "inbound", mode: "list", variant };
const now = Date.parse("2030-05-01T10:00:00Z");
const synced = now - 120000;
const snapshot = { state: "ready", attempted: synced, completed: synced };
const url = "https://example.test/products/boot";

async function setup(t, d = database(":memory:")) {
  let clock = synced;
  t.mock.method(Date, "now", () => clock);
  const refresh = async (store, stock) => {
    await sync(d, store, async () => ({
      shop: { currencyCode: "USD" },
      productVariants: {
        nodes: [
          {
            id: "gid://shopify/ProductVariant/" + variant,
            displayName: "Boot",
            sku: "Test",
            price: "40",
            selectedOptions: [],
            sellableOnlineQuantity: stock,
            inventoryPolicy: "DENY",
            inventoryItem: { tracked: true },
            sellingPlanGroups: { nodes: [] },
            product: {
              id: product,
              onlineStoreUrl: url,
              handle: "boot",
              variantsCount: { count: 1 },
            },
          },
        ],
        pageInfo: { hasNextPage: false },
      },
    }));
  };
  for (const store of [shop, other]) {
    d.run("INSERT INTO stores(shop,dirty) VALUES(?,0)", store);
    d.run(
      "UPDATE installations SET installed=? WHERE shop=?",
      clock - 1000,
      store,
    );
    await refresh(store, store === shop ? 7 : 99);
  }
  const send = (body = list, store = shop) =>
    inbound(d, store, "18", "fixture-only", body);
  const add = (n, received = 1, store = shop, state = "open") =>
    d.run(
      "INSERT INTO inbound_lines VALUES(?,?,?,?,?,?,?,?,?,?)",
      store,
      randomUUID(),
      variant,
      "PO-" + n,
      "2030-05-02",
      10,
      received,
      state,
      1,
      synced - 30000,
    );
  add(1, 3);
  add(2, 10, shop, "received");
  add(3, 4, shop, "cancelled");
  add(4, 9, other);
  clock = now;
  return {
    d,
    send,
    refresh,
    add,
    advance: (n) => {
      clock += n;
    },
  };
}

test("F04.14 selected open log reads the synchronized online value separately from due and received units on all pages", async (t) => {
  const { d, send, add } = await setup(t);
  for (let i = 5; i <= 30; i++) add(i);
  const before = d.one("SELECT total_changes() n").n;
  const v = send(),
    next = send({ ...list, page: 1 });
  assert.equal(v.outstanding, 241);
  assert.deepEqual(v.reconciliation, {
    variant,
    checked: now,
    synced,
    attempted: synced,
    product,
    online: 7,
    received: 29,
    state: "ready",
  });
  assert.deepEqual(next.reconciliation, v.reconciliation);
  assert.equal(send(list, other).reconciliation.online, 99);
  assert.equal(send(list, other).reconciliation.received, 9);
  assert.ok(!("reconciliation" in send({ ...list, closed: true })));
  assert.ok(!("reconciliation" in send({ ...list, variant: undefined })));
  assert.throws(() => send({ ...list, online: 80 }));
  assert.throws(() => send({ ...list, shop: other }));
  assert.equal(d.one("SELECT total_changes() n").n, before);
});

test("F04.14 unreliable stock is withheld for dirty, pending, failed, stale, orphaned or incomplete catalog snapshots", async (t) => {
  const changes = [
    ["UPDATE stores SET dirty=1", "pending"],
    [
      "INSERT INTO inventory_events(shop,event,received) VALUES(?,'event',1)",
      "pending",
    ],
    ["UPDATE catalog_health SET state='failed'", "stale"],
    ["UPDATE catalog_health SET completed=" + (now + 1), "unknown"],
    ["UPDATE catalog_health SET attempted=completed+1", "unknown"],
    ["UPDATE catalog_health SET attempted=0", "unknown"],
    ["UPDATE catalog_health SET attempted=" + (now - 300000), "stale"],
    ["UPDATE installations SET installed=" + (synced + 1), "unknown"],
    ["DELETE FROM catalog_health", "unknown"],
    ["DELETE FROM catalog_meta", "missing"],
    ["UPDATE items SET product_gid='other'", "missing"],
    ["UPDATE items SET url=NULL", "missing"],
    ["UPDATE items SET stock=NULL", "unknown"],
    ["UPDATE items SET stock=2.5", "unknown"],
    ["UPDATE items SET stock=2147483648", "unknown"],
    ["UPDATE items SET stock=-2147483649", "unknown"],
  ];
  for (const [sql, state] of changes) {
    await t.test(sql, async (sub) => {
      const { d, send } = await setup(sub);
      d.run(sql.includes("?") ? sql : sql + " WHERE shop=?", shop);
      const body = send();
      assert.equal(body.reconciliation.state, state, sql);
      assert.ok(!("online" in body.reconciliation), sql);
      assert.equal(body.outstanding, 7);
      assert.equal(send(list, other).reconciliation.online, 99);
    });
  }
});

test("F04.14 partial and full private receipts require a new sync and never imply Shopify stock", async (t) => {
  const { d, send, advance, refresh } = await setup(t);
  for (const quantity of [2, 5]) {
    const { line, proof, revision } = send().rows[0];
    const prior = send().reconciliation.synced;
    send({
      action: "inbound",
      mode: "receive",
      line,
      variant,
      proof,
      revision,
      requestId: randomUUID(),
      quantity,
    });
    const view = send();
    assert.equal(view.outstanding, quantity === 2 ? 5 : 0);
    assert.equal(view.reconciliation.state, "receipt");
    assert.equal(view.reconciliation.synced, prior);
    assert.equal(view.reconciliation.online, undefined);
    assert.equal(
      d.one("SELECT stock FROM items WHERE shop=?", shop).stock,
      quantity === 2 ? 7 : 0,
    );
    advance(1000);
    await refresh(shop, quantity === 2 ? 0 : -3);
    assert.equal(send().reconciliation.online, quantity === 2 ? 0 : -3);
    advance(1000);
  }
  assert.equal(d.one("SELECT count(*) n FROM alerts").n, 0);
  assert.equal(d.one("SELECT count(*) n FROM inventory_events").n, 0);
});

async function mount(t) {
  const db = await setup(t);
  const w = new JSDOM(
    "<main></main>" + readFileSync("inbound-admin.html", "utf8"),
    { runScripts: "dangerously", pretendToBeVisual: true },
  ).window;
  t.after(() => w.close());
  const q = (s) => w.document.querySelector(s);
  const data = {
    canManagePlan: true,
    canEdit: true,
    inboundPlanning: true,
    themeEditorAccess: "owner",
    catalogHealth: { ...snapshot },
    items: [
      { id: variant, stock: 7, product_gid: product, url, title: "Boot" },
      { id: "2", title: "Sock" },
    ],
  };
  const calls = [],
    timers = new Map();
  let serial = 0;
  w.setTimeout = (fn, ms) => {
    timers.set(++serial, { fn, ms });
    return serial;
  };
  w.clearTimeout = (id) => timers.delete(id);
  w.psEvidenceTime = () => now;
  const ctx = {
    ...db,
    w,
    q,
    data,
    calls,
    timers,
    choose(id) {
      q("select").value = id;
      q("select").onchange();
    },
    load() {
      return q("button").onclick();
    },
  };
  w.renderInbound(q("main"), data, async (body) => {
    calls.push(body);
    const view = db.send(body);
    return ctx.intercept ? ctx.intercept(view) : view;
  });
  q("details").open = true;
  ctx.choose(variant);
  return ctx;
}

test("F04.14 open-arrivals UI distinguishes online, due and received units and expires the stock check before the log", async (t) => {
  const h = await mount(t);
  await h.load();
  const box = h.q(".ps-stock-check");
  assert.match(box.textContent, /Last sync.*2030-05-01 09:58:00 UTC/);
  assert.match(box.textContent, /7 units still due/);
  assert.match(box.textContent, /3 units recorded as received/);
  assert.equal(box.querySelector("[data-online]").textContent, "7 units");
  assert.match(box.textContent, /does not update Shopify/i);
  const timer = [...h.timers.values()].find(
    (x) => x.ms > 175000 && x.ms <= 180000,
  );
  assert.ok(timer);
  timer.fn();
  assert.match(box.textContent, /stale.*Sync products.*Show records/);
  assert.equal(box.querySelector("[data-online]").textContent, "Unknown");
  assert.match(h.q(".ps-arrivals").textContent, /Arrival schedule/);
  assert.equal(h.calls.length, 1);
  h.choose("");
  await h.load();
  assert.equal(h.q(".ps-stock-check"), null);
  h.choose(variant);
  const records = h.w.document.querySelectorAll("select")[1];
  records.value = "closed";
  records.onchange();
  await h.load();
  assert.equal(h.q(".ps-stock-check"), null);
});

test("F04.14 stale or contradictory stock never replaces valid open log totals and cannot echo private errors", async (t) => {
  const h = await mount(t);
  for (const patch of [
    { checked: now + 1000 },
    { variant: "2" },
    { online: 9 },
    { product: "gid://shopify/Product/2" },
    { state: "private-fixture" },
    { online: null },
    { online: "7" },
    { online: 2.5 },
    { online: -2147483649 },
    { synced: now + 1 },
    { received: 4 },
    { attempted: synced + 1 },
  ]) {
    h.intercept = (view) => {
      Object.assign(view.reconciliation, patch);
      return view;
    };
    await h.load();
    const box = h.q(".ps-stock-check");
    assert.equal(
      box.querySelector("[data-online]").textContent,
      "Unknown",
      JSON.stringify(patch),
    );
    assert.match(box.textContent, /7 units still due/);
    assert.doesNotMatch(box.textContent, /private-fixture/);
  }
  h.intercept = null;
  h.w.psEvidenceTime = () => now + 180000;
  await h.load();
  assert.match(h.q(".ps-stock-check").textContent, /stale/);
  assert.equal(h.q("[data-online]").textContent, "Unknown");
});

test("F04.14 scope, catalog, stock and owner changes while loading reject a late comparison", async (t) => {
  const h = await mount(t);
  for (const change of [
    () => h.choose("2"),
    () => {
      h.data.items[0].stock = 8;
    },
    () => {
      h.data.catalogHealth.completed++;
    },
    () => {
      h.data.canManagePlan = false;
    },
  ]) {
    h.data.items[0].stock = 7;
    h.data.catalogHealth.completed = synced;
    h.choose(variant);
    const deferred = Promise.withResolvers();
    h.intercept = () => deferred.promise;
    const pending = h.load();
    change();
    deferred.resolve(h.send());
    await pending;
    const box = h.q(".ps-stock-check");
    if (box) {
      assert.match(box.textContent, /differs|changed/);
      assert.equal(h.q("[data-online]").textContent, "Unknown");
    } else assert.ok(!h.data.canManagePlan || h.q("select").value === "2");
  }
  assert.equal(h.calls.length, 4);
  assert.ok(h.calls.every((c) => c.action === "inbound" && c.mode === "list"));
});

test("F04.14 owner receives the current shop's snapshot over the gated private admin route", async (t) => {
  const env = {
    APP_URL: "https://example.test",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32, 2).toString("base64"),
    INBOUND_PLANNING: "1",
  };
  const identity = {
    associated_user: {
      id: 18,
      email: "owner@example.test",
      email_verified: true,
      account_owner: true,
    },
    associated_user_scope:
      "write_products,read_inventory,write_purchase_options",
  };
  const dest = "https://" + shop;
  const client = () => ({
    session: {
      decodeSessionToken: async () => ({
        dest,
        iss: dest + "/admin",
        sub: "18",
        exp: Math.floor(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: identity,
        },
      }),
    },
  });
  const { app, d } = build(env, client);
  await setup(t, d);
  const post = (server = app) =>
    request(server)
      .post("/admin")
      .set("Authorization", "Bearer fixture")
      .send(list);
  const first = await post().expect(200);
  assert.match(first.headers["cache-control"], /no-store/);
  assert.equal(first.body.reconciliation.online, 7);
  assert.equal(first.body.reconciliation.received, 3);
  assert.doesNotMatch(
    JSON.stringify(first.body.reconciliation),
    /fixture|myshopify|@|proof/,
  );
  identity.associated_user.account_owner = false;
  await post().expect(403);
  identity.associated_user.account_owner = true;
  identity.associated_user_scope =
    "read_products,read_inventory,read_purchase_options";
  await post().expect(403);
  await request(app).post("/admin").send(list).expect(401);
  identity.associated_user_scope =
    "write_products,read_inventory,write_purchase_options";
  const closed = build({ ...env, INBOUND_PLANNING: "0" }, client);
  closed.d.run("INSERT INTO stores(shop) VALUES(?)", shop);
  await post(closed.app).expect(404);
});

test("F04.14 a new receipt hides old online quantities until a fresh catalog sync, even after refreshing the private log", async (t) => {
  const h = await mount(t);
  await h.load();
  const button = (text) =>
    [...h.w.document.querySelectorAll("button")].find(
      (x) => x.textContent === text,
    );
  button("Record receipt").click();
  h.q('input[type="number"]').value = "3";
  await button("Confirm receipt").onclick();
  const stock = () => h.q(".ps-stock-check");
  assert.match(stock().textContent, /4 units still due/);
  assert.match(stock().textContent, /6 units recorded as received/);
  assert.match(stock().textContent, /receipt was recorded/);
  assert.equal(h.q("[data-online]").textContent, "Unknown");
  await h.load();
  assert.equal(h.q("[data-online]").textContent, "Unknown");
  assert.deepEqual(
    h.calls.map((x) => x.mode),
    ["list", "receive", "list", "list"],
  );
  h.advance(1000);
  await h.refresh(shop, 0);
  h.data.items[0].stock = 0;
  h.data.catalogHealth = {
    state: "ready",
    attempted: Date.now(),
    completed: Date.now(),
  };
  h.w.psEvidenceTime = () => Date.now();
  await h.load();
  assert.equal(h.q("[data-online]").textContent, "0 units");
  assert.match(stock().textContent, /no online stock/);
  assert.match(stock().textContent, /4 units still due/);
});

test("PS-03-06 F04.14 a legacy install requires a new generation-bound catalog read and preserves its unknown installation time", async (t) => {
  const { d, send, refresh } = await setup(t);
  d.run("UPDATE installations SET installed=NULL WHERE shop=?", shop);
  await refresh(shop, 0);
  assert.equal(send().reconciliation.online, 0);
  assert.equal(
    d.one("SELECT installed FROM installations WHERE shop=?", shop).installed,
    null,
  );
  d.run(
    "UPDATE installations SET generation='new-instance' WHERE shop=?",
    shop,
  );
  assert.equal(send().reconciliation.state, "unknown");
  await refresh(shop, -2);
  assert.equal(send().reconciliation.online, -2);
  d.run("DELETE FROM catalog_binding WHERE shop=?", shop);
  assert.equal(send().reconciliation.state, "unknown");
  assert.equal(send(list, other).reconciliation.online, 99);
  await refresh(shop, 0);
  d.run("DELETE FROM stores WHERE shop=?", shop);
  assert.equal(
    d.one("SELECT count(*) n FROM catalog_binding WHERE shop=?", shop).n,
    0,
  );
});
test("PS-03-06 F04.14 a prior installation's in-flight sync cannot replace the current catalog", async (t) => {
  const { d, send, refresh } = await setup(t);
  await assert.rejects(
    sync(d, shop, async () => {
      d.run(
        "UPDATE installations SET generation='reinstalled',installed=NULL WHERE shop=?",
        shop,
      );
      await refresh(shop, 14);
      return {
        shop: { currencyCode: "USD" },
        productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
      };
    }),
    /superseded/i,
  );
  assert.equal(send().reconciliation.online, 14);
  assert.equal(send(list, other).reconciliation.online, 99);
});
test("PS-03-06 F04.14 the latest scan wins even within a millisecond and across delayed errors", async (t) => {
  const { send, d, refresh } = await setup(t);
  for (const failed of [false, true]) {
    await assert.rejects(
      sync(d, shop, async () => {
        await refresh(shop, 19);
        if (failed) throw Error("fixture scan failed");
        return {
          shop: { currencyCode: "USD" },
          productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
        };
      }),
    );
    assert.equal(send().reconciliation.online, 19);
  }
});
