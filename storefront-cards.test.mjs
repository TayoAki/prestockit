import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import {
  budget,
  checkBudget,
  eager,
} from "./extensions/storefront-source/budget.mjs";
import { JSDOM } from "jsdom";

const read = (file) =>
  readFileSync(new URL("extensions/preorder/" + file, import.meta.url), "utf8");
const code = read("assets/cards.js"),
  liquid = read("blocks/collection-badge.liquid");
const words = (locale) =>
  JSON.parse(read("locales/" + locale + ".json")).preorder;
const next = () => new Promise((resolve) => setImmediate(resolve));
const serverNow = 2000000000000;
function owner(mode, locale = "en.default", proxy = "/apps/stock-options") {
  return (
    liquid
      .slice(
        liquid.indexOf("<prestockit-cards"),
        liquid.indexOf("</prestockit-cards>") + 19,
      )
      .replace("{{ block.settings.layout | escape }}", mode)
      .replace("{{ collection.id | default: 'all' }}", "930")
      .replace("{{ block.settings.proxy | escape }}", proxy)
      // "Apply market rules" is off: the proxy path has no market suffix.
      .replace(/{% if block\.settings\.market_rules %}.*?{% endif %}/, "")
      .replace("{{ 'preorder.badge' | t | escape }}", words(locale).badge)
      .replace("{{ 'preorder.partial' | t | escape }}", words(locale).partial)
      .replace("{{ block.shopify_attributes }}", "")
  );
}
function dawn(id) {
  return (
    '<li class="grid__item"><div class="card__information"><h3 class="card__heading"><a href="/fr-ca/products/tee-' +
    id +
    '" id="CardLink-collection-1-' +
    id +
    '">Tee</a></h3></div><form action="/cart/add"><button type="submit">Quick add</button></form></li>'
  );
}
function horizon(id) {
  return (
    '<product-card data-product-id="' +
    id +
    '"><a class="product-card__link" href="/products/tee-' +
    id +
    '">Tee</a><div class="product-card__content">' +
    owner("horizon", "es") +
    "</div></product-card>"
  );
}
const grid = (rows) =>
  '<ul id="product-grid" class="product-grid" data-id="collection-1">' +
  rows +
  "</ul>";
const collection = (rows, marker = owner("dawn")) =>
  marker + '<div id="ProductGridContainer">' + grid(rows) + "</div>";
const reply = (products, delay = 90000) =>
  Response.json({
    serverNow,
    badges: products.map((product) => ({
      product,
      partial: product === "1",
      ends: serverNow + delay,
    })),
  });

async function mount(t, markup, respond = reply) {
  const { window: w } = new JSDOM("<main>" + markup + "</main>", {
    pretendToBeVisual: true,
    url: "https://store.example.test/collections/shoes",
    runScripts: "outside-only",
  });
  await next();
  const calls = [],
    timers = new Map();
  const cards = new Set();
  let observer,
    id = 0,
    clock = 0;
  w.IntersectionObserver = class {
    constructor(fn) {
      observer = this;
      this.notify = fn;
    }
    observe(card) {
      cards.add(card);
    }
    disconnect() {
      cards.clear();
    }
  };
  w.fetch = async (path, options) => {
    const body = JSON.parse(options.body);
    calls.push({ path, body, options });
    return respond(body.products);
  };
  Object.defineProperty(w.performance, "now", { value: () => clock });
  w.setTimeout = (fn, delay) => {
    timers.set(++id, { fn, due: clock + delay });
    return id;
  };
  w.clearTimeout = (key) => timers.delete(key);
  async function advance(ms) {
    await next();
    clock += ms;
    for (const [key, task] of [...timers]) {
      if (task.due <= clock && timers.delete(key)) task.fn();
    }
    await next();
  }
  async function show(visible = [...cards]) {
    observer?.notify(
      [...cards].map((target) => ({
        target,
        isIntersecting: visible.includes(target),
      })),
      observer,
    );
    await next();
  }
  w.eval(code);
  t.after(() => w.close());
  await advance(80);
  const labels = () =>
    [...w.document.querySelectorAll("[data-prestockit-card],prestockit-cards")]
      .filter((n) => !n.hidden)
      .map((n) => n.textContent);
  return { w, doc: w.document, labels, cards, calls, show, advance, timers };
}

test("PS-06-18 collection badges opt in by layout, support three languages and share Shopify's compressed asset budget", () => {
  const schema = JSON.parse(
    liquid.split("{% schema %}")[1].split("{% endschema %}")[0],
  );
  assert.deepEqual(schema.enabled_on, { templates: ["collection"] });
  assert.equal(schema.settings.find((s) => s.id === "layout").default, "off");
  assert.match(liquid, /block.settings.layout != 'off'/);
  for (const locale of ["en.default", "es", "fr"]) {
    const { badge, partial } = words(locale);
    assert.ok(badge && partial && partial !== badge);
  }
  // Per-asset budgets and the documented totals live in
  // extensions/storefront-source/budget.mjs.
  assert.ok(Buffer.byteLength(code) <= budget.cards.raw);
  assert.ok(gzipSync(code).length <= budget.cards.gzip);
  checkBudget(
    Object.fromEntries(
      eager.map((name) => [name, read("assets/" + name + ".js")]),
    ),
  );
});

