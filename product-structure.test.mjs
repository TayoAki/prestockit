import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import request from "supertest";
import { build } from "./server.js";
import { vault } from "./db.js";
import { sync, catalog } from "./shop.js";
import * as checks from "./campaigns.js";

const shop = "cotton.myshopify.com",
  id = "gid://shopify/Product/18";
const subject = { action: "productStructure", id: "41", product: id };
const connection = (...nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
function product(props = {}) {
  return {
    id,
    combinedListingRole: null,
    hasVariantsThatRequiresComponents: false,
    productComponents: connection(),
    productParents: connection(),
    ...props,
  };
}
function appFixture(t) {
  const claims = {
    dest: "https://" + shop,
    iss: "https://" + shop + "/admin",
    aud: "app",
    sub: "5",
    exp: Math.floor(Date.now() / 1000) + 240,
  };
  const user = {
    id: 5,
    account_owner: true,
    email_verified: true,
    email: "test@example.test",
  };
  const info = {
    associated_user: user,
    associated_user_scope:
      "read_inventory,write_products,write_purchase_options",
  };
  const { app, d } = build(
    {
      DB_PATH: ":memory:",
      DASHBOARD_TOOLS: "1",
      PLACEMENT_URL: "https://placement.example.test",
      PLACEMENT_TOKEN: "x".repeat(32),
      DATA_KEY: Buffer.alloc(32, 2).toString("base64"),
      APP_URL: "https://test.example",
      SHOPIFY_API_KEY: "app",
      SHOPIFY_API_SECRET: "test",
    },
    () => ({
      session: { decodeSessionToken: async () => claims },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop,
            isOnline: true,
            accessToken: "verified-staff",
            onlineAccessInfo: info,
          },
        }),
      },
    }),
  );
  for (const tenant of [shop, "foreign.myshopify.com"]) {
    d.run("insert into stores(shop) values(?)", tenant);
    d.run(
      "insert into items(shop,id,title,url,product_gid) values(?,?,'Cotton','https://example.test/products/cotton',?)",
      tenant,
      tenant === shop ? "41" : "42",
      id,
    );
  }
  const old = globalThis.fetch;
  t.after(() => (globalThis.fetch = old));
  const state = { calls: 0, reply: () => ({ product: product() }) };
  globalThis.fetch = async (url, opts) => {
    state.calls++;
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(opts.body);
    assert.equal(query, checks.productStructure);
    assert.deepEqual(variables, { id });
    return Response.json({ data: state.reply() });
  };
  const post = (body = subject, path = "/admin") =>
    request(app).post(path).set("Authorization", "Bearer fixture").send(body);
  return { post, state, user, claims, d, info };
}
test("PS-03-13 Shopify structure read uses the selected shop and excludes bundle identifiers and customer data", async (t) => {
  const { post, state, d } = appFixture(t);
  const result = await post().expect(200);
  assert.match(result.headers["cache-control"], /no-store/);
  assert.deepEqual(result.body, {
    id: "41",
    product: id,
    listing: null,
    bundle: false,
    component: false,
  });
  state.reply = () => ({
    product: product({
      combinedListingRole: "CHILD",
      productComponents: connection({ __typename: "ProductBundleComponent" }),
      productParents: connection({ id: "gid://shopify/Product/9123" }),
    }),
  });
  const blocked = await post().expect(200);
  assert.deepEqual(blocked.body, {
    id: "41",
    product: id,
    listing: "CHILD",
    bundle: true,
    component: true,
  });
  assert.equal(state.calls, 2);
  assert.equal(d.one("select count(*) n from offer_changes").n, 0);
  assert.equal(d.one("select count(*) n from placement_receipts").n, 0);
});
test("PS-03-13 no arbitrary product query, caller impersonation, inactive product or staff scope bypass", async (t) => {
  const { post, user, info, d, state } = appFixture(t);
  await post({ ...subject, id: "42" }).expect(409);
  await post({ ...subject, product: id + "6" }).expect(409);
  await post({ ...subject, shop: "foreign.myshopify.com" }).expect(400);
  await post({ ...subject, product: "gid://shopify/Customer/18" }).expect(400);
  await post({ ...subject, resource: id }, "/admin/plans").expect(400);
  user.account_owner = false;
  await post().expect(403);
  user.account_owner = true;
  const scope = info.associated_user_scope;
  info.associated_user_scope =
    "read_inventory,read_products,read_purchase_options";
  await post().expect(403);
  info.associated_user_scope = scope;
  d.run("update items set url=null where shop=?", shop);
  await post().expect(409);
  assert.equal(state.calls, 0);
});
test("PS-03-13 failed or stale product reads cannot clear an incompatible state", async (t) => {
  const { post, state, d } = appFixture(t);
  for (const row of [
    null,
    product({ id: id + "1" }),
    product({ combinedListingRole: undefined }),
    product({ hasVariantsThatRequiresComponents: null }),
    product({ combinedListingRole: "UNKNOWN" }),
    product({ productParents: { nodes: [] } }),
    product({
      productComponents: { nodes: [], pageInfo: { hasNextPage: true } },
    }),
    product({ productParents: connection(null) }),
  ]) {
    state.reply = () => ({ product: row });
    assert.deepEqual((await post().expect(503)).body, {
      error: "structure_unverified",
    });
  }
  state.reply = () => {
    d.run("update installations set generation='new' where shop=?", shop);
    return { product: product() };
  };
  await post().expect(409);
});
test("PS-03-13 pilot preflight rejects parent, child, bundle, required components and component products before activation", async () => {
  for (const conflict of [
    { combinedListingRole: "PARENT" },
    { combinedListingRole: "CHILD" },
    { hasVariantsThatRequiresComponents: true },
    { productComponents: connection({ __typename: "ProductBundleComponent" }) },
    { productParents: connection({ id: id + "1" }) },
  ]) {
    await assert.rejects(
      checks.requireStandaloneProduct(
        async () => ({ product: product(conflict) }),
        id,
      ),
      /structure_conflict/,
    );
  }
  await checks.requireStandaloneProduct(
    async () => ({ product: product() }),
    id,
  );
  await assert.rejects(
    checks.requireStandaloneProduct(async () => {
      throw Error("provider error");
    }, id),
    /structure_unverified/,
  );
});

