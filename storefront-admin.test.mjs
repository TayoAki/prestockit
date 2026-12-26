import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import ts from "typescript";

const source = readFileSync("extensions/shared-admin/Plans.jsx", "utf8");
const compiled = ts.transpileModule(source, {
  fileName: "Plans.jsx",
  compilerOptions: {
    allowJs: true,
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    jsxImportSource: "preact",
    target: ts.ScriptTarget.ES2020,
  },
}).outputText;
const nodeRequire = createRequire(import.meta.url);
const settle = () => new Promise((r) => setTimeout(r, 10));

async function renderAction(t, target, responder) {
  const w = new JSDOM("<!doctype html><body></body>", {
    pretendToBeVisual: true,
  }).window;
  const original = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
  };
  t.after(() => {
    w.close();
    Object.assign(globalThis, original);
  });
  const requests = [];
  const close = [];
  Object.assign(globalThis, {
    window: w,
    document: w.document,
    fetch: async (path, options) => {
      assert.equal(path, "/admin/plans");
      const input = JSON.parse(options.body);
      requests.push(input);
      return responder(input);
    },
  });
  for (const name of [
    "s-checkbox",
    "s-button",
    "s-select",
    "s-text-field",
    "s-date-field",
  ]) {
    w.customElements.define(
      name,
      class extends w.HTMLElement {
        value = "";
        disabled = false;
        checked = false;
      },
    );
  }
  // The target runtime registers its web components. Substitute only their
  // host in this test and execute the actual shared JSX through Preact.
  const out = {};
  new Function("require", "exports", compiled)(
    (id) => (id === "@shopify/ui-extensions/preact" ? {} : nodeRequire(id)),
    out,
  );
  out.default({
    data: { selected: [{ id: target }] },
    close: () => close.push(true),
  });
  for (let i = 0; i < 30 && !requests.length; i++) await settle();
  assert.deepEqual(requests[0], { resource: target, action: "sync" });
  const el = (selector) => w.document.querySelector(selector);
  async function input(selector, value, event = "input") {
    const field = el(selector);
    assert.ok(field, selector);
    if (event === "change") field.checked = value;
    else field.value = value;
    field.dispatchEvent(new w.Event(event, { bubbles: true }));
    await settle();
  }
  return { requests, close, el, input, w };
}

const item = {
  id: "123",
  title: "Small",
  sku: "SK1",
  price: "12.00",
  currency: "USD",
  has_group: 0,
  stock: 0,
  planonly: 0,
  policy: "DENY",
  draft: null,
};
const active = 's-button[slot="primary-action"]';
const draft = "s-button:not([slot])";

for (const [resource, id, action] of [
  ["Product", "21", "protect"],
  ["ProductVariant", "123", "publish"],
]) {
  test(
    "PS-03-14 + PS-04-15 " +
      resource +
      " action binds saved revision and both checks before " +
      action,
    async (t) => {
      const target = "gid://shopify/" + resource + "/" + id;
      const line =
        action === "protect"
          ? item
          : { ...item, planonly: 1, owned: true, policy: "CONTINUE" };
      const { requests, el, input, close } = await renderAction(
        t,
        target,
        (body) => {
          if (body.action === "sync")
            return Response.json({
              canEdit: true,
              allowed: true,
              variants: [line],
            });
          if (body.action === "saveDraft")
            return Response.json({
              draft: {
                revision: 1,
                date: body.date,
                name: body.name,
                saved: 100,
              },
            });
          return Response.json(
            { error: "placement_required" },
            { status: 409 },
          );
        },
      );
      assert.equal(el(active).disabled, true);
      await input("s-text-field", "June drop");
      await input("s-date-field", "2099-06-03");
      assert.equal(el(draft).disabled, false);
      el(draft).click();
      await settle();
      assert.deepEqual(requests[1], {
        resource: target,
        action: "saveDraft",
        id: "123",
        name: "June drop",
        revision: 0,
        date: "2099-06-03",
      });
      await input("s-checkbox", true, "change");
      assert.equal(el(active).disabled, true);
      await input("s-checkbox + s-checkbox", true, "change");
      assert.equal(el(active).disabled, false);
      el(active).click();
      await settle();
      assert.deepEqual(requests[2], {
        resource: target,
        action,
        id: "123",
        date: "2099-06-03",
        revision: 1,
        capacity: true,
        channels: true,
      });
      assert.match(el("s-banner").textContent, /placement/);
      assert.equal(el(active).disabled, true);
      el('s-button[slot="secondary-actions"]').click();
      assert.deepEqual(close, [true]);
    },
  );
}

test("PS-03-14 restricted action cannot edit or publish", async (t) => {
  const { el } = await renderAction(t, "gid://shopify/Product/21", () =>
    Response.json({ canEdit: false, allowed: true, variants: [item] }),
  );
  assert.equal(el(active), null);
  assert.equal(el("s-date-field"), null);
  assert.match(el("s-admin-action").textContent, /Read only/);
});
