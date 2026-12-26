import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport } from "./reports.js";

const shop = "reports.myshopify.com",
  other = "sample.myshopify.com";
const now = Date.parse("2027-03-14T02:10Z");
const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
function mount(t, crypto = webcrypto) {
  const { window: w } = new JSDOM(html, {
    runScripts: "dangerously",
    url: "https://app.example.test/",
  });
  t.after(() => w.close());
  Object.defineProperty(w, "crypto", { value: crypto });
  w.TextEncoder = TextEncoder;
  const d = database(":memory:");
  for (const tenant of [shop, other]) {
    d.run("insert into stores(shop) values(?)", tenant);
    d.run(
      "update installations set installed=? where shop=?",
      Date.parse("2026-01-01"),
      tenant,
    );
  }
  const g = async () => ({ shop: { ianaTimezone: "America/New_York" } });
  const calls = [];
  const clock = { now, partial: false };
  w.Date.now = () => clock.now;
  w.orderAction = async (filters) => {
    calls.push(filters);
    const report = await orderReport(d, shop, g, {
      ...filters,
      actor: "1",
      now: clock.now,
    });
    if (clock.partial) {
      if (report.coverage) {
        report.coverage.complete = false;
        report.coverage.reason = "incomplete_pages";
      } else {
        report.complete = false;
        report.reason = "incomplete_pages";
        report.previous = null;
      }
    }
    return report;
  };
  const by = (id) => w.document.getElementById("ps-" + id);
  const panel = by("order-view"),
    form = by("order-filters");
  const controls = (type) => {
    const section = by(type + "-presets");
    return {
      section,
      slot: section.querySelector("select"),
      save: section.querySelector("[data-action=save]"),
      load: section.querySelector("[data-action=load]"),
      remove: section.querySelector("[data-action=delete]"),
      note: section.querySelector("[role=status]"),
    };
  };
  const tick = () => new Promise((resolve) => w.setTimeout(resolve, 15));
  const render = async (patch = {}) => {
    w.renderOrders({ shop, ordersEnabled: true, ...patch });
    await tick();
    for (
      let i = 0;
      i < 50 && by("order-presets")?.getAttribute("aria-busy") === "true";
      i++
    )
      await tick();
  };
  const open = async () => {
    await render();
    panel.open = true;
    await tick();
    by("order-presets").open = true;
    return controls("order");
  };
  const change = (input, value) => {
    input.value = value;
    input.dispatchEvent(new w.Event("change", { bubbles: true }));
  };
  return {
    w,
    by,
    panel,
    form,
    fields: form.elements,
    clock,
    controls,
    calls,
    render,
    open,
    change,
    tick,
    storage: w.localStorage,
  };
}
test("PS-13-13/16 order presets restore rolling shop dates and validated filters without loading or exporting data", async (t) => {
  const { w, by, form, fields, clock, calls, tick, open, storage } = mount(t);
  const { slot, save, load, remove, note } = await open();
  assert.equal(slot.options.length, 3);
  fields.from.value = "2027-03-07";
  fields.to.value = "2027-03-12";
  fields.finance.value = "PAID";
  fields.due.value = "upcoming";
  fields.scope.value = "qa";
  fields.currency.value = "eur";
  form.requestSubmit();
  await tick();
  save.click();
  assert.match(note.textContent, /saved/i);
  assert.equal(storage.length, 1);
  assert.match(
    storage.key(0),
    /^prestockit:report-presets:v1:[a-f0-9]{64}:order:1$/,
  );
  assert.ok(
    JSON.parse(storage.getItem(storage.key(0))).every(Number.isSafeInteger),
  );
  clock.now = Date.parse("2027-03-15T03:13Z");
  fields.finance.value = "";
  load.click();
  assert.match(note.textContent, /refresh|stale|complete/i);
  assert.equal(fields.finance.value, "");
  by("order-reset").click();
  await tick();
  fields.q.value = "do-not-retain";
  fields.searchBy.value = "sku";
  const before = calls.length;
  load.click();
  await tick();
  assert.equal(calls.length, before);
  assert.equal(fields.q.value, "");
  assert.equal(fields.searchBy.value, "number");
  assert.equal(fields.from.value, "2027-03-08");
  assert.equal(fields.to.value, "2027-03-13");
  assert.equal(fields.finance.value, "PAID");
  assert.equal(fields.due.value, "upcoming");
  assert.equal(fields.scope.value, "qa");
  assert.equal(fields.currency.value, "EUR");
  assert.equal(by("order-list").childElementCount, 0);
  assert.match(note.textContent, /Apply filters/);
  form.requestSubmit();
  await tick();
  assert.equal(calls.at(-1).tests, true);
  assert.equal(calls.at(-1).from, "2027-03-08");
  assert.equal(calls.at(-1).exportKind, undefined);
  remove.click();
  assert.equal(storage.length, 0);
  assert.equal(w.document.activeElement, slot);
});
test("PS-13-14 rejects invalid filters, search strings, corrupted slots and partial coverage", async (t) => {
  const { storage, w, fields, form, clock, tick, open } = mount(t);
  const { slot, save, load, remove, note } = await open();
  for (const [field, value] of [
    ["q", "buyer@example.test"],
    ["q", "#1008"],
    ["currency", "ZZZ"],
    ["from", "2025-01-01"],
    ["from", "2027-03-14"],
  ]) {
    const old = fields[field].value;
    fields[field].value = value;
    save.click();
    assert.equal(storage.length, 0);
    fields[field].value = old;
  }
  const extra = w.document.createElement("option");
  extra.value = "forged";
  fields.finance.append(extra);
  fields.finance.value = "forged";
  save.click();
  assert.equal(storage.length, 0);
  fields.finance.value = "";
  save.click();
  assert.equal(storage.length, 1);
  const key = storage.key(0);
  for (const raw of [
    "null",
    "[999]",
    "[-1,0,0,0,29,1]",
    '{"q":"private"}',
    '["x",1,"1"]',
  ]) {
    storage.setItem(key, raw);
    load.click();
    assert.match(note.textContent, /invalid/i);
    assert.doesNotMatch(note.textContent, /private/);
  }
  remove.click();
  assert.equal(storage.length, 0);
  clock.partial = true;
  form.requestSubmit();
  await tick();
  save.click();
  assert.match(note.textContent, /complete/i);
  assert.equal(storage.length, 0);
  slot.append(new w.Option("Forged", "99"));
  slot.value = "99";
  save.click();
  assert.equal(storage.length, 0);
});
test("PS-13-13 week and month presets remain distinct from order slots and require an explicit run", async (t) => {
  const { w, by, render, controls, tick, calls, storage, clock } = mount(t);
  await render();
  by("period-report").open = true;
  await tick();
  const { section, save, load, remove, note } = controls("period");
  section.open = true;
  const form = by("period-filters");
  form.elements.period.value = "month";
  form.elements.scope.value = "qa";
  form.requestSubmit();
  await tick();
  save.click();
  assert.equal(storage.length, 1);
  assert.deepEqual(JSON.parse(storage.getItem(storage.key(0))), [1, 1]);
  form.elements.period.value = "week";
  form.elements.scope.value = "live";
  form.dispatchEvent(new w.Event("input"));
  load.click();
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(form.elements.period.value, "month");
  assert.equal(form.elements.scope.value, "qa");
  assert.equal(by("period-results").childElementCount, 0);
  assert.match(note.textContent, /Run preorder report/);
  clock.partial = true;
  form.requestSubmit();
  await tick();
  save.click();
  assert.match(note.textContent, /complete/i);
  remove.click();
  assert.equal(storage.length, 0);
});
test("PS-16-10 presets are isolated by store and cleared from the screen after permission loss", async (t) => {
  const { w, by, render, open, controls, fields, change, storage } = mount(t);
  const { save, slot } = await open();
  change(slot, "2");
  save.click();
  assert.equal(storage.length, 1);
  await render({ shop: other });
  const next = controls("order");
  change(next.slot, "2");
  assert.equal(next.load.disabled, true);
  fields.scope.value = "qa";
  next.save.click();
  assert.equal(storage.length, 2);
  await render();
  const first = controls("order");
  change(first.slot, "2");
  assert.equal(first.load.disabled, false);
  first.load.click();
  assert.equal(fields.scope.value, "live");
  w.renderOrders({ shop, ordersEnabled: false, reportFailed: true });
  assert.equal(by("order-presets").hidden, true);
  assert.equal(by("period-presets").hidden, true);
  first.remove.click();
  assert.equal(storage.length, 2);
});
test("PS-16-10 blocked storage, stale shop key promises and quota failures do not enable an unverified preset", async (t) => {
  let unblock;
  const stale = mount(t, {
    subtle: { digest: () => new Promise((r) => (unblock = r)) },
  });
  stale.w.renderOrders({ shop, ordersEnabled: true });
  stale.w.renderOrders({});
  unblock(new Uint8Array(32).buffer);
  await stale.tick();
  assert.equal(stale.by("order-presets").hidden, true);
  const local = mount(t),
    controls = await local.open();
  local.w.Storage.prototype.setItem = () => {
    throw Error("denied");
  };
  controls.save.click();
  assert.match(controls.note.textContent, /storage|could not/i);
  assert.equal(controls.load.disabled, true);
  Object.defineProperty(local.w, "localStorage", {
    get: () => {
      throw Error("blocked");
    },
  });
  await local.render();
  assert.equal(local.controls("order").save.disabled, true);
});

