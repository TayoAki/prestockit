import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const file = (f) => readFileSync(new URL("./" + f, import.meta.url), "utf8");
const date = "2099-12-12",
  large = "9007199254740999701";
function variant(id, patch = {}) {
  return {
    id: String(id),
    sku: "A-" + id,
    title: "Linen " + id,
    stock: 0,
    url: "https://example.test/product",
    currency: "USD",
    price: "10.00",
    variant_count: 1,
    policy: "DENY",
    planonly: 0,
    owned: 0,
    has_group: 0,
    product_gid: "gid://shopify/Product/" + id,
    draft: { revision: 2, saved: 1770001000000, name: "Spring", date },
    ...patch,
  };
}
async function page(t, items, patch = {}) {
  const data = {
    items,
    shop: "sample.myshopify.com",
    canEdit: true,
    campaignTools: true,
    billing: { mode: "Free", allowed: true },
    stats: {},
    catalogHealth: { state: "ready", completed: Date.now() },
    ...patch,
  };
  const w = new JSDOM(
    file("admin.html").replace(
      "<!-- OPERATIONS -->",
      file("campaign-admin.html") + file("targeting-admin.html"),
    ),
    { runScripts: "outside-only" },
  ).window;
  t.after(() => w.close());
  w.shopify = { idToken: async () => "qa" };
  const requests = [],
    files = [];
  w.fetch = async (_, init) => {
    const body = JSON.parse(init.body);
    requests.push(body);
    return Response.json(data);
  };
  w.URL.createObjectURL = (blob) => {
    files.push({ blob });
    return "blob:qa";
  };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () {
    files.at(-1).filename = this.download;
  };
  async function download() {
    return new Promise((resolve, reject) => {
      const r = new w.FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsText(files.at(-1).blob);
    });
  }
  for (const script of w.document.querySelectorAll("script:not([src])"))
    await w.eval(script.textContent);
  const q = (selector) => w.document.querySelector(selector);
  const box = q(".ps-saved");
  if (box) {
    box.open = true;
    await new Promise((resolve) => w.setTimeout(resolve, 1));
  }
  const all = (selector) => [...box.querySelectorAll(selector)];
  const button = (s) => all("button").find((x) => x.textContent === s);
  const enter = (selector, value) => {
    const input = box.querySelector(selector);
    input.value = value;
    input.dispatchEvent(
      new w.Event(input.tagName === "SELECT" ? "change" : "input", {
        bubbles: true,
      }),
    );
  };
  return { box, q, w, button, enter, requests, files, download, all };
}
test("PS-04-11/12 saved name and dispatch search opens an off-page draft without losing unsaved edits or publishing", async (t) => {
  const items = Array.from({ length: 55 }, (_, i) => variant(i + 1));
  items.push(
    variant(large, {
      title: "Winter linen",
      draft: {
        name: "Été <i>sale</i>",
        date,
        revision: 6,
        saved: 1770001000001,
      },
    }),
  );
  const h = await page(t, items);
  assert.ok(h.box);
  assert.equal(h.all("li").length, 25);
  assert.equal(h.q('[data-variant="' + large + '"]'), null);
  h.enter("[type=search]", "LINEN été");
  assert.equal(h.all("li").length, 1);
  assert.equal(h.all("i").length, 0);
  assert.match(h.box.textContent, /Revision 6/);
  h.button("Edit draft #" + large).click();
  const name = h.q(
    '[data-variant="' + large + '"] .campaign[open] input[type=text]',
  );
  assert.equal(h.w.document.activeElement, name);
  name.value = "Unsaved";
  name.dispatchEvent(new h.w.Event("input"));
  h.button("Edit draft #" + large).click();
  assert.equal(h.w.document.activeElement.value, "Unsaved");
  assert.deepEqual(h.requests, [{ action: "load" }]);
});
test("PS-04-11 dates needing attention, protected catalog navigation, sorting and reset use only current saved versions", async (t) => {
  const old = {
    date: "2000-01-01",
    name: "Past",
    revision: 1,
    saved: 1770001000002,
  };
  const soon = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const h = await page(t, [
    variant(1, { draft: old }),
    variant(2, { draft: { ...old, date: soon } }),
    variant(3, { stock: 1 }),
    variant(4, { draft: null, deletedRevision: 5 }),
    variant(5, { draft: null }),
  ]);
  assert.ok(h.box);
  assert.equal(h.all("li").length, 3);
  h.enter('[aria-label="Dispatch window"]', "elapsed");
  assert.equal(h.all("li").length, 1);
  assert.ok(h.button("Edit draft #1"));
  h.enter('[aria-label="Dispatch window"]', "soon");
  assert.equal(h.all("li").length, 1);
  assert.ok(h.button("Edit draft #2"));
  h.enter('[aria-label="Dispatch window"]', "future");
  assert.equal(h.all("li").length, 2);
  h.enter('[aria-label="Sort saved drafts"]', "date");
  assert.match(h.all("li")[0].textContent, /draft #2/);
  h.button("View variant #3").click();
  assert.equal(h.q("#search").value, "gid://shopify/ProductVariant/3");
  assert.equal(h.q("#list .campaign"), null);
  h.enter("[type=search]", "unavailable");
  assert.equal(h.button("Export this page").disabled, true);
  h.button("Reset draft filters").click();
  assert.equal(h.all("li").length, 3);
  assert.equal(h.w.document.activeElement.type, "search");
  assert.deepEqual(h.requests, [{ action: "load" }]);
});
test("PS-03-15 saved dates export covers filtered pages, quotes IDs/SKUs and omits draft names, plans and other data", async (t) => {
  const items = Array.from({ length: 25 }, (_, i) => variant(i + 1));
  const h = await page(t, [...items, variant(large, { sku: 'AB,"D"' })]);
  assert.ok(h.box);
  h.button("Export this page").click();
  const first = await h.download();
  assert.equal(first.trim().split("\r\n").length, 26);
  assert.doesNotMatch(first, /Spring|gid:|@|Linen/);
  h.button("Next drafts").click();
  assert.equal(h.all("li").length, 1);
  h.button("Export this page").click();
  const last =
    'variant,sku,dispatch\r\n"' + large + '","AB,""D""","' + date + '"\r\n';
  assert.equal(await h.download(), last);
  assert.notEqual(h.files[0].filename, h.files[1].filename);
  h.button("Previous drafts").click();
  h.enter("[type=search]", large);
  h.button("Export this page").click();
  assert.equal(await h.download(), last);
  assert.deepEqual(h.requests, [{ action: "load" }]);
});
test("PS-03-15 saved CSV rejects formulas and malformed dates with no partial download", async (t) => {
  const h = await page(t, [
    variant(1, { sku: " ＝A1" }),
    variant(2, {
      draft: { name: "Holiday", date: "=1", revision: 2, saved: 1 },
    }),
    variant(3),
  ]);
  assert.ok(h.box);
  h.button("Export this page").click();
  assert.match(h.box.textContent, /safely/);
  h.enter("[type=search]", "Holiday");
  h.button("Export this page").click();
  assert.equal(h.files.length, 0);
  h.enter("[type=search]", "A-3");
  h.button("Export this page").click();
  assert.equal(h.files.length, 1);
});
test("PS-04-11 no saved tools when the gate, edit rights or catalog checks are unavailable", async (t) => {
  for (const patch of [
    { campaignTools: false },
    { canEdit: false },
    { catalogHealth: { state: "unconfirmed" } },
  ]) {
    const h = await page(t, [variant(1)], patch);
    assert.equal(h.box, null);
  }
});
