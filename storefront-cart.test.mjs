import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync, readdirSync } from "node:fs";
import {
  budget,
  checkBudget,
  eagerTotal,
  total,
} from "./extensions/storefront-source/budget.mjs";
import { JSDOM, VirtualConsole } from "jsdom";
import { createHmac } from "node:crypto";
import request from "supertest";
import { build } from "./server.js";
const read = (file) => readFileSync("extensions/preorder/" + file, "utf8");
const script = read("assets/review.js");
const template = read("blocks/cart-review.liquid");
const route = "/fr-ca/cart";
const proxy = "/apps/stock-options/cart";
const time = Date.parse("2098-12-01T16:00Z");
const dates = { 42: "2099-01-01", 43: "2099-02-03" };
const plans = { 42: "123", 43: "321" };
const ordinary = () => ({
  variant_id: 100,
  key: "100:ordinary",
  quantity: 1,
  title: "Hat",
  final_line_price: 1275,
  properties: { gift: "synthetic-only" },
});
const current = (id = 42) => ({
  variant_id: id,
  key: id + ":active",
  quantity: 2,
  title: "Shirt " + id,
  handle: "shirt",
  final_line_price: 3600,
  selling_plan_allocation: { selling_plan: { id: Number(plans[id]) } },
  properties: { _preorder_plan: plans[id], "Expected shipment": dates[id] },
});
const eligible = (id) =>
  plans[id]
    ? { id, mode: "preorder", plan: plans[id], eta: dates[id] }
    : { id, mode: "native" };
const stock = () => ({
  currency: "CAD",
  total_price: 4567,
  items: [ordinary(), current()],
  token: "synthetic-private-token",
});
const wait = () => new Promise((r) => setTimeout(r, 8));
const form =
  '<form action="/fr-ca/cart" method="post"><button name="checkout">Native checkout</button></form>';
function render(locale) {
  const words = JSON.parse(read("locales/" + locale + ".json"));
  return template
    .split("{% schema")[0]
    .replace(/{%.*?%}/g, "")
    .replace(/{{ '([\w]+)\.([\w]+)' \| t \| escape }}/g, (_, group, key) => {
      assert.ok(words[group][key]);
      return words[group][key];
    })
    .replace("{{ routes.root_url | escape }}", "/fr-ca")
    .replace("{{ routes.cart_url | escape }}", route)
    .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options")
    .replace("{{ block.shopify_attributes }}", "");
}
async function mount(t, extend = {}) {
  const h = {
    cart: stock(),
    reply: (ids) => ({ serverNow: time, variants: ids.map(eligible) }),
    calls: [],
    ...extend,
  };
  const w = new JSDOM(
    '<html lang="en-CA"><body><aside>' +
      form +
      "</aside>" +
      render(h.locale || "en.default"),
    {
      url: "https://store.example.test/fr-ca/cart",
      runScripts: "outside-only",
      pretendToBeVisual: true,
      virtualConsole: h.virtualConsole,
    },
  ).window;
  const doc = w.document;
  t.after(() => w.close());
  const dialog = doc.querySelector("dialog");
  if (!dialog.showModal) dialog.showModal = () => (dialog.open = true);
  if (!dialog.close)
    dialog.close = () => {
      dialog.open = false;
      dialog.dispatchEvent(new w.Event("close"));
    };
  w.fetch = async (path, options) => {
    const body = options.body && JSON.parse(options.body);
    h.calls.push({ path, body, options });
    if (path === route + ".js") return Response.json(h.cart);
    if (path === proxy) {
      const value = await h.reply(body.variants, body);
      return value instanceof Response ? value : Response.json(value);
    }
    if (path === route + "/change.js")
      return h.change?.(body) ?? new Response(null, { status: 422 });
    throw Error();
  };
  h.prepare?.(w);
  w.eval(script);
  await wait();
  const review = doc.querySelector("prestockit-cart");
  const rows = () => [...dialog.querySelectorAll("li")];
  const pay = dialog.querySelector("[data-continue]");
  const refresh = async () => {
    dialog.querySelector("[data-refresh]").click();
    await wait();
  };
  return Object.assign(h, {
    w,
    doc,
    review,
    dialog,
    rows,
    pay,
    refresh,
    remove: async (index) => {
      rows()[index].querySelector("button").click();
      await wait();
    },
  });
}
const writes = (h) =>
  h.calls.filter((r) => r.options.method === "POST" && r.path !== proxy);

