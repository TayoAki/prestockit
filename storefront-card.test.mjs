import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { JSDOM } from "jsdom";

const origin = "https://store.example.test";
const eta = "2099-04-06";
const serverNow = Date.UTC(2099, 0, 1);
const tag = "prestockit-card";
const fields = { "product-id": "11", "variant-id": "12", handle: "qa-duo" };
const variant = (id) => ({
  id,
  title: id === 12 ? "Amber" : "Teal",
  available: true,
  selling_plan_allocations: [{ selling_plan_id: id + 100 }],
});
const product = () => ({
  id: 11,
  handle: "qa-duo",
  title: "QA Duo",
  variants: [variant(12), variant(13)],
});
const badge = () => ({
  serverNow,
  badges: [{ product: "11", partial: true, ends: serverNow + 60000 }],
});
const options = (ids) => ({
  serverNow,
  variants: ids.map((id) => ({
    id,
    mode: "preorder",
    eta,
    plan: String(+id + 100),
  })),
});
const anchor = (card) => card.shadowRoot.querySelector("a");
let sequence = 0;

async function fixture(t, { observe = false } = {}) {
  const { window } = new JSDOM(
    '<html lang="en"><head><base href="https://outside.example.test/" target="_blank"></head><body><main></main></body></html>',
    { url: origin + "/collections/all", pretendToBeVisual: true },
  );
  const { document, customElements, HTMLElement, location } = window;
  t.after(() => window.close());
  window.Shopify = { routes: { root: "/fr-ca/" } };
  const observed = new Set();
  const state = {
    requests: [],
    product,
    badge,
    options,
    observed,
    window,
    document,
  };
  if (observe)
    window.IntersectionObserver = class {
      constructor(callback) {
        state.visibility = (isIntersecting) =>
          callback([...observed].map((target) => ({ target, isIntersecting })));
      }
      observe(el) {
        observed.add(el);
      }
      unobserve(el) {
        observed.delete(el);
      }
    };
  for (const [key, value] of Object.entries({
    window,
    document,
    customElements,
    HTMLElement,
    location,
  })) {
    const original = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() =>
      original
        ? Object.defineProperty(globalThis, key, original)
        : Reflect.deleteProperty(globalThis, key),
    );
  }
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { pathname, origin: source, search } = new URL(url);
    const body = init.body && JSON.parse(init.body);
    state.requests.push({ source, pathname, search, body, init });
    const response =
      pathname === "/apps/stock-options/badges"
        ? await state.badge(body.products)
        : pathname === "/apps/stock-options/cart"
          ? await state.options(body.variants)
          : pathname === "/fr-ca/products/qa-duo.js"
            ? await state.product()
            : undefined;
    return response instanceof Response ? response : Response.json(response);
  });
  await import("./storefront-sdk/card.js?case=" + ++sequence);
  const main = document.querySelector("main");
  state.add = (attrs = {}, parent = main) => {
    const card = document.createElement(tag);
    for (const [key, value] of Object.entries({ ...fields, ...attrs }))
      card.setAttribute(key, value);
    parent.append(card);
    return card;
  };
  return state;
}

