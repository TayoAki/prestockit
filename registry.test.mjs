import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "./server.js";
import { vault } from "./db.js";
import { loadFeatures } from "./registry.js";
import { sendMail, signLink, verifyLink } from "./feature-kit.js";
import { signingGate, acceptanceReview } from "./agreement.js";

const shop = "themelizard.myshopify.com";

// Fixture features are written to a temporary directory, so they cannot
// import from this repository. Everything they need arrives through ctx.
const demo = (id) => `
const seen = (globalThis[${JSON.stringify(id)}] ??= []);
const purges = (globalThis[${JSON.stringify(id + ":expire")}] ??= []);
export default {
  name: "demo",
  flag: "FEATURE_DEMO",
  migrate(db) {
    db.exec(\`create table if not exists demo_notes(
      shop text not null references stores(shop) on delete cascade, note text not null);
      create table if not exists demo_shadow(shop text not null, ref text not null)\`);
  },
  actions: {
    demoRead: {
      canEdit: false,
      handler: (ctx) => ({
        shop: ctx.shop,
        subject: ctx.subject,
        leaked: "token" in ctx.staff,
        owner: Boolean(ctx.staff.owner),
        reader: typeof ctx.g + typeof ctx.offline + typeof ctx.entitlement,
      }),
    },
    demoWrite: {
      handler(ctx) {
        if (typeof ctx.body.note !== "string") ctx.fail("note_required", 422);
        ctx.d.run("insert into demo_notes values(?,?)", ctx.shop, ctx.body.note);
        return { saved: true };
      },
    },
    demoOwner: { owner: true, canReport: true, handler: () => ({ ok: true }) },
    demoCrash: {
      canEdit: false,
      handler() {
        throw Error("buyer@example.test");
      },
    },
  },
  proxy(router, ctx) {
    router.post("/ping", (req, res) =>
      res.json({ shop: req.query.shop, feature: ctx.feature }),
    );
  },
  routes(router, ctx) {
    router.get("/hello/:proof", (req, res) =>
      res.json({ valid: ctx.token.verify(["hello"], req.params.proof) }),
    );
  },
  webhooks: {
    "orders/cancelled"(ctx, payload, meta) {
      seen.push(["hook", ctx.shop, meta.topic, String(payload.id), meta.eventId]);
      if (payload.explode) throw Error("buyer@example.test");
    },
    "products/update"(ctx, payload) {
      seen.push(["product", ctx.shop, String(payload.id)]);
    },
  },
  erase: {
    shop(ctx) {
      seen.push(["eraseShop", ctx.shop]);
      ctx.d.run("delete from demo_shadow where shop=?", ctx.shop);
    },
    customer(ctx, payload) {
      seen.push(["eraseCustomer", ctx.shop, String(payload.customer.id)]);
    },
    order(ctx, id) {
      seen.push(["eraseOrder", ctx.shop, id]);
      ctx.d.run("delete from demo_shadow where shop=? and ref=?", ctx.shop, id);
    },
  },
  // One row per pass, to show that "more" brings the next pass forward.
  expire(ctx) {
    purges.push([ctx.shop, typeof ctx.g, typeof ctx.now]);
    return ctx.d.run(
      \`delete from demo_shadow where shop=? and rowid in (
        select rowid from demo_shadow where shop=? and ref='old' limit 1)\`,
      ctx.shop,
      ctx.shop,
    ).changes === 1;
  },
  tick(ctx) {
    seen.push(["tick", ctx.shop, typeof ctx.g]);
  },
  panel: "panel.html",
  load: (ctx) => ({
    notes: ctx.d.one("select count(*) n from demo_notes where shop=?", ctx.shop).n,
  }),
};`;
// Sorted before demo, and every hook fails.
const alpha = `
const fail = () => { throw Error("buyer@example.test"); };
export default {
  name: "alpha",
  webhooks: { "orders/cancelled": fail },
  erase: { shop: fail, customer: fail },
  expire: fail,
  tick: fail,
  load: fail,
  panel: "panel.html",
};`;