test("PS-07-03/04/05 opt-in controls stay off by default and the entire theme script budget is checked", () => {
  const schema = (liquid) =>
    JSON.parse(liquid.split("{% schema %}")[1].split("{% endschema %}")[0]);
  assert.equal(schema(template).target, "body");
  // Shopify loads a shared asset once. Either block may also be mounted alone.
  assert.equal(schema(template).javascript, "review.js");
  assert.equal(schema(read("blocks/offer.liquid")).javascript, "review.js");
  assert.match(template, /^{% if block.settings.review %}/);
  assert.equal(
    schema(template).settings.find((s) => s.id === "review").default,
    false,
  );
  assert.equal(
    schema(read("blocks/collection-badge.liquid")).settings.find(
      (s) => s.id === "redirect",
    ).default,
    false,
  );
  for (const locale of ["en.default", "fr", "es"])
    assert.doesNotMatch(render(locale), /{{|undefined/);
  // Every shipped script needs a budget of its own, and all of them together
  // stay inside the documented total (extensions/storefront-source/budget.mjs).
  const files = Object.fromEntries(
    readdirSync("extensions/preorder/assets")
      .filter((x) => x.endsWith(".js"))
      .map((x) => [x.slice(0, -3), read("assets/" + x)]),
  );
  assert.deepEqual(Object.keys(files).sort(), Object.keys(budget).sort());
  const totals = checkBudget(files);
  assert.ok(totals.eager <= eagerTotal && totals.total <= total);
});

test("PS-07-02/05 stale ordinary line and preorder of the same variant remain distinct. Only variant IDs leave the shop", async (t) => {
  const old = {
    ...ordinary(),
    key: "42:before",
    variant_id: 42,
    title: "Old size",
  };
  const h = await mount(t);
  h.cart.items.unshift(old);
  await h.review.review("42:active", 2, "42", "123");
  assert.equal(h.pay.hidden, true);
  assert.equal(h.rows().length, 2);
  assert.equal(h.rows()[0].querySelector("button").hidden, false);
  assert.match(h.rows()[0].textContent, /no longer current/);
  assert.equal(h.rows()[1].querySelector("button").hidden, true);
  assert.equal(
    h.rows()[1].querySelector("a").pathname,
    "/fr-ca/products/shirt",
  );
  assert.deepEqual(
    h.calls.map((c) => c.path),
    [route + ".js", proxy],
  );
  assert.deepEqual(h.calls[1].body, { version: 2, variants: ["42", "100"] });
  assert.ok(
    h.calls.every(
      (c) =>
        c.options.mode === "same-origin" &&
        c.options.redirect === "error" &&
        c.options.referrerPolicy === "no-referrer" &&
        c.options.cache === "no-store",
    ),
  );
  assert.deepEqual(writes(h), []);
});

test("PS-07-06/07/08 native totals and plan dates follow each line after quantity, ordering and removal changes", async (t) => {
  const h = await mount(t);
  h.cart.items.unshift(current(43));
  h.cart.items[0].title = "<img src='bad'>";
  await h.review.review("42:active", 2, "42", "123");
  assert.equal(h.pay.hidden, false);
  assert.deepEqual(
    h.rows().map((r) => r.querySelector("p").textContent),
    [
      "Pay in full today. Expected ship date 2099-02-03",
      "Pay in full today. Expected ship date 2099-01-01",
    ],
  );
  assert.equal(h.dialog.querySelector("img"), null);
  h.cart.items[1].quantity = 4;
  h.cart.total_price = 6666;
  h.cart.items.reverse();
  h.pay.click();
  await wait();
  assert.equal(h.pay.hidden, true);
  assert.match(h.dialog.querySelector("[role=status]").textContent, /changed/);
  assert.deepEqual(writes(h), []);
  await h.refresh();
  assert.match(h.dialog.textContent, /66\.66/);
  assert.match(h.rows()[0].textContent, /2099-01-01/);
  h.cart.items.shift();
  await h.refresh();
  assert.equal(h.rows().length, 1);
  assert.match(h.rows()[0].textContent, /2099-02-03/);
  assert.equal(h.pay.hidden, true);
  assert.equal(h.w.localStorage.length + h.w.sessionStorage.length, 0);
});

test("a retained preorder paused after review blocks checkout even when Shopify's cart is unchanged", async (t) => {
  const navigations = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => navigations.push(error.message));
  const h = await mount(t, { virtualConsole });
  h.cart.items.push(current(43));
  const before = structuredClone(h.cart);
  await h.review.review("42:active", 2, "42", "123");
  assert.equal(h.pay.hidden, false);
  h.reply = (ids) => ({
    serverNow: time,
    variants: ids.map((id) =>
      id === "43" ? { id, mode: "blocked" } : eligible(id),
    ),
  });
  h.pay.click();
  await wait();
  assert.equal(h.pay.hidden, true);
  assert.deepEqual(
    h.rows().map((row) => row.querySelector("button").hidden),
    [true, false],
  );
  assert.deepEqual(writes(h), []);
  assert.deepEqual(h.cart, before);
  assert.deepEqual(navigations, []);
});

test("PS-07-09 replacing a drawer three times leaves one current trigger and removing the embed preserves checkout", async (t) => {
  const h = await mount(t);
  for (let i = 0; i < 3; i++) {
    const drawer = h.doc.querySelector("aside");
    drawer.innerHTML = i === 1 ? drawer.innerHTML : form;
    await wait();
    const controls = h.doc.querySelectorAll("[data-psi-review]");
    assert.equal(controls.length, 1);
    assert.equal(controls[0].type, "button");
    controls[0].click();
    await wait();
    assert.equal(h.pay.hidden, true);
    h.dialog.close();
  }
  assert.equal(h.calls.filter((c) => c.path === proxy).length, 3);
  h.review.remove();
  await wait();
  assert.equal(h.doc.querySelector("[data-psi-review]"), null);
  assert.equal(h.doc.querySelector("aside").innerHTML, form);
});

test("PS-07-02/10 wrong variant plan, missing allocation, changed date, expired cutoff and retired plan withhold checkout", async (t) => {
  const h = await mount(t);
  for (const patch of [
    (s) => (s.plan = "321"),
    (s) => (s.eta = "2099-06-01"),
    (s) => (s.ends = time),
    (s) => (s.mode = "native"),
    (s) => (s.mode = "blocked"),
    () => delete h.cart.items[1].selling_plan_allocation,
  ]) {
    h.cart = stock();
    const item = eligible("42");
    patch(item);
    if (item.mode !== "preorder") {
      delete item.eta;
      delete item.plan;
    }
    h.reply = (ids) => ({
      serverNow: time,
      variants: ids.map((id) => (id === "42" ? item : eligible(id))),
    });
    await h.review.review("42:active", 2, "42", "123");
    assert.equal(h.pay.hidden, true);
    assert.equal(h.rows()[0].querySelector("button").hidden, false);
  }
  assert.deepEqual(writes(h), []);
});

test("PS-07-14 outages and partial data never offer the widget handoff or removal, native forms survive", async (t) => {
  const h = await mount(t);
  for (const bad of [
    new Response(null, { status: 503 }),
    { serverNow: time, variants: [eligible("42")] },
    { serverNow: time, variants: [eligible("42"), eligible("42")] },
    { serverNow: time, variants: [eligible("42"), eligible("43")] },
  ]) {
    h.reply = () => bad;
    await h.review.review("42:active", 2, "42", "123");
    assert.equal(h.pay.hidden, true);
    assert.equal(h.rows().length, 0);
    assert.match(h.dialog.textContent, /couldn’t verify/);
    assert.equal(h.doc.querySelector("[name=checkout]").disabled, false);
  }
  h.cart.items = Array.from({ length: 51 }, (_, i) => ({
    ...ordinary(),
    key: i + ":key",
    variant_id: i + 1,
  }));
  h.calls.length = 0;
  await h.refresh();
  assert.deepEqual(
    h.calls.map((c) => c.path),
    [route + ".js"],
  );
  assert.equal(h.pay.hidden, true);
});

test("PS-07-16 changed cart or restored allocation prevents a stale removal. Ambiguous response never retries", async (t) => {
  const h = await mount(t);
  h.cart.items[1].properties["Expected shipment"] = "2099-02-01";
  await h.review.review("42:active", 2, "42", "123");
  h.cart.items[0].quantity = 9;
  await h.remove(0);
  assert.match(h.dialog.textContent, /changed/);
  assert.deepEqual(writes(h), []);
  await h.refresh();
  h.reply = (ids) => ({
    serverNow: time,
    variants: ids.map((id) => ({ ...eligible(id), eta: "2099-02-01" })),
  });
  await h.remove(0);
  assert.deepEqual(writes(h), []);
  h.reply = (ids) => ({ serverNow: time, variants: ids.map(eligible) });
  await h.refresh();
  h.change = () => {
    throw Error("response lost");
  };
  await h.remove(0);
  assert.deepEqual(
    writes(h).map((r) => r.body),
    [{ id: "42:active", quantity: 0 }],
  );
  assert.match(h.dialog.textContent, /couldn’t verify/);
  assert.equal(h.rows().length, 0);
  assert.equal(h.cart.items[0].quantity, 9);
});

test("PS-07-16 closing during a delayed status check cancels removal before the write", async (t) => {
  const h = await mount(t);
  h.cart.items[1].properties._preorder_plan = "expired";
  await h.review.review("42:active", 2, "42", "123");
  let release;
  h.reply = (ids) =>
    new Promise((resolve) => {
      release = () => resolve({ serverNow: time, variants: ids.map(eligible) });
    });
  await h.remove(0);
  h.dialog.close();
  release();
  await wait();
  assert.deepEqual(writes(h), []);
});

test("PS-07-16 a pending removal cannot be sent twice, even after reopening", async (t) => {
  const h = await mount(t);
  h.cart.items[1].properties._preorder_plan = "expired";
  await h.review.review();
  let release;
  h.change = () =>
    new Promise((resolve) => {
      release = () => resolve(new Response(null, { status: 422 }));
    });
  await h.remove(0);
  assert.equal(writes(h).length, 1);
  assert.equal(h.rows().length, 0);
  h.dialog.close();
  await h.review.review();
  await h.remove(0);
  release();
  await wait();
  assert.equal(writes(h).length, 1);
  await h.refresh();
  assert.equal(h.rows().length, 1);
  assert.equal(h.pay.hidden, true);
});

test("PS-07-02/05 final handoff requires the exact added key, amount, variant and plan", async (t) => {
  const h = await mount(t);
  for (const input of [
    ["42:other", 2, "42", "123"],
    ["42:active", 3, "42", "123"],
    ["42:active", 2, "43", "123"],
    ["42:active", 2, "42", "321"],
  ]) {
    await h.review.review(...input);
    assert.equal(h.pay.hidden, true);
    assert.match(
      h.dialog.querySelector("[role=status]").textContent,
      /changed/,
    );
  }
  h.cart.currency = "JPY";
  h.cart.items[1].final_line_price = 366600;
  await h.review.review("42:active", 2, "42", "123");
  assert.equal(h.pay.hidden, false);
  assert.match(h.rows()[0].textContent, /JPY.+3,666/);
});

test("PS-07-10 malformed signed responses and ambiguous line data never authorize a write", async (t) => {
  const h = await mount(t);
  for (const patch of [
    { eta: "2099-02-30" },
    { mode: "unmanaged" },
    { plan: "123x" },
    { mode: "ineligible" },
    { ends: Date.parse("2100-01-01") },
    { ends: 1.23 },
  ]) {
    h.reply = () => ({
      serverNow: time,
      variants: [eligible("100"), { ...eligible("42"), ...patch }],
    });
    await h.review.review("42:active", 2, "42", "123");
    assert.equal(h.rows().length, 0);
    assert.equal(h.pay.hidden, true);
    assert.match(h.dialog.textContent, /couldn’t verify/);
  }
  h.reply = (ids) => ({ serverNow: time, variants: ids.map(eligible) });
  h.cart.items[1].key = "100:ordinary";
  await h.review.review("42:active", 2, "42", "123");
  assert.equal(h.rows().length, 0);
  assert.equal(h.pay.hidden, true);
  assert.deepEqual(writes(h), []);
});

test("PS-07-14/16 stale 503 at removal or checkout cannot submit either action", async (t) => {
  const h = await mount(t);
  h.cart.items.unshift({ ...ordinary(), key: "42:before", variant_id: 42 });
  await h.review.review("42:active", 2, "42", "123");
  const active = h.reply;
  h.reply = () => new Response(null, { status: 503 });
  await h.remove(0);
  assert.equal(h.rows().length, 0);
  h.cart.items.shift();
  h.reply = active;
  await h.refresh();
  assert.equal(h.pay.hidden, false);
  h.reply = () => new Response(null, { status: 503 });
  h.pay.click();
  await wait();
  assert.equal(h.rows().length, 0);
  assert.equal(h.pay.hidden, true);
  assert.deepEqual(writes(h), []);
  assert.equal(h.w.location.pathname, route);
});

test("PS-07-02/10/14 compiled review consumes the signed app route across sync and plan changes", async (t) => {
  const secret = "fixture";
  const { app, d } = build({
    APP_URL: "https://example.test",
    SHOPIFY_API_KEY: "client",
    SHOPIFY_API_SECRET: secret,
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32, 1).toString("base64"),
  });
  const shop = "cart-ui.myshopify.com",
    now = Date.now();
  d.run("insert into stores(shop,dirty) values(?,0)", shop);
  d.run("insert into catalog_health values(?,?,?,'ready')", shop, now, now);
  d.run(
    `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group,plan,eta,groupid)
      values(?,'42','https://example.test/products/shirt',0,'CONTINUE',1,1,'gid://shopify/Product/77',1,'123',?,'g')`,
    shop,
    dates[42],
  );
  d.run(
    "insert into catalog_meta(shop,id,template,group_ref) values(?,'42','product','g')",
    shop,
  );
  d.run("insert into protections values(?,'42')", shop);
  const post = async (endpoint, body) => {
    const path_prefix = "/apps/stock-options",
      timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret)
      .update(`path_prefix=${path_prefix}shop=${shop}timestamp=${timestamp}`)
      .digest("hex");
    return request(app)
      .post("/proxy/" + endpoint)
      .query({ path_prefix, shop, timestamp, signature })
      .send(body);
  };
  const surfaces = async (live) => {
    const response = await post("badges", { version: 2, products: ["77"] });
    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.badges.map((badge) => badge.product),
      live ? ["77"] : [],
    );
    const product = await post("status", { version: 2, id: "42" });
    assert.equal(product.status, 200);
    assert.equal(product.body.mode, live ? "preorder" : "blocked");
  };
  const codes = [];
  const h = await mount(t, {
    reply: async (_ids, body) => {
      const r = await post("cart", body);
      codes.push(r.status);
      return Response.json(r.body, { status: r.status });
    },
  });
  const check = () => h.review.review("42:active", 2, "42", "123");
  await check();
  await surfaces(true);
  assert.deepEqual(codes, [200]);
  assert.equal(h.pay.hidden, false);
  assert.equal(h.rows().length, 1);
  assert.match(h.rows()[0].textContent, /2099-01-01/);
  d.run("update stores set dirty=1");
  await check();
  await surfaces(false);
  assert.deepEqual(codes, [200, 503]);
  assert.equal(h.pay.hidden, true);
  assert.equal(h.rows().length, 0);
  d.run("update stores set dirty=0");
  d.run("update items set plan='555'");
  await check();
  await surfaces(true);
  assert.deepEqual(codes, [200, 503, 200]);
  assert.equal(h.pay.hidden, true);
  assert.equal(h.rows()[0].querySelector("button").hidden, false);
  assert.deepEqual(writes(h), []);
});

