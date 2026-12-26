// One market answer for every storefront block: the product page (/status),
// the cart review and quick dialog (/cart), collection and featured badges
// (/badges) and the quick card hints (/f/quick-cards/state) all reach the
// server through <proxy>/f/markets/c/<country>/ and get the same decision,
// the same ship date and the same wording.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { shop, wired } from "../_wiring/fixture.mjs";

const eta = "2099-03-01";
const noon = (date) => Date.parse(date + "T12:00Z");

function setup(t, env = {}) {
  const f = wired(t, ["markets", "quick-cards", "sms", "alert-triggers"], [], {
    env,
  });
  const now = Date.now();
  f.d.run("insert into catalog_health values(?,?,?,'ready')", shop, now, now);
  // Product 77 "shirt": two live preorder variants, 42 and 43.
  for (const [id, plan] of [
    ["42", "123"],
    ["43", "124"],
  ]) {
    f.d.run(
      `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,product_gid,has_group,plan,eta,groupid)
       values(?,?,'Shirt','https://example.test/products/shirt',0,'CONTINUE',1,2,'gid://shopify/Product/77',1,?,?,'g')`,
      shop,
      id,
      plan,
      eta,
    );
    f.d.run(
      "insert into catalog_meta(shop,id,template,group_ref,handle,options) values(?,?,'product','g','shirt','[]')",
      shop,
      id,
    );
    f.d.run("insert into protections values(?,?)", shop, id);
  }
  // Product 78 "mug": one sold-out variant with restock alerts.
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,product_gid,has_group)
     values(?,'50','Mug','https://example.test/products/mug',0,'DENY',0,1,'gid://shopify/Product/78',0)`,
    shop,
  );
  f.d.run(
    "insert into catalog_meta(shop,id,template,handle,options) values(?,'50','product','mug','[]')",
    shop,
  );
  const market = (key, countries, patch = {}) =>
    f.d.run(
      `insert into markets_markets(shop,key,name,countries,preorder,delay_days,signup,note_en,note_fr)
       values(?,?,?,?,?,?,?,?,?)`,
      shop,
      key,
      key,
      JSON.stringify(countries),
      patch.preorder ?? 1,
      patch.delayDays ?? 0,
      patch.signup ?? 1,
      patch.note ?? "",
      patch.noteFr ?? "",
    );
  const offer = (key, id, preorder, date = null) =>
    f.d.run(
      "insert into markets_offers(shop,market,id,preorder,eta) values(?,?,?,?,?)",
      shop,
      key,
      id,
      preorder,
      date,
    );
  const at = (country, route) =>
    (country ? "f/markets/c/" + country + "/" : "") + route;
  const ask = {
    status: async (country, id) =>
      (await f.proxy(at(country, "status"), { version: 2, id }).expect(200))
        .body,
    cart: async (country, variants = ["42", "43", "50"]) =>
      (await f.proxy(at(country, "cart"), { version: 2, variants }).expect(200))
        .body,
    badges: async (country, products = ["77", "78"]) =>
      (
        await f
          .proxy(at(country, "badges"), { version: 2, products })
          .expect(200)
      ).body,
    cards: async (country, handles = ["shirt", "mug"]) =>
      (
        await f
          .proxy(at(country, "f/quick-cards/state"), { version: 1, handles })
          .expect(200)
      ).body,
  };
  return { ...f, market, offer, ask };
}

test("badges, quick cards, the cart and the product page give one market answer", async (t) => {
  const f = setup(t);
  f.market("europe", ["DE", "FR"], {
    delayDays: 10,
    note: "Ships from Lyon.",
    noteFr: "Expédié de Lyon.",
  });
  f.market("canada", ["CA"], { preorder: 0, signup: 0 });
  f.market("uk", ["GB"]);
  // In the UK variant 43 is closed and variant 42 has its own later date.
  f.offer("uk", "43", 0);
  f.offer("uk", "42", null, "2099-04-01");

  // Without the market path every block gets the offer's own answer.
  const plain = {
    status: await f.ask.status(null, "42"),
    cart: await f.ask.cart(null),
    badges: await f.ask.badges(null),
    cards: await f.ask.cards(null),
  };
  assert.equal(plain.status.eta, eta);
  assert.equal(plain.status.market, undefined);
  assert.equal(plain.cart.market, undefined);
  assert.equal(plain.badges.market, undefined);
  assert.deepEqual(plain.badges.badges, [
    { product: "77", partial: false, ends: noon(eta) },
  ]);
  assert.deepEqual(
    plain.cards.products.map(({ handle, preorder, alert }) => [
      handle,
      preorder,
      alert,
    ]),
    [
      ["shirt", true, false],
      ["mug", false, true],
    ],
  );

  // Europe: ten more ship days and its own wording, on every block.
  const wording = {
    en: "Ships from Lyon.",
    fr: "Expédié de Lyon.",
    es: "Ships from Lyon.",
  };
  const late = "2099-03-11";
  const status = await f.ask.status("DE", "42");
  assert.equal(status.eta, late);
  assert.deepEqual(status.market.notes, wording);
  const cart = await f.ask.cart("DE");
  assert.deepEqual(
    cart.variants.map((line) => [line.id, line.mode, line.eta]),
    [
      ["42", "preorder", late],
      ["43", "preorder", late],
      ["50", "alert", undefined],
    ],
  );
  // The date the Preorder block writes on the cart line (from /status) is
  // the date the Cart review block compares it with (from /cart): a market
  // with extra ship days and the cart review now agree.
  assert.equal(cart.variants[0].eta, status.eta);
  assert.deepEqual(cart.market, { key: "europe", notes: wording });
  const badges = await f.ask.badges("DE");
  assert.deepEqual(badges.badges, [
    { product: "77", partial: false, ends: noon(late) },
  ]);
  assert.deepEqual(badges.market, { key: "europe", notes: wording });
  assert.deepEqual(
    (await f.ask.cards("DE")).products.map((p) => [p.handle, p.preorder]),
    [
      ["shirt", true],
      ["mug", false],
    ],
  );

  // Canada: no preorders and no signups. No badge, no quick button, no
  // quick-add from the cart answer, no offer on the product page.
  assert.equal((await f.ask.status("CA", "42")).mode, "blocked");
  assert.deepEqual((await f.ask.badges("CA")).badges, []);
  assert.deepEqual((await f.ask.cards("CA")).products, []);
  assert.deepEqual((await f.ask.cart("CA")).variants, [
    { id: "42", mode: "blocked" },
    { id: "43", mode: "blocked" },
    { id: "50", mode: "native" },
  ]);
  const mug = await f.ask.status("CA", "50");
  assert.equal(mug.mail, false);
  assert.deepEqual(mug.market.closed, ["signup"]);

  // The UK: a per-variant exception reaches the cards too. One variant is
  // closed, so the badge says "partial", and it lasts until the open
  // variant's own market date.
  assert.deepEqual((await f.ask.badges("GB")).badges, [
    { product: "77", partial: true, ends: noon("2099-04-01") },
  ]);
  assert.deepEqual(
    (await f.ask.cart("GB")).variants.slice(0, 2).map((l) => [l.mode, l.eta]),
    [
      ["preorder", "2099-04-01"],
      ["blocked", undefined],
    ],
  );
  assert.equal((await f.ask.status("GB", "43")).mode, "blocked");
  assert.equal((await f.ask.status("GB", "42")).eta, "2099-04-01");
  assert.equal(
    (await f.ask.cards("GB")).products.find((p) => p.handle === "shirt")
      .preorder,
    true,
  );
  // Both variants closed there: the quick card and the badge go.
  f.offer("uk", "44", 0);
  f.d.run("update markets_offers set preorder=0,eta=null where id='42'");
  assert.deepEqual((await f.ask.badges("GB")).badges, []);
  assert.deepEqual(
    (await f.ask.cards("GB")).products.map((p) => p.handle),
    ["mug"],
  );
});

test("the market path only narrows: built-in validation, limits and routing still apply", async (t) => {
  const f = setup(t);
  f.market("canada", ["CA"], { preorder: 0 });
  const signed = (method, path) =>
    request(f.app)[method](
      "/proxy/" + path + "?shop=" + shop + "&signature=good",
    );
  // The route's own validation answers behind the market path.
  await f.proxy("f/markets/c/CA/badges", { version: 1 }).expect(400);
  await f
    .proxy("f/markets/c/CA/f/quick-cards/state", { version: 2 })
    .expect(400);
  // Unsigned requests never reach the feature.
  await request(f.app)
    .post("/proxy/f/markets/c/CA/f/quick-cards/state?shop=" + shop)
    .send({ version: 1, handles: ["shirt"] })
    .expect(401);
  // Another feature's route passes through unchanged: the variant list of
  // the quick dialog, and the text alert block's GET.
  const options = await f
    .proxy("f/markets/c/CA/f/quick-cards/options", {
      version: 1,
      product: "77",
    })
    .expect(200);
  assert.deepEqual(
    options.body.variants.map((v) => v.id),
    ["42", "43"],
  );
  const config = await signed("get", "f/markets/c/US/f/sms/config").expect(200);
  assert.equal(config.body.enabled, false);
  // Never back into the market path, to an unknown feature, or out of the
  // feature routes.
  await f.proxy("f/markets/c/CA/f/markets/c/DE/status", {}).expect(404);
  await f.proxy("f/markets/c/CA/f/nothing/state", {}).expect(404);
  await f.proxy("f/markets/c/CA/f/quick-cards/%2e%2e/status", {}).expect(404);
  await f.proxy("f/markets/c/CA/admin", {}).expect(404);
  // A country that is not a country is no market, never an error.
  const odd = await f.ask.badges("zzz");
  assert.equal(odd.market.key, null);
  assert.equal(odd.badges.length, 1);
});

test("with FEATURE_MARKETS off the market path does not exist and the blocks' plain path is unchanged", async (t) => {
  const f = setup(t, { FEATURE_MARKETS: "0" });
  f.market("canada", ["CA"], { preorder: 0, signup: 0 });
  await f
    .proxy("f/markets/c/CA/badges", { version: 2, products: ["77"] })
    .expect(404);
  await f
    .proxy("f/markets/c/CA/f/quick-cards/state", {
      version: 1,
      handles: ["shirt"],
    })
    .expect(404);
  assert.equal((await f.ask.badges(null)).badges.length, 1);
  assert.equal((await f.ask.cards(null)).products.length, 2);
  assert.equal((await f.ask.cart(null)).variants[2].mode, "alert");
});

// The Cart review block, the shipped script and the real server together.
async function review(t, f, { country, shipment }) {
  const read = (file) =>
    readFileSync(
      new URL("../../extensions/preorder/" + file, import.meta.url),
      "utf8",
    );
  const words = JSON.parse(read("locales/en.default.json"));
  const markup = read("blocks/cart-review.liquid")
    .split("{% schema")[0]
    // "Apply market rules": what Liquid prints for the buyer's country.
    .replace(
      /{% if block\.settings\.market_rules %}.*?{% endif %}/,
      country ? "/f/markets/c/" + country : "",
    )
    .replace(/{%.*?%}/g, "")
    .replace(
      /{{ '([\w]+)\.([\w]+)' \| t \| escape }}/g,
      (_, group, key) => words[group][key],
    )
    .replace("{{ routes.root_url | escape }}", "/")
    .replace("{{ routes.cart_url | escape }}", "/cart")
    .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options")
    .replace("{{ block.shopify_attributes }}", "");
  const w = new JSDOM(
    '<html lang="en"><body><form action="/cart" method="post"><button name="checkout">Checkout</button></form>' +
      markup,
    {
      url: "https://store.example.test/cart",
      runScripts: "outside-only",
      pretendToBeVisual: true,
    },
  ).window;
  t.after(() => w.close());
  const dialog = w.document.querySelector("dialog");
  if (!dialog.showModal) dialog.showModal = () => (dialog.open = true);
  if (!dialog.close) dialog.close = () => (dialog.open = false);
  const calls = [];
  w.fetch = async (path, options) => {
    calls.push(path);
    if (path === "/cart.js")
      return Response.json({
        currency: "EUR",
        total_price: 3600,
        items: [
          {
            variant_id: 42,
            key: "42:active",
            quantity: 2,
            title: "Shirt",
            handle: "shirt",
            final_line_price: 3600,
            selling_plan_allocation: { selling_plan: { id: 123 } },
            properties: {
              _preorder_plan: "123",
              "Expected shipment": shipment,
            },
          },
        ],
      });
    const prefix = "/apps/stock-options/";
    assert.ok(path.startsWith(prefix), path);
    const answer = await f.proxy(
      path.slice(prefix.length),
      JSON.parse(options.body),
    );
    return new Response(answer.text, { status: answer.status });
  };
  w.eval(read("assets/review.js"));
  await new Promise((resolve) => setTimeout(resolve, 8));
  await w.document
    .querySelector("prestockit-cart")
    .review("42:active", 2, "42", "123");
  return {
    calls,
    canPay: !dialog.querySelector("[data-continue]").hidden,
    text: dialog.textContent,
  };
}

test("the Cart review block accepts a market ship date when it applies market rules too", async (t) => {
  const f = setup(t);
  f.market("europe", ["DE"], { delayDays: 10 });
  // What the Preorder block wrote on the line for a German buyer.
  const { eta: shipment } = await f.ask.status("DE", "42");
  assert.equal(shipment, "2099-03-11");
  // With the setting on, the review reads the same market answer: the
  // line is current and checkout is offered.
  const market = await review(t, f, { country: "DE", shipment });
  assert.deepEqual(market.calls, [
    "/cart.js",
    "/apps/stock-options/f/markets/c/DE/cart",
  ]);
  assert.equal(market.canPay, true);
  assert.match(market.text, /2099-03-11/);
  // Without it the review compares with the offer's own date and reports
  // the line as changed: the setting belongs on in every block.
  const plain = await review(t, f, { country: null, shipment });
  assert.deepEqual(plain.calls, ["/cart.js", "/apps/stock-options/cart"]);
  assert.equal(plain.canPay, false);
  // A line that carries the offer's date in a market with a later date is
  // not current either: the buyer was not shown the market date.
  const stale = await review(t, f, { country: "DE", shipment: eta });
  assert.equal(stale.canPay, false);
  // A buyer whose market is closed cannot pay for the line from the review.
  f.market("canada", ["CA"], { preorder: 0 });
  const closed = await review(t, f, { country: "CA", shipment: eta });
  assert.equal(closed.canPay, false);
});