function directory(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "ps-features-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, source] of Object.entries(files)) {
    mkdirSync(join(dir, name));
    writeFileSync(join(dir, name, "index.js"), source);
    writeFileSync(
      join(dir, name, "panel.html"),
      `<section id="${name}-fixture-panel" hidden></section>
<script>
  (window.psFeatures ??= {})[${JSON.stringify(name)}] = (parent, view, data, request, reload) => {
    if (view.failed) throw Error("buyer@example.test");
    (window.fixtureDraws ??= []).push({
      view,
      shop: data.shop,
      attached: parent.isConnected,
      helpers: typeof request + typeof reload,
    });
    document.getElementById(${JSON.stringify(name + "-fixture-panel")}).hidden = false;
    window.fixtureRequest = request;
    window.fixtureReload = reload;
  };
</script>`,
    );
  }
  return dir;
}

async function fixture(t, { flag = "1", broken = false, extra = {} } = {}) {
  const id = "fx-" + randomUUID();
  t.after(() => {
    delete globalThis[id];
    delete globalThis[id + ":expire"];
  });
  const dir = directory(t, {
    demo: demo(id),
    ...(broken ? { alpha } : {}),
  });
  const features = await loadFeatures(dir);
  const env = {
    NODE_ENV: "staging",
    DB_PATH: join(dir, "test.sqlite"),
    ACCEPTANCE_MODE: "test",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    ...(flag === null ? {} : { FEATURE_DEMO: flag }),
    ...extra,
  };
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  const owner = {
    id: "1",
    email: "owner@example.test",
    account_owner: true,
    email_verified: true,
  };
  // Tokens: owner (everything), staff (edits, not the owner),
  // viewer (cannot edit), expired, forged.
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (token === "forged") throw Error("Invalid signature");
        return {
          sub: token === "owner" ? "1" : "2",
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          exp: Math.ceil(Date.now() / 1000) + (token === "expired" ? -5 : 300),
          aud: "fixture",
        };
      },
    },
    auth: {
      tokenExchange: async ({ sessionToken }) => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online-secret",
          onlineAccessInfo: {
            associated_user: sessionToken === "owner" ? owner : { id: "2" },
            associated_user_scope:
              sessionToken === "viewer"
                ? "read_inventory,read_products,read_purchase_options"
                : "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest: r }) => ({
        valid: r.get("x-fixture") === "signed",
      }),
    },
    utils: {
      validateHmac: async (query) => query.get("signature") === "good",
    },
  };
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query } = JSON.parse(body);
    if (/webhookSubscriptions/.test(query))
      return Response.json({
        data: {
          webhookSubscriptions: {
            nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
          },
        },
      });
    if (/accessScopes/.test(query))
      return Response.json({
        data: { currentAppInstallation: { accessScopes: [] } },
      });
    if (/productVariants/.test(query))
      return Response.json({
        data: {
          productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      });
    throw Error("Unexpected Shopify request");
  };
  const { app, d, work } = build(env, () => api, { features });
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    v.seal(shop, {
      accessToken: "offline-secret",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  const accept = () =>
    signingGate(env, d, v)
      .forShop(shop)
      .handle(shop, { owner }, "agreementStart", {
        authorized: true,
        reviewedShop: shop,
        revision: acceptanceReview(true).revision,
      });
  const admin = (action, token = "owner", rest = {}) => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send({ action, ...rest });
  };
  const hook = (topic, payload, { signed = true, domain = shop } = {}) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", domain)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-7")
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "invalid")
      .send(payload);
  return {
    app,
    d,
    work,
    env,
    admin,
    hook,
    accept,
    seen: () => globalThis[id] ?? [],
    purges: () => globalThis[id + ":expire"] ?? [],
  };
}
function silence(t) {
  const lines = [];
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
  return lines;
}