test("PS-07-09 Dawn editor cart form permits only its session query, never forwards it or changes native checkout", async (t) => {
  const h = await mount(t);
  const aside = h.doc.querySelector("aside");
  const action = route + "?oseid=editor-qa";
  aside.innerHTML =
    '<form id="cart" method="post" action="' +
    action +
    '"></form><button form="cart" name="checkout">Native checkout</button>';
  await wait();
  const trigger = aside.querySelector("[data-psi-review]");
  assert.ok(trigger);
  trigger.click();
  await wait();
  assert.equal(aside.querySelector("form").getAttribute("action"), action);
  assert.equal(aside.querySelector("[name=checkout]").disabled, false);
  assert.deepEqual(
    h.calls.map((c) => c.path),
    [route + ".js", proxy],
  );
  assert.doesNotMatch(JSON.stringify(h.calls), /oseid|editor-qa/);
  for (const invalid of [
    route + "?return_to=other",
    action + "&extra=1",
    "https://example.org" + action,
    route + "/add?oseid=editor-qa",
  ]) {
    aside.innerHTML = form.replace(route, invalid);
    await wait();
    assert.equal(aside.querySelector("[data-psi-review]"), null);
  }
});

async function dawn(t, opts = {}) {
  const navigations = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (e) => navigations.push(e.message));
  const h = await mount(t, { virtualConsole });
  h.w.history.replaceState({}, "", "/fr-ca/products/hat");
  const aside = h.doc.querySelector("aside");
  const html =
    '<div id="CartDrawer"><button class="drawer__close">Close</button><form id="CartDrawer-Form" action="' +
    route +
    '"></form><button name="checkout" id="CartDrawer-Checkout" form="CartDrawer-Form">Pay</button></div>';
  aside.innerHTML =
    '<div id="cart-icon-bubble">3</div><cart-drawer>' + html + "</cart-drawer>";
  const drawer = aside.querySelector("cart-drawer");
  const icon = aside.querySelector("#cart-icon-bubble");
  const trigger = () => drawer.querySelector("[data-psi-review]");
  const render = [];
  h.w.trapFocus = (container, target) => {
    assert.equal(container, drawer);
    assert.equal(target, drawer.querySelector(".drawer__close"));
    target.focus();
  };
  drawer.getSectionsToRender = () => [
    { id: "cart-drawer", selector: "#CartDrawer" },
    { id: "cart-icon-bubble" },
  ];
  drawer.renderContents = (response) => {
    render.push(response);
    drawer.innerHTML = response.sections["cart-drawer"];
    icon.textContent = response.sections["cart-icon-bubble"];
  };
  h.cart.items[1].properties._preorder_plan = "expired";
  h.change = (body) => {
    const remaining = h.cart.items.filter((line) => line.key !== body.id);
    // Native totals and discount allocations may change after a removal.
    if (remaining.length) {
      remaining[0].final_line_price = 900;
      remaining[0].discounts = [{ title: "Season", amount: 375 }];
    }
    h.cart = {
      ...h.cart,
      items: remaining,
      total_price: remaining.length ? 900 : 0,
    };
    const response = {
      ...h.cart,
      sections: {
        "cart-drawer": html,
        "cart-icon-bubble": String(remaining.length),
      },
    };
    opts.response?.(response);
    return Response.json(response);
  };
  await wait();
  const open = async () => {
    drawer.classList.add("active");
    await wait();
  };
  return Object.assign(h, {
    drawer,
    icon,
    trigger,
    render,
    open,
    html,
    navigations,
  });
}

