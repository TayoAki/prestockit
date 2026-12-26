// The built-in dashboard (admin.html) and a variant presold from stock. With
// the feature off the load carries no list of declared variants and every
// check reads as before: only a fully sold-out product is a draft candidate.
// With it on, a declared in-stock variant can be drafted, protected and
// published from the main catalog list, and is not reported as unsafe.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const source = readFileSync(
  new URL("../../admin.html", import.meta.url),
  "utf8",
);
const product = "gid://shopify/Product/19";
// Size 41 holds 5 units, size 42 is sold out. Both deny overselling.
function family(sizes = {}) {
  const all = { 41: { stock: 5 }, 42: { stock: 0 }, ...sizes };
  const ids = Object.keys(all);
  return ids.map((id) => ({
    id,
    product_gid: product,
    title: "Tee / " + id,
    sku: "TEE-" + id,
    url: "https://qa.example.test/products/tee",
    policy: "DENY",
    has_group: 0,
    planonly: 0,
    owned: 0,
    variant_count: ids.length,
    price: "10.50",
    currency: "CAD",
    draft: null,
    ...all[id],
  }));
}
const declared = (...ids) => ({
  "quantity-caps": { canEdit: true, canReport: true, rules: [], presold: ids },
});
async function mount(t, overrides = {}) {
  const data = {
    shop: "synthetic.myshopify.com",
    canEdit: true,
    billing: { mode: "QA", allowed: true },
    catalogHealth: { state: "ready", completed: Date.now() },
    items: family(),
    ...overrides,
  };
  const w = new JSDOM(source, { runScripts: "outside-only" }).window;
  t.after(() => w.close());
  w.shopify = { idToken: async () => "fixture" };
  w.fetch = async (path, options) => {
    const body = JSON.parse(options.body);
    if (["load", "sync"].includes(body.action)) return Response.json(data);
    throw Error("Unrecognized action");
  };
  const doc = w.document;
  await w.eval(doc.querySelector("script[type=module]").textContent);
  for (let n = 0; n < 20 && !doc.querySelector("article[data-variant]"); n++)
    await new Promise((done) => setTimeout(done, 5));
  const row = (id) => doc.querySelector('article[data-variant="' + id + '"]');
  const button = (id, text) =>
    [...(row(id)?.querySelectorAll("button") ?? [])].find(
      (node) => node.textContent === text,
    );
  // What the page says, without the source of its own scripts.
  const text = () => {
    const copy = doc.body.cloneNode(true);
    for (const node of copy.querySelectorAll("script,style,template"))
      node.remove();
    return copy.textContent;
  };
  return { w, doc, row, button, text };
}

const sizes = (m) =>
  [...m.doc.querySelectorAll("#list article")].map(
    (node) => node.dataset.variant,
  );
const reason = (m, id) =>
  [...m.row(id).querySelectorAll(":scope > div > small")]
    .map((node) => node.textContent)
    .join(" | ");
const protectedSizes = { planonly: 1, owned: 1 };

test("without the feature an in-stock product is not a draft candidate, as before", async (t) => {
  for (const features of [
    undefined,
    { hello: true },
    // The feature is on but its load failed, or it lists nothing.
    { "quantity-caps": { failed: true } },
    declared(),
  ]) {
    const m = await mount(t, features ? { features } : {});
    assert.deepEqual(sizes(m), ["41", "42"]);
    assert.equal(m.doc.querySelector(".campaign"), null);
    assert.equal(m.doc.querySelector(".familyDraft"), null);
    for (const id of ["41", "42"])
      assert.match(
        reason(m, id),
        /One or more sizes are in stock\. Use alerts for sold-out sizes\./,
      );
    assert.match(m.text(), /No draft candidates/);
    assert.doesNotMatch(m.text(), /Presold from stock/);
  }
});

test("a declared in-stock variant and its sold-out sibling can be drafted and protected", async (t) => {
  const m = await mount(t, { features: declared("41") });
  for (const id of ["41", "42"]) {
    assert.ok(m.row(id).querySelector(".campaign"), id);
    const commit = m.button(id, "Require selling plan");
    assert.ok(commit, id);
    assert.equal(commit.parentElement.hidden, false, id);
  }
  assert.match(reason(m, "41"), /Presold from stock on hand.*cutoff at zero is unverified/);
  // The capacity statement names the limit that applies to each size.
  assert.match(
    m.row("41").querySelector(".campaign").textContent,
    /Stock is tracked, but the checkout cutoff at zero is unverified/,
  );
  assert.match(
    m.row("42").querySelector(".campaign").textContent,
    /There is no quantity cap/,
  );
  assert.doesNotMatch(m.text(), /No draft candidates/);
  assert.ok(m.doc.querySelector(".familyDraft"), "the family editor too");
});