const diagnosticHtml = readFileSync(
  new URL("./diagnostics-admin.html", import.meta.url),
  "utf8",
);
const item = (num = "41") => ({
  title: "Cotton Size " + num,
  id: num,
  product_gid: id,
  sku: "SKU-" + num,
  url: "https://example.test/product",
});
const owner = () => ({
  preferences: {},
  canManagePlan: true,
  canEdit: true,
  themeEditorAccess: "owner",
  items: [item(), item("43")],
});
async function ui(t, handler, data = owner()) {
  const { window: w } = new JSDOM(
    "<!doctype html><main></main>" + diagnosticHtml,
    { runScripts: "dangerously", pretendToBeVisual: true },
  );
  t.after(() => w.close());
  const main = w.document.querySelector("main");
  w.renderDiagnostics(main, data, () => false, handler);
  const pane = main.querySelector(".ps-structure");
  if (!pane) return { main };
  pane.open = true;
  await new Promise((r) => w.setTimeout(r, 0));
  return {
    main,
    pane,
    input: pane.querySelector("input"),
    pick: pane.querySelector("select"),
    check: pane.querySelector("button"),
    status: pane.querySelector("[role=status]"),
    event: (name) => new w.Event(name),
    data,
  };
}
const clearResult = {
  product: id,
  id: "41",
  listing: null,
  bundle: false,
  component: false,
};
test("PS-03-13 checked product information requires explicit selection and no automated action", async (t) => {
  const calls = [];
  const h = await ui(t, async (body) => (calls.push({ ...body }), clearResult));
  assert.equal(h.check.disabled, true);
  h.input.value = "SKU-41";
  h.input.dispatchEvent(h.event("input"));
  assert.equal(h.pick.options.length, 2);
  assert.equal(calls.length, 0);
  h.pick.value = "41";
  h.pick.dispatchEvent(h.event("change"));
  await h.check.onclick();
  assert.deepEqual(calls, [subject]);
  assert.match(h.status.textContent, /No Shopify bundle/);
  assert.match(h.status.textContent, /channel|sales/i);
  h.input.value = "";
  h.input.dispatchEvent(h.event("input"));
  assert.equal(h.status.textContent, "");
  assert.equal(h.check.disabled, true);
});
test("PS-03-13 structure results are invalidated on target change, closure or owner loss", async (t) => {
  for (const reason of ["target", "closure", "owner"]) {
    const pending = Promise.withResolvers();
    const h = await ui(t, () => pending.promise);
    h.pick.value = "41";
    h.pick.dispatchEvent(h.event("change"));
    const request = h.check.onclick();
    assert.ok(h.check.disabled);
    if (reason === "target") {
      h.pick.value = "43";
      h.pick.dispatchEvent(h.event("change"));
    } else if (reason === "closure") {
      h.pane.open = false;
      h.pane.dispatchEvent(h.event("toggle"));
    } else h.data.canManagePlan = false;
    pending.resolve(clearResult);
    await request;
    assert.doesNotMatch(h.status.textContent, /No Shopify bundle/);
  }
});
test("PS-03-13 screen distinguishes linked products, partial checks and invalid responses", async (t) => {
  for (const [result, message] of [
    [
      { ...clearResult, listing: "CHILD", bundle: true, component: true },
      /child.*bundle.*component/i,
    ],
    [{ ...clearResult, listing: "PARENT" }, /parent/i],
    [{ ...clearResult, component: true }, /component/i],
    [{ ...clearResult, listing: undefined }, /could not/i],
    [{ ...clearResult, id: "888" }, /could not/i],
    [null, /could not/i],
  ]) {
    const h = await ui(t, async () => result);
    h.pick.value = "41";
    h.pick.dispatchEvent(h.event("change"));
    await h.check.onclick();
    assert.match(h.status.textContent, message);
    assert.equal(h.check.disabled, false);
  }
  for (const patch of [
    { canEdit: false },
    { canManagePlan: false },
    { themeEditorAccess: "unverified" },
    { preferences: null },
  ])
    assert.equal(
      (await ui(t, async () => clearResult, { ...owner(), ...patch })).pane,
      undefined,
    );
});

