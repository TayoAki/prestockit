import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import request from "supertest";
import { JSDOM, VirtualConsole } from "jsdom";
import { minify } from "terser";
import { build } from "../../server.js";
import { sync } from "../../shop.js";
import { loadFeatures } from "../../registry.js";

const shop = "themelizard.myshopify.com";
const root = new URL("../../extensions/", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const source = read("storefront-source/quick.js");
const words = (locale) => JSON.parse(read(`preorder/locales/${locale}.json`));
const schemaWords = (locale) =>
  JSON.parse(read(`preorder/locales/${locale}.schema.json`));
const block = (name) => {
  const [liquid, raw] = read(`preorder/blocks/${name}.liquid`).split(
    "{% schema %}",
  );
  return { liquid, schema: JSON.parse(raw.split("{% endschema %}")[0]) };
};
const loaded = await loadFeatures(new URL("..", import.meta.url));
const features = loaded.filter(({ name }) =>
  ["quick-cards", "signup"].includes(name),
);
// With features/markets beside them, for the last test ("Apply market rules").
const withMarkets = loaded.filter(({ name }) =>
  ["quick-cards", "signup", "markets"].includes(name),
);
const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

// Products: 5 "tee" is sold out with alerts, 6 "hat" has a live preorder on
// both variants, 7 "cap" is in stock, 8 "bag" has one unnamed variant.
const group = "gid://shopify/SellingPlanGroup/9";
const variant = (id, product, handle, count, more = {}) => ({
  id: "gid://shopify/ProductVariant/" + id,
  sku: "sku-" + id,
  price: "29.25",
  displayName: handle + " " + id,
  inventoryItem: { tracked: true },
  sellableOnlineQuantity: 0,
  inventoryPolicy: "DENY",
  sellingPlanGroups: { nodes: [] },
  selectedOptions: [
    { name: "Size", value: "S" + id },
    { name: "Color", value: "Red" },
  ],
  ...more,
  product: {
    id: "gid://shopify/Product/" + product,
    variantsCount: { count },
    handle,
    onlineStoreUrl: "https://" + shop + "/products/" + handle,
    templateSuffix: null,
    requiresSellingPlan: Boolean(more.sellingPlanGroups),
  },
});
const preorder = {
  inventoryPolicy: "CONTINUE",
  sellingPlanGroups: { nodes: [{ id: group }] },
};
const catalogRows = () => [
  variant(10, 5, "tee", 2),
  variant(11, 5, "tee", 2),
  variant(20, 6, "hat", 2, preorder),
  variant(21, 6, "hat", 2, preorder),
  variant(30, 7, "cap", 1, { sellableOnlineQuantity: 5 }),
  variant(40, 8, "bag", 1, {
    selectedOptions: [{ name: "Title", value: "Default Title" }],
  }),
];

async function fixture(
  t,
  { flag = "1", env: extra = {}, markets = false } = {},
) {
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, () => {});
  const env = {
    NODE_ENV: "staging",
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    RESEND_API_KEY: "fixture",
    MAIL_FROM: "PreStockIt <alerts@example.test>",
    QA_INBOX: "qa@example.test",
    FEATURE_QUICK_CARDS: flag,
    ...extra,
  };
  const api = {
    session: { decodeSessionToken: async () => ({}) },
    auth: { tokenExchange: async () => ({}) },
    webhooks: { validate: async () => ({ valid: false }) },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  const { app, d } = build(env, () => api, {
    features: markets ? withMarkets : features,
  });
  d.run("insert into stores(shop) values(?)", shop);
  await sync(d, shop, async () => ({
    shop: { currencyCode: "USD" },
    productVariants: { nodes: catalogRows(), pageInfo: { hasNextPage: false } },
  }));
  d.run("update stores set dirty=0 where shop=?", shop);
  // Publish the hat preorder the way a verified offer leaves the tables.
  d.run(
    "update items set plan='77',groupid=?,eta='2099-09-01' where shop=? and id in ('20','21')",
    group,
    shop,
  );
  for (const id of ["20", "21"])
    d.run("insert into protections(shop,id) values(?,?)", shop, id);
  const proxy = (path, body, signature = "good") =>
    request(app)
      .post(`/proxy/${path}?shop=${shop}&signature=${signature}`)
      .send(body);
  return { app, d, proxy };
}

test("card hints report preorders and enrolled sold-out products by handle", async (t) => {
  const f = await fixture(t);
  const { body } = await f
    .proxy("f/quick-cards/state", {
      version: 1,
      handles: ["tee", "hat", "cap", "missing"],
    })
    .expect(200)
    .expect("Cache-Control", "no-store");
  assert.deepEqual(body.products, [
    { handle: "tee", product: "5", preorder: false, alert: true },
    { handle: "hat", product: "6", preorder: true, alert: false },
  ]);
  assert.ok(Number.isSafeInteger(body.serverNow));
  // A switched-off waitlist is not offered.
  for (const id of ["10", "11"])
    f.d.run(
      "insert into alert_preferences(shop,id,enabled,revision) values(?,?,0,1)",
      shop,
      id,
    );
  const off = await f
    .proxy("f/quick-cards/state", { version: 1, handles: ["tee", "bag"] })
    .expect(200);
  assert.deepEqual(off.body.products, [
    { handle: "bag", product: "8", preorder: false, alert: true },
  ]);
  // An offer that is being changed is not advertised.
  f.d.run(
    "insert into pending_plans(shop,id,code,eta,created) values(?,?,?,?,?)",
    shop,
    "20",
    "c1",
    "2099-09-01",
    Date.now(),
  );
  const pending = await f
    .proxy("f/quick-cards/state", { version: 1, handles: ["hat"] })
    .expect(200);
  assert.deepEqual(pending.body.products, []);
});

test("card hints need a signed proxy request, a valid body and a fresh catalog", async (t) => {
  const f = await fixture(t);
  const body = { version: 1, handles: ["tee"] };
  await f.proxy("f/quick-cards/state", body, "forged").expect(401);
  await request(f.app)
    .post("/proxy/f/quick-cards/state?shop=other.example.com&signature=good")
    .send(body)
    .expect(401);
  for (const bad of [
    {},
    { version: 2, handles: ["tee"] },
    { version: 1, handles: [] },
    { version: 1, handles: ["tee", "tee"] },
    { version: 1, handles: ["a/b"] },
    { version: 1, handles: Array.from({ length: 26 }, (_, i) => "h" + i) },
    { version: 1, handles: ["tee"], shop: "other.myshopify.com" },
  ])
    await f.proxy("f/quick-cards/state", bad).expect(400);
  // The shop always comes from the signed query, never from the body.
  f.d.run("update catalog_health set completed=completed-700000");
  await f.proxy("f/quick-cards/state", body).expect(503);
});

test("no alert hint when the shop cannot send alerts", async (t) => {
  const f = await fixture(t, { env: { RESEND_API_KEY: "" } });
  const { body } = await f
    .proxy("f/quick-cards/state", { version: 1, handles: ["tee", "hat"] })
    .expect(200);
  assert.deepEqual(body.products, [
    { handle: "hat", product: "6", preorder: true, alert: false },
  ]);
});

test("product options list variants with their option values", async (t) => {
  const f = await fixture(t);
  const { body } = await f
    .proxy("f/quick-cards/options", { version: 1, product: "6" })
    .expect(200);
  assert.deepEqual(body, {
    product: "6",
    handle: "hat",
    more: false,
    variants: [
      { id: "20", title: "S20 / Red" },
      { id: "21", title: "S21 / Red" },
    ],
  });
  const single = await f
    .proxy("f/quick-cards/options", { version: 1, product: "8" })
    .expect(200);
  assert.deepEqual(single.body.variants, [{ id: "40", title: "" }]);
  await f
    .proxy("f/quick-cards/options", { version: 1, product: "999" })
    .expect(404);
  await f
    .proxy("f/quick-cards/options", { version: 1, product: "6 or 1" })
    .expect(400);
  await f
    .proxy("f/quick-cards/options", { version: 1, product: "6" }, "forged")
    .expect(401);
  // More variants than the dialog can verify are flagged, never truncated
  // silently.
  for (let id = 100; id < 151; id++) {
    f.d.run(
      "insert into items(shop,id,title,url,stock,policy,product_gid) values(?,?,?,?,0,'DENY',?)",
      shop,
      String(id),
      "x",
      "https://x",
      "gid://shopify/Product/50",
    );
    f.d.run(
      "insert into catalog_meta(shop,id,template,handle,options) values(?,?,'product','big','[]')",
      shop,
      String(id),
    );
  }
  const big = await f
    .proxy("f/quick-cards/options", { version: 1, product: "50" })
    .expect(200);
  assert.equal(big.body.more, true);
  assert.equal(big.body.variants.length, 50);
});

test("with the flag off the routes do not exist and nothing is stored either way", async (t) => {
  const off = await fixture(t, { flag: "0" });
  await off
    .proxy("f/quick-cards/state", { version: 1, handles: ["tee"] })
    .expect(404);
  await off
    .proxy("f/quick-cards/options", { version: 1, product: "6" })
    .expect(404);
  const { feature } = features.find(({ name }) => name === "quick-cards");
  assert.equal(feature.flag, "FEATURE_QUICK_CARDS");
  // Read-only: no tables, so there is nothing to erase or expire.
  assert.equal(feature.migrate, undefined);
  assert.equal(
    off.d.one("select count(*) n from sqlite_schema where name like 'quick%'")
      .n,
    0,
  );
});

// ---- Theme blocks -------------------------------------------------------

const cardsBlock = block("quick-cards");
const featuredBlock = block("quick-featured");
const quickDialog = read("preorder/snippets/quick-dialog.liquid");
const renderDialog = "{% render 'quick-dialog', block_id: block.id %}";

test("both blocks are opt-in, translated and load only the quick assets", () => {
  for (const { schema } of [cardsBlock, featuredBlock]) {
    assert.equal(schema.target, "section");
    assert.equal(schema.javascript, "quick.js");
    assert.equal(schema.stylesheet, "quick.css");
    assert.equal(
      schema.settings.find((s) => s.id === "enabled").default,
      false,
    );
    assert.equal(schema.settings.find((s) => s.id === "after").default, "cart");
    assert.equal(
      schema.settings.find((s) => s.id === "proxy").default,
      "/apps/stock-options",
    );
  }
  assert.deepEqual(cardsBlock.schema.enabled_on.templates, [
    "collection",
    "search",
    "index",
  ]);
  assert.ok(featuredBlock.schema.enabled_on.templates.includes("index"));
  assert.equal(
    cardsBlock.schema.settings.find((s) => s.id === "intercept").default,
    false,
  );
  const product = featuredBlock.schema.settings.find((s) => s.id === "product");
  assert.equal(product.type, "product");
  assert.equal(product.autofill, true);
  // Nothing renders until the merchant turns the block on.
  assert.match(cardsBlock.liquid, /{% if block\.settings\.enabled %}/);
  assert.match(featuredBlock.liquid, /block\.settings\.enabled == false/);
  // The blocks carry no purchase form of their own and no inline script.
  for (const { liquid } of [cardsBlock, featuredBlock]) {
    assert.ok(liquid.includes(renderDialog));
    assert.doesNotMatch(
      liquid + quickDialog,
      /<form|<script|cart\/add|innerHTML/,
    );
  }
  // Shopify formats the charge. The block never does arithmetic on a price.
  assert.match(
    featuredBlock.liquid,
    /allocation\.checkout_charge_amount == allocation\.price[\s\S]*money_with_currency/,
  );

  // Every key a block uses exists in English, French and Spanish.
  const keys = (text, pattern) =>
    [...text.matchAll(pattern)].map((match) => match[1]);
  const lookup = (tree, path) =>
    path.split(".").reduce((node, key) => node?.[key], tree);
  for (const locale of ["en.default", "fr", "es"]) {
    const buyer = words(locale);
    const editor = schemaWords(locale);
    for (const { liquid, schema } of [cardsBlock, featuredBlock]) {
      for (const key of keys(
        liquid + quickDialog,
        /'((?:quick|preorder)\.\w+)' \| t/g,
      ))
        assert.ok(lookup(buyer, key), locale + " " + key);
      for (const key of keys(JSON.stringify(schema), /"t:([\w.]+)"/g)) {
        const text = lookup(editor, key);
        assert.equal(typeof text, "string", locale + " " + key);
        assert.ok(text.length > 0);
      }
    }
    // Shopify asks for block names that fit the editor sidebar.
    assert.ok(editor.quick.cards.name.length <= 25);
    assert.ok(editor.quick.featured.name.length <= 25);
    assert.ok(
      Buffer.byteLength(read(`preorder/locales/${locale}.json`)) < 15000,
    );
  }
  assert.notEqual(words("fr").quick.both, words("en.default").quick.both);
  assert.notEqual(words("es").quick.both, words("fr").quick.both);
});

test("the quick script fits its own budget and stays under 10 KB compressed with the card badges", async () => {
  const result = await minify(source, {
    ecma: 2022,
    compress: { passes: 2 },
    mangle: { properties: { regex: /^_psi/ } },
    format: { comments: false },
  });
  const quick = gzipSync(result.code).length;
  assert.ok(Buffer.byteLength(result.code + "\n") <= 10000);
  assert.ok(quick < 5000);
  assert.ok(quick + gzipSync(read("preorder/assets/cards.js")).length < 10000);
  // The script never builds markup from a string.
  assert.doesNotMatch(
    source.replace(/template\.innerHTML = /, ""),
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/,
  );
  assert.doesNotMatch(source, /localStorage|sessionStorage|document\.cookie/);
});

// Render the block's element the way Shopify would for one locale.
function render({ liquid }, locale, settings, extra = "") {
  const buyer = words(locale);
  const start = liquid.indexOf("<prestockit-quick");
  const end = liquid.indexOf(">", liquid.indexOf("block.shopify_attributes"));
  return (
    (liquid.slice(start, end + 1) + quickDialog)
      .replaceAll("{{ block_id | escape }}", "test-block")
      .replace(/{{ '(\w+)\.(\w+)' \| t \| escape }}/g, (_, group, key) =>
        buyer[group][key].replaceAll('"', "&quot;"),
      )
      .replace(
        /{% if block\.settings\.offer != 'both' %}(.*?){% endif %}/,
        settings.offer && settings.offer !== "both" ? "$1" : "",
      )
      // "Apply market rules": the market path of the buyer's country.
      .replace(
        /{% if block\.settings\.market_rules %}.*?{% endif %}/,
        settings.market_rules ? "/f/markets/c/" + settings.country : "",
      )
      .replace(
        /{{ block\.settings\.(\w+)(?: \| \w+)* }}/g,
        (_, key) => settings[key] ?? "",
      )
      .replace("{{ routes.root_url | escape }}", "/fr")
      .replace("{{ item.id }}", settings.productId ?? "")
      .replace("{{ item.url | escape }}", settings.url ?? "")
      .replace("{{ block.shopify_attributes }}", "") +
    extra +
    "</prestockit-quick>"
  );
}
const defaults = (schema, more = {}) => ({
  ...Object.fromEntries(schema.settings.map((s) => [s.id, s.default ?? ""])),
  ...more,
});
const card = (handle, extra = "") =>
  `<li class="grid__item"><div class="card-wrapper"><a href="/fr/products/${handle}"><img alt=""></a><h3><a href="/fr/products/${handle}?variant=1">${handle}</a></h3>${extra}</div></li>`;
// The product page as the theme serves it, with the Preorder block on it.
const productPage = (product, id, plan = "77", amount = "29,25 € EUR") =>
  `<html><body><main><script>window.pwned=1</script><stock-options data-product="${product}" data-id="${id}" data-section="template--1__main"><span hidden data-full-charge="${plan}">${amount}</span></stock-options></main></body></html>`;

async function mount(
  t,
  f,
  markup,
  { page = productPage, cart, lang = "fr" } = {},
) {
  const navigations = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => navigations.push(e.message));
  const w = new JSDOM(
    `<!doctype html><html lang="${lang}"><body><header><ul><li class="grid__item"><a href="/fr/products/hat">menu</a></li></ul></header><main>${markup}</main></body></html>`,
    {
      url: "https://shop.example.test/fr/collections/all",
      pretendToBeVisual: true,
      runScripts: "outside-only",
      virtualConsole,
    },
  ).window;
  const doc = w.document;
  const calls = [];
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
  let observer;
  w.IntersectionObserver = class {
    constructor(notify) {
      observer = this;
      this.notify = notify;
      this.targets = new Set();
    }
    observe(el) {
      this.targets.add(el);
    }
    unobserve(el) {
      this.targets.delete(el);
    }
    disconnect() {
      this.targets.clear();
    }
  };
  const reply = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => (typeof body === "string" ? JSON.parse(body) : body),
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  });
  // Proxy paths reach the real application. Nothing reaches the network.
  // Requests still in the air. The machine can be busy: wait for answers,
  // never for a fixed time.
  let inflight = 0;
  const idle = async () => {
    for (let quiet = 0; quiet < 2;) {
      await tick(15);
      quiet = inflight ? 0 : quiet + 1;
    }
  };
  w.fetch = async (input, options = {}) => {
    inflight++;
    try {
      return await respond(input, options);
    } finally {
      inflight--;
    }
  };
  const respond = async (input, options) => {
    const url = new URL(String(input), w.location.href);
    assert.equal(url.origin, w.location.origin);
    assert.equal(options.redirect, "error");
    const body = options.body ? JSON.parse(options.body) : undefined;
    const call = { path: url.pathname, search: url.search, body, options };
    calls.push(call);
    const prefix = "/apps/stock-options/";
    if (url.pathname.startsWith(prefix)) {
      const r = await f.proxy(url.pathname.slice(prefix.length), body);
      return reply(r.status, r.text || "{}");
    }
    if (url.pathname === "/fr/cart/add.js")
      return cart
        ? cart(body)
        : reply(200, {
            items: [
              {
                key: "line-1",
                variant_id: Number(body.items[0].id),
                selling_plan_allocation: {
                  selling_plan: { id: Number(body.items[0].selling_plan) },
                },
              },
            ],
          });
    const product = /^\/fr\/products\/([^/]+)$/.exec(url.pathname);
    if (product && !options.body) {
      const html = page(
        { hat: "6", tee: "5" }[product[1]],
        url.searchParams.get("variant"),
      );
      return html ? reply(200, html) : reply(404, "");
    }
    throw Error("Unexpected request " + url.pathname);
  };
  t.after(() => {
    doc.querySelectorAll("prestockit-quick").forEach((n) => n.remove());
    w.close();
  });
  w.eval(read("preorder/assets/quick.js"));
  await tick(5);
  const show = async () => {
    observer.notify(
      [...observer.targets].map((target) => ({ isIntersecting: true, target })),
    );
    await tick(80);
    await idle();
  };
  const buttons = () =>
    [...doc.querySelectorAll("[data-psi-quick]")].map((b) =>
      b.hidden ? null : b.textContent,
    );
  const dialog = () => doc.querySelector("dialog.psi-quick-dialog");
  const settle = async (done) => {
    for (let turn = 0; turn < 4000 && !done(); turn++) await tick(5);
    assert.ok(done(), dialog()?.textContent);
  };
  const status = () => dialog().querySelector("[role=status]").textContent;
  const paths = () =>
    calls.map((c) => c.path.replace("/apps/stock-options", ""));
  return {
    w,
    doc,
    calls,
    paths,
    navigations,
    show,
    buttons,
    dialog,
    settle,
    status,
  };
}
const cardsMarkup = (settings = {}, lang = "fr") =>
  `<ul id="product-grid">${card("tee")}${card("hat")}${card("cap")}</ul>` +
  render(
    cardsBlock,
    lang,
    defaults(cardsBlock.schema, { enabled: true, ...settings }),
  );

