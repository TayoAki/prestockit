import { test } from "node:test";
import assert from "node:assert/strict";
import { database } from "./db.js";
import { sync } from "./shop.js";

test("restarts a broken Shopify pagination snapshot only once", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values('a')");
  const calls = [];
  await sync(d, "a", async (_, { after }) => {
    calls.push(after);
    const id = calls.length;
    return {
      productVariants: {
        nodes: [
          {
            id: String(id),
            displayName: "row",
            sellableOnlineQuantity: 0,
            inventoryPolicy: "DENY",
            inventoryItem: { tracked: true },
            product: { onlineStoreUrl: "https://example.org" },
          },
        ],
        pageInfo: { hasNextPage: id < 3, endCursor: id === 1 ? "next" : null },
      },
    };
  });
  assert.deepEqual(calls, [null, "next", null]);
  assert.deepEqual(
    d.all("select id from items").map((x) => x.id),
    ["3"],
  );
});
