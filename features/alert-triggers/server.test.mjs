// The feature mounted in the real application: session and role checks,
// the signed proxy, signed webhooks, the flag, and the worker's retention.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";

const shop = "demo.myshopify.com";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "alert-triggers",
);

function fixture(flag = "1") {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    RESEND_API_KEY: "fixture",
    MAIL_FROM: "Shop <alerts@example.test>",
    FEATURE_ALERT_TRIGGERS: flag,
  };
  // Tokens: "owner" may edit, "viewer" may not, "forged" is rejected.
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (token === "forged") throw Error("Invalid signature");
        return {
          sub: token === "owner" ? "1" : "2",
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          exp: Math.ceil(Date.now() / 1000) + 300,
          aud: "fixture",
        };
      },
    },
    auth: {
      tokenExchange: async ({ sessionToken }) => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user:
              sessionToken === "owner"
                ? {
                    id: "1",
                    email: "owner@example.test",
                    account_owner: true,
                    email_verified: true,
                  }
                : { id: "2" },
            associated_user_scope:
              sessionToken === "viewer"
                ? "read_inventory,read_products,read_purchase_options"
                : "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest }) => ({
        valid: rawRequest.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  const { app, d, work } = build(env, () => api, { features });
  d.run("insert into stores(shop) values(?)", shop);
  const admin = (body, token = "owner") =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + token)
      .send(body);
  const proxy = (path, body, signature = "good") =>
    request(app)
      .post(
        "/proxy/f/alert-triggers/" +
          path +
          "?shop=" +
          shop +
          "&signature=" +
          signature,
      )
      .send(body);
  const hook = (topic, body, signed = "signed") =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-1")
      .set("x-fixture", signed)
      .set("Content-Type", "application/json")
      .send(JSON.stringify(body));
  return { app, d, work, admin, proxy, hook, env };
}

const settings = {
  action: "alertTriggersSave",
  followupMax: 2,
  followupHours: 48,
  locations: ["11", "22"],
  groupSize: 25,
  groupMinutes: 30,
  anyOption: true,
};
const signup = {
  version: 1,
  kind: "any",
  product: "900",
  email: "buyer@example.test",
};
function soldOutProduct(d) {
  for (const [id, stock] of [
    ["1", 0],
    ["2", 4],
  ])
    d.run(
      "insert into items(shop,id,title,url,stock,product_gid) values(?,?,?,?,?,?)",
      shop,
      id,
      "Shirt " + id,
      "https://demo.example/products/shirt",
      stock,
      "gid://shopify/Product/900",
    );
}

test("settings are saved only by staff who may edit, from a valid session", async () => {
  const { admin, d } = fixture();
  const stored = () =>
    d.one("select * from alert_triggers_shop where shop=?", shop);
  await request(fixture().app).post("/admin").send(settings).expect(401);
  await admin(settings, "forged").expect(401);
  await admin(settings, "viewer").expect(403, { error: "staff_access" });
  assert.equal(stored(), undefined);
  // The shop always comes from the session, never from the body.
  await admin({ ...settings, shop: "other.myshopify.com" }).expect(400);
  await admin({ ...settings, followupMax: 4 }).expect(400);
  await admin({ ...settings, followupHours: 0 }).expect(400);
  await admin({ ...settings, locations: ["11", "11"] }).expect(400);
  await admin({ ...settings, groupSize: 1001 }).expect(400);
  assert.equal(stored(), undefined);
  await admin(settings).expect(200, { ok: true });
  assert.equal(stored().followup_hours, 48);
  assert.equal(stored().locations, '["11","22"]');

  await admin(
    { action: "alertTriggersVariant", id: "1", reset: true },
    "viewer",
  ).expect(403);
  await admin({ action: "alertTriggersVariant", id: "1", reset: true }).expect(
    200,
    { ok: false, reason: "unknown_variant" },
  );
  await admin(
    { action: "alertTriggersLaunch", product: "800", enabled: false },
    "viewer",
  ).expect(403);
  // Reading the inventory source needs no edit access.
  await admin({ action: "alertTriggersSource", id: "1" }, "viewer").expect(
    200,
    {
      ok: false,
      reason: "unknown_variant",
    },
  );
  await admin({ action: "alertTriggersSource", id: "abc" }, "viewer").expect(
    400,
  );
});

test("storefront signup needs the signed proxy and a valid body", async () => {
  const { admin, proxy, d } = fixture();
  soldOutProduct(d);
  await admin(settings).expect(200);
  const count = () => d.one("select count(*) n from alert_triggers_waitlist").n;
  await proxy("join", signup, "bad").expect(401);
  await proxy("join", { ...signup, version: 2 }).expect(400);
  await proxy("join", { ...signup, product: "9 or 1=1" }).expect(400);
  assert.equal(count(), 0);
  const { body } = await proxy("join", signup).expect(200);
  assert.equal(count(), 1);
  assert.equal(
    d.one("select shop from alert_triggers_waitlist").shop,
    shop,
    "the shop comes from the signed query",
  );
  await proxy("leave", { version: 1, receipt: body.receipt }, "bad").expect(
    401,
  );
  assert.equal(count(), 1);
  await proxy("leave", { version: 1, receipt: body.receipt }).expect(202);
  assert.equal(count(), 0);
});