for (const action of ["protect", "publish"]) {
  test(
    "PS-03-13 " +
      action +
      " rechecks after placement and stops when a sibling becomes a component",
    async (t) => {
      const { post, d, state } = appFixture(t);
      d.run(
        "update stores set token=?,dirty=0 where shop=?",
        vault(Buffer.alloc(32, 2)).seal(shop, {
          accessToken: "offline",
          expires: Date.now() + 999999,
        }),
        shop,
      );
      const data = {
        shop: { currencyCode: "USD" },
        productVariants: {
          nodes: ["41", "44"].map((key) => ({
            id: "gid://shopify/ProductVariant/" + key,
            price: "23.00",
            sku: key,
            displayName: "Cotton / " + key,
            inventoryPolicy:
              action === "publish" && key === "41" ? "CONTINUE" : "DENY",
            sellableOnlineQuantity: 0,
            inventoryItem: { tracked: true },
            sellingPlanGroups: connection(),
            product: {
              id,
              handle: "cotton",
              onlineStoreUrl: "https://example.test/products/cotton",
              requiresSellingPlan: action === "publish",
              variantsCount: { count: 2 },
            },
          })),
          pageInfo: { hasNextPage: false },
        },
      };
      await sync(d, shop, async () => data);
      if (action === "publish")
        for (const key of ["41", "44"])
          d.run("insert into protections(shop,id) values(?,?)", shop, key);
      const when = "2099-03-02";
      checks.saveDraft(
        d,
        shop,
        d.one("select * from items where shop=? and id='41'", shop),
        { id: "41", name: "Cotton", date: when, revision: 0 },
      );
      const g = globalThis.fetch;
      const calls = [];
      globalThis.fetch = async (url, opts) => {
        const payload = JSON.parse(opts.body);
        if (new URL(url).hostname === "placement.example.test") {
          calls.push("inspect");
          state.reply = () => ({
            product: product({ productParents: connection({ id: id + "2" }) }),
          });
          return Response.json({
            ...payload,
            theme: "12",
            total: 1,
            visible: 1,
            mounted: true,
          });
        }
        if (payload.query === catalog) {
          calls.push("sync");
          return Response.json({ data });
        }
        calls.push(
          payload.query === checks.productStructure ? "structure" : "unplanned",
        );
        return g(url, opts);
      };
      const body = {
        action,
        id: "41",
        date: when,
        revision: 1,
        channels: true,
        capacity: true,
      };
      for (const surface of ["/admin", "/admin/plans"]) {
        calls.length = 0;
        const result = await post(
          surface === "/admin" ? body : { ...body, resource: id },
          surface,
        );
        assert.deepEqual(result.body, { error: "structure_conflict" });
        assert.equal(result.status, 409);
        assert.deepEqual(calls, ["sync", "inspect", "sync", "structure"]);
        assert.equal(d.one("select count(*) n from offer_changes").n, 0);
        assert.equal(d.one("select count(*) n from pending_plans").n, 0);
      }
    },
  );
}
