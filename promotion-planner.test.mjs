import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { setImmediate as tick } from "node:timers/promises";
const ui = (name) =>
  readFileSync(new URL("./" + name + ".html", import.meta.url), "utf8");
const base = Date.parse("2098-01-09T10:00Z");
const draft = (id, patch = {}) => ({
  id: String(id),
  sku: "Size-" + id,
  title: "Tee " + id,
  url: "https://store.example.test/products/tee",
  variant_count: 1,
  product_gid: "gid://shopify/Product/" + id,
  stock: 0,
  policy: "DENY",
  owned: 0,
  pending: 0,
  planonly: 0,
  plan: null,
  groupid: null,
  has_group: 0,
  eta: null,
  ends: null,
  groupMismatch: false,
  price: "12.50",
  currency: "CAD",
  template: "product",
  lastPhase: null,
  draft: {
    revision: 1,
    saved: base - 1000,
    date: "2098-04-01",
    name: "Summer",
  },
  ...patch,
});
async function mount(t, items = [draft(10)], extra = {}, full = false) {
  let now = base;
  const data = {
    items,
    shop: "qa.myshopify.com",
    serverNow: base,
    campaignTools: true,
    canEdit: true,
    canManagePlan: true,
    canViewAlerts: true,
    themeEditorAccess: "owner",
    billing: { mode: "Free", allowed: true },
    stats: {},
    operations: { needsReview: [] },
    catalogHealth: {
      state: "ready",
      attempted: base - 500,
      completed: base - 100,
    },
    ...extra,
  };
  const html = full
    ? ui("admin").replace(
        "<!-- OPERATIONS -->",
        () => ui("campaign-admin") + ui("targeting-admin"),
      )
    : '<main id="progress"></main>' + ui("campaign-admin");
  const w = new JSDOM(html, {
    runScripts: "outside-only",
    pretendToBeVisual: true,
    url: "https://app.example.test",
  }).window;
  const calls = [];
  w.shopify = { idToken: async () => "test" };
  w.fetch = async (_, init) => {
    calls.push(JSON.parse(init.body));
    return Response.json(data);
  };
  const q = (s) => w.document.querySelector(s);
  w.psEvidenceTime = () => now;
  for (const s of w.document.querySelectorAll("script:not([src])"))
    await w.eval(s.textContent);
  if (!full)
    w.renderBatch(
      q("#progress"),
      data,
      (args) => calls.push(args),
      () => calls.push({ refresh: true }),
      { editable: () => new Set(items.map((x) => x.id)) },
    );
  const saved = q(".ps-saved");
  const timer = () => new Promise((resolve) => w.setTimeout(resolve, 5));
  if (saved) {
    saved.open = true;
    await timer();
  }
  const panel = q(".ps-promotion");
  if (panel) {
    panel.open = true;
    await timer();
  }
  const button = (s) =>
    [...saved.querySelectorAll("button")].find((x) => x.textContent === s);
  const box = (id) => q('[aria-label="Plan discount for #' + id + '"]');
  const input = (name, value) => {
    const field = q('.ps-promotion [aria-label="' + name + '"]');
    field.value = value;
    field.dispatchEvent(
      new w.Event(field.tagName === "SELECT" ? "change" : "input", {
        bubbles: true,
      }),
    );
  };
  const plan = () => {
    input("Percentage off", "20");
    input("Start (UTC)", "2098-02-02T15:30");
    input("End (UTC)", "2098-02-05T22:00");
    input("Shopify admin time zone", "America/New_York");
  };
  const review = () => button("Review discount plan").click();
  const result = () => q('[aria-label="Shopify discount checklist"]');
  const link = () => q(".ps-promotion a[href*='/discounts']");
  const accept = () => q(".ps-promotion input[type=checkbox]").click();
  t.after(() => {
    assert.deepEqual(calls, full ? [{ action: "load" }] : []);
    assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
    w.close();
  });
  return {
    data,
    w,
    q,
    saved,
    panel,
    box,
    button,
    input,
    plan,
    review,
    result,
    link,
    accept,
    timer,
    setNow: (v) => (now = v),
  };
}
test("PS-05-16 only the store owner with campaign tools and an active plan sees the planner", async (t) => {
  for (const flags of [
    { canEdit: false },
    { campaignTools: false },
    { canManagePlan: false },
    { themeEditorAccess: "unverified" },
    { canViewAlerts: false },
    { billing: { allowed: false } },
    { shop: "a.myshopify.com/path" },
  ])
    assert.equal((await mount(t, [draft(10)], flags)).panel, null);
  const h = await mount(t, [draft(10)], {}, true);
  assert.ok(h.panel);
  h.box(10).click();
  h.plan();
  h.review();
  assert.match(h.result().textContent, /CAD 10.00/);
  assert.equal(h.link(), null);
  h.accept();
  assert.equal(h.link().href, "https://admin.shopify.com/store/qa/discounts");
  assert.equal(h.link().target, "_blank");
  assert.match(h.link().rel, /noopener/);
  assert.match(h.panel.textContent, /ordinary purchases/i);
  assert.match(h.result().textContent, /2098-02-02 10:30/);
  assert.match(h.result().textContent, /Shopify.*checkout/i);
});
test("PS-05-16 explicit marks persist across draft pages, never include an unmarked sibling and update on removal", async (t) => {
  const large = "9007199254740999701";
  const items = Array.from({ length: 25 }, (_, i) => draft(i + 1));
  items.push(draft(large, { title: "<em>Size</em>", price: "14.50" }));
  const h = await mount(t, items);
  h.box(1).click();
  h.button("Next drafts").click();
  h.box(large).click();
  h.plan();
  h.input("Minimum requirement", "quantity");
  h.input("Minimum quantity", "3");
  h.review();
  assert.match(h.result().textContent, /2 marked variants/i);
  assert.match(h.result().textContent, /Size-1\b/);
  assert.match(h.result().textContent, new RegExp("#" + large));
  assert.doesNotMatch(h.result().textContent, /Size-2\b/);
  assert.equal(h.result().querySelector("em"), null);
  assert.match(h.result().textContent, /CAD 27.00/);
  assert.match(h.result().textContent, /1 more unit/i);
  h.accept();
  h.button("Remove #" + large + " from plan").click();
  assert.equal(h.link(), null);
  assert.equal(h.box(large).checked, false);
  h.button("Previous drafts").click();
  assert.equal(h.box(1).checked, true);
  h.button("Clear marks").click();
  assert.equal(h.box(1).checked, false);
});
test("PS-05-04/05 exact decimal math, shop currency isolation and no fabricated rounding", async (t) => {
  for (const [currency, price, min, expected] of [
    ["JPY", "125.00", "150", "JPY 100"],
    ["KWD", "1.235", "1.240", "KWD 0.988"],
    ["USD", "19.99", "20.00", "rounding in Shopify.*No unit estimate"],
    ["CAD", "90071992547409.95", "90071992547410", "CAD 72057594037927.96"],
  ]) {
    const h = await mount(t, [draft(10, { currency, price })]);
    h.box(10).click();
    h.plan();
    h.input("Minimum requirement", "amount");
    h.input("Minimum amount", min);
    h.review();
    assert.match(h.result().textContent, new RegExp(expected, "i"));
    assert.match(h.result().textContent, /short by/i);
    h.input("Minimum amount", "0.0001");
    h.review();
    assert.equal(h.link(), null);
    assert.equal(h.result().textContent, "");
  }
  const other = await mount(t, [draft(1), draft(2, { currency: "USD" })]);
  other.box(1).click();
  other.box(2).click();
  other.plan();
  other.review();
  assert.equal(other.result().textContent, "");
  assert.match(other.panel.textContent, /same.*currency/i);
});
test("PS-05-16 invalid products and mixed, incomplete, queued or active families are excluded from planning", async (t) => {
  const cases = [
    { price: "1e2" },
    { price: "0" },
    { price: "19.999" },
    { currency: "ZZZ" },
    { stock: 1 },
    { stock: null },
    { policy: "CONTINUE" },
    { variant_count: 2 },
    { pending: 1 },
    { owned: 1 },
    { groupMismatch: true },
    { plan: "5" },
    { url: null },
    { eta: "2099-01-01" },
    { lastPhase: "paused" },
    { lastPhase: "expired" },
    {
      draft: { revision: 1, saved: base - 20, date: "2097-01-01", name: "Old" },
    },
  ];
  const items = cases.map((p, i) => draft(i + 1, p));
  const h = await mount(
    t,
    [
      ...items,
      draft(34),
      draft(35),
      draft(36, { variant_count: 2 }),
      draft(37, {
        variant_count: 2,
        product_gid: "gid://shopify/Product/36",
        stock: 1,
      }),
      draft(38, { policy: "CONTINUE", owned: 1, planonly: 1 }),
    ],
    {
      launches: [{ id: "34", state: "queued" }],
      operations: { needsReview: [{ id: "35" }] },
    },
  );
  for (const item of [
    ...items,
    { id: "34" },
    { id: "35" },
    { id: "36" },
    { id: "37" },
  ])
    assert.equal(h.box(item.id).disabled, true, item.id);
  assert.equal(h.box("38").disabled, false);
});
test("PS-05-17 invalid dates, percentages, admin timezone and conflicting minimums cannot produce Shopify steps", async (t) => {
  const h = await mount(t);
  h.box(10).click();
  for (const [key, val] of [
    ["Start (UTC)", "2098-01-01T18:00"],
    ["End (UTC)", "2098-02-01T22:00"],
    ["End (UTC)", "2098-04-01T12:00"],
    ["Shopify admin time zone", ""],
    ["Percentage off", "0"],
    ["Percentage off", "-20"],
    ["Percentage off", "100"],
    ["Percentage off", "1e1"],
    ["Percentage off", "12.5"],
  ]) {
    h.plan();
    h.input(key, val);
    h.review();
    assert.equal(h.result().textContent, "", key + val);
  }
  h.plan();
  h.input("Minimum requirement", "quantity");
  for (const value of ["1.5", "1e2", "0", "-1"]) {
    h.input("Minimum quantity", value);
    h.review();
    assert.equal(h.result().textContent, "");
  }
  h.input("Minimum quantity", "5");
  h.review();
  h.accept();
  assert.ok(h.link());
  h.input("Minimum requirement", "none");
  assert.equal(h.link(), null);
  assert.equal(h.q('.ps-promotion [aria-label="Minimum quantity"]').value, "");
});
test("PS-05-16 draft, inventory, scope, permission or time changes invalidate a reviewed handoff", async (t) => {
  for (const change of [
    (h) => (h.data.items[0].price = "13.00"),
    (h) => h.data.items[0].draft.revision++,
    (h) => (h.data.items[0].stock = 2),
    (h) => (h.data.canManagePlan = false),
    (h) => h.setNow(base + 600000),
  ]) {
    const h = await mount(t);
    h.box(10).click();
    h.plan();
    h.review();
    h.accept();
    const link = h.link();
    change(h);
    const e = new h.w.MouseEvent("click", { cancelable: true, bubbles: true });
    assert.equal(link.dispatchEvent(e), false);
    await tick();
    assert.equal(h.link(), null);
  }
});
test("PS-05-17 repeated local times are rejected on either side of the fall-back transition", async (t) => {
  const h = await mount(t, [
    draft(10, { draft: { ...draft(10).draft, date: "2098-12-02" } }),
  ]);
  h.box(10).click();
  h.plan();
  for (const hour of ["05", "06"]) {
    h.input("End (UTC)", "2098-11-02T" + hour + ":30");
    h.review();
    assert.equal(h.result().textContent, "");
    assert.match(h.panel.textContent, /repeats when the clocks change/);
  }
  h.input("End (UTC)", "2098-11-02T07:30");
  h.review();
  assert.match(h.result().textContent, /2098-11-02 02:30/);
});
test("PS-05-16 review is discarded on close, stale links cannot be reused and draft refresh drops mismatched marks", async (t) => {
  const h = await mount(t);
  h.box(10).click();
  h.plan();
  h.review();
  h.accept();
  const stale = h.link();
  h.panel.open = false;
  await h.timer();
  assert.equal(h.link(), null);
  h.panel.open = true;
  await h.timer();
  h.review();
  h.accept();
  assert.ok(h.link());
  assert.equal(
    stale.dispatchEvent(new h.w.MouseEvent("click", { cancelable: true })),
    false,
  );
  h.data.items[0].price = "19.99";
  h.q("#progress").prepend("new revision");
  await tick();
  assert.equal(h.link(), null);
  assert.equal(h.box(10).checked, false);
  h.box(10).click();
  h.review();
  h.accept();
  h.saved.open = false;
  await h.timer();
  h.saved.open = true;
  await h.timer();
  assert.equal(h.link(), null);
  assert.equal(h.box(10).checked, false);
});
test("PS-05-16 large families check hidden sizes, cap selection and never carry an earlier review past a scope change", async (t) => {
  const rows = Array.from({ length: 1001 }, (_, i) =>
    draft(i + 1, {
      variant_count: 1001,
      product_gid: "gid://shopify/Product/1",
    }),
  );
  const h = await mount(t, rows);
  for (let i = 1; i <= 25; i++) h.box(i).click();
  h.button("Next drafts").click();
  h.box(26).click();
  assert.equal(h.box(26).checked, false);
  assert.match(h.panel.textContent, /up to 25 variants/);
  h.plan();
  h.review();
  h.accept();
  assert.match(h.result().textContent, /25 marked variants/);
  assert.match(h.result().textContent, /CAD 312.50/);
  assert.doesNotMatch(h.result().textContent, /#26\b/);
  rows.at(-1).stock = -1;
  const e = new h.w.MouseEvent("click", { cancelable: true });
  assert.equal(h.link().dispatchEvent(e), false);
  assert.equal(h.link(), null);
  assert.equal(h.button("Review discount plan").disabled, true);
});
