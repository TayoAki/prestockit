// The "Cart drawer terms" app embed: the cart payment breakdown inside cart
// drawers, cart notifications and ajax carts. JSDOM with the markup of three
// theme families and one unknown theme. Never run in a real theme: the live
// steps are in docs/verification/cart-drawer.md.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { budget, sizes } from "./extensions/storefront-source/budget.mjs";

const read = (file) => readFileSync("extensions/preorder/" + file, "utf8");
const script = read("assets/terms.js");
const template = read("blocks/cart-drawer-terms.liquid");
const terms = read("blocks/cart-terms.liquid");
const schema = JSON.parse(
  template.split("{% schema %}")[1].split("{% endschema %}")[0],
);
const LANGS = ["fr", "es", "en"];
// The strings of one language, as the Liquid case assigns them.
function words(liquid, lang) {
  const out = {};
  const at = LANGS.indexOf(lang);
  const seen = {};
  for (const [, name, text] of liquid.matchAll(/assign (t_\w+) = '([^']*)'/g)) {
    seen[name] = (seen[name] || 0) + 1;
    if (seen[name] === at + 1) out[name] = text;
  }
  return out;
}
// The embed's element as Liquid prints it: the attribute names come from
// the block, so the script and the block cannot drift apart.
function embed({ lang = "en", settings = {}, ledger = [] } = {}) {
  const text = words(template, lang);
  const set = { savings: true, summary: true, ...settings };
  let attributes = 'data-root="/"';
  for (const [, name, variable] of template.matchAll(
    /data-(\w+)="{{ (t_\w+) \| escape }}"/g,
  ))
    attributes += " data-" + name + '="' + text[variable] + '"';
  for (const [, id, name] of template.matchAll(
    /{%- if block\.settings\.(\w+)(?: != blank)? %} data-(\w+)/g,
  ))
    if (set[id])
      attributes +=
        " data-" + name + (set[id] === true ? "" : '="' + set[id] + '"');
  return (
    "<prestockit-terms hidden " +
    attributes +
    ">" +
    ledger
      .map(
        ([k, p, t, l]) =>
          `<i data-k="${k}" data-p="${p}" data-t="${t}" data-l="${l}"></i>`,
      )
      .join("") +
    "</prestockit-terms>"
  );
}

const plan = (id, eta, extra = "") => ({
  id,
  name: "Preorder · ships " + eta,
  description: extra,
});
const deposit = (date, shipping) =>
  "Deposit today, " +
  (shipping ? "balance at shipping, " : "balance later, ") +
  "balance due " +
  date;
// 2 lamps at 100.00 each, 25% today. Shopify states no deposit amounts in
// this JSON, as its documentation of /cart.js shows.
const lamp = (extra = {}) => ({
  key: "41:aaaa1111",
  variant_id: 41,
  quantity: 2,
  product_title: "Glass lamp",
  title: "Glass lamp - Blue",
  final_line_price: 20000,
  total_discount: 0,
  properties: { _preorder_plan: "900", "Expected shipment": "2099-03-01" },
  selling_plan_allocation: {
    price: 10000,
    compare_at_price: 12000,
    selling_plan: plan(900, "2099-03-01", deposit("2099-02-10")),
  },
  ...extra,
});
const hat = () => ({
  key: "42:bbbb2222",
  variant_id: 42,
  quantity: 1,
  product_title: "Wool hat",
  title: "Wool hat",
  final_line_price: 1500,
  total_discount: 0,
  properties: {},
});
// Paid in full today, with a preorder price.
const chair = () => ({
  key: "43:cccc3333",
  variant_id: 43,
  quantity: 1,
  product_title: "Oak chair",
  title: "Oak chair",
  final_line_price: 9000,
  total_discount: 0,
  properties: { _preorder_plan: "901", "Expected shipment": "2099-04-05" },
  selling_plan_allocation: {
    price: 9000,
    compare_at_price: 10000,
    selling_plan: plan(901, "2099-04-05", "Preorder price, paid in full today"),
  },
});
const LAMP = ["41:aaaa1111", 10000, 2500, 7500];
const wait = (ms = 130) => new Promise((r) => setTimeout(r, ms));

