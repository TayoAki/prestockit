import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport } from "./reports.js";
const tenant = "a.myshopify.com",
  other = "b.myshopify.com";
const now = Date.parse("2026-03-10T12:00Z"),
  day = 86400000;
const owner = {
  waitlistReports: true,
  exportReports: true,
  demandPlanner: true,
};
const make = (when = now) => {
  const d = database(":memory:");
  const g = async (query) => {
    assert.match(query, /query OrderZone/);
    return { shop: { ianaTimezone: "America/New_York" } };
  };
  const read = (options = {}, auth = owner, shop = tenant) =>
    orderReport(
      d,
      shop,
      g,
      {
        view: "waitlist",
        period: "week",
        actor: "1",
        now: when,
        fulfillment: false,
        ...options,
      },
      auth,
    );
  let n = 0;
  function register(id, date, kind = "open", shop = tenant) {
    const time = typeof date === "number" ? date : Date.parse(date);
    d.run(
      "insert into alerts(shop,id,created,recipient,email,code,sent,attempt,failed_at) values(?,?,?,?,?,?,?,?,?)",
      shop,
      id,
      time,
      "private" + ++n,
      "private@example.test",
      "secret" + n,
      kind === "accepted" ? time + 3000 : null,
      kind === "failed" ? 7 : 0,
      kind === "failed" ? time + 3000 : null,
    );
  }
  for (const shop of [tenant, other]) {
    d.run("insert into stores(shop) values (?)", shop);
    d.run(
      "update installations set installed=? where shop=?",
      when - 100 * day,
      shop,
    );
    for (const [id, product, sku] of [
      ["10", "100", "AA"],
      ["11", "100", "BB"],
      ["12", "100", "CC"],
      ["20", "200", "DD"],
    ]) {
      d.run(
        "insert into items(shop,id,title,product_gid,url) values (?,?,?,?,'link')",
        shop,
        id,
        shop === other ? "Unrelated" : id === "10" ? "=1+2" : "Shirt " + sku,
        "gid://shopify/Product/" + product,
      );
      d.run(
        "insert into catalog_meta(shop,id,template,sku,handle,options) values(?,?,'product',?,?,?)",
        shop,
        id,
        sku,
        "shirt-" + product,
        JSON.stringify([
          { name: "Size", value: "M" },
          { name: "Color", value: "Blue" },
        ]),
      );
    }
  }
  return { register, read, d };
};
test("PS-13-07/08/09/13/27 group siblings once, distinguish states and respect spring-forward midnight", async () => {
  const { read, register } = make();
  register("10", "2026-03-02T04:59:59Z");
  register("10", "2026-03-02T05:00:00Z");
  register("10", "2026-03-09T03:59:59.999Z", "accepted");
  register("10", "2026-03-09T04:00:00Z");
  register("11", "2026-03-05T04:00Z", "failed");
  register("20", "2026-03-04T10:00Z");
  register("10", "2026-03-03T06:00Z", "open", other);
  const report = await read({ q: "AA" });
  assert.equal(report.from, "2026-03-02");
  assert.equal(report.to, "2026-03-08");
  assert.deepEqual(report.totals, {
    requests: 3,
    waiting: 1,
    accepted: 1,
    failed: 1,
    previous: 1,
  });
  assert.equal(report.products.length, 1);
  assert.equal(report.products[0].variants.length, 3);
  assert.equal(report.products[0].variants[2].requests, 0);
  assert.equal(report.products[0].variants[0].options, "Size M · Color Blue");
  assert.doesNotMatch(JSON.stringify(report), /Unrelated|secret|private/);
  assert.equal((await read()).totals.requests, 4);
  assert.equal((await read({ q: "other" })).products.length, 0);
  assert.equal(
    (await read({}, { waitlistReports: true })).totals.previous,
    undefined,
  );
});
test("PS-13-13/14 calendar months have local boundaries and stale rows are excluded before cleanup", async () => {
  const { read, register, d } = make(Date.parse("2026-12-08T12:00Z"));
  register("10", "2026-11-01T03:59:59Z");
  register("11", "2026-11-01T04:00Z");
  register("10", "2026-11-02T03:00Z", "accepted");
  register("10", "2026-11-05T04:00Z", "failed");
  register("11", "2026-12-01T04:59:59.999Z");
  register("20", "2026-12-01T05:00Z");
  const r = await read({ period: "month" });
  assert.equal(r.from, "2026-11-01");
  assert.equal(r.to, "2026-11-30");
  assert.equal(r.previousFrom, "2026-10-01");
  assert.equal(r.previousTo, "2026-10-31");
  assert.equal(r.totals.requests, 2);
  assert.equal(r.totals.previous, 1);
  assert.equal(r.retentionGap, true);
  d.run("update installations set installed=null where shop=?", tenant);
  assert.equal((await read({ period: "month" })).installationGap, true);
});
test("PS-13-07 current waiting counts enforce expiry, no future signups and no terminal requests", async () => {
  const { read, register } = make();
  register("10", now - 90 * day);
  register("10", now - 90 * day + 1);
  register("10", now + 1);
  register("10", now - 10000, "failed");
  register("10", now - 10000, "accepted");
  const r = await read({ period: "active" });
  assert.deepEqual(r.totals, {
    requests: 1,
    waiting: 1,
    accepted: 0,
    failed: 0,
  });
});
test("PS-13-29 CSV proof bound to owner, installation, period, snapshot and cap", async () => {
  const { read, register, d } = make();
  register("10", "2026-03-06T10:00Z");
  register("10", "2026-03-06T10:00Z", "accepted");
  const { proof } = await read();
  assert.ok(proof);
  const file = await read({ proof });
  assert.match(file.file, /^prestockit-waitlist.*csv$/);
  assert.match(file.csv, /'=1\+2/);
  assert.doesNotMatch(file.csv, /private|secret|Unrelated/);
  assert.equal(file.csv.trim().split("\r\n").length, 4);
  assert.equal((await read({}, { waitlistReports: true })).proof, undefined);
  for (const changes of [
    { actor: "2" },
    { period: "month" },
    { q: "AA" },
    { now: now + 300000 },
    { exportReports: true },
    { proof: "x" },
  ]) {
    await assert.rejects(read({ proof, ...changes }));
  }
  await assert.rejects(read({ proof }, { waitlistReports: true }));
  await assert.rejects(read({ proof }, owner, other));
  await assert.rejects(read({ waitlistReports: true }, {}));
  await assert.rejects(read({}, {}));
  await assert.rejects(read({ actor: "" }));
  register("11", "2026-03-05T04:30Z");
  await assert.rejects(read({ proof }));
  const fresh = await read();
  d.run("update installations set generation='new' where shop=?", tenant);
  await assert.rejects(read({ proof: fresh.proof }));
});

const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
const appState = { ordersEnabled: true, shop: tenant, canViewAlerts: true };
function dashboard(t) {
  const { window: w } = new JSDOM(html, { runScripts: "dangerously" });
  t.after(() => w.close());
  const el = (id) => w.document.getElementById("ps-wait-" + id);
  return {
    w,
    panel: el("report"),
    form: el("filters"),
    results: el("results"),
    status: el("status"),
    tick: () => new Promise((r) => w.setTimeout(r, 15)),
  };
}

test("PS-13-08/09/29 embedded views on demand, text-safe labels, current and previous windows, dirty filters and download", async (t) => {
  const { read, register, d } = make();
  register("10", "2026-03-05T12:00Z");
  d.run(
    "update items set title='<img src=fake>' where shop=? and id='11'",
    tenant,
  );
  const { w, panel, form, results, status, tick } = dashboard(t);
  let loads = 0,
    files = 0;
  w.orderAction = async (filters) => {
    loads++;
    return read(filters);
  };
  w.URL.createObjectURL = () => {
    files++;
    return "blob:sample";
  };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () {
    assert.match(this.download, /^prestockit-waitlist-/);
  };
  w.renderOrders({ ...appState, canViewAlerts: false });
  assert.equal(panel.hidden, true);
  w.renderOrders(appState);
  assert.equal(loads, 0);
  panel.open = true;
  await tick();
  assert.match(status.textContent, /Waiting now/);
  assert.equal(results.querySelector(".summary b").textContent, "1");
  assert.equal(results.querySelector("img"), null);
  form.elements.period.value = "week";
  form.dispatchEvent(new w.Event("submit", { cancelable: true }));
  await tick();
  assert.match(status.textContent, /2026-03-02 through 2026-03-08/);
  assert.match(results.textContent, /Previous period/);
  const group = results.querySelector(".order");
  group.open = true;
  await tick();
  assert.equal(group.querySelectorAll("tbody tr").length, 3);
  assert.equal(group.querySelector("img"), null);
  assert.match(group.textContent, /img src=fake/);
  assert.match(group.textContent, /Size M/);
  results.querySelector("button").closest("details").open = true;
  results.querySelector("button").click();
  await tick();
  assert.equal(files, 1);
  form.elements.q.value = "Unknown";
  results.querySelector("button").closest("details").open = true;
  results.querySelector("button").click();
  await tick();
  assert.equal(files, 1);
  assert.match(status.textContent, /Filters changed/);
  assert.equal(results.childElementCount, 0);
  form.dispatchEvent(new w.Event("submit", { cancelable: true }));
  await tick();
  assert.match(results.textContent, /No matching/);
  form.querySelector("#ps-wait-reset").click();
  await tick();
  assert.equal(form.elements.period.value, "active");
  assert.match(results.textContent, /1Waiting/);
});
test("PS-13-29 stale permissions and changed filters suppress late responses and downloads", async (t) => {
  const { read, register } = make();
  register("10", "2026-03-05T12:00Z");
  const { w, panel, form, results, tick } = dashboard(t);
  let complete;
  w.orderAction = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  w.renderOrders(appState);
  panel.open = true;
  await tick();
  form.elements.q.value = "AA";
  form.elements.q.dispatchEvent(new w.Event("input", { bubbles: true }));
  complete(await read());
  await tick();
  assert.equal(results.childElementCount, 0);
  form.dispatchEvent(new w.Event("submit", { cancelable: true }));
  complete(await read({ q: "AA" }));
  await tick();
  let created = false;
  w.URL.createObjectURL = () => {
    created = true;
    return "blob:sample";
  };
  results.querySelector("button").closest("details").open = true;
  results.querySelector("button").click();
  w.renderOrders({ ...appState, canViewAlerts: false });
  complete({ csv: "data", file: "prestockit-waitlist.csv" });
  await tick();
  assert.equal(created, false);
  assert.equal(panel.hidden, true);
  assert.equal(results.childElementCount, 0);
  assert.equal(form.elements.q.value, "");
});
test("PS-13-29 pagination parity and results exceeding cap never yield truncated totals", async () => {
  const { read, register, d } = make();
  d.atomic(() => {
    for (let i = 1000; i < 3010; i++) {
      d.run(
        "insert into items(shop,id,title,product_gid) values(?,?,?,?)",
        tenant,
        String(i),
        "Product " + i,
        "gid://shopify/Product/" + i,
      );
      register(String(i), "2026-03-05T12:00Z");
    }
  });
  const report = await read();
  assert.deepEqual(report, { overflow: true });
  const filtered = await read({ q: "Product 10" });
  assert.equal(filtered.products.length, 100);
  const result = await read({ q: "Product 10", proof: filtered.proof });
  assert.equal(result.csv.trim().split("\r\n").length, 101);
});

test("Waitlist CSV keeps a single Save CSV action until timeout, closure, pagehide or refresh", async (t) => {
  const { read, register } = make();
  register("10", "2026-03-05T12:00Z");
  const { w, panel, form, results, tick } = dashboard(t);
  let downloads = 0,
    calls = 0,
    expire;
  const revoked = [];
  const timeout = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms, ...args) => {
    if (ms === 60000) {
      expire = fn;
      return 99999;
    }
    return timeout(fn, ms, ...args);
  };
  w.URL.createObjectURL = () => "blob:wait-" + ++downloads;
  w.URL.revokeObjectURL = (url) => revoked.push(url);
  w.HTMLAnchorElement.prototype.click = () => {};
  w.orderAction = (filters) => {
    calls++;
    return read(filters);
  };
  w.renderOrders(appState);
  panel.open = true;
  await tick();
  const link = () => results.querySelector("a[download]");
  const start = async () => {
    const button = results.querySelector("details button");
    button.closest("details").open = true;
    await button.onclick();
    assert.ok(link());
  };
  await start();
  const first = link();
  assert.equal(first.textContent, "Save CSV");
  assert.match(first.download, /^prestockit-waitlist-open-/);
  assert.equal(calls, 2);
  let allowed = false;
  first.addEventListener("click", (e) => {
    allowed = !e.defaultPrevented;
    e.preventDefault();
  });
  first.dispatchEvent(
    new w.MouseEvent("click", { cancelable: true, bubbles: true }),
  );
  assert.ok(allowed);
  assert.equal(calls, 2);
  expire();
  assert.equal(link(), null);
  assert.equal(first.hasAttribute("href"), false);
  assert.deepEqual(revoked, ["blob:wait-1"]);
  await start();
  link().closest("details").open = false;
  await tick();
  assert.equal(link(), null);
  await start();
  form.requestSubmit();
  assert.equal(link(), null);
  await tick();
  await start();
  w.dispatchEvent(new w.Event("pagehide"));
  assert.equal(link(), null);
  assert.deepEqual(revoked, [
    "blob:wait-1",
    "blob:wait-2",
    "blob:wait-3",
    "blob:wait-4",
  ]);
});

