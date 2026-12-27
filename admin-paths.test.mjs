import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { build } from "./server.js";
import { sync, sessionManager } from "./shop.js";
import { vault, database } from "./db.js";
import { createHmac } from "node:crypto";
import { JSDOM } from "jsdom";

const shop = "blue.myshopify.com",
  dest = "https://" + shop;
const source = {
  id: "gid://shopify/ProductVariant/23",
  displayName: "Cotton / M",
  sku: "CT-M",
  price: "22.00",
  inventoryItem: { tracked: true },
  inventoryPolicy: "DENY",
  sellableOnlineQuantity: 0,
  sellingPlanGroups: { nodes: [] },
  product: {
    id: "gid://shopify/Product/9",
    handle: "cotton",
    variantsCount: { count: 1 },
    publishedAt: "2026-01-01",
    requiresSellingPlan: false,
  },
};
const catalog = () => ({
  shop: { currencyCode: "USD" },
  productVariants: { nodes: [source], pageInfo: { hasNextPage: false } },
});
const env = {
  APP_URL: "https://example.test",
  SHOPIFY_API_KEY: "client",
  SHOPIFY_API_SECRET: "qa-only",
  DB_PATH: ":memory:",
  DATA_KEY: Buffer.alloc(32, 9).toString("base64"),
  QA_INBOX: "approved@example.test",
  MAIL_FROM: "qa@example.test",
  RESEND_API_KEY: "test",
};
const v = vault(Buffer.from(env.DATA_KEY, "base64"));
function session() {
  const claims = {
    dest,
    iss: dest + "/admin",
    sub: "1",
    exp: Math.floor(Date.now() / 1000) + 120,
    aud: "client",
  };
  const staff = {
    associated_user: { id: 1 },
    associated_user_scope:
      "write_products,read_inventory,write_purchase_options",
  };
  const { app, d } = build(env, () => ({
    session: { decodeSessionToken: async () => claims },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online",
          onlineAccessInfo: staff,
        },
      }),
    },
  }));
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    v.seal(shop, { accessToken: "offline", expires: Date.now() + 999999 }),
  );
  return {
    app,
    staff,
    claims,
    d,
    post: (body, path = "/admin") =>
      request(app).post(path).set("Authorization", "Bearer QA").send(body),
  };
}
test("PS-01-02/03 strict expiration and audience; staff order and mail data stay gated", async () => {
  const { claims, post } = session();
  await post({
    action: "orders",
    filters: { actor: "1", fulfillment: true },
  }).expect(403);
  for (const action of [
    "mail",
    "mailRetry",
    "enroll",
    "mailTest",
    "mailTemplate",
  ])
    await post({ action }).expect(403);
  claims.aud = "foreign";
  await post({ action: "load" }).expect(401);
  claims.aud = "client";
  claims.exp = 1;
  await post({ action: "load" }).expect(401);
});
test("PS-16-01 offline credentials cannot bind to another shop", async () => {
  const d = database(":memory:");
  const access = sessionManager(
    {
      auth: {
        tokenExchange: async () => ({
          session: {
            shop: "other",
            accessToken: "test",
            refreshToken: "test",
            expires: new Date(),
          },
        }),
      },
    },
    d,
    v,
  );
  await assert.rejects(access(shop, "token"), /binding/);
  assert.equal(d.all("select * from stores").length, 0);
});
test("PS-03-14 + PS-04-15 both authorized surfaces reject stale drafts and missing checks before Shopify writes", async (t) => {
  const { d, post } = session();
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  let calls = 0;
  globalThis.fetch = async (_, opt) => {
    calls++;
    const { query } = JSON.parse(opt.body);
    assert.match(query, /^query Catalog/);
    return Response.json({ data: catalog() });
  };
  await sync(d, shop, catalog);
  const draft = {
    action: "saveDraft",
    id: "23",
    date: "2099-01-02",
    revision: 0,
    name: "First batch",
  };
  await post(
    { ...draft, resource: "gid://shopify/Product/8" },
    "/admin/plans",
  ).expect(404);
  const res = await post(
    { ...draft, resource: source.id },
    "/admin/plans",
  ).expect(200);
  assert.equal(res.body.draft.revision, 1);
  await post(draft).expect(409);
  assert.equal(calls, 0);
  for (const path of ["/admin", "/admin/plans"]) {
    for (const action of ["protect", "publish"]) {
      const b = {
        action,
        ...(path === "/admin/plans" ? { resource: source.product.id } : {}),
        id: "23",
        date: draft.date,
        revision: 1,
      };
      assert.equal(
        (await post(b, path).expect(409)).body.error,
        "capacity_required",
      );
      assert.equal(
        (
          await post(
            { ...b, capacity: true, channels: true, revision: 0 },
            path,
          ).expect(409)
        ).body.error,
        "draft_conflict",
      );
    }
    await post(
      {
        action: "protect",
        ...(path === "/admin/plans" ? { resource: source.id } : {}),
        id: "23",
        date: draft.date,
        revision: 1,
        capacity: true,
        channels: true,
      },
      path,
    ).expect(503);
  }
  assert.equal(calls, 10);
  assert.equal(d.all("select * from offer_changes").length, 0);
});
test("PS-06-07 + PS-11-11 signed proxy keeps untracked products ordinary, protects pending plans and authenticates withdrawal", async () => {
  const { app, d } = build(env);
  d.run("insert into stores(shop) values(?)", shop);
  await sync(d, shop, catalog);
  const proxy = (path, body) => {
    const params = {
      path_prefix: "/apps/stock-options",
      shop,
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const signature = createHmac("sha256", env.SHOPIFY_API_SECRET)
      .update(
        Object.entries(params)
          .map((p) => p.join("="))
          .join(""),
      )
      .digest("hex");
    return request(app)
      .post("/proxy/" + path)
      .query({ ...params, signature })
      .send({ version: 2, ...body });
  };
  assert.equal((await proxy("status", { id: "11" })).body.mode, "unmanaged");
  assert.equal((await proxy("status", { id: "23" })).body.mode, "alert");
  const { receipt } = (
    await proxy("subscribe", { id: "23", email: env.QA_INBOX }).expect(202)
  ).body;
  assert.ok(receipt);
  await request(app).post("/proxy/withdraw").send({ receipt }).expect(401);
  assert.equal(d.all("select * from alerts").length, 1);
  await proxy("withdraw", { receipt }).expect(202);
  assert.equal(d.all("select * from alerts").length, 0);
  d.run("insert into pending_plans values(?, '23','abc','2099-01-01',1)", shop);
  assert.equal((await proxy("status", { id: "23" })).body.mode, "blocked");
});
test("PS-16-16/17 uninstall invalidates drafts and reinstall cannot revive prior work", async () => {
  const { app, d } = build(env);
  const install = () => {
    d.run("insert into stores(shop) values(?)", shop);
    return d.one("select * from installations where shop=?", shop);
  };
  const before = install();
  await sync(d, shop, catalog);
  d.run(
    "insert into draft_history values(?, '23',1,'Test','2099-01-01',1,'hash')",
    shop,
  );
  const body = JSON.stringify({ myshopify_domain: shop });
  const send = (time) =>
    request(app)
      .post("/hooks")
      .set({
        "X-Shopify-Shop-Domain": shop,
        "X-Shopify-Topic": "app/uninstalled",
        "X-Shopify-API-Version": "2026-10",
        "X-Shopify-Webhook-Id": "uninstall",
        "X-Shopify-Triggered-At": new Date(time).toISOString(),
        "X-Shopify-Hmac-Sha256": createHmac("sha256", env.SHOPIFY_API_SECRET)
          .update(body)
          .digest("base64"),
      })
      .type("json")
      .send(body);
  await send(Date.now()).expect(200);
  assert.equal(d.all("select * from draft_history").length, 0);
  const after = install();
  assert.notEqual(before.generation, after.generation);
  await send(before.installed - 10000).expect(200);
  assert.equal(
    d.one("select generation from installations").generation,
    after.generation,
  );
});
test("PS-01-06 dashboard assembles both operation panels and hides them on permission loss", async () => {
  const { app } = session();
  const page = await request(app).get("/").query({ shop }).expect(200);
  const w = new JSDOM(page.text, { runScripts: "outside-only" }).window;
  try {
    w.shopify = { idToken: async () => "qa" };
    w.fetch = async () =>
      Response.json({
        shop,
        items: [],
        billing: { allowed: true, mode: "QA" },
        stats: {},
        ordersEnabled: true,
        canViewAlerts: false,
      });
    for (const s of w.document.querySelectorAll("script:not([src])"))
      await w.eval(s.textContent);
    assert.ok(!w.document.querySelector("#ps-orders").hidden);
    assert.ok(w.document.querySelector("#mailCenter").hidden);
    assert.match(w.document.querySelector("#progress").textContent, /checks/);
    w.fetch = async () =>
      Response.json({ error: "staff_access" }, { status: 403 });
    await w.document.querySelector("#sync").onclick();
    assert.ok(w.document.querySelector("#ps-orders").hidden);
    assert.equal(w.document.querySelector("#progress").textContent, "");
  } finally {
    w.close();
  }
});
test("PS-05-09 an active offer is withdrawn from the widget for mixed or incomplete stock across sibling variants", async () => {
  const { app, d } = build(env);
  d.run("insert into stores(shop) values(?)", shop);
  await sync(d, shop, catalog);
  d.run(
    "update items set plan='7',groupid='primary',policy='CONTINUE',planonly=1,eta='2099-01-01',has_group=1 where shop=?",
    shop,
  );
  d.run("update catalog_meta set group_ref='primary' where shop=?", shop);
  const status = async () => {
    const params = {
      path_prefix: "/apps/stock-options",
      shop,
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const signature = createHmac("sha256", env.SHOPIFY_API_SECRET)
      .update(
        Object.entries(params)
          .map((p) => p.join("="))
          .join(""),
      )
      .digest("hex");
    return (
      await request(app)
        .post("/proxy/status")
        .query({ ...params, signature })
        .send({ version: 2, id: "23" })
        .expect(200)
    ).body;
  };
  assert.deepEqual(await status(), { mode: "blocked", mail: true });
  d.run("insert into protections values(?,'23')", shop);
  // An inventory webhook still awaiting the worker invalidates the full family.
  assert.equal((await status()).mode, "blocked");
  d.run("update stores set dirty=0 where shop=?", shop);
  assert.equal((await status()).plan, "7");
  assert.equal((await status()).serverNow, undefined);
  const cutoff = Date.now() + 60_000;
  d.run("insert into end_schedule values(?,'23','7',?)", shop, cutoff);
  const timed = await status();
  assert.equal(timed.ends, cutoff);
  assert.ok(timed.serverNow <= Date.now() && timed.serverNow > cutoff - 61_000);
  d.run("update end_schedule set ends=1");
  const late = await status();
  assert.equal(late.mode, "blocked");
  assert.equal(late.ends, undefined);
  d.run("delete from end_schedule");
  d.run("update items set planonly=0 where shop=?", shop);
  assert.equal((await status()).mode, "blocked");
  d.run("update items set planonly=1,groupid='wrong' where shop=?", shop);
  assert.equal((await status()).mode, "blocked");
  d.run(
    "update items set groupid='primary',variant_count=2 where shop=?",
    shop,
  );
  assert.deepEqual(await status(), { mode: "blocked", mail: true });
  d.run(
    "insert into items(shop,id,product_gid,stock,url,variant_count,planonly,has_group,policy)values(?,'24',?,1,'published',2,1,0,'DENY')",
    shop,
    source.product.id,
  );
  assert.deepEqual(await status(), { mode: "blocked", mail: true });
  d.run("insert into protections values(?,'24')", shop);
  assert.deepEqual(await status(), { mode: "blocked", mail: true });
  d.run("update items set stock=0 where shop=? and id='24'", shop);
  d.run("delete from protections where shop=? and id='24'", shop);
  assert.equal((await status()).mode, "blocked");
  d.run("insert into protections values(?,'24')", shop);
  assert.equal((await status()).mode, "preorder");
  d.run("update catalog_health set state='failed' where shop=?", shop);
  assert.equal((await status()).mode, "blocked");
  assert.equal(
    d.one("select plan from items where shop=? and id='23'", shop).plan,
    "7",
  );
});
test("PS-04-16 stale dashboard pause cannot remove a replacement or a shared selling plan", async (t) => {
  const { d, post } = session();
  await sync(d, shop, catalog);
  d.run(
    "update items set plan='14',groupid='g',eta='2099-01-01',planonly=1 where shop=?",
    shop,
  );
  const stale = {
    action: "pause",
    id: "23",
    plan: "13",
    previous: "2099-01-01",
  };
  await post(stale).expect(409);
  await post({ ...stale, plan: "14", previous: "2099-01-02" }).expect(409);
  const original = globalThis.fetch;
  t.after(() => (globalThis.fetch = original));
  let writes = 0;
  globalThis.fetch = async (_, opt) => {
    const { query } = JSON.parse(opt.body);
    if (!query.startsWith("query PlanContents")) writes++;
    return Response.json({
      data: {
        sellingPlanGroup: {
          id: "g",
          products: { nodes: [] },
          productVariants: { nodes: [{ id: source.id }, { id: "other" }] },
          sellingPlans: { nodes: [] },
        },
      },
    });
  };
  await post({ ...stale, plan: "14" }).expect(502);
  assert.equal(writes, 0);
  assert.equal(d.one("select plan from items").plan, "14");
});
test("PS-16-14 health indicates unresolved plan expiry after the worker grace period", async () => {
  const { app, d } = session();
  await sync(d, shop, catalog);
  d.run("update items set plan='12',eta='2000-01-01' where shop=?", shop);
  await request(app).get("/health").expect(503, { ok: 0 });
  d.run("update items set eta='2099-01-01' where shop=?", shop);
  await request(app).get("/health").expect(200, { ok: 1 });
  d.run(
    "insert into end_schedule values(?,'23','12',?)",
    shop,
    Date.now() - 301000,
  );
  await request(app).get("/health").expect(503, { ok: 0 });
});
test("PS-03-15/16/17 optional workspaces and automation stay unreachable with switches off", async () => {
  const { post, d } = session();
  for (const action of [
    "launch",
    "targetDrafts",
    "batchDrafts",
    "scheduleEnd",
    "workspace",
    "stockRules",
  ])
    await post({ action }).expect(404);
  assert.equal(d.all("select * from draft_targets").length, 0);
});
test("PS-01-09/14 + PS-02-10/13 live readiness covers every active product and invalidates on failed recheck", async () => {
  const { app } = session();
  const page = await request(app).get("/").query({ shop }).expect(200);
  const w = new JSDOM(page.text, { runScripts: "outside-only" }).window;
  const placement = {
    surface: "live",
    template: "product",
    theme: "123",
    outcome: "verified",
    checked: Date.now(),
  };
  const prod = {
    title: "First",
    id: "10",
    url: "https://example.test",
    sku: "A",
    product_gid: "g1",
    plan: "1",
    groupid: "g",
    planonly: 1,
    has_group: 1,
    stock: 0,
    owned: 1,
    variant_count: 1,
    eta: "2099-01-01",
    placement,
  };
  const data = {
    shop,
    canEdit: true,
    canViewAlerts: true,
    items: [
      prod,
      {
        ...prod,
        id: "11",
        product_gid: "g2",
        title: "Second",
        placement: null,
      },
    ],
    billing: { allowed: true, mode: "QA" },
    catalogHealth: { state: "ready", completed: Date.now() },
    operations: { waiting: { requests: 2, addresses: 1 } },
    stats: { waiting: 2, sent: 0, failed: 0 },
  };
  const progress = () => w.document.querySelector("#progress").textContent;
  try {
    w.shopify = { idToken: async () => "qa" };
    w.fetch = async () => Response.json(data);
    for (const s of w.document.querySelectorAll("script:not([src])"))
      await w.eval(s.textContent);
    assert.match(progress(), /1 active variant needs a live block check/);
    assert.match(
      progress(),
      /2 pending alert requests across 1 distinct email address/,
    );
    assert.doesNotMatch(progress(), /✓ Live block/);
    const article = w.document.querySelector('[aria-label="Second"]');
    const check = [...article.querySelectorAll("button")].find(
      (e) => e.textContent === "Check placement",
    );
    // PS-01-08 opening a draft editor cannot advance live setup.
    const prefix =
      "https://admin.shopify.com/store/" +
      shop.split(".")[0] +
      "/themes/123/editor?template=product";
    const target = article.querySelector('input[aria-label^="Preview theme"]');
    const link = () => article.querySelector(".editorHelp a");
    let requests = 0;
    target.value = "123";
    w.fetch = async () => {
      requests++;
      return Response.json({
        placement: {
          ...placement,
          surface: "preview",
          total: 0,
          visible: 0,
          outcome: "missing",
          editor: prefix + "&addAppBlockId=key/preorder&target=mainSection",
        },
      });
    };
    await check.onclick();
    assert.match(link().textContent, /draft theme/);
    assert.match(article.textContent, /0 visible of 0/);
    assert.equal(link().target, "_blank");
    assert.match(link().rel, /noopener/);
    link().addEventListener("click", (event) => event.preventDefault());
    link().click();
    assert.equal(requests, 1);
    assert.doesNotMatch(progress(), /✓ Live block/);
    target.value = "";
    target.dispatchEvent(new w.Event("input"));
    assert.equal(link(), null);
    w.fetch = async () =>
      Response.json({
        placement: { ...placement, editor: prefix, total: 1, visible: 1 },
      });
    await check.onclick();
    assert.match(link().textContent, /published theme/);
    assert.equal(link().href, prefix);
    assert.match(progress(), /✓ Live block/);
    w.fetch = async () =>
      Response.json({ error: "placement_unavailable" }, { status: 503 });
    await check.onclick();
    assert.equal(link(), null);
    assert.doesNotMatch(progress(), /✓ Live block/);
    assert.match(progress(), /1 active variant needs a live block check/);
  } finally {
    w.close();
  }
});

test("External plan-only ownership stays distinct from broken checkout protection", async () => {
  const { app } = session();
  const page = await request(app).get("/").query({ shop }).expect(200);
  const base = {
    title:"External QA", id:"12", product_gid:"g2", url:"https://example.test",
    plan:"909", groupid:"g", groupMismatch:false, planonly:1, owned:0,
    stock:0, has_group:1, variant_count:1, policy:"CONTINUE", eta:"2099-01-01",
    placement:{surface:"live",template:"product",theme:"123",outcome:"verified",checked:Date.now()},
  };
  for (const [delta, external] of [
    [{}, true], [{planonly:0}, false], [{groupMismatch:true}, false],
    [{has_group:0}, false], [{variant_count:2}, false], [{pending:1}, false],
    [{groupMismatch:undefined}, false],
  ]) {
    const w = new JSDOM(page.text, { runScripts:"outside-only" }).window;
    try {
      w.shopify = { idToken: async () => "qa" };
      w.fetch = async () => Response.json({
        shop, canEdit:true, items:[{...base,...delta}], stats:{}, billing:{allowed:true},
        catalogHealth:{state:"ready",completed:Date.now()},
      });
      for(const s of w.document.querySelectorAll("script:not([src])")) await w.eval(s.textContent);
      const progress = w.document.querySelector("#progress").textContent;
      assert.equal(progress.includes("PreStockIt has no ownership record"), external);
      assert.equal(progress.includes("Ordinary purchases may be possible"), !external);
      assert.doesNotMatch(progress,/✓ Published|1 verified offer/);
      assert.match(progress,/Check External QA/);
    } finally { w.close(); }
  }
});

test("PS-01-15 theme permission uncertainty gives the owner repair path and does not imply a successful check", async () => {
  const { app } = session();
  const page = await request(app).get("/").query({ shop }).expect(200);
  const url =
    "https://admin.shopify.com/store/blue/themes/current/editor?template=product&addAppBlockId=client/preorder&target=mainSection";
  for (const role of ["unverified", "owner", "denied"]) {
    const w = new JSDOM(page.text, { runScripts: "outside-only" }).window;
    try {
      w.shopify = { idToken: async () => "qa" };
      w.fetch = async () =>
        Response.json({
          shop,
          theme: url,
          themeEditorAccess: role,
          canEdit: true,
          canViewAlerts: role === "owner",
          items: [],
          billing: { allowed: true, mode: "QA" },
          stats: {},
        });
      for (const s of w.document.querySelectorAll("script:not([src])"))
        await w.eval(s.textContent);
      const help = w.document.querySelector("#theme");
      if (role === "owner") {
        assert.equal(help.querySelector("details"), null);
        assert.equal(help.querySelector("a").href, url);
      } else {
        assert.match(help.textContent, /ask the store owner/i);
        assert.match(help.textContent, /Check placement/);
        if (role === "denied") assert.equal(help.querySelector("a"), null);
        else {
          const opt = help.querySelector("details");
          assert.equal(opt.open, false);
          opt.querySelector("summary").click();
          assert.equal(opt.open, true);
          assert.equal(opt.querySelector("a").href, url);
        }
      }
      assert.doesNotMatch(
        w.document.querySelector("#progress").textContent,
        /✓ Live block/,
      );
      w.fetch = async () =>
        Response.json({ error: "staff_access" }, { status: 403 });
      await w.document.querySelector("#sync").onclick();
      assert.equal(help.childElementCount, 0);
    } finally {
      w.close();
    }
  }
});