async function mount(t, body, h = {}) {
  h.cart ??= { currency: "USD", items: [] };
  h.calls = [];
  const w = new JSDOM(
    '<html lang="' + (h.lang || "en") + '"><body>' + body + "</body></html>",
    {
      url: "https://store.example.test/products/glass-lamp",
      runScripts: "outside-only",
      pretendToBeVisual: true,
    },
  ).window;
  t.after(() => w.close());
  w.fetch = async (path, options) => {
    h.calls.push(path);
    assert.equal(options.method, undefined);
    assert.equal(options.body, undefined);
    if (h.fail) return new Response(null, { status: 500 });
    if (path === "/cart.js") return Response.json(h.cart);
    if (path === "/cart" && h.page)
      return new Response(h.page(), {
        headers: { "Content-Type": "text/html" },
      });
    return new Response(null, { status: 404 });
  };
  h.prepare?.(w);
  w.eval(script);
  await wait();
  const doc = w.document;
  return Object.assign(h, {
    w,
    doc,
    notes: (from = doc) =>
      [
        ...from.querySelectorAll("prestockit-line-terms:not([data-summary])"),
      ].map((n) => [...n.children].map((c) => c.textContent)),
    summary: (from = doc) =>
      [...from.querySelectorAll("prestockit-line-terms[data-summary]")].map(
        (n) => [...n.children].map((c) => c.textContent),
      ),
    reads: () => h.calls.filter((p) => p === "/cart.js").length,
  });
}

// --- Theme markup -------------------------------------------------------
// Dawn family: a <cart-drawer> whose rows carry an index, not the line key.
const dawnRows = (items) =>
  items
    .map(
      (item, i) =>
        `<tr id="CartDrawer-Item-${i + 1}" class="cart-item" role="row">
          <td class="cart-item__media"><a href="/products/x?variant=${item.variant_id}" class="cart-item__link" tabindex="-1" aria-hidden="true"> </a><img class="cart-item__image"></td>
          <td class="cart-item__details"><a href="/products/x?variant=${item.variant_id}" class="cart-item__name h4 break">${item.product_title}</a><dl></dl></td>
          <td class="cart-item__totals"><span class="price">x</span></td>
          <td class="cart-item__quantity"><quantity-input><input name="updates[]" data-index="${i + 1}" data-quantity-variant-id="${item.variant_id}" value="${item.quantity}"></quantity-input></td>
        </tr>`,
    )
    .join("");
const dawnInner = (items) =>
  `<div id="CartDrawer" class="cart-drawer"><div class="drawer__inner">
    <cart-drawer-items><form action="/cart" id="CartDrawer-Form" class="cart__contents cart-drawer__form" method="post">
      <table class="cart-items" role="table"><tbody role="rowgroup">${dawnRows(items)}</tbody></table>
    </form></cart-drawer-items>
    <div class="drawer__footer"><div class="cart-drawer__footer"><div class="totals">Estimated total</div></div>
      <div class="cart__ctas"><button type="submit" id="CartDrawer-Checkout" class="cart__checkout-button button" name="checkout" form="CartDrawer-Form">Check out</button></div>
    </div></div></div>`;
const dawn = (items) =>
  `<cart-drawer class="drawer active">${dawnInner(items)}</cart-drawer>`;
// Dawn's notification: one product, no key and no index.
const notification = (item) =>
  `<cart-notification><div id="cart-notification" class="cart-notification">
    <div id="cart-notification-product" class="cart-notification-product cart-item">${
      item
        ? `<div class="cart-notification-product__image"></div><div><h3 class="cart-notification-product__name h4">${item.product_title}</h3><dl></dl></div>`
        : ""
    }</div>
    <div class="cart-notification__links"><a href="/cart" id="cart-notification-button">View cart</a>
      <form action="/cart" method="post" id="cart-notification-form"><button class="button" name="checkout">Check out</button></form></div>
  </div></cart-notification>`;