test("PS-07-09 Dawn checks each open and native edit once, retaining one non-submit trigger", async (t) => {
  const h = await dawn(t);
  for (let i = 0; i < 3; i++) {
    await h.open();
    assert.equal(h.calls.filter((c) => c.path === proxy).length, i + 1);
    assert.equal(h.drawer.querySelectorAll("[data-psi-review]").length, 1);
    h.drawer.classList.remove("active");
    await wait();
  }
  await h.open();
  h.cart.items[1].quantity = 7;
  h.drawer.innerHTML = h.html;
  await wait();
  assert.equal(h.calls.filter((c) => c.path === proxy).length, 5);
  assert.match(h.rows()[0].textContent, /× 7/);
  assert.equal(h.trigger().type, "button");
  assert.deepEqual(writes(h), []);
});

test("PS-07-09/16 Dawn refreshes native discount sections without navigation and focuses the replacement drawer", async (t) => {
  const h = await dawn(t);
  await h.open();
  h.trigger().click();
  await wait();
  const before = h.w.location.href;
  const button = h.rows()[0].querySelector("button");
  button.click();
  button.click();
  await wait();
  assert.deepEqual(
    writes(h).map((r) => r.body),
    [
      {
        id: "42:active",
        quantity: 0,
        sections: ["cart-drawer", "cart-icon-bubble"],
        sections_url: route,
      },
    ],
  );
  assert.equal(h.render.length, 1);
  assert.equal(h.render[0].items.length, 1);
  assert.equal(h.render[0].items[0].quantity, 1);
  assert.equal(h.render[0].items[0].properties.gift, "synthetic-only");
  assert.equal(h.render[0].items[0].discounts[0].amount, 375);
  assert.equal(h.render[0].total_price, 900);
  assert.equal(h.icon.textContent, "1");
  assert.equal(h.dialog.open, false);
  assert.equal(h.doc.activeElement, h.drawer.querySelector(".drawer__close"));
  assert.equal(h.drawer.querySelectorAll("[data-psi-review]").length, 1);
  assert.equal(h.w.location.href, before);
  assert.deepEqual(h.navigations, []);
  assert.deepEqual(
    h.calls.filter((c) => c.path === proxy).at(-1).body.variants,
    ["100"],
  );
});

