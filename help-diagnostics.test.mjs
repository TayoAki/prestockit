import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import test from "node:test";
import { JSDOM } from "jsdom";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
const panels = ["workspace", "help", "diagnostics"]
  .map((name) => read(name + "-admin.html"))
  .join("\n");
const owner = () => ({
  shop: "fixture.myshopify.com",
  canManagePlan: true,
  themeEditorAccess: "owner",
  canEdit: true,
  ordersEnabled: false,
  canViewAlerts: false,
  preferences: {
    dashboard: { values: { cardIds: ["guide"] } },
    tour: { values: { dismissed: false, tourStep: "catalog" } },
  },
  items: [{ id: "72", title: "PRIVATE_FIXTURE", sku: "PRIVATE_SKU" }],
  billing: { mode: "Test", allowed: true },
  stats: {},
});

async function fixture(t, assembled = false) {
  const source = assembled
    ? read("admin.html").replace("<!-- OPERATIONS -->", () => panels)
    : '<main><section id="progress"></section>' + panels + "</main>";
  const w = new JSDOM(source, {
    runScripts: "outside-only",
    url: "https://example.test/",
    pretendToBeVisual: true,
  }).window;
  const doc = w.document;
  const q = (selector) => doc.querySelector(selector);
  const calls = [];
  const errors = [];
  w.addEventListener("error", (e) => errors.push(e.message));
  const replies = [Response.json(owner())];
  w.shopify = { idToken: async () => "fixture" };
  w.fetch = async (path, options) => {
    calls.push(JSON.parse(options.body).action);
    assert.equal(path, "/admin");
    return replies.shift();
  };
  Object.defineProperty(w.navigator, "clipboard", {
    value: { writeText: () => calls.push("copy") },
  });
  w.URL.createObjectURL = () => calls.push("download");
  t.after(() => {
    if (assembled) q("#alertPanel").ontoggle = null;
    assert.equal(w.location.hash, "");
    assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
    w.close();
    assert.deepEqual(errors, []);
  });
  for (const script of doc.querySelectorAll("script:not([src])"))
    await w.eval(script.textContent);
  await tick();
  const root = q("#ps-help");
  const field = root.querySelector("input");
  const open = () => {
    root.querySelector("details").open = true;
    field.focus();
    field.value = "developer diagnostics";
    field.dispatchEvent(new w.Event("input", { bubbles: true }));
    field.dispatchEvent(
      new w.KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    const topic = root.querySelector("#ps-help-topics > details[open]");
    assert.ok(topic);
    assert.equal(doc.activeElement, topic.querySelector("summary"));
    return topic;
  };
  const link = () =>
    root.querySelector(
      '#ps-help-topics a[href="#ps-developer-diagnostics"]:not([hidden])',
    );
  const mount = (data) =>
    w.renderDiagnostics(
      q("#progress"),
      data,
      () => false,
      (action) => calls.push(action),
    );
  return { w, q, doc, root, open, link, mount, calls, replies };
}

test("PS-01-15 keyboard help opens just the local owner report without order access, reads or exports", async (t) => {
  const { q, doc, root, open, link, calls } = await fixture(t, true);
  const topic = open();
  const go = link();
  assert.ok(go, "The support topic must lead to Developer diagnostics");
  assert.ok(topic.contains(go));
  assert.match(go.textContent, /Open Developer diagnostics/i);
  const pane = q(go.hash);
  assert.equal(
    pane.querySelector("summary").textContent,
    "Developer diagnostics",
  );
  assert.equal(pane.open, false);
  assert.equal(pane.querySelector("textarea"), null);
  go.focus();
  assert.equal(doc.activeElement, go);
  const toggled = once(pane, "toggle");
  go.click();
  assert.equal(pane.open, true);
  assert.equal(doc.activeElement, pane.querySelector("summary"));
  await toggled;
  assert.equal(q(".ps-structure").open, false);
  assert.equal(q(".ps-stock-levels").open, false);
  assert.equal(
    JSON.parse(pane.querySelector("textarea").value).variant,
    "unselected",
  );
  assert.match(pane.textContent, /PRIVATE_FIXTURE/);
  assert.doesNotMatch(
    root.innerHTML,
    /PRIVATE_|fixture\.myshopify|prestockit_diagnostics|ownerDashboard|inventoryReceipt/,
  );
  assert.equal(topic.querySelector("textarea,select,pre"), null);
  assert.deepEqual(calls, ["load"]);
});

test("PS-01-15 Help follows late mounts, hidden controls and replacement without opening a stale destination", async (t) => {
  const { q, w, open, link, mount, calls } = await fixture(t);
  const data = owner();
  w.renderHelp(data);
  const topic = open();
  assert.equal(link(), null);
  assert.match(topic.textContent, /unavailable.*Reopen the app/i);
  mount(data);
  const pane = q("#ps-developer-diagnostics");
  assert.ok(link());
  await once(topic, "toggle");
  for (const el of [pane, pane.querySelector("summary"), q("#progress")]) {
    const old = link();
    old.focus();
    el.hidden = true;
    old.click();
    assert.equal(pane.open, false);
    assert.equal(link(), null);
    assert.equal(w.document.activeElement, topic.querySelector("summary"));
    el.hidden = false;
    await tick();
    assert.ok(link());
    old.click();
    assert.equal(pane.open, false);
  }
  q("#progress").setAttribute("inert", "");
  await tick();
  assert.equal(link(), null);
  q("#progress").removeAttribute("inert");
  await tick();
  q("#progress").style.display = "none";
  await tick();
  assert.equal(link(), null);
  q("#progress").style.display = "";
  await tick();
  const stale = link();
  assert.ok(stale);
  const clone = pane.cloneNode(true);
  pane.replaceWith(clone);
  stale.click();
  assert.equal(clone.open, false);
  assert.equal(link(), null);
  q("#progress").replaceChildren();
  mount(data);
  const current = q("#ps-developer-diagnostics");
  topic.open = false;
  link().click();
  assert.equal(current.open, false);
  topic.open = true;
  stale.click();
  assert.equal(current.open, false);
  link().click();
  assert.equal(current.open, true);
  assert.deepEqual(calls, []);
});

test("PS-16-10 a viewer or editor cannot use owner diagnostics after role loss or on another dashboard", async (t) => {
  const { q, w, open, link, mount, calls } = await fixture(t);
  const data = owner();
  mount(data);
  const pane = q("#ps-developer-diagnostics");
  for (const change of [
    { canManagePlan: false, canViewAlerts: true, ordersEnabled: true },
    { canManagePlan: "true" },
    { themeEditorAccess: "unverified" },
    { themeEditorAccess: "denied", canEdit: false },
    { preferences: null },
    { shop: "other.myshopify.com" },
  ]) {
    w.renderHelp(data);
    open();
    const stale = link();
    const original = { ...data };
    Object.assign(data, change);
    stale.click();
    assert.equal(pane.open, false);
    assert.equal(link(), null);
    Object.assign(data, original);
    w.renderHelp({ ...data, ...change });
    const topic = open();
    if (change.canManagePlan !== undefined || change.themeEditorAccess)
      assert.match(topic.textContent, /Ask the store owner/);
    assert.equal(link(), null);
    stale.click();
    assert.equal(pane.open, false);
  }
  w.renderHelp(null);
  assert.equal(q("#ps-help").hidden, true);
  assert.equal(link(), null);
  assert.deepEqual(calls, []);
});

test("PS-01-15/PS-16-10 denial clears the report and regrant needs a fresh shortcut and deliberate activation", async (t) => {
  const { q, open, link, calls, replies } = await fixture(t, true);
  open();
  const stale = link();
  const toggled = once(q("#ps-developer-diagnostics"), "toggle");
  stale.click();
  await toggled;
  const report = q("#ps-developer-diagnostics textarea");
  assert.ok(report.value);
  replies.push(Response.json({ error: "staff_access" }, { status: 403 }));
  await q("#sync").onclick();
  await tick();
  assert.equal(q("#ps-help").hidden, true);
  assert.equal(link(), null);
  assert.equal(q("#ps-developer-diagnostics"), null);
  assert.equal(report.value, "");
  stale.click();
  replies.push(Response.json(owner()));
  await q("#recheckAccess").onclick();
  await tick();
  open();
  const fresh = link();
  assert.ok(fresh);
  assert.notEqual(fresh, stale);
  stale.click();
  assert.equal(q("#ps-developer-diagnostics").open, false);
  fresh.click();
  assert.equal(q("#ps-developer-diagnostics").open, true);
  assert.deepEqual(calls, ["load", "sync", "load"]);
});
