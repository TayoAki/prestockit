import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { database } from "./db.js";
import { sync } from "./shop.js";
import { build } from "./server.js";
import {
  targetTags,
  targetCollection,
  targetVariants,
  targetDrafts,
} from "./targeting.js";

const shop = "primary.myshopify.com",
  second = "second.myshopify.com";
const key = Buffer.alloc(32, 5).toString("base64");
const command = {
  action: "targetDrafts",
  mode: "preview",
  kind: "collection",
  value: "42",
  date: "2099-04-02",
  name: "April batch",
};
const tag = { ...command, kind: "tag", value: " baLLE\u0301t " };
const commit = (preview, payload = command) => ({
  ...payload,
  mode: "save",
  selection: preview.selection,
  reviewed: true,
});
const info = { currencyCode: "USD" };
const pageInfo = { hasNextPage: false };

async function fixture(d = database(":memory:")) {
  const products = [1, 2, 3].map((n) => ({
    id: "gid://shopify/Product/" + n,
    title: "Style " + n,
    status: "ACTIVE",
    handle: "style-" + n,
    templateSuffix: null,
    onlineStoreUrl: "https://" + shop + "/products/style-" + n,
    publishedAt: "2025-11-09T00:00:00Z",
    requiresSellingPlan: false,
    variantsCount: { count: n === 1 ? 2 : 1 },
    tags: [["Ballét"], ["Ballét heels"], ["New"]][n - 1],
  }));
  const variants = [1, 1, 2, 3].map((product, index) => ({
    id: "gid://shopify/ProductVariant/" + (11 + index),
    sku: "S-" + index,
    price: "20.00",
    displayName: "Style " + product + " / " + index,
    selectedOptions: [{ name: "Size", value: String(index) }],
    product: products[product - 1],
    inventoryItem: { tracked: true },
    inventoryPolicy: "DENY",
    sellableOnlineQuantity: index === 3 ? 5 : 0,
    sellingPlanGroups: { nodes: [] },
  }));
  const members = [products[0], products[2]];
  const calls = [];
  const reader = async (query, variables) => {
    calls.push({ query, variables });
    if (query === targetTags)
      return { shop: info, products: { nodes: products, pageInfo } };
    if (query === targetCollection) {
      assert.equal(variables.id, "gid://shopify/Collection/42");
      return {
        shop: info,
        collection: {
          id: variables.id,
          title: "April selections",
          products: { nodes: members, pageInfo },
        },
      };
    }
    assert.equal(query, targetVariants);
    return {
      nodes: variables.ids.map((id) => variants.find((v) => v.id === id)),
    };
  };
  for (const name of [shop, second]) {
    d.run("INSERT INTO stores(shop) VALUES(?)", name);
    await sync(d, name, async () => ({
      shop: info,
      productVariants: { nodes: variants, pageInfo },
    }));
  }
  const run = (
    body = command,
    actor = "user-A",
    tenant = shop,
    transport = reader,
  ) => targetDrafts(d, tenant, actor, key, transport, body);
  const drafts = () =>
    d.all(
      "SELECT shop,id,revision,name,date FROM draft_history ORDER BY shop,id",
    );
  return { d, products, variants, members, calls, reader, run, drafts };
}

test("PS-03-16 collection membership additions require a fresh delta and one explicit confirmation", async () => {
  const { d, members, products, calls, run, drafts } = await fixture();
  const first = await run();
  assert.deepEqual(first.added, ["1", "3"]);
  assert.equal(first.eligible, 2);
  assert.match(first.rows.at(-1).reason, /sold out/);
  assert.equal(drafts().length, 0);
  members.push(products[1]);
  await assert.rejects(run(commit(first)), /preview_changed/);
  assert.equal(drafts().length, 0);
  members.splice(1, 1);
  const secondPreview = await run();
  assert.deepEqual(secondPreview.added, ["2"]);
  assert.deepEqual(secondPreview.removed, ["3"]);
  assert.equal(secondPreview.eligible, 3);
  const result = await run(commit(secondPreview));
  assert.equal(result.saved, 3);
  assert.deepEqual(result.ids, ["11", "12", "13"]);
  assert.equal(drafts().length, 3);
  assert.ok(
    drafts().every(
      (row) =>
        row.shop === shop && row.revision === 1 && row.name === command.name,
    ),
  );
  await assert.rejects(run(commit(secondPreview)), /preview_changed/);
  const third = await run();
  assert.equal(third.selection, null);
  assert.ok(third.rows.every((r) => r.reason === "Existing draft kept."));
  assert.equal(d.all("select * from plans").length, 0);
  assert.equal(d.all("select * from protections").length, 0);
  assert.ok(calls.every((c) => c.query.startsWith("query ")));
});