test("feature migrations run for every discovered feature, flag on or off", async (t) => {
  for (const flag of ["1", null]) {
    const { d } = await fixture(t, { flag });
    for (const table of ["demo_notes", "demo_shadow", "feature_mail"])
      assert.ok(
        d.one(
          "select 1 from sqlite_master where type='table' and name=?",
          table,
        ),
        table,
      );
  }
});

test("feature actions run only behind the session, staff, agreement and role checks", async (t) => {
  const lines = silence(t);
  const { app, admin, accept, d } = await fixture(t);
  await admin("demoRead", null).expect(401);
  await admin("demoRead", "forged").expect(401);
  await admin("demoRead", "expired").expect(401);
  // The merchant agreement gate applies before any feature code.
  const gated = await admin("demoWrite", "owner", { note: "early" }).expect(
    403,
  );
  assert.equal(gated.body.error, "agreement_required");
  assert.equal(d.one("select count(*) n from demo_notes").n, 0);
  accept();
  const { body } = await admin("demoRead", "viewer").expect(200);
  assert.deepEqual(body, {
    shop,
    subject: "2",
    leaked: false,
    owner: false,
    reader: "functionfunctionfunction",
  });
  // canEdit is required unless an action opts out.
  const refused = await admin("demoWrite", "viewer", { note: "x" }).expect(403);
  assert.equal(refused.body.error, "staff_access");
  await admin("demoWrite", "staff", { note: "kept" }).expect(200, {
    saved: true,
  });
  assert.equal(
    d.one("select note from demo_notes where shop=?", shop).note,
    "kept",
  );
  // Declared owner and canReport requirements.
  await admin("demoOwner", "staff").expect(403);
  await admin("demoOwner", "owner").expect(200, { ok: true });
  // A typed refusal keeps its code. An unexpected error stays generic.
  const typed = await admin("demoWrite", "owner", { note: 5 }).expect(422);
  assert.equal(typed.body.error, "note_required");
  await admin("demoCrash", "owner").expect(502);
  assert.ok(!lines.join("\n").includes("buyer@example.test"));
  // The scoped product endpoint never dispatches a feature action.
  await request(app)
    .post("/admin/plans")
    .set("Authorization", "Bearer owner")
    .send({
      action: "demoRead",
      resource: "gid://shopify/Product/1",
    })
    .expect(400);
  await admin("notAnAction", "owner").expect(400);
});

test("a feature whose flag is off is inert", async (t) => {
  silence(t);
  for (const flag of [null, "0", "true"]) {
    const { admin, accept, app, hook, work, seen } = await fixture(t, { flag });
    accept();
    await admin("demoRead", "owner").expect(400);
    await request(app)
      .post("/proxy/f/demo/ping?shop=" + shop + "&signature=good")
      .send({})
      .expect(404);
    await request(app).get("/f/demo/hello/x").expect(404);
    await hook("orders/cancelled", { id: 1 }).expect(400);
    await work();
    assert.deepEqual(seen(), []);
    const page = await request(app)
      .get("/?shop=" + shop)
      .expect(200);
    assert.ok(!page.text.includes("demo-fixture-panel"));
    const { body } = await admin("load", "owner").expect(200);
    assert.equal(body.features, undefined);
  }
});

test("feature proxy routes inherit signature validation and the agreement gate", async (t) => {
  silence(t);
  const { app, accept } = await fixture(t);
  const ping = (query) =>
    request(app)
      .post("/proxy/f/demo/ping?" + query)
      .send({});
  await ping("shop=" + shop).expect(401);
  await ping("shop=" + shop + "&signature=bad").expect(401);
  await ping("shop=not-a-shop&signature=good").expect(401);
  await ping("shop=other.myshopify.com&signature=good").expect(401);
  await ping("shop=" + shop + "&signature=good").expect(403);
  accept();
  await ping("shop=" + shop + "&signature=good").expect(200, {
    shop,
    feature: "demo",
  });
});

