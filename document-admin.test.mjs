import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { JSDOM } from "jsdom";
const html = readFileSync("document-admin.html", "utf8");
function mount(props = {}) {
  const { window } = new JSDOM("<main></main>" + html, {
    runScripts: "dangerously",
  });
  const el = window.document.querySelector("main");
  window.renderDocuments(el, {
    preferences: {},
    canManagePlan: true,
    themeEditorAccess: "owner",
    ...props,
  });
  return el;
}
test("PS-08-19 / PS-12-20 owner selects a document and translations without writes, scripts or clipboard privileges", () => {
  for (const props of [
    { preferences: null },
    { canManagePlan: false },
    { themeEditorAccess: "unverified" },
  ])
    assert.equal(mount(props).childElementCount, 0);
  const el = mount();
  const code = el.querySelector("textarea"),
    [type, lang] = el.querySelectorAll("select");
  assert.ok(code.readOnly);
  assert.match(code.value, /shipping_quantity/);
  assert.equal(el.querySelectorAll("form,[href],[src],script").length, 0);
  el.querySelector("button").click();
  assert.equal(code.selectionStart, 0);
  assert.equal(code.selectionEnd, code.value.length);
  type.selectedIndex = 1;
  type.onchange();
  assert.match(code.value, /selling_plan_allocation/);
  assert.doesNotMatch(code.value, /properties/);
  assert.equal(el.querySelector("[role=status]").textContent, "");
  lang.selectedIndex = 2;
  lang.onchange();
  assert.match(code.value, /Précommande/);
  assert.match(readFileSync("admin.html", "utf8"), /renderDocuments/);
  assert.match(readFileSync("server.js", "utf8"), /"document-admin.html"/);
});
if (process.env.PS_THEME_RENDER === "1") {
  const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  const { Liquid } = createRequire(
    join(root, "@shopify", "theme", "package.json"),
  )("liquidjs");
  const engine = new Liquid({ timezoneOffset: 0 });
  const render = (el, idx, lang, vars) => {
    const [type, locale] = el.querySelectorAll("select");
    type.selectedIndex = idx;
    locale.selectedIndex = lang;
    locale.onchange();
    return engine
      .parseAndRenderSync(el.querySelector("textarea").value, vars)
      .trim();
  };
  const day = "2027-01-12";
  test("PS-08-19 packing slip renders only the shipped line with both properties and a valid cart date", () => {
    const el = mount();
    const line = (date = day, key = "765321", q = 1) => ({
      shipping_quantity: q,
      properties: [
        ["_preorder_plan", key],
        ["Expected shipment", date],
        ["Note", "private"],
      ],
    });
    for (let i = 0; i < 3; i++) {
      const ok = render(el, 0, i, { line_item: line() });
      assert.match(ok, [/Original cart/, /Envío/, /Expédition/][i]);
      assert.match(ok, /2027-01-12/);
      assert.doesNotMatch(ok, /private|765321/);
      for (const line_item of [
        {},
        { shipping_quantity: 1, properties: [] },
        line(day, "1", 0),
        line("2027-02-31"),
        line("<b>abc</b>"),
        line("2027-01-12<script>"),
        line(day, ""),
        line(day, "1xyz"),
      ])
        assert.equal(render(el, 0, i, { line_item }), "");
    }
    const body = engine.parseAndRenderSync(
      "{% for line_item in items %}" +
        el.querySelector("textarea").value +
        "{% endfor %}",
      {
        items: [
          line(),
          { shipping_quantity: 1, properties: [] },
          line("2027-01-05", "93", 0),
        ],
      },
    );
    assert.equal(body.match(/2027-/g).length, 1);
  });
  test("PS-12-20 confirmation reads the allocation and ignores buyer properties or unrelated plans", () => {
    const el = mount();
    const line = (name, q = 1) => ({
      selling_plan_allocation: { selling_plan: { name } },
      current_quantity: q,
      properties: [["Expected shipment", "2099-12-12"]],
    });
    for (let i = 0; i < 3; i++) {
      const name = "Preorder · ships " + day;
      const ok = render(el, 1, i, { line: line(name) });
      assert.match(ok, [/Preorder/, /Pedido anticipado/, /Précommande/][i]);
      assert.match(ok, /2027-01-12/);
      assert.doesNotMatch(ok, /2099/);
      for (const item of [
        {},
        line("Subscription"),
        line("Preorder · ships <b>abc</b>"),
        line("Preorder · ships 2027-02-31"),
        line(name, 0),
      ])
        assert.equal(render(el, 1, i, { line: item }), "");
    }
  });
}