test("PS-07-16 removing the last stale item restores Dawn's empty state", async (t) => {
  const h = await dawn(t);
  h.cart.items.shift();
  await h.open();
  await h.review.review();
  await h.remove(0);
  assert.equal(h.drawer.classList.contains("is-empty"), true);
  assert.equal(h.icon.textContent, "0");
  assert.equal(h.doc.activeElement, h.drawer.querySelector(".drawer__close"));
  assert.equal(writes(h).length, 1);
});

test("PS-07-16 unsafe native IDs and mismatched or partial sections never authorize a second mutation", async (t) => {
  for (const patch of [
    (r) => (r.sections["cart-icon-bubble"] = null),
    (r) => (r.total_price = 99),
    (r) => (r.sections = null),
  ]) {
    const h = await dawn(t, { response: patch });
    await h.open();
    await h.review.review();
    await h.remove(0);
    assert.equal(h.render.length, 0);
    assert.equal(writes(h).length, 1);
    assert.equal(h.navigations.length, 1);
    assert.match(h.navigations[0], /navigation/);
  }
  const h = await mount(t);
  h.cart.items[0].variant_id = Number.MAX_SAFE_INTEGER + 1;
  await h.review.review();
  assert.equal(h.calls.filter((c) => c.path === proxy).length, 0);
  assert.equal(h.rows().length, 0);
});

test("PS-07-16 an unsupported drawer uses the localized cart without requesting native sections", async (t) => {
  const h = await dawn(t);
  h.drawer.getSectionsToRender = () => [{ id: "third-party" }];
  await h.open();
  h.trigger().click();
  await wait();
  await h.remove(0);
  assert.equal(h.render.length, 0);
  assert.deepEqual(
    writes(h).map((r) => r.body),
    [{ id: "42:active", quantity: 0 }],
  );
  assert.equal(h.navigations.length, 1);
  assert.match(h.navigations[0], /navigation/);
});