test("cards get one button each, only for products with something to offer, in the buyer's language", async (t) => {
  const f = await fixture(t);
  const h = await mount(t, f, cardsMarkup());
  // Nothing is requested or shown before a card is in view.
  assert.equal(h.calls.length, 0);
  assert.deepEqual(h.buttons(), [null, null, null]);
  await h.show();
  assert.deepEqual(h.paths(), ["/f/quick-cards/state"]);
  assert.deepEqual(h.calls[0].body, {
    version: 1,
    handles: ["tee", "hat", "cap"],
  });
  assert.equal(h.calls[0].options.referrerPolicy, "no-referrer");
  const fr = words("fr").quick;
  assert.deepEqual(h.buttons(), [fr.notify, fr.preorder, null]);
  // The header link that merely looks like a card is left alone.
  assert.equal(h.doc.querySelectorAll("header [data-psi-quick]").length, 0);
  for (const button of h.doc.querySelectorAll("[data-psi-quick]")) {
    assert.equal(button.type, "button");
    assert.equal(button.getAttribute("aria-haspopup"), "dialog");
    assert.equal(button.closest("a"), null);
  }
  // Theme links are untouched.
  assert.equal(h.doc.querySelectorAll("#product-grid a").length, 6);

  // Cards added later (filters, infinite scroll) are picked up once.
  h.doc
    .getElementById("product-grid")
    .insertAdjacentHTML("beforeend", card("bag"));
  await tick(260);
  await h.show();
  assert.deepEqual(h.buttons(), [fr.notify, fr.preorder, null, fr.notify]);
  assert.equal(
    h.calls.filter((c) => c.path.endsWith("/state")).length,
    2,
    "known cards are not asked about again",
  );
  // Removing the block removes everything it added.
  h.doc.querySelector("prestockit-quick").remove();
  assert.equal(h.doc.querySelectorAll("[data-psi-quick]").length, 0);
  assert.equal(h.doc.querySelectorAll("[data-psi-card]").length, 0);
});

