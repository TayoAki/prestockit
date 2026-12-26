import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "./server.js";
import * as inventory from "./inventory.js";

const shop = "blue.myshopify.com",
  other = "green.myshopify.com",
  product = "gid://shopify/Product/515",
  id = "9007199254740993";
const body = { action: "inventoryByLocation", id, product };
const pointer = "gid://shopify/ProductVariant/" + id;
const level = (key, available = 7) => ({
  location: { id: "gid://shopify/Location/" + key },
  quantities: [
    { name: "incoming", quantity: 4 },
    { name: "committed", quantity: 2 },
    { name: "available", quantity: available },
  ],
});
const response = (nodes = [level(777)], cursor = null) => ({
  productVariant: {
    id: pointer,
    product: { id: product },
    inventoryItem: {
      id: "gid://shopify/InventoryItem/81",
      tracked: true,
      inventoryLevels: {
        nodes,
        pageInfo: { hasNextPage: cursor !== null, endCursor: cursor },
      },
    },
    sellableOnlineQuantity: 0,
  },
});

function fixture(t, flag = "1") {
  const claims = {
    dest: "https://" + shop,
    iss: "https://" + shop + "/admin",
    aud: "app",
    sub: "123",
    exp: Math.floor(Date.now() / 1000) + 240,
  };
  const owner = {
    id: 123,
    account_owner: true,
    email_verified: true,
    email: "owner@example.test",
  };
  const info = {
    associated_user: owner,
    associated_user_scope:
      "read_inventory,write_products,write_purchase_options",
  };
  const { app, d } = build(
    {
      DB_PATH: ":memory:",
      DATA_KEY: Buffer.alloc(32, 21).toString("base64"),
      APP_URL: "https://example.test",
      SHOPIFY_API_KEY: "app",
      SHOPIFY_API_SECRET: "test",
      DASHBOARD_TOOLS: flag,
    },
    () => ({
      session: { decodeSessionToken: async () => ({ ...claims }) },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop,
            isOnline: true,
            accessToken: "online-user",
            onlineAccessInfo: info,
          },
        }),
      },
    }),
  );
  for (const tenant of [shop, other]) {
    d.run("insert into stores(shop,dirty)values(?,0)", tenant);
    d.run(
      "insert into items(shop,id,title,url,product_gid,stock)values(?,?,'Demo','https://example.test/a',?,0)",
      tenant,
      id,
      product,
    );
    d.run(
      "insert into catalog_health(shop,state,attempted,completed) values(?,'ready',?,?)",
      tenant,
      Date.now() - 501,
      Date.now() - 100,
    );
  }
  d.run(
    "insert into items(shop,id,url,product_gid)values(?,?,'https://example.test/foreign',?)",
    other,
    "62",
    product,
  );
  const state = { calls: [], get: () => response() };
  const old = globalThis.fetch;
  t.after(() => (globalThis.fetch = old));
  globalThis.fetch = async (url, opts) => {
    assert.equal(new URL(url).hostname, shop);
    assert.match(String(url), /\/2026-10\/graphql.json$/);
    assert.equal(opts.headers["X-Shopify-Access-Token"], "online-user");
    const { query, variables } = JSON.parse(opts.body);
    assert.equal(query, inventory.catalogLevels);
    assert.doesNotMatch(
      query,
      /mutation|address|isActive|fulfillsOnlineOrders|includeInactive/i,
    );
    assert.match(query, /location\s*\{\s*id\s*\}/);
    state.calls.push(variables);
    return Response.json({ data: state.get(variables.after) });
  };
  const post = (command = body, path = "/admin") =>
    request(app).post(path).set("Authorization", "Bearer owner").send(command);
  return { post, state, owner, d, claims, info };
}

