import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { orderReport, reportQueries } from "./reports.js";
const now = Date.parse("2027-03-12T09:00:00Z"),
  shop = "picker.myshopify.com",
  other = "staff.myshopify.com";
const first = "2027-03-20T00:00:00Z",
  second = "2027-03-22T21:00:00Z";
function setup() {
  const d = database(":memory:"),
    log = [],
    orders = [],
    details = [];
  const page = (nodes) => ({ nodes, pageInfo: { hasNextPage: false } });
  const gid = (type, n) => "gid://shopify/" + type + "/" + n;
  for (const tenant of [shop, other]) {
    d.run("insert into stores(shop) values(?)", tenant);
    d.run("insert into plans values(?,?)", tenant, "11");
  }
  function add(n, lines, test = false) {
    const id = gid("Order", n),
      updatedAt = "2027-03-11T18:00Z";
    const base = {
      id,
      updatedAt,
      test,
      name: "#Secret" + n,
      displayFinancialStatus: "PAID",
      presentmentCurrencyCode: "USD",
      createdAt: "2027-03-11T13:00Z",
      lineItems: page([]),
    };
    const detail = {
      id,
      updatedAt,
      fulfillmentsCount: { precision: "EXACT", count: 0 },
      fulfillments: [],
      fulfillmentOrders: page([]),
    };
    for (const [variant, parts] of lines) {
      const lineId = gid("LineItem", n + "00" + base.lineItems.nodes.length),
        units = parts.reduce((sum, [qty]) => sum + qty, 0);
      base.lineItems.nodes.push({
        id: lineId,
        name: "=PRIVATE()",
        sku: "@private@example.test",
        vendor: "private vendor",
        quantity: units,
        currentQuantity: units,
        unfulfilledQuantity: units,
        variant: { id: gid("ProductVariant", variant) },
        sellingPlan: {
          sellingPlanId: gid("SellingPlan", 11),
          name: "Preorder · ships 2027-03-18",
        },
      });
      for (const [
        remainingQuantity,
        fulfillAt,
        status = "SCHEDULED",
      ] of parts) {
        const index = detail.fulfillmentOrders.nodes.length;
        detail.fulfillmentOrders.nodes.push({
          id: gid("FulfillmentOrder", n + "00" + index),
          fulfillAt,
          status,
          lineItems: page([
            {
              id: gid("FulfillmentOrderLineItem", n + "00" + index),
              lineItem: { id: lineId },
              remainingQuantity,
            },
          ]),
        });
      }
    }
    orders.push(base);
    details.push(detail);
  }
  add(82, [
    [
      101,
      [
        [1, first],
        [2, first],
        [3, second],
      ],
    ],
    [101, [[4, first]]],
  ]);
  add(81, [
    [101, [[5, first]]],
    [102, [[6, first]]],
  ]);
  add(90, [[102, [[7, first]]]], true);
  const context = { onRead() {}, zone: "UTC", partial: false };
  const graph = async (q, p) => {
    log.push(q);
    context.onRead(q);
    if (q === reportQueries.zone)
      return { shop: { ianaTimezone: context.zone } };
    if (q === reportQueries.window) {
      if (p.after) throw Error("interrupted");
      return {
        orders: context.partial
          ? {
              nodes: orders,
              pageInfo: { hasNextPage: true, endCursor: "more" },
            }
          : page(orders),
      };
    }
    const match = (id) => details.find((item) => item.id === id);
    if (q === reportQueries.refunds)
      return { order: { ...match(p.id), refunds: [] } };
    if (q === reportQueries.batch) return { nodes: p.ids.map(match) };
    if (q === reportQueries.commitments) return { order: match(p.id) };
    throw Error("Unexpected query");
  };
  const read = (patch = {}, owner = true, tenant = shop) =>
    orderReport(
      d,
      tenant,
      graph,
      {
        view: "batches",
        tests: false,
        actor: "7",
        now,
        fulfillment: true,
        ...patch,
      },
      { exportReports: owner },
    );
  return { d, read, orders, details, context, log };
}