// A theme that prints the line key and replaces the whole drawer each time.
const keyed = (items) =>
  `<aside data-cart-drawer class="is-open"><ul>${items
    .map(
      (item) =>
        `<li data-line-item data-key="${item.key}"><div class="thumb"></div><div class="info"><a href="/products/x">${item.title}</a><a href="/cart/change?id=${encodeURIComponent(item.key)}&quantity=0">Remove</a></div></li>`,
    )
    .join(
      "",
    )}</ul><footer><a class="btn" href="/checkout">Checkout</a></footer></aside>`;
// A theme none of the built-in selectors know.
const custom = (items) =>
  `<section class="bag"><div class="bag-rows">${items
    .map(
      (item) =>
        `<article class="bag-row"><p class="bag-name">${item.product_title}</p><div class="bag-extra"></div></article>`,
    )
    .join(
      "",
    )}</div><div class="bag-foot"><button name="checkout">Pay</button></div></section>`;

const lampWords = [
  "Due today: $50.00",
  "Remaining balance: $150.00 (charged on Feb 10, 2099)",
  "Expected shipment: Mar 1, 2099",
  "Preorder saving: $40.00",
];
const chairWords = [
  "Expected shipment: Apr 5, 2099",
  "Preorder saving: $10.00",
];

test("the embed is opt-in, loads only its own script and escapes everything it prints", () => {
  assert.equal(schema.target, "body");
  assert.ok(schema.name.length <= 25);
  // An app embed is off until the merchant enables it. No schema script:
  // the asset is not one of the eager block scripts.
  assert.equal(schema.javascript, undefined);
  assert.equal(schema.stylesheet, "terms.css");
  assert.match(
    template,
    /<script src="{{ 'terms\.js' \| asset_url \| escape }}" defer><\/script>/,
  );
  assert.equal(template.match(/<script/g).length, 1);
  for (const id of ["lines", "scopes", "slot", "events"]) {
    const setting = schema.settings.find((s) => s.id === id);
    assert.equal(setting.type, "text");
    assert.equal(setting.default, undefined);
  }
  for (const [, output] of template.matchAll(/{{-?\s*([^}]*?)\s*-?}}/g))
    assert.match(output, /\| escape$|^block\.shopify_attributes$/, output);
  // Liquid states the two amounts the cart JSON is not documented to carry.
  for (const field of [
    "item.key",
    "allocation.price",
    "allocation.checkout_charge_amount",
    "allocation.remaining_balance_charge_amount",
  ])
    assert.ok(template.includes(field), field);
  // Three languages, with the wording of the cart page block.
  const assigned = [...template.matchAll(/assign (t_\w+) =/g)].map((m) => m[1]);
  for (const name of new Set(assigned))
    assert.equal(assigned.filter((n) => n === name).length, 3, name);
  for (const lang of LANGS) {
    const here = words(template, lang);
    const there = words(terms, lang);
    for (const name of Object.keys(there))
      assert.equal(here[name], there[name], lang + " " + name);
    assert.ok(here.t_ships);
  }
  // Every attribute the script reads is one the block prints.
  const source = readFileSync("extensions/storefront-source/terms.js", "utf8");
  const printed = new Set(
    [...template.matchAll(/data-([a-z]+)/g)].map((m) => m[1]),
  );
  for (const [, name] of source.matchAll(/\bd\.([a-z]+)\b/g))
    assert.ok(printed.has(name), name);
  // The script only reads: no cart write, no app route, no storage.
  assert.doesNotMatch(
    source,
    /method:|body:|localStorage|sessionStorage|cookie|\/apps\//,
  );
  assert.doesNotMatch(source, /innerHTML\s*=|insertAdjacentHTML/);
});

test("the script has its own budget and stays inside it", () => {
  const size = sizes(script);
  assert.ok(budget.terms);
  assert.ok(size.raw <= budget.terms.raw, "raw " + size.raw);
  assert.ok(size.gzip <= budget.terms.gzip, "gzip " + size.gzip);
  assert.ok(budget.terms.gzip <= 3000 && budget.terms.raw <= 6200);
});

