import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { entitlement } from "./billing.js";

test("public Free membership is shop-bound and rechecked after cancellation and reinstall", async () => {
  const env = {
    PARTNER_ID: "123",
    PARTNER_TOKEN: "fixture",
    APP_ID: "456",
    APP_HANDLE: "prestockit",
    BETA_PLAN: "free",
  };
  const shop = {
    id: "gid://shopify/Shop/11",
    myshopifyDomain: "qa.myshopify.com",
  };
  const item = {
    handle: "free",
    price: { currency: "USD", amount: "0.00", active: true },
  };
  const check = async (activeSubscription) =>
    entitlement(
      env,
      shop.myshopifyDomain,
      async () => ({ shop }),
      async () => Response.json({ data: { activeSubscription } }),
    );
  const valid = { shop, items: [item] };
  const missing = await check(null);
  assert.equal(missing.allowed, false);
  assert.equal(
    missing.url,
    "https://admin.shopify.com/store/qa/charges/prestockit/pricing_plans",
  );
  assert.ok((await check(valid)).allowed);
  for (const invalid of [
    null,
    { shop: { ...shop, id: "gid://shopify/Shop/22" }, items: [item] },
    { shop, items: [{ ...item, handle: "shopify-test" }] },
    { shop, items: [{ ...item, price: { ...item.price, amount: "0.01" } }] },
  ])
    assert.equal((await check(invalid)).allowed, false);
  assert.ok((await check(valid)).allowed);
});
for (const [root, price] of [
  ["/fr-ca/", "16,00 $ CAD"],
  ["/de/", "11,50 €"],
  ["/ja/", "¥1,899"],
]) {
  test(
    "preorder preserves theme price and localized cart path " + root,
    async (t) => {
      const block = readFileSync(
        "extensions/preorder/blocks/preorder.liquid",
        "utf8",
      )
        .split("{% schema")[0]
        .replace("{{ section.id | escape }}", "test")
        .replace("{{ routes.root_url | escape }}", root)
        .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options");
      const { window: w } = new JSDOM(
        '<span id="price">' +
          price +
          '</span><form id="product-form-test"><input name="id" value="10"></form>' +
          block,
        { url: "https://example.test" + root, runScripts: "outside-only" },
      );
      t.after(() => w.close());
      let cart;
      w.fetch = async (url, opts) => {
        if (url.pathname.endsWith("/status"))
          return Response.json({ plan: "22", eta: "2099-01-10" });
        cart = { path: url.pathname, item: JSON.parse(opts.body).items[0] };
        return Response.json({ items: [{}] });
      };
      w.eval(readFileSync("extensions/preorder/assets/stock.js", "utf8"));
      await new Promise((r) => setImmediate(r));
      const panel = w.document.querySelector("stock-options");
      await panel.submit(true);
      assert.equal(cart.path, root + "cart/add.js");
      assert.equal(cart.item.selling_plan, "22");
      assert.deepEqual(Object.keys(cart.item).sort(), [
        "id",
        "properties",
        "quantity",
        "selling_plan",
      ]);
      assert.equal(w.document.querySelector("#price").textContent, price);
    },
  );
}

test("scheduled cancellation preserves the current cycle and directs reinstalled shops to renewal", async () => {
  const env = {
    PARTNER_ID: "123",
    PARTNER_TOKEN: "fixture",
    APP_ID: "456",
    APP_HANDLE: "prestockit",
    BETA_PLAN: "free",
  };
  const shop = {
    id: "gid://shopify/Shop/11",
    myshopifyDomain: "qa.myshopify.com",
  };
  const active = {
    shop,
    items: [
      {
        handle: "free",
        price: { currency: "USD", amount: "0.0", active: true },
      },
    ],
    cancelAtEndOfCycle: true,
  };
  const check = (sub) =>
    entitlement(
      env,
      shop.myshopifyDomain,
      async () => ({ shop }),
      async (u, options) => {
        assert.match(JSON.parse(options.body).query, /cancelAtEndOfCycle/);
        return Response.json({ data: { activeSubscription: sub } });
      },
    );
  const current = await check(active);
  assert.equal(current.allowed, true);
  assert.equal(current.ending, true);
  assert.match(current.mode, /ends after this billing cycle/);
  assert.match(current.url, /pricing_plans$/);
  assert.equal(
    (await check({ ...active, cancelAtEndOfCycle: false })).ending,
    false,
  );
  assert.equal((await check(null)).allowed, false);
  assert.equal(
    (await check({ ...active, shop: { ...shop, id: "other" } })).ending,
    false,
  );
});