test("PS-08-07/09/19 Same-day splits merge by preorder line, repeated variants in a single order stay separate and selected days reconcile", async () => {
  const { read, log } = setup();
  const sheet = await read();
  assert.equal(sheet.totals.scheduled, 21);
  assert.equal(sheet.groups.length, 3);
  assert.deepEqual(sheet.preparation, [
    { batch: 0, order: 0, ref: 1, line: 1, units: 3 },
    { batch: 0, order: 0, ref: 1, line: 2, units: 4 },
    { batch: 0, order: 1, ref: 2, line: 1, units: 5 },
    { batch: 1, order: 0, ref: 2, line: 2, units: 6 },
    { batch: 2, order: 0, ref: 1, line: 1, units: 3 },
  ]);
  const args = { proof: sheet.proof, selection: "10011" };
  const reviewed = await read(args);
  assert.deepEqual(reviewed.totals, { orders: 2, lines: 2, units: 12 });
  assert.deepEqual(reviewed.days, [
    { release: "2027-03-20", orders: 2, lines: 2, units: 9 },
    { release: "2027-03-22", orders: 1, lines: 1, units: 3 },
  ]);
  assert.equal(reviewed.csv, undefined);
  const file = await read({ ...args, selectionProof: reviewed.selectionProof });
  assert.match(file.file, /^prestockit-preparation-live-/);
  assert.doesNotMatch(
    file.csv,
    /Secret|private|gid:|http|@|\+|=|picker|sku|vendor/i,
  );
  assert.deepEqual(
    file.csv
      .trimEnd()
      .split("\r\n")
      .slice(1)
      .map((line) => line.split(",").slice(4)),
    [
      ['"2027-03-20"', '"Variant 101"', '"W1"', '"1"', '"3"'],
      ['"2027-03-20"', '"Variant 102"', '"W2"', '"2"', '"6"'],
      ['"2027-03-22"', '"Variant 101"', '"W1"', '"1"', '"3"'],
    ],
  );
  assert.ok(log.every((q) => q.startsWith("query ")));
  assert.equal(log.filter((q) => q === reportQueries.window).length, 3);
});
test("PS-08-19/20 Both reviews require current owner access, actor, installation, filters and the original selection", async () => {
  const { read, d, log } = setup();
  const staff = await read({}, false);
  assert.equal(staff.preparation, undefined);
  assert.equal(staff.proof, undefined);
  const sheet = await read(),
    request = { proof: sheet.proof, selection: "11100" };
  const { selectionProof } = await read(request);
  const commit = { ...request, selectionProof };
  const count = log.length;
  for (const args of [
    { selection: "01001" },
    { selectionProof },
    { ...request, selection: null },
    { ...request, selection: "00X11" },
    { ...request, selection: "00000" },
    { ...request, selection: "1".repeat(1001) },
    { ...commit, selection: undefined },
    { ...request, units: 5 },
    { ...request, orders: ["42"] },
    { ...request, fulfillment: false },
    { ...commit, selectionProof: "fake" },
    { ...commit, now: now + 300000 },
  ])
    await assert.rejects(read(args), { name: "ZodError" });
  await assert.rejects(read(request, false), { name: "ZodError" });
  await assert.rejects(read(commit, false), { name: "ZodError" });
  assert.equal(log.length, count);
  for (const override of [
    { actor: "8" },
    { tests: true },
    { selection: "1" },
    { selection: "11111" },
    { from: "2027-03-11" },
    { to: "2027-03-11" },
  ])
    await assert.rejects(read({ ...commit, ...override }), {
      name: "ZodError",
    });
  await assert.rejects(read(commit, true, other), { name: "ZodError" });
  const next = await read({ now: now + 1 });
  await assert.rejects(read({ ...commit, proof: next.proof }), {
    name: "ZodError",
  });
  d.run("update installations set generation='new' where shop=?", shop);
  await assert.rejects(read(commit), { name: "ZodError" });
});
test("PS-08-07/09/16/19 A changed schedule, partial scan, unpaid, held or cancelled line prevents a stale file, while test scope stays separate", async () => {
  const { read, context, orders, details } = setup();
  const sheet = await read();
  const request = { proof: sheet.proof, selection: "10000" };
  const commit = {
    ...request,
    selectionProof: (await read(request)).selectionProof,
  };
  const leg = details[0].fulfillmentOrders.nodes[0];
  leg.fulfillAt = second;
  await assert.rejects(read(commit));
  leg.fulfillAt = first;
  context.partial = true;
  await assert.rejects(read(commit));
  assert.equal((await read()).preparation, undefined);
  context.partial = false;
  orders[0].displayFinancialStatus = "PENDING";
  assert.equal((await read()).preparation, undefined);
  await assert.rejects(read(commit));
  orders[0].displayFinancialStatus = "PAID";
  leg.status = "ON_HOLD";
  assert.equal((await read()).preparation, undefined);
  await assert.rejects(read(commit));
  leg.status = "SCHEDULED";
  orders[0].cancelledAt = "2027-03-12T06:00Z";
  await assert.rejects(read(commit));
  const qa = await read({ tests: true });
  const testReview = { tests: true, proof: qa.proof, selection: "1" };
  const approved = await read(testReview);
  assert.deepEqual(approved.totals, { orders: 1, lines: 1, units: 7 });
  const testFile = await read({
    ...testReview,
    selectionProof: approved.selectionProof,
  });
  assert.match(testFile.file, /preparation-test-/);
  assert.doesNotMatch(testFile.csv, /live|Variant 101/);
});
test("PS-08-19/20 Expiration and reinstall are rechecked after async reads", async (t) => {
  let clock = now;
  t.mock.method(Date, "now", () => clock);
  const { read, d, context } = setup();
  const req = { proof: (await read()).proof, selection: "11001" };
  const { selectionProof } = await read(req);
  context.onRead = (q) => {
    if (q === reportQueries.window) clock += 2;
  };
  await assert.rejects(
    read({ ...req, selectionProof, now: now + 299999 }),
    /Refresh/,
  );
  context.onRead = (q) => {
    if (q === reportQueries.window)
      d.run("update installations set generation='new' where shop=?", shop);
  };
  await assert.rejects(
    read({ ...req, selectionProof }),
    /Installation changed/,
  );
});