test("PS-07-09 Vaquxy's document keyboard trap cannot intercept the topmost review dialog", async (t) => {
  const h = await mount(t);
  await h.review.review();
  const seen = [];
  h.doc.addEventListener("keydown", (event) => {
    seen.push(event.key);
    event.preventDefault();
  });
  for (const key of ["Tab", "Escape"]) {
    const event = new h.w.KeyboardEvent("keydown", {
      key,
      bubbles: true,
      cancelable: true,
      shiftKey: key === "Tab",
    });
    h.dialog.querySelector("[data-close]").dispatchEvent(event);
    // Keep the review focused through keyup. Otherwise native close on
    // keydown delivers Escape keyup to Dawn's underlying drawer.
    assert.equal(event.defaultPrevented, key === "Escape");
    assert.ok(h.dialog.open);
  }
  h.doc.addEventListener("keyup", (event) => seen.push("up-" + event.key));
  h.dialog.querySelector("[data-close]").dispatchEvent(
    new h.w.KeyboardEvent("keyup", { key: "Escape", bubbles: true }),
  );
  assert.equal(h.dialog.open, false);
  assert.deepEqual(seen, []);
  h.doc
    .querySelector("[name=checkout]")
    .dispatchEvent(
      new h.w.KeyboardEvent("keydown", { key: "Tab", bubbles: true }),
    );
  assert.deepEqual(seen, ["Tab"]);
  assert.deepEqual(writes(h), []);
});

test("PS-07-09/16 full-cart removal preserves the preview query and restores the review fragment", async (t) => {
  const diagnostics = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (err) => diagnostics.push(err.message));
  const h = await mount(t, { virtualConsole });
  const query = "?preview_theme_id=123&pb=0";
  h.w.history.replaceState({}, "", route + query + "#old");
  h.cart.items[1].properties._preorder_plan = "expired";
  h.change = () => {
    h.cart.items.pop();
    return Response.json(h.cart);
  };
  await h.review.review();
  await h.remove(0);
  assert.equal(h.w.location.search, query);
  assert.equal(h.w.location.hash, "#prestockit-review");
  assert.deepEqual(
    writes(h).map((r) => r.body),
    [{ id: "42:active", quantity: 0 }],
  );
  assert.equal(
    h.calls.some(({ path }) => path.includes("preview_theme_id")),
    false,
  );
  // JSDOM reports unsupported reloads. A second navigation would race this one.
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /navigation/i);
});

test("PS-07-09/16 recovery passes a hidden checkout, respects buyer focus and ignores later mutations", async (t) => {
  for (const engaged of [false, true]) {
    const h = await mount(t, {
      prepare(w) {
        w.history.replaceState({}, "", route + "#prestockit-review");
        const doc = w.document;
        doc.body.insertAdjacentHTML("beforeend", '<input id="gift">' + form);
        // Dawn's hidden notification has a layout box but rejects focus.
        const proto = w.HTMLButtonElement.prototype;
        Object.defineProperty(proto, "offsetWidth", { get: () => 165 });
        const focus = proto.focus;
        proto.focus = function () {
          if (!this.closest("aside")) focus.call(this);
        };
        if (engaged) doc.querySelector("#gift").focus();
      },
    });
    const controls = () => h.doc.querySelectorAll("[data-psi-review]");
    const gift = h.doc.querySelector("#gift");
    assert.equal(controls().length, 2);
    assert.equal(h.doc.activeElement, engaged ? gift : controls()[1]);
    gift.focus();
    controls()[1].remove();
    await wait();
    assert.equal(controls().length, 2);
    assert.equal(h.doc.activeElement, gift);
    assert.deepEqual(h.calls, []);
  }
});

async function vaquxy(t, override) {
  const navigations = [];
  const virtualConsole = new VirtualConsole();
  virtualConsole.on("jsdomError", (error) => navigations.push(error.message));
  const h = await mount(t, { virtualConsole });
  h.w.history.replaceState({}, "", "/fr-ca/products/shirt");
  const panel = (
    items,
    count,
  ) => `<div data-cart-panel data-count="${count}"><button class="vq-drawer__close">Close</button>
  ${items.length ? form : "Empty"}
  ${items.map((i) => `<div data-line data-key="${i.key}"><input data-qty-input value="${i.quantity}"></div>`).join("")}
  <span class="discount">Season</span></div>`;
  h.cart.items[1].properties._preorder_plan = "old";
  h.cart.item_count = 3;
  h.doc.querySelector("aside").innerHTML =
    '<span data-cart-count>3</span><span data-cart-count>3</span><div id="CartDrawer" class="vq-drawer" data-cart-drawer>' +
    panel(h.cart.items, 3) +
    "</div>";
  const drawer = h.doc.querySelector(".vq-drawer");
  h.change = () => {
    const remaining = h.cart.items.filter((i) => i.key !== "42:active");
    if (remaining.length)
      remaining[0].discounts = [{ title: "Season", amount: 375 }];
    h.cart = {
      ...h.cart,
      items: remaining,
      total_price: remaining.length ? 900 : 0,
      item_count: remaining.length,
    };
    const data = {
      ...h.cart,
      sections: { "cart-drawer": panel(remaining, remaining.length) },
    };
    override?.(data);
    return Response.json(data);
  };
  await wait();
  drawer.classList.add("is-open");
  await wait();
  return Object.assign(h, { drawer, navigations });
}

