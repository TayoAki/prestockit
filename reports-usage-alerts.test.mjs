import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";

const shop = "thresholds.myshopify.com",
  other = "distinct.myshopify.com";
const checked = Date.parse("2027-02-20T11:22Z");
const activity = {
  from: checked - 30 * 86400000,
  checked,
  beta: false,
  restock: { jobs: 5, receipts: 3, delivered: 2, retried: 1, unknown: 0 },
  delay: { jobs: 2, receipts: 1, delivered: 0, retried: 0, unknown: 1 },
};
const base = {
  shop,
  ordersEnabled: true,
  canManagePlan: true,
  canViewAlerts: true,
  billing: { allowed: true },
  stats: { orders: 11, units: 29, tests: 200, sent: 101 },
  planUsage: activity,
};
const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
function setup(t, crypto = webcrypto) {
  const { window: w } = new JSDOM(html, {
    url: "https://app.example.test/",
    runScripts: "dangerously",
  });
  t.after(() => w.close());
  Object.defineProperty(w, "crypto", { value: crypto });
  w.TextEncoder = TextEncoder;
  const el = (id) => w.document.getElementById("ps-usage-" + id);
  const panel = el("alerts"),
    notice = el("notice"),
    form = el("form"),
    status = el("status"),
    off = el("off");
  let actions = 0;
  w.fetch = w.orderAction = () => {
    actions++;
    throw Error("Unexpected data request");
  };
  const render = async (patch = {}) => {
    w.renderOrders({ ...base, ...patch });
    for (let i = 0; i < 50 && panel.getAttribute("aria-busy") === "true"; i++)
      await new Promise((resolve) => w.setTimeout(resolve, 5));
  };
  const save = (units = "", receipts = "") => {
    form.elements.units.value = String(units);
    form.elements.receipts.value = String(receipts);
    form.dispatchEvent(new w.Event("submit", { cancelable: true }));
  };
  return {
    w,
    panel,
    notice,
    form,
    status,
    off,
    render,
    save,
    store: w.localStorage,
    actions: () => actions,
  };
}
test("PS-01-05/13-16 local owner alerts default off, use original live units and retained provider receipts, and turn off cleanly", async (t) => {
  const { w, panel, notice, status, form, off, render, save, store, actions } =
    setup(t);
  await render();
  assert.equal(panel.hidden, false);
  assert.equal(store.length, 0);
  assert.equal(notice.textContent, "");
  assert.equal(notice.getAttribute("role"), "status");
  panel.open = true;
  save(29, 5);
  assert.match(notice.textContent, /29.*units/i);
  assert.doesNotMatch(notice.textContent, /receipts/i);
  assert.match(status.textContent, /saved/i);
  assert.equal(store.length, 1);
  const key = store.key(0);
  assert.match(key, /^prestockit:usage-alerts:v1:[a-f0-9]{64}$/);
  assert.doesNotMatch(key, /thresholds|myshopify/);
  assert.deepEqual(JSON.parse(store.getItem(key)), { units: 29, receipts: 5 });
  await render({ stats: { orders: 7, units: 27, tests: 900, sent: 101 } });
  assert.equal(notice.textContent, "");
  assert.equal(form.elements.units.value, "29");
  save("", 4);
  assert.match(notice.textContent, /4.*receipts/i);
  assert.deepEqual(JSON.parse(store.getItem(key)), { receipts: 4 });
  save(27, 4);
  assert.match(notice.textContent, /27.*units.+4.*receipts/i);
  off.click();
  assert.equal(store.length, 0);
  assert.equal(notice.textContent, "");
  assert.equal(form.elements.receipts.value, "");
  assert.match(status.textContent, /off/i);
  assert.equal(actions(), 0);
  assert.equal(w.document.activeElement, form.elements.units);
});
test("PS-13-14 incomplete evidence suppresses affected thresholds without dropping independent checks", async (t) => {
  const { notice, render, save } = setup(t);
  await render();
  save(2, 3);
  await render({ stats: { ...base.stats, unattributedTests: true } });
  assert.match(notice.textContent, /29.*units/i);
  assert.doesNotMatch(notice.textContent, /incomplete/i);
  await render({ stats: { ...base.stats, unattributed: true } });
  assert.match(notice.textContent, /units.*incomplete/i);
  assert.match(notice.textContent, /4.*receipts/i);
  assert.doesNotMatch(notice.textContent, /29/);
  await render({ ordersEnabled: false, reportFailed: true });
  assert.match(notice.textContent, /units.*incomplete/i);
  assert.match(notice.textContent, /4.*receipts/i);
  await render({
    planUsage: { ...activity, delay: { ...activity.delay, receipts: 999 } },
  });
  assert.match(notice.textContent, /receipts.*incomplete/i);
  assert.match(notice.textContent, /29.*units/i);
  await render({ planUsage: { ...activity, from: checked - 1000 } });
  assert.match(notice.textContent, /incomplete/i);
  assert.doesNotMatch(notice.textContent, /reached/i);
});
test("PS-16-10 local preferences stay shop-specific and cannot reappear after role loss", async (t) => {
  const { render, form, notice, panel, save, store } = setup(t);
  await render();
  save(3, 1);
  await render({ shop: other });
  assert.equal(form.elements.units.value, "");
  assert.equal(notice.textContent, "");
  save(999, 999);
  assert.equal(store.length, 2);
  await render();
  assert.equal(form.elements.units.value, "3");
  for (const patch of [
    { canManagePlan: false },
    { canViewAlerts: false },
    { billing: { allowed: false } },
    { planUsage: null },
    { shop: "not-a-shop" },
  ]) {
    await render(patch);
    assert.equal(panel.hidden, true);
    assert.equal(notice.textContent, "");
    assert.equal(form.elements.units.value, "");
    save(10, 30);
    await render();
    assert.equal(form.elements.units.value, "3");
  }
});
test("PS-16-10 an async key lookup cannot restore activity after shop access is revoked", async (t) => {
  let finish;
  const { w, store, panel, form, notice } = setup(t, {
    subtle: { digest: () => new Promise((resolve) => (finish = resolve)) },
  });
  store.setItem(
    "prestockit:usage-alerts:v1:" + "00".repeat(32),
    JSON.stringify({ units: 1 }),
  );
  w.renderOrders(base);
  w.renderOrders({});
  finish(new Uint8Array(32).buffer);
  await new Promise((resolve) => w.setTimeout(resolve, 5));
  assert.equal(panel.hidden, true);
  assert.equal(notice.textContent, "");
  assert.equal(form.elements.units.value, "");
});
test("PS-13-14 invalid preferences, unsafe thresholds, denied writes and sibling-tab opt-out avoid false success", async (t) => {
  const { w, panel, form, status, notice, render, save, store, off } = setup(t);
  await render();
  panel.open = true;
  for (const n of ["", 0, -1, 1.2, "9007199254740992"]) {
    save(n);
    assert.equal(store.length, 0);
  }
  save(10, 4);
  const key = store.key(0);
  store.setItem(key, '{"units":-1,"receipts":4,"extra":"<img>"}');
  await render();
  assert.equal(notice.textContent, "");
  assert.match(status.textContent, /invalid/i);
  assert.equal(panel.querySelector("img"), null);
  off.click();
  assert.equal(store.length, 0);
  const set = w.Storage.prototype.setItem;
  w.Storage.prototype.setItem = () => {
    throw Error("denied");
  };
  save(1);
  assert.match(status.textContent, /could not save/i);
  assert.equal(notice.textContent, "");
  w.Storage.prototype.setItem = set;
  save(5);
  assert.ok(notice.textContent);
  store.removeItem(key);
  w.dispatchEvent(new w.StorageEvent("storage", { key, storageArea: store }));
  assert.equal(notice.textContent, "");
  assert.equal(form.elements.units.value, "");
});
test("PS-16-10 inaccessible browser storage or insecure contexts cannot leak a clear-text key", async (t) => {
  const noCrypto = setup(t, {});
  await noCrypto.render();
  assert.match(noCrypto.status.textContent, /unavailable/i);
  assert.equal(noCrypto.store.length, 0);
  assert.equal(noCrypto.form.elements.units.disabled, true);
  const blocked = setup(t);
  Object.defineProperty(blocked.w, "localStorage", {
    get: () => {
      throw Error("blocked");
    },
  });
  await blocked.render();
  assert.match(blocked.status.textContent, /unavailable/i);
  assert.equal(blocked.form.elements.receipts.disabled, true);
});
