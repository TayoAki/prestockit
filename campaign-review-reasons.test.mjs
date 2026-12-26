import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { sync } from "./shop.js";
import {
  targetTags,
  targetCollection,
  targetVariants,
  targetDrafts,
} from "./targeting.js";

const shop = "groups.myshopify.com";
const ui = (name) =>
  readFileSync(new URL("./" + name + "-admin.html", import.meta.url), "utf8");
const today = "2099-02-02",
  large = "9007199254740999";
const initial = {
  action: "targetDrafts",
  mode: "preview",
  kind: "catalog",
  value: "all",
  date: today,
  name: "Release",
};
async function fixture() {
  const d = database(":memory:");
  const products = [],
    variants = [];
  const page = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
  for (let n = 1; n <= 12; n++) {
    const id = n === 12 ? large : String(n);
    const product = {
      id: "gid://shopify/Product/" + id,
      title: "Style " + n,
      handle: "style-" + n,
      status: n === 9 ? "DRAFT" : "ACTIVE",
      templateSuffix: null,
      onlineStoreUrl: "https://" + shop + "/products/style-" + id,
      publishedAt: "2026-01-01T00:00Z",
      requiresSellingPlan: false,
      variantsCount: { count: n === 1 ? 3 : 2 },
      vendor: "Group",
      productType: "Group",
      tags: ["Group"],
    };
    products.push(product);
    for (let k = 1; k <= product.variantsCount.count; k++)
      variants.push({
        id: "gid://shopify/ProductVariant/" + (n * 100 + k),
        sku: n === 1 && k === 3 ? "L".repeat(121) : "S" + k,
        price: "12.00",
        displayName: (n === 1 ? "<img src=x>" : "Style " + n) + " / " + k,
        selectedOptions: [{ name: "Size", value: String(k) }],
        product,
        inventoryItem: { tracked: true },
        inventoryPolicy: n === 7 && k === 1 ? "CONTINUE" : "DENY",
        sellableOnlineQuantity: [2, 12].includes(n) && k === 2 ? 3 : 0,
        sellingPlanGroups: {
          nodes:
            n === 6 && k === 1
              ? [{ id: "gid://shopify/SellingPlanGroup/8" }]
              : [],
        },
      });
  }
  const info = { currencyCode: "USD" };
  d.run("insert into stores(shop) values(?)", shop);
  await sync(d, shop, async () => ({
    shop: info,
    productVariants: page(variants),
  }));
  d.run(
    "insert into draft_history(shop,id,revision,name,date,saved,fingerprint) values(?,'102',1,'Kept',?,?,?)",
    shop,
    today,
    Date.now(),
    "unchanged",
  );
  variants.find((v) => v.id.endsWith("/801")).price = "20.00";
  const reader = async (q, args) => {
    if (q === targetTags) return { shop: info, products: page(products) };
    if (q === targetCollection)
      return {
        shop: info,
        collection: {
          id: "gid://shopify/Collection/42",
          title: "Collection",
          products: page(products),
        },
      };
    assert.equal(q, targetVariants);
    return { nodes: args.ids.map((id) => variants.find((v) => v.id === id)) };
  };
  const run = (body) =>
    targetDrafts(
      d,
      shop,
      "staff",
      Buffer.alloc(32, 3),
      reader,
      structuredClone(body),
    );
  return { run, d, products, variants };
}
async function open(t, kind = "catalog", flags = {}) {
  const { window: w } = new JSDOM(
    '<main id="progress"></main>' + ui("campaign") + ui("targeting"),
    { runScripts: "dangerously" },
  );
  t.after(() => w.close());
  const d = w.document,
    q = (s) => d.querySelector(s),
    all = (s) => [...d.querySelectorAll(s)];
  const find = (label) => all("button").find((b) => b.textContent === label);
  const api = await fixture(),
    requests = [];
  const user = {
    shop,
    campaignTools: true,
    canEdit: true,
    catalogHealth: { state: "ready", completed: Date.now() },
    ...flags,
  };
  const request = (body) => {
    requests.push(structuredClone(body));
    return api.run(body);
  };
  w.renderTargeting(q("main"), user, request, () => {});
  if (q("details") && q("select")) {
    q("details").open = true;
    const type = q("select");
    type.value = kind;
    type.onchange();
    const [value, name, date] = all("input");
    if (kind !== "catalog")
      value.value = kind === "collection" ? "42" : "Group";
    name.value = initial.name;
    date.value = today;
    if (find("Preview drafts")) await find("Preview drafts").onclick();
  }
  return { ...api, d, w, q, all, find, user, requests };
}
test("PS-03-16/17 The complete 25-variant review groups server causes, identifies partial products, and never counts a product-only failure as a variant", async (t) => {
  const { q, all, requests } = await open(t);
  assert.equal(requests.length, 1);
  assert.equal(all(".ps-product").length, 12, q("[role=status]").textContent);
  const summary = q(".ps-reason-index").textContent;
  assert.match(summary, /Mixed outcomes · 1 product/);
  assert.match(summary, /Stock check · 2 products · 4 variants/);
  assert.match(summary, /Existing draft · 1 product · 1 variant/);
  assert.match(summary, /SKU length/);
  assert.match(summary, /Checkout settings/);
  assert.match(summary, /Selling plans/);
  assert.match(summary, /Catalog changed/);
  assert.match(
    summary,
    /Product availability · 1 product · Variant count unavailable/,
  );
  assert.equal(q("main img"), null);
  assert.match(q(".ps-product").textContent, /1 eligible · 2 skipped/);
  assert.equal(q("input[type=checkbox]").checked, false);
});