test("PS-07-09/16 Vaquxy replaces its section and every count in place after a single exact-key write", async (t) => {
  const h = await vaquxy(t);
  for (let i = 1; i <= 3; i++) {
    h.drawer.classList.add("is-open");
    await wait();
    assert.equal(h.calls.filter((x) => x.path === proxy).length, i);
    assert.equal(h.drawer.querySelectorAll("[data-psi-review]").length, 1);
    if (i < 3) {
      h.drawer.classList.remove("is-open");
      await wait();
    }
  }
  h.drawer.querySelector("[data-psi-review]").click();
  await wait();
  await h.remove(0);
  assert.deepEqual(
    writes(h).map((w) => w.body),
    [
      {
        id: "42:active",
        quantity: 0,
        sections: ["cart-drawer"],
        sections_url: route,
      },
    ],
  );
  assert.equal(h.dialog.open, false);
  assert.equal(
    h.doc.activeElement,
    h.drawer.querySelector(".vq-drawer__close"),
  );
  assert.equal(h.drawer.querySelectorAll("[data-psi-review]").length, 1);
  assert.equal(h.drawer.querySelectorAll("[data-line]").length, 1);
  assert.equal(
    h.drawer.querySelector("[data-line]").dataset.key,
    "100:ordinary",
  );
  for (const n of h.doc.querySelectorAll("[data-cart-count]"))
    assert.equal(n.textContent, "1");
  assert.deepEqual(h.navigations, []);
});

test("PS-07-09/16 Vaquxy updates the empty state and hides header badges after final removal", async (t) => {
  const h = await vaquxy(t);
  h.cart.items.shift();
  await h.review.review();
  await h.remove(0);
  assert.equal(h.dialog.open, false);
  assert.equal(h.drawer.querySelectorAll("[data-psi-review]").length, 0);
  assert.match(h.drawer.textContent, /Empty/);
  for (const n of h.doc.querySelectorAll("[data-cart-count]"))
    assert.ok(n.hidden);
  assert.deepEqual(h.navigations, []);
});

test("PS-07-09/16 Vaquxy missing, stale or mismatched section falls back without repeated writes", async (t) => {
  for (const patch of [
    (r) => (r.sections = null),
    (r) => (r.sections["cart-drawer"] = null),
    (r) => r.total_price++,
    (r) =>
      (r.sections["cart-drawer"] = r.sections["cart-drawer"].replace(
        "data-count",
        "onclick='alert(0)' data-count",
      )),
    (r) =>
      (r.sections["cart-drawer"] = r.sections["cart-drawer"].replace(
        'value="1"',
        'value="4"',
      )),
    (r) =>
      (r.sections["cart-drawer"] =
        '<div data-cart-panel data-count="0"></div>'),
    (r) =>
      (r.sections["cart-drawer"] = r.sections["cart-drawer"].replace(
        "100:ordinary",
        "42:active",
      )),
  ]) {
    const h = await vaquxy(t, patch);
    await h.review.review();
    await h.remove(0);
    assert.equal(writes(h).length, 1);
    assert.equal(h.navigations.length, 1);
    assert.equal(h.doc.querySelector("[data-cart-count]").textContent, "3");
  }
});

test("PS-06-17/07-09 one shared asset supports either optional block, both together and editor replacement", async (t) => {
  const h = await mount(t);
  const { w, doc } = h;
  const root = doc.createElement("section");
  root.className = "shopify-section";
  root.innerHTML = `<stock-options data-product="1" data-theme="2" data-section="s"
      data-version="2" data-mounted="true"></stock-options>
    <prestockit-offer data-product="1" data-theme="2" data-section="s" hidden>
      <strong data-badge hidden>Preorder</strong>
    </prestockit-offer>`;
  const block = root.querySelector("stock-options");
  Object.assign(block, {
    current: () => "42",
    variant: "42",
    form: () => doc.querySelector("form"),
    state: {
      ...eligible("42"),
      amount: "CAD 18",
      observed: w.performance.now(),
    },
  });
  doc.body.append(root);
  const badge = root.querySelector("[data-badge]");
  assert.equal(badge.hidden, false);
  assert.equal(doc.querySelectorAll("[data-psi-review]").length, 1);
  w.eval(script);
  h.review.remove();
  assert.equal(doc.querySelectorAll("[data-psi-review]").length, 0);
  assert.equal(badge.hidden, false);
  assert.deepEqual(h.calls, []);
  doc.body.append(h.review);
  await wait();
  assert.equal(doc.querySelectorAll("[data-psi-review]").length, 1);
  root.remove();
  doc.querySelector("[data-psi-review]").click();
  await wait();
  assert.equal(h.rows().length, 1);
  assert.equal(h.calls.filter((c) => c.path === proxy).length, 1);
});

test("PS-07-09 Shopify change.js and cart.js differ on optional product metadata after the same write", async (t) => {
  const h = await vaquxy(t, (r) => {
    r.items = structuredClone(r.items);
    const item = r.items[0];
    item.sku = "Case sensitive detail";
    item.featured_image = { url: "https://example.test/qa.png" };
    item.untranslated_product_title = "Hat";
    item.quantity_rule = { min: 1 };
    item.has_components = false;
  });
  await h.review.review();
  await h.remove(0);
  assert.equal(writes(h).length, 1);
  assert.equal(h.navigations.length, 0);
  assert.equal(h.dialog.open, false);
});
test("PS-07-09 differing plan, price, properties, quantity or discounts still force native cart recovery", async (t) => {
  for (const patch of [
    { properties: { gift: "changed" } },
    { selling_plan_allocation: { selling_plan: { id: 99 } } },
    { variant_id: 101 },
    { quantity: 27 },
    { final_line_price: 200 },
    { discounts: [{ amount: 99 }] },
    { price: 1201 },
    { key: "100:replaced" },
  ]) {
    const h = await vaquxy(t, (r) => {
      r.items = structuredClone(r.items);
      Object.assign(r.items[0], patch);
    });
    await h.review.review();
    await h.remove(0);
    assert.equal(writes(h).length, 1);
    assert.equal(h.navigations.length, 1, JSON.stringify(patch));
  }
});

