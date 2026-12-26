import test from "node:test";
import assert from "node:assert/strict";
import { database } from "./db.js";
import { notifications } from "./alerts.js";
import { catalog, family, sync } from "./shop.js";

const shop = "orchid.myshopify.com";
const product = (id = "10", count = 2) => ({
  id: "gid://shopify/Product/" + id,
  status: "ACTIVE",
  handle: "orchid-" + id,
  templateSuffix: null,
  onlineStoreUrl: "https://example.test/products/orchid-" + id,
  publishedAt: "2026-01-01T00:00:00Z",
  requiresSellingPlan: false,
  variantsCount: { count },
});
const row = (id, p = product(), tracked = true) => ({
  id: "gid://shopify/ProductVariant/" + id,
  displayName: "Orchid " + id,
  sku: "V" + id,
  price: "12.00",
  selectedOptions: [{ name: "Size", value: String(id) }],
  sellingPlanGroups: { nodes: [] },
  inventoryItem: { tracked },
  sellableOnlineQuantity: 0,
  inventoryPolicy: "DENY",
  product: p,
});
const page = (nodes, endCursor = null) => ({
  shop: { currencyCode: "USD" },
  productVariants: { nodes, pageInfo: { hasNextPage: !!endCursor, endCursor } },
});
function direct(p, ...nodes) {
  return {
    shop: { currencyCode: "USD" },
    product: { ...p, variants: { nodes, pageInfo: { hasNextPage: false } } },
  };
}
function setup(t) {
  let raw;
  const d = database(":memory:", [(db) => (raw = db)]);
  t.after(() => raw.close());
  d.run("insert into stores(shop) values(?)", shop);
  const visible = () =>
    d
      .all(
        "select id from items where shop=? and url is not null order by id",
        shop,
      )
      .map((r) => r.id);
  const eligible = (id) =>
    family(
      d,
      shop,
      d.one("select * from items where shop=? and id=?", shop, id),
    );
  const run = async (pages, answer) => {
    const reads = [],
      writes = [];
    const handler = {
      ...d,
      run(q, ...args) {
        if (/insert into (items|catalog_meta)\(/i.test(q)) writes.push(args[1]);
        return d.run(q, ...args);
      },
    };
    await sync(handler, shop, async (q, v) => {
      reads.push([q, v]);
      if (q === catalog) return pages.shift();
      return await answer(q, v);
    });
    return { reads, writes };
  };
  return { d, run, visible, eligible };
}

test("a newly published tracked product gets one direct read after all pages, then one atomic snapshot", async (t) => {
  const { d, run, visible, eligible } = setup(t);
  const first = row(1),
    other = row(3, product("11", 1));
  const fresh = { ...first, price: "16.50", displayName: "New title" };
  const { reads, writes } = await run(
    [page([first], "next"), page([other])],
    async () => {
      assert.deepEqual(visible(), []);
      assert.equal(d.one("select state from catalog_health").state, "syncing");
      return direct(product(), fresh, row(2));
    },
  );
  assert.deepEqual(visible(), ["1", "2", "3"]);
  assert.equal(reads.length, 3);
  assert.equal(reads[1][1].after, "next");
  assert.match(reads[2][0], /^query CatalogFamily\b/);
  assert.deepEqual(reads[2][1], { id: product().id, first: 2 });
  assert.deepEqual(writes.sort(), ["1", "1", "2", "2", "3", "3"]);
  assert.equal(
    d.one("select price from catalog_meta where id='1'").price,
    "16.50",
  );
  assert.equal(
    d.one("select title from items where id='1'").title,
    "New title",
  );
  assert.equal(eligible("1").length, 2);
  assert.equal(d.one("select state from catalog_health").state, "ready");
});

test("all siblings count before filtering, including untracked rows on another page", async (t) => {
  const { run, visible, eligible } = setup(t);
  const privateProduct = {
    ...product("20"),
    onlineStoreUrl: null,
    publishedAt: null,
  };
  const { reads } = await run([
    page(
      [row(1, product(), false), row(3, product("11")), row(5, privateProduct)],
      "next",
    ),
    page([
      row(2),
      row(4, product("11")),
      row(6, product("21"), false),
      row(7, product("22", 101)),
    ]),
  ]);
  assert.equal(reads.length, 2);
  assert.deepEqual(visible(), ["2", "3", "4", "7"]);
  assert.equal(eligible("2").length, 0);
  assert.equal(eligible("3").length, 2);
  assert.equal(eligible("7").length, 0);
});

test("a direct result must represent a complete consistent family or remain ineligible", async (t) => {
  const { run, visible, eligible, d } = setup(t);
  const foreign = row(3, product("11", 1));
  const source = () => direct(product(), row(1), row(2));
  const cases = [
    () => null,
    () => {
      const data = source();
      delete data.product.templateSuffix;
      return data;
    },
    () => {
      const data = source();
      data.product.onlineStoreUrl = {};
      return data;
    },
    () => {
      throw Error("Shopify unavailable");
    },
    () => direct(product(), row(1)),
    () => direct(product(), row(1), row(1)),
    () => direct(product(), row(2), row(4)),
    () => direct(product(), row(1), foreign),
    () => direct(product(), row(1), row(3)),
    () => direct(product("20"), row(1), row(2)),
    () => direct(product("10", 3), row(1), row(2)),
    () => direct({ ...product(), status: "DRAFT" }, row(1), row(2)),
    () =>
      direct(
        { ...product(), onlineStoreUrl: null, publishedAt: null },
        row(1),
        row(2),
      ),
    () => ({ ...source(), shop: { currencyCode: "EUR" } }),
    () => {
      const data = source();
      data.product.variants.pageInfo.hasNextPage = true;
      return data;
    },
    () => {
      const data = source();
      delete data.product.variants.nodes[1].inventoryItem;
      return data;
    },
    () => {
      const data = source();
      delete data.product.variants.nodes[1].sellingPlanGroups;
      return data;
    },
  ];
  for (const answer of cases) {
    const { reads } = await run([page([row(1), foreign])], answer);
    assert.equal(reads.length, 2);
    assert.deepEqual(visible(), ["1", "3"]);
    assert.equal(eligible("1").length, 0);
    assert.equal(eligible("3").length, 1);
    assert.equal(d.one("select state from catalog_health").state, "ready");
  }
});

test("repairs are bounded across multiple incomplete products and retain pending plan state", async (t) => {
  const { run, visible, eligible, d } = setup(t);
  await run([page([row(1), row(2)])]);
  d.run(
    "insert into pending_plans(shop,id,code,eta,created) values(?,?,?,?,?)",
    shop,
    "1",
    "qa-pending",
    "2099-01-01",
    Date.now(),
  );
  const { reads } = await run([page([row(1), row(3, product("11"))])], () =>
    direct(product(), row(1), row(2)),
  );
  assert.equal(reads.length, 2);
  assert.deepEqual(visible(), ["1", "2", "3"]);
  assert.equal(eligible("1").find((x) => x.id === "1").pending, 1);
  assert.equal(eligible("3").length, 0);
  const next = await run([page([row(1)])], () =>
    direct(product(), row(1), row(2, product(), false)),
  );
  assert.equal(next.reads.length, 2);
  assert.deepEqual(visible(), ["1"]);
  assert.equal(eligible("1").length, 0);
});

test("a late sibling read cannot overwrite a newer successful sync", async (t) => {
  const { run, visible, d } = setup(t);
  await assert.rejects(
    run([page([row(1)])], async () => {
      await run([page([row(3, product("11", 1))])]);
      return direct(product(), row(1), row(2));
    }),
    /superseded/,
  );
  assert.deepEqual(visible(), ["3"]);
  assert.equal(d.one("select state from catalog_health").state, "ready");
});

test("the inventory worker consumes only its own dirty marker and never loops on a pending direct read", async (t) => {
  const { d, eligible } = setup(t);
  const worker = notifications(d, null, {}, () =>
    assert.fail("unexpected delivery"),
  );
  const dirty = () =>
    d.one("select dirty from stores where shop=?", shop).dirty;
  let scans = 0,
    repairs = 0;
  const g = async (query) => {
    if (query === catalog) {
      scans++;
      return page([row(1)]);
    }
    repairs++;
    if (repairs === 1) {
      // Another product webhook arrives while the direct query is in flight.
      d.run("update stores set dirty=dirty+1 where shop=?", shop);
      return direct(product(), row(1));
    }
    throw Error("index still pending");
  };
  await worker.tick(shop, g);
  assert.equal(dirty(), 1);
  assert.equal(eligible("1").length, 0);
  await worker.tick(shop, g);
  assert.equal(dirty(), 0);
  assert.equal(eligible("1").length, 0);
  await worker.tick(shop, g);
  assert.deepEqual({ scans, repairs }, { scans: 2, repairs: 2 });
});

test("a stale single-variant count cannot bypass launch checks while another sibling is pending", async (t) => {
  const { run, visible, eligible } = setup(t);
  const current = product("10", 3);
  const { reads } = await run(
    [page([row(1, product("10", 1))], "next"), page([row(2, current)])],
    () => direct(current, row(1), row(2)),
  );
  assert.equal(reads.length, 3);
  assert.deepEqual(visible(), ["1", "2"]);
  assert.equal(eligible("1").length, 0);
  assert.equal(eligible("2").length, 0);
});
