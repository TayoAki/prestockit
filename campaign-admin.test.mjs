import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { sync } from "./shop.js";
import {
  batchDrafts,
  catalogInfo,
  scheduleEnd,
  saveDraft,
} from "./campaigns.js";

const ui = readFileSync(
  new URL("./campaign-admin.html", import.meta.url),
  "utf8",
);
const shop = "sample.myshopify.com";
const future = "2099-06-01";
const candidate = (id) => ({
  id: String(id),
  title: "Style " + id,
  sku: "SKU-" + id,
  url: "/products/item-" + id,
  stock: 0,
  product_gid: "gid://shopify/Product/" + id,
  has_group: 0,
  currency: "USD",
  price: "12.00",
});
const panel = (t) => {
  const { window: w } = new JSDOM(
    '<main><section id="progress"></section><article></article></main>' + ui,
    { runScripts: "dangerously" },
  );
  t.after(() => w.close());
  w.TextDecoder = globalThis.TextDecoder;
  const q = (s) => w.document.querySelector(s);
  const all = (s) => Array.from(w.document.querySelectorAll(s));
  const button = (text) => all("button").find((n) => n.textContent === text);
  function enter(selector, value) {
    const f = q(selector);
    assert.ok(f, selector);
    f.value = value;
    f.dispatchEvent(new w.Event("input", { bubbles: true }));
    return f;
  }
  const render = (
    items,
    action = () => assert.fail(),
    refresh = () => {},
    flags = {},
  ) =>
    w.renderBatch(
      q("#progress"),
      {
        items,
        campaignTools: true,
        canEdit: true,
        catalogHealth: { state: "ready" },
        ...flags,
      },
      action,
      refresh,
    );
  const schedule = (item, action, refresh = () => {}) =>
    w.renderSchedule(q("article"), item, action, refresh);
  function choose() {
    enter("input[type=text]", "New collection");
    enter("input[type=date]", future);
    button("Select matching candidates").click();
  }
  return { q, all, button, enter, render, schedule, choose, w };
};