test("feature public routes are namespaced and can verify feature-scoped link tokens", async (t) => {
  const { app, env } = await fixture(t);
  const good = signLink(env, "demo", ["hello"]);
  assert.match(good, /^[A-Za-z0-9_-]{43}$/);
  await request(app)
    .get("/f/demo/hello/" + good)
    .expect(200, { valid: true });
  for (const forged of [
    signLink(env, "other", ["hello"]),
    signLink(env, "demo", ["bye"]),
    "x",
  ])
    await request(app)
      .get("/f/demo/hello/" + forged)
      .expect(200, { valid: false });
  assert.equal(verifyLink(env, "demo", ["hello"], good), true);
  assert.equal(verifyLink(env, "demo", ["hello"], undefined), false);
});

test("feature webhook topics are accepted only with a valid signature and are isolated", async (t) => {
  const lines = silence(t);
  const { hook, seen, d } = await fixture(t, { broken: true });
  await hook("orders/cancelled", { id: 41 }, { signed: false }).expect(401);
  await hook(
    "orders/cancelled",
    { id: 41 },
    { domain: "other.myshopify.com" },
  ).expect(401);
  assert.deepEqual(seen(), []);
  // alpha throws first. demo still runs, and Shopify is asked to retry.
  await hook("orders/cancelled", { id: 41 }).expect(500);
  assert.deepEqual(seen(), [
    ["hook", shop, "orders/cancelled", "41", "event-7"],
  ]);
  // A topic nobody handles is still refused.
  await hook("orders/updated", { id: 41 }).expect(400);
  // A built-in topic keeps its own handling and then reaches the feature.
  const before = d.one("select dirty from stores where shop=?", shop).dirty;
  await hook("products/update", { id: 9 }).expect(200);
  assert.equal(
    d.one("select dirty from stores where shop=?", shop).dirty,
    before + 1,
  );
  assert.deepEqual(seen().at(-1), ["product", shop, "9"]);
  await hook("products/update", "{", {}).expect(400);
  assert.ok(
    lines.some((line) => line === "Feature webhook failed alpha Error"),
  );
  assert.ok(!lines.join("\n").includes("buyer@example.test"));
});

test("a failing feature webhook alone asks for redelivery", async (t) => {
  silence(t);
  const { hook, seen } = await fixture(t);
  await hook("orders/cancelled", { id: 5 }).expect(200);
  await hook("orders/cancelled", { id: 6, explode: true }).expect(500);
  assert.equal(seen().length, 2);
});

test("feature ticks run inside the worker and a failure is isolated and counted", async (t) => {
  const lines = silence(t);
  const healthy = await fixture(t);
  healthy.accept();
  for (let pass = 0; pass < 3; pass++) await healthy.work();
  assert.deepEqual(healthy.seen(), Array(3).fill(["tick", shop, "function"]));
  await request(healthy.app).get("/health").expect(200);
  assert.ok(!lines.some((line) => /failed/i.test(line)), lines.join("\n"));

  const failing = await fixture(t, { broken: true });
  // No tick before the merchant agreement is accepted.
  await failing.work();
  assert.deepEqual(failing.seen(), []);
  failing.accept();
  for (let pass = 0; pass < 3; pass++) await failing.work();
  // alpha throws on every pass. demo still ticks each time.
  assert.deepEqual(failing.seen(), Array(3).fill(["tick", shop, "function"]));
  assert.equal(
    lines.filter((line) => line === "Feature tick failed alpha Error").length,
    3,
  );
  await request(failing.app).get("/health").expect(503);
});

