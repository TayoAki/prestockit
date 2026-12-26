// The market signup rule (features/markets) holds on EVERY route that can
// create a signup or alert, through one helper (features/markets/gate.js):
// the built-in /proxy/subscribe, the signup form route, the any-option and
// coming-soon waitlist, text alerts, the public API, the Flow action,
// Shopify POS and the waitlist import. The country is the route's own
// server-side context, never a value in a buyer's request body.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import request from "supertest";
import { createKey } from "../public-api/keys.js";
import { consentVersion } from "../sms/messages.js";
import { confirmLink, rejoinLink } from "../signup/core.js";
import {
  posCountry,
  signupGate,
  signupRestricted,
  storefrontCountry,
} from "../markets/gate.js";
import { buyer, shop, wired } from "./fixture.mjs";

const names = [
  "markets",
  "signup",
  "sms",
  "public-api",
  "channels",
  "alert-triggers",
  "flow",
  "waitlist-import",
  "quick-cards",
];
const day = 86400000;
// A Canadian and a US number: the two countries in the price table.
const canadian = "+14165550123";
const american = "+14155550123";

// Double opt-in (features/signup) holds a signup instead of storing it, so
// that feature is loaded only by the tests that are about it.
function setup(t, env = {}, { signup = false } = {}) {
  const f = wired(t, signup ? names : names.filter((n) => n !== "signup"), [], {
    env: {
      TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32),
      TWILIO_AUTH_TOKEN: "t".repeat(32),
      TWILIO_MESSAGING_SERVICE_SID: "MG" + "0".repeat(32),
      ...env,
    },
    http: {
      "partners.shopify.com": async () => new Response("", { status: 503 }),
    },
  });
  const now = Date.now();
  // Variant 101 of product 9: sold out, waitlist open.
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group,product_gid)
     values(?,'101','Mug',?,0,'DENY',0,1,0,'gid://shopify/Product/9')`,
    shop,
    "https://" + shop + "/products/mug",
  );
  f.d.run("insert into catalog_health values(?,?,?,'ready')", shop, now, now);
  f.d.run(
    "insert into alert_triggers_shop(shop,any_option,updated) values(?,1,?)",
    shop,
    now,
  );
  f.d.run(
    "insert into sms_settings(shop,enabled,restock,cap_micros,updated) values(?,1,1,50000000,?)",
    shop,
    now,
  );
  const market = (key, countries, signup) =>
    f.d.run(
      "insert into markets_markets(shop,key,name,countries,signup) values(?,?,?,?,?)",
      shop,
      key,
      key,
      JSON.stringify(countries),
      signup,
    );
  // Europe takes no signups. North America does. Other countries do.
  const restrict = () => {
    market("eu", ["DE", "FR"], 0);
    market("na", ["CA", "US"], 1);
  };
  const key = createKey(f.d, shop, "storefront", "write", now).key;
  const part = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const body =
    part({ alg: "HS256", typ: "JWT" }) +
    "." +
    part({
      iss: "https://" + shop + "/admin",
      dest: "https://" + shop,
      aud: f.env.SHOPIFY_API_KEY,
      sub: "7",
      exp: Math.ceil(now / 1000) + 60,
      nbf: Math.floor(now / 1000) - 5,
    });
  const jwt =
    body +
    "." +
    createHmac("sha256", f.env.SHOPIFY_API_SECRET)
      .update(body)
      .digest("base64url");
  // through: the storefront country of the market path, or none.
  const path = (through, route) =>
    (through ? "f/markets/c/" + through + "/" : "") + route;
  let run = 0;
  let line = 0;
  const routes = {
    // Storefront routes: (through, bodyCountry). A country in the body must
    // never count.
    "built-in": (through, claimed) =>
      f.proxy(path(through, "subscribe"), {
        id: "101",
        email: buyer,
        version: 2,
        ...(claimed ? { country: claimed } : {}),
      }),
    signup: (through, claimed) =>
      f.proxy(path(through, "f/signup/subscribe"), {
        id: "101",
        email: buyer,
        version: 2,
        ...(claimed ? { country: claimed } : {}),
      }),
    "alert-triggers": (through, claimed) =>
      f.proxy(path(through, "f/alert-triggers/join"), {
        version: 1,
        kind: "any",
        product: "9",
        email: buyer,
        ...(claimed ? { country: claimed } : {}),
      }),
    sms: (through, phone = american) =>
      f.proxy(path(through, "f/sms/subscribe"), {
        id: "101",
        phone,
        consent: consentVersion,
      }),
    // The merchant's own authenticated systems: (country).
    "public-api": (country) =>
      request(f.app)
        .post("/f/public-api/v1/restock-signups")
        .set("Authorization", "Bearer " + key)
        .send({
          variantId: "101",
          email: buyer,
          confirmed: true,
          ...(country ? { country } : {}),
        }),
    pos: () =>
      request(f.app)
        .post("/f/channels/pos/alert")
        .set("Authorization", "Bearer " + jwt)
        .send({ variant: "101", email: buyer, consent: true }),
    flow: async (country) => {
      const id = "run-" + ++run;
      const raw = JSON.stringify({
        shop_id: 1,
        shopify_domain: shop,
        action_run_id: id,
        action_definition_id: "add-restock-subscriber",
        handle: "add-restock-subscriber",
        properties: {
          variant: "101",
          email: buyer,
          ...(country === undefined ? {} : { country }),
        },
      });
      const res = await request(f.app)
        .post("/f/flow/action")
        .set("Content-Type", "application/json")
        .set(
          "x-shopify-hmac-sha256",
          createHmac("sha256", f.env.SHOPIFY_API_SECRET)
            .update(raw)
            .digest("base64"),
        )
        .send(raw);
      const row = f.d.one(
        "select state,outcome from flow_runs where shop=? and run_id=?",
        shop,
        id,
      );
      return { status: res.status, body: { ...row } };
    },
    // One import of one row per call. Answers the row's outcome word.
    import: async (country, email = buyer) => {
      const batch = (
        await f
          .admin({
            action: "waitlistImportBegin",
            origin: "standard_csv",
            rows: 1,
            attest: true,
          })
          .expect(200)
      ).body.batch;
      const sent = await f
        .admin({
          action: "waitlistImportRows",
          batch,
          rows: [
            {
              line: ++line,
              email,
              variant: "101",
              optIn: true,
              optInAt: new Date(Date.now() - 3 * day).toISOString(),
              source: "restock_form",
              ...(country ? { country } : {}),
            },
          ],
        })
        .expect(200);
      return { status: 200, body: sent.body.results[0].outcome };
    },
  };
  const stored = () =>
    [
      "alerts",
      "signup_pending",
      "sms_subs",
      "alert_triggers_waitlist",
      "markets_signups",
    ]
      .filter((table) =>
        f.d.one("select 1 from sqlite_master where name=?", table),
      )
      .map((table) => f.d.one("select count(*) n from " + table).n);
  return { ...f, routes, restrict, stored, market, withSignup: signup };
}
const recorded = (f) =>
  f.d
    .all("select market,country from markets_signups where shop=?", shop)
    .map((row) => ({ ...row }));
const is = async (call, status, body, label) => {
  const answer = await call;
  assert.equal(answer.status, status, label);
  if (body !== undefined) assert.deepEqual(answer.body, body, label);
};

test("the built-in /proxy/subscribe applies the market rule and never reads a country from the body", async (t) => {
  const f = setup(t);
  f.restrict();
  const before = f.stored();
  const call = f.routes["built-in"];
  // No market path: the country cannot be established, so a shop that
  // restricts signups refuses. A claimed country in the body changes nothing.
  await is(call(), 409, undefined, "no country");
  await is(call(null, "CA"), 409, undefined, "country in the body");
  await is(call("DE"), 409, undefined, "closed market");
  await is(call("DE", "CA"), 409, undefined, "closed market, body claims CA");
  await is(call("ZZ9"), 409, undefined, "not a country");
  assert.deepEqual(f.stored(), before);
  assert.equal(f.mail.length, 0);
  // An open market, and a country in no market ("other countries": open).
  await is(call("CA"), 202, undefined, "open market");
  await is(call("JP"), 202, undefined, "other countries");
  assert.deepEqual(
    recorded(f),
    [{ market: "na", country: "CA" }],
    "a repeat creates no new alert, so the alert keeps its first market",
  );
});

test("the signup form route applies the market rule; body.country only decides double opt-in", async (t) => {
  const f = setup(t, {}, { signup: true });
  f.restrict();
  const before = f.stored();
  const call = f.routes.signup;
  await is(call(), 409, undefined, "no country");
  await is(call(null, "CA"), 409, undefined, "country in the body");
  await is(call("FR"), 409, undefined, "closed market");
  await is(call("FR", "CA"), 409, undefined, "closed market, body claims CA");
  assert.deepEqual(f.stored(), before);
  await is(call("US"), 202, undefined, "open market");
  // Double opt-in: the request waits for the buyer, and keeps its market.
  // The same holds for a request from the merchant's own systems.
  await is(f.routes["public-api"]("CA"), 202, undefined, "API, open market");
  assert.deepEqual(
    f.d
      .all("select details from signup_pending where shop=?", shop)
      .map((row) => f.v.open(shop, row.details).market),
    [{ key: "na", country: "US" }],
    "one pending request per address and item, with the first market",
  );
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
});

test("the any-option and coming-soon waitlist applies the market rule", async (t) => {
  const f = setup(t);
  f.restrict();
  const before = f.stored();
  const call = f.routes["alert-triggers"];
  const refused = { error: "unavailable" };
  await is(call(), 409, refused, "no country");
  await is(call(null, "CA"), 409, refused, "country in the body");
  await is(call("DE"), 409, refused, "closed market");
  await is(call("DE", "CA"), 409, refused, "closed market, body claims CA");
  assert.deepEqual(f.stored(), before);
  await is(call("CA"), 200, undefined, "open market");
  assert.equal(
    f.d.one("select count(*) n from alert_triggers_waitlist").n,
    1,
    "stored once",
  );
});

test("text alerts apply the market rule to the country of the number and to the storefront country", async (t) => {
  const f = setup(t);
  // The control: without a restriction both numbers pass the market rule
  // and stop at the next check (test numbers only).
  await is(f.routes.sms(null, canadian), 403, { error: "test_only" });
  await is(f.routes.sms(null, american), 403, { error: "test_only" });
  f.market("closed", ["CA", "DE"], 0);
  f.market("open", ["US"], 1);
  const refused = { error: "unsupported_country" };
  // The number's own country is closed, whatever the storefront says.
  await is(f.routes.sms(null, canadian), 422, refused, "Canadian number");
  await is(f.routes.sms("US", canadian), 422, refused, "Canadian via US");
  // An open number from a closed storefront market.
  await is(f.routes.sms("DE", american), 422, refused, "US number via DE");
  // An open number: no market path is needed, the number is the evidence.
  await is(f.routes.sms(null, american), 403, { error: "test_only" });
  await is(f.routes.sms("US", american), 403, { error: "test_only" });
  assert.equal(f.d.one("select count(*) n from sms_subs").n, 0);
});

test("the public API applies the market rule to the country the merchant's server states", async (t) => {
  const f = setup(t);
  f.restrict();
  const before = f.stored();
  const call = f.routes["public-api"];
  await is(call(), 409, { error: "market_unknown" }, "no country");
  await is(call("DE"), 409, { error: "market_closed" }, "closed market");
  assert.deepEqual(f.stored(), before);
  await is(call("de"), 400, undefined, "not a country code");
  await is(call("CA"), 202, undefined, "open market");
  assert.deepEqual(recorded(f), [{ market: "na", country: "CA" }]);
});

test("Shopify POS applies the market rule to the country saved for in-person signups", async (t) => {
  const f = setup(t);
  f.restrict();
  const before = f.stored();
  const refused = { error: "unavailable" };
  await is(f.routes.pos(), 409, refused, "no in-person country saved");
  const save = (posCountry) =>
    f
      .admin({
        action: "marketsSettings",
        guard: false,
        unknown: { preorder: true, signup: true, alerts: true },
        posCountry,
      })
      .expect(200, { ok: true });
  await save("DE");
  assert.equal(posCountry(f.d, f.env, shop), "DE");
  await is(f.routes.pos(), 409, refused, "in-person country is closed");
  assert.deepEqual(f.stored(), before);
  await save("CA");
  await is(f.routes.pos(), 202, { accepted: true }, "in-person country open");
  assert.deepEqual(recorded(f), [{ market: "na", country: "CA" }]);
  // Saving the other settings without the field keeps the country.
  await f
    .admin({
      action: "marketsSettings",
      guard: false,
      unknown: { preorder: true, signup: true, alerts: true },
    })
    .expect(200);
  assert.equal(posCountry(f.d, f.env, shop), "CA");
  await f
    .admin({
      action: "marketsSettings",
      guard: false,
      unknown: { preorder: true, signup: true, alerts: true },
      posCountry: "Canada",
    })
    .expect(400);
});

test("the Flow action applies the market rule to its optional country field", async (t) => {
  const f = setup(t);
  f.restrict();
  const before = f.stored();
  const refused = { state: "refused", outcome: "market_closed" };
  await is(f.routes.flow(), 422, refused, "no country");
  await is(f.routes.flow(""), 422, refused, "field left empty");
  await is(f.routes.flow("DE"), 422, refused, "closed market");
  assert.deepEqual(f.stored(), before);
  await is(f.routes.flow(" ca "), 200, { state: "done", outcome: null });
  assert.deepEqual(recorded(f), [{ market: "na", country: "CA" }]);
  await is(f.routes.flow("Germany"), 422, undefined, "not a country code");
});

test("the waitlist import skips and reports rows for closed markets", async (t) => {
  const f = setup(t);
  f.restrict();
  const before = f.stored();
  const call = f.routes.import;
  await is(call(), 200, "market_closed", "no country column");
  await is(call("DE"), 200, "market_closed", "closed market");
  await is(call("Germany"), 200, "market_closed", "not a country code");
  assert.deepEqual(f.stored(), before);
  await is(call("CA"), 200, "imported", "open market");
  assert.deepEqual(recorded(f), [{ market: "na", country: "CA" }]);
  // The reason reaches the report a merchant downloads.
  assert.ok(
    readFileSync(
      new URL("../waitlist-import/panel.html", import.meta.url),
      "utf8",
    ).includes("market_closed"),
  );
});

test("a held request and a rejoin link ask the market rule again when the buyer returns", async (t) => {
  const f = setup(t, {}, { signup: true });
  f.restrict();
  const close = (signup) =>
    f.d.run("update markets_markets set signup=? where key='na'", signup);
  const count = (table) => f.d.one("select count(*) n from " + table).n;
  const press = async () => {
    const { ref } = f.d.one(
      "select ref from signup_pending where shop=?",
      shop,
    );
    return (
      await request(f.app)
        .post(new URL(confirmLink(f.env, shop, ref)).pathname)
        .expect(200)
    ).text;
  };
  // Double opt-in holds the request with its market. The merchant closes
  // the market before the buyer confirms: nothing is stored, and the
  // request is gone.
  await is(f.routes["public-api"]("CA"), 202);
  assert.equal(count("signup_pending"), 1);
  close(0);
  assert.match(await press(), /no longer valid/);
  assert.deepEqual([count("signup_pending"), count("alerts")], [0, 0]);
  // Open again: the confirmed alert keeps its market.
  close(1);
  f.d.run("delete from signup_pending");
  await is(f.routes["public-api"]("CA"), 202);
  assert.match(await press(), /confirmed|received/i);
  assert.equal(count("alerts"), 1);
  assert.deepEqual(recorded(f), [{ market: "na", country: "CA" }]);

  // The alert is used. Its rejoin link renews it only while the market of
  // the country kept with it still takes signups.
  await f
    .admin({
      action: "signupSave",
      confirm: "off",
      consent: false,
      askName: false,
      rejoin: true,
      saveCustomers: false,
      consentText: { en: "", fr: "", es: "" },
    })
    .expect(200);
  const { code } = f.d.one("select code from alerts where shop=?", shop);
  f.d.run("update alerts set sent=?,email='' where shop=?", Date.now(), shop);
  const link = rejoinLink(f.env, f.v, shop, code, buyer).replace(
    f.env.APP_URL,
    "",
  );
  close(0);
  assert.match((await request(f.app).post(link)).text, /no longer valid/);
  assert.equal(f.d.one("select code from alerts").code, code);
  close(1);
  assert.match((await request(f.app).post(link)).text, /Request received/);
  const renewed = f.d.one("select code,sent from alerts");
  assert.notEqual(renewed.code, code);
  assert.equal(renewed.sent, null);
  assert.deepEqual(
    f.d
      .all(
        "select market,country from markets_signups where code=?",
        renewed.code,
      )
      .map((row) => ({ ...row })),
    [{ market: "na", country: "CA" }],
  );
});

// What every route answers when the market rule does not apply.
const open = async (f, label) => {
  await is(f.routes["built-in"](), 202, undefined, label);
  if (f.withSignup) await is(f.routes.signup(), 202, undefined, label);
  await is(f.routes["alert-triggers"](), 200, undefined, label);
  await is(f.routes.sms(null, canadian), 403, { error: "test_only" }, label);
  await is(f.routes["public-api"](), 202, undefined, label);
  await is(f.routes.pos(), 202, { accepted: true }, label);
  await is(f.routes.flow(), 200, { state: "done", outcome: null }, label);
  await is(f.routes.import(), 200, "already_registered", label);
};

test("a shop that restricts no market accepts signups without a country on every route", async (t) => {
  const f = setup(t);
  // Markets exist, and all of them take signups.
  f.market("eu", ["DE", "FR"], 1);
  assert.equal(signupRestricted(f.d, f.env, shop), false);
  await open(f, "no restriction");
});

test("with FEATURE_MARKETS off the same closed markets change nothing on any route", async (t) => {
  const f = setup(t, { FEATURE_MARKETS: "0" });
  f.restrict();
  f.d.run(
    "insert into markets_settings(shop,unknown_signup) values(?,0)",
    shop,
  );
  assert.equal(signupRestricted(f.d, f.env, shop), false);
  assert.deepEqual(signupGate(f.d, f.env, shop, "DE"), { ok: true });
  await open(f, "flag off");
  assert.equal(f.d.one("select count(*) n from markets_signups").n, 0);
});

test('"other countries" closed: only a country inside an open market signs up', async (t) => {
  const f = setup(t);
  f.market("na", ["CA", "US"], 1);
  f.d.run(
    "insert into markets_settings(shop,unknown_signup) values(?,0)",
    shop,
  );
  assert.equal(signupRestricted(f.d, f.env, shop), true);
  await is(f.routes["built-in"]("JP"), 409, undefined, "other country");
  await is(f.routes["built-in"](), 409, undefined, "no country");
  await is(f.routes["built-in"]("US"), 202, undefined, "open market");
});

test("the gate: one decision, the same for every caller", (t) => {
  const f = setup(t);
  const gate = (countries) => signupGate(f.d, f.env, shop, countries);
  assert.deepEqual(gate(undefined), { ok: true });
  assert.deepEqual(gate("DE"), {
    ok: true,
    market: { key: "", country: "DE" },
  });
  f.restrict();
  assert.deepEqual(gate(undefined), { ok: false, reason: "market_unknown" });
  assert.deepEqual(gate([]), { ok: false, reason: "market_unknown" });
  assert.deepEqual(gate([undefined, null]), {
    ok: false,
    reason: "market_unknown",
  });
  assert.deepEqual(gate("Germany"), { ok: false, reason: "market_unknown" });
  assert.deepEqual(gate(["CA", "x"]), { ok: false, reason: "market_unknown" });
  assert.deepEqual(gate("DE"), { ok: false, reason: "market_closed" });
  assert.deepEqual(gate(["CA", "DE"]), { ok: false, reason: "market_closed" });
  assert.deepEqual(gate(["ca", undefined]), {
    ok: true,
    market: { key: "na", country: "CA" },
  });
  // A market without countries closes nothing.
  const g = setup(t);
  g.market("empty", [], 0);
  assert.equal(signupRestricted(g.d, g.env, shop), false);
  // The storefront country exists only where the market path put it.
  assert.equal(storefrontCountry({ body: { country: "CA" } }), undefined);
  assert.equal(storefrontCountry({ query: { country: "CA" } }), undefined);
  assert.equal(
    storefrontCountry({ marketContext: { country: null } }),
    undefined,
  );
  assert.equal(storefrontCountry({ marketContext: { country: "CA" } }), "CA");
});

test("every source file that can create a signup asks the market gate", () => {
  // Any new route that stores a signup must call signupGate. This lists the
  // ways a signup is stored today and fails for a file that uses one without
  // importing the gate.
  const creates =
    /\bsubscribePublic\(|\bsubscribeOnBehalf\(|\bholdSignupRow\(|INSERT INTO sms_subs\(|insert or ignore into alert_triggers_waitlist\(/;
  // Definitions of those functions, and the confirmation step of a request
  // the gate already allowed.
  const exempt = new Set(["alerts.js", "features/signup/core.js"]);
  const root = new URL("../../", import.meta.url);
  const files = ["server.js", "alerts.js"];
  for (const feature of readdirSync(new URL("features/", root), {
    withFileTypes: true,
  }))
    if (feature.isDirectory())
      for (const file of readdirSync(new URL("features/" + feature.name, root)))
        if (/\.js$/.test(file) && !/\.test\./.test(file))
          files.push("features/" + feature.name + "/" + file);
  const creating = files.filter(
    (file) =>
      !exempt.has(file) &&
      creates.test(readFileSync(new URL(file, root), "utf8")),
  );
  assert.deepEqual(creating.sort(), [
    "features/alert-triggers/index.js",
    "features/channels/pos.js",
    "features/flow/index.js",
    "features/public-api/index.js",
    "features/signup/index.js",
    "features/sms/index.js",
    "features/waitlist-import/index.js",
    "server.js",
  ]);
  for (const file of creating) {
    const source = readFileSync(new URL(file, root), "utf8");
    assert.match(source, /markets\/gate\.js"/, file);
    assert.match(source, /signupGate\(/, file);
  }
  // No route reads the market country from a request body.
  for (const file of creating)
    assert.doesNotMatch(
      readFileSync(new URL(file, root), "utf8"),
      /signupGate\([^;]*\b(?:req\.)?body\.country/,
      file,
    );
});
