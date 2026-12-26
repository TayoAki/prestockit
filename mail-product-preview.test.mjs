import test from "node:test";
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { mailAdmin, mailView } from "./mail.js";
const shop = "themelizard.myshopify.com",
  other = "another.myshopify.com";
const env = { NODE_ENV: "staging", DASHBOARD_TOOLS: "1", MAIL_TEMPLATES: "0" };
const design = {
  brand: "Shop & Co",
  subject: "New stock",
  logo: "https://" + shop + "/cdn/shop/files/icon.png",
  accent: "#173933",
  body: "[stock]\n[variant]\n[withdrawal]",
};
function setup(d = database(":memory:")) {
  const completed = Date.now() - 1000;
  const item = {
    title: "Cedar & Pine · Blue",
    id: "12",
    price: "15.20",
    currency: "CAD",
    sku: "PINE-M",
    stock: 0,
    product_gid: "gid://shopify/Product/42",
    options: [{ name: "Size", value: "M" }],
    url: "https://example.test/products/pine",
  };
  const second = { ...item, id: "13", title: "Cedar & Pine · Red", stock: 3 };
  const install = (tenant) => {
    d.run("insert into stores(shop,dirty) values(?,0)", tenant);
    d.run(
      "insert into catalog_health(shop,state,attempted,completed) values(?,'ready',?,?)",
      tenant,
      completed,
      completed,
    );
    for (const i of [item, second]) {
      d.run(
        "insert into items(shop,id,title,product_gid,stock,url) values(?,?,?,?,?,?)",
        tenant,
        i.id,
        tenant === shop ? i.title : "Other tenant",
        i.product_gid,
        i.stock,
        i.url,
      );
      d.run(
        "insert into catalog_meta(shop,id,price,currency,sku,options,template) values(?,?,?,?,?,?,'product')",
        tenant,
        i.id,
        i.price,
        i.currency,
        i.sku,
        JSON.stringify(i.options),
      );
    }
  };
  install(shop);
  install(other);
  d.run(
    "insert into alerts(shop,id,email,recipient,code,created) values(?,'12','private@example.test','recipient','secret',?)",
    shop,
    completed,
  );
  const request = (i = item, locale = "en") => ({
    action: "mailTemplate",
    mode: "catalog",
    kind: "restock",
    revision: 0,
    design,
    locale,
    id: i.id,
    catalog: createHash("sha256")
      .update(
        JSON.stringify([
          shop,
          completed,
          i.id,
          i.product_gid,
          i.title,
          i.stock,
          i.price,
          i.currency,
          i.url,
          i.sku,
          i.options,
        ]),
      )
      .digest("hex"),
  });
  const preview = (body = request(), tenant = shop, e = env, db = d) =>
    mailAdmin(db, tenant, body, e, false, undefined, () =>
      assert.fail("outbound mail"),
    );
  const state = {
    shop,
    mailDesignPreview: true,
    mailTemplates: true,
    canManagePlan: true,
    canViewAlerts: true,
    notifications: mailView(d, shop, false),
    catalogHealth: { completed, state: "ready" },
    items: [item, second],
  };
  return { d, item, second, completed, preview, request, state };
}
test("PS-12-17/19 Staging preview uses the selected actual title with all supported languages and no buyer, URL, tracking, design or send authority", async () => {
  const { d, item, second, preview, request } = setup();
  const before = d.one("select total_changes() n").n;
  const db = {
    one: (sql, ...args) => {
      assert.doesNotMatch(
        sql,
        /mail_jobs|alerts|recipient|mail_languages|mail_designs|email|delivery/i,
      );
      return d.one(sql, ...args);
    },
  };
  for (const [locale, text] of [
    ["en", "is available again"],
    ["es", "vuelve a estar disponible"],
    ["fr", "est de nouveau disponible"],
  ]) {
    for (const variant of [item, second]) {
      const result = await preview(request(variant, locale), shop, env, db);
      assert.equal(result.locale, locale);
      assert.ok(result.preview.text.includes(variant.title + " " + text));
      assert.match(result.preview.html, /Cedar &amp; Pine/);
      assert.doesNotMatch(
        JSON.stringify(result),
        /https?:|private|recipient|secret|Other tenant|href|<img|<a\b|src=|proof|publish|notifications|@/i,
      );
    }
  }
  assert.equal(d.one("select total_changes() n").n, before);
});
test("PS-12-17 Catalog preview denies delivery actions, unsupported languages, other shops, live templates and activation changes", async () => {
  const { d, request, preview } = setup();
  const base = request(),
    before = d.one("select total_changes() n").n;
  for (const patch of [
    { action: "mailTest" },
    { action: "enroll" },
    { mode: "publish" },
    { mode: "save" },
    { mode: "reset" },
    { kind: "delay" },
    { locale: "de" },
    { revision: 1 },
    { fallback: true },
    { recipient: "private@example.test" },
    { filters: {} },
    { proof: "test" },
    { design: { ...design, body: "<form>" } },
    { catalog: "bad" },
  ]) {
    await assert.rejects(preview({ ...base, ...patch }));
  }
  await assert.rejects(preview(base, other));
  for (const changes of [
    { MAIL_TEMPLATES: "1" },
    { NODE_ENV: "production" },
    { DASHBOARD_TOOLS: "0" },
  ]) {
    await assert.rejects(preview(base, shop, { ...env, ...changes }));
  }
  assert.equal(d.one("select total_changes() n").n, before);
});
test("PS-12-17 Preview rejects stale snapshots independently of stock, product ID, time, options, price or shop catalog integrity", async () => {
  for (const mutation of [
    "update items set stock=stock+1",
    "update items set url=null",
    "update items set title='Other'",
    "update items set product_gid='gid://shopify/Product/77'",
    "update catalog_meta set price='999.00'",
    "update catalog_meta set currency='USD'",
    "update catalog_meta set options='[]'",
    "update stores set dirty=1",
    "update catalog_health set completed=completed+1",
    "update catalog_health set state='syncing'",
    "delete from catalog_meta",
    "delete from installations",
    "insert into inventory_events(shop,event,received) values('themelizard.myshopify.com','changed',1000)",
  ]) {
    const { d, request, preview } = setup();
    const original = request();
    assert.deepEqual(await preview({ ...original, id: "13" }), {
      invalid: true,
    });
    d.run(mutation);
    assert.deepEqual(await preview(original), { invalid: true }, mutation);
  }
});
test("PS-12-17 Catalog freshness is bounded and buyer-like contact strings are rejected", async (t) => {
  const { completed, preview, d, item, request } = setup();
  let clock = completed;
  t.mock.method(Date, "now", () => clock);
  for (const age of [-1, 300000, 300001]) {
    clock = completed + age;
    assert.deepEqual(await preview(), { invalid: true });
  }
  clock = completed + 299999;
  assert.ok((await preview()).preview);
  for (const title of [
    "user@example.test",
    "https://domain.invalid/?k=secret",
    "Cedar\nInjected",
  ]) {
    d.run("update items set title=? where id='12'", title);
    assert.deepEqual(await preview(request({ ...item, title })), {
      invalid: true,
    });
  }
});
test("PS-16-10 / PS-12-17 The existing mailTemplate entry point rechecks authenticated owner and the required catalog reads on every preview", async (t) => {
  const { build } = await import("./server.js");
  const { default: http } = await import("supertest");
  const staff = {
    associated_user: {
      id: 1,
      account_owner: true,
      email_verified: true,
      email: "owner@example.test",
    },
    associated_user_scope: "read_inventory,read_products,read_purchase_options",
  };
  const { app, d } = build(
    {
      ...env,
      APP_URL: "https://example.test",
      SHOPIFY_API_KEY: "client",
      SHOPIFY_API_SECRET: "fixture",
      DB_PATH: ":memory:",
      DATA_KEY: Buffer.alloc(32, 5).toString("base64"),
    },
    () => ({
      session: {
        decodeSessionToken: async () => ({
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          sub: "1",
          exp: Math.floor(Date.now() / 1000) + 60,
          aud: "client",
        }),
      },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop,
            isOnline: true,
            accessToken: "fixture",
            onlineAccessInfo: staff,
          },
        }),
      },
    }),
  );
  const { request } = setup(d);
  t.mock.method(globalThis, "fetch", async () =>
    assert.fail("No external requests"),
  );
  const send = () =>
    http(app).post("/admin").set("Authorization", "Bearer qa").send(request());
  const result = await send();
  assert.equal(result.status, 200);
  assert.ok(result.body.preview);
  assert.equal(result.body.notifications, undefined);
  staff.associated_user.account_owner = false;
  assert.equal((await send()).status, 403);
  staff.associated_user.account_owner = true;
  staff.associated_user_scope = "read_products,read_purchase_options";
  assert.equal((await send()).status, 403);
});
const html = readFileSync(
  new URL("./mail-admin.html", import.meta.url),
  "utf8",
);
function mount(t) {
  const api = setup();
  const { window: w } = new JSDOM(html, {
    url: "https://app.example.test/",
    runScripts: "dangerously",
  });
  t.after(() => w.close());
  Object.defineProperty(w, "crypto", { value: webcrypto });
  w.TextEncoder = TextEncoder;
  const el = (id) => w.document.getElementById("mail" + id);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 25));
  const change = (id, value, event = "change") => {
    el(id).value = value;
    el(id).dispatchEvent(new w.Event(event, { bubbles: true }));
  };
  const calls = [];
  w.mailAction = (body) => {
    calls.push(body);
    return api.preview(body);
  };
  w.renderMail(api.state);
  el("Designer").open = true;
  const run = async () => {
    el("Draft").click();
    await tick();
  };
  const load = async () => {
    el("DesignLoad").click();
    await tick();
  };
  return { ...api, w, el, calls, change, tick, load, run };
}
test("PS-12-17 Product preview uses isolated parameters and safe frame, clears old previews on edits, language or product changes and role loss", async (t) => {
  const { state, w, el, calls, change, run, load } = mount(t);
  const pane = el("DesignPreview");
  await load();
  assert.equal(el("Catalog").hidden, false);
  change("CatalogSearch", "pine", "input");
  assert.equal(el("CatalogChoice").options.length, 3);
  change("CatalogChoice", "12");
  change("Subject", "Custom subject", "input");
  await run();
  assert.match(pane.textContent, /hypothetical restock/);
  assert.match(pane.textContent, /CAD 15.20/);
  assert.match(pane.textContent, /Online stock 0/);
  assert.match(pane.textContent, /Custom subject/);
  const frame = pane.querySelector("iframe");
  assert.equal(frame.getAttribute("sandbox"), "");
  assert.equal(frame.getAttribute("referrerpolicy"), "no-referrer");
  assert.doesNotMatch(frame.srcdoc, /<img|<a\b|<script|<form|https?:/i);
  assert.equal(el("Publish").hidden, true);
  assert.equal(el("Reset").hidden, true);
  assert.equal(calls.at(-1).filters, undefined);
  assert.equal(calls.at(-1).mode, "catalog");
  change("CatalogChoice", "13");
  assert.equal(pane.childElementCount, 0);
  await run();
  assert.match(pane.textContent, /Cedar & Pine · Red/);
  change("Brand", "New", "input");
  assert.equal(pane.childElementCount, 0);
  await run();
  change("DesignLocale", "fr");
  assert.equal(pane.childElementCount, 0);
  assert.equal(el("Catalog").hidden, true);
  await load();
  change("CatalogChoice", "12");
  await run();
  assert.match(pane.textContent, /est de nouveau disponible/);
  w.renderMail({ ...state, canViewAlerts: false });
  assert.equal(pane.childElementCount, 0);
  assert.equal(el("CatalogChoice").options.length, 0);
  w.renderMail({ ...state, canManagePlan: false });
  await load();
  assert.equal(el("Catalog").hidden, true);
  assert.ok(calls.every((c) => ["catalog", "load"].includes(c.mode)));
});
test("PS-12-17 Catalog changes while open and during processing remove verified content, with no automatic request", async (t) => {
  const { w, el, calls, state, change, run, load, tick, preview } = mount(t);
  let check;
  w.setInterval = (fn) => {
    check = fn;
    return 42;
  };
  await load();
  change("CatalogChoice", "12");
  await run();
  assert.equal(el("DesignPreview").hidden, false);
  state.items[0].stock = 4;
  check();
  assert.equal(el("DesignPreview").hidden, true);
  assert.equal(calls.length, 2);
  state.items[0].stock = 0;
  let release;
  w.mailAction = (body) =>
    new Promise((resolve) => {
      release = async () => resolve(await preview(body));
    });
  await run();
  state.items[0].price = "34.00";
  await release();
  await tick();
  assert.equal(el("DesignPreview").childElementCount, 0);
  state.items[0].price = "15.20";
  await run();
  change("CatalogChoice", "13");
  await release();
  await tick();
  assert.equal(el("DesignPreview").childElementCount, 0);
  await run();
  w.renderMail({});
  await release();
  await tick();
  assert.equal(el("DesignPreview").childElementCount, 0);
});
test("PS-12-17 Product picker search is bounded, never sends queries, and preserves the sample path after a stale-price rejection", async (t) => {
  const { w, el, state, calls, change, load, run, d } = mount(t);
  for (let i = 0; i < 100; i++)
    state.items.push({
      ...state.items[0],
      title: "Extra size " + i,
      id: String(6000 + i),
    });
  await load();
  assert.equal(el("CatalogChoice").options.length, 41);
  change("CatalogSearch", "6099", "input");
  assert.equal(el("CatalogChoice").options[1].value, "6099");
  assert.equal(calls.length, 1);
  change("CatalogSearch", "12", "input");
  change("CatalogChoice", "12");
  d.run("update catalog_meta set price='9.00' where shop=? and id='12'", shop);
  await run();
  assert.equal(el("DesignPreview").hidden, true);
  assert.match(el("DesignStatus").textContent, /Sync/);
  assert.equal(calls.at(-1).filters, undefined);
  change("CatalogChoice", "");
  await run();
  assert.equal(calls.at(-1).mode, "preview");
  assert.equal(calls.at(-1).catalog, undefined);
  assert.match(el("DesignPreview").textContent, /Sample email/);
  w.renderMail({ ...state, items: [] });
  await load();
  assert.equal(el("CatalogChoice").options.length, 1);
  assert.match(el("CatalogInfo").textContent, /No matching variants/);
});