test("PS-03-17 exact normalized tags exclude partial strings and disappear without touching sold orders", async () => {
  const { d, products, run, drafts } = await fixture();
  d.run("insert into orders(shop,id,units) values(?,?,?)", shop, "121", 3);
  const first = await run(tag);
  assert.equal(first.matched, 1);
  assert.deepEqual(first.added, ["1"]);
  products[0].tags = ["Ballétic"];
  await assert.rejects(run(commit(first, tag)), /preview_changed/);
  const empty = await run(tag);
  assert.deepEqual(empty.removed, ["1"]);
  assert.equal(empty.eligible, 0);
  assert.equal(empty.selection, null);
  assert.equal(drafts().length, 0);
  products[1].tags.push(" BALLÉT ");
  const next = await run(tag);
  assert.deepEqual(next.added, ["2"]);
  assert.equal((await run(commit(next, tag))).saved, 1);
  products[1].tags = [];
  assert.deepEqual((await run(tag)).removed, ["2"]);
  assert.deepEqual(
    drafts().map((d) => d.id),
    ["13"],
  );
  assert.equal(
    d.one("select units from orders where shop=? and id='121'", shop).units,
    3,
  );
  assert.ok(
    !JSON.stringify(d.all("select * from draft_targets")).includes("user-A"),
  );
});

test("PS-03-16 preview is single-use, tenant and editor bound, scoped to name, day, generation and inventory", async () => {
  const { d, variants, run, drafts } = await fixture();
  const proof = commit(await run());
  await assert.rejects(run(proof, "user-B"), /preview_changed/);
  await assert.rejects(run(proof, "user-A", second), /preview_changed/);
  await assert.rejects(
    run({ ...proof, reviewed: undefined }),
    /preview_changed/,
  );
  await assert.rejects(run({ ...proof, ids: ["14"] }), /Unrecognized key/);
  await assert.rejects(run({ ...proof, name: "Changed" }), /preview_changed/);
  await assert.rejects(run(proof), /preview_changed/);
  const time = commit(await run());
  d.run("update draft_targets set checked=checked-300001");
  await assert.rejects(run(time), /preview_changed/);
  const generation = commit(await run());
  d.run("update catalog_health set completed=completed+1 where shop=?", shop);
  await assert.rejects(run(generation), /preview_changed/);
  const live = commit(await run());
  variants[1].sellableOnlineQuantity = 1;
  await assert.rejects(run(live), /preview_changed/);
  assert.equal((await run()).eligible, 0);
  variants[1].sellableOnlineQuantity = 0;
  const next = commit(await run());
  d.run("update installations set generation='new' where shop=?", shop);
  await assert.rejects(run(next), /preview_changed/);
  const latest = commit(await run());
  d.run("delete from stores where shop=?", shop);
  assert.equal(d.all("select * from draft_targets").length, 0);
  await assert.rejects(run(latest), /targeting_unavailable/);
  assert.equal(drafts().length, 0);
});

test("PS-03-16/17 a tag removed during the final inventory check invalidates the whole save", async () => {
  const { products, run, drafts, reader } = await fixture();
  const preview = await run(tag);
  const concurrentUpdate = async (query, v) => {
    const data = await reader(query, v);
    if (query === targetVariants) products[0].tags = [];
    return data;
  };
  await assert.rejects(
    run(commit(preview, tag), "user-A", shop, concurrentUpdate),
    /preview_changed/,
  );
  assert.equal(drafts().length, 0);
  products[0].tags = ["Ballét"];
  await assert.rejects(run(commit(preview, tag)), /preview_changed/);
});

