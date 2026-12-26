import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";

const panels = ["workspace", "diagnostics"]
  .map((name) =>
    readFileSync(new URL("./" + name + "-admin.html", import.meta.url), "utf8"),
  )
  .join("");
const now = Date.UTC(2026, 11, 25);
const projection = () => ({
  outcome: "verified",
  checked: now - 599980,
  theme: "84",
});
const inspection = () => ({
  ...projection(),
  checked: now,
  expires: now + 600000,
  template: "product.blue",
  surface: "live",
  total: 1,
  visible: 1,
});

function dashboard(t, saved = false) {
  const w = new JSDOM('<main id="progress"></main>' + panels, {
    runScripts: "dangerously",
    url: "https://example.test/",
  }).window;
  t.after(() => w.close());
  const doc = w.document,
    root = doc.querySelector("main");
  let time = now,
    sequence = 0;
  const pending = new Map();
  w.Date.now = () => time;
  w.setTimeout = (run, delay) => {
    const id = ++sequence;
    pending.set(id, { due: time + delay, run });
    return id;
  };
  w.clearTimeout = (id) => pending.delete(id);
  const tick = (ms, deliver = true) => {
    time += ms;
    for (const [id, { due, run }] of [...pending])
      if (deliver && due <= time && pending.delete(id)) run();
  };
  const row = {
    id: "52",
    stock: 0,
    url: "https://example.test/products/blue",
    title: "Blue",
    template: "product.blue",
    product_gid: "gid://shopify/Product/20",
    plan: "598",
    eta: "2099-01-01",
    policy: "CONTINUE",
    planonly: 1,
    placement: projection(),
  };
  const data = {
    items: [row],
    preferences: {
      tour: { changed: saved ? now - 5 : 0, values: { tourStep: "orders" } },
      dashboard: { values: { cardIds: [] } },
    },
    catalogHealth: { state: "ready", attempted: now - 1, completed: now },
    billing: { allowed: true },
    ordersEnabled: true,
    canManagePlan: true,
    themeEditorAccess: "owner",
  };
  const files = [];
  w.URL.revokeObjectURL = () => {};
  w.URL.createObjectURL = (blob) => {
    files.push(blob);
    return "blob:fixture";
  };
  w.HTMLAnchorElement.prototype.click = () => {};
  const change = () => doc.dispatchEvent(new w.Event("ps:placement-change"));
  w.renderWorkspace(root, data, () => assert.fail("must stay read-only"));
  w.renderDiagnostics(root, data, () => false);
  const [review, tour] = root.querySelectorAll(".ps-workspace details");
  review.open = tour.open = true;
  review.dispatchEvent(new w.Event("toggle"));
  review.querySelector("input").click();
  const pane = root.querySelector(".ps-diagnostics");
  pane.open = true;
  pane.ontoggle();
  const area = pane.querySelector("textarea"),
    select = pane.querySelector("select");
  select.value = row.id;
  select.dispatchEvent(new w.Event("change"));
  const download = [...pane.querySelectorAll("button")].find(
    (b) => b.textContent === "Download JSON",
  );
  const latest = async () => {
    const reader = new w.FileReader();
    const text = await new Promise((resolve, reject) => {
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsText(files.at(-1));
    });
    return JSON.parse(text);
  };
  const report = () => JSON.parse(area.value);
  function check(valid) {
    assert.equal(report().liveBlock === "verified", valid);
    assert.equal(
      review.querySelector('a[href="#setup"]').textContent,
      valid ? "Recorded" : "Review",
    );
    assert.equal(review.querySelector("input").checked, true);
    assert.match(review.textContent, valid ? /10 of 10/ : /7 of 10/);
    assert.match(
      tour.textContent,
      saved
        ? /Review the order/
        : valid
          ? /Test the purchase path/
          : /Check the app block/,
    );
    assert.equal(!!root.querySelector(":scope > .warning"), !valid);
  }
  return {
    root,
    row,
    data,
    change,
    tick,
    pending,
    report,
    check,
    review,
    tour,
    download,
    latest,
    files,
    area,
    pane,
    select,
  };
}

test("PS-01-15 live invalidation and receipt update the open evidence, weights, tour and owner JSON immediately", async (t) => {
  const h = dashboard(t);
  h.check(true);
  h.row.placement = null;
  h.change();
  h.check(false);
  h.download.click();
  assert.equal((await h.latest()).liveBlock, "unknown");
  h.row.placement = inspection();
  h.change();
  h.check(true);
  h.download.click();
  assert.equal((await h.latest()).liveBlock, "verified");
  h.row.placement.outcome = "disconnected";
  h.change();
  h.check(false);
  assert.equal(h.report().liveBlock, "disconnected");
});
test("PS-01-15 partial, malformed, hidden, preview, expired and wrong-template evidence never earns live credit", (t) => {
  const h = dashboard(t);
  for (const patch of [
    { theme: null },
    { theme: 84 },
    { theme: "0" },
    { theme: "2".repeat(21) },
    { template: undefined },
    { surface: undefined },
    { surface: "preview" },
    { template: "product.red" },
    { checked: String(now) },
    { checked: now + 1 },
    { checked: now - 600000, expires: now },
    { expires: now + 5000 },
    { visible: 0 },
    { visible: undefined },
    { total: 2 },
    { total: undefined },
    { outcome: "missing" },
  ]) {
    h.row.placement = { ...inspection(), ...patch };
    h.change();
    h.check(false);
  }
  h.row.placement = projection();
  h.change();
  h.check(true);
  h.row.template = "product.red";
  h.change();
  h.check(false);
  h.row.template = "product.blue";
  h.row.url = null;
  h.change();
  h.check(false);
});
test("PS-01-15 the ten-minute boundary automatically clears loaded results, preserves manual progress and cancels old deadlines", async (t) => {
  for (const saved of [true, false]) {
    const h = dashboard(t, saved);
    h.tick(19);
    h.check(true);
    h.tick(1);
    h.check(false);
    h.download.click();
    assert.equal((await h.latest()).liveBlock, "stale");
    h.row.placement = inspection();
    h.change();
    h.tick(599979);
    h.check(true);
    h.tick(1);
    h.check(false);
  }
});
test("PS-01-15 delayed timers cannot export stale evidence or permit a detached selection", async (t) => {
  const h = dashboard(t);
  h.tick(30, false);
  h.download.click();
  assert.equal(h.files.length, 0);
  assert.equal(h.report().liveBlock, "stale");
  h.row.placement = inspection();
  h.change();
  h.check(true);
  h.data.items = [];
  h.change();
  assert.equal(h.report().variant, "unselected");
  assert.equal(h.select.value, "");
  assert.equal(h.report().liveBlock, "unknown");
  assert.equal(
    h.review.querySelector('a[href="#setup"]').textContent,
    "Review",
  );
  h.root.remove();
  await Promise.resolve();
  assert.equal(h.area.value, "");
  assert.equal(h.pending.size, 0);
  h.download.click();
  assert.equal(h.files.length, 0);
  assert.doesNotMatch(h.review.textContent, /Recorded/);
});
test("PS-01-15 ambiguous IDs cannot lend active evidence to a different selection", (t) => {
  const h = dashboard(t);
  h.data.items.push({
    ...h.row,
    template: "product.red",
    plan: null,
    placement: null,
  });
  h.change();
  h.check(false);
  assert.equal(h.report().variant, "unselected");
  assert.equal(h.select.value, "");
});