test("PS-13-13 restored filters remain pending through close and reopen, and stale evidence blocks overwrite until refreshed", async (t) => {
  const { panel, form, fields, open, render, tick, calls, storage } = mount(t);
  const { save, load, note } = await open();
  save.click();
  const before = calls.length;
  fields.scope.value = "qa";
  load.click();
  assert.equal(fields.scope.value, "live");
  panel.open = false;
  await tick();
  panel.open = true;
  await tick();
  await render();
  assert.equal(calls.length, before);
  save.click();
  assert.match(note.textContent, /complete/);
  form.requestSubmit();
  await tick();
  assert.equal(calls.length, before + 1);
  const key = storage.key(0);
  const valid = JSON.parse(storage.getItem(key));
  for (const [i, v] of [
    [0, 2],
    [1, 99],
    [2, -1],
    [3, 30],
    [4, 30],
    [5, 1234],
  ]) {
    const bad = [...valid];
    bad[i] = v;
    storage.setItem(key, JSON.stringify(bad));
    load.click();
    assert.match(note.textContent, /invalid/);
  }
  assert.equal(calls.length, before + 1);
});
test("PS-13-13 new queries dismiss the previous saved-filter feedback", async (t) => {
  const { by, form, clock, tick, open, controls } = mount(t);
  const orders = await open();
  clock.partial = true;
  form.requestSubmit();
  await tick();
  orders.save.click();
  assert.match(orders.note.textContent, /complete/i);
  clock.partial = false;
  form.requestSubmit();
  await tick();
  assert.equal(orders.note.textContent, "");
  orders.save.click();
  assert.match(orders.note.textContent, /saved/i);
  orders.load.click();
  assert.match(orders.note.textContent, /Apply filters/);
  form.requestSubmit();
  await tick();
  assert.equal(orders.note.textContent, "");
  by("period-report").open = true;
  await tick();
  const period = controls("period");
  period.section.open = true;
  const calendar = by("period-filters");
  calendar.requestSubmit();
  await tick();
  period.save.click();
  period.load.click();
  assert.match(period.note.textContent, /Run preorder report/);
  calendar.requestSubmit();
  await tick();
  assert.equal(period.note.textContent, "");
});