test("PS-03-16/17 partial or malformed Shopify results fail closed and fail before saving anything", async () => {
  const { members, products, run, drafts, reader } = await fixture();
  const wrong = async (replacement) =>
    run(command, "user-A", shop, async (q, v) =>
      replacement(await reader(q, v)),
    );
  await assert.rejects(
    wrong((r) => {
      r.collection.products.pageInfo = { hasNextPage: true };
      return r;
    }),
    /targeting_limit/,
  );
  await assert.rejects(
    wrong((r) => {
      r.collection.id = "other";
      return r;
    }),
    /targeting_unavailable/,
  );
  await assert.rejects(
    wrong((r) => (r.nodes ? { nodes: [] } : r)),
    /targeting_unavailable/,
  );
  await assert.rejects(
    run(tag, "user-A", shop, async () => {
      throw Error("raw Shopify error");
    }),
    /targeting_unavailable/,
  );
  await assert.rejects(
    run(tag, "user-A", shop, async () => ({
      shop: info,
      products: { nodes: products, pageInfo: { hasNextPage: true } },
    })),
    /targeting_limit/,
  );
  members.push(products[0]);
  await assert.rejects(run(), /targeting_unavailable/);
  members.pop();
  products[0].variantsCount.count = 25;
  await assert.rejects(run(), /targeting_limit/);
  assert.equal(drafts().length, 0);
});

test("PS-03-16/17 staff online authority and opt-in capability precede every lookup", async (t) => {
  const before = globalThis.fetch;
  t.after(() => (globalThis.fetch = before));
  const dest = "https://" + shop;
  const claims = {
    sub: "1",
    aud: "client",
    dest,
    iss: dest + "/admin",
    exp: Math.floor(Date.now() / 1000) + 120,
  };
  const staff = {
    associated_user: { id: 1 },
    associated_user_scope: "read_products,read_inventory,read_purchase_options",
  };
  const open = (flag) =>
    build(
      {
        APP_URL: "https://app.example.test",
        SHOPIFY_API_KEY: "client",
        SHOPIFY_API_SECRET: "fixture",
        DB_PATH: ":memory:",
        DATA_KEY: key,
        CAMPAIGN_TOOLS: flag,
      },
      () => ({
        session: { decodeSessionToken: async () => claims },
        auth: {
          tokenExchange: async () => ({
            session: {
              shop,
              isOnline: true,
              accessToken: "online",
              onlineAccessInfo: staff,
            },
          }),
        },
      }),
    );
  const post = (app, path = "/admin", body = command) =>
    request(app).post(path).set("Authorization", "Bearer QA").send(body);
  const { app, d } = open("1");
  const { reader, calls } = await fixture(d);
  globalThis.fetch = async (_, options) => {
    assert.equal(options.headers["X-Shopify-Access-Token"], "online");
    const { query, variables } = JSON.parse(options.body);
    return Response.json({ data: await reader(query, variables) });
  };
  await post(app).expect(403);
  staff.associated_user_scope =
    "write_products,read_inventory,write_purchase_options";
  await post(open("0").app).expect(404);
  await post(app, "/admin/plans").expect(400);
  assert.equal(calls.length, 0);
  const { body } = await post(app).expect(200);
  assert.equal(body.eligible, 2);
  staff.associated_user_scope =
    "read_products,read_inventory,read_purchase_options";
  await post(app, "/admin", commit(body)).expect(403);
  assert.equal(d.all("select * from draft_history").length, 0);
});

