// Optional contract test. Supply the path to our freshly built, configured
// POS extension. The Shopify runtime and network are local fixtures. Only
// run trusted bundles produced by Shopify CLI from this checkout.
// node tools/verify-pos-bundle.mjs <bundle-root>/extensions/prestockit-pos
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { JSDOM } from "jsdom";
const extension = resolve(process.argv[2] ?? "extensions/prestockit-pos");
const src = readFileSync(resolve(extension, "dist/prestockit-pos.js"), "utf8");
const origin = /export const backend = "(https:\/\/[a-z0-9.-]+)";/.exec(
  readFileSync(resolve(extension, "src/config.js"), "utf8"),
)?.[1];
assert.ok(
  origin && src.includes(origin) && !src.includes("REPLACE_ME_APP_HOST"),
  "Bundle must contain its configured app URL",
);

const delay = (wait = 15) => new Promise((r) => setTimeout(r, wait));
async function run(target, t) {
  const { window } = new JSDOM("<body></body>", {
    url: "https://extensions.shopifycdn.com",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  t.after(() => window.close());
  const doc = window.document;
  for (const name of ["s-email-field", "s-search-field", "s-switch"])
    window.customElements.define(
      name,
      class extends window.HTMLElement {
        value = "";
        checked = false;
      },
    );
  const targets = {},
    searches = [],
    requests = [],
    messages = [];
  let opened = 0,
    delayed;
  const variants = Array.from({ length: 25 }, (_, n) => ({
    id: n + 1,
    displayName: "Size " + (n + 1),
  }));
  window.shopify = {
    extend: (k, f) => (targets[k] = f),
    i18n: { translate: (key) => key },
    locale: { current: { value: "en" } },
    product: { variantId: 25 },
    productSearch: {
      searchProducts: async (opts) => {
        searches.push(opts);
        if (opts.queryString === "old")
          return new Promise((r) => (delayed = r));
        return {
          items: [
            {
              title: "Sizes",
              variants: opts.afterCursor
                ? [{ id: 26, displayName: "Size 26" }]
                : variants,
            },
          ],
          hasNextPage: !opts.afterCursor,
          lastCursor: "page2",
        };
      },
    },
    session: { getSessionToken: async () => "local-fixture" },
    toast: { show: (x) => messages.push(x) },
    action: { presentModal: () => opened++ },
  };
  window.fetch = async (url, opts) => {
    requests.push({ url, opts, body: JSON.parse(opts.body) });
    return url.endsWith("/offer")
      ? Response.json({ state: "waitlist", mail: true, title: "Size 25" })
      : Response.json({ accepted: true, confirm: true }, { status: 202 });
  };
  window.eval(src);
  assert.equal(Object.keys(targets).length, 4);
  targets[target]();
  const ready = async (selector) => {
    for (let i = 0; i < 100 && !doc.querySelector(selector); i++)
      await delay(20);
    assert.ok(doc.querySelector(selector), selector);
  };
  const button = (name) =>
    [...doc.querySelectorAll("s-button")].find((el) => el.textContent === name);
  async function click(el) {
    assert.ok(el);
    el.click();
    await delay(20);
  }
  async function input(name, val, type = "input") {
    const el = doc.querySelector(name);
    assert.ok(el, name);
    el[type === "change" ? "checked" : "value"] = val;
    el.dispatchEvent(new window.Event(type, { bubbles: true }));
    await delay();
  }
  if (target.includes("menu-item") || target.includes("tile")) {
    await click(doc.querySelector("s-button,s-tile"));
    assert.equal(opened, 1);
  } else {
    if (target.includes("home.modal")) {
      await input("s-search-field", "old");
      await click(button("search.action"));
      await input("s-search-field", "sizes");
      await click(button("search.action"));
      delayed({ items: [], hasNextPage: false });
      await delay();
      assert.ok(button("Size 20"));
      assert.ok(!button("Size 25"));
      await click(button("search.more"));
      assert.ok(button("Size 25"));
      assert.equal(searches.length, 2);
      await click(button("search.more"));
      assert.equal(searches.at(-1).afterCursor, "page2");
      assert.ok(button("Size 26"));
      await click(button("Size 25"));
    }
    await ready("s-email-field");
    assert.equal(requests[0].body.variant, "25");
    await input("s-email-field", "first@example.test");
    await input("s-switch", true, "change");
    await input("s-email-field", "second@example.test");
    await click(button("alert.send"));
    assert.equal(requests.length, 1);
    await input("s-switch", true, "change");
    const send = button("alert.send");
    send.click();
    send.click();
    await delay(40);
    assert.equal(requests.length, 2);
    assert.equal(requests[1].body.email, "second@example.test");
    assert.equal(
      requests[1].opts.headers.Authorization,
      "Bearer local-fixture",
    );
    assert.deepEqual(messages, ["alert.confirm"]);
    assert.ok(
      requests.every((r) => r.url.startsWith(origin + "/f/channels/pos/")),
    );
    assert.equal(doc.querySelector("s-email-field").value, "");
    assert.equal(doc.querySelector("s-switch").checked, false);
  }
}
for (const target of [
  "pos.home.tile.render",
  "pos.product-details.action.menu-item.render",
  "pos.home.modal.render",
  "pos.product-details.action.render",
])
  test("POS bundle renders " + target, (t) => run(target, t));