const html = readFileSync(
  new URL("./reports-admin.html", import.meta.url),
  "utf8",
);
function dashboard(t) {
  const { window: w } = new JSDOM(html, {
    url: "https://app.example.test/",
    runScripts: "dangerously",
  });
  t.after(() => w.close());
  const { read } = setup(),
    calls = [],
    files = [];
  const owner = { ordersEnabled: true, canManagePlan: true, shop };
  const get = (id) => w.document.getElementById("ps-batch-" + id);
  const panel = get("report"),
    form = get("filters"),
    box = get("results"),
    status = get("status");
  w.orderAction = (params) => {
    calls.push({ ...params });
    return read(params);
  };
  w.URL.createObjectURL = (blob) => {
    files.push(blob);
    return "blob:file";
  };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = () => {};
  w.renderOrders(owner);
  panel.open = true;
  const run = () => form.onsubmit({ preventDefault() {} });
  const pick = (prefix) =>
    [...box.querySelectorAll("input")].find((i) =>
      (i.getAttribute("aria-label") || i.parentNode.textContent).startsWith(
        prefix,
      ),
    );
  const button = (label) =>
    [...box.querySelectorAll("button")].find((b) =>
      b.textContent.startsWith(label),
    );
  return {
    w,
    panel,
    box,
    status,
    form,
    owner,
    calls,
    files,
    read,
    run,
    pick,
    button,
  };
}
test("PS-08-19/20 Owner can select a batch, adjust one line, review distinct counts by date, download only those rows and clear", async (t) => {
  const { w, run, box, pick, button, calls, files } = dashboard(t);
  await run();
  assert.equal(calls.length, 1);
  const all = pick("Select all"),
    firstBatch = pick("Select batch · 2027-03-20 UTC · Variant 101");
  all.click();
  assert.match(box.textContent, /5 rows selected · 21 scheduled units/);
  button("Clear selection").click();
  assert.equal(w.document.activeElement, all);
  firstBatch.click();
  assert.ok(firstBatch.checked && all.indeterminate);
  pick("W1 · Line 2").click();
  assert.equal(firstBatch.indeterminate, true);
  pick("Select batch · 2027-03-22").click();
  assert.equal(button("Download batch").parentNode.hidden, true);
  assert.match(box.textContent, /3 rows selected · 11 scheduled units/);
  await button("Review selected").onclick();
  assert.equal(calls[1].selection, "10101");
  assert.match(
    box.textContent,
    /2 distinct orders · 2 distinct preorder lines · 11 scheduled units/,
  );
  const tables = box.querySelectorAll("table");
  assert.equal(tables.length, 2);
  assert.equal(tables[1].querySelectorAll("tbody tr").length, 2);
  assert.equal(box.querySelector("td:not([data-label])"), null);
  const save = button("Download selected");
  assert.equal(w.document.activeElement, save);
  await Promise.all([save.onclick(), save.onclick()]);
  assert.equal(files.length, 1);
  assert.equal(calls.length, 3);
  assert.ok(calls[2].selectionProof);
  assert.equal(calls[2].selection, "10101");
  const text = await new Promise((resolve) => {
    const reader = new w.FileReader();
    reader.onload = () => resolve(reader.result);
    reader.readAsText(files[0]);
  });
  assert.equal(text.trimEnd().split("\r\n").length, 4);
  assert.doesNotMatch(text, /Variant 102|private|Secret|https:/i);
  assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
  assert.equal(button("Download selected"), undefined);
  button("Clear selection").click();
  assert.equal(button("Download batch").parentNode.hidden, false);
  assert.equal(box.querySelectorAll("input:checked").length, 0);
});
test("PS-08-19 Selection, filters, shop and expiry invalidate a review, with no file from late or wrong responses", async (t) => {
  const { w, panel, run, box, form, pick, button, files, status, owner, read } =
    dashboard(t);
  const review = async () => {
    panel.open = true;
    await run();
    pick("Select all").click();
    await button("Review selected").onclick();
  };
  await review();
  const old = button("Download selected");
  pick("W1 · Line 2").click();
  assert.equal(button("Download selected"), undefined);
  await old.onclick();
  await review();
  form.elements.scope.value = "qa";
  await button("Download selected").onclick();
  assert.match(status.textContent, /fresh worksheet/);
  form.elements.scope.value = "live";
  await review();
  const changed = button("Download selected").onclick();
  pick("W1 · Line 2").click();
  await changed;
  await review();
  const closed = button("Download selected").onclick();
  w.renderOrders({ ...owner, shop: other });
  await closed;
  assert.equal(box.childElementCount, 0);
  w.renderOrders(owner);
  let clock = 0;
  w.performance.now = () => clock;
  await review();
  clock = 300000;
  await button("Download selected").onclick();
  assert.match(status.textContent, /expired/);
  await review();
  w.orderAction = async (params) => ({
    ...(await read(params)),
    csv: "wrong file",
  });
  await button("Download selected").onclick();
  assert.match(status.textContent, /unavailable/);
  assert.equal(files.length, 0);
});

