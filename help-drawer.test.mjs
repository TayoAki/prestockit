import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { JSDOM } from "jsdom";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const settings = (block) =>
  JSON.parse(
    read("./extensions/preorder/blocks/" + block + ".liquid")
      .split("{% schema %}")[1]
      .split("{% endschema %}")[0],
  ).settings;

function help(t) {
  const { window: w } = new JSDOM(
    read("./help-admin.html") +
      '<details id="setup"><summary>Set up</summary></details>',
    { runScripts: "outside-only", url: "https://example.test/" },
  );
  t.after(() => w.close());
  const doc = w.document,
    panel = doc.querySelector("#ps-help > details"),
    input = panel.querySelector("input");
  w.fetch = () => assert.fail("Help should work offline");
  w.eval(panel.parentElement.nextElementSibling.textContent);
  w.renderHelp({ shop: "help.myshopify.com", themeEditorAccess: "denied" });
  panel.open = true;
  const search = (query) => {
    input.focus();
    input.value = query;
    input.dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  const press = (key, options = {}) =>
    doc.activeElement.dispatchEvent(
      new w.KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      }),
    );
  const open = (query) => {
    search(query);
    const topic = panel.querySelector("details:not([hidden])");
    assert.ok(topic, query);
    assert.equal(press("Enter"), false, query);
    assert.equal(doc.activeElement, topic.querySelector("summary"));
    assert.equal(topic.open, true);
    return topic;
  };
  return { w, doc, panel, input, press, search, open };
}

test("PS-01-15 search opens the first matching repair, returns with Escape and leaves unrelated keys alone", (t) => {
  const { doc, panel, input, press, search, open, w } = help(t);
  assert.ok(
    doc
      .getElementById(input.getAttribute("aria-describedby"))
      .textContent.includes("Enter"),
  );
  for (const q of ["", "!!!!", "no such article"]) {
    search(q);
    assert.equal(press("Enter"), true);
    assert.equal(doc.activeElement, input);
  }
  search("drawer");
  for (const options of [
    { isComposing: true },
    { metaKey: true },
    { ctrlKey: true },
    { altKey: true },
  ])
    assert.equal(press("Enter", options), true);
  assert.equal(panel.querySelector("details[open]"), null);
  const row = open("drawer");
  assert.equal(press("Escape"), false);
  assert.equal(row.open, false);
  assert.equal(panel.open, true);
  assert.equal(doc.activeElement, input);
  assert.equal(input.value, "drawer");
  press("Escape");
  assert.equal(input.value, "");
  open("screen reader");
  w.renderHelp(null);
  assert.equal(panel.querySelector("details[open]"), null);
  assert.equal(input.value, "");
  assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
});

test("PS-01-15 drawer and reminder instructions match the shipped settings and buyer controls", (t) => {
  const { open } = help(t);
  const review = settings("cart-review").find((s) => s.id === "review");
  const reminder = settings("preorder").find((s) => s.id === "cart_reminder");
  const labels = JSON.parse(
    read("./extensions/preorder/locales/en.default.json"),
  ).cart_review;
  const check = (term, words) => {
    const text = open(term).textContent.replace(/\s+/g, " ");
    for (const word of words)
      assert.ok(text.includes(word), term + " should explain " + word);
  };
  assert.equal(review.default, false);
  check("cart review", [review.label, labels.label]);
  check("older dawn", [
    "App embeds",
    review.label,
    labels.label,
    "Vaquxy",
    "Quick shop",
    "drawer",
  ]);
  check("Vaquxy drawer", ["Dawn", labels.view]);
  check("screen reader", [
    labels.refresh,
    labels.view,
    "quantity",
    "Escape",
    labels.label,
    "focus",
    "total",
  ]);
  check("line reminder", [
    reminder.label,
    reminder.options.find((o) => o.value === reminder.default).label,
    "Existing",
    "Preorder",
    "cancellation",
    "payment",
  ]);
});

test("PS-01-15 a disconnected block points staff to the assigned template and keeps channel review separate", (t) => {
  const { open, doc } = help(t);
  const proxy = settings("preorder").find((s) => s.id === "proxy");
  const row = open("proxy 404");
  const copy = row.textContent.replace(/\s+/g, " ");
  for (const phrase of [
    proxy.label,
    proxy.default,
    "App proxy URL",
    "Preview theme ID",
    "Check placement",
    "store owner",
  ])
    assert.ok(copy.includes(phrase), phrase);
  const link = row.querySelector('a[href="#setup"]');
  assert.equal(link.hidden, false);
  link.click();
  assert.equal(doc.activeElement, doc.querySelector("#setup summary"));
  assert.match(
    open("external sales channels").textContent,
    /Online Store only/,
  );
  const channels = open("headless product page").textContent.replace(
    /\s+/g,
    " ",
  );
  assert.match(channels, /Online Store only/);
  assert.match(channels, /app blocks/);
  assert.match(channels, /unknown/);
});