test("custom card verifies product, variant, plan and coverage. Only a localized product link is interactive", async (t) => {
  const state = await fixture(t);
  const { document, add, requests } = state;
  const form = document.createElement("form");
  form.innerHTML =
    '<input name="id" value="12"><button type="submit">Buy</button>';
  document.body.append(form);
  const original = form.innerHTML;
  state.product = () => ({ ...product(), title: "<img src=x> & QA" });
  const card = add();
  await flush();
  const link = anchor(card);
  assert.equal(link.href, origin + "/fr-ca/products/qa-duo?variant=12");
  assert.equal(link.target, "_self");
  assert.equal(link.lang, "en");
  assert.match(link.textContent, /Preorder for selected variants/);
  assert.match(link.textContent, /<img src=x> & QA · Amber/);
  assert.match(
    link.textContent,
    /Pay in full today. Estimated ship date April 6, 2099/,
  );
  assert.match(link.textContent, /Review this option/);
  assert.doesNotMatch(
    link.textContent,
    /stock|guarantee|reserved|remaining|limited|buy now/i,
  );
  assert.equal(link.querySelector("time").dateTime, eta);
  assert.equal(
    card.shadowRoot.querySelector("img,button,form,input,script"),
    null,
  );
  assert.equal(card.shadowRoot.querySelectorAll("a").length, 1);
  assert.equal(form.innerHTML, original);
  assert.deepEqual(
    requests.map((r) => [r.init.method ?? "GET", r.pathname, r.body]),
    [
      ["POST", "/apps/stock-options/badges", { version: 2, products: ["11"] }],
      ["POST", "/apps/stock-options/cart", { version: 2, variants: ["12"] }],
      ["GET", "/fr-ca/products/qa-duo.js", undefined],
    ],
  );
  for (const { init, source, search } of requests) {
    assert.equal(source, origin);
    assert.equal(search, "");
    assert.equal(init.mode, "same-origin");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.referrerPolicy, "no-referrer");
    assert.equal(init.cache, "no-store");
  }
});

test("language changes and variant swaps clear synchronously and format a calendar date with fallback", async (t) => {
  const state = await fixture(t);
  state.document.documentElement.lang = "fr-CA";
  state.badge = () => {
    const b = badge();
    b.badges[0].partial = false;
    return b;
  };
  const card = state.add();
  await flush();
  assert.equal(anchor(card).lang, "fr");
  assert.match(
    anchor(card).textContent,
    /PrécommandeQA Duo · AmberPaiement intégral aujourd’hui. Expédition prévue le 6 avril 2099/,
  );
  card.setAttribute("lang", "ES-mx");
  card.setAttribute("variant-id", "13");
  assert.equal(anchor(card), null);
  await flush();
  assert.equal(anchor(card).lang, "es");
  assert.match(
    anchor(card).textContent,
    /TealPago completo hoy. Envío previsto para el 6 de abril de 2099/,
  );
  assert.match(anchor(card).href, /\?variant=13$/);
  card.lang = "constructor";
  await flush();
  assert.equal(anchor(card).lang, "en");
  state.product = () => ({
    ...product(),
    variants: [{ ...variant(13), title: "Default Title" }],
  });
  assert.ok(await card.refresh());
  assert.equal(anchor(card).querySelector("bdi").textContent, "QA Duo");
});

test("cart guard rejects mismatched plans, changed dispatch dates and one-sided attributes", async (t) => {
  const state = await fixture(t);
  const card = state.add({ "plan-id": "112", "ship-date": eta });
  assert.ok(await card.refresh());
  card.setAttribute("plan-id", "113");
  assert.equal(anchor(card), null);
  assert.equal(await card.refresh(), false);
  card.setAttribute("plan-id", "112");
  card.setAttribute("ship-date", "2099-04-07");
  assert.equal(await card.refresh(), false);
  card.removeAttribute("plan-id");
  assert.equal(await card.refresh(), false);
  card.removeAttribute("ship-date");
  card.setAttribute("plan-id", "112");
  assert.equal(await card.refresh(), false);
  assert.equal(anchor(card), null);
  assert.equal(state.requests.filter((r) => !r.body).length, 1);
});

test("malformed input, hostile locale paths, hidden cards and nested controls never fetch", async (t) => {
  const state = await fixture(t);
  for (const attrs of [
    { "product-id": "0" },
    { "variant-id": "12e2" },
    { "variant-id": "12&qty=1" },
    { "plan-id": "112", "ship-date": "tomorrow" },
    { handle: "../cart" },
    { handle: "//outside.test" },
    { handle: "%2Fcheckout" },
    { handle: "qa?variant=1" },
    { hidden: "" },
  ]) {
    const card = state.add(attrs);
    assert.equal(await card.refresh(), false);
  }
  for (const root of [
    "//outside.example.test/",
    "/../",
    "/check/out/",
    "/fr?",
    "/fr/\\",
  ]) {
    state.window.Shopify.routes.root = root;
    assert.equal(await state.add().refresh(), false);
  }
  state.window.Shopify.routes.root = "/fr-ca/";
  for (const tag of ["a", "button"]) {
    const parent = state.document.createElement(tag);
    state.document.body.append(parent);
    assert.equal(await state.add({}, parent).refresh(), false);
  }
  assert.deepEqual(state.requests, []);
});