test("the dialog template supplies English fallbacks and stays inert until a card opens", async (t) => {
  const f = await fixture(t);
  const markup = cardsMarkup()
    .replace(/data-t-title="[^"]+"/, 'data-t-title="Translation missing"')
    .replace(/data-t-notify="[^"]+"/, 'data-t-notify=""');
  const h = await mount(t, f, markup);
  await h.show();
  assert.equal(h.dialog(), null);
  assert.equal(h.buttons()[0], "Notify me");
  h.doc.querySelector("[data-psi-quick]").click();
  assert.equal(h.dialog().querySelector("h2").textContent, "Choose an option");
  const legacy = await mount(
    t,
    f,
    markup.replace(/<template[\s\S]*?<\/template>/, ""),
  );
  await legacy.show();
  assert.deepEqual(legacy.buttons(), [null, null, null]);
});

test("the merchant can limit the buttons to preorders or to alerts", async (t) => {
  const f = await fixture(t);
  const only = await mount(t, f, cardsMarkup({ offer: "preorder" }, "es"));
  await only.show();
  assert.deepEqual(only.buttons(), [null, words("es").quick.preorder, null]);
  const alerts = await mount(
    t,
    f,
    cardsMarkup({ offer: "alert" }, "en.default"),
  );
  await alerts.show();
  assert.deepEqual(alerts.buttons(), [
    words("en.default").quick.notify,
    null,
    null,
  ]);
});

