import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { inventorySignal } from "./inventory.js";

const ui = () =>
  readFileSync(new URL("./diagnostics-admin.html", import.meta.url), "utf8");
const store = "dont-disclose.myshopify.com";
const long = "9007199254740999207";
const secret = "SHOULD_NEVER_LEAVE";
const now = Date.parse("2026-12-26T12:00:00Z");
const guard = (x) => x.documents?.length === 3 && x.revision === secret;
function variant(id = long) {
  return {
    id,
    title: "Jacket <img> " + secret,
    sku: "Wool-S",
    stock: -999111,
    price: "918375.41",
    currency: "USD",
    url: "https://" + store + "/products/" + secret,
    product_gid: "gid://shopify/Product/" + id,
    variant_count: 1,
    template: "product." + secret,
    planonly: 0,
    owned: 0,
    has_group: 0,
    plan: null,
    groupid: null,
    policy: "DENY",
    groupMismatch: false,
    pending: 0,
    draft: {
      name: "owner@example.test",
      date: "2099-05-01",
      revision: 271112,
      saved: now - 1000,
    },
    placement: { checked: now - 500, theme: "234567899", outcome: "verified" },
  };
}
function fixture() {
  return {
    shop: store,
    canManagePlan: true,
    themeEditorAccess: "owner",
    canEdit: true,
    preferences: { dashboard: { proof: secret } },
    items: [variant()],
    billing: {
      allowed: true,
      ending: false,
      mode: "Free plan verified",
      url: "https://example.test/" + secret,
    },
    acceptance: {
      shop: store,
      version: secret,
      qa: true,
      completed: now - 999,
      revision: secret,
      documents: [1, 2, 3],
    },
    catalogHealth: {
      state: "ready",
      attempted: now - 2500,
      completed: now - 500,
    },
    operations: { needsReview: [], waiting: { requests: 956712 } },
    mail: true,
    localInbox: false,
    webhookConfigured: true,
    ordersEnabled: true,
    reportFailed: false,
  };
}
function view(t, data = fixture(), check = guard) {
  const w = new JSDOM("<main><div id=psChecks></div></main>" + ui(), {
    runScripts: "dangerously",
    url: "https://example.test/",
  }).window;
  let time = now;
  w.Date.now = () => time;
  const doc = w.document,
    q = (selector) => doc.querySelector(selector);
  let network = 0;
  w.fetch = () => network++;
  const copy = [],
    files = [],
    links = [];
  Object.defineProperty(w.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text) => copy.push(text) },
  });
  w.URL.createObjectURL = (blob) => {
    files.push(blob);
    return "blob:fixture";
  };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () {
    links.push(this.download);
  };
  t.after(() => {
    assert.equal(network, 0);
    assert.equal(w.localStorage.length, 0);
    assert.equal(w.sessionStorage.length, 0);
    w.close();
  });
  w.renderDiagnostics(q("main"), data, check);
  const box = q(".ps-diagnostics");
  if (box) {
    box.open = true;
    box.ontoggle();
  }
  const btn = (text) =>
    [...doc.querySelectorAll("button")].find((x) => x.textContent === text);
  const enter = (node, value) => {
    node.value = value;
    node.dispatchEvent(
      new w.Event(node.tagName === "SELECT" ? "change" : "input", {
        bubbles: true,
      }),
    );
  };
  const choose = (id = long) => enter(q("select"), id);
  const report = () => JSON.parse(q("textarea").value);
  const download = () =>
    new Promise((resolve, reject) => {
      const r = new w.FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsText(files.at(-1));
    });
  return {
    q,
    doc,
    box,
    data,
    btn,
    w,
    choose,
    report,
    copy,
    files,
    links,
    enter,
    download,
    tick: (d) => (time += d),
  };
}
test("Owner diagnostics require explicit dashboard and owner evidence, collect nothing and clear selectors on close", (t) => {
  for (const patch of [
    { canManagePlan: false },
    { canManagePlan: undefined },
    { themeEditorAccess: "unverified" },
    { preferences: null },
  ]) {
    assert.equal(view(t, { ...fixture(), ...patch }).box, null);
  }
  const h = view(t);
  assert.equal(h.report().variant, "unselected");
  h.choose();
  assert.equal(h.report().variant, "selected");
  assert.equal(h.copy.length, 0);
  assert.equal(h.files.length, 0);
  h.box.open = false;
  h.box.ontoggle();
  assert.equal(h.q("textarea"), null);
  assert.equal(h.q("select"), null);
  h.box.open = true;
  h.box.ontoggle();
  assert.equal(h.report().variant, "unselected");
});
test("Owner diagnostics isolate test agreement, catalog freshness, installation evidence, selected draft and placement", (t) => {
  const h = view(t);
  h.choose();
  const r = h.report();
  assert.equal(r.catalog, "fresh");
  assert.equal(r.agreement, "test_only");
  assert.equal(r.plan, "verified_free");
  assert.equal(r.liveBlock, "verified");
  assert.equal(r.draft, "future_date");
  assert.equal(r.draftCatalog, "candidate");
  assert.equal(r.inventoryReceipt, "unknown");
  assert.equal(r.appApproval, "unknown");
  assert.equal(r.mailWebhook, "configured");
  assert.equal(h.q("img"), null);
  h.data.acceptance.qa = false;
  h.data.items[0].placement.outcome = "missing";
  h.btn("Recheck loaded evidence").click();
  assert.equal(h.report().agreement, "recorded");
  assert.equal(h.report().liveBlock, "missing");
  assert.match(h.box.textContent, /Add one Preorder block/);
});
test("Owner diagnostics use fixed values for downloads and clipboard, including malicious raw fields and DOM changes", async (t) => {
  const data = fixture();
  Object.defineProperties(data, {
    stats: {
      get() {
        throw Error("Forbidden sales access");
      },
    },
    notifications: {
      get() {
        throw Error("Forbidden recipients");
      },
    },
  });
  const h = view(t, data);
  h.choose();
  const text = h.q("textarea").value;
  const value = JSON.parse(text);
  for (const v of Object.values(value)) assert.match(v, /^[a-z_]+$/);
  assert.doesNotMatch(
    text,
    /https?|SHOULD|example|Jacket|product\.|\d|@|\.com|Wool-S/,
  );
  h.q("textarea").value = "injected " + secret;
  await h.btn("Copy report").onclick();
  assert.deepEqual(h.copy, [text]);
  h.btn("Download JSON").click();
  assert.deepEqual(h.links, ["prestockit-diagnostics.json"]);
  assert.equal(await h.download(), text);
  assert.equal(h.q("a"), null);
});
test("Owner diagnostics refuse stale output on changed facts, expiration, detached panels or lost role", async (t) => {
  const h = view(t);
  h.choose();
  h.tick(600000);
  await h.btn("Copy report").onclick();
  assert.equal(h.copy.length, 0);
  assert.equal(h.report().liveBlock, "stale");
  assert.equal(h.report().catalog, "stale");
  assert.notEqual(h.report().draftCatalog, "candidate");
  h.data.canManagePlan = false;
  h.btn("Download JSON").click();
  assert.equal(h.files.length, 0);
  const b = view(t);
  b.choose();
  const copy = b.btn("Copy report");
  b.box.remove();
  await copy.onclick();
  assert.equal(b.copy.length, 0);
});
test("Owner diagnostics never promote unavailable evidence, hidden placements, previews or stale sibling observations", (t) => {
  const data = fixture();
  const v = data.items[0];
  const h = view(t, data);
  h.choose();
  const refresh = () => {
    h.btn("Recheck loaded evidence").click();
    return h.report();
  };
  for (const state of [
    "wrong_target",
    "duplicate",
    "disconnected",
    "hidden",
    "missing",
  ]) {
    v.placement.outcome = state;
    assert.equal(refresh().liveBlock, state);
  }
  for (const change of [
    { surface: "preview" },
    { theme: null },
    { visible: 0 },
    { total: 2 },
    { checked: now + 5 },
    { template: "product.other" },
    { outcome: "constructor" },
    { outcome: secret },
  ]) {
    v.placement = { theme: "55", checked: now, outcome: "verified", ...change };
    assert.notEqual(refresh().liveBlock, "verified");
    assert.doesNotMatch(h.q("textarea").value, /SHOULD|constructor/);
  }
  delete v.placement;
  assert.equal(refresh().liveBlock, "unknown");
  v.variant_count = 2;
  assert.notEqual(refresh().draftCatalog, "candidate");
  const sibling = { ...v, id: "55", stock: 1 };
  data.items.push(sibling);
  assert.equal(refresh().draftCatalog, "stock_review");
  sibling.stock = 0;
  sibling.pending = 1;
  assert.notEqual(refresh().draftCatalog, "candidate");
  sibling.pending = 0;
  sibling.has_group = null;
  assert.notEqual(refresh().draftCatalog, "candidate");
  data.catalogHealth.attempted = now;
  assert.notEqual(refresh().catalog, "fresh");
  data.billing = { mode: "Unmetered development", allowed: true };
  assert.equal(refresh().plan, "development");
  data.acceptance.shop = "other.myshopify.com";
  assert.equal(refresh().agreement, "unknown");
});
test("Owner diagnostics require explicit selection for duplicate SKUs, find long IDs off-page and recover denied clipboard writes", async (t) => {
  const data = fixture();
  data.items.unshift(
    ...Array.from({ length: 60 }, (_, i) => variant(String(i + 1))),
  );
  const h = view(t, data);
  const query = h.q("input");
  h.enter(query, "wool-s");
  assert.equal(h.report().variant, "unselected");
  h.enter(query, long);
  h.choose();
  assert.equal(h.report().variant, "selected");
  h.w.navigator.clipboard.writeText = async () => {
    throw Error(secret);
  };
  await h.btn("Copy report").onclick();
  const area = h.q("textarea");
  assert.equal(h.doc.activeElement, area);
  assert.equal(area.selectionEnd, area.value.length);
  assert.doesNotMatch(h.q("[role=status]").textContent, /SHOULD/);
  h.enter(query, "No matches");
  assert.equal(h.report().variant, "unselected");
  assert.equal(h.report().liveBlock, "unknown");
});

