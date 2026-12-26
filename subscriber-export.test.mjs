import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport, reportQueries } from "./reports.js";

const shop = "demo.myshopify.com",
  other = "other.myshopify.com";
const owner = { waitlistReports: true, exportReports: true };
const now = Date.parse("2026-03-10T12:00Z"),
  day = 86400000;
function setup() {
  const d = database(":memory:");
  for (const store of [shop, other]) {
    d.run("insert into stores(shop) values(?)", store);
    d.run(
      "update installations set installed=? where shop=?",
      now - 180 * day,
      store,
    );
  }
  let serial = 0;
  const request = (
    id = "58122",
    created = now - day,
    { store = shop, sent = null, attempt = 0, failed = null } = {},
  ) => {
    const code = "secret-link-" + ++serial;
    d.run(
      "insert or ignore into items(shop,id,title,url) values(?,?,?,?)",
      store,
      id,
      "=private-title",
      "https://private.test",
    );
    d.run(
      "insert into alerts(shop,id,recipient,email,code,created,sent,attempt,failed_at) values(?,?,?,?,?,?,?,?,?)",
      store,
      id,
      "recipient-" + serial,
      "=qa@example.test",
      code,
      created,
      sent,
      attempt,
      failed,
    );
    d.run(
      "insert into mail_languages(shop,code,locale) values(?,?,?)",
      store,
      code,
      "=private-locale",
    );
  };
  // No joins, even to language, SKU, product option or delivery metadata.
  function check(sql, ...args) {
    assert.doesNotMatch(
      sql,
      /\b(join|recipient|email|code|customer|mail_jobs|mail_languages|items|rowid|sku|title|url|orders)\b|\*/i,
    );
    assert.ok(sql.includes("shop=?"));
    assert.ok(args.includes(shop) || args.includes(other));
  }
  const db = {
    one: (...args) => {
      check(...args);
      return d.one(...args);
    },
    all: (...args) => {
      check(...args);
      return d.all(...args);
    },
  };
  const log = [];
  const context = { zone: "America/New_York", onRead: () => {} };
  const read = (patch = {}, roles = owner, tenant = shop) =>
    orderReport(
      db,
      tenant,
      async (q) => {
        assert.equal(q, reportQueries.zone);
        log.push(q);
        context.onRead();
        return { shop: { ianaTimezone: context.zone } };
      },
      {
        view: "registrations",
        actor: "42",
        now,
        period: "retained",
        state: "all",
        ...patch,
      },
      roles,
    );
  return { d, request, read, log, context };
}
function csv(report) {
  return (
    [report.columns, ...report.rows]
      .map((row) => row.map((v) => '"' + v + '"').join(","))
      .join("\r\n") + "\r\n"
  );
}
test("PS-13-29 One anonymous row per retained request, including duplicates and unknown variants, with no mapping to private fields", async () => {
  const { request, read } = setup();
  const hostile = "=qa@example.test\r\n+123";
  request(hostile);
  request(hostile);
  request("987654321", now - 2 * day, { sent: now - day });
  request("-untrusted", now - 2 * day, { attempt: 7, failed: now - day });
  request("987654321", now - day, { store: other });
  const preview = await read();
  assert.equal(preview.csv, undefined);
  assert.deepEqual(preview.columns, [
    "Variant group",
    "Registration status",
    "Signup day",
    "Scheduled expiry day",
  ]);
  assert.deepEqual(preview.rows, [
    ["Group A", "Open", "2026-03-09", "2026-06-07"],
    ["Group A", "Open", "2026-03-09", "2026-06-07"],
    ["Group B", "Final failure", "2026-03-08", "2026-04-08"],
    ["Group C", "Provider accepted", "2026-03-08", "2026-04-08"],
  ]);
  assert.deepEqual(preview.totals, { open: 2, accepted: 1, failed: 1 });
  const file = await read({ proof: preview.proof });
  assert.deepEqual(file, {
    file: "prestockit-registration-days.csv",
    csv: csv(preview),
  });
  assert.doesNotMatch(
    file.csv,
    /private|secret|@|=|\+|untrusted|987654321|gid:|T\d\d:|recipient|myshopify|America|https|\d{6,}/i,
  );
  assert.ok(!file.csv.includes(preview.proof));
  assert.doesNotMatch(
    JSON.stringify(preview),
    /private|secret|@|untrusted|987654321|gid:|T\d\d:|recipient|myshopify|https/i,
  );
  assert.deepEqual((await read({}, owner, other)).rows, [preview.rows[0]]);
});
test("PS-13-29 Signup calendar respects the store's DST week while retention uses the precise instant, even before cleanup", async (t) => {
  t.mock.method(Date, "now", () => now);
  const { request, read } = setup();
  const last = Date.parse("2026-03-02T05:00Z"),
    end = Date.parse("2026-03-09T04:00Z");
  for (const created of [last - 1, last, end - 1, end])
    request("spring", created);
  request("old", now - 90 * day);
  request("old", now - 90 * day + 1);
  request("old", now - 100 * day, { sent: now - 30 * day });
  request("old", now - 100 * day, { sent: now - 30 * day + 1 });
  request("old", now - 100 * day, { attempt: 7, failed: now - 30 * day });
  request("old", now - 100 * day, { attempt: 7, failed: now - 30 * day + 1 });
  request("blocked", now - day, { attempt: 7 });
  request("blocked", now + 1);
  request("blocked", now - day, { sent: now + 1 });
  request("blocked", now - day, { sent: now - 2 * day });
  assert.deepEqual((await read()).totals, { open: 5, accepted: 1, failed: 1 });
  const week = await read({ period: "week" });
  assert.equal(week.from, "2026-03-02");
  assert.equal(week.to, "2026-03-08");
  assert.deepEqual(
    week.rows.map((r) => r[2]),
    ["2026-03-02", "2026-03-08"],
  );
  assert.equal((await read({ period: "month" })).rows.length, 0);
  assert.equal((await read({ period: "seven" })).rows.length, 2);
  assert.equal((await read({ period: "thirty" })).rows.length, 4);
  const preview = await read({ state: "failed" });
  assert.equal(preview.rows.length, 1);
  await assert.rejects(
    read({ state: "failed", proof: preview.proof, now: now + 1 }),
  );
});
test("PS-13-29 Both owner grants are required at preview and recheck and no unrecognized filters are forwarded", async () => {
  const { read, log, request } = setup();
  request();
  const { proof } = await read();
  for (const roles of [
    {},
    { exportReports: true },
    { waitlistReports: true },
    { ...owner, exportReports: "1" },
    { ...owner, waitlistReports: 1 },
  ]) {
    await assert.rejects(read({}, roles), /access/i);
    await assert.rejects(read({ proof }, roles), /access/i);
  }
  for (const invalid of [
    { actor: " " },
    { q: "text" },
    { limit: 100 },
    { recipient: "x" },
    { exportKind: "list" },
    { period: "forever" },
    { state: "pending" },
    { proof: "invalid" },
  ])
    await assert.rejects(read(invalid));
  assert.equal(log.length, 1);
});
test("PS-13-29 Five-minute proof cannot cross users, shops, reinstall, time zones or filters, even when projected CSV is the same", async (t) => {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const { read, request, d, context } = setup();
  request();
  request("58122", now - day, { store: other });
  const { proof } = await read();
  for (const patch of [
    { actor: "43" },
    { period: "seven" },
    { state: "open" },
    { now: now + 300000 },
    { proof: proof.slice(0, -1) + (proof.endsWith("x") ? "y" : "x") },
  ]) {
    await assert.rejects(read({ proof, ...patch }));
  }
  await assert.rejects(read({ proof }, owner, other));
  context.zone = "UTC";
  await assert.rejects(read({ proof }));
  context.zone = "America/New_York";
  context.onRead = () => {
    clock += 500;
  };
  await assert.rejects(read({ proof, now: now + 299999 }));
  context.onRead = () => {
    d.run("update installations set generation='changed' where shop=?", shop);
  };
  await assert.rejects(read({ proof }), /Installation changed/);
  context.onRead = () => {};
  await assert.rejects(read({ proof }));
});
test("PS-13-29 Renewal within a day, erasure, closed status and extra rows invalidate the reviewed file", async () => {
  const { request, read, d } = setup();
  request();
  const initial = await read();
  d.run("update alerts set created=created+1 where shop=?", shop);
  assert.deepEqual((await read()).rows, initial.rows);
  await assert.rejects(read({ proof: initial.proof }));
  const second = await read();
  d.run("update alerts set sent=? where shop=?", now, shop);
  await assert.rejects(read({ proof: second.proof }));
  const third = await read();
  request();
  await assert.rejects(read({ proof: third.proof }));
  const last = await read();
  d.run("delete from alerts where shop=?", shop);
  await assert.rejects(read({ proof: last.proof }));
  assert.equal((await read()).proof, undefined);
});
test("PS-13-29 The limit denies partial files and applies after status filtering, with unique group aliases above Z", async () => {
  const { d, request, read } = setup();
  d.atomic(() => {
    for (let i = 0; i < 2000; i++) request(String(5000 + i));
  });
  const p = await read();
  assert.equal(p.rows.length, 2000);
  assert.equal(p.rows[26][0], "Group AA");
  assert.equal(new Set(p.rows.map((r) => r[0])).size, 2000);
  request("new", now - day, { sent: now });
  assert.deepEqual(await read(), { overflow: true });
  await assert.rejects(read({ proof: p.proof }));
  const filtered = await read({ state: "open" });
  assert.equal(
    (await read({ state: "open", proof: filtered.proof })).csv,
    csv(p),
  );
});
const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
const viewer = {
  shop,
  canManagePlan: true,
  canViewAlerts: true,
  ordersEnabled: true,
  canExportRegistrations: true,
};
function ui(t, count = 12) {
  const { window: w } = new JSDOM(html, {
    url: "https://app.example.test/",
    runScripts: "dangerously",
  });
  t.after(() => w.close());
  const { read, request } = setup();
  for (let i = 0; i < count; i++) request(String(i));
  const calls = [],
    files = [];
  w.orderAction = (patch) => {
    calls.push({ ...patch });
    return read(patch);
  };
  w.URL.createObjectURL = (blob) => {
    files.push(blob);
    return "blob:file";
  };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = () => {};
  w.renderOrders(viewer);
  const get = (name) => w.document.getElementById("ps-registration-" + name);
  const panel = get("report"),
    box = get("results"),
    form = get("filters"),
    status = get("status");
  const preview = () => form.onsubmit({ preventDefault() {} });
  const authorize = () => box.querySelector('input[type="checkbox"]').click();
  const download = () => box.querySelector(":scope > button");
  panel.open = true;
  return {
    w,
    box,
    panel,
    status,
    calls,
    files,
    preview,
    authorize,
    download,
    form,
    read,
  };
}
test("PS-13-29 Owner reviews all pages, explicitly confirms and downloads the complete reviewed CSV without browser storage", async (t) => {
  const { w, box, calls, files, preview, authorize, download, read } = ui(t);
  assert.equal(calls.length, 0);
  await preview();
  assert.deepEqual(calls, [
    { view: "registrations", period: "retained", state: "all" },
  ]);
  assert.equal(box.querySelectorAll("tbody tr").length, 10);
  box.querySelector("nav button").click();
  assert.equal(box.querySelectorAll("tbody tr").length, 2);
  assert.equal(w.document.activeElement.tagName, "CAPTION");
  assert.equal(download().disabled, true);
  await download().onclick();
  assert.equal(calls.length, 1);
  authorize();
  assert.equal(download().disabled, false);
  const button = download();
  await Promise.all([button.onclick(), button.onclick()]);
  assert.equal(calls.length, 2);
  assert.equal(files.length, 1);
  assert.equal(box.childElementCount, 0);
  const text = await new Promise((resolve) => {
    const reader = new w.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsText(files[0]);
  });
  assert.equal(text, csv(await read()));
  assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
});
test("PS-13-29 Staff, failed dashboard and missing grants keep registration controls hidden, stale access clears any preview", async (t) => {
  const { panel, w, calls, files, preview, authorize, download, box } = ui(t);
  await preview();
  authorize();
  const old = download();
  for (const changed of [
    { canExportRegistrations: false },
    { canExportRegistrations: 1 },
    { canManagePlan: false },
    { canViewAlerts: false },
    { ordersEnabled: false },
    { reportFailed: true },
  ]) {
    w.renderOrders({ ...viewer, ...changed });
    assert.ok(panel.hidden);
    panel.open = true;
    await preview();
    assert.equal(box.childElementCount, 0);
  }
  w.renderOrders({ ...viewer, shop: other });
  panel.open = true;
  await old.onclick();
  assert.equal(calls.length, 1);
  assert.equal(files.length, 0);
});
test("PS-13-29 Changed selections, shop switches during recheck and expired reviews prevent even a previously signed download", async (t) => {
  const { w, files, form, box, preview, authorize, download, calls, status } =
    ui(t);
  await preview();
  authorize();
  form.elements.state.value = "failed";
  await download().onclick();
  assert.equal(calls.length, 1);
  assert.match(status.textContent, /expired|changed/);
  form.querySelector("#ps-registration-reset").click();
  assert.equal(form.elements.state.value, "all");
  await preview();
  form.elements.period.dispatchEvent(new w.Event("input", { bubbles: true }));
  assert.equal(box.childElementCount, 0);
  let clock = 0;
  w.performance.now = () => clock;
  await preview();
  authorize();
  clock = 300000;
  await download().onclick();
  assert.equal(calls.length, 3);
  await preview();
  authorize();
  const pending = download().onclick();
  w.renderOrders({ ...viewer, shop: other });
  await pending;
  assert.equal(calls.length, 5);
  assert.equal(files.length, 0);
  assert.equal(box.childElementCount, 0);
});
test("PS-13-29 Overflow, empty, unexpected private columns, injected rows and unrelated export responses never produce files", async (t) => {
  const { w, status, box, preview, download, authorize, files, read } = ui(t);
  const report = await read();
  const malformed = {
    ...report,
    rows: [["=private", "Open", "2026-03-09", "2026-06-07"]],
  };
  for (const reply of [
    { overflow: true },
    { rows: [] },
    malformed,
    { ...report, columns: ["Email"] },
  ]) {
    w.orderAction = async () => reply;
    await preview();
    assert.equal(box.childElementCount, 0);
    assert.doesNotMatch(status.textContent, /private|email/i);
  }
  for (const reply of [
    { file: "prestockit-orders.csv", csv: csv(report) },
    { file: "prestockit-registration-days.csv", csv: "private" },
  ]) {
    w.orderAction = async (patch) => (patch.proof ? reply : report);
    await preview();
    authorize();
    await download().onclick();
    assert.equal(files.length, 0);
    assert.match(status.textContent, /unavailable/);
  }
});

test("PS-13-29 a single retained signup has singular review and confirmation wording", async (t) => {
  const { preview, box, status } = ui(t, 1);
  await preview();
  assert.match(status.textContent, /^1 registration · /);
  assert.match(box.querySelector(".registration-confirm").textContent, /this one row/);
  assert.doesNotMatch(box.textContent, /1 rows|1 registrations/);
});