test("invalid, unavailable or unrelated variants and malformed proxy/product replies suppress the entire offer", async (t) => {
  const state = await fixture(t);
  const card = state.add();
  assert.ok(await card.refresh());
  for (const invalid of [
    { id: 42 },
    { handle: "other" },
    { variants: [] },
    { variants: [variant(13)] },
    { variants: [variant(12), variant(12)] },
    { variants: [{ ...variant(12), available: false }] },
    {
      variants: [
        {
          ...variant(12),
          selling_plan_allocations: [{ selling_plan_id: 113 }],
        },
      ],
    },
    { variants: [{ ...variant(12), selling_plan_allocations: null }] },
    {
      variants: [
        {
          ...variant(12),
          selling_plan_allocations: [
            { selling_plan_id: 112 },
            { selling_plan_id: 112 },
          ],
        },
      ],
    },
    { title: " " },
    { title: [] },
  ]) {
    state.product = () => ({ ...product(), ...invalid });
    assert.equal(await card.refresh(), false);
    assert.equal(anchor(card), null);
  }
  for (const invalid of [
    () => new Response("bad"),
    () => new Response("<html>", { status: 502 }),
    () => {
      throw Error("offline");
    },
  ]) {
    state.product = invalid;
    assert.equal(await card.refresh(), false);
  }
  state.product = product;
  state.requests = [];
  for (const response of [
    { serverNow, badges: [] },
    {
      serverNow,
      badges: [{ product: "99", partial: false, ends: serverNow + 60 }],
    },
    {
      serverNow,
      badges: [{ product: "11", partial: false, ends: serverNow - 1 }],
    },
  ]) {
    state.badge = () => response;
    assert.equal(await card.refresh(), false);
  }
  state.badge = badge;
  for (const mode of [
    "alert",
    "blocked",
    "native",
    "unmanaged",
    "unrecognized",
  ]) {
    state.options = () => ({ serverNow, variants: [{ id: "12", mode }] });
    assert.equal(await card.refresh(), false);
  }
  assert.equal(
    state.requests.some((r) => !r.body),
    false,
  );
  assert.equal(anchor(card), null);
});

test("only visible products are checked, batched across variants and split at 25 cards", async (t) => {
  const state = await fixture(t, { observe: true });
  const cards = Array.from({ length: 26 }, (_, i) =>
    state.add({ "variant-id": String(12 + (i % 2)) }),
  );
  await flush();
  assert.equal(state.requests.length, 0);
  state.visibility(true);
  await flush();
  assert.deepEqual(
    state.requests.filter((r) => r.body?.variants).map((r) => r.body.variants),
    [["12", "13"], ["13"]],
  );
  assert.equal(state.requests.filter((r) => !r.body).length, 2);
  assert.ok(cards.every(anchor));
  state.visibility(false);
  assert.ok(cards.every((c) => !anchor(c)));
  cards.forEach((c) => c.remove());
  assert.equal(state.observed.size, 0);
});

test("late results cannot undo a variant change, disconnection, visibility loss or pagehide", async (t) => {
  const state = await fixture(t);
  const card = state.add();
  await flush();
  for (const change of [
    () => card.setAttribute("variant-id", "13"),
    () => card.remove(),
    () => {
      Object.defineProperty(state.document, "hidden", {
        configurable: true,
        value: true,
      });
      state.document.dispatchEvent(new state.window.Event("visibilitychange"));
    },
    () => state.window.dispatchEvent(new state.window.Event("pagehide")),
  ]) {
    const pending = Promise.withResolvers();
    state.product = () => pending.promise;
    const old = card.refresh();
    await flush();
    state.product = product;
    change();
    assert.equal(anchor(card), null);
    pending.resolve(product());
    assert.equal(await old, false);
    await flush();
    if (!card.isConnected) state.document.body.append(card);
    else if (state.document.hidden) {
      delete state.document.hidden;
      state.document.dispatchEvent(new state.window.Event("visibilitychange"));
    } else if (!anchor(card))
      state.window.dispatchEvent(
        new state.window.PageTransitionEvent("pageshow", { persisted: true }),
      );
    await flush();
    assert.match(anchor(card).textContent, /Teal/);
  }
});