test("the theme is left untouched when the feature is off, the hint fails or the settings are unsafe", async (t) => {
  const off = await fixture(t, { flag: "0" });
  const a = await mount(t, off, cardsMarkup());
  await a.show();
  assert.deepEqual(a.paths(), ["/f/quick-cards/state"]);
  assert.deepEqual(a.buttons(), [null, null, null]);
  a.doc.querySelector("[data-psi-quick]").click();
  assert.equal(a.dialog(), null);

  const f = await fixture(t);
  for (const settings of [
    { proxy: "https://evil.example/apps/x" },
    { proxy: "/apps/stock-options/../x" },
    { cards: "li[" },
  ]) {
    const h = await mount(t, f, cardsMarkup(settings));
    await tick(20);
    assert.equal(h.calls.length, 0);
    assert.equal(h.doc.querySelectorAll("[data-psi-quick]").length, 0);
  }
});

test("a buyer picks a sold-out variant on a card and signs up for one alert", async (t) => {
  const f = await fixture(t);
  const h = await mount(t, f, cardsMarkup());
  await h.show();
  const opener = h.doc.querySelector("[data-psi-quick]");
  opener.click();
  await h.settle(() => !h.dialog().querySelector("select").closest("p").hidden);
  const dialog = h.dialog();
  assert.ok(dialog.hasAttribute("open"));
  assert.equal(
    dialog.getAttribute("aria-labelledby"),
    dialog.querySelector("h2").id,
  );
  const fr = words("fr");
  const select = dialog.querySelector("select");
  assert.equal(
    dialog.querySelector(`label[for="${select.id}"]`).textContent,
    fr.quick.variant,
  );
  assert.deepEqual(
    [...select.options].map((o) => [o.value, o.textContent]),
    [
      ["10", "S10 / Red · " + fr.quick.notify],
      ["11", "S11 / Red · " + fr.quick.notify],
    ],
  );
  assert.deepEqual(h.paths().slice(1), ["/f/quick-cards/options", "/cart"]);
  const email = dialog.querySelector("input[type=email]");
  assert.equal(email.closest("div").hidden, false);
  assert.equal(
    dialog.querySelector(`label[for="${email.id}"]`).textContent,
    fr.preorder.email,
  );
  assert.equal(
    doc(dialog, email.getAttribute("aria-describedby")).textContent,
    fr.preorder.disclosure,
  );
  // The preorder part stays hidden for an alert.
  assert.equal(
    dialog.querySelector("input[type=checkbox]").closest("div").hidden,
    true,
  );
  assert.equal(
    dialog.querySelector("a").getAttribute("href"),
    "https://shop.example.test/fr/products/tee",
  );

  // An empty address is refused by the browser, not sent.
  const send = email.closest("div").querySelector("button");
  send.click();
  await tick(10);
  assert.ok(!h.paths().includes("/subscribe"));
  select.value = "11";
  select.dispatchEvent(new h.w.Event("change"));
  email.value = " qa@example.test ";
  send.click();
  await h.settle(() => h.status() === fr.preorder.received);
  const sent = h.calls.find((c) => c.path.endsWith("/subscribe"));
  assert.deepEqual(sent.body, {
    id: "11",
    email: "qa@example.test",
    locale: "fr",
    version: 2,
  });
  // The private withdrawal code is shown as text, with where to use it.
  const code = dialog.querySelector("code");
  assert.match(code.textContent, /\S{8,}/);
  assert.equal(code.closest("p").hidden, false);
  assert.ok(code.closest("p").textContent.includes(fr.quick.withdraw));
  assert.equal(email.value, "");
  // The server stored it sealed, like a product-page signup.
  const row = f.d.one(
    "select email from alerts where shop=? and id='11'",
    shop,
  );
  assert.ok(row);
  assert.ok(!String(row.email).includes("qa@example.test"));
  // Nothing about the buyer is kept in the page.
  assert.doesNotMatch(h.doc.documentElement.outerHTML, /qa@example\.test/);

  // Closing returns focus to the card button.
  dialog.querySelector(".psi-quick-close").click();
  assert.ok(!dialog.hasAttribute("open"));
  assert.equal(h.doc.activeElement, opener);
});
const doc = (dialog, id) => dialog.ownerDocument.getElementById(id);