test("PS-03-06/08 location quantities are independent of online availability, returned privately without changing stock", async (t) => {
  const { post, state, d } = fixture(t);
  const levelId = "18446744073709551615";
  state.get = (after) =>
    after ? response([level(levelId, -1)]) : response([level(1, 70)], "b");
  const result = await post().expect(200);
  assert.match(result.headers["cache-control"], /no-store/);
  assert.ok(Math.abs(Date.now() - result.body.checkedAt) < 10000);
  assert.deepEqual(result.body, {
    id,
    product,
    online: 0,
    checkedAt: result.body.checkedAt,
    levels: [
      { location: "1", available: 70, committed: 2, incoming: 4 },
      { location: levelId, available: -1, committed: 2, incoming: 4 },
    ],
  });
  assert.deepEqual(state.calls, [
    { id: pointer, after: null },
    { id: pointer, after: "b" },
  ]);
  assert.equal(d.one("select sum(stock) n from items").n, 0);
  assert.equal(d.one("select count(*) n from inventory_events").n, 0);
  assert.equal(d.one("select count(*) n from alerts").n, 0);
  assert.equal(d.one("select count(*) n from inbound_lines").n, 0);
});
test("PS-03-06 no recorded location is different from an incomplete page", async (t) => {
  const { post, state } = fixture(t);
  state.get = () => response([]);
  const result = await post().expect(200);
  assert.deepEqual(result.body.levels, []);
  assert.equal(result.body.online, 0);
});
test("PS-03-06 scopes, owner, endpoint, app feature and synced product gates run before any inventory read", async (t) => {
  const { post, state, owner, d, claims, info } = fixture(t);
  await post({ ...body, id: "62" }).expect(409);
  await post({ ...body, product: product + "2" }).expect(409);
  await post({ ...body, tenant: other }).expect(400);
  await post({ ...body, after: "b" }).expect(400);
  await post({ ...body, product: pointer }).expect(400);
  await post({ ...body, resource: product }, "/admin/plans").expect(400);
  d.run("update items set url=null where shop=?", shop);
  await post().expect(409);
  owner.account_owner = false;
  await post().expect(403);
  owner.account_owner = true;
  info.associated_user_scope = "write_products,write_purchase_options";
  await post().expect(403);
  claims.exp = 0;
  await post().expect(401);
  assert.equal(state.calls.length, 0);
  const disabled = fixture(t, "0");
  await disabled.post().expect(404);
  assert.equal(disabled.state.calls.length, 0);
});
test("PS-03-06 refuses stale, duplicate, untracked and truncated results without leaking partial location data", async (t) => {
  const { state, post } = fixture(t);
  for (const change of [
    (v) => (v.id = pointer + "1"),
    (v) => (v.product.id = product + "7"),
    (v) => (v.inventoryItem.id = "other"),
    (v) => (v.inventoryItem.tracked = false),
    (v) => (v.sellableOnlineQuantity = 0.2),
    (v) => (v.inventoryItem.inventoryLevels.nodes[0].location = null),
    (v) => (v.inventoryItem.inventoryLevels.nodes[0].location.id = pointer),
    (v) => v.inventoryItem.inventoryLevels.nodes.push(level(777)),
    (v) => v.inventoryItem.inventoryLevels.nodes[0].quantities.shift(),
    (v) =>
      v.inventoryItem.inventoryLevels.nodes[0].quantities.push({
        name: "incoming",
        quantity: 3,
      }),
    (v) =>
      (v.inventoryItem.inventoryLevels.nodes[0].quantities[0].quantity = "4"),
    (v) =>
      (v.inventoryItem.inventoryLevels.nodes[0].quantities[1].name = "on_hand"),
    (v) => (v.inventoryItem.inventoryLevels.pageInfo.hasNextPage = true),
    (v) => delete v.inventoryItem.inventoryLevels.pageInfo.hasNextPage,
  ]) {
    state.get = () => {
      const r = response();
      change(r.productVariant);
      return r;
    };
    const res = await post().expect(503);
    assert.deepEqual(res.body, { error: "locations_unavailable" });
  }
});
test("PS-03-06 pagination stops on a moving quantity, changed inventory identity, repeat cursor, location overlap or provider denial", async (t) => {
  const { state, post } = fixture(t);
  for (const bad of [
    "quantity",
    "identity",
    "cursor",
    "overlap",
    "denied",
    "empty",
  ]) {
    state.calls.length = 0;
    state.get = (after) => {
      if (!after) return response([level(567)], "b");
      if (bad === "denied") throw Error("secret provider body");
      if (bad === "empty") return response([]);
      const result = response(
        [level(bad === "overlap" ? 567 : 568)],
        bad === "cursor" ? "b" : null,
      );
      if (bad === "quantity") result.productVariant.sellableOnlineQuantity = 5;
      if (bad === "identity") result.productVariant.inventoryItem.id += "4";
      return result;
    };
    const res = await post().expect(503);
    assert.deepEqual(res.body, { error: "locations_unavailable" });
    assert.equal(state.calls.length, 2);
  }
});
test("PS-03-06 cannot cross a reinstall, removal, resync or new inventory event during a read", async (t) => {
  for (const sql of [
    "update installations set generation='new' where shop=?",
    "update items set url=null where shop=?",
    "update catalog_health set completed=completed+1 where shop=?",
    "insert into inventory_events(shop,event,received) values(?,'e',1)",
  ]) {
    const { state, d, post } = fixture(t);
    state.get = () => {
      d.run(sql, shop);
      return response([level(823)], "b");
    };
    await post().expect(409);
    assert.equal(state.calls.length, 1);
  }
});
test("PS-03-06 does not send another page request if the session expired mid-read", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { state, post } = fixture(t);
  state.get = () => {
    t.mock.timers.tick(300000);
    return response([level(1)], "next");
  };
  await post().expect(401);
  assert.equal(state.calls.length, 1);
});

