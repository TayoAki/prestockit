import test from "node:test";
import assert from "node:assert/strict";
import { build } from "./server.js";
import { operations } from "./campaigns.js";
import { notifications } from "./alerts.js";
import { vault } from "./db.js";
import { privacyExport } from "./privacy-export.mjs";
import { createHmac } from "node:crypto";
import request from "supertest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
const shop = "first.myshopify.com",
  other = "second.myshopify.com",
  email = "shopper@example.test";
function fixture(opts = {}) {
  const env = {
    NODE_ENV: "test",
    APP_URL: "https://app.example.test",
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32, 4).toString("base64"),
    SHOPIFY_API_KEY: "example",
    SHOPIFY_API_SECRET: "synthetic",
    QA_INBOX: email,
    MAIL_FROM: "from@example.test",
    RESEND_API_KEY: "synthetic",
    REQUESTED_UNITS_SHOP: shop,
    ...opts,
  };
  const { app, d } = build(env);
  for (const s of [shop, other]) {
    d.run("insert into stores(shop,dirty) values(?,0)", s);
    for (const id of ["10", "11"])
      d.run(
        "insert into items(shop,id,product_gid,title,stock,url) values(?,?,'gid://shopify/Product/22','Test',0,'https://example.test/item')",
        s,
        id,
      );
  }
  const proxy = (path, body, tenant = shop) => {
    const query = {
      path_prefix: "/apps/stock-options",
      shop: tenant,
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const signature = createHmac("sha256", env.SHOPIFY_API_SECRET)
      .update(
        Object.entries(query)
          .map((p) => p.join("="))
          .join(""),
      )
      .digest("hex");
    return request(app)
      .post("/proxy/" + path)
      .query({ ...query, signature })
      .send(body);
  };
  const subscribe = (units, extra = {}, s = shop) =>
    proxy(
      "subscribe",
      { id: "10", version: 2, email, requestedUnits: units, ...extra },
      s,
    );
  const get = () =>
    d.all("select units from alert_quantities").map((r) => r.units);
  return { env, app, d, proxy, subscribe, get };
}
test("F09.12 PS-11-01 optional requested units require the configured QA shop and v2. Wrong shapes never silently enroll", async () => {
  const { d, subscribe, proxy } = fixture();
  for (const [s, version, wanted] of [
    [shop, 2, true],
    [shop, 1, false],
    [other, 2, false],
  ]) {
    const res = await proxy("status", { id: "10", version }, s).expect(200);
    assert.equal(res.body.requestedUnits, wanted || undefined);
  }
  for (const val of [0, -1, 1.5, 11, 100000, null, true, "2", [1], {}])
    await subscribe(val).expect(400);
  await subscribe(1, {}, other).expect(400);
  await subscribe(2, { version: 1 }).expect(400);
  await fixture({ REQUESTED_UNITS_SHOP: "" }).subscribe(1).expect(400);
  assert.equal(d.one("select count(*) n from alerts").n, 0);
  d.run("update items set stock=2 where shop=?", shop);
  await subscribe(3).expect(409);
  assert.equal(
    (await proxy("status", { id: "10", version: 2 })).body.requestedUnits,
    undefined,
  );
});
test("F09.12 PS-11-02 quantities stay with one request. Duplicates, withdrawals, closed requests and renewals maintain ownership", async () => {
  const { d, subscribe, get, proxy } = fixture();
  const r = await subscribe(10).expect(202);
  assert.deepEqual(Object.keys(r.body).sort(), [
    "accepted",
    "receipt",
    "receiptCurrent",
  ]);
  const duplicate = await subscribe(4).expect(202);
  assert.deepEqual(Object.keys(duplicate.body), Object.keys(r.body));
  await subscribe(undefined, { id: "11" }).expect(202);
  await subscribe(undefined, {}, other).expect(202);
  assert.deepEqual(get(), [10]);
  const demand = () => operations(d, shop, true).demand[0];
  assert.equal(demand().total, 2);
  assert.equal(demand().requestedUnits, 10);
  assert.equal(demand().specified, 1);
  assert.deepEqual(operations(d, shop, false).demand, []);
  assert.equal(operations(d, other, true).demand[0].requestedUnits, undefined);
  await proxy("withdraw", { receipt: r.body.receipt }).expect(202);
  assert.deepEqual(get(), []);
  await subscribe(1).expect(202);
  d.run("update alerts set sent=? where shop=? and id='10'", Date.now(), shop);
  assert.deepEqual(get(), []);
  await subscribe(2).expect(202);
  d.run("update alerts set attempt=7 where shop=? and id='10'", shop);
  assert.deepEqual(get(), []);
  await subscribe(5).expect(202);
  d.run("update alerts set created=0 where shop=? and id='10'", shop);
  assert.equal(demand().requestedUnits, undefined);
  await subscribe(undefined).expect(202);
  assert.deepEqual(get(), []);
});
test("F09.12 PS-16-04 export includes only the matched active quantity and redaction deletes it", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "ps-units-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { d, env, subscribe, get } = fixture({ DB_PATH: join(dir, "test.db") });
  await subscribe(6).expect(202);
  await subscribe(undefined, {}, other).expect(202);
  const n = notifications(d, vault(Buffer.from(env.DATA_KEY, "base64")), env);
  const customer = { id: 7, email };
  n.hook(shop, "customers/data_request", {
    shop_domain: shop,
    customer,
    data_request: { id: 87 },
    orders_requested: [],
  });
  const path = join(dir, "export.json");
  privacyExport(env.DB_PATH, env.DATA_KEY, shop, "87", path);
  assert.equal(JSON.parse(readFileSync(path)).alerts[0].requestedUnits, 6);
  n.hook(shop, "customers/redact", { customer, orders_to_redact: [] });
  assert.deepEqual(get(), []);
  assert.equal(d.one("select count(*) n from alerts where shop=?", other).n, 1);
});
import { JSDOM } from "jsdom";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
if (process.env.PS_THEME_RENDER === "1") {
  const base = "extensions/preorder/";
  const { Liquid } = createRequire(
    join(
      execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(),
      "@shopify",
      "theme",
      "package.json",
    ),
  )("liquidjs");
  const [block, schema] = readFileSync(
    base + "blocks/preorder.liquid",
    "utf8",
  ).split("{% schema %}");
  const render = (quantity, locale = "en.default") => {
    const l = new Liquid({ root: base + "snippets", extname: ".liquid" });
    const labels = JSON.parse(
      readFileSync(base + "locales/" + locale + ".json"),
    ).preorder;
    l.registerFilter("t", (k) => labels[k.split(".").pop()]);
    return l.parseAndRenderSync(block, {
      request: { design_mode: false },
      template: { name: "product" },
      block: {
        id: "t",
        settings: {
          proxy: "/apps/stock-options",
          translate: true,
          alert_units: quantity,
        },
      },
      theme: { id: "21" },
      product: { id: "22", selected_or_first_available_variant: { id: "10" } },
      section: { id: "s" },
      routes: { root_url: "/" },
    });
  };
  test("F09.12 Liquid units selector is optional, translated and detached from every cart form", () => {
    assert.equal(
      JSON.parse(schema.split("{% endschema %}")[0]).settings.find(
        (r) => r.id === "alert_units",
      )?.default,
      false,
    );
    assert.doesNotMatch(render(false), /data-units/);
    for (const locale of ["en.default", "fr", "es"]) {
      const w = new JSDOM('<form id="cart">' + render(true, locale) + "</form>")
        .window;
      const s = w.document.querySelector("[data-units]");
      assert.equal(s.form, null);
      assert.equal(s.name, "");
      assert.equal(s.required, false);
      assert.ok(s.parentElement.hidden);
      assert.deepEqual(
        [...s.options].map((o) => o.value),
        ["", ...Array.from({ length: 10 }, (_, i) => String(i + 1))],
      );
      assert.ok(
        s.labels[0].textContent.includes(
          JSON.parse(readFileSync(base + "locales/" + locale + ".json"))
            .preorder.units,
        ),
      );
      w.close();
    }
  });
  for (const enabled of [true, false])
    test(
      "F09.12 signed status and real product block register one optional quantity, enabled = " +
        enabled,
      async (t) => {
        const x = fixture({ REQUESTED_UNITS_SHOP: enabled ? shop : "" });
        const w = new JSDOM(render(true), {
          url: "https://shop.example.test/products/demo",
          runScripts: "outside-only",
        }).window;
        t.after(() => w.close());
        const sent = [];
        w.fetch = async (url, init) => {
          const body = JSON.parse(init.body);
          if (url.pathname.endsWith("/subscribe")) sent.push(body);
          const r = await x.proxy(url.pathname.split("/").pop(), body);
          return new Response(r.text, { status: r.status });
        };
        w.eval(readFileSync(base + "assets/stock.js", "utf8"));
        const el = w.document.querySelector("stock-options"),
          q = el.querySelector("[data-units]");
        const wait = async (f) => {
          for (let i = 0; i < 250; i++) {
            if (f()) return;
            await new Promise((r) => setTimeout(r, 10));
          }
          assert.fail("Timed out");
        };
        await wait(() => el.dataset.mounted === "true");
        assert.equal(q.parentElement.hidden, !enabled);
        q.value = "7";
        el.querySelector("[type=email]").value = email;
        const pending = el.submit(false);
        assert.ok(q.disabled);
        await pending;
        assert.equal(q.disabled, false);
        assert.equal(sent.length, 1);
        assert.equal(sent[0].requestedUnits, enabled ? 7 : undefined);
        assert.deepEqual(x.get(), enabled ? [7] : []);
        assert.equal(q.value, "");
        q.value = "5";
        el.dataset.id = "11";
        await el.update();
        assert.equal(q.value, "");
      },
    );
}