test("Dawn-family cart drawer: terms under each preorder row, a summary above checkout, and both survive a section re-render", async (t) => {
  const cart = { currency: "USD", items: [lamp(), hat(), chair()] };
  let publish;
  const h = await mount(
    t,
    dawn(cart.items) +
      embed({ ledger: [LAMP, ["43:cccc3333", 9000, 9000, 0]] }),
    {
      cart,
      prepare(w) {
        // Dawn's pubsub.js.
        w.subscribe = (name, callback) => {
          assert.equal(name, "cart-update");
          publish = callback;
          return () => (publish = null);
        };
      },
    },
  );
  assert.deepEqual(h.notes(), [lampWords, chairWords]);
  const rows = h.doc.querySelectorAll("tr.cart-item");
  // Inside the details cell, after the theme's own content. The hat row
  // and every other cell are untouched.
  assert.equal(
    rows[0].querySelector(".cart-item__details").lastElementChild.localName,
    "prestockit-line-terms",
  );
  assert.equal(rows[1].querySelector("prestockit-line-terms"), null);
  assert.equal(rows[0].children.length, 4);
  assert.deepEqual(h.summary(), [
    [
      "Preorder payment terms",
      "Due today: $50.00",
      "Remaining balance: $150.00",
      "Preorder saving: $50.00",
      "The balance is charged to the payment method you use at checkout. We email you if the payment fails.",
    ],
  ]);
  const summary = h.doc.querySelector("[data-summary]");
  assert.equal(summary.nextElementSibling.className, "cart__ctas");
  assert.equal(summary.parentElement.className, "drawer__footer");
  // One read, and adding the notes did not start another.
  assert.equal(h.reads(), 1);
  assert.deepEqual(h.calls, ["/cart.js"]);
  await wait(200);
  assert.equal(h.reads(), 1);

  // The buyer changes the lamp to 3. Dawn replaces the drawer's inner
  // markup from the section response and publishes on its bus.
  h.cart = {
    currency: "USD",
    items: [lamp({ quantity: 3, final_line_price: 30000 }), hat(), chair()],
  };
  h.doc.querySelector("cart-drawer").innerHTML = dawnInner(h.cart.items);
  publish({ source: "cart-items" });
  await wait();
  assert.deepEqual(h.notes(), [
    [
      "Due today: $75.00",
      "Remaining balance: $225.00 (charged on Feb 10, 2099)",
      "Expected shipment: Mar 1, 2099",
      "Preorder saving: $60.00",
    ],
    chairWords,
  ]);
  assert.equal(h.summary()[0][1], "Due today: $75.00");
  assert.equal(h.reads(), 2);

  // The lamp is removed: its note and the deposit totals go with it.
  h.cart = { currency: "USD", items: [hat(), chair()] };
  h.doc.querySelector("cart-drawer").innerHTML = dawnInner(h.cart.items);
  await wait();
  assert.deepEqual(h.notes(), [chairWords]);
  assert.deepEqual(h.summary(), [
    ["Preorder payment terms", "Preorder saving: $10.00"],
  ]);
  // Removing the embed removes everything it added and stops listening.
  h.doc.querySelector("prestockit-terms").remove();
  assert.equal(h.doc.querySelector("prestockit-line-terms"), null);
  assert.equal(publish, null);
  h.doc.querySelector("cart-drawer").innerHTML = dawnInner(h.cart.items);
  await wait();
  assert.equal(h.doc.querySelector("prestockit-line-terms"), null);
  assert.equal(h.reads(), 3);
});