test("a card signup awaiting confirmation prompts the buyer and hides the neutral receipt", async (t) => {
  const f = await fixture(t, { env: { FEATURE_SIGNUP: "1" } });
  const h = await mount(t, f, cardsMarkup());
  await h.show();
  h.doc.querySelector("[data-psi-quick]").click();
  const email = () => h.dialog()?.querySelector("input[type=email]");
  await h.settle(() => email() && !email().closest("div").hidden);
  for (let attempt = 0; attempt < 2; attempt++) {
    email().value = "qa@example.test";
    email().closest("div").querySelector("button").click();
    await h.settle(() => !email().disabled);
    assert.equal(h.status(), words("fr").quick.confirm);
    const code = h.dialog().querySelector("code");
    assert.equal(code.closest("p").hidden, true);
    assert.equal(code.textContent, "");
    assert.equal(h.calls.at(-1).body.previousReceipt, undefined);
  }
  assert.equal(f.d.one("select count(*) n from signup_pending").n, 1);
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
});

test("a buyer preorders a chosen variant from a card after reading and accepting the terms", async (t) => {
  const f = await fixture(t);
  const h = await mount(t, f, cardsMarkup());
  await h.show();
  const fr = words("fr");
  h.doc.querySelectorAll("[data-psi-quick]")[1].click();
  const sale = () =>
    h.dialog().querySelector("input[type=checkbox]").closest("div");
  await h.settle(() => h.dialog() && !sale().hidden);
  const dialog = h.dialog();
  const select = dialog.querySelector("select");
  assert.deepEqual(
    [...select.options].map((o) => o.textContent),
    ["S20 / Red · " + fr.quick.preorder, "S21 / Red · " + fr.quick.preorder],
  );
  // The charge comes from Shopify's own rendering of the product page.
  const pageCall = h.calls.find((c) => c.path === "/fr/products/hat");
  assert.equal(pageCall.search, "?variant=20");
  assert.equal(pageCall.options.method, "GET");
  assert.equal(h.w.pwned, undefined, "the fetched page is never executed");
  const terms = dialog.querySelector("[aria-live=polite]");
  assert.equal(
    terms.textContent,
    `29,25 € EUR ${fr.preorder.each} ${fr.preorder.terms} 2099-09-01.`,
  );
  const ack = dialog.querySelector("input[type=checkbox]");
  assert.equal(ack.required, true);
  assert.equal(ack.getAttribute("aria-describedby"), terms.id);
  assert.ok(ack.closest("label").textContent.includes(fr.preorder.acknowledge));
  const buy = sale().querySelector("button");
  assert.equal(buy.textContent, fr.preorder.buy);
  assert.equal(buy.getAttribute("aria-describedby"), terms.id);

  // No acknowledgement, no cart write.
  buy.click();
  await tick(20);
  assert.ok(!h.paths().includes("/status"));

  // Changing the variant clears the acknowledgement and reads its own price.
  ack.checked = true;
  select.value = "21";
  select.dispatchEvent(new h.w.Event("change"));
  await h.settle(
    () =>
      !sale().hidden && h.calls.some((c) => c.search.includes("variant=21")),
  );
  assert.equal(ack.checked, false);
  assert.match(
    h.calls.find((c) => c.search.includes("variant=21")).search,
    /section_id=template--1__main/,
  );

  ack.checked = true;
  const quantity = dialog.querySelector("input[type=number]");
  quantity.value = "2";
  buy.click();
  await h.settle(() => h.navigations.length === 1);
  // Verified against the server again right before the cart write.
  const order = h.paths();
  assert.ok(order.indexOf("/status") > 0);
  assert.ok(order.indexOf("/status") < order.indexOf("/fr/cart/add.js"));
  const added = h.calls.find((c) => c.path === "/fr/cart/add.js");
  assert.deepEqual(added.body, {
    items: [
      {
        id: "21",
        quantity: 2,
        selling_plan: "77",
        properties: { _preorder_plan: "77", "Expected shipment": "2099-09-01" },
      },
    ],
  });
  assert.equal(h.calls.filter((c) => c.path === "/fr/cart/add.js").length, 1);
  assert.match(h.navigations[0], /navigation/i);
});