test("a protected presale from stock publishes while it denies overselling and holds stock", async (t) => {
  const ready = await mount(t, {
    features: declared("41"),
    items: family({
      41: { stock: 5, ...protectedSizes },
      42: { stock: 0, policy: "CONTINUE", ...protectedSizes },
    }),
  });
  for (const id of ["41", "42"]) {
    const commit = ready.button(id, "Publish preorder");
    assert.ok(commit, id);
    assert.equal(commit.parentElement.hidden, false, id);
  }
  assert.match(reason(ready, "41"), /Review the draft before publishing/);

  // Continued selling on a presale from stock would remove Shopify's limit.
  const open = await mount(t, {
    features: declared("41"),
    items: family({
      41: { stock: 5, policy: "CONTINUE", ...protectedSizes },
      42: { stock: 0, policy: "CONTINUE", ...protectedSizes },
    }),
  });
  assert.equal(
    open.button("41", "Publish preorder").parentElement.hidden,
    true,
  );
  assert.match(
    open.row("41").textContent,
    /Keep continued selling off for this size/,
  );
  assert.match(reason(open, "41"), /Turn off continued selling for this size/);

  // Out of stock: nothing is left to presell from.
  const empty = await mount(t, {
    features: declared("41"),
    items: family({
      41: { stock: 0, ...protectedSizes },
      42: { stock: 0, policy: "CONTINUE", ...protectedSizes },
    }),
  });
  assert.equal(
    empty.button("41", "Publish preorder").parentElement.hidden,
    true,
  );
  assert.match(reason(empty, "41"), /none is left/);

  // The same sizes without the declaration: a sold-out size must continue
  // selling, exactly as before.
  const plain = await mount(t, {
    items: family({
      41: { stock: 0, ...protectedSizes },
      42: { stock: 0, policy: "CONTINUE", ...protectedSizes },
    }),
  });
  assert.equal(
    plain.button("41", "Publish preorder").parentElement.hidden,
    true,
  );
  assert.equal(
    plain.button("42", "Publish preorder").parentElement.hidden,
    false,
  );
});

test("an in-stock sibling that would keep selling as an ordinary item blocks the product, in words", async (t) => {
  const m = await mount(t, {
    features: declared("41"),
    items: family({ 43: { stock: 2 } }),
  });
  assert.equal(m.doc.querySelector(".campaign"), null);
  for (const id of ["41", "42", "43"])
    assert.match(
      reason(m, id),
      /cannot keep selling as ordinary items beside a presale on the same product\. Declare every in-stock size under Preorder limits/,
      id,
    );
  // Declared as well, the whole product is presold and can be drafted.
  const all = await mount(t, {
    features: declared("41", "43"),
    items: family({ 43: { stock: 2 } }),
  });
  assert.equal(all.doc.querySelectorAll(".campaign").length, 3);
});

test("a live presale from stock is not reported as stock that has returned", async (t) => {
  const live = {
    41: {
      stock: 5,
      plan: "700",
      groupid: "gid://shopify/SellingPlanGroup/700",
      eta: "2099-05-01",
      has_group: 1,
      ...protectedSizes,
    },
    42: { stock: 0, policy: "CONTINUE", ...protectedSizes },
  };
  const m = await mount(t, { features: declared("41"), items: family(live) });
  assert.doesNotMatch(m.text(), /Stock has returned/);
  assert.match(reason(m, "41"), /Preorder dispatch · 2099-05-01/);
  // The sold-out sibling can still be drafted beside it.
  assert.ok(m.row("42").querySelector(".campaign"));
  const undeclared = await mount(t, { items: family(live) });
  assert.match(undeclared.text(), /Stock has returned/);
  assert.equal(undeclared.doc.querySelector(".campaign"), null);
});

test("the panel can show a variant in the catalog list", async (t) => {
  const m = await mount(t, { features: declared("41") });
  assert.equal(typeof m.w.psFindVariant, "function");
  m.w.psFindVariant("42");
  assert.deepEqual(sizes(m), ["42"]);
});