test("the earliest server deadline wins even while a different response is pending", async (t) => {
  const state = await fixture(t);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  state.badge = () => ({
    serverNow,
    badges: [{ product: "11", partial: false, ends: serverNow + 5000 }],
  });
  const card = state.add();
  const pending = Promise.withResolvers();
  state.options = () => pending.promise;
  const result = card.refresh();
  await flush();
  elapsed = 4000;
  pending.resolve(options(["12"]));
  assert.ok(await result);
  t.mock.timers.tick(999);
  assert.ok(anchor(card));
  t.mock.timers.tick(1);
  assert.equal(anchor(card), null);
  state.options = (ids) => ({
    serverNow,
    variants: [{ ...options(ids).variants[0], ends: serverNow + 500 }],
  });
  state.product = () => {
    elapsed += 501;
    return product();
  };
  assert.equal(await card.refresh(), false);
  assert.equal(anchor(card), null);
});

test("active terms renew without dropping keyboard focus, expire during a stalled renewal and stay cleared", async (t) => {
  const state = await fixture(t);
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const card = state.add();
  await flush();
  const link = anchor(card);
  link.focus();
  elapsed += 20000;
  t.mock.timers.tick(20000);
  await flush();
  assert.equal(anchor(card), link);
  assert.equal(card.shadowRoot.activeElement, link);
  const pending = Promise.withResolvers();
  state.product = () => pending.promise;
  elapsed += 20000;
  t.mock.timers.tick(20000);
  await flush();
  elapsed += 10000;
  t.mock.timers.tick(10000);
  assert.equal(anchor(card), null);
  pending.resolve(product());
  await flush();
  assert.equal(anchor(card), null);
});

if (process.env.PS_THEME_RENDER === "1") {
  test("documented Liquid snippets bind the selected variant and omit cart lines without both matching markers", () => {
    const root = execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
    }).trim();
    const { Liquid } = createRequire(
      join(root, "@shopify", "theme", "package.json"),
    )("liquidjs");
    const engine = new Liquid();
    const doc = readFileSync("storefront-sdk/card.md", "utf8");
    const [productTemplate, cartTemplate] = [
      ...doc.matchAll(/\x60{3}liquid\n([\s\S]*?)\n\x60{3}/g),
    ].map((m) => m[1]);
    const selected = variant(13);
    const item = {
      product: { ...product(), selected_or_first_available_variant: selected },
      variant: selected,
      selling_plan_allocation: { selling_plan: { id: 113 } },
      properties: { _preorder_plan: "113", "Expected shipment": eta },
    };
    const render = (template) =>
      JSDOM.fragment(
        engine.parseAndRenderSync(template, {
          item,
          product: item.product,
          request: { locale: { iso_code: "es-MX" } },
        }),
      ).querySelector(tag);
    for (const template of [productTemplate, cartTemplate]) {
      const el = render(template);
      assert.equal(el.lang, "es-MX");
      assert.equal(el.getAttribute("variant-id"), "13");
      assert.equal(el.getAttribute("product-id"), "11");
      assert.equal(el.getAttribute("handle"), "qa-duo");
    }
    assert.equal(render(cartTemplate).getAttribute("plan-id"), "113");
    assert.equal(render(cartTemplate).getAttribute("ship-date"), eta);
    item.properties._preorder_plan = "112";
    assert.equal(render(cartTemplate), null);
    item.properties._preorder_plan = "113";
    delete item.properties["Expected shipment"];
    assert.equal(render(cartTemplate), null);
    item.properties = {};
    delete item.selling_plan_allocation;
    assert.equal(render(cartTemplate), null);
    delete item.product.selected_or_first_available_variant;
    assert.equal(render(productTemplate), null);
  });
}
