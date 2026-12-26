// Advanced theme mode beyond the Preorder block: the developer embed with the
// real collection and featured badges, quick cards and cart review, each with
// its built storefront script. The Preorder block is in theme-developer.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const read = (path) =>
  readFileSync(
    new URL("./extensions/preorder/" + path, import.meta.url),
    "utf8",
  );
const embed = read("blocks/developer.liquid");
const script = /<script>([\s\S]*?)<\/script>/.exec(embed)[1];
const css = read("assets/developer.css");
const marker = (events = true) =>
  '<prestockit-developer hidden data-style="properties"' +
  (events ? " data-events" : "") +
  "></prestockit-developer>";
const names = [
  "ready",
  "state",
  "signup",
  "message",
  "offer",
  "badge",
  "trigger",
  "quick",
  "review",
];
const tick = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const proxy = "/apps/stock-options";
const code = "r".repeat(43);

function page(t, body, url) {
  const { window: w } = new JSDOM(body, {
    url,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  t.after(async () => {
    for (const node of w.document.querySelectorAll(
      "prestockit-quick,prestockit-cart,prestockit-cards",
    ))
      node.remove();
    await tick();
    w.close();
  });
  // JSDOM has no modal dialogs.
  w.HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  w.HTMLDialogElement.prototype.close = function () {
    if (!this.hasAttribute("open")) return;
    this.removeAttribute("open");
    this.dispatchEvent(new w.Event("close"));
  };
  if (!w.AbortSignal.timeout) w.AbortSignal.timeout = () => undefined;
  const view = { targets: new Set() };
  w.IntersectionObserver = class {
    constructor(notify) {
      view.notify = (entries) => notify(entries, this);
    }
    observe(el) {
      view.targets.add(el);
    }
    unobserve(el) {
      view.targets.delete(el);
    }
    disconnect() {
      view.targets.clear();
    }
  };
  const seen = [];
  for (const name of names)
    w.document.addEventListener("prestockit:" + name, (event) =>
      seen.push({
        name,
        target: event.target.localName ?? "document",
        detail: JSON.parse(JSON.stringify(event.detail)),
      }),
    );
  const show = async (isIntersecting = true) => {
    view.notify(
      [...view.targets].map((target) => ({ target, isIntersecting })),
    );
    await tick(120);
  };
  const command = (target, detail) =>
    target.dispatchEvent(
      new w.CustomEvent("prestockit:command", { bubbles: true, detail }),
    );
  const of = (name) => seen.filter((e) => e.name === name);
  return { w, doc: w.document, seen, show, command, of };
}

// ---- Collection and featured badges ---------------------------------------

const cardsOwner = (layout, extra = "") =>
  '<prestockit-cards hidden data-layout="' +
  layout +
  '" data-collection="all" data-legacy="amber=11&amp;" data-proxy="' +
  proxy +
  '" data-full="Preorder" data-partial="Preorder options" ' +
  extra +
  "></prestockit-cards>";
const dawnCard = (id) =>
  '<li class="grid__item"><div class="card__information"><h3 class="card__heading"><a href="/products/tee-' +
  id +
  '" id="CardLink-collection-1-' +
  id +
  '">Tee</a></h3></div></li>';
const legacyCard =
  '<li class="grid__item"><div class="card-wrapper"><h3 class="card__text"><a class="full-unstyled-link" href="/products/amber">Amber</a></h3></div></li>';

async function badges(t, markup, { events = true, style = "" } = {}) {
  const h = page(
    t,
    "<main" +
      (style ? ' style="' + style + '"' : "") +
      ">" +
      markup +
      "</main>" +
      marker(events),
    "https://store.example.test/collections/all",
  );
  h.partial = new Set(["1"]);
  h.live = () => true;
  h.w.fetch = async (path, options) => {
    const { products } = JSON.parse(options.body);
    const serverNow = 1_000_000;
    return Response.json({
      serverNow,
      badges: products.filter(h.live).map((product) => ({
        product,
        partial: h.partial.has(product),
        ends: serverNow + 90_000,
      })),
    });
  };
  h.w.eval(read("assets/cards.js"));
  h.w.eval(script);
  await tick(120);
  return h;
}

test("Dawn collection badges report the product, the partial state and when they go", async (t) => {
  const h = await badges(
    t,
    cardsOwner("dawn") +
      '<div id="ProductGridContainer"><ul id="product-grid" class="product-grid" data-id="collection-1">' +
      dawnCard(1) +
      dawnCard(2) +
      legacyCard +
      "</ul></div>",
  );
  const spans = [...h.doc.querySelectorAll("[data-prestockit-card]")];
  assert.equal(spans.length, 3);
  // Hidden badges set their attribute and send nothing: a grid can hold 250.
  assert.deepEqual(h.of("badge"), []);
  for (const span of spans)
    assert.equal(span.getAttribute("data-prestockit-active"), "false");
  await h.show();
  assert.deepEqual(
    h.of("badge").map((e) => e.detail),
    [
      { productId: "1", active: true, partial: true },
      { productId: "2", active: true, partial: false },
      // An older Dawn title has no ID: the product comes from Liquid's map.
      { productId: "11", active: true, partial: false },
    ],
  );
  assert.ok(h.of("badge").every((e) => e.target === "span"));
  assert.equal(spans[0].getAttribute("data-prestockit-active"), "true");
  assert.equal(spans[0].getAttribute("data-prestockit-partial"), "true");
  assert.equal(spans[1].getAttribute("data-prestockit-partial"), "false");
  assert.deepEqual(JSON.parse(JSON.stringify(h.w.PreStockIt.state(spans[1]))), {
    productId: "2",
    active: true,
    partial: false,
  });
  // Scrolled out of view: the cards script hides the badge, the embed says so.
  await h.show(false);
  assert.deepEqual(h.of("badge").at(-1).detail, {
    productId: "11",
    active: false,
    partial: false,
  });
  assert.equal(h.of("badge").length, 6);
  assert.equal(spans[0].getAttribute("data-prestockit-active"), "false");
  assert.equal(spans[0].hasAttribute("data-prestockit-partial"), false);
});

test("Horizon and featured badges report from the block's own element", async (t) => {
  const horizon = await badges(
    t,
    '<product-card data-product-id="7"><a class="product-card__link" href="/products/tee">Tee</a><div class="product-card__content">' +
      cardsOwner("horizon") +
      "</div></product-card>",
  );
  await horizon.show();
  assert.deepEqual(horizon.of("badge"), [
    {
      name: "badge",
      target: "prestockit-cards",
      detail: { productId: "7", active: true, partial: false },
    },
  ]);
  const featured = await badges(
    t,
    '<a data-psi-featured href="/products/tee" data-product-id="9"><span>Featured</span>' +
      cardsOwner("featured", 'data-url="/products/tee"') +
      "</a>",
    { style: "--prestockit-badge-radius: 4px" },
  );
  await featured.show();
  assert.deepEqual(featured.of("badge").at(-1).detail, {
    productId: "9",
    active: true,
    partial: false,
  });
  const own = featured.doc.querySelector("prestockit-cards");
  assert.equal(own.getAttribute("data-prestockit-props"), "badge-radius");
  // Events off: attributes stay, nothing is sent.
  const quiet = await badges(
    t,
    '<a data-psi-featured href="/products/tee" data-product-id="9"><span>Featured</span>' +
      cardsOwner("featured", 'data-url="/products/tee"') +
      "</a>",
    { events: false },
  );
  await quiet.show();
  assert.equal(
    quiet.doc
      .querySelector("prestockit-cards")
      .getAttribute("data-prestockit-active"),
    "true",
  );
  assert.deepEqual(
    quiet.seen.map((e) => e.name),
    ["ready"],
  );
});

// ---- Quick cards -----------------------------------------------------------

// The block's own opening tag. Untranslated words fall back to English in
// the script, as they do in a theme editor preview.
function quickBlock(file, settings) {
  const liquid = read("blocks/" + file);
  const start = liquid.indexOf("<prestockit-quick");
  return (
    liquid
      .slice(start, liquid.indexOf(">", liquid.indexOf("shopify_attributes")))
      .replace(/{% if block\.settings\.offer[\s\S]*?{% endif %}/, "")
      // "Apply market rules" is off here: no market path.
      .replace(/{% if block\.settings\.market_rules %}[\s\S]*?{% endif %}/, "")
      .replace("{{ block.shopify_attributes }}", "")
      .replace(/{{ block\.settings\.(\w+)[^}]*}}/g, (_, key) => settings[key])
      .replace("{{ routes.root_url | escape }}", "/")
      .replace("{{ item.id }}", settings.product)
      .replace("{{ item.url | escape }}", settings.url) +
    ">" +
    // The dialog both quick blocks render (snippets/quick-dialog.liquid).
    // Its untranslated Liquid makes the script use the English fallbacks.
    read("snippets/quick-dialog.liquid").replaceAll(
      "{{ block_id | escape }}",
      "test-block",
    )
  );
}
const quickCard = (handle) =>
  '<li class="grid__item"><a href="/products/' +
  handle +
  '">' +
  handle +
  "</a></li>";

async function quick(t, { style = "" } = {}) {
  const h = page(
    t,
    // The dialog is added to <body>: a property set on a section would not
    // reach it, so the test sets it where the guide says to.
    "<body" +
      (style ? ' style="' + style + '"' : "") +
      '><main><ul id="product-grid">' +
      quickCard("tee") +
      quickCard("hat") +
      quickCard("cap") +
      "</ul>" +
      quickBlock("quick-cards.liquid", {
        cards: "li.grid__item",
        intercept: "false",
        proxy,
        after: "cart",
      }) +
      "</prestockit-quick></main>" +
      marker(),
    "https://store.example.test/collections/all",
  );
  h.calls = [];
  h.w.fetch = async (input, options = {}) => {
    const url = new URL(String(input), h.w.location.href);
    const body = options.body ? JSON.parse(options.body) : undefined;
    h.calls.push({ path: url.pathname, body });
    const path = url.pathname.replace(proxy, "");
    if (path === "/f/quick-cards/state")
      return Response.json({
        products: [
          { handle: "tee", product: "5", preorder: true, alert: false },
          { handle: "hat", product: "6", preorder: false, alert: true },
        ],
      });
    if (path === "/f/quick-cards/options")
      return Response.json({
        product: body.product,
        variants: [{ id: body.product + "1", title: "" }],
      });
    if (path === "/cart")
      return Response.json({
        serverNow: Date.parse("2098-12-01T16:00Z"),
        variants: body.variants.map((id) =>
          id === "51"
            ? { id, mode: "preorder", plan: "22", eta: "2099-01-10" }
            : { id, mode: "alert" },
        ),
      });
    if (path === "/subscribe")
      return Response.json({ receipt: code, receiptCurrent: true });
    if (path === "/products/tee")
      return new Response(
        '<stock-options data-product="5" data-id="51" data-section="s"><span data-full-charge="22">$10.00 USD</span></stock-options>',
      );
    throw Error("Unexpected request " + url.pathname);
  };
  h.w.eval(read("assets/quick.js"));
  h.w.eval(script);
  await tick(20);
  h.buttons = () => [...h.doc.querySelectorAll("[data-psi-quick]")];
  h.dialog = () => h.doc.querySelector("dialog.psi-quick-dialog");
  h.settle = async (done) => {
    for (let turn = 0; turn < 400 && !done(); turn++) await tick(5);
    assert.ok(done(), h.dialog()?.textContent);
    await tick(20);
  };
  return h;
}

test("quick buttons report when they appear, and a command opens only a confirmed one", async (t) => {
  const h = await quick(t, { style: "--prestockit-button-radius: 0" });
  assert.equal(h.buttons().length, 3);
  assert.deepEqual(h.of("trigger"), []);
  await h.show();
  assert.deepEqual(h.of("trigger"), [
    {
      name: "trigger",
      target: "button",
      detail: { productId: null, handle: "tee", active: true },
    },
    {
      name: "trigger",
      target: "button",
      detail: { productId: null, handle: "hat", active: true },
    },
  ]);
  const [tee, , cap] = h.buttons();
  assert.equal(tee.getAttribute("data-prestockit-active"), "true");
  assert.equal(cap.getAttribute("data-prestockit-active"), "false");
  assert.equal(tee.getAttribute("data-prestockit-props"), "button-radius");
  // Nothing to offer for this card: its button is hidden and stays shut.
  h.command(cap.parentElement, { action: "open" });
  h.command(h.doc, { action: "open" });
  await tick(30);
  assert.equal(h.dialog(), null);
  // On the card itself: the same as pressing its button.
  h.command(tee.parentElement.querySelector("a"), { action: "open" });
  await h.settle(() => h.dialog()?.dataset.prestockitMode === "preorder");
  const dialog = h.dialog();
  assert.equal(dialog.getAttribute("data-prestockit-open"), "true");
  assert.equal(dialog.getAttribute("data-prestockit-variant"), "51");
  assert.equal(dialog.getAttribute("data-prestockit-ship-date"), "2099-01-10");
  assert.equal(dialog.getAttribute("data-prestockit-props"), "button-radius");
  assert.deepEqual(
    h.of("quick").map((e) => e.detail),
    [
      { open: true, mode: "pending", variantId: null, shipDate: null },
      {
        open: true,
        mode: "preorder",
        variantId: "51",
        shipDate: "2099-01-10",
      },
    ],
  );
  assert.ok(h.of("quick").every((e) => e.target === "dialog"));
  // The dialog's own status line arrives as prestockit:message.
  assert.ok(h.of("message").some((e) => /Checking/.test(e.detail.text)));
  // The command opened the dialog and bought nothing.
  assert.ok(h.calls.every((c) => !c.path.endsWith("cart/add.js")));
  dialog.close();
  await tick(30);
  assert.deepEqual(h.of("quick").at(-1).detail, {
    open: false,
    mode: "closed",
    variantId: null,
    shipDate: null,
  });
  assert.equal(dialog.getAttribute("data-prestockit-open"), "false");
  assert.equal(dialog.hasAttribute("data-prestockit-ship-date"), false);
});

test("a signup in the quick dialog is reported without the address or the code", async (t) => {
  const h = await quick(t);
  await h.show();
  h.command(h.buttons()[1], { action: "open" });
  await h.settle(() => h.dialog()?.dataset.prestockitMode === "alert");
  assert.deepEqual(h.of("quick").at(-1).detail, {
    open: true,
    mode: "alert",
    variantId: "61",
    shipDate: null,
  });
  const dialog = h.dialog();
  dialog.querySelector("input[type=email]").value = "buyer@example.test";
  dialog.querySelectorAll("button.button")[1].click();
  await h.settle(() => h.of("signup").length > 0);
  assert.deepEqual(h.of("signup"), [
    { name: "signup", target: "dialog", detail: { variantId: "61" } },
  ]);
  assert.equal(dialog.querySelector("code").textContent, code);
  assert.ok(h.of("message").some((e) => /restock email/.test(e.detail.text)));
  const everything =
    JSON.stringify(h.seen) + dialog.outerHTML.replace(code, "");
  assert.ok(!JSON.stringify(h.seen).includes("buyer@example.test"));
  assert.ok(!JSON.stringify(h.seen).includes(code));
  // The code is in the dialog for the buyer only, never in an attribute.
  assert.ok(!everything.includes(code));
});

test("the featured quick block reports its product on the button", async (t) => {
  const h = page(
    t,
    quickBlock("quick-featured.liquid", {
      proxy,
      after: "cart",
      product: "5",
      url: "/products/tee",
    }) +
      '<button type="button" class="button psi-quick-open" data-psi-quick aria-haspopup="dialog" hidden></button></prestockit-quick>' +
      marker(),
    "https://store.example.test/",
  );
  h.w.fetch = async () =>
    Response.json({
      products: [{ handle: "tee", product: "5", preorder: true, alert: true }],
    });
  h.w.eval(read("assets/quick.js"));
  h.w.eval(script);
  await tick(20);
  await h.show();
  assert.deepEqual(h.of("trigger"), [
    {
      name: "trigger",
      target: "button",
      detail: { productId: "5", handle: "tee", active: true },
    },
  ]);
});

// ---- Cart review -----------------------------------------------------------

const route = "/cart";
const preorderLine = () => ({
  variant_id: 42,
  key: "42:active",
  quantity: 2,
  title: "Shirt",
  handle: "shirt",
  final_line_price: 3600,
  selling_plan_allocation: { selling_plan: { id: 123 } },
  properties: { _preorder_plan: "123", "Expected shipment": "2099-01-01" },
});
function reviewBlock() {
  const words = JSON.parse(read("locales/en.default.json"));
  return read("blocks/cart-review.liquid")
    .split("{% schema")[0]
    .replace(/{%.*?%}/g, "")
    .replace(/{{ '(\w+)\.(\w+)' \| t \| escape }}/g, (_, group, key) => {
      assert.ok(words[group][key]);
      return words[group][key];
    })
    .replace("{{ routes.root_url | escape }}", "/")
    .replace("{{ routes.cart_url | escape }}", route)
    .replace("{{ block.settings.proxy | escape }}", proxy)
    .replace("{{ block.shopify_attributes }}", "");
}
async function cart(t, { style = "" } = {}) {
  const h = page(
    t,
    '<html lang="en"><body' +
      (style ? ' style="' + style + '"' : "") +
      '><form action="/cart" method="post"><button name="checkout">Check out</button></form>' +
      reviewBlock() +
      marker(),
    "https://store.example.test/cart",
  );
  h.cart = { currency: "USD", total_price: 3600, items: [preorderLine()] };
  h.status = (id) => ({
    id,
    mode: "preorder",
    plan: "123",
    eta: "2099-01-01",
  });
  h.calls = [];
  h.w.fetch = async (path, options) => {
    const body = options.body && JSON.parse(options.body);
    h.calls.push({ path, body });
    if (path === route + ".js") return Response.json(h.cart);
    if (path === proxy + "/cart")
      return Response.json({
        serverNow: Date.parse("2098-12-01T16:00Z"),
        variants: body.variants.map(h.status),
      });
    throw Error("Unexpected request " + path);
  };
  h.w.eval(read("assets/review.js"));
  h.w.eval(script);
  await tick(30);
  h.review = h.doc.querySelector("prestockit-cart");
  h.statuses = () => h.of("review").map((e) => e.detail.status);
  return h;
}

test("the cart review reports its state, takes a review command and never reports cart contents", async (t) => {
  const h = await cart(t, { style: "--prestockit-panel-radius: 0" });
  const { review } = h;
  assert.equal(review.getAttribute("data-prestockit-open"), "false");
  assert.equal(review.getAttribute("data-prestockit-review"), "idle");
  assert.equal(review.getAttribute("data-prestockit-props"), "panel-radius");
  assert.deepEqual(
    h.of("review").map((e) => e.detail),
    [{ open: false, status: "idle", lines: 0, stale: 0 }],
  );
  // The review button the block adds beside the checkout button is tracked
  // for custom properties too.
  const added = h.doc.querySelector("button[data-psi-review]");
  assert.ok(added);
  assert.equal(added.getAttribute("data-prestockit-props"), "panel-radius");
  assert.equal(h.calls.length, 0);

  h.command(h.doc, { action: "review" });
  await tick(60);
  assert.equal(review.getAttribute("data-prestockit-open"), "true");
  // No preorder was just added, so there is nothing to continue to: the
  // theme's own checkout button applies.
  assert.equal(review.getAttribute("data-prestockit-review"), "done");
  assert.deepEqual(h.of("review").at(-1).detail, {
    open: true,
    status: "done",
    lines: 1,
    stale: 0,
  });
  assert.ok(h.statuses().includes("checking"));
  assert.deepEqual(
    h.calls.map((c) => c.path),
    [route + ".js", proxy + "/cart"],
  );
  assert.ok(h.of("message").every((e) => e.target === "prestockit-cart"));
  assert.ok(h.of("message").some((e) => /Checking/i.test(e.detail.text)));

  // Called the way the Preorder and quick blocks call it after an add.
  await review.review("42:active", 2, "42", "123");
  await tick(30);
  assert.equal(review.getAttribute("data-prestockit-review"), "ready");
  assert.deepEqual(JSON.parse(JSON.stringify(h.w.PreStockIt.state(review))), {
    open: true,
    status: "ready",
    lines: 1,
    stale: 0,
  });

  // The offer ended: the line needs the buyer's attention.
  h.status = (id) => ({ id, mode: "native" });
  review.querySelector("[data-refresh]").click();
  await tick(60);
  assert.equal(review.getAttribute("data-prestockit-review"), "attention");
  assert.deepEqual(h.of("review").at(-1).detail, {
    open: true,
    status: "attention",
    lines: 1,
    stale: 1,
  });
  review.querySelector("[data-close]").click();
  await tick(30);
  assert.equal(review.getAttribute("data-prestockit-open"), "false");
  // Product titles and line keys never leave the dialog. The status line
  // (cart total and discount names) is what prestockit:message carries.
  const everything = JSON.stringify(h.seen);
  assert.ok(!everything.includes("Shirt"));
  assert.ok(!everything.includes("42:active"));
  // The command read the cart and wrote nothing.
  assert.ok(h.calls.every((c) => !c.path.includes("change")));
});

test("commands for other blocks leave the Preorder path and a missing block alone", async (t) => {
  const h = page(t, "<main></main>" + marker(), "https://store.example.test/");
  h.w.eval(script);
  for (const action of ["review", "open", "refresh", "preorder"])
    h.command(h.doc.querySelector("main"), { action });
  await tick();
  assert.deepEqual(
    h.seen.map((e) => e.name),
    ["ready"],
  );
});

// ---- Stylesheet ------------------------------------------------------------

test("custom properties and Unstyled reach every block, and Unstyled stays easy to override", () => {
  const rules = css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .split("}")
    .map((rule) =>
      rule.split("{").map((part) => part.replace(/\s+/g, " ").trim()),
    )
    .filter(([selector]) => selector);
  const using = (name) =>
    rules
      .filter(([, body]) => body.includes("var(--prestockit-" + name + ")"))
      .map(([selector]) => selector)
      .join(",");
  // Panel properties: Preorder panel and both dialogs.
  for (const name of ["border", "radius", "padding", "background"])
    for (const host of [
      "stock-options",
      "prestockit-cart",
      ".psi-quick-dialog",
    ])
      assert.ok(using("panel-" + name).includes(host), name + " " + host);
  // Button properties: every button a block adds.
  for (const name of [
    "background",
    "color",
    "border",
    "radius",
    "font-weight",
    "padding",
  ])
    for (const host of [
      "stock-options",
      "prestockit-cart",
      ".psi-quick-dialog",
      "[data-psi-quick]",
      "button[data-psi-review]",
    ])
      assert.ok(using("button-" + name).includes(host), name + " " + host);
  for (const name of ["border", "radius", "background"])
    assert.ok(using("input-" + name).includes(".psi-quick-dialog"), name);
  for (const name of ["border", "radius", "background", "color"])
    for (const host of [
      "prestockit-cards",
      "[data-prestockit-card]",
      "prestockit-offer",
    ])
      assert.ok(using("badge-" + name).includes(host), name + " " + host);

  // Unstyled: one switch, inside :where() so it adds no weight of its own.
  const gate = 'html:where(:has(prestockit-developer[data-style="unstyled"]))';
  const unstyled = rules.filter(([selector]) => selector.includes("unstyled"));
  assert.ok(unstyled.length >= 20);
  for (const [selector] of unstyled)
    for (const part of selector.split(/,\s*(?=html)/))
      assert.ok(part.startsWith(gate + " "), part);
  const covered = unstyled.map(([selector]) => selector).join(",");
  for (const host of [
    "stock-options",
    "prestockit-offer",
    "prestockit-cards",
    "[data-prestockit-card]",
    "a[data-psi-featured]",
    ".psi-quick-open",
    ".psi-quick-dialog",
    "prestockit-cart dialog",
    "button[data-psi-review]",
  ])
    assert.ok(covered.includes(host), host);
  // Unstyled never touches what is not cosmetic.
  for (const [selector, body] of unstyled) {
    assert.doesNotMatch(body, /!important/, selector);
    assert.doesNotMatch(
      body,
      /(^|[;\s])(display|min-height|outline|visibility|pointer-events|width|max-height|overflow)\s*:/,
      selector,
    );
    assert.doesNotMatch(
      selector,
      /\[hidden\](?!\))|::backdrop|focus/,
      selector,
    );
  }
  // The blocks' own stylesheets still carry the rules that must survive.
  assert.match(read("assets/review.css"), /min-height: 44px/);
  assert.match(read("assets/review.css"), /display: none !important/);
  assert.match(read("assets/quick.css"), /min-height: 44px/);
  assert.match(read("assets/quick.css"), /display: none !important/);
  // The embed reads markup only. It loads no shared storefront script, so
  // no storefront size budget moved for it.
  assert.doesNotMatch(script, /fetch\(|innerHTML|import\(|createElement/);
});