test("PS-03-06 reads stop before returning a partial result at the page or elapsed time bound", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { state, post } = fixture(t);
  state.get = () =>
    response([level(state.calls.length)], "next" + state.calls.length);
  await post().expect(503);
  assert.equal(state.calls.length, 20);
  state.get = () => {
    t.mock.timers.tick(20000);
    return response();
  };
  await post().expect(503);
  assert.equal(state.calls.length, 21);
});

const diagnostic = readFileSync(
  new URL("./diagnostics-admin.html", import.meta.url),
  "utf8",
);
const snapshot = (n = 1) => ({
  id,
  product,
  online: 0,
  checkedAt: Date.UTC(2026, 11, 26, 2, 31),
  levels: Array.from({ length: n }, (_, i) => ({
    location: String(10n ** 19n + BigInt(i)),
    available: i - 1,
    committed: 3,
    incoming: 10,
  })),
});
async function panel(t, action, overrides = {}) {
  const { window: w } = new JSDOM("<!doctype html><main></main>" + diagnostic, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
  });
  t.after(() => w.close());
  const data = {
    preferences: {},
    canEdit: true,
    canManagePlan: true,
    themeEditorAccess: "owner",
    items: [
      { id, title: "Cotton", product_gid: product, sku: "ABC", url: "/p" },
      { id: "42", title: "Slate", product_gid: product, url: "/p" },
    ],
    ...overrides,
  };
  const main = w.document.querySelector("main");
  const tick = () => new Promise((r) => w.setTimeout(r, 0));
  w.renderDiagnostics(main, data, () => false, action);
  const pane = main.querySelector(".ps-stock-levels");
  if (!pane) return { main, pane };
  pane.open = true;
  await tick();
  const pick = pane.querySelector("select");
  const choose = (v) => {
    pick.value = v;
    pick.dispatchEvent(new w.Event("change"));
  };
  const search = pane.querySelector("input");
  const filter = (v) => {
    search.value = v;
    search.dispatchEvent(new w.Event("input"));
  };
  const check = pane.querySelector("button");
  const status = pane.querySelector('[role="status"]');
  const run = async () => {
    check.click();
    await tick();
  };
  return {
    pane,
    main,
    data,
    w,
    choose,
    pick,
    filter,
    check,
    status,
    run,
    tick,
  };
}

