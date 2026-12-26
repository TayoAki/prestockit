import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport } from "./reports.js";

const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
const owner = {
  shop: "demo.myshopify.com",
  ordersEnabled: true,
  canViewAlerts: true,
  canManagePlan: true,
};
const preview = {
  zone: "America/New_York",
  refreshed: Date.parse("2026-03-10T12:00Z"),
  products: [{ id: "19", handle: "sample-product", waiting: 17, variants: [] }],
  totals: { waiting: 17 },
  proof: "synthetic-proof",
};

async function dashboard(t, access = owner) {
  const w = new JSDOM(html, {
    runScripts: "dangerously",
    url: "https://dashboard.example.test/",
  }).window;
  t.after(() => w.close());
  const get = (id) => w.document.getElementById("ps-wait-" + id);
  const form = get("filters"),
    panel = get("report"),
    calls = [],
    files = [];
  const tick = () => new Promise((resolve) => w.setTimeout(resolve, 0));
  const edit = (key, value) => {
    const input = form.elements[key];
    input.value = value;
    input.dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  w.orderAction = async (filters) => {
    calls.push(structuredClone(filters));
    if (filters.watch)
      return {
        zone: preview.zone,
        refreshed: preview.refreshed,
        watch: filters.watch,
        installationGap: true,
        rows: [{ title: "Sample", waiting: 11, highlighted: true }],
        totals: { waiting: 11, highlighted: 1 },
      };
    return preview;
  };
  w.URL.createObjectURL = (blob) => {
    files.push(blob);
    return "blob:fixture";
  };
  w.HTMLAnchorElement.prototype.click = () => {};
  w.renderOrders(access);
  if (!panel.hidden) panel.open = true;
  await tick();
  const preset = get("preset");
  assert.ok(preset, "The waitlist needs session filter controls");
  return {
    w,
    panel,
    form,
    edit,
    calls,
    files,
    tick,
    preset,
    remember: get("remember"),
    recall: get("recall"),
    clear: get("forget"),
    note: get("preset-status"),
    results: get("results"),
    status: get("status"),
  };
}

test("F14.18 owner reuses watchboard filters without saving a search or automatically running the report", async (t) => {
  const {
    w,
    panel,
    form,
    edit,
    calls,
    files,
    tick,
    preset,
    remember,
    recall,
    clear,
    note,
    results,
    status,
  } = await dashboard(t);
  assert.equal(preset.hidden, false);
  assert.equal(note.getAttribute("role"), "status");
  assert.ok(recall.disabled && clear.disabled);
  assert.equal(calls.length, 1);
  for (const button of [remember, recall, clear]) {
    assert.equal(button.type, "button");
    assert.ok(button.textContent.trim());
    assert.equal(button.tabIndex, 0);
  }
  edit("period", "watch");
  edit("q", "sample-sku-123");
  edit("groupBy", "variant");
  edit("minimum", "9");
  edit("matching", "only");
  remember.focus();
  remember.click();
  assert.equal(w.document.activeElement, remember);
  assert.match(note.textContent, /variant/i);
  assert.match(note.textContent, /9/);
  assert.doesNotMatch(
    preset.textContent,
    /sample-|synthetic-proof|demo\.myshopify|2026-/,
  );
  assert.equal(calls.length, 1);
  edit("q", "different");
  edit("period", "active");
  edit("minimum", "1");
  edit("groupBy", "product");
  edit("matching", "all");
  form.requestSubmit();
  await tick();
  assert.equal(results.querySelector(".summary b").textContent, "17");
  recall.click();
  assert.equal(form.elements.q.value, "");
  assert.equal(form.elements.period.value, "watch");
  assert.equal(w.document.activeElement, form.elements.period);
  assert.equal(form.querySelector("fieldset").disabled, false);
  assert.equal(results.childElementCount, 0);
  assert.match(status.textContent, /Refresh waitlist/);
  panel.open = false;
  await tick();
  panel.open = true;
  await tick();
  w.renderOrders(owner);
  await tick();
  assert.equal(calls.length, 2);
  assert.equal(results.childElementCount, 0);
  form.requestSubmit();
  assert.deepEqual(calls.at(-1), {
    view: "waitlist",
    period: "watch",
    q: "",
    watch: { by: "variant", minimum: 9, only: true },
  });
  await tick();
  assert.equal(results.querySelector(".summary b").textContent, "11");
  assert.match(results.textContent, /Weekly figures are unavailable/);
  assert.doesNotMatch(results.textContent, /Week before|Last week/);
  assert.equal(results.querySelector("button"), null);
  clear.focus();
  clear.click();
  assert.equal(w.document.activeElement, remember);
  assert.ok(recall.disabled && clear.disabled);
  assert.equal(form.elements.minimum.value, "9");
  assert.equal(results.querySelector(".summary b").textContent, "11");
  assert.equal(calls.length, 3);
  assert.equal(files.length, 0);
  assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
});

test("F14.18 hidden or re-enabled controls cannot give a non-owner a preset", async (t) => {
  const { w, panel, preset, remember, recall, note, calls } = await dashboard(
    t,
    {
      ...owner,
      canManagePlan: false,
      canViewAlerts: false,
    },
  );
  assert.ok(panel.hidden && preset.hidden && remember.disabled);
  panel.hidden = preset.hidden = remember.disabled = false;
  panel.open = true;
  remember.click();
  assert.equal(note.textContent, "");
  assert.equal(recall.disabled, true);
  assert.equal(calls.length, 0);
  panel.open = false;
  w.renderOrders(owner);
  assert.equal(recall.disabled, true);
});

test("F14.18 invalid periods, groupings, match choices and thresholds cannot replace a validated preset", async (t) => {
  const { w, edit, form, remember, recall, note, calls } = await dashboard(t);
  edit("period", "watch");
  edit("minimum", "999999");
  remember.click();
  for (const value of ["", "0", "-1", "1.5", "1000000"]) {
    edit("minimum", value);
    remember.click();
    assert.match(note.textContent, /unchanged/i);
    recall.click();
    assert.equal(form.elements.minimum.value, "999999");
  }
  for (const key of ["period", "groupBy", "matching"]) {
    const field = form.elements[key];
    field.add(new w.Option("Extra", "unexpected"));
    edit(key, "unexpected");
    remember.click();
    assert.match(note.textContent, /unchanged/i);
    assert.doesNotMatch(note.textContent, /unexpected/);
    recall.click();
    assert.equal(form.elements.period.value, "watch");
    assert.equal(form.elements.groupBy.value, "product");
    assert.equal(form.elements.matching.value, "all");
  }
  edit("minimum", "1");
  remember.click();
  edit("minimum", "3");
  recall.click();
  assert.equal(form.elements.minimum.value, "1");
  assert.equal(calls.length, 1);
});

test("F14.18 PS-13-13 relative periods replace watch settings and only an explicit refresh resolves the shop window", async (t) => {
  const { w, edit, form, remember, recall, calls, tick, results, status } =
    await dashboard(t);
  edit("period", "watch");
  edit("minimum", "86");
  remember.click();
  for (const period of ["seven", "thirty", "month", "active", "week"]) {
    edit("period", period);
    edit("q", "SKU-42");
    remember.click();
    edit("period", "watch");
    recall.click();
    assert.equal(form.elements.period.value, period);
    assert.equal(form.elements.q.value, "");
    assert.equal(form.elements.minimum.value, "5");
    assert.equal(form.querySelector("fieldset").disabled, true);
  }
  assert.equal(calls.length, 1);
  const db = database(":memory:");
  db.run("insert into stores(shop) values(?)", owner.shop);
  const start = Date.parse("2026-03-02T05:00Z"),
    end = Date.parse("2026-03-09T04:00Z");
  db.run(
    "update installations set installed=? where shop=?",
    start,
    owner.shop,
  );
  db.run(
    "insert into items(shop,id,title,product_gid) values(?, '10', 'Sample', 'gid://shopify/Product/20')",
    owner.shop,
  );
  for (const created of [start - 1, start, end - 1, end]) {
    db.run(
      "insert into alerts(shop,id,recipient,email,code,created) values(?, '10', ?, 'synthetic@example.test', ?, ?)",
      owner.shop,
      "fixture-" + created,
      "ref-" + created,
      created,
    );
  }
  let request;
  w.orderAction = (filters) => {
    assert.deepEqual(structuredClone(filters), {
      view: "waitlist",
      period: "week",
      q: "",
    });
    request = orderReport(
      db,
      owner.shop,
      async () => ({ shop: { ianaTimezone: "America/New_York" } }),
      { ...filters, actor: "1", now: Date.parse("2026-03-10T12:00Z") },
      { waitlistReports: true, demandPlanner: true },
    );
    return request;
  };
  form.requestSubmit();
  await request;
  await tick();
  assert.match(status.textContent, /2026-03-02 through 2026-03-08/);
  assert.equal(results.querySelector(".summary b").textContent, "2");
  assert.match(results.textContent, /installation may cover only part/);
  assert.match(results.textContent, /1Previous requests/);
  assert.equal(results.querySelector("button"), null);
});

test("F14.18 recalling identical filters invalidates late previews and downloads, including after clearing the preset", async (t) => {
  const {
    w,
    form,
    panel,
    tick,
    remember,
    recall,
    clear,
    results,
    files,
    status,
  } = await dashboard(t);
  remember.click();
  const pending = [];
  w.orderAction = (filters) =>
    new Promise((resolve) => pending.push({ filters, resolve }));
  results.querySelector("button").closest("details").open = true;
  results.querySelector("button").click();
  assert.equal(pending[0].filters.proof, preview.proof);
  recall.click();
  pending[0].resolve({ csv: "fixture", file: "prestockit-waitlist.csv" });
  await tick();
  assert.equal(files.length, 0);
  assert.equal(results.childElementCount, 0);
  form.requestSubmit();
  recall.click();
  clear.click();
  panel.open = false;
  await tick();
  panel.open = true;
  await tick();
  w.renderOrders(owner);
  pending[1].resolve(preview);
  await tick();
  assert.equal(pending.length, 2);
  assert.equal(results.childElementCount, 0);
  assert.match(status.textContent, /Refresh waitlist/);
});

test("F14.18 PS-16-10 revocation, dashboard invalidation and shop switches discard presets and reject delayed results", async (t) => {
  const {
    w,
    panel,
    edit,
    form,
    tick,
    preset,
    remember,
    recall,
    clear,
    note,
    results,
    files,
  } = await dashboard(t);
  const read = w.orderAction;
  for (const change of [
    { canViewAlerts: false },
    { canManagePlan: false },
    { ordersEnabled: false },
    { reportFailed: true },
    { shop: "second.myshopify.com" },
    { shop: null },
    null,
  ]) {
    edit("period", "watch");
    edit("minimum", "52");
    edit("q", "sample");
    remember.click();
    assert.equal(recall.disabled, false);
    let complete;
    w.orderAction = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    form.requestSubmit();
    w.renderOrders(change ? { ...owner, ...change } : {});
    assert.equal(panel.open, false);
    assert.equal(note.textContent, "");
    assert.equal(preset.hidden, change?.shop !== "second.myshopify.com");
    assert.ok(recall.disabled && clear.disabled);
    assert.equal(form.elements.q.value, "");
    assert.equal(form.elements.period.value, "active");
    assert.equal(form.elements.minimum.value, "5");
    remember.onclick();
    recall.onclick();
    w.renderOrders(owner);
    complete(preview);
    await tick();
    assert.equal(results.childElementCount, 0);
    assert.equal(note.textContent, "");
    assert.equal(recall.disabled, true);
    w.orderAction = read;
    panel.open = true;
    await tick();
  }
  remember.click();
  let finish;
  w.orderAction = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  results.querySelector("button").closest("details").open = true;
  results.querySelector("button").click();
  w.renderOrders({ ...owner, canViewAlerts: false });
  finish({ csv: "fixture", file: "prestockit-waitlist.csv" });
  await tick();
  assert.equal(files.length, 0);
  assert.ok(
    preset.hidden && remember.disabled && recall.disabled && clear.disabled,
  );
});

test("F14.18 page exit discards the preset even if the browser keeps the dashboard in memory", async (t) => {
  const { w, panel, form, edit, remember, recall, results, note } =
    await dashboard(t);
  edit("period", "month");
  remember.click();
  w.dispatchEvent(new w.PageTransitionEvent("pagehide", { persisted: true }));
  assert.equal(panel.open, false);
  assert.equal(recall.disabled, true);
  assert.equal(note.textContent, "");
  assert.equal(form.elements.period.value, "active");
  assert.equal(results.childElementCount, 0);
});