test("Inventory webhook evidence prioritizes the oldest pending update and freezes the five-minute threshold at dashboard load", (t) => {
  const h = view(t),
    signal = {
      asOf: now,
      latest: now - 2000,
      processed: now - 1000,
      pendingSince: now - 299999,
    };
  h.data.inventorySignal = signal;
  const refresh = () => {
    h.btn("Recheck loaded evidence").click();
    return h.report().inventoryReceipt;
  };
  assert.equal(refresh(), "pending");
  assert.match(h.box.textContent, /oldest.*less than five minutes/i);
  h.tick(480000);
  h.choose();
  assert.equal(refresh(), "pending");
  signal.asOf++;
  assert.equal(refresh(), "overdue");
  assert.match(h.box.textContent, /five minutes or more/i);
  signal.processed = null;
  assert.equal(refresh(), "overdue");
  signal.pendingSince = signal.latest;
  assert.equal(refresh(), "pending");
  signal.processed = signal.latest - 1;
  assert.equal(refresh(), "unknown");
  signal.pendingSince = null;
  assert.equal(refresh(), "unknown");
  signal.processed = signal.latest;
  assert.equal(refresh(), "processed");
  assert.match(h.box.textContent, /subscription/i);
});
test("PS-14-01 an unresolved event survives the seven-day receipt window without implying an old success", (t) => {
  const d = database(":memory:");
  d.run("INSERT INTO stores(shop) VALUES(?)", store);
  const cutoff = now - 7 * 86400000;
  d.run(
    "INSERT INTO inventory_events VALUES(?, 'private', ?, 'hidden', NULL)",
    store,
    cutoff,
  );
  const data = fixture();
  data.inventorySignal = inventorySignal(d, store, now);
  const h = view(t, data);
  assert.equal(data.inventorySignal.latest, null);
  assert.equal(h.report().inventoryReceipt, "overdue");
  d.run("UPDATE inventory_events SET processed=? WHERE shop=?", now, store);
  data.inventorySignal = inventorySignal(d, store, now);
  h.btn("Recheck loaded evidence").click();
  assert.equal(h.report().inventoryReceipt, "unknown");
  assert.match(h.box.textContent, /seven days/);
});
test("Inventory webhook evidence with missing, future or inconsistent event fields stays unknown", (t) => {
  const h = view(t);
  const valid = {
    asOf: now,
    latest: now - 5000,
    processed: now - 2000,
    pendingSince: null,
  };
  for (const entry of [
    undefined,
    null,
    "",
    {},
    { asOf: now, latest: null, processed: null, pendingSince: null },
    ...[
      { asOf: "" },
      { asOf: Infinity },
      { asOf: 0 },
      { asOf: 9e15 },
      { latest: null },
      { latest: now + 1 },
      { latest: now - 7 * 86400000 },
      { latest: null, processed: null, pendingSince: now - 2000 },
      { latest: 0 },
      { processed: null },
      { processed: "" },
      { processed: now + 1 },
      { processed: now - 5001 },
      { processed: undefined },
      { pendingSince: now - 4999 },
      { pendingSince: now + 0.1 },
      { pendingSince: undefined },
      { pendingSince: "bad" },
      { pendingSince: 0 },
    ].map((patch) => ({ ...valid, ...patch })),
  ]) {
    h.data.inventorySignal = entry;
    h.btn("Recheck loaded evidence").click();
    assert.equal(h.report().inventoryReceipt, "unknown", JSON.stringify(entry));
  }
});
test("Inventory event reports export an allowlisted status without source, event ID or timestamps", async (t) => {
  const d = fixture();
  d.inventorySignal = {
    asOf: now,
    latest: now - 5000,
    processed: now - 2000,
    pendingSince: null,
    event: secret,
    receivedAt: "yesterday",
    source: "https://example.test/hooks/inventory",
  };
  const h = view(t, d);
  assert.equal(h.report().inventoryReceipt, "processed");
  await h.btn("Copy report").onclick();
  h.btn("Download JSON").click();
  const text = await h.download();
  assert.equal(text, h.copy[0]);
  assert.doesNotMatch(text, /https?|SHOULD|example|hooks|event|yesterday|\d/);
  assert.equal(JSON.parse(text).inventoryReceipt, "processed");
});