function discounted() {
  const cart = stock();
  Object.assign(cart.items[1], {
    original_line_price: 3899,
    final_line_price: 3600,
    total_discount: 499,
    line_level_total_discount: 299,
    line_level_discount_allocations: [
      { amount: 299, discount_application: { title: "Early <img src=x>" } },
    ],
    // Ajax's legacy array can include the cart-level allocation as well.
    discounts: [
      { title: "Early <img src=x>", amount: 299 },
      { title: "Summer", amount: 200 },
    ],
  });
  return {
    ...cart,
    cart_level_discount_applications: [
      { title: "Summer", total_allocated_amount: 308 },
    ],
    total_discount: 607,
    original_total_price: 5174,
  };
}
test("PS-05-04/07-08 Shopify item and whole-cart savings stay separate, escaped and out of the proxy", async (t) => {
  for (const locale of ["en.default", "fr", "es"]) {
    const h = await mount(t, { locale, cart: discounted() });
    const words = JSON.parse(read("locales/" + locale + ".json")).cart_review;
    const lang = locale === "en.default" ? "en-CA" : locale;
    h.doc.documentElement.lang = lang;
    const money = (n) =>
      new Intl.NumberFormat(lang, {
        style: "currency",
        currency: "CAD",
        currencyDisplay: "code",
      }).format(n);
    await h.review.review("42:active", 2, "42", "123");
    assert.equal(h.pay.hidden, false);
    assert.equal(h.rows().length, 1);
    const row = h.rows()[0].textContent;
    const summary = h.dialog.querySelector("[role=status]").textContent;
    assert.ok(row.includes(money(36)));
    assert.ok(row.includes(words.item_discount));
    assert.ok(row.includes("Early <img src=x>"));
    assert.ok(row.includes(money(2.99)));
    assert.doesNotMatch(row, /Summer/);
    assert.equal(h.dialog.querySelector("img"), null);
    assert.ok(summary.includes(words.cart_discount));
    assert.ok(summary.includes("Summer"));
    assert.ok(summary.includes(money(3.08)));
    assert.ok(summary.includes(words.savings));
    assert.ok(summary.includes(money(6.07)));
    assert.ok(summary.includes(money(45.67)));
    assert.doesNotMatch(summary, /Early/);
    assert.deepEqual(h.calls[1].body, { version: 2, variants: ["100", "42"] });
    assert.equal(h.calls.length, 2);
    assert.deepEqual(writes(h), []);
    h.cart = stock();
    h.cart.total_discount = 0;
    await h.refresh();
    assert.doesNotMatch(h.dialog.textContent, /Early|Summer/);
    assert.ok(!h.dialog.textContent.includes(words.savings));
  }
});
test("PS-05-04/07-08 changed discount terms at the same total require a new review", async (t) => {
  for (const change of [
    (cart) => (cart.cart_level_discount_applications[0].title = "Updated"),
    (cart) =>
      (cart.items.at(
        -1,
      ).line_level_discount_allocations[0].discount_application.title =
        "Updated"),
    (cart) => (cart.total_discount += 1),
  ]) {
    const h = await mount(t, { cart: discounted() });
    h.cart.items.unshift({ ...current(43), properties: {} });
    await h.review.review();
    change(h.cart);
    await h.remove(0);
    assert.deepEqual(writes(h), []);
    assert.match(
      h.dialog.querySelector("[role=status]").textContent,
      /changed/,
    );
  }
});
test("PS-05-04/07-08 invalid Shopify allocations withhold the widget handoff", async (t) => {
  for (const change of [
    (cart) =>
      (cart.cart_level_discount_applications[0].total_allocated_amount = -300),
    (cart) => (cart.cart_level_discount_applications[0].title = {}),
    (cart) => (cart.items[1].line_level_discount_allocations[0].amount = "299"),
    (cart) => (cart.total_discount = -1),
  ]) {
    const cart = discounted();
    change(cart);
    const h = await mount(t, { cart });
    await h.review.review("42:active", 2, "42", "123");
    assert.equal(h.pay.hidden, true);
    assert.equal(h.rows().length, 0);
    assert.match(h.dialog.querySelector("[role=status]").textContent, /verify/);
    assert.deepEqual(writes(h), []);
  }
});

test("a deposit line in the cart review is never described as paid in full today", async (t) => {
  for (const locale of ["en.default", "fr", "ja"]) {
    const words = JSON.parse(read("locales/" + locale + ".json"));
    const h = await mount(t, { locale });
    // The app marks a deposit plan in the plan description (plan.js).
    h.cart.items[1].selling_plan_allocation.selling_plan.description =
      "Deposit today, balance later, balance due 2099-01-01";
    h.cart.items.unshift(current(43));
    h.cart.items[0].selling_plan_allocation.selling_plan.description =
      "Preorder price, paid in full today";
    await h.review.review("42:active", 2, "42", "123");
    assert.equal(h.pay.hidden, false);
    assert.deepEqual(
      h.rows().map((r) => r.querySelector("p").textContent),
      [
        words.preorder.terms + " 2099-02-03",
        words.cart_review.terms_part + " 2099-01-01",
      ],
    );
    assert.doesNotMatch(
      h.rows()[1].querySelector("p").textContent,
      /undefined|in full/,
    );
  }
  // A plan without a description, or with another app's wording, keeps the
  // pay-in-full sentence it had before deposits existed.
  for (const description of [undefined, null, "", "Ships in May"]) {
    const h = await mount(t);
    h.cart.items[1].selling_plan_allocation.selling_plan.description =
      description;
    await h.review.review("42:active", 2, "42", "123");
    assert.equal(
      h.rows()[0].querySelector("p").textContent,
      "Pay in full today. Expected ship date 2099-01-01",
    );
  }
});