test("feature retention runs for every shop, before the agreement gate and with the flag off", async (t) => {
  const lines = silence(t);
  const day = 86400000;
  // Flag off and the current agreement not accepted: no tick, no Shopify.
  const { app, d, work, seen, purges } = await fixture(t, { flag: "0" });
  globalThis.fetch = async () => {
    throw Error("Unexpected Shopify request");
  };
  d.run(
    "insert into demo_shadow values(?,'old'),(?,'old'),(?,'keep')",
    shop,
    shop,
    shop,
  );
  for (const [key, age] of [
    ["stale", 31],
    ["recent", 29],
  ])
    d.run(
      `insert into feature_mail(shop,feature,key,body_tag,state,started,updated)
       values(?,'demo',?,'tag','accepted',?,?)`,
      shop,
      key,
      Date.now() - age * day,
      Date.now() - age * day,
    );
  const refs = () =>
    d.all("select ref from demo_shadow order by ref").map(({ ref }) => ref);
  await work();
  assert.deepEqual(refs(), ["keep", "old"]);
  assert.deepEqual(
    d.all("select key from feature_mail").map(({ key }) => key),
    ["recent"],
  );
  // "more" was reported, so the next pass continues instead of waiting.
  await work();
  assert.deepEqual(refs(), ["keep"]);
  await work();
  assert.deepEqual(purges(), Array(3).fill([shop, "undefined", "number"]));
  // Nothing was left, so the following passes wait for the hourly purge.
  await work();
  await work();
  assert.equal(purges().length, 3);
  assert.deepEqual(seen(), []);
  await request(app).get("/health").expect(200);
  assert.ok(!lines.some((line) => /failed/i.test(line)), lines.join("\n"));

  // A failing hook is isolated, counted and retried on the next pass.
  const failing = await fixture(t, { flag: "0", broken: true });
  failing.d.run("insert into demo_shadow values(?,'old')", shop);
  for (let pass = 0; pass < 3; pass++) await failing.work();
  assert.equal(
    failing.d.one("select count(*) n from demo_shadow").n,
    0,
    "demo still purges",
  );
  assert.equal(failing.purges().length, 3);
  assert.equal(
    lines.filter((line) => line === "Feature retention failed alpha Error")
      .length,
    3,
  );
  assert.ok(!lines.some((line) => line.includes("buyer@example.test")));
  await request(failing.app).get("/health").expect(503);
});