test("Closing a waitlist download while permission is being rechecked cannot create a late Blob", async (t) => {
  const { read, register } = make();
  register("10", "2026-03-05T12:00Z");
  const { w, panel, results, tick } = dashboard(t);
  let finish,
    files = 0;
  w.URL.createObjectURL = () => "blob:late-" + ++files;
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = () => {};
  w.orderAction = (params) =>
    params.proof
      ? new Promise((resolve) => {
          finish = () => resolve(read(params));
        })
      : read(params);
  w.renderOrders(appState);
  panel.open = true;
  await tick();
  const button = results.querySelector("details button");
  const box = button.closest("details");
  box.open = true;
  const pending = button.onclick();
  box.open = false;
  finish();
  await pending;
  assert.equal(files, 0);
  assert.equal(results.querySelector("a[download]"), null);
});

test("Waitlist CSV cannot outlive its preview, a hidden report or a fast close and reopen", async (t) => {
  const { read, register } = make();
  register("10", "2026-03-05T12:00Z");
  const { w, panel, results, tick } = dashboard(t);
  let clock = 0,
    files = 0;
  const revoked = [];
  w.performance.now = () => clock;
  w.URL.createObjectURL = () => "blob:bounded-" + ++files;
  w.URL.revokeObjectURL = (url) => revoked.push(url);
  w.HTMLAnchorElement.prototype.click = () => {};
  w.orderAction = (params) => read(params);
  w.renderOrders(appState);
  panel.open = true;
  await tick();
  const button = results.querySelector("details button");
  const box = button.closest("details");
  box.open = true;
  const link = () => box.querySelector("a[download]");
  await button.onclick();
  box.open = false;
  box.open = true;
  await tick();
  assert.equal(link(), null);
  await button.onclick();
  panel.hidden = true;
  await tick();
  assert.equal(link(), null);
  panel.hidden = false;
  clock = 297000;
  await button.onclick();
  assert.match(box.textContent, /3 seconds/);
  clock = 300001;
  const click = new w.MouseEvent("click", { cancelable: true, bubbles: true });
  link().dispatchEvent(click);
  assert.ok(click.defaultPrevented);
  assert.equal(link(), null);
  assert.deepEqual(revoked, [
    "blob:bounded-1",
    "blob:bounded-2",
    "blob:bounded-3",
  ]);
});
