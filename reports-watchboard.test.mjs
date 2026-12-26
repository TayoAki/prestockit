import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport, reportQueries } from "./reports.js";

const shop = "demo.myshopify.com",
  other = "another.myshopify.com";
const now = Date.parse("2026-03-10T12:00Z"),
  day = 86400000;
const last = Date.parse("2026-03-02T05:00Z"),
  end = Date.parse("2026-03-09T04:00Z");
const owner = {
  waitlistReports: true,
  demandPlanner: true,
  exportReports: true,
};
const product = { by: "product", minimum: 3, only: false },
  variant = { ...product, by: "variant" };
function setup() {
  const d = database(":memory:");
  function add(id, productId, store = shop) {
    d.run(
      "insert into items(shop,id,title,product_gid) values(?,?,?,?)",
      store,
      String(id),
      store === other ? "Private" : id === 10 ? "=1+1" : "Blue " + id,
      productId ? "gid://shopify/Product/" + productId : null,
    );
    d.run(
      "insert into catalog_meta(shop,id,handle,sku,template) values(?,?,?,?,'product')",
      store,
      String(id),
      "shirt-" + productId,
      "SIZE-" + id,
    );
  }
  for (const store of [shop, other]) {
    d.run("insert into stores(shop) values(?)", store);
    d.run(
      "update installations set installed=? where shop=?",
      now - 180 * day,
      store,
    );
    for (const id of [10, 11, 12, 20, 30])
      add(id, id < 20 ? 100 : id * 10, store);
  }
  let serial = 0;
  function request(id, created, state = "open", store = shop) {
    d.run(
      "insert into alerts(shop,id,recipient,email,code,created,sent,attempt,failed_at) values(?,?,?,?,?,?,?,?,?)",
      store,
      String(id),
      "private-" + ++serial,
      "qa@example.test",
      "secret-" + serial,
      created,
      state === "sent" ? created + 1 : null,
      state === "failed" ? 7 : 0,
      state === "failed" ? created + 1 : null,
    );
  }
  const read = (patch = {}, auth = owner, store = shop) =>
    orderReport(
      d,
      store,
      async (q) => {
        assert.equal(q, reportQueries.zone);
        return { shop: { ianaTimezone: "America/New_York" } };
      },
      {
        view: "waitlist",
        period: "watch",
        watch: product,
        actor: "1",
        now,
        ...patch,
      },
      auth,
    );
  return { d, add, read, request };
}
function populated() {
  const h = setup(),
    { request } = h;
  request(10, now - 90 * day);
  request(10, now - 90 * day + 1);
  request(10, last - 1);
  request(10, now + 1);
  request(10, last, "sent");
  request(11, end - 1);
  request(11, end);
  request(12, last + 1, "failed");
  request(20, last - 4);
  request(20, last - 40);
  request(30, last, "sent");
  request(20, last, "open", other);
  return h;
}
test("PS-13-07/08 watchboard ranks all still-open requests while weekly retained cohorts respect DST and closed siblings", async () => {
  const { read } = populated();
  const r = await read();
  assert.deepEqual(r.totals, { waiting: 6, highlighted: 1 });
  assert.equal(r.from, "2026-03-02");
  assert.equal(r.to, "2026-03-08");
  assert.equal(r.previousFrom, "2026-02-23");
  assert.deepEqual(
    r.rows.map((x) => [x.product, x.waiting, x.requests, x.previous, x.change]),
    [
      ["100", 4, 3, 1, 2],
      ["200", 2, 0, 2, -2],
    ],
  );
  assert.equal((await read({ q: "SIZE-12" })).rows[0].waiting, 4);
  const narrow = await read({ watch: variant, q: "SIZE-11" });
  assert.equal(narrow.rows.length, 1);
  assert.deepEqual(
    [narrow.rows[0].id, narrow.rows[0].requests, narrow.rows[0].waiting],
    ["11", 1, 2],
  );
  assert.equal(narrow.totals.highlighted, 0);
  assert.equal(
    (await read({ watch: { ...variant, only: true } })).proof,
    undefined,
  );
  assert.doesNotMatch(JSON.stringify(r), /secret|private|@|recipient|email/i);
});
test("PS-13-13/14 interrupted installation coverage and disabled planner never invent a previous week or zero", async () => {
  const { d, read } = populated();
  const restricted = await read({}, { waitlistReports: true });
  assert.equal(restricted.previousFrom, undefined);
  assert.equal(restricted.rows[0].previous, undefined);
  assert.equal(restricted.rows[0].requests, 3);
  assert.equal(restricted.proof, undefined);
  d.run("update installations set installed=? where shop=?", last, shop);
  const recent = await read();
  assert.equal(recent.comparison, "installation");
  assert.equal(recent.rows[0].change, undefined);
  assert.equal(recent.rows[0].requests, 3);
  d.run("update installations set installed=? where shop=?", last + 1, shop);
  const partial = await read();
  assert.equal(partial.rows[0].requests, undefined);
  assert.equal(partial.rows[0].waiting, 4);
  assert.equal(partial.installationGap, true);
  const file = await read({ proof: partial.proof });
  assert.doesNotMatch(file.csv, /Change|Previous/);
  assert.match(file.csv, /Unavailable/);
});
test("PS-13-29 thresholded exports carry only reviewed rows, reject stale, conflicting or unauthorized filters and preserve numeric deltas", async () => {
  const { read, request } = populated();
  const r = await read({ watch: variant });
  const file = await read({ watch: variant, proof: r.proof });
  assert.equal(file.csv.trim().split("\r\n").length, r.rows.length + 1);
  assert.match(file.csv, /"'=1\+1"/);
  assert.match(file.csv, /"-2"/);
  assert.doesNotMatch(file.csv, /private|secret|@|SIZE-12|SIZE-30|recipient/i);
  const filter = { watch: { ...product, only: true }, q: "SIZE-12" };
  const a = await read(filter);
  assert.equal(a.rows.length, 1);
  assert.equal(a.totals.waiting, 4);
  const b = await read({ ...filter, proof: a.proof, now: now + 100 });
  assert.equal(b.csv.trim().split("\r\n").length, 2);
  assert.match(b.csv, /shirt-100/);
  assert.doesNotMatch(b.csv, /shirt-200|SIZE-|private|secret|@/i);
  for (const patch of [
    { q: "" },
    { actor: "other" },
    { watch: product },
    { watch: { ...product, minimum: 4, only: true } },
    { watch: { ...variant, only: true } },
    { now: now + 300000 },
  ]) {
    await assert.rejects(read({ ...filter, ...patch, proof: a.proof }));
  }
  await assert.rejects(read({ ...filter, proof: a.proof }, owner, other));
  await assert.rejects(
    read({ ...filter, proof: a.proof }, { waitlistReports: true }),
  );
  await assert.rejects(read({}, {}));
  for (const minimum of [0, -1, 1.2, "2", 1000000])
    await assert.rejects(read({ watch: { ...product, minimum } }));
  await assert.rejects(read({ watch: undefined }));
  await assert.rejects(read({ period: "active" }));
  request(10, now - 20);
  await assert.rejects(read({ ...filter, proof: a.proof }));
});
test("PS-13-29 threshold filters precede the safety cap and no partial board is exportable", async () => {
  const { d, add, read, request } = setup();
  d.atomic(() => {
    for (let i = 1000; i <= 3000; i++) {
      add(i, i);
      request(i, now - 500);
    }
    request(1100, now - 10);
  });
  assert.deepEqual(await read(), { overflow: true });
  const watch = { ...variant, minimum: 2, only: true };
  const r = await read({ watch });
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].id, "1100");
  assert.ok((await read({ watch, proof: r.proof })).csv);
});
const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
async function open(t, fixture) {
  const w = new JSDOM(html, {
    runScripts: "dangerously",
    url: "https://app.example.test/",
  }).window;
  t.after(() => w.close());
  const q = (selector) => w.document.querySelector(selector),
    tick = () => new Promise((r) => w.setTimeout(r, 10));
  let files = 0,
    calls = 0;
  w.orderAction = async (opts) => {
    calls++;
    return fixture.read({ watch: undefined, ...opts });
  };
  w.URL.createObjectURL = () => {
    files++;
    return "blob:fixture";
  };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = () => {};
  w.renderOrders({ shop, ordersEnabled: true, canViewAlerts: true });
  q("#ps-wait-report").open = true;
  await tick();
  const form = q("#ps-wait-filters");
  const enter = (name, value) => {
    form.elements[name].value = value;
    form.elements[name].dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  const run = async () => {
    form.dispatchEvent(new w.Event("submit", { cancelable: true }));
    await tick();
  };
  enter("period", "watch");
  await run();
  return {
    w,
    q,
    enter,
    form,
    run,
    tick,
    calls: () => calls,
    files: () => files,
  };
}
test("PS-13 watchboard clearable product and variant filters, threshold highlights, accessible paging, text labels and local validation", async (t) => {
  const fixture = populated();
  for (let id = 40; id < 52; id++) {
    fixture.add(id, id);
    fixture.request(id, last);
  }
  fixture.d.run(
    "update items set title='<img src=x>' where id='11' and shop=?",
    shop,
  );
  const { q, enter, form, run, tick, calls, files } = await open(t, fixture);
  assert.equal(q("#ps-watch-fields").hidden, false);
  assert.equal(q("#ps-demand-watch td:not([data-label])"), null);
  assert.match(q("#ps-demand-watch").textContent, /Week before/);
  enter("minimum", "2");
  enter("groupBy", "variant");
  await run();
  assert.equal(q("#ps-demand-watch").querySelectorAll(".watch-hit").length, 3);
  assert.match(q("#ps-demand-watch").textContent, /img src=x/);
  assert.equal(q("#ps-demand-watch img"), null);
  q("#ps-demand-watch nav button").click();
  assert.match(q("#ps-demand-watch caption").textContent, /11–15/);
  enter("matching", "only");
  enter("q", "SIZE-11");
  await run();
  assert.equal(q("#ps-demand-watch").querySelectorAll("tbody tr").length, 1);
  q("#ps-wait-results details button").closest("details").open = true;
  q("#ps-wait-results details button").click();
  await tick();
  assert.equal(files(), 1);
  const n = calls();
  enter("minimum", "1.5");
  await run();
  assert.equal(calls(), n);
  assert.equal(q("#ps-demand-watch"), null);
  q("#ps-watch-clear").click();
  await tick();
  assert.equal(form.elements.q.value, "");
  assert.equal(form.elements.groupBy.value, "product");
  assert.equal(form.elements.minimum.value, "5");
  assert.equal(form.elements.matching.value, "all");
  assert.equal(form.elements.period.value, "watch");
  q("#ps-wait-reset").click();
  await tick();
  assert.equal(q("#ps-watch-fields").disabled, true);
  assert.equal(form.elements.period.value, "active");
});
test("PS-13 stale responses, silent filter mutations and permission loss cannot complete a download", async (t) => {
  const fixture = populated();
  const { q, w, form, files, tick, run } = await open(t, fixture);
  const real = w.orderAction;
  for (const permission of [false, true]) {
    let done;
    w.orderAction = (opts) =>
      new Promise((resolve) => {
        done = () => resolve(real(opts));
      });
    q("#ps-wait-results details button").closest("details").open = true;
    q("#ps-wait-results details button").click();
    if (permission)
      w.renderOrders({ shop, ordersEnabled: true, canViewAlerts: false });
    else form.elements.minimum.value = "9";
    done();
    await tick();
    assert.equal(files(), 0);
    assert.equal(q("#ps-demand-watch"), null);
    w.orderAction = real;
    if (!permission) await run();
  }
});
test("PS-13-29 a download started just before expiry cannot save after the five-minute review window", async (t) => {
  const fixture = populated();
  const { q, w, files, tick } = await open(t, fixture);
  let complete;
  const real = w.orderAction;
  w.orderAction = (opts) =>
    new Promise((resolve) => {
      complete = () => resolve(real(opts));
    });
  q("#ps-wait-results details button").closest("details").open = true;
  q("#ps-wait-results details button").click();
  const delayed = w.performance.now() + 300001;
  w.performance.now = () => delayed;
  complete();
  await tick();
  assert.equal(files(), 0);
  assert.match(q("#ps-wait-status").textContent, /expired/);
  assert.equal(q("#ps-demand-watch"), null);
});