test("no verified price means no sale from the card", async (t) => {
  const f = await fixture(t);
  // The product template has no Preorder block, or it shows another product.
  for (const page of [
    () => "<html><body><main>No block here</main></body></html>",
    (product, id) => productPage("999", id),
    (product, id) => productPage(product, id, "78"),
    (product, id) => productPage(product, id, "77", " "),
    () => null,
  ]) {
    const h = await mount(t, f, cardsMarkup(), { page });
    await h.show();
    h.doc.querySelectorAll("[data-psi-quick]")[1].click();
    await h.settle(
      () => h.dialog() && h.status() === words("fr").quick.unavailable,
    );
    assert.equal(
      h.dialog().querySelector("input[type=checkbox]").closest("div").hidden,
      true,
    );
    assert.ok(!h.paths().includes("/fr/cart/add.js"));
    // The buyer still has a way forward.
    assert.equal(
      h.dialog().querySelector("a").getAttribute("href"),
      "https://shop.example.test/fr/products/hat",
    );
  }
});

test("a changed Liquid price needs fresh acknowledgement before a card can add the line", async (t) => {
  const f = await fixture(t);
  let price = "29,25 € EUR";
  const h = await mount(t, f, cardsMarkup(), {
    page: (product, id) => productPage(product, id, "77", price),
  });
  await h.show();
  h.doc.querySelectorAll("[data-psi-quick]")[1].click();
  const ack = h.dialog().querySelector("input[type=checkbox]");
  const sale = ack.closest("div");
  const buy = sale.querySelector("button");
  await h.settle(() => !sale.hidden);
  assert.match(sale.textContent, /29,25/);
  ack.checked = true;
  price = "39,00 € EUR";
  buy.click();
  await h.settle(() => !buy.disabled || h.navigations.length);
  assert.ok(!h.paths().includes("/fr/cart/add.js"));
  assert.equal(ack.checked, false);
  assert.match(sale.textContent, /39,00/);
  assert.equal(h.status(), words("fr").preorder.changed);
  ack.checked = true;
  buy.click();
  await h.settle(() => h.navigations.length);
  assert.equal(
    h.paths().filter((path) => path === "/fr/cart/add.js").length,
    1,
  );
});

test("a missing price on refresh stops the purchase and leaves the product link", async (t) => {
  const f = await fixture(t);
  let available = true;
  const h = await mount(t, f, cardsMarkup(), {
    page: (product, id) => (available ? productPage(product, id) : null),
  });
  await h.show();
  h.doc.querySelectorAll("[data-psi-quick]")[1].click();
  const ack = h.dialog().querySelector("input[type=checkbox]");
  const sale = ack.closest("div");
  await h.settle(() => !sale.hidden);
  available = false;
  ack.checked = true;
  sale.querySelector("button").click();
  await h.settle(() => h.status() === words("fr").quick.unavailable);
  assert.equal(sale.hidden, true);
  assert.ok(!h.paths().includes("/fr/cart/add.js"));
  assert.ok(h.dialog().querySelector("a").href.endsWith("/fr/products/hat"));
});

test("an offer that changed after the buyer agreed is not sold on the old terms", async (t) => {
  const f = await fixture(t);
  const h = await mount(t, f, cardsMarkup());
  await h.show();
  h.doc.querySelectorAll("[data-psi-quick]")[1].click();
  const sale = () =>
    h.dialog().querySelector("input[type=checkbox]").closest("div");
  await h.settle(() => h.dialog() && !sale().hidden);
  const ack = h.dialog().querySelector("input[type=checkbox]");
  ack.checked = true;
  // The merchant moves the ship date while the dialog is open.
  f.d.run(
    "update items set eta='2099-10-01' where shop=? and id in ('20','21')",
    shop,
  );
  sale().querySelector("button").click();
  await h.settle(() => h.status() === words("fr").preorder.changed);
  assert.ok(!h.paths().includes("/fr/cart/add.js"));
  assert.equal(h.navigations.length, 0);
  assert.equal(ack.checked, false);
  assert.match(
    h.dialog().querySelector("[aria-live=polite]").textContent,
    /2099-10-01/,
  );
});

