import { test, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import { JSDOM } from "jsdom";

const origin = "https://shop.example.test";
const window = new JSDOM("<html lang='fr-CA'><body></body></html>", {
  url: origin + "/fr-ca/",
  pretendToBeVisual: true,
}).window;
const { document } = window;
const initial = new Map();
const requests = [];
const response = () => ({
  id: "31",
  title: "Wool",
  handle: "two-sizes",
  variants: ["12", "13"].map((id) => ({
    id,
    title: id,
    available: true,
    selling_plan_allocations: [{ selling_plan_id: "1" + id }],
  })),
});
let product;
before(async () => {
  window.Shopify = { routes: { root: "/fr-ca/" } };
  const mock = async (url, init) => {
    const body = init.body && JSON.parse(init.body);
    const path = new URL(url);
    requests.push({ path, init, body });
    const serverNow = Date.UTC(2099, 0, 1);
    if (path.pathname === "/apps/stock-options/badges")
      return Response.json({
        serverNow,
        badges: body.products.map((product) => ({
          product,
          partial: false,
          ends: serverNow + 30000,
        })),
      });
    if (path.pathname === "/apps/stock-options/cart")
      return Response.json({
        serverNow,
        variants: body.variants.map((id) => ({
          id,
          plan: "1" + id,
          mode: "preorder",
          eta: "2099-02-03",
        })),
      });
    if (path.pathname === "/fr-ca/products/two-sizes.js")
      return Response.json(await product());
    throw Error("Unexpected request");
  };
  for (const [key, value] of Object.entries({
    window,
    document,
    customElements: window.customElements,
    HTMLElement: window.HTMLElement,
    location: window.location,
    fetch: mock,
  })) {
    initial.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true });
  }
  await import("./picker.js");
});
after(() => {
  window.close();
  for (const [key, descriptor] of initial) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
beforeEach(() => {
  product = response;
  requests.length = 0;
});
afterEach(async () => {
  document.body.replaceChildren();
  await flush();
  for (const { path, init, body } of requests) {
    assert.equal(path.origin, origin);
    assert.equal(path.search, "");
    assert.equal(init.mode, "same-origin");
    assert.equal(init.redirect, "error");
    assert.equal(init.referrerPolicy, "no-referrer");
    if (body) {
      assert.equal(init.method, "POST");
      assert.ok(
        ["/apps/stock-options/cart", "/apps/stock-options/badges"].includes(
          path.pathname,
        ),
      );
      assert.deepEqual(Object.keys(body).sort(), [
        path.pathname.endsWith("/cart") ? "variants" : "products",
        "version",
      ]);
    } else {
      assert.equal(init.method ?? "GET", "GET");
      assert.equal(path.pathname, "/fr-ca/products/two-sizes.js");
    }
  }
});
const dropdown =
  '<select name="id" class="size"><option value="12">Small</option><option value="13">Large</option></select>';
function mount(field = dropdown, selector = ".size", area = ".panel") {
  const section = document.createElement("section");
  section.className = "panel";
  section.innerHTML =
    "<form>" + field + '<button type="submit">Order</button></form>';
  const picker = document.createElement("prestockit-picker");
  for (const [name, value] of Object.entries({
    "product-id": "31",
    handle: "two-sizes",
    "product-area": area,
    "variant-selector": selector,
  }))
    picker.setAttribute(name, value);
  section.append(picker);
  document.body.append(section);
  const link = () =>
    picker.shadowRoot
      .querySelector("prestockit-card")
      ?.shadowRoot.querySelector("a") ?? null;
  return {
    picker,
    section,
    control: section.querySelector("[name=id]"),
    form: section.querySelector("form"),
    link,
  };
}
const event = (type) =>
  new window.Event(type, { bubbles: true, cancelable: true });

test("PS-06-23 localized picker reads a selected variant without editing the form or intercepting actions", async () => {
  const a = mount(dropdown, 'select[name="id"]');
  const markup = a.form.outerHTML;
  await flush();
  assert.equal(a.link().href, origin + "/fr-ca/products/two-sizes?variant=12");
  assert.equal(a.link().lang, "fr");
  assert.equal(requests.length, 3);
  a.control.value = "13";
  assert.equal(a.control.dispatchEvent(event("input")), true);
  assert.equal(a.link(), null);
  assert.equal(a.control.dispatchEvent(event("change")), true);
  await flush();
  assert.equal(a.link().href, origin + "/fr-ca/products/two-sizes?variant=13");
  assert.equal(requests.length, 6);
  assert.equal(a.form.dispatchEvent(event("submit")), true);
  assert.equal(a.form.outerHTML, markup);
  a.form.reset();
  await flush();
  assert.equal(a.link().href, origin + "/fr-ca/products/two-sizes?variant=12");
});
test("PS-06-23 hidden ID mutations, radio groups and repeated panels stay local to their product", async () => {
  const a = mount(
    '<input type="hidden" data-active-size name="id" value="12">',
    "[data-active-size]",
  );
  const b = mount(
    '<input type="radio" name="id" value="13" checked><input type="radio" name="id" value="12">',
    "input[name=id]",
  );
  await flush();
  assert.match(a.link().href, /variant=12$/);
  assert.match(b.link().href, /variant=13$/);
  a.control.value = "13";
  b.form.elements[1].checked = true;
  b.form.elements[1].dispatchEvent(event("change"));
  await flush();
  assert.match(a.link().href, /variant=13$/);
  assert.match(b.link().href, /variant=12$/);
  a.control.removeAttribute("data-active-size");
  await flush();
  assert.equal(a.link(), null);
  assert.match(b.link().href, /variant=12$/);
  a.form.innerHTML = dropdown;
  a.picker.setAttribute("variant-selector", ".size");
  a.section.id = "feature";
  a.picker.setAttribute("product-area", "#feature");
  assert.equal(await a.picker.refresh(), true);
  assert.match(a.link().href, /variant=12$/);
});
test("PS-06-23 malformed, escaping and ambiguous selectors never start a lookup", async () => {
  for (const selector of [
    "*",
    ":has(input)",
    "select,button",
    "body .size",
    ".size + div",
    ".size[",
    "[name=id]",
    "[value=12]",
    ".x".repeat(110),
  ]) {
    const x = mount(dropdown, selector);
    assert.equal(await x.picker.refresh(), false);
    assert.equal(x.link(), null);
    x.section.remove();
  }
  for (const area of [
    "body",
    "form",
    ".panel,html",
    ".missing",
    "*",
    "section:has(select)",
  ]) {
    const x = mount(dropdown, ".size", area);
    assert.equal(await x.picker.refresh(), false);
    x.section.remove();
  }
  for (const field of [
    '<input class="size" type="password" name="id" value="12">',
    '<input class="size" type="hidden" name="customer" value="12">',
    '<input class="size" type="hidden" name="id" value="12" disabled>',
    '<input class="size" type="hidden" name="id" value="12" form="outside">',
    '<select class="size" name="id" multiple><option value="12" selected>Only</option></select>',
    '<select class="size" name="id"><option selected disabled value="12">None</option></select>',
    '<select class="size" name="id"><option>12</option></select>',
    '<input class="size" type="radio" name="id" value="12">',
    '<input class="size" type="hidden" name="id" value="+13">',
    dropdown + '<input type="hidden" name="id" value="12">',
    dropdown + dropdown,
  ]) {
    const x = mount(field);
    assert.equal(await x.picker.refresh(), false);
    x.section.remove();
  }
  await flush();
  assert.equal(requests.length, 0);
});
test("PS-06-23 a duplicate display, external form control or ambiguous ancestor clears terms until repaired", async () => {
  const x = mount();
  await flush();
  assert.ok(x.link());
  const other = x.picker.cloneNode();
  x.section.append(other);
  await flush();
  assert.equal(x.link(), null);
  other.remove();
  await flush();
  assert.ok(x.link());
  x.form.id = "main-product";
  const conflict = document.createElement("input");
  conflict.name = "id";
  conflict.setAttribute("form", x.form.id);
  document.body.append(conflict);
  await flush();
  assert.equal(x.link(), null);
  conflict.remove();
  await flush();
  assert.ok(x.link());
  const parent = document.createElement("section");
  parent.className = "panel";
  document.body.append(parent);
  parent.append(x.section);
  await flush();
  assert.equal(x.link(), null);
  parent.className = "gallery";
  await flush();
  assert.ok(x.link());
  x.picker.setAttribute("variant-id", "12");
  assert.equal(x.link(), null);
});
test("PS-06-23 stale results cannot restore an old decision after a selection, visibility or section change", async () => {
  const deferred = Promise.withResolvers();
  product = () => deferred.promise;
  const x = mount();
  await flush();
  assert.equal(requests.length, 3);
  product = response;
  x.control.value = "13";
  x.control.dispatchEvent(event("change"));
  await flush();
  assert.match(x.link().href, /variant=13$/);
  deferred.resolve(response());
  await flush();
  assert.match(x.link().href, /variant=13$/);
  x.section.hidden = true;
  await flush();
  assert.equal(x.link(), null);
  x.section.hidden = false;
  await flush();
  assert.ok(x.link());
  x.control.value = "12";
  assert.equal(await x.picker.refresh(), true);
  assert.match(x.link().href, /variant=12$/);
  x.picker.setAttribute("product-id", "99");
  assert.equal(x.link(), null);
  assert.equal(await x.picker.refresh(), false);
  x.section.remove();
  assert.equal(await x.picker.refresh(), false);
  const count = requests.length;
  x.control.dispatchEvent(event("change"));
  await flush();
  assert.equal(requests.length, count);
});
test("PS-06-23 a silent variant change during lookup never leaves a stale link or allows stale review navigation", async () => {
  const gate = Promise.withResolvers();
  product = () => gate.promise;
  const x = mount();
  await flush();
  x.control.value = "13";
  product = response;
  gate.resolve(response());
  await flush();
  assert.match(x.link().href, /variant=13$/);
  x.control.value = "12";
  assert.equal(
    x
      .link()
      .dispatchEvent(
        new window.MouseEvent("click", {
          cancelable: true,
          composed: true,
          bubbles: true,
        }),
      ),
    false,
  );
  assert.equal(x.link(), null);
  await flush();
  assert.match(x.link().href, /variant=12$/);
});
if (process.env.PS_THEME_RENDER === "1") {
  test("PS-06-23 the documented Liquid configuration binds a real dropdown without a hard-coded variant", async () => {
    const { execFileSync } = await import("node:child_process");
    const { createRequire } = await import("node:module");
    const { join } = await import("node:path");
    const { readFileSync } = await import("node:fs");
    const root = execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
    }).trim();
    const { Liquid } = createRequire(
      join(root, "@shopify", "theme", "package.json"),
    )("liquidjs");
    const source = readFileSync(new URL("./picker.md", import.meta.url), "utf8")
      .split("```liquid\n")[1]
      .split("\n```")[0];
    const snippet = new Liquid().parseAndRenderSync(source, {
      product: response(),
      request: { locale: { iso_code: "es-MX" } },
    });
    document.body.innerHTML =
      '<section class="product-panel"><form>' +
      dropdown +
      "</form>" +
      snippet +
      "</section>";
    await flush();
    const picker = document.querySelector("prestockit-picker");
    const link = picker.shadowRoot
      .querySelector("prestockit-card")
      .shadowRoot.querySelector("a");
    assert.equal(link.lang, "es");
    assert.match(link.href, /variant=12$/);
  });
}