test("PS-03-16/17 gated review UI clears old results, displays removals and requires confirmation", async (t) => {
  const ui = readFileSync(
    new URL("./targeting-admin.html", import.meta.url),
    "utf8",
  );
  const { window: w } = new JSDOM("<main></main>" + ui, {
    runScripts: "dangerously",
  });
  t.after(() => w.close());
  const { run, products, drafts } = await fixture();
  const q = (s) => w.document.querySelector(s);
  const render = (flags = {}) =>
    w.renderTargeting(
      q("main"),
      {
        canEdit: true,
        campaignTools: true,
        catalogHealth: { state: "ready" },
        ...flags,
      },
      (p) => run(JSON.parse(JSON.stringify(p))),
      () => {},
    );
  render({ canEdit: false });
  render({ campaignTools: false });
  assert.equal(q("main").childElementCount, 0);
  render();
  const [value, name, date] = w.document.querySelectorAll("input");
  const preview = q("button");
  q("select").value = "tag";
  q("select").onchange();
  value.value = tag.value;
  name.value = '<img src="bad">';
  date.value = tag.date;
  await preview.onclick();
  assert.equal(q("img"), null);
  assert.equal(q("input[type=checkbox]").checked, false);
  const old = q("fieldset:last-child button");
  assert.equal(old.disabled, true);
  q("input[type=checkbox]").click();
  name.dispatchEvent(new w.Event("input", { bubbles: true }));
  await old.onclick();
  assert.equal(drafts().length, 0);
  products[0].tags = [];
  products[1].tags = ["Ballét"];
  await preview.onclick();
  assert.match(q("main").textContent, /Removed products · #1/);
  q("input[type=checkbox]").click();
  await q("fieldset:last-child button").onclick();
  assert.deepEqual(
    drafts().map((r) => r.id),
    ["13"],
  );
  assert.match(q("[role=status]").textContent, /Saved 1 new drafts/);
});

test("PS-03-16/17 vendor and type use exact normalized values. Renamed members invalidate a reviewed preview", async () => {
  const { products, run, drafts } = await fixture();
  products.forEach((p, i) => {
    p.vendor = [" Atelier ", "Atelier 2", "Other"][i];
    p.productType = ["Hat", "Hat", "Hats"][i];
  });
  const vendor = { ...command, kind: "vendor", value: "atelier" };
  const type = { ...command, kind: "productType", value: "HAT" };
  const v = await run(vendor);
  assert.deepEqual(
    v.rows.map((x) => x.id),
    ["11", "12"],
  );
  const t = await run(type);
  assert.deepEqual(
    t.rows.map((x) => x.id),
    ["11", "12", "13"],
  );
  products[0].vendor = "Other";
  await assert.rejects(run(commit(v, vendor)), /preview_changed/);
  assert.equal(drafts().length, 0);
  delete products[1].productType;
  await assert.rejects(run(type), /targeting_unavailable/);
});
test("PS-03-16/17 small catalog excludes whole products, binds the exact exclusion set and still refuses mixed-stock enrollment", async () => {
  const { run, drafts } = await fixture();
  const body = { ...command, kind: "catalog", value: "all", exclude: ["1"] };
  const first = await run(body);
  assert.equal(first.eligible, 1);
  assert.match(first.rows.find((x) => x.product === "1").reason, /Excluded/);
  assert.match(first.rows.at(-1).reason, /sold out/);
  await assert.rejects(
    run(commit(first, { ...body, exclude: [] })),
    /preview_changed/,
  );
  await assert.rejects(
    run({ ...body, exclude: ["999"] }),
    /targeting_exclusion/,
  );
  await assert.rejects(run({ ...body, exclude: ["1", "1"] }));
  await assert.rejects(run({ ...body, value: "ignored" }));
  assert.equal(drafts().length, 0);
  const checked = await run(body);
  const saved = await run(commit(checked, body));
  assert.equal(saved.saved, 1);
  assert.deepEqual(
    drafts().map((x) => x.id),
    ["13"],
  );
});
test("PS-03-16/17 exclusions in a collection skip both sizes and cannot be injected after preview", async () => {
  const { run, drafts } = await fixture();
  const scope = { ...command, exclude: ["1"] };
  const preview = await run(scope);
  assert.equal(preview.eligible, 0);
  assert.equal(preview.selection, null);
  assert.equal(drafts().length, 0);
});