test("an unconfirmed or failed cart write is reported and never repeated", async (t) => {
  const f = await fixture(t);
  for (const [cart, message] of [
    [
      () => ({
        ok: true,
        status: 200,
        json: async () => ({ items: [{ key: "k", variant_id: 20 }] }),
      }),
      "unconfirmed",
    ],
    [() => ({ ok: false, status: 422, json: async () => ({}) }), "cart"],
  ]) {
    const h = await mount(t, f, cardsMarkup(), { cart });
    await h.show();
    h.doc.querySelectorAll("[data-psi-quick]")[1].click();
    const sale = () =>
      h.dialog().querySelector("input[type=checkbox]").closest("div");
    await h.settle(() => h.dialog() && !sale().hidden);
    h.dialog().querySelector("input[type=checkbox]").checked = true;
    sale().querySelector("button").click();
    await h.settle(() => h.status() === words("fr").preorder[message]);
    await tick(30);
    // A write Shopify accepted is not offered again. A refused one is.
    const again = sale().querySelector("button");
    assert.equal(again.disabled, message === "unconfirmed");
    again.click();
    await tick(30);
    assert.equal(h.calls.filter((c) => c.path === "/fr/cart/add.js").length, 1);
    assert.equal(h.navigations.length, 0);
  }
});

test("quick checkout never skips a configured cart review that has not initialized", async (t) => {
  const f = await fixture(t);
  const h = await mount(
    t,
    f,
    cardsMarkup({ after: "checkout" }) + "<prestockit-cart></prestockit-cart>",
  );
  await h.show();
  h.doc.querySelectorAll("[data-psi-quick]")[1].click();
  const sale = () =>
    h.dialog().querySelector("input[type=checkbox]").closest("div");
  await h.settle(() => h.dialog() && !sale().hidden);
  const ack = h.dialog().querySelector("input[type=checkbox]");
  ack.checked = true;
  const buy = sale().querySelector("button");
  buy.click();
  await h.settle(
    () => h.navigations.length || h.status() === words("fr").preorder.cart,
  );
  assert.deepEqual(h.navigations, []);
  assert.equal(h.status(), words("fr").preorder.cart);
  assert.ok(h.dialog().open);
  assert.equal(ack.checked, false);
  assert.equal(buy.disabled, true);
  buy.click();
  assert.equal(h.paths().filter((p) => p === "/fr/cart/add.js").length, 1);
});

test("with the cart review block on the page the line is handed to it instead of leaving", async (t) => {
  const f = await fixture(t);
  const h = await mount(
    t,
    f,
    cardsMarkup({ after: "checkout" }) + "<prestockit-cart></prestockit-cart>",
  );
  const seen = [];
  h.doc.querySelector("prestockit-cart").review = (...args) => seen.push(args);
  await h.show();
  h.doc.querySelectorAll("[data-psi-quick]")[1].click();
  const sale = () =>
    h.dialog().querySelector("input[type=checkbox]").closest("div");
  await h.settle(() => h.dialog() && !sale().hidden);
  h.dialog().querySelector("input[type=checkbox]").checked = true;
  sale().querySelector("button").click();
  await h.settle(() => seen.length === 1);
  assert.deepEqual(seen[0], ["line-1", 1, "20", "77"]);
  assert.equal(h.navigations.length, 0);
  assert.ok(!h.dialog().hasAttribute("open"));
});

test("the theme's quick add opens the dialog for a preorder product only when the merchant opts in", async (t) => {
  const f = await fixture(t);
  const quickAdd = (handle) =>
    card(
      handle,
      `<form action="/fr/cart/add" method="post"><input type="hidden" name="id" value="1"><button type="submit" class="quick-add__submit">Add</button></form>`,
    );
  const markup = (settings) =>
    `<ul>${quickAdd("hat")}${quickAdd("cap")}${quickAdd("tee")}</ul>` +
    render(
      cardsBlock,
      "fr",
      defaults(cardsBlock.schema, { enabled: true, ...settings }),
    );
  const press = (h, index) => {
    const event = new h.w.Event("click", { bubbles: true, cancelable: true });
    h.doc.querySelectorAll(".quick-add__submit")[index].dispatchEvent(event);
    return event.defaultPrevented;
  };
  const off = await mount(t, f, markup({}));
  await off.show();
  assert.equal(press(off, 0), false);
  assert.equal(off.dialog(), null);

  const on = await mount(t, f, markup({ intercept: true }));
  await on.show();
  // In stock: the theme's own quick add keeps working.
  assert.equal(press(on, 1), false);
  // Sold out with alerts only: nothing to intercept.
  assert.equal(press(on, 2), false);
  assert.equal(on.dialog(), null);
  assert.equal(press(on, 0), true);
  await on.settle(() => on.dialog()?.hasAttribute("open"));
});

