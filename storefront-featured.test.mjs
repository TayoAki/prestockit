import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { JSDOM } from "jsdom";

const read = (path) => readFileSync("extensions/preorder/" + path, "utf8");
const [liquid, raw] = read("blocks/featured-badge.liquid").split(
  "{% schema %}",
);
const schema = JSON.parse(raw.split("{% endschema %}")[0]);
const words = (locale) =>
  JSON.parse(read("locales/" + locale + ".json")).preorder;
const labels = ["en.default", "fr", "es"];
const next = () => new Promise((resolve) => setImmediate(resolve));
const settings = (id) => schema.settings.find((s) => s.id === id);

test("PS-06-18 featured badges share the real cards script, opt in on the home page and never expose a quick-add control", () => {
  assert.equal(schema.target, "section");
  assert.deepEqual(schema.enabled_on, { templates: ["index"] });
  assert.equal(schema.javascript, "cards.js");
  assert.equal(schema.stylesheet, "cards.css");
  assert.equal(settings("enabled").default, false);
  assert.equal(settings("product").type, "product");
  assert.equal(settings("product").autofill, true);
  assert.doesNotMatch(
    liquid,
    /data-redirect|<form|<button|<stock-options|cart\/add/,
  );
  for (const locale of labels)
    assert.ok(
      words(locale).featured && words(locale).badge && words(locale).partial,
    );
});

if (process.env.PS_THEME_RENDER === "1") {
  const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  const { Liquid } = createRequire(
    join(root, "@shopify", "theme", "package.json"),
  )("liquidjs");
  test("PS-06-18 the featured product resource must resolve, match a parent product and preserve the localized Shopify URL", () => {
    for (const locale of labels) {
      const engine = new Liquid();
      engine.registerFilter("t", (key) => words(locale)[key.split(".")[1]]);
      const product = {
        id: "101",
        title: "Hat & <img src=x>",
        url: "/fr-ca/products/hat?x=1&y=2",
      };
      const render = (opts = {}) =>
        engine
          .parseAndRenderSync(liquid, {
            template: { name: "index" },
            section: { settings: { product } },
            block: {
              settings: {
                enabled: true,
                product,
                proxy: settings("proxy").default,
              },
            },
            ...opts,
          })
          .trim();
      const html = render();
      const anchor = JSDOM.fragment(html).querySelector("a[data-psi-featured]");
      assert.equal(anchor.getAttribute("href"), product.url);
      assert.equal(
        anchor.querySelector("prestockit-cards").dataset.url,
        product.url,
      );
      assert.equal(anchor.querySelector("prestockit-cards").hidden, true);
      assert.equal(
        anchor.querySelector("prestockit-cards").dataset.full,
        words(locale).badge,
      );
      assert.equal(
        anchor.querySelector("prestockit-cards").dataset.partial,
        words(locale).partial,
      );
      assert.ok(anchor.textContent.includes(words(locale).featured));
      assert.ok(anchor.textContent.includes(product.title));
      assert.equal(anchor.querySelector("img"), null);
      assert.equal(render({ template: { name: "product" } }), "");
      assert.equal(
        render({ block: { settings: { product, enabled: false } } }),
        "",
      );
      assert.equal(render({ block: { settings: { enabled: true } } }), "");
      assert.equal(
        render({ section: { settings: { product: { id: "500" } } } }),
        "",
      );
      assert.equal(render({ section: { settings: {} } }), html);
      assert.match(
        render({
          section: { settings: { product: { id: "500" } } },
          request: { design_mode: true },
        }),
        /same product/,
      );
    }
  });
}