test("PS-06-18 Dawn uses visible IDs, preserves links and quick-add, distinguishes mixed eligibility and clears on cutoff", async (t) => {
  const f = await mount(t, collection(dawn(1) + dawn(2) + dawn(3)), (ids) =>
    reply(ids, 2000),
  );
  assert.equal(f.calls.length, 0);
  await f.show([...f.cards].slice(0, 2));
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].path, "/apps/stock-options/badges");
  assert.deepEqual(f.calls[0].body, { version: 2, products: ["1", "2"] });
  assert.equal(f.calls[0].options.redirect, "error");
  assert.equal(f.calls[0].options.mode, "same-origin");
  assert.equal(f.calls[0].options.referrerPolicy, "no-referrer");
  assert.deepEqual(f.labels(), [
    words("en.default").partial,
    words("en.default").badge,
  ]);
  assert.equal(f.doc.querySelector("button").disabled, false);
  assert.equal(
    f.doc.querySelector("a").getAttribute("href"),
    "/fr-ca/products/tee-1",
  );
  assert.equal(f.doc.querySelector("form [data-prestockit-card]"), null);
  await f.advance(2001);
  assert.deepEqual(f.labels(), []);
  await f.advance(28000);
  assert.equal(f.calls.length, 2);
  f.doc.querySelector("prestockit-cards").remove();
  assert.equal(f.doc.querySelectorAll("[data-prestockit-card]").length, 0);
  assert.equal(f.timers.size, 0);
});

test("PS-06-18 a collection filter rerender discards stale responses, handles empty results and respects pagination", async (t) => {
  let release,
    first = true;
  const f = await mount(t, collection(dawn(1)), (ids) => {
    if (first) {
      first = false;
      return new Promise((resolve) => (release = resolve));
    }
    return reply(ids);
  });
  await f.show();
  const root = f.doc.querySelector("#ProductGridContainer");
  root.innerHTML = '<div id="product-grid">Empty</div>';
  await f.advance(80);
  assert.equal(f.calls[0].options.signal.aborted, true);
  root.innerHTML = grid(dawn(2));
  await f.advance(80);
  await f.show();
  release(reply(["1"]));
  await next();
  assert.deepEqual(f.labels(), [words("en.default").badge]);
  assert.equal(f.calls.length, 2);
  f.doc
    .querySelector("a")
    .setAttribute("href", "https://other.example.test/products/not-this-shop");
  await f.advance(80);
  await f.show();
  assert.deepEqual(f.labels(), []);
  assert.equal(f.calls.length, 2);
});

test("PS-06-18 native Horizon cards batch unique IDs in pages of at most 25 and remove offscreen labels", async (t) => {
  const f = await mount(
    t,
    Array.from({ length: 26 }, (_, i) => horizon(i + 1)).join("") + horizon(1),
  );
  await f.show();
  assert.deepEqual(
    f.calls.map((x) => x.body.products.length),
    [25, 1],
  );
  assert.equal(f.labels().length, 27);
  assert.equal(f.labels()[0], words("es").partial);
  await f.show([]);
  assert.deepEqual(f.labels(), []);
  await f.show();
  assert.equal(f.calls.length, 2);
  Object.defineProperty(f.doc, "hidden", { value: true });
  f.doc.dispatchEvent(new f.w.Event("visibilitychange"));
  assert.deepEqual(f.labels(), []);
  assert.equal(f.timers.size, 0);
});

test("PS-06-18 disabled, duplicate and unknown card templates or external proxy paths make zero lookups", async (t) => {
  for (const root of [
    collection(dawn(1), ""),
    collection(dawn(1), owner("dawn") + owner("dawn")),
    collection(dawn(1).replace("CardLink-", "Unsupported-")),
    collection(dawn(1), owner("dawn", "en.default", "//external.example.test")),
    horizon(1).replace("product-card__link", "other"),
    collection(dawn(1), owner("off")),
  ]) {
    const f = await mount(t, root);
    await f.show();
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.labels(), []);
  }
});

test("PS-06-18 malformed, expired, unrequested and unavailable responses never paint a badge", async (t) => {
  for (const response of [
    { product: "1", partial: 0, ends: serverNow + 100 },
    { product: "1", partial: true, ends: serverNow },
    { product: "9", partial: false, ends: serverNow + 6000 },
    null,
  ]) {
    const f = await mount(t, collection(dawn(1)), () =>
      response
        ? Response.json({ serverNow, badges: [response] })
        : new Response("", { status: 503 }),
    );
    await f.show();
    assert.deepEqual(f.labels(), []);
    assert.equal(f.calls.length, 1);
    await f.show();
    assert.equal(f.calls.length, 1);
  }
});

test("PS-06-18 legacy Dawn all-products grid maps only the same-origin displayed handles supplied by Liquid", async (t) => {
  const legacy = (path, klass = "card__text") =>
    '<li class="grid__item"><div class="card-wrapper"><h3 class="' +
    klass +
    '"><a class="full-unstyled-link" href="' +
    path +
    '">Item</a></h3></div></li>';
  const marker = owner("dawn")
    .replace('data-collection="930"', 'data-collection="all"')
    .replace("{{ legacy_cards | escape }}", "amber=11&amp;blue=12");
  const f = await mount(
    t,
    collection(
      legacy("/fr/products/amber?variant=21") +
        legacy("/products/blue", "card-information__text") +
        legacy("/products/unmatched") +
        legacy("https://external.example.org/products/blue") +
        legacy("/products/amber", "irrelevant"),
      marker,
    ),
  );
  await f.show();
  assert.deepEqual(
    f.calls.map((row) => row.body),
    [{ version: 2, products: ["11", "12"] }],
  );
  assert.equal(f.labels().length, 2);
  assert.equal(f.doc.querySelectorAll("a").length, 5);
});