test("the admin shell hands each enabled feature panel its load data and helpers", async (t) => {
  silence(t);
  // Guards the one generic call that feature panels depend on.
  assert.match(
    readFileSync(new URL("./admin.html", import.meta.url), "utf8"),
    /Object\.entries\(data\.features\|\|\{\}\)[\s\S]{0,80}window\.psFeatures\?\.\[name\]\?\.\(wrap,view,data,requestAction,\(\)=>call\("load"\)\)/,
  );
  const { app, admin, accept } = await fixture(t, { broken: true });
  accept();
  await admin("demoWrite", "owner", { note: "one" }).expect(200);
  const page = await request(app)
    .get("/?shop=" + shop)
    .expect(200);
  const w = new JSDOM(page.text, { runScripts: "outside-only" }).window;
  t.after(() => w.close());
  w.shopify = { idToken: async () => "owner" };
  w.fetch = async (path, { headers, body }) => {
    assert.equal(path, "/admin");
    const r = await request(app).post("/admin").set(headers).send(body);
    return {
      ok: r.ok,
      status: r.status,
      headers: { get: (name) => r.get(name) },
      json: async () => JSON.parse(r.text),
    };
  };
  const settle = async (done) => {
    for (let turn = 0; turn < 200 && !done(); turn++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(done(), w.document.getElementById("notice").textContent);
  };
  const panel = w.document.getElementById("demo-fixture-panel");
  for (const script of w.document.querySelectorAll("script:not([src])"))
    if (script.type !== "module") w.eval(script.textContent);
  assert.equal(w.fixtureDraws, undefined);
  assert.ok(panel.hidden);
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  await settle(() => w.fixtureDraws);
  // alpha's renderer throws. The dashboard and demo still render.
  assert.ok(!w.document.getElementById("dashboard").hidden);
  assert.deepEqual(JSON.parse(JSON.stringify(w.fixtureDraws.at(-1))), {
    view: { notes: 1 },
    shop,
    attached: true,
    helpers: "functionfunction",
  });
  assert.ok(!panel.hidden);
  assert.ok(w.document.getElementById("alpha-fixture-panel").hidden);
  assert.equal(w.fixtureDraws.length, 1);
  // The helpers are the shell's own: an action, then a full reload.
  assert.deepEqual(
    JSON.parse(
      JSON.stringify(
        await w.fixtureRequest({ action: "demoWrite", note: "two" }),
      ),
    ),
    { saved: true },
  );
  const draws = w.fixtureDraws.length;
  await w.fixtureReload();
  await settle(() => w.fixtureDraws.length > draws);
  assert.deepEqual(JSON.parse(JSON.stringify(w.fixtureDraws.at(-1).view)), {
    notes: 2,
  });
});

test("feature panels are appended to the admin shell and load reports enabled features", async (t) => {
  silence(t);
  const { app, admin, accept } = await fixture(t, { broken: true });
  const page = await request(app)
    .get("/?shop=" + shop)
    .expect(200);
  assert.ok(page.text.includes('<section id="demo-fixture-panel" hidden>'));
  assert.ok(
    page.text.indexOf("demo-fixture-panel") > page.text.indexOf("migration"),
  );
  accept();
  await admin("demoWrite", "owner", { note: "one" }).expect(200);
  const { body } = await admin("load", "owner").expect(200);
  assert.deepEqual(body.features, {
    alpha: { failed: true },
    demo: { notes: 1 },
  });
  assert.equal(body.shop, shop);
});

test("feature erase hooks fire on shop and customer redaction", async (t) => {
  const lines = silence(t);
  // Erasure runs even with the flag off: data may predate the switch.
  for (const flag of ["1", null]) {
    const { d, hook, seen } = await fixture(t, { flag });
    for (const ref of ["77", "78", "keep"])
      d.run("insert into demo_shadow values(?,?)", shop, ref);
    await hook(
      "customers/redact",
      {
        shop_domain: shop,
        customer: { id: 3 },
        orders_to_redact: [77, 78, 77],
      },
      { signed: false },
    ).expect(401);
    assert.deepEqual(seen(), []);
    await hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 3 },
      orders_to_redact: [77, 78, 77],
    }).expect(200);
    assert.deepEqual(
      seen().filter(([kind]) => kind.startsWith("erase")),
      [
        ["eraseCustomer", shop, "3"],
        ["eraseOrder", shop, "77"],
        ["eraseOrder", shop, "78"],
      ],
    );
    assert.deepEqual(
      d.all("select ref from demo_shadow").map((row) => row.ref),
      ["keep"],
    );
    d.run("insert into demo_notes values(?,'private')", shop);
    await hook("shop/redact", { shop_domain: shop }).expect(200);
    assert.deepEqual(seen().at(-1), ["eraseShop", shop]);
    for (const table of ["demo_shadow", "demo_notes", "stores"])
      assert.equal(d.one("select count(*) n from " + table).n, 0, table);
  }
  // One failing eraser does not stop the others, and Shopify retries.
  const { d, hook, seen } = await fixture(t, { broken: true });
  d.run("insert into demo_shadow values(?,'77')", shop);
  await hook("customers/redact", {
    shop_domain: shop,
    customer: { id: 3 },
    orders_to_redact: [77],
  }).expect(500);
  assert.equal(d.one("select count(*) n from demo_shadow").n, 0);
  await hook("app/uninstalled", {}).expect(500);
  assert.deepEqual(seen().at(-1), ["eraseShop", shop]);
  assert.ok(lines.includes("Feature erasure failed alpha Error"));
});