test("the featured product block shows one button and uses the charge Shopify rendered in the block", async (t) => {
  const f = await fixture(t);
  const settings = defaults(featuredBlock.schema, {
    enabled: true,
    productId: "6",
    url: "/fr/products/hat",
  });
  const inner =
    '<span hidden data-charge="20:77">31,00 € EUR</span><span hidden data-charge="21:77">32,00 € EUR</span>' +
    featuredBlock.liquid.match(/<button[^>]*data-psi-quick[^>]*><\/button>/)[0];
  const h = await mount(t, f, render(featuredBlock, "es", settings, inner), {
    lang: "es",
    page: (product, id) => productPage(product, id, "77", "35,00 € EUR"),
  });
  // A standalone section can be zero-height until its only button is
  // revealed. Its first hint must not require an intersection notification.
  const es = words("es");
  await h.settle(() => h.buttons()[0] === es.quick.preorder);
  assert.deepEqual(h.buttons(), [es.quick.preorder]);
  await h.show();
  assert.equal(h.calls.length, 1);
  assert.deepEqual(h.calls[0].body, { version: 1, handles: ["hat"] });
  h.doc.querySelector("[data-psi-quick]").click();
  const sale = () =>
    h.dialog().querySelector("input[type=checkbox]").closest("div");
  await h.settle(() => h.dialog() && !sale().hidden);
  assert.equal(
    h.dialog().querySelector("[aria-live=polite]").textContent,
    `31,00 € EUR ${es.preorder.each} ${es.preorder.terms} 2099-09-01.`,
  );
  assert.ok(!h.paths().some((p) => p.startsWith("/fr/products/")));

  // Submission must read the product page even with a locally rendered price.
  const ack = h.dialog().querySelector("input[type=checkbox]");
  const buy = sale().querySelector("button");
  ack.checked = true;
  buy.click();
  await h.settle(() => !buy.disabled || h.navigations.length);
  assert.ok(!h.paths().includes("/fr/cart/add.js"));
  assert.equal(h.status(), es.preorder.changed);
  assert.equal(ack.checked, false);
  assert.match(sale().textContent, /35,00/);

  // A block connected to another product than the hint shows nothing.
  const wrong = await mount(
    t,
    f,
    render(featuredBlock, "es", { ...settings, productId: "7" }, inner),
  );
  await wrong.show();
  assert.deepEqual(wrong.buttons(), [null]);
});

test("a product with one unnamed variant skips the variant choice", async (t) => {
  const f = await fixture(t);
  const h = await mount(
    t,
    f,
    `<ul>${card("bag")}</ul>` +
      render(cardsBlock, "fr", defaults(cardsBlock.schema, { enabled: true })),
  );
  await h.show();
  h.doc.querySelector("[data-psi-quick]").click();
  const email = () => h.dialog()?.querySelector("input[type=email]");
  await h.settle(() => email() && !email().closest("div").hidden);
  assert.equal(h.dialog().querySelector("select").closest("p").hidden, true);
  assert.equal(h.dialog().querySelector("select").value, "40");
});

test("when nothing can be offered any more the dialog says so and links to the product", async (t) => {
  const f = await fixture(t);
  const h = await mount(t, f, cardsMarkup());
  await h.show();
  // Stock arrives between the hint and the click.
  f.d.run("update items set stock=9 where shop=? and id in ('10','11')", shop);
  h.doc.querySelector("[data-psi-quick]").click();
  await h.settle(() => h.dialog() && h.status() === words("fr").quick.none);
  assert.equal(h.dialog().querySelector("select").closest("p").hidden, true);
  assert.ok(h.dialog().querySelector("a").href.endsWith("/fr/products/tee"));
});

test("with Apply market rules on, the cards follow the buyer's market: its date, its wording, and no quick-add where it is closed", async (t) => {
  const f = await fixture(t, {
    markets: true,
    env: { FEATURE_MARKETS: "1" },
  });
  const market = (key, countries, preorder, days, note) =>
    f.d.run(
      `insert into markets_markets(shop,key,name,countries,preorder,delay_days,note_en,note_fr)
       values(?,?,?,?,?,?,?,?)`,
      shop,
      key,
      key,
      JSON.stringify(countries),
      preorder,
      days,
      note,
      note && "Expédié de Lyon.",
    );
  market("europe", ["FR"], 1, 10, "Ships from Lyon.");
  market("canada", ["CA"], 0, 0, "");
  const fr = words("fr");

  // France: ten more ship days. The dialog states the market date and the
  // market wording, and the cart line carries the same date.
  const h = await mount(
    t,
    f,
    cardsMarkup({ market_rules: true, country: "FR" }),
  );
  await h.show();
  assert.deepEqual(h.buttons(), [fr.quick.notify, fr.quick.preorder, null]);
  h.doc.querySelectorAll("[data-psi-quick]")[1].click();
  const sale = () =>
    h.dialog().querySelector("input[type=checkbox]").closest("div");
  await h.settle(() => h.dialog() && !sale().hidden);
  const dialog = h.dialog();
  assert.equal(
    dialog.querySelector("[aria-live=polite]").textContent,
    `29,25 € EUR ${fr.preorder.each} ${fr.preorder.terms} 2099-09-11. Expédié de Lyon.`,
  );
  dialog.querySelector("input[type=checkbox]").checked = true;
  sale().querySelector("button").click();
  await h.settle(() => h.navigations.length === 1);
  assert.deepEqual(
    h.calls.find((c) => c.path === "/fr/cart/add.js").body.items[0].properties,
    { _preorder_plan: "77", "Expected shipment": "2099-09-11" },
  );
  // Every request to the app went through the market path, and the price
  // came from Shopify's own page for the buyer's market, never from the app.
  const app = h.calls.filter((c) => c.path.startsWith("/apps/"));
  assert.ok(app.length >= 4);
  for (const call of app)
    assert.ok(
      call.path.startsWith("/apps/stock-options/f/markets/c/FR/"),
      call.path,
    );
  assert.ok(h.calls.some((c) => c.path === "/fr/products/hat"));

  // Canada takes no preorders: the hat has no quick button at all.
  const closed = await mount(
    t,
    f,
    cardsMarkup({ market_rules: true, country: "CA" }),
  );
  await closed.show();
  assert.deepEqual(closed.buttons(), [fr.quick.notify, null, null]);

  // A proxy path that is not the market path is refused by the script.
  const unsafe = await mount(
    t,
    f,
    cardsMarkup({ market_rules: true, country: "FR/../x" }),
  );
  await tick(50);
  assert.equal(unsafe.calls.length, 0);
  assert.deepEqual(unsafe.buttons(), []);
});