test("PS-08-07/12/19 Partly fulfilled and removed quantities never appear as outstanding pick units", async () => {
  const { read, orders, details } = setup();
  const line = orders[0].lineItems.nodes[0],
    schedule = details[0];
  line.currentQuantity = 5;
  line.unfulfilledQuantity = 4;
  schedule.fulfillmentOrders.nodes[2].lineItems.nodes[0].remainingQuantity = 1;
  schedule.fulfillmentsCount.count = 1;
  schedule.fulfillments = [
    {
      id: "shipment",
      status: "SUCCESS",
      createdAt: "2027-03-11T14:00Z",
      fulfillmentLineItems: {
        pageInfo: { hasNextPage: false },
        nodes: [{ id: "sent", quantity: 1, lineItem: { id: line.id } }],
      },
    },
  ];
  const { proof, preparation } = await read();
  assert.equal(preparation[4].units, 1);
  const checked = await read({ proof, selection: "10001" });
  assert.deepEqual(checked.totals, { lines: 1, orders: 1, units: 4 });
  assert.deepEqual(
    checked.days.map((r) => r.units),
    [3, 1],
  );
});
test("PS-08-19/20 A selection changed and reverted while a full file is being checked discards the stale full download", async (t) => {
  const { run, button, files, pick } = dashboard(t);
  await run();
  const request = button("Download batch").onclick();
  pick("Select all").click();
  button("Clear selection").click();
  await request;
  assert.equal(files.length, 0);
  assert.equal(button("Download batch").disabled, false);
});