async function fixture() {
  const d = database(":memory:");
  const items = () =>
    catalogInfo(
      d,
      shop,
      d.all("select * from items where shop=? order by id", shop),
    );
  d.run("insert into stores(shop) values(?)", shop);
  await sync(d, shop, async () => ({
    shop: { currencyCode: "USD" },
    productVariants: {
      pageInfo: { hasNextPage: false },
      nodes: [1, 2].map((id) => ({
        id: "gid://shopify/ProductVariant/" + id,
        sku: "SKU-" + id,
        price: "12.00",
        displayName: "Style " + id,
        inventoryItem: { tracked: true },
        sellableOnlineQuantity: 0,
        inventoryPolicy: "DENY",
        sellingPlanGroups: { nodes: [] },
        product: {
          id: "gid://shopify/Product/" + id,
          variantsCount: { count: 1 },
          handle: "item-" + id,
          onlineStoreUrl: "https://" + shop + "/products/item-" + id,
        },
      })),
    },
  }));
  const calls = [];
  function send(payload) {
    const body = JSON.parse(JSON.stringify(payload));
    calls.push(body);
    assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 4096);
    if (body.action === "batchDrafts")
      return batchDrafts(d, shop, "owner", body, "test secret");
    assert.equal(body.action, "scheduleEnd");
    return scheduleEnd(d, shop, body);
  }
  return { d, items, calls, send };
}
const active = { id: "1", title: "Blue / M", plan: "77", eta: future };
test("PS-04 campaign tools respect edit and sync guards and do not render a pending schedule", (t) => {
  const { render, schedule, q } = panel(t);
  render([], undefined, undefined, { campaignTools: false });
  render([], undefined, undefined, { canEdit: false });
  schedule({ ...active, pending: true });
  schedule({ id: "1" });
  assert.equal(q("details"), null);
  render([], undefined, undefined, { catalogHealth: { state: "failed" } });
  assert.equal(q("button"), null);
  assert.match(q("#progress").textContent, /Sync products/);
});
test("PS-03-15 batch page and search select eligible matching candidates only, with a hard cap", (t) => {
  const { render, button, all, q, enter } = panel(t);
  const rows = Array.from({ length: 26 }, (_, i) => candidate(i + 1));
  render([
    ...rows,
    { ...candidate(27), stock: 2 },
    { ...candidate(28), plan: "8" },
    { ...candidate(29), pending: 1 },
  ]);
  assert.equal(all("input[type=checkbox]").length, 10);
  button("Select matching candidates").click();
  assert.match(q("[data-problem=yes]").textContent, /25 variants/);
  assert.equal(button("Preview eligibility").disabled, true);
  button("Next variants").click();
  assert.match(q("li").textContent, /Style 11/);
  enter("[type=search]", "SKU-2");
  button("Select matching candidates").click();
  assert.equal(all("input:checked").length, 8);
  assert.equal(all("input[type=checkbox]:disabled").length, 2);
  button("Next variants").click();
  assert.equal(all("input[type=checkbox]:disabled").length, 1);
  assert.match(q("li").textContent, /Pending repair/);
  button("Previous variants").click();
  button("Remove #2").click();
  assert.equal(all("input:checked").length, 7);
  button("Clear selection").click();
  assert.equal(all("input:checked").length, 0);
});
test("PS-04-23 preview excludes stale stock and saves only explicitly confirmed rows through the real draft store", async (t) => {
  const { render, button, q, all, enter, choose } = panel(t);
  const { d, calls, items, send } = await fixture();
  let refresh = 0;
  render(items(), send, () => refresh++);
  choose();
  enter("fieldset > details:last-of-type li input[type=date]", "2099-06-03");
  d.run("update items set stock=2 where id='2'");
  await button("Preview eligibility").onclick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].rows[0].date, "2099-06-03");
  assert.equal(calls[0].rows[1].date, future);
  assert.equal(d.all("select * from draft_history").length, 0);
  assert.match(q("legend").textContent, /1 eligible · 1 excluded/);
  assert.match(q("legend").parentElement.textContent, /Check SKU/);
  const save = button("Save eligible drafts");
  assert.ok(save.disabled);
  save.click();
  assert.equal(calls.length, 1);
  all("input[type=checkbox]").at(-1).click();
  await Promise.all([save.onclick(), save.onclick()]);
  assert.equal(refresh, 1);
  assert.equal(calls.length, 2);
  assert.equal(items()[0].draft.date, "2099-06-03");
  assert.equal(items()[1].draft, null);
  assert.equal(d.all("select * from plans").length, 0);
  assert.equal(q("[aria-busy]").getAttribute("aria-busy"), "false");
});
test("PS-04-23 edits, expired proofs, detached forms and stale revisions cannot silently save", async (t) => {
  const { render, button, q, all, enter, choose } = panel(t);
  const { items, d, calls, send } = await fixture();
  let expired = false;
  render(items(), (p) => {
    const result = send(p);
    if (expired) result.proof = "1.expired";
    return result;
  });
  choose();
  await button("Preview eligibility").onclick();
  const stale = button("Save eligible drafts");
  all("input[type=checkbox]").at(-1).click();
  enter("input[type=text]", "Another batch");
  assert.equal(button("Save eligible drafts"), undefined);
  await stale.onclick();
  assert.equal(calls.length, 1);
  expired = true;
  await button("Preview eligibility").onclick();
  all("input[type=checkbox]").at(-1).click();
  await button("Save eligible drafts").onclick();
  assert.equal(calls.length, 2);
  assert.match(q("[data-problem=yes]").textContent, /expired/);
  expired = false;
  await button("Preview eligibility").onclick();
  all("input[type=checkbox]").at(-1).click();
  d.run("update items set stock=1 where id='2'");
  await button("Save eligible drafts").onclick();
  assert.match(q("[data-problem=yes]").textContent, /Check current drafts/);
  assert.equal(button("Save eligible drafts"), undefined);
  assert.equal(d.all("select * from draft_history").length, 0);
});
test("PS-03-15 CSV preview preserves literal quoted values and never inserts catalog HTML", async (t) => {
  const { render, q, enter, button, w } = panel(t);
  let sent;
  const sku = 'M,"blue"',
    id = "9007199254740999";
  render(
    [{ ...candidate(id), sku, title: "<img src=x onerror=alert(1)>" }],
    (p) => {
      sent = p;
      return { rows: p.rows, eligible: 1, proof: "9999999999999.proof" };
    },
  );
  enter("input[type=text]", "CSV");
  const content =
    '\uFEFFvariant,sku,dispatch\r\n"' +
    id +
    '","M,""blue""",' +
    future +
    "\r\n";
  const file = q("input[type=file]");
  Object.defineProperty(file, "files", {
    value: [
      {
        size: content.length,
        arrayBuffer: async () => new TextEncoder().encode(content).buffer,
      },
    ],
  });
  await file.onchange();
  button("Use CSV rows").click();
  let exported;
  w.URL.createObjectURL = (blob) => {
    exported = blob;
    return "blob:test";
  };
  w.URL.revokeObjectURL = () => {};
  w.HTMLAnchorElement.prototype.click = function () {
    assert.equal(this.download, "prestockit-drafts.csv");
  };
  button("Export selection").click();
  const reader = new w.FileReader();
  await new Promise((resolve, reject) => {
    reader.onload = resolve;
    reader.onerror = reject;
    reader.readAsText(exported);
  });
  assert.match(reader.result, /"M,""blue"""/);
  await button("Preview eligibility").onclick();
  assert.equal(sent.rows[0].id, id);
  assert.equal(sent.rows[0].sku, sku);
  assert.equal(q("img"), null);
  assert.match(q("legend").parentElement.textContent, /onerror=/);
});
test("PS-03-15 rejects missing or malformed headers, duplicate IDs, wrong shops, dates, formulas and oversize input without replacing prior selection", (t) => {
  const { render, q, enter, button, all, choose } = panel(t);
  render([candidate(1), { ...candidate(2), sku: " =SUM(1)" }]);
  choose();
  const h = "variant,sku,dispatch\n";
  for (const text of [
    '"variant,sku,dispatch"\n1,SKU-1,' + future,
    "missing",
    h + "1,SKU-1,2099-02-30",
    h + "1,SKU-2," + future,
    h + '1,"x,"x",' + future,
    h + '1,"x,' + future,
    h + "1,SKU-1," + future + "\n1,SKU-1," + future,
    h + "99,X," + future,
    h + "2, =SUM(1)," + future,
    h + "2,＋1," + future,
    h + "1,".repeat(9000),
  ]) {
    enter("textarea", text);
    button("Use CSV rows").click();
    assert.ok(q("[data-problem=yes]"), text.slice(0, 30));
    assert.equal(all("input:checked").length, 2);
  }
  button("Export selection").click();
  assert.match(q("[data-problem=yes]").textContent, /exported safely/);
});
test("PS-04-23 checks UTF-8 payload size before sending a preview", async (t) => {
  const { render, choose, button, q } = panel(t);
  let calls = 0;
  render(
    Array.from({ length: 20 }, (_, idx) => ({
      ...candidate(idx + 1),
      sku: "帽".repeat(100),
    })),
    () => calls++,
  );
  choose();
  await button("Preview eligibility").onclick();
  assert.equal(calls, 0);
  assert.match(q("[data-problem=yes]").textContent, /4 KiB/);
});
test("PS-04-20 UTC cutoff create, change, remove and duplicate prevention through real schedule storage", async (t) => {
  const { schedule, button, q, enter } = panel(t);
  const { d, send, calls, items } = await fixture();
  d.run(
    "update items set plan='77',groupid='g',planonly=1,eta=? where id='1'",
    future,
  );
  let refreshed = 0;
  const refresh = () => refreshed++;
  for (const [i, end] of [
    "2099-05-30T13:25",
    "2099-05-31T04:10",
    null,
  ].entries()) {
    const item = items()[0];
    q("article").replaceChildren();
    schedule(item, send, refresh);
    if (end === null) button("Cancel scheduled end").click();
    else {
      enter("input[type=datetime-local]", end);
      button(i ? "Review changed cutoff" : "Review cutoff").click();
      assert.match(q("legend").textContent, /UTC/);
    }
    assert.equal(calls.length, i);
    const save = button(end === null ? "Confirm removal" : "Save cutoff");
    await Promise.all([save.onclick(), save.onclick()]);
    assert.equal(refreshed, i + 1);
    assert.equal(calls[i].previousEnd, item.ends);
    assert.equal(items()[0].ends, end === null ? null : Date.parse(end + "Z"));
    assert.equal(items()[0].plan, "77");
  }
});
test("PS-04-20 elapsed, invalid and changed cutoffs require another review and conflicts lock stale controls", async (t) => {
  const { schedule, button, q, enter } = panel(t);
  let calls = 0;
  schedule({ ...active, ends: 100 });
  assert.equal(q("input"), null);
  q("article").replaceChildren();
  schedule(active, () => {
    calls++;
    throw Error("sensitive error");
  });
  for (const end of [
    "",
    "2000-03-01T00:00",
    future + "T12:00",
    future + "T12:01",
  ]) {
    enter("input[type=datetime-local]", end);
    button("Review cutoff").click();
    assert.ok(q("[data-problem=yes]"));
    assert.equal(button("Save cutoff"), undefined);
  }
  enter("input[type=datetime-local]", future + "T11:40");
  button("Review cutoff").click();
  const stale = button("Save cutoff");
  enter("input[type=datetime-local]", future + "T11:50");
  await stale.onclick();
  assert.equal(calls, 0);
  button("Review cutoff").click();
  await button("Save cutoff").onclick();
  assert.equal(calls, 1);
  assert.match(q("[data-problem=yes]").textContent, /Sync products/);
  assert.equal(q("fieldset").disabled, true);
  assert.doesNotMatch(q("article").textContent, /sensitive error/);
});
test("PS-04-23 rejects mismatched, malformed and all-excluded previews before enabling any save", async (t) => {
  const { render, choose, button, q } = panel(t);
  let mode = 0;
  render([candidate(1)], ({ rows }) => {
    const result = { rows, eligible: 1, proof: "9999999999999.proof" };
    if (mode === 0) result.rows = [{ ...rows[0], id: "2" }];
    if (mode === 1) result.proof = "invalid";
    if (mode === 2) {
      result.eligible = 0;
      result.rows = [{ ...rows[0], reason: "Review sibling eligibility" }];
    }
    return result;
  });
  choose();
  for (; mode < 3; mode++) {
    await button("Preview eligibility").onclick();
    assert.equal(button("Save eligible drafts"), undefined);
    assert.match(
      q("[data-problem=yes]").textContent,
      mode === 2 ? /No eligible rows/ : /Unable to verify/,
    );
  }
});
function applyTemplate(ui, id) {
  const picker = ui.q("select");
  picker.value = String(id);
  picker.dispatchEvent(new ui.w.Event("change"));
  ui.button("Use as template").click();
}
test("PS-04-18 duplicates a paused draft as a separate first revision without stale permissions, plans or customer fields", async (t) => {
  const view = panel(t);
  const { items, d, send, calls } = await fixture();
  const draft = { name: "Seasonal sale", date: future, revision: 0 };
  saveDraft(d, shop, items()[0], draft);
  saveDraft(d, shop, items()[0], { ...draft, revision: 1 });
  const [source, target] = items();
  source.lastPhase = "paused";
  source.placement = { outcome: "verified", theme: "123", checked: 1 };
  source.owned = true;
  Object.assign(source.draft, {
    customer: "someone@example.test",
    protectionProof: "secret",
    sellingPlan: "43",
  });
  view.render([source, target], send);
  applyTemplate(view, 1);
  assert.equal(view.q("[type=text]").value, draft.name);
  assert.equal(view.q("[type=date]").value, future);
  assert.equal(view.q("input[type=checkbox]").disabled, true);
  view.button("Select matching candidates").click();
  assert.equal(calls.length, 0);
  await view.button("Preview eligibility").onclick();
  assert.deepEqual(calls[0], {
    action: "batchDrafts",
    name: draft.name,
    rows: [{ id: "2", sku: "SKU-2", date: future }],
  });
  assert.equal(items()[1].draft, null);
  const review = view.q("legend").parentElement;
  assert.match(review.textContent, /Copy to #2 · USD 12.00/);
  assert.doesNotMatch(review.textContent, /someone|secret|verified|theme/);
  const save = view.button("Save eligible drafts");
  const [copy, approve] = review.querySelectorAll("input");
  approve.click();
  await save.onclick();
  assert.equal(calls.length, 1);
  copy.click();
  await save.onclick();
  const { proof, ...committed } = calls[1];
  assert.ok(proof);
  assert.deepEqual(committed, calls[0]);
  assert.equal(items()[1].draft.revision, 1);
  assert.equal(items()[1].draft.name, draft.name);
  assert.equal(items()[0].draft.revision, 2);
  assert.equal(d.all("select * from protections").length, 0);
  assert.equal(d.all("select * from plans").length, 0);
});
test("PS-04-22 only selected target sizes receive drafts and every copy needs a fresh approval after edits", async (t) => {
  const view = panel(t);
  const { items, send, calls } = await fixture();
  const source = {
    ...candidate(44),
    plan: "991",
    owned: true,
    planonly: true,
    variant_count: 6,
    draft: {
      name: "Six sizes",
      date: future,
      revision: 8,
      lines: [{ id: "77" }],
    },
  };
  view.render([source, ...items()], send);
  applyTemplate(view, 44);
  view.button("Select matching candidates").click();
  const preview = view.button("Preview eligibility");
  await preview.onclick();
  const initial = view.q("legend").parentElement;
  const [first, second, group] = initial.querySelectorAll("input");
  const save = view.button("Save eligible drafts");
  first.click();
  group.click();
  assert.equal(save.disabled, true);
  second.click();
  assert.equal(save.disabled, false);
  view.enter(
    "fieldset > details:last-of-type li input[type=date]",
    "2099-06-03",
  );
  assert.equal(view.q("legend"), null);
  await save.onclick();
  assert.equal(calls.length, 1);
  await preview.onclick();
  const checkboxes = view.q("legend").parentElement.querySelectorAll("input");
  assert.equal(checkboxes.length, 3);
  for (const box of checkboxes) {
    assert.equal(box.checked, false);
    box.click();
  }
  await view.button("Save eligible drafts").onclick();
  assert.deepEqual(calls[2].rows, [
    { id: "1", sku: "SKU-1", date: "2099-06-03" },
    { id: "2", sku: "SKU-2", date: future },
  ]);
  assert.equal(items().filter((i) => i.draft?.revision === 1).length, 2);
});
test("PS-04-18 copy mode blocks existing revisions in selections, CSV and server responses without losing local edits", async (t) => {
  const view = panel(t);
  const { items, d, send, calls } = await fixture();
  saveDraft(d, shop, items()[0], {
    name: "Paused draft",
    date: future,
    revision: 0,
  });
  view.render(items(), send);
  view.button("Select matching candidates").click();
  applyTemplate(view, 1);
  assert.match(view.q("[data-problem=yes]").textContent, /Remove the source/);
  view.button("Remove #1").click();
  applyTemplate(view, 1);
  view.enter("textarea", "variant,sku,dispatch\n1,SKU-1," + future);
  view.button("Use CSV rows").click();
  assert.match(
    view.q("[data-problem=yes]").textContent,
    /without saved drafts/,
  );
  assert.equal(view.all("input:checked").length, 1);
  view.enter("[type=text]", "My new draft");
  saveDraft(d, shop, items()[1], {
    name: "Saved in another tab",
    date: future,
    revision: 0,
  });
  await view.button("Preview eligibility").onclick();
  assert.match(view.q("[data-problem=yes]").textContent, /now has a draft/);
  assert.equal(view.q("[type=text]").value, "My new draft");
  assert.equal(view.button("Save eligible drafts"), undefined);
  assert.equal(calls.length, 1);
  assert.equal(items()[1].draft.name, "Saved in another tab");
  view.button("Discard copied name and dates").click();
  assert.equal(view.q("[type=text]").value, "");
  assert.equal(view.q("[type=date]").value, "");
  assert.equal(view.q("select").disabled, false);
});
test("PS-04-22 elapsed, malformed and newly expired dates are dropped on apply and require a future dispatch", async (t) => {
  const view = panel(t);
  let calls = 0;
  const source = (id, date) => ({
    ...candidate(id),
    draft: { name: "Wave " + id, date },
  });
  view.render(
    [
      source(1, "2000-01-01"),
      source(2, "2099-02-30"),
      source(3, { date: future }),
      source(4, future),
      candidate(5),
    ],
    () => calls++,
  );
  for (const id of [1, 2, 3, 4]) {
    if (id === 4) view.w.Date.now = () => Date.parse(future + "T12:00Z");
    view.enter("[type=date]", "2099-08-01");
    applyTemplate(view, id);
    assert.equal(view.q("[type=date]").value, "");
    view.button("Select matching candidates").click();
    await view.button("Preview eligibility").onclick();
    assert.match(view.q("[data-problem=yes]").textContent, /future dispatch/);
    assert.equal(calls, 0);
    view.button("Discard copied name and dates").click();
  }
});
test("PS-04-22 disallows JSON, XML, untrusted markup and contact data as template sources and imports", async (t) => {
  const view = panel(t);
  let calls = 0;
  const unsafe = [
    '<svg onload="alert(1)" />',
    '<?xml version="1.0"?><template/>',
    '{"__proto__":{"plan":"1"}}',
    '[{"date":"2099-01-01"}]',
    "gid://shopify/SellingPlan/4",
    "private@example.test",
    "spoof\u202eexe",
    "A".repeat(121),
  ];
  const sources = [...unsafe, { name: "hidden" }, ["nested"], null].map(
    (name, idx) => ({ ...candidate(idx + 100), draft: { name, date: future } }),
  );
  view.render(
    [
      ...sources,
      { ...candidate(1), draft: { name: "Plain text", date: future } },
      candidate(2),
    ],
    () => calls++,
  );
  assert.equal(view.q("select").length, 2);
  applyTemplate(view, 1);
  view.button("Select matching candidates").click();
  for (const text of unsafe) {
    view.enter("[type=text]", text);
    await view.button("Preview eligibility").onclick();
    assert.match(view.q("[data-problem=yes]").textContent, /plain draft name/);
  }
  for (const [name, type] of [
    ["design.xml", ""],
    ["design.JSON", ""],
    ["design.csv", "application/json"],
    ["design.csv", "text/xml"],
  ]) {
    const file = view.q("input[type=file]");
    Object.defineProperty(file, "files", {
      configurable: true,
      value: [{ name, type, size: 12 }],
    });
    await file.onchange();
    assert.match(view.q("[data-problem=yes]").textContent, /JSON and XML/);
  }
  for (const content of unsafe.slice(0, 4)) {
    view.enter("textarea", content);
    view.button("Use CSV rows").click();
    assert.ok(view.q("[data-problem=yes]"));
  }
  assert.equal(view.q("svg"), null);
  assert.equal(calls, 0);
});
test("PS-04-22 template results stay bounded and searchable in large catalogs", (t) => {
  const view = panel(t);
  view.render(
    Array.from({ length: 500 }, (_, i) => ({
      ...candidate(i + 1),
      draft: { name: "Collection " + (i + 1), date: future },
    })),
  );
  assert.equal(view.q("select").length, 26);
  view.enter("input[type=search]", "SKU-500");
  assert.equal(view.q("select").length, 2);
  applyTemplate(view, 500);
  assert.equal(view.q("[type=text]").value, "Collection 500");
  assert.equal(view.button("Select matching candidates").disabled, true);
});
test("PS-17-07 discarding the confirmed mapping clears staged variant IDs without importing contacts", async (t) => {
  const { discardReview } = await import("./campaigns.js");
  const { render, button, q, choose } = panel(t);
  const { d, send, items } = await fixture();
  render(
    items(),
    async (body) =>
      body.action === "discardReview"
        ? discardReview(
            d,
            shop,
            "owner",
            "test secret",
            JSON.parse(JSON.stringify(body)),
          )
        : send(body),
    () => {},
  );
  choose();
  await button("Preview eligibility").onclick();
  assert.equal(d.all("select * from draft_reviews").length, 1);
  await button("Discard staged review").onclick();
  assert.equal(d.all("select * from draft_reviews").length, 0);
  assert.equal(d.all("select * from draft_history").length, 0);
  assert.equal(d.all("select * from alerts").length, 0);
  assert.ok(button("Preview eligibility").disabled);
});