test("PS-03-16/17 Collection, type, vendor, tag and entire catalog let editors navigate reasons without sending a request or changing approval", async (t) => {
  for (const kind of [
    "collection",
    "productType",
    "vendor",
    "tag",
    "catalog",
  ]) {
    const { d, q, all, find, requests } = await open(t, kind);
    const jump = find("Review stock check");
    jump.click();
    assert.match(d.activeElement.textContent, /1 of 2 · Product #2$/);
    assert.equal(all(".ps-product [data-review-match]").length, 2);
    find("Next match").click();
    assert.match(
      d.activeElement.textContent,
      new RegExp("2 of 2 · Product #" + large + "$"),
    );
    assert.equal(all(".ps-product [data-review-match]").length, 2);
    find("Previous match").click();
    assert.match(d.activeElement.textContent, /Product #2$/);
    find("Back to groups").click();
    assert.equal(d.activeElement, jump);
    assert.equal(all("[data-review-match]").length, 0);
    find("Review existing draft").click();
    assert.equal(all("[data-review-match]").length, 1);
    assert.match(q("[data-review-match]").textContent, /Variant #102/);
    assert.equal(all(".ps-product").length, 12);
    assert.equal(q("input[type=checkbox]").checked, false);
    assert.equal(find("Save new drafts").disabled, true);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].kind, kind);
    assert.equal(requests[0].mode, "preview");
  }
});
test("PS-03-16/17 Product exclusion within a mixed group rechecks all siblings, discards confirmation and uses fresh server outcomes", async (t) => {
  const { find, d, q, requests } = await open(t);
  const check = q("input[type=checkbox]");
  check.click();
  const staleSave = find("Save new drafts"),
    jump = find("Review mixed outcomes");
  jump.click();
  await find("Exclude product #1").onclick();
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].exclude, ["1"]);
  assert.equal(q("input[type=checkbox]").checked, false);
  assert.equal(find("Save new drafts").disabled, true);
  assert.equal(d.activeElement, find("Undo exclusion #1"));
  assert.equal(find("Review mixed outcomes"), undefined);
  assert.match(
    q(".ps-reason-index").textContent,
    /Your exclusions · 1 product · 3 variants/,
  );
  assert.doesNotMatch(
    q(".ps-reason-index").textContent,
    /Existing draft|SKU length/,
  );
  await staleSave.onclick();
  jump.onclick();
  assert.equal(requests.length, 2);
  await find("Undo exclusion #1").onclick();
  assert.equal(d.activeElement, find("Exclude product #1"));
  assert.ok(find("Review mixed outcomes"));
  assert.equal(requests.length, 3);
  assert.ok(requests.every((r) => r.mode === "preview"));
});
test("PS-03-16/17 Only the reviewed eligible variants enter the existing draft save, never the highlighted subset or skipped siblings", async (t) => {
  const { find, requests, q, run } = await open(t);
  find("Review existing draft").click();
  q("input[type=checkbox]").click();
  const save = find("Save new drafts");
  await save.onclick();
  assert.equal(requests.length, 2);
  const { selection, reviewed, mode, ...source } = requests[1];
  assert.ok(selection);
  assert.equal(reviewed, true);
  assert.equal(mode, "save");
  assert.deepEqual({ ...source, mode: "preview" }, initial);
  assert.match(q("[role=status]").textContent, /Saved 11 new drafts/);
  assert.equal(q(".ps-reason-index"), null);
  const later = await run(initial);
  assert.equal(later.eligible, 0);
  assert.equal(
    later.rows.find((r) => r.id === "103").reason,
    "SKU exceeds the batch limit.",
  );
  assert.equal(
    later.rows.find((r) => r.id === "101").reason,
    "Existing draft kept.",
  );
});
test("PS-03-16/17 Draft grouping remains unavailable after permission, catalog, shop, date or form changes", async (t) => {
  for (const denied of [
    { canEdit: false },
    { campaignTools: false },
    { catalogHealth: { state: "failed" } },
  ]) {
    const { q, requests } = await open(t, "vendor", denied);
    assert.equal(q(".ps-reason-index"), null);
    assert.equal(requests.length, 0);
  }
  for (const modify of [
    (h) => (h.user.canEdit = false),
    (h) => (h.user.campaignTools = false),
    (h) => (h.user.shop = "changed.myshopify.com"),
    (h) => h.user.catalogHealth.completed++,
    (h) => (h.user.catalogHealth.state = "failed"),
    (h) => (h.q("input[type=date]").value = "2099-12-31"),
    (h) => (h.q("select").value = "collection"),
    (h) => (h.w.Date.now = () => Date.now() + 300001),
  ]) {
    const h = await open(t);
    const save = h.find("Save new drafts");
    h.q("input[type=checkbox]").click();
    modify(h);
    h.find("Review stock check").click();
    assert.equal(h.q(".ps-reason-index"), null);
    assert.equal(h.q("[type=checkbox]"), null);
    await save.onclick();
    assert.equal(h.requests.length, 1);
  }
});
test("PS-03-16/17 Server drift after navigation prevents save, and sources above the existing limits still fail closed", async (t) => {
  const { products, find, q, requests, variants } = await open(t);
  find("Review mixed outcomes").click();
  q("input[type=checkbox]").click();
  variants[0].sellableOnlineQuantity = 1;
  await find("Save new drafts").onclick();
  assert.match(q("[role=status]").textContent, /Could not confirm/);
  assert.equal(q(".ps-reason-index"), null);
  products[0].variantsCount.count++;
  await find("Preview drafts").onclick();
  assert.equal(requests.length, 3);
  assert.equal(find("Save new drafts"), undefined);
  assert.equal(q(".ps-reason-index"), null);
});
test("PS-03-16/17 Direct product navigation highlights only relevant variants, leaves eligible totals intact and clears at review expiry", async (t) => {
  const { q, all, find, requests, w, d } = await open(t);
  let expire;
  w.setTimeout = (fn, ms) => {
    assert.ok(ms > 0 && ms <= 300000);
    expire = fn;
    return 10000;
  };
  await find("Preview drafts").onclick();
  find("Review eligible for new drafts").click();
  const select = q(".ps-reason-nav select");
  assert.equal(select.options.length, 6);
  select.value = "5";
  select.onchange();
  assert.match(d.activeElement.textContent, /Product #5$/);
  assert.equal(all("[data-review-match]").length, 2);
  assert.ok(
    all("[data-review-match]").every((row) =>
      row.textContent.includes("Style 5"),
    ),
  );
  assert.match(q("fieldset:last-child").textContent, /Save 11 new drafts/);
  assert.equal(q("[type=checkbox]").checked, false);
  const old = select.onchange;
  expire();
  assert.equal(q(".ps-reason-index"), null);
  assert.equal(find("Save new drafts"), undefined);
  assert.match(q("[role=status]").textContent, /expired/);
  old();
  assert.equal(requests.length, 2);
});