test("startup refuses colliding or malformed features", async (t) => {
  const load = (files) => loadFeatures(directory(t, files));
  const one = (name, rest) => `export default { name: "${name}", ${rest} };`;
  const action = "actions: { shared: { handler() {} } }";
  await assert.rejects(
    load({ a: one("a", action), b: one("b", action) }),
    /already belongs to a/,
  );
  await assert.rejects(load({ a: one("b", "") }), /directory name/);
  await assert.rejects(load({ a: one("a", "ticks() {}") }), /unknown field/);
  await assert.rejects(
    load({ a: one("a", "expire: 30") }),
    /expire must be a function/,
  );
  await assert.rejects(load({ a: one("a", 'flag: "lower"') }), /invalid flag/);
  await assert.rejects(
    load({ a: one("a", 'panel: "../admin.html"') }),
    /panel/,
  );
  await assert.rejects(
    load({ a: one("a", "actions: { go: { owner: 1, handler() {} } }") }),
    /boolean/,
  );
  await assert.rejects(load({ a: "export const x = 1;" }), /default export/);
  await assert.rejects(load({ Bad_Name: one("Bad_Name", "") }), /invalid/);
  assert.deepEqual(await loadFeatures(join(tmpdir(), randomUUID())), []);
  // A built-in action name is refused when the app is built, whatever the flag.
  const features = await load({
    a: one("a", 'flag: "FEATURE_A", actions: { publish: { handler() {} } }'),
  });
  assert.throws(
    () =>
      build(
        {
          DB_PATH: ":memory:",
          DATA_KEY: Buffer.alloc(32).toString("base64"),
          APP_URL: "https://example.org",
          SHOPIFY_API_KEY: "test",
          SHOPIFY_API_SECRET: "test",
        },
        undefined,
        { features },
      ),
    /built-in action/,
  );
});

test("the shared mail helper records intent, never repeats a confirmed send and stays inside the QA inbox", async (t) => {
  const { d } = await fixture(t);
  const env = {
    NODE_ENV: "staging",
    DATA_KEY: randomBytes(32).toString("base64"),
    RESEND_API_KEY: "re_fixture",
    MAIL_FROM: "PreStockIt <mail@example.test>",
    QA_INBOX: "qa@example.test",
  };
  const message = {
    key: "confirm:1",
    to: "qa@example.test",
    subject: "Preorder confirmed",
    text: "Thanks",
  };
  const calls = [];
  let reply = () => new Response("", { status: 500 });
  const send = async (url, options) => {
    calls.push({ url, ...options });
    // Intent is durable before the provider is contacted.
    assert.equal(
      d.one("select state from feature_mail where key=?", current).state,
      "processing",
    );
    return reply();
  };
  let current;
  const mail = (overrides = {}, settings = env) => {
    current = overrides.key ?? message.key;
    return sendMail(
      d,
      settings,
      shop,
      "demo",
      { ...message, ...overrides },
      send,
    );
  };
  assert.equal(await mail({}, { ...env, RESEND_API_KEY: "" }), "unavailable");
  assert.equal(await mail({ to: "buyer@example.test" }), "blocked");
  assert.equal(await mail({}, { ...env, QA_INBOX: undefined }), "blocked");
  await assert.rejects(mail({ key: "bad key" }));
  await assert.rejects(mail({ subject: "a\nb" }));
  assert.equal(calls.length, 0);
  assert.equal(d.one("select count(*) n from feature_mail").n, 0);

  assert.equal(await mail(), "uncertain");
  assert.equal(await mail({ text: "Different" }), "changed");
  assert.equal(calls.length, 1);
  reply = () => new Response("", { status: 429 });
  assert.equal(await mail(), "retry");
  reply = () => Response.json({ id: "receipt-1" });
  assert.equal(await mail(), "accepted");
  assert.equal(await mail(), "accepted");
  assert.equal(await mail({ text: "Different" }), "accepted");
  assert.equal(calls.length, 3);
  // One stable provider key per message, distinct per shop and feature.
  const keys = new Set(calls.map((call) => call.headers["Idempotency-Key"]));
  assert.equal(keys.size, 1);
  assert.equal(JSON.parse(calls[0].body).to[0], "qa@example.test");
  const row = d.one("select * from feature_mail");
  assert.equal(row.attempts, 3);
  // The record holds no address, subject or body.
  assert.ok(!/qa@example|Preorder|Thanks/.test(JSON.stringify(row)));

  reply = () => new Response("", { status: 422 });
  assert.equal(await mail({ key: "confirm:2" }), "failed");
  assert.equal(await mail({ key: "confirm:2" }), "failed");
  assert.equal(calls.length, 4);
  assert.notEqual(calls[3].headers["Idempotency-Key"], [...keys][0]);
  // Past the provider's idempotency window an unknown outcome is final.
  reply = () => {
    throw Error("timeout");
  };
  assert.equal(await mail({ key: "confirm:3" }), "uncertain");
  d.run(
    "update feature_mail set started=started-? where key='confirm:3'",
    86400000,
  );
  assert.equal(await mail({ key: "confirm:3" }), "uncertain");
  assert.equal(calls.length, 5);
  // Production may address the buyer.
  reply = () => Response.json({ id: "receipt-2" });
  assert.equal(
    await mail(
      { key: "confirm:4", to: "buyer@example.test" },
      { ...env, NODE_ENV: "production" },
    ),
    "accepted",
  );
  // An optional reply address: one valid address, part of the recorded
  // payload, and absent from the request unless it was given.
  assert.equal("reply_to" in JSON.parse(calls.at(-1).body), false);
  await assert.rejects(mail({ key: "ticket:1", replyTo: "not an address" }));
  await assert.rejects(
    mail({ key: "ticket:1", replyTo: "a@example.test, b@example.test" }),
  );
  reply = () => {
    throw Error("timeout");
  };
  const ticket = { key: "ticket:1", replyTo: "owner@example.test" };
  assert.equal(await mail(ticket), "uncertain");
  assert.equal(JSON.parse(calls.at(-1).body).reply_to, "owner@example.test");
  assert.equal(
    await mail({ ...ticket, replyTo: "other@example.test" }),
    "changed",
  );
  assert.equal(await mail({ key: "ticket:1" }), "changed");
  reply = () => Response.json({ id: "receipt-3" });
  assert.equal(await mail(ticket), "accepted");
  assert.ok(
    !/owner@example/.test(
      JSON.stringify(d.all("select * from feature_mail where key='ticket:1'")),
    ),
  );
  d.run("delete from stores where shop=?", shop);
  assert.equal(d.one("select count(*) n from feature_mail").n, 0);
});