test("Dawn cart notification: only the product just added is shown, and it gets its own terms", async (t) => {
  // The page was rendered with a hat in the cart: no selling plan, so the
  // script reads nothing until the cart changes.
  const h = await mount(t, notification() + embed(), {
    cart: { currency: "USD", items: [hat()] },
    page: () => "<html><body>" + embed({ ledger: [LAMP] }) + "</body></html>",
  });
  assert.deepEqual(h.calls, []);
  // Add the lamp: Dawn fills the notification and nothing else tells us
  // which line it shows. Two lamp variants are in the cart afterwards.
  const other = lamp({
    key: "44:dddd4444",
    variant_id: 44,
    quantity: 1,
    final_line_price: 10000,
    selling_plan_allocation: {
      price: 10000,
      compare_at_price: 10000,
      selling_plan: plan(
        902,
        "2099-06-01",
        "Preorder price, paid in full today",
      ),
    },
    properties: { _preorder_plan: "902", "Expected shipment": "2099-06-01" },
  });
  h.cart = { currency: "USD", items: [other, hat()] };
  h.w.dispatchEvent(new h.w.Event("cart:updated"));
  await wait();
  h.cart = { currency: "USD", items: [lamp(), other, hat()] };
  h.doc.querySelector("cart-notification").outerHTML = notification(lamp());
  await wait();
  // The amounts came from the embed's Liquid on a fresh cart page.
  assert.deepEqual(h.calls, ["/cart.js", "/cart.js", "/cart"]);
  assert.deepEqual(h.notes(), [lampWords]);
  const note = h.doc.querySelector("prestockit-line-terms");
  assert.equal(note.previousElementSibling.localName, "dl");
  assert.equal(
    note.parentElement.parentElement.id,
    "cart-notification-product",
  );
  // The summary sits directly above the notification's checkout button.
  assert.equal(
    h.doc.querySelector("[data-summary]").nextElementSibling.name,
    "checkout",
  );
  // A hat is added next: the notification shows a line without terms.
  h.cart = {
    currency: "USD",
    items: [lamp(), other, { ...hat(), quantity: 2 }],
  };
  h.doc.querySelector("cart-notification").outerHTML = notification(hat());
  await wait();
  assert.deepEqual(h.notes(), []);
});

test("a theme that prints line keys and replaces the drawer on every change: no event needed", async (t) => {
  const h = await mount(t, "<main></main>" + embed({ ledger: [LAMP] }), {
    cart: { currency: "USD", items: [lamp()] },
  });
  // No drawer yet: nothing to draw.
  assert.deepEqual(h.notes(), []);
  const open = async (items) => {
    h.cart = { currency: "USD", items };
    h.doc.querySelector("[data-cart-drawer]")?.remove();
    h.doc.querySelector("main").insertAdjacentHTML("afterend", keyed(items));
    await wait();
  };
  await open([hat(), lamp()]);
  assert.deepEqual(h.notes(), [lampWords]);
  // Lines in another order than the cart JSON: the key decides.
  h.doc.querySelector("[data-cart-drawer]").remove();
  h.doc
    .querySelector("main")
    .insertAdjacentHTML("afterend", keyed([chair(), hat(), lamp()]));
  h.cart = { currency: "USD", items: [lamp(), chair(), hat()] };
  await wait();
  const rows = [...h.doc.querySelectorAll("[data-line-item]")];
  assert.deepEqual(
    rows.map((r) => r.querySelector("prestockit-line-terms") !== null),
    [true, false, true],
  );
  assert.deepEqual(h.notes(), [chairWords, lampWords]);
  assert.equal(
    rows[2].querySelector(".info").lastElementChild.localName,
    "prestockit-line-terms",
  );
  // A link to checkout is this theme's checkout control: the summary goes
  // above the element that wraps it.
  assert.equal(
    h.doc.querySelector("[data-summary]").nextElementSibling.localName,
    "footer",
  );
  // The theme redraws the same drawer every time: the notes come back.
  for (let i = 0; i < 3; i++) {
    await open([lamp(), chair(), hat()]);
    assert.deepEqual(h.notes(), [lampWords, chairWords]);
    assert.equal(h.summary().length, 1);
  }
});