test("PS-03-06 owner opens the stock view on demand and can page through signed location totals without changing online availability", async (t) => {
  let calls = 0;
  const { pane, w, filter, choose, run, check, status, pick } = await panel(
    t,
    async (req) => {
      calls++;
      assert.deepEqual({ ...req }, body);
      return snapshot(11);
    },
  );
  assert.equal(calls, 0);
  assert.ok(check.disabled);
  filter("abc");
  assert.equal(pick.options.length, 2);
  choose(id);
  assert.equal(calls, 0);
  await run();
  assert.equal(calls, 1);
  assert.match(status.textContent, /0 sellable online/);
  assert.match(status.textContent, /2026-12-26 02:31 UTC/);
  assert.equal(pane.querySelectorAll("dl").length, 10);
  assert.equal(pane.querySelector("dd").textContent, "-1");
  const buttons = [...pane.querySelectorAll("button")];
  const next = buttons.find((b) => b.textContent === "Next locations");
  const prev = buttons.find((b) => b.textContent === "Previous locations");
  assert.ok(prev.disabled);
  next.click();
  assert.ok(next.disabled);
  assert.equal(pane.querySelectorAll("dl").length, 1);
  assert.match(pane.textContent, /Location 10000000000000000010/);
  prev.click();
  assert.ok(prev.disabled);
  assert.equal(calls, 1);
  filter("Slate");
  assert.equal(pane.querySelectorAll("dl").length, 0);
  assert.equal(status.textContent, "");
  next.click();
  assert.doesNotMatch(pane.textContent, /1000000000/);
  assert.equal(w.document.querySelectorAll("a").length, 0);
});
test("PS-03-06 inventory UI drops results after closing, access loss, selection change, removal or another check", async (t) => {
  for (const cause of [
    "owner",
    "remove",
    "choose",
    "close",
    "filter",
    "product",
  ]) {
    let finish;
    const { data, pane, choose, check, tick, filter } = await panel(
      t,
      () => new Promise((r) => (finish = r)),
    );
    choose(id);
    check.click();
    assert.ok(check.disabled);
    if (cause === "owner") data.canEdit = false;
    if (cause === "remove") pane.remove();
    if (cause === "choose") choose("42");
    if (cause === "close") pane.open = false;
    if (cause === "filter") filter("cotton");
    if (cause === "product") data.items[0].product_gid = product + "2";
    finish(snapshot());
    await tick();
    assert.equal(pane.querySelector("dl"), null, cause);
  }
});
test("PS-03-06 stale or invalid levels never replace the owner’s current selection and failures clear prior quantities", async (t) => {
  let result = snapshot();
  const { pane, choose, run, status, check, tick } = await panel(
    t,
    () => result,
  );
  choose(id);
  await run();
  assert.ok(pane.querySelector("dl"));
  result = snapshot(0);
  await run();
  assert.match(status.textContent, /No inventory levels/);
  for (const invalid of [
    { id: "42" },
    { product: "gid://shopify/Product/7" },
    { checkedAt: 9e15 },
    { online: "4" },
    { levels: [snapshot().levels[0], snapshot().levels[0]] },
    { levels: [{ ...snapshot().levels[0], available: null }] },
    { levels: [{ ...snapshot().levels[0], location: "<script>" }] },
  ]) {
    result = { ...snapshot(), ...invalid };
    await run();
    assert.match(status.textContent, /Could not verify inventory/);
    assert.equal(pane.querySelector("dl"), null);
  }
  result = snapshot();
  await run();
  result = Promise.reject(Error("secret"));
  check.click();
  await tick();
  assert.match(status.textContent, /Could not verify inventory/);
  assert.doesNotMatch(pane.textContent, /secret|1000000000/);
  assert.equal(pane.querySelector("dl"), null);
});
test("PS-03-06 inventory view requires an owner with edit access and a working admin action", async (t) => {
  for (const overrides of [
    { canEdit: false },
    { preferences: null },
    { canManagePlan: false },
    { themeEditorAccess: "staff" },
  ])
    assert.equal((await panel(t, () => {}, overrides)).pane, null);
  assert.equal((await panel(t, undefined)).pane, null);
});