function link(id) {
  const url = "/fr-ca/products/item-" + id;
  return (
    liquid
      .slice(liquid.indexOf("<a data-psi-featured"), liquid.indexOf("</a>") + 4)
      .replaceAll("{{ item.url | escape }}", url)
      .replace("{{ item.id }}", id)
      .replace("{{ item.title | escape }}", "Product " + id)
      .replace("{{ block.settings.proxy | escape }}", settings("proxy").default)
      // "Apply market rules" is off: the proxy path has no market suffix.
      .replace(/{% if block\.settings\.market_rules %}.*?{% endif %}/, "")
      .replace("{{ block.shopify_attributes }}", "")
      .replace(
        /{{ 'preorder\.(\w+)' \| t \| escape }}/g,
        (_, key) => words("fr")[key],
      )
  );
}
async function mount(t, markup, reply) {
  const w = new JSDOM(
    '<form action="/cart/add"><button type="submit">Native purchase</button></form>' +
      markup,
    {
      url: "https://shop.example.test/fr-ca",
      pretendToBeVisual: true,
      runScripts: "outside-only",
    },
  ).window;
  const doc = w.document;
  const calls = [];
  let observer;
  const cards = new Set();
  w.IntersectionObserver = class {
    constructor(fn) {
      observer = this;
      this.notify = fn;
    }
    observe(el) {
      cards.add(el);
    }
    disconnect() {
      cards.clear();
    }
  };
  w.fetch = async (path, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ path, opts, body });
    return reply(body.products);
  };
  const show = async () => {
    observer.notify(
      [...cards].map((target) => ({ isIntersecting: true, target })),
      observer,
    );
    await next();
  };
  t.after(() => {
    doc.querySelectorAll("prestockit-cards").forEach((n) => n.remove());
    w.close();
  });
  w.eval(read("assets/cards.js"));
  await new Promise((resolve) => setTimeout(resolve, 100));
  return { w, doc, cards, calls, show };
}
const badges = (products) =>
  Response.json({
    serverNow: 1000,
    badges: products.map((product) => ({
      product,
      partial: product === "1",
      ends: 100000,
    })),
  });
test("PS-06-18 visible home sections share a lookup and use product-level partial wording without touching the native form", async (t) => {
  const h = await mount(t, link("1") + link("2") + link("2"), badges);
  assert.equal(h.calls.length, 0);
  assert.equal(h.cards.size, 3);
  await h.show();
  assert.equal(h.calls.length, 1);
  const [{ path, opts, body }] = h.calls;
  assert.equal(path, settings("proxy").default + "/badges");
  assert.deepEqual(body, { version: 2, products: ["1", "2"] });
  assert.equal(opts.mode, "same-origin");
  assert.equal(opts.referrerPolicy, "no-referrer");
  assert.deepEqual(
    [...h.doc.querySelectorAll("prestockit-cards:not([hidden])")].map(
      (n) => n.textContent,
    ),
    [words("fr").partial, words("fr").badge, words("fr").badge],
  );
  assert.equal(
    h.doc
      .querySelector("form")
      .dispatchEvent(
        new h.w.Event("submit", { cancelable: true, bubbles: true }),
      ),
    true,
  );
  assert.equal(
    h.doc.querySelector("a").getAttribute("href"),
    "/fr-ca/products/item-1",
  );
  h.doc.querySelector("a").href = "/fr-ca/products/other";
  await next();
  assert.ok(h.doc.querySelector("prestockit-cards").hidden);
});
test("PS-06-18 external or mismatched product links never request a badge. Missing results stay neutral.", async (t) => {
  const html =
    link("1").replace('href="/', 'href="https://elsewhere.test/') +
    link("2").replace(
      'href="/fr-ca/products/item-2"',
      'href="/fr-ca/products/different"',
    ) +
    link("3");
  const h = await mount(t, html, () => badges([]));
  await h.show();
  assert.deepEqual(
    h.calls.map((c) => c.body.products),
    [["3"]],
  );
  assert.equal(h.doc.querySelector("prestockit-cards:not([hidden])"), null);
  assert.equal(h.doc.querySelectorAll("a").length, 3);
});
test("PS-06-18 editing the featured product aborts the old check and cannot replay its badge", async (t) => {
  let release;
  const h = await mount(t, link("1"), (ids) =>
    ids[0] === "1"
      ? new Promise((resolve) => (release = resolve))
      : badges(ids),
  );
  await h.show();
  h.doc.querySelector("a").outerHTML = link("2");
  assert.ok(h.calls[0].opts.signal.aborted);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await h.show();
  release(badges(["1"]));
  await next();
  assert.equal(
    h.doc.querySelector("prestockit-cards").textContent,
    words("fr").badge,
  );
  assert.equal(h.doc.querySelector("a").pathname, "/fr-ca/products/item-2");
});
