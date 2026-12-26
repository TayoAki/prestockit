import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";

const help = readFileSync(
  new URL("./help-admin.html", import.meta.url),
  "utf8",
);
const owner = {
  shop: "qa.myshopify.com",
  canViewAlerts: true,
  ordersEnabled: true,
  themeEditorAccess: "owner",
};
function fixture(t) {
  const links = [
    "setup",
    "buyerHelp",
    "ps-batch-report",
    "mailSettings",
    "mailHistory",
    "ps-order-view",
    "ps-checkout",
    "ps-wait-report",
    "receipt",
  ];
  const { window: w } = new JSDOM(
    "<main>" +
      help +
      links
        .map(
          (id) =>
            '<details id="' + id + '"><summary>' + id + "</summary></details>",
        )
        .join("") +
      '<input id="search"><button id="sync">Sync</button></main>',
    { runScripts: "dangerously", url: "https://example.test/" },
  );
  t.after(() => w.close());
  const doc = w.document,
    el = (id) => doc.getElementById(id);
  const root = el("ps-help"),
    panel = root.querySelector("details"),
    field = root.querySelector("input");
  const topics = () =>
    [...panel.querySelectorAll("details")].filter((node) => !node.hidden);
  const search = (term) => {
    field.value = term;
    field.dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  return { w, doc, el, root, panel, field, topics, search };
}
test("PS-01-15 help search covers supported workflows, empty state and keyboard clearing without network or storage", (t) => {
  const { w, root, panel, field, topics, search } = fixture(t);
  assert.equal(root.hidden, true);
  w.fetch = () => assert.fail("Help must stay local");
  w.renderHelp(owner);
  panel.open = true;
  const all = topics().length;
  assert.ok(all >= 9);
  for (const [words, text] of [
    ["DRAFT launch", /draft/i],
    ["cancel mixed", /cancel/i],
    ["quick-add", /checkout|compatibility/i],
    ["CSV migration", /migrat|import/i],
    ["gdpr", /privacy/i],
    ["missing block", /block/i],
    ["email bounce", /alert|email/i],
    ["shipping delay", /delay/i],
    ["merchant center", /Google Merchant Center/],
    ["homepage link", /featured/],
    ["incoming receipt", /incoming inventory/],
    ["batches utc", /worksheet/],
    ["developer json", /support report/],
    ["subscription compatibility", /subscription/],
  ]) {
    search(words);
    assert.ok(
      topics().some((d) => text.test(d.querySelector("summary").textContent)),
      words,
    );
  }
  search("<img src=x onerror=alert(1)>");
  assert.equal(topics().length, 0);
  assert.equal(root.querySelector("img"), null);
  assert.match(
    root.querySelector('[role="status"]').textContent,
    /No matching/,
  );
  root.querySelector('button[type="button"]').click();
  assert.equal(topics().length, all);
  assert.equal(w.document.activeElement, field);
  search("refund");
  field.dispatchEvent(
    new w.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  assert.equal(field.value, "");
  assert.equal(topics().length, all);
  assert.equal(w.sessionStorage.length + w.localStorage.length, 0);
});
test("PS-01-15 topic links focus the existing destination and never activate a save or sync", (t) => {
  const { w, doc, el, root, panel } = fixture(t);
  w.renderHelp(owner);
  panel.open = true;
  el("sync").onclick = () => assert.fail("Unexpected merchant action");
  const internal = [...root.querySelectorAll('a[href^="#"]')];
  assert.ok(internal.length >= 6);
  for (const a of internal) {
    assert.equal(a.hidden, false, a.hash);
    const target = el(a.hash.slice(1));
    a.closest("details").open = true;
    a.click();
    assert.equal(doc.activeElement, target.querySelector("summary") || target);
    assert.equal(w.location.hash, "");
  }
  const policy = root.querySelector('a[href="https://prestockit.com/privacy"]');
  assert.ok(policy.rel.includes("noopener"));
  assert.match(
    root.querySelector('a[href^="mailto:"]').href,
    /^mailto:support@example\.test/,
  );
  assert.equal(root.querySelectorAll("form,iframe").length, 0);
});
test("PS-01-15 hidden, missing and revoked destinations cannot be followed, queries are cleared on close and signout", async (t) => {
  const { w, doc, el, root, panel, field, search } = fixture(t);
  const link = (id) => root.querySelector('a[href="#' + id + '"]');
  w.renderHelp(owner);
  panel.open = true;
  const stale = link("mailHistory");
  el("mailHistory").hidden = true;
  stale.click();
  assert.equal(el("mailHistory").open, false);
  el("mailHistory").hidden = false;
  el("ps-order-view").remove();
  w.renderHelp({
    shop: "qa.myshopify.com",
    ordersEnabled: false,
    canViewAlerts: false,
  });
  panel.open = true;
  for (const id of [
    "mailSettings",
    "mailHistory",
    "ps-order-view",
    "ps-checkout",
    "ps-wait-report",
  ])
    assert.equal(link(id).hidden, true, id);
  stale.click();
  assert.equal(el("mailHistory").open, false);
  assert.equal(link("setup").hidden, false);
  assert.match(root.textContent, /store owner/i);
  search("private query");
  panel.open = false;
  await new Promise((r) => w.setTimeout(r, 10));
  assert.equal(field.value, "");
  search("Do not retain");
  w.renderHelp(null);
  assert.equal(root.hidden, true);
  assert.equal(field.value, "");
  assert.equal(doc.querySelector("#ps-help details[open]"), null);
});