test("an unknown theme works with the merchant's selectors and event name", async (t) => {
  const cart = { currency: "USD", items: [lamp(), hat()] };
  const body = custom(cart.items);
  // Without selectors nothing matches, and nothing is guessed.
  const plain = await mount(t, body + embed({ ledger: [LAMP] }), { cart });
  assert.deepEqual(plain.notes(), []);
  const h = await mount(
    t,
    body +
      embed({
        ledger: [LAMP],
        settings: {
          lines: ".bag-row",
          scopes: ".bag",
          slot: ".bag-extra",
          events: "bag:changed",
        },
      }),
    { cart },
  );
  assert.deepEqual(h.notes(), [lampWords]);
  assert.equal(
    h.doc.querySelector("prestockit-line-terms").parentElement.className,
    "bag-extra",
  );
  assert.equal(
    h.doc.querySelector("[data-summary]").nextElementSibling.className,
    "bag-foot",
  );
  // This theme edits the quantity in place and sends its own event.
  h.cart = {
    currency: "USD",
    items: [lamp({ quantity: 1, final_line_price: 10000 }), hat()],
  };
  h.doc.dispatchEvent(new h.w.CustomEvent("bag:changed"));
  await wait();
  assert.equal(h.notes()[0][0], "Due today: $25.00");
  assert.equal(h.reads(), 2);
  // An event the merchant did not name does nothing.
  h.doc.dispatchEvent(new h.w.CustomEvent("bag:other"));
  await wait();
  assert.equal(h.reads(), 2);
  // A mistyped selector draws nothing and does not throw.
  const broken = await mount(
    t,
    body + embed({ ledger: [LAMP], settings: { lines: "li[[", scopes: "((" } }),
    { cart },
  );
  assert.deepEqual(broken.notes(), []);
});

test("amounts come only from Shopify: nothing is stated when Shopify has not stated it", async (t) => {
  const open = (items, options = {}) =>
    mount(t, keyed(items) + embed(options), {
      cart: { currency: "USD", items },
      ...options,
    });
  // 1. No amounts in the JSON, none in Liquid, and the cart page has none
  //    either: the balance date is stated, without amounts or totals.
  let h = await open([lamp()], {
    ledger: [["41:aaaa1111", "", "", ""]],
    page: () => "<html><body>" + embed() + "</body></html>",
  });
  assert.deepEqual(h.notes(), [
    [
      "Remaining balance charged on Feb 10, 2099",
      "Expected shipment: Mar 1, 2099",
      "Preorder saving: $40.00",
    ],
  ]);
  assert.deepEqual(h.summary(), []);
  // Asked once for this cart, not on every redraw.
  assert.deepEqual(h.calls, ["/cart.js", "/cart"]);
  h.w.dispatchEvent(new h.w.Event("cart:refresh"));
  await wait();
  assert.deepEqual(h.calls, ["/cart.js", "/cart", "/cart.js"]);

  // 2. Liquid's amounts are for another price than the cart now states.
  h = await open([lamp()], { ledger: [["41:aaaa1111", 9000, 2250, 6750]] });
  assert.equal(h.notes()[0][0], "Remaining balance charged on Feb 10, 2099");
  // 3. Amounts that do not add up to the price.
  h = await open([lamp()], { ledger: [["41:aaaa1111", 10000, 2500, 7000]] });
  assert.equal(h.notes()[0][0], "Remaining balance charged on Feb 10, 2099");
  // 4. A discount changes what checkout charges for the line.
  h = await open([lamp({ final_line_price: 18000, total_discount: 2000 })], {
    ledger: [LAMP],
  });
  assert.equal(h.notes()[0][0], "Remaining balance charged on Feb 10, 2099");
  assert.deepEqual(h.calls, ["/cart.js"]);
  // 5. When the cart JSON does carry both amounts, they are used as they
  //    are, with no second request.
  const stated = lamp();
  stated.selling_plan_allocation.checkout_charge_amount = 2500;
  stated.selling_plan_allocation.remaining_balance_charge_amount = 7500;
  //    The page was rendered before the line existed, so Liquid printed
  //    nothing and the script waits for the first cart change.
  h = await open([stated]);
  assert.deepEqual(h.notes(), []);
  assert.deepEqual(h.calls, []);
  h.w.dispatchEvent(new h.w.Event("cart:updated"));
  await wait();
  assert.deepEqual(h.notes(), [lampWords]);
  assert.deepEqual(h.calls, ["/cart.js"]);
  // 6. Balance at shipping, no compare-at price, savings switched off.
  const shipping = lamp();
  shipping.selling_plan_allocation.selling_plan.description = deposit(
    "2099-02-10",
    true,
  );
  h = await open([shipping], { ledger: [LAMP], settings: { savings: false } });
  assert.deepEqual(h.notes(), [
    [
      "Due today: $50.00",
      "Remaining balance: $150.00 (charged when your order ships, no later than Feb 10, 2099)",
      "Expected shipment: Mar 1, 2099",
    ],
  ]);
  // 7. A compare-at price that is not higher is no saving.
  const flat = lamp();
  flat.selling_plan_allocation.compare_at_price = 10000;
  h = await open([flat], { ledger: [LAMP] });
  assert.equal(h.notes()[0].length, 3);
  // 8. Another app's selling plan (a subscription) is not a preorder.
  const subscription = lamp({ properties: {} });
  subscription.selling_plan_allocation.selling_plan = {
    id: 5,
    name: "Deliver every month",
    description: "balance due 2099-01-01",
  };
  h = await open([subscription], { ledger: [LAMP] });
  assert.deepEqual(h.notes(), []);
  assert.deepEqual(h.summary(), []);
  // 9. The cart cannot be read: no terms at all.
  h = await open([lamp()], { ledger: [LAMP], fail: true });
  assert.deepEqual(h.notes(), []);
  // 10. Summary switched off.
  h = await open([lamp()], { ledger: [LAMP], settings: { summary: false } });
  assert.deepEqual(h.notes(), [lampWords]);
  assert.deepEqual(h.summary(), []);
});