test("with no feature directories the app has no feature surface", async () => {
  const { app, d } = build(
    {
      DB_PATH: ":memory:",
      DATA_KEY: Buffer.alloc(32).toString("base64"),
      APP_URL: "https://example.org",
      SHOPIFY_API_KEY: "test",
      SHOPIFY_API_SECRET: "test",
    },
    undefined,
    { features: [] },
  );
  assert.equal(
    d.one("select 1 from sqlite_master where name='feature_mail'"),
    undefined,
  );
  await request(app).get("/f/demo/hello/x").expect(404);
  await request(app).post("/proxy/f/demo/ping").send({}).expect(401);
});

test("images ship feature directories without tests and need no per-feature edit", () => {
  const read = (path) => readFileSync(path, "utf8");
  for (const file of ["Dockerfile", "production/Dockerfile"]) {
    const text = read(file);
    assert.match(text, /^COPY features \.\/features\/$/m);
    assert.match(text, / registry\.js feature-kit\.js /);
    assert.match(text, /find features -type f -exec chmod 0444/);
    assert.match(
      text,
      /^USER node\n(?:.*\n)*RUN .*loadFeatures\('features'\)/m,
    );
  }
  const ignore = read(".dockerignore");
  assert.match(ignore, /^!features\nfeatures\/\*\*\/\*\.test\.\*$/m);
  assert.ok(existsSync("features/README.md"));
  assert.ok(!existsSync("shopify.app.toml"));
  assert.match(read("shopify.app.example.toml"), /write_order_edits/);
});