test("F09.12 owner demand card separates optional totals from request counts and hides them from staff", async (t) => {
  const { d, subscribe, app } = fixture();
  await subscribe(9).expect(202);
  await subscribe(undefined, { id: "11" }).expect(202);
  const page = await request(app).get("/").query({ shop }).expect(200);
  for (const owner of [true, false]) {
    const w = new JSDOM(page.text, { runScripts: "outside-only" }).window;
    t.after(() => w.close());
    const state = {
      shop,
      canViewAlerts: owner,
      canManagePlan: owner,
      canEdit: owner,
      catalogHealth: { state: "ready", completed: Date.now() },
      items: d.all("select * from items where shop=?", shop),
      billing: { allowed: true, mode: "QA" },
      operations: operations(d, shop, true),
      stats: { waiting: 2, sent: 0, failed: 0 },
    };
    w.shopify = { idToken: async () => "qa" };
    w.fetch = async () => Response.json(state);
    for (const script of w.document.querySelectorAll("script:not([src])"))
      await w.eval(script.textContent);
    const panel = w.document.querySelector('[data-workspace-card="demand"]');
    if (!owner) {
      assert.equal(panel, null);
      continue;
    }
    assert.match(panel.textContent, /9 units requested across 1 of 2 requests/);
    assert.match(panel.textContent, /No stock is reserved/);
    assert.doesNotMatch(panel.textContent, /shopper@/);
  }
});
