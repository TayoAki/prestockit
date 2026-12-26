import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { build } from "./server.js";
import { vault } from "./db.js";
import { sync } from "./shop.js";

const blue = "blue.myshopify.com",
  green = "green.myshopify.com";
const scope = "write_products,read_inventory,write_purchase_options";

async function setup(t, enabled = "1") {
  const key = Buffer.alloc(32, 7);
  const env = {
    APP_URL: "https://example.test",
    CAMPAIGN_TOOLS: enabled,
    DASHBOARD_TOOLS: "1",
    DATA_KEY: key.toString("base64"),
    DB_PATH: ":memory:",
    SHOPIFY_API_KEY: "client",
    SHOPIFY_API_SECRET: "qa",
    BETA_PLAN: "free",
    PARTNER_ID: "9",
    APP_ID: "8",
    APP_HANDLE: "fixture",
    PARTNER_TOKEN: "fake",
  };
  const identity = {
    owner: true,
    verified: true,
    staff: 5,
    permissions: scope,
    ending: false,
    billed: true,
    exp: Math.floor(Date.now() / 1000) + 360,
  };
  const exchanges = [],
    calls = [];
  const { app, d } = build(env, () => ({
    session: {
      decodeSessionToken: async (shop) => ({
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        sub: String(identity.staff),
        aud: "client",
        exp: identity.exp,
      }),
    },
    auth: {
      tokenExchange: async ({ shop }) => {
        exchanges.push(shop);
        return {
          session: {
            shop,
            accessToken: "online",
            isOnline: true,
            onlineAccessInfo: {
              associated_user: {
                id: identity.staff,
                account_owner: identity.owner,
                email_verified: identity.verified,
                email: "qa@example.test",
              },
              associated_user_scope: identity.permissions,
            },
          },
        };
      },
    },
  }));
  const prior = globalThis.fetch;
  t.after(() => (globalThis.fetch = prior));
  globalThis.fetch = async (url, opts) => {
    const { query, variables } = JSON.parse(opts.body);
    const { hostname } = new URL(url);
    calls.push(query.split(/[ ({]/)[1]);
    let data;
    if (query.startsWith("query Subscription")) {
      assert.equal(hostname, "partners.shopify.com");
      const domain = variables.shopId.endsWith("/9") ? blue : green;
      if (identity.entitlementCheck) identity.entitlementCheck();
      data = {
        activeSubscription: identity.billed
          ? {
              shop: { id: variables.shopId, myshopifyDomain: domain },
              cancelAtEndOfCycle: identity.ending,
              items: [
                {
                  handle: "free",
                  price: { active: true, amount: "0", currency: "USD" },
                },
              ],
            }
          : null,
      };
    } else {
      assert.ok([blue, green].includes(hostname));
      if (query.startsWith("query Store"))
        data = {
          shop: {
            id: "gid://shopify/Shop/" + (hostname === blue ? "9" : "10"),
          },
        };
      else if (query.startsWith("query Hooks"))
        data = {
          webhookSubscriptions: {
            nodes: [{ uri: env.APP_URL + "/hooks/inventory" }],
          },
        };
      else if (query.startsWith("query VariantLocationLevels")) {
        data = {
          productVariant: {
            id: variables.id,
            product: { id: "gid://shopify/Product/8" },
            sellableOnlineQuantity: 0,
            inventoryItem: {
              tracked: true,
              id: "gid://shopify/InventoryItem/80",
              inventoryLevels: {
                nodes: ["18446744073709551615", "5"].map((k, i) => ({
                  location: { id: "gid://shopify/Location/" + k },
                  quantities: [
                    { name: "incoming", quantity: 9 },
                    { name: "available", quantity: i ? 0 : -1 },
                    { name: "committed", quantity: 2 },
                  ],
                })),
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        };
      } else if (query.startsWith("query ProductStructure")) {
        const empty = { nodes: [], pageInfo: { hasNextPage: false } };
        data = {
          product: {
            id: variables.id,
            combinedListingRole: identity.listing ?? null,
            hasVariantsThatRequiresComponents: false,
            productComponents: empty,
            productParents: empty,
          },
        };
      } else if (query.startsWith("query Access"))
        data = { currentAppInstallation: { accessScopes: [] } };
      else throw Error("Unexpected Shopify operation");
    }
    return Response.json({ data });
  };
  async function install(shop) {
    d.run(
      "insert into stores(shop,token,dirty) values(?,?,0)",
      shop,
      vault(key).seal(shop, {
        accessToken: "offline",
        expires: Date.now() + 999999,
      }),
    );
    await sync(d, shop, async () => ({
      shop: { currencyCode: "USD" },
      productVariants: {
        nodes: ["1", "2"].map((id) => ({
          id: "gid://shopify/ProductVariant/" + id,
          inventoryItem: { tracked: true },
          sku: "0000" + id,
          price: "40.00",
          displayName: "Cotton / " + id,
          inventoryPolicy: "DENY",
          sellingPlanGroups: { nodes: [] },
          sellableOnlineQuantity: 0,
          product: {
            id: "gid://shopify/Product/8",
            publishedAt: "2026-01-01",
            handle: "cotton",
            requiresSellingPlan: false,
            variantsCount: { count: 2 },
          },
        })),
        pageInfo: { hasNextPage: false },
      },
    }));
  }
  await install(blue);
  await install(green);
  const post = (body, shop = blue, path = "/admin") =>
    request(app)
      .post(path)
      .set("Authorization", "Bearer " + shop)
      .send(body);
  const load = async (shop = blue) =>
    (await post({ action: "load" }, shop).expect(200)).body.catalogExportProof;
  const download = (proof, shop = blue) =>
    post({ action: "catalogExport", proof }, shop);
  return { app, post, load, download, d, identity, exchanges, calls, install };
}

test("PS-03-18 each catalog download exchanges fresh online credentials and returns only a private confirmation", async (t) => {
  const { load, download, exchanges, calls } = await setup(t);
  const proof = await load();
  assert.match(proof, /^[0-9a-f]{64}$/);
  exchanges.length = 0;
  calls.length = 0;
  const result = await download(proof).expect(200);
  assert.deepEqual(result.body, { catalogExport: true, proof });
  assert.match(result.headers["cache-control"], /no-store/);
  assert.deepEqual(exchanges, [blue]);
  assert.deepEqual(calls, ["Store", "Subscription"]);
});

test("PS-03-18 owner loss, unverified account, reduced permissions or an ended free plan close an open catalog export", async (t) => {
  const { load, download, identity } = await setup(t);
  const proof = await load();
  for (const change of [
    { owner: false },
    { verified: false },
    { permissions: "read_products,read_inventory,read_purchase_options" },
    { ending: true },
    { billed: false },
  ]) {
    const baseline = { ...identity };
    Object.assign(identity, change);
    await download(proof).expect(403);
    assert.equal(await load(), undefined);
    Object.assign(identity, baseline);
  }
});

test("PS-03-18 catalog export is unavailable outside campaign tools", async (t) => {
  const { load, download } = await setup(t, "0");
  const proof = "0".repeat(64);
  await download(proof).expect(404);
  assert.equal(await load(), undefined);
});

test("PS-03-18 a current owner cannot reuse a proof from a different shop, operator or installation", async (t) => {
  const { load, download, d, identity, install } = await setup(t);
  const proof = await load();
  await download(proof, green).expect(409);
  identity.staff = 6;
  await download(proof).expect(409);
  identity.staff = 5;
  d.run("delete from stores where shop=?", blue);
  const gap = await download(proof).expect(409);
  assert.deepEqual(gap.body, { error: "catalog_changed" });
  assert.equal(d.one("select count(*) n from stores where shop=?", blue).n, 0);
  await install(blue);
  await download(proof).expect(409);
  await download(await load()).expect(200);
});

test("PS-03-18 rejects extra fields, malformed proofs, product-action context, altered confirmation and expired session", async (t) => {
  const { post, load, download, identity } = await setup(t);
  const proof = await load();
  for (const value of ["z".repeat(64), "0".repeat(63), null, 42, undefined])
    await download(value).expect(400);
  await post({ action: "catalogExport", proof, shop: green }).expect(400);
  await post({ action: "catalogExport", proof, id: "1" }).expect(400);
  await post(
    { action: "catalogExport", proof, resource: "gid://shopify/Product/8" },
    blue,
    "/admin/plans",
  ).expect(400);
  await download("0".repeat(64)).expect(409);
  identity.exp = 1;
  await download(proof).expect(401);
});

test("PS-03-18 a modified field, a removed row, an old sync or pending inventory invalidates review", async (t) => {
  const { load, download, d } = await setup(t);
  for (const sql of [
    "update items set title='Other'",
    "update catalog_meta set sku='Other'",
    "update catalog_meta set price='20.00'",
    "update catalog_meta set currency='CAD'",
    "update items set product_gid='gid://shopify/Product/700'",
    "update items set stock=5",
    "update items set url=null",
  ]) {
    const proof = await load();
    d.run(sql + " where shop=? and id='2'", blue);
    await download(proof).expect(409);
  }
  const current = await load();
  d.run("update items set stock=4 where shop=?", green);
  await download(current).expect(200);
  d.run(
    "insert into inventory_events(shop,event,received) values(?,'event',?)",
    blue,
    Date.now(),
  );
  await download(current).expect(409);
  d.run(
    "update inventory_events set processed=? where shop=?",
    Date.now(),
    blue,
  );
  d.run(
    "update catalog_health set attempted=?,completed=? where shop=?",
    Date.now() - 610000,
    Date.now() - 600001,
    blue,
  );
  assert.equal(await load(), undefined);
  await download(current).expect(409);
});

test("PS-03-18 scope snapshot and session are checked again after asynchronous billing", async (t) => {
  const { load, download, d, identity } = await setup(t);
  const proof = await load();
  identity.entitlementCheck = () =>
    d.run("update items set stock=15 where shop=?", blue);
  await download(proof).expect(409);
  identity.entitlementCheck = undefined;
  const fresh = await load();
  const previous = Date.now;
  identity.entitlementCheck = () => {
    Date.now = () => previous() + 361000;
  };
  try {
    await download(fresh).expect(401);
  } finally {
    Date.now = previous;
  }
});

test("PS-03-18 new inventory work and failed sync keep an old tab from downloading a misleading count", async (t) => {
  const { d, download, load } = await setup(t);
  const proof = await load();
  d.run("update stores set dirty=1 where shop=?", blue);
  assert.equal(await load(), undefined);
  await download(proof).expect(409);
  d.run("update stores set dirty=0 where shop=?", blue);
  for (const state of ["syncing", "failed"]) {
    d.run("update catalog_health set state=? where shop=?", state, blue);
    assert.equal(await load(), undefined);
    await download(proof).expect(409);
  }
  d.run(
    "update catalog_health set state='ready',attempted=completed+1 where shop=?",
    blue,
  );
  await download(proof).expect(409);
  d.run(
    "update catalog_health set attempted=completed,completed=? where shop=?",
    Date.now() + 50000,
    blue,
  );
  await download(proof).expect(409);
});

// Run separately against the assembled app. All requests are intercepted
// locally. Only synthetic product data can enter a browser download.
if (process.env.PS_PLAYWRIGHT_MODULE) {
  const { createRequire } = await import("node:module");
  const { chromium, webkit } = createRequire(import.meta.url)(
    process.env.PS_PLAYWRIGHT_MODULE,
  );
  const { readFile } = await import("node:fs/promises");
  for (const engine of [chromium, webkit]) {
    test(
      "PS-03-13/18 " +
        engine.name() +
        " checks locations, reads product conflicts and revalidates owner CSV permissions before any download",
      async (t) => {
        const { app, identity, post } = await setup(t);
        const shell = (
          await request(app)
            .get("/?shop=" + blue)
            .expect(200)
        ).text;
        const browser = await engine.launch(
          engine === chromium
            ? { channel: "chrome", chromiumSandbox: true }
            : {},
        );
        t.after(() => browser.close());
        for (const width of [320, 390, 1366]) {
          identity.owner = true;
          identity.listing = null;
          const page = await browser.newPage({
            viewport: { width, height: 850 },
            serviceWorkers: "block",
            acceptDownloads: true,
          });
          page.setDefaultTimeout(4500);
          const failures = [],
            downloads = [],
            actions = [];
          page.on("pageerror", (e) => failures.push(e.name));
          page.on("download", (d) => downloads.push(d));
          await page.addInitScript(() => {
            window.shopify = { idToken: async () => "fixture" };
          });
          await page.route("**/*", async (route) => {
            const req = route.request();
            if (req.url() === "https://example.test/" && req.method() === "GET")
              return route.fulfill({
                body: shell,
                contentType: "text/html; charset=utf-8",
              });
            if (
              req.url() !== "https://example.test/admin" ||
              req.method() !== "POST"
            )
              return route.abort();
            const body = req.postDataJSON();
            actions.push(body.action);
            const response = await post(body);
            return route.fulfill({
              status: response.status,
              body: response.text,
              contentType: response.headers["content-type"],
            });
          });
          await page.goto("https://example.test/");
          const pane = page.locator(".ps-structure");
          await pane.locator("summary").press("Enter");
          await pane.getByLabel("Variant to check").selectOption("1");
          const pressCheck = () =>
            pane
              .getByRole("button", { name: "Check product in Shopify" })
              .press("Enter");
          await pressCheck();
          await pane.getByText(/No Shopify bundle/).waitFor();
          identity.listing = "PARENT";
          await pressCheck();
          await pane.getByText(/Combined Listing parent/).waitFor();
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            "overflow at " + width,
          );
          await pane.locator("summary").press("Enter");
          const levels = page.locator(".ps-stock-levels");
          await levels.locator("summary").press("Enter");
          const variant = levels.getByLabel("Inventory variant");
          await variant.selectOption("1");
          await levels
            .getByRole("button", { name: "Check inventory in Shopify" })
            .press("Enter");
          await levels.getByText(/0 sellable online/).waitFor();
          assert.equal(await levels.locator("dl").count(), 2);
          assert.deepEqual(await levels.locator("dd").allTextContents(), [
            "-1",
            "2",
            "9",
            "0",
            "2",
            "9",
          ]);
          assert.ok(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            "inventory overflow at " + width,
          );
          await variant.selectOption("2");
          assert.equal(await levels.locator("dl").count(), 0);
          await levels.locator("summary").press("Enter");
          const box = page.locator(".ps-catalog-csv");
          await box.locator("summary").press("Enter");
          const review = async () => {
            await box
              .getByRole("button", { name: "Review catalog export" })
              .press("Enter");
            await box.getByRole("checkbox").press("Space");
          };
          const download = () =>
            box
              .getByRole("button", { name: "Download catalog CSV" })
              .press("Enter");
          await review();
          const [file] = await Promise.all([
            page.waitForEvent("download"),
            download(),
          ]);
          const csv = await readFile(await file.path(), "utf8");
          assert.match(csv, /Cotton \/ 1/);
          assert.equal(csv.trim().split("\n").length, 3);
          await file.delete();
          await review();
          identity.owner = false;
          await download();
          await box.waitFor({ state: "detached" });
          assert.equal(downloads.length, 1);
          assert.deepEqual(actions, [
            "load",
            "productStructure",
            "productStructure",
            "inventoryByLocation",
            "catalogExport",
            "catalogExport",
          ]);
          assert.deepEqual(failures, []);
          await page.close();
        }
      },
    );
  }
}