test("a signed order webhook stops reminders for the buyer, an unsigned one does not", async (t) => {
  const { hook, d, env } = fixture();
  soldOutProduct(d);
  const { recipientDigest } = await import("../../alerts.js");
  d.run(
    `insert into alert_triggers_followups(shop,code,id,recipient,email,created)
     values(?,?,'1',?,'sealed',?)`,
    shop,
    "v2-a",
    recipientDigest(env.DATA_KEY, shop, "buyer@example.test"),
    Date.now(),
  );
  const state = () => d.one("select state,email from alert_triggers_followups");
  const order = {
    id: 5001,
    email: "buyer@example.test",
    line_items: [{ variant_id: 1, product_id: 900 }],
  };
  await hook("orders/create", order, "unsigned").expect(401);
  assert.equal(state().state, "waiting");
  await hook("orders/create", order).expect(200);
  assert.deepEqual({ ...state() }, { state: "purchased", email: "" });
  // Shopify may deliver the same event again.
  await hook("orders/paid", order).expect(200);
  assert.deepEqual({ ...state() }, { state: "purchased", email: "" });
});

test("everything is inert with the flag off, and retention still runs", async (t) => {
  const { admin, proxy, hook, app, d, work } = fixture("0");
  soldOutProduct(d);
  await admin(settings).expect(400);
  await admin({ action: "alertTriggersSource", id: "1" }).expect(400);
  await proxy("join", signup).expect(404);
  await hook("orders/create", { line_items: [] }).expect(400);
  await request(app)
    .get("/f/alert-triggers/forget/w-00000000-0000-4000-8000-000000000000.x")
    .expect(404);
  assert.equal(d.one("select count(*) n from alert_triggers_shop").n, 0);

  // Data written while the flag was on is still purged on schedule.
  const now = Date.now();
  for (const [code, sent] of [
    ["old", now - 31 * 86400000],
    ["recent", now - 86400000],
  ])
    d.run(
      `insert into alert_triggers_waitlist(shop,kind,product,recipient,email,code,created,sent)
       values(?,'any','900',?,'',?,?,?)`,
      shop,
      code,
      code,
      sent,
      sent,
    );
  d.run(
    "insert into alert_triggers_followups(shop,code,id,recipient,email,created) values(?,'orphan','1','r','e',?)",
    shop,
    now,
  );
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  globalThis.fetch = async () => {
    throw Error("Unexpected network request");
  };
  const { error } = console;
  console.error = () => {};
  try {
    await work();
  } finally {
    console.error = error;
  }
  assert.deepEqual(
    d.all("select code from alert_triggers_waitlist").map((row) => row.code),
    ["recent"],
  );
  assert.equal(d.one("select count(*) n from alert_triggers_followups").n, 0);
});

test("uninstalling the shop removes every row", async () => {
  const { admin, proxy, hook, d } = fixture();
  soldOutProduct(d);
  await admin(settings).expect(200);
  await proxy("join", signup).expect(200);
  d.run(
    "insert into alert_holds(shop,id,code,until_ms) values(?,?,'',?)",
    shop,
    "1",
    Date.now() + 60000,
  );
  await hook("shop/redact", { shop_domain: shop }).expect(200);
  for (const table of [
    "alert_triggers_shop",
    "alert_triggers_waitlist",
    "alert_holds",
  ])
    assert.equal(d.one("select count(*) n from " + table).n, 0, table);
});

test("the panel renders in the merchant's language and hides edits from read-only staff", async (t) => {
  const { admin, d, env } = fixture();
  soldOutProduct(d);
  await admin(settings).expect(200);
  await admin({
    action: "alertTriggersVariant",
    id: "1",
    followupMax: 1,
    followupHours: null,
    locations: "all",
    groupSize: null,
    groupMinutes: null,
  }).expect(200, { ok: true });
  // The dashboard receives this object under features["alert-triggers"].
  const view = JSON.parse(
    JSON.stringify(
      features[0].feature.load({ d, shop, env, staff: { canEdit: true } }),
    ),
  );
  assert.equal(view.canEdit, true);
  assert.equal(view.settings.groupSize, 25);
  assert.equal(view.variants[0].locations, "all");

  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const w = new JSDOM("<main id=cards></main>" + html, {
    runScripts: "outside-only",
  }).window;
  t.after(() => w.close());
  w.eval(w.document.querySelector("script").textContent);
  const calls = [];
  const draw = (language, canEdit) =>
    w.psFeatures["alert-triggers"](
      w.document.getElementById("cards"),
      { ...view, canEdit },
      { language },
      async (body) => {
        calls.push(body);
        return { ok: true };
      },
      async () => {},
    );
  const panel = w.document.getElementById("alertTriggersPanel");
  assert.ok(panel.hidden);
  draw("fr", true);
  draw("fr", true);
  assert.ok(!panel.hidden);
  assert.equal(panel.querySelector("h2").textContent, "Déclencheurs d’alertes");
  assert.equal(w.document.getElementById("atFollowupHours").value, "48");
  assert.equal(w.document.getElementById("atLocations").value, "11, 22");
  assert.equal(
    w.document.getElementById("atVariants").tBodies[0].rows.length,
    1,
  );
  w.document
    .getElementById("atShop")
    .dispatchEvent(new w.Event("submit", { cancelable: true }));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [settings]);
  draw("es", false);
  assert.equal(panel.querySelector("h2").textContent, "Activadores de avisos");
  assert.ok(w.document.querySelector("#atShop button").disabled);
  assert.ok(!w.document.getElementById("atSourceCheck").disabled);
  // Every label exists in all three languages.
  for (const language of ["en", "fr", "es"]) {
    draw(language, true);
    for (const node of panel.querySelectorAll("[data-at]"))
      assert.ok(node.textContent.trim(), language + ":" + node.dataset.at);
  }
});
