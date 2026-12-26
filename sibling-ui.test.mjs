import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const source = readFileSync(new URL("./admin.html", import.meta.url), "utf8");
const product = "gid://shopify/Product/19";
const date1 = "2099-05-10",
  date2 = "2099-08-12";
const draft = {
  name: "April",
  revision: 2,
  date: "2099-04-01",
  saved: 1713000000000,
};
function family(n = 3) {
  return Array.from({ length: n }, (_, k) => ({
    id: String(k + 41),
    product_gid: product,
    title: "Tee / " + (k + 1),
    sku: "RED-" + (k + 1),
    url: "https://qa.example.test/products/tee",
    stock: 0,
    policy: "DENY",
    has_group: 0,
    planonly: 0,
    owned: 0,
    variant_count: n,
    price: 10 + k + ".50",
    currency: "CAD",
    draft: k === 1 ? draft : null,
  }));
}
function receipt({ name, lines }) {
  return {
    savedDrafts: lines.map(({ id, date, revision }) => ({
      id,
      date,
      name,
      revision: revision + 1,
      saved: Date.now(),
    })),
  };
}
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
  const replies = {},
    calls = [];
  w.shopify = { idToken: async () => "fixture" };
  w.fetch = async (path, options) => {
    assert.equal(path, "/admin");
    assert.equal(options.headers.Authorization, "Bearer fixture");
    const body = JSON.parse(options.body);
    calls.push(body);
    if (replies[body.action]) return replies[body.action](body);
    if (["load", "sync"].includes(body.action)) return Response.json(data);
    if (body.action === "saveFamilyDraft") return Response.json(receipt(body));
    throw Error("Unrecognized action");
  };
  const doc = w.document;
  await w.eval(doc.querySelector("script[type=module]").textContent);
  const all = (s, parent = doc) => [...parent.querySelectorAll(s)];
  const find = (s, parent = doc) => parent.querySelector(s);
  const box = () => find(".familyDraft");
  const open = () => {
    const panel = box();
    assert.ok(panel, "missing sibling draft editor");
    panel.open = true;
    panel.ontoggle();
    return panel;
  };
  const row = (id) => find('article[data-variant="' + id + '"]');
  const pick = (id) => find('input[type=checkbox][value="' + id + '"]', box());
  const date = (id) => find('input[type=date][data-id="' + id + '"]', box());
  const name = () => find("input[type=text]", box());
  const enter = (node, value) => {
    node.value = value;
    node.dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  const select = (id, eta) => {
    pick(id).click();
    enter(date(id), eta);
  };
  const save = () => find(".saveDraft", box());
  const search = (term) => enter(find("#search"), term);
  const sync = () => find("#sync").onclick();
  const dirty = () =>
    !w.dispatchEvent(new w.Event("beforeunload", { cancelable: true }));
  const button = (text) =>
    all("button", box()).find((x) => x.textContent === text);
  return {
    w,
    data,
    calls,
    replies,
    all,
    find,
    box,
    open,
    row,
    pick,
    date,
    name,
    enter,
    select,
    save,
    search,
    sync,
    dirty,
    button,
  };
}
test("PS-04-02 shows one opt-in family editor, keeps single drafts and submits only the selected siblings", async (t) => {
  const h = await mount(t);
  assert.equal(h.all(".familyDraft").length, 1);
  assert.equal(h.box().open, false);
  assert.equal(h.all(".campaign").length, 3);
  const panel = h.open();
  assert.equal(h.all("input[type=checkbox]:checked", panel).length, 0);
  assert.equal(h.save().disabled, true);
  assert.equal(h.all("input[type=number]", panel).length, 0);
  assert.doesNotMatch(
    panel.textContent,
    /Publish preorder|Require selling plan/,
  );
  h.enter(h.name(), "  Autumn  ");
  h.select(42, date1);
  h.select(43, date2);
  assert.equal(h.dirty(), true);
  assert.match(panel.textContent, /11.50 CAD/);
  assert.match(panel.textContent, /12.50 CAD/);
  assert.match(panel.textContent, /Pay in full/);
  assert.ok(h.all("input", panel).every((input) => input.labels.length));
  assert.equal(h.save().disabled, false);
  await h.save().onclick();
  assert.deepEqual(h.calls, [
    { action: "load" },
    {
      action: "saveFamilyDraft",
      id: "41",
      product,
      name: "Autumn",
      lines: [
        { id: "42", date: date1, revision: 2 },
        { id: "43", date: date2, revision: 0 },
      ],
    },
  ]);
  assert.equal(h.find(".campaign input[type=date]", h.row(42)).value, date1);
  assert.equal(h.find(".campaign input[type=text]", h.row(42)).value, "Autumn");
  assert.match(h.row(42).querySelector(".campaign").textContent, /Revision 3/);
  assert.equal(h.row(43).querySelector(".phase").textContent, "draft");
  assert.equal(h.row(41).querySelector(".phase").textContent, "ordinary");
  assert.equal(h.dirty(), false);
  assert.equal(h.save().disabled, true);
  assert.match(panel.textContent, /Storefront unchanged/);
});
test("PS-04-02 incomplete families, active sales, stale sync, insufficient permissions or enrollment conflicts cannot offer grouped drafting", async (t) => {
  for (const patch of [
    { canEdit: false },
    { billing: { allowed: false } },
    { catalogHealth: { state: "ready", completed: 1 } },
    { catalogHealth: { state: "failed", completed: Date.now() } },
    { launches: [{ id: "41", state: "queued" }] },
    { items: family(1) },
    {
      items: family().map((i) => ({
        ...i,
        plan: "444",
        has_group: 1,
        planonly: 1,
        owned: 1,
      })),
    },
    ...[
      { stock: null },
      { stock: 3 },
      { policy: null },
      { variant_count: 4 },
      { id: "42" },
      { price: null },
      { owned: 1 },
      { groupid: "unknown" },
      { planonly: 1 },
      { url: null },
      { pending: 1 },
      { has_group: 1 },
      { groupMismatch: true },
    ].map((change) => {
      const items = family();
      Object.assign(items[0], change);
      return { items };
    }),
  ]) {
    const h = await mount(t, patch);
    assert.equal(h.box(), null, JSON.stringify(patch));
    assert.equal(h.calls.length, 1);
  }
});
test("PS-04-02 protected active siblings stay unselected and a filtered sibling can draft another size", async (t) => {
  const items = family().map((i) => ({ ...i, planonly: 1, owned: 1 }));
  Object.assign(items[0], {
    has_group: 1,
    plan: "345",
    groupid: "gid://shopify/SellingPlanGroup/68",
    eta: date1,
    policy: "CONTINUE",
  });
  const h = await mount(t, { items });
  h.search("RED-3");
  h.open();
  assert.equal(h.all("#list article").length, 1);
  assert.ok(!h.pick(41) || h.pick(41).disabled);
  h.enter(h.name(), "Summer");
  h.select(42, date1);
  h.select(43, date2);
  h.pick(43).click();
  await h.save().onclick();
  assert.deepEqual(h.calls[1], {
    action: "saveFamilyDraft",
    product,
    id: "43",
    name: "Summer",
    lines: [{ id: "42", date: date1, revision: 2 }],
  });
});
test("PS-04-02 edits survive filtering and conflicts, compare after sync and require deliberate discard", async (t) => {
  const h = await mount(t);
  h.open();
  h.enter(h.name(), "Summer");
  h.select(42, date1);
  h.search("unrelated");
  assert.equal(h.box(), null);
  h.search("RED-3");
  h.open();
  assert.equal(h.name().value, "Summer");
  assert.equal(h.date(42).value, date1);
  h.replies.saveFamilyDraft = () =>
    Response.json({ error: "draft_conflict" }, { status: 409 });
  await h.save().onclick();
  assert.equal(h.dirty(), true);
  assert.equal(h.save().disabled, true);
  assert.match(h.box().textContent, /sync/i);
  h.data.items[1].draft = { ...draft, revision: 3, name: "Newer" };
  await h.sync();
  h.open();
  assert.equal(h.date(42).value, date1);
  assert.equal(h.save().disabled, true);
  assert.match(h.box().textContent, /Newer/);
  h.button("Keep my edits against these revisions").click();
  assert.equal(h.save().disabled, false);
  delete h.replies.saveFamilyDraft;
  await h.save().onclick();
  assert.equal(h.calls.at(-1).lines[0].revision, 3);
  assert.equal(h.dirty(), false);
  h.enter(h.name(), "More edits");
  h.button("Discard family edits").click();
  assert.equal(h.dirty(), true);
  h.button("Keep editing").click();
  assert.equal(h.name().value, "More edits");
  h.button("Discard family edits").click();
  h.button("Confirm discard").click();
  assert.equal(h.dirty(), false);
  assert.notEqual(h.name().value, "More edits");
});
test("PS-04-02 incomplete acknowledgments do not partially update drafts and revoked access clears private edits", async (t) => {
  const h = await mount(t);
  h.open();
  h.enter(h.name(), "Autumn");
  h.select(42, date1);
  h.select(43, date2);
  h.replies.saveFamilyDraft = (body) =>
    Response.json({ savedDrafts: receipt(body).savedDrafts.slice(0, 1) });
  await h.save().onclick();
  assert.equal(h.dirty(), true);
  assert.equal(h.save().disabled, true);
  assert.equal(
    h.find(".campaign input[type=date]", h.row(42)).value,
    draft.date,
  );
  assert.equal(h.date(42).value, date1);
  assert.equal(h.date(43).value, date2);
  assert.doesNotMatch(h.box().textContent, /Storefront unchanged/);
  await h.sync();
  h.open();
  h.replies.saveFamilyDraft = () =>
    Response.json({ error: "staff_access" }, { status: 403 });
  await h.save().onclick();
  assert.equal(h.box(), null);
  assert.equal(h.dirty(), false);
  assert.match(h.find("#notice").textContent, /Access changed/);
});
test("PS-04-02 unrelated unsaved input survives a single-flight family save and overlapping edits never post", async (t) => {
  const h = await mount(t);
  const single = h.find(".campaign input[type=text]", h.row(41));
  h.enter(single, "My unsaved work");
  h.open();
  h.enter(h.name(), "Summer");
  h.select(42, date1);
  assert.ok(h.pick(41).disabled);
  const sibling = h.find(".campaign input[type=text]", h.row(42));
  h.enter(sibling, "Other edits");
  assert.equal(h.save().disabled, true);
  await h.save().onclick();
  assert.equal(h.calls.length, 1);
  h.enter(sibling, draft.name);
  assert.equal(h.save().disabled, false);
  let finish;
  h.replies.saveFamilyDraft = (body) =>
    new Promise((resolve) => {
      finish = () => resolve(Response.json(receipt(body)));
    });
  const pending = h.save().onclick();
  await h.save().onclick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.length, 2);
  assert.equal(h.name().disabled, true);
  assert.equal(sibling.disabled, true);
  finish();
  await pending;
  assert.equal(single.value, "My unsaved work");
  assert.equal(single.isConnected, true);
  assert.equal(sibling.disabled, false);
  assert.equal(h.dirty(), true);
  assert.equal(h.find(".campaign input[type=date]", h.row(42)).value, date1);
});
test("PS-04-02 empty names, elapsed dates and more than fifty selections are never submitted", async (t) => {
  const h = await mount(t, { items: family(51) });
  h.open();
  h.select(41, "2000-01-01");
  h.enter(h.name(), "  ");
  assert.equal(h.save().disabled, true);
  h.enter(h.name(), "Capsule");
  assert.equal(h.save().disabled, true);
  h.enter(h.date(41), date1);
  for (let id = 42; id < 91; id++) h.select(id, date2);
  assert.equal(h.pick(91).disabled, true);
  await h.save().onclick();
  assert.equal(h.calls.at(-1).lines.length, 50);
  assert.equal(
    h.calls.at(-1).lines.some((l) => l.id === "91"),
    false,
  );
});
