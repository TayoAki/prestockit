import test from "node:test";
import assert from "node:assert/strict";
import { database } from "./db.js";
import { sync } from "./shop.js";
import { verifyPlacement } from "./campaigns.js";

const shop = "orchid.myshopify.com",
  second = "hyacinth.myshopify.com";
function catalog(
  handle = "orchid",
  url = "https://shop.example.test/products/orchid",
  price = "17.00",
  templateSuffix = null,
) {
  return async () => ({
    shop: { currencyCode: "USD" },
    productVariants: {
      pageInfo: { hasNextPage: false },
      nodes: [
        {
          id: "gid://shopify/ProductVariant/1",
          sku: "QA-1",
          price,
          displayName: "Flower",
          inventoryItem: { tracked: true },
          sellableOnlineQuantity: 0,
          inventoryPolicy: "DENY",
          product: {
            id: "gid://shopify/Product/2",
            onlineStoreUrl: url,
            handle,
            templateSuffix,
            variantsCount: { count: 1 },
          },
          sellingPlanGroups: { nodes: [] },
        },
      ],
    },
  });
}
test("PS-01-15 catalog sync invalidates both placement surfaces only for a changed storefront target", async () => {
  for (const next of [
    catalog("new-handle"),
    catalog(undefined, undefined, undefined, "moved"),
    catalog("orchid", "https://second.example.test/products/orchid"),
  ]) {
    const d = database(":memory:");
    for (const tenant of [shop, second]) {
      d.run("insert into stores(shop) values(?)", tenant);
      await sync(d, tenant, catalog());
      const item = d.one("select * from items where shop=? and id='1'", tenant);
      const env = {
        PLACEMENT_URL: "http://127.0.0.1:9851",
        PLACEMENT_TOKEN: "x".repeat(32),
      };
      for (const preview of ["3", null]) {
        const result = await verifyPlacement(
          d,
          tenant,
          item,
          env,
          preview,
          async (_, options) =>
            Response.json({
              ...JSON.parse(options.body),
              theme: preview || "4",
              visible: 1,
              total: 1,
              mounted: true,
            }),
        );
        assert.equal(result.outcome, "verified");
      }
    }
    const count = (tenant) =>
      d.one("select count(*) n from placement_checks where shop=?", tenant).n;
    await sync(d, shop, catalog(undefined, undefined, "23.00"));
    assert.equal(count(shop), 2);
    await sync(d, shop, next);
    assert.equal(count(shop), 0);
    assert.equal(count(second), 2);
    await sync(d, shop, catalog());
    assert.equal(count(shop), 0);
  }
});