test("French and Spanish storefronts, another currency, and a cart write seen on the network", async (t) => {
  let observed;
  const h = await mount(
    t,
    dawn([lamp()]) + embed({ lang: "fr", ledger: [LAMP] }),
    {
      lang: "fr",
      cart: { currency: "EUR", items: [lamp()] },
      prepare(w) {
        w.PerformanceObserver = class {
          constructor(callback) {
            observed = callback;
          }
          observe(options) {
            assert.deepEqual(options, { type: "resource" });
          }
          disconnect() {
            observed = null;
          }
        };
      },
    },
  );
  const fr = h.notes()[0];
  assert.match(fr[0], /^À payer aujourd’hui: 50,00\s€$/);
  assert.match(
    fr[1],
    /^Solde restant: 150,00\s€ \(prélevé le 10 févr\. 2099\)$/,
  );
  assert.match(fr[2], /^Expédition prévue: 1 mars 2099$/);
  assert.match(fr[3], /^Économie précommande: 40,00\s€$/);
  // The theme changed the quantity in place: no new markup and no event.
  h.cart = {
    currency: "EUR",
    items: [lamp({ quantity: 1, final_line_price: 10000 })],
  };
  const entries = (names) => ({
    getEntries: () => names.map((name) => ({ name })),
  });
  observed(
    entries([
      "https://store.example.test/cart.js",
      "https://cdn.example.test/a.js",
    ]),
  );
  await wait();
  assert.equal(h.reads(), 1);
  observed(entries(["https://store.example.test/cart/change.js"]));
  await wait();
  assert.equal(h.reads(), 2);
  assert.match(h.notes()[0][0], /25,00\s€$/);
  h.doc.querySelector("prestockit-terms").remove();
  assert.equal(observed, null);

  const es = await mount(
    t,
    dawn([lamp()]) + embed({ lang: "es", ledger: [LAMP] }),
    { lang: "es", cart: { currency: "USD", items: [lamp()] } },
  );
  assert.match(es.notes()[0][0], /^A pagar hoy: /);
  assert.match(
    es.notes()[0][1],
    /^Saldo pendiente: .*\(se cobra el 10 feb 2099\)$/,
  );
});
