import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { sendMail } from "../../feature-kit.js";
import { vault } from "../../db.js";
import { notifications, recipientDigest } from "../../alerts.js";
import { withdraw } from "../../mail.js";
import feature, {
  addTag,
  createCustomer,
  customerTag,
  findCustomer,
  scopeQuery,
  updateConsent,
  updateSmsConsent,
} from "./index.js";
import { endSmsCustomer, queueSmsCustomer } from "./customers.js";
import { rejoinLink, withRejoin } from "./core.js";
import { signupExport } from "./export.js";

const shop = "demo.myshopify.com";
const buyer = "qa@example.test";
const day = 86400000;
const every = await loadFeatures(new URL("..", import.meta.url));
const features = every.filter(({ name }) => name === "signup");
// With the plans feature beside it, as in the integrated build: the registry
// only hands a feature a working ctx.withinPlan when plans is loaded.
const withPlans = every.filter(({ name }) =>
  ["signup", "plans"].includes(name),
);
const signed = "?shop=" + shop + "&signature=good";

function fixture(
  t,
  { flag = "1", settings, owner = true, extra = {}, plans = false } = {},
) {
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, () => {});
  const key = randomBytes(32);
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: key.toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    RESEND_API_KEY: "fixture",
    MAIL_FROM: "alerts@example.test",
    QA_INBOX: buyer,
    ...(flag ? { FEATURE_SIGNUP: flag } : {}),
    ...extra,
  };
  const state = { owner };
  const api = {
    session: {
      decodeSessionToken: async () => ({
        sub: "1",
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: state.owner,
              email_verified: true,
            },
            associated_user_scope:
              "read_inventory,write_products,write_purchase_options,read_orders",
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
  // Every outbound mail goes here. Nothing reaches the network.
  const mails = [];
  const mailer = { status: 200 };
  const deliver = async (url, options) => {
    mails.push({ url, ...JSON.parse(options.body) });
    return mailer.status === 200
      ? Response.json({ id: "mail-" + mails.length })
      : new Response("", { status: mailer.status });
  };
  const { app, d, work } = build(env, () => api, {
    features: plans ? withPlans : features,
    deliver,
  });
  const v = vault(key);
  d.run("insert into stores(shop,dirty) values(?,0)", shop);
  d.run(
    "insert into items(shop,id,title,url,stock) values(?,'101','Hat · Red','https://demo.example/products/hat',0)",
    shop,
  );
  d.run(
    "insert into items(shop,id,title,url,stock) values(?,'102','Hat · Blue','https://demo.example/products/hat',0)",
    shop,
  );
  const admin = (body) =>
    request(app).post("/admin").set("Authorization", "Bearer t").send(body);
  const save = (overrides = {}) =>
    admin({
      action: "signupSave",
      confirm: "off",
      consent: false,
      askName: false,
      rejoin: false,
      saveCustomers: false,
      ...overrides,
    });
  const signup = (body, query = signed) =>
    request(app)
      .post("/proxy/f/signup/subscribe" + query)
      .send({ id: "101", email: buyer, version: 2, ...body });
  const recipient = recipientDigest(env.DATA_KEY, shop, buyer);
  const count = (table) =>
    d.one("select count(*) n from " + table + " where shop=?", shop).n;
  const ctx = (g) => ({
    feature: "signup",
    d,
    v,
    env,
    shop,
    now: Date.now(),
    g,
    mail: {
      send: (target, message) =>
        sendMail(d, env, target, "signup", message, deliver),
    },
  });
  const ready = async () => {
    if (settings) await save(settings).expect(200);
  };
  return {
    app,
    d,
    v,
    env,
    work,
    admin,
    save,
    signup,
    mails,
    mailer,
    recipient,
    count,
    ctx,
    state,
    ready,
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const linkIn = (mail, kind) =>
  new RegExp("https://test\\.invalid(/f/signup/" + kind + "/\\S+)").exec(
    mail.text,
  )[1];

test("signup is inert with its flag off and the built-in signup is unchanged", async (t) => {
  const f = fixture(t, { flag: null });
  await f.save().expect(400);
  await request(f.app)
    .post("/proxy/f/signup/config" + signed)
    .send({})
    .expect(404);
  await f.signup({}).expect(404);
  await request(f.app).get("/f/signup/confirm/x").expect(404);
  // No confirmation step and no extra rows, whatever the caller passes.
  await request(f.app)
    .post("/proxy/subscribe" + signed)
    .send({ id: "101", email: buyer, version: 2 })
    .expect(202);
  assert.equal(f.count("alerts"), 1);
  const alerts = notifications(f.d, f.v, f.env);
  assert.deepEqual(
    alerts.subscribePublic(
      shop,
      "102",
      buyer,
      false,
      "en",
      undefined,
      undefined,
      {
        name: "Ana",
        consent: true,
        country: "DE",
      },
    ),
    { accepted: true },
  );
  assert.equal(f.count("alerts"), 2);
  for (const table of ["signup_pending", "signup_profiles", "signup_customers"])
    assert.equal(f.count(table), 0, table);
  assert.equal(f.mails.length, 0);
});

test("signup options expose a boolean owner role without the session identity", (t) => {
  const { d } = fixture(t);
  const owner = { id: "1", email: "owner@example.test", name: "Shop Owner" };
  for (const role of [owner, undefined, false]) {
    const view = feature.load({
      d,
      shop,
      now: Date.now(),
      staff: { owner: role },
    });
    assert.equal(view.owner, Boolean(role));
    assert.doesNotMatch(JSON.stringify(view), /owner@example|Shop Owner/);
  }
});

test("only the owner saves signup options, and every body is validated", async (t) => {
  const f = fixture(t);
  await request(f.app)
    .post("/admin")
    .send({ action: "signupSave" })
    .expect(401);
  await f.save({ confirm: "sometimes" }).expect(400);
  await f.save({ shop: "other.myshopify.com" }).expect(400);
  await f.save({ consentText: { en: "<b>x</b>", fr: "", es: "" } }).expect(400);
  const saved = await f
    .save({
      confirm: "all",
      consent: true,
      askName: true,
      consentText: { en: "Send me offers.", fr: "", es: "" },
    })
    .expect(200);
  assert.equal(saved.body.settings.confirm, "all");
  assert.equal(saved.body.settings.consentText.en, "Send me offers.");
  const config = await request(f.app)
    .post("/proxy/f/signup/config" + signed)
    .send({ locale: "fr-CA" })
    .expect(200);
  assert.equal(config.body.name, true);
  assert.equal(config.body.consent, true);
  // No custom French text: the shipped translation is used and recorded.
  assert.match(config.body.text.consent, /^Envoyez-moi aussi/);
  assert.match(config.body.text.name, /^Prénom/);
  await request(f.app)
    .post("/proxy/f/signup/config?shop=" + shop + "&signature=bad")
    .send({})
    .expect(401);
  const view = feature.load({ ...f.ctx(), staff: { owner: true } });
  assert.equal(view.settings.confirm, "all");
  assert.equal(view.retentionDays.consent, 365);
  assert.equal(view.awaitingConfirmation, 0);
  f.state.owner = false;
  await f.save().expect(403);
  await f.admin({ action: "signupConsents" }).expect(403);
  assert.equal(
    f.d.one("select confirm from signup_settings where shop=?", shop).confirm,
    "all",
  );
});

test("double opt-in is on by default for EU buyers: nothing is active before the signed link is used", async (t) => {
  const f = fixture(t, {
    settings: { confirm: "eu", askName: true, consent: true },
  });
  await f.ready();
  await f.signup({}, "?shop=" + shop + "&signature=bad").expect(401);
  await f.signup({ extra: 1 }).expect(400);
  const first = await f
    .signup({ name: " Ana ", consent: true, country: "DE", locale: "es" })
    .expect(202);
  assert.equal(first.body.confirm, true);
  assert.equal(typeof first.body.receipt, "string");
  assert.deepEqual(Object.keys(first.body).sort(), [
    "accepted",
    "confirm",
    "receipt",
    "receiptCurrent",
  ]);
  await settle();
  assert.equal(f.count("alerts"), 0);
  assert.equal(f.count("signup_pending"), 1);
  // Sealed at rest: no table holds the address or the name in the clear.
  const pending = f.d.one("select * from signup_pending");
  assert.ok(!JSON.stringify(pending).includes(buyer));
  assert.ok(!JSON.stringify(pending).includes("Ana"));
  assert.equal(pending.mail, "accepted");
  assert.equal(f.mails.length, 1);
  assert.deepEqual(f.mails[0].to, [buyer]);
  assert.equal(f.mails[0].subject, "Confirma tu aviso de disponibilidad");
  assert.match(f.mails[0].text, /^Hola Ana,/);
  assert.match(f.mails[0].text, /Hat · Red/);
  // Asking again mails nothing new and answers the same.
  const again = await f.signup({ country: "DE" }).expect(202);
  assert.equal(again.body.confirm, true);
  await settle();
  assert.equal(f.mails.length, 1);
  assert.equal(f.count("signup_pending"), 1);

  const path = linkIn(f.mails[0], "confirm");
  // A forged or altered link shows the same "no longer valid" page.
  const forged = path.slice(0, -1) + (path.endsWith("A") ? "B" : "A");
  for (const bad of [forged, "/f/signup/confirm/nope"]) {
    const page = await request(f.app).post(bad).expect(200);
    assert.match(page.text, /no longer valid/);
  }
  // Opening the link (a mail scanner does) changes nothing.
  const view = await request(f.app)
    .get(path)
    .set("Accept-Language", "fr")
    .expect(200);
  assert.match(view.text, /Confirmer l’alerte/);
  assert.match(view.get("Content-Security-Policy"), /default-src 'none'/);
  assert.match(view.get("X-Robots-Tag"), /noindex/);
  assert.equal(f.count("alerts"), 0);

  const done = await request(f.app).post(path).expect(200);
  assert.match(done.text, /Alert confirmed/);
  assert.equal(f.count("alerts"), 1);
  assert.equal(f.count("signup_pending"), 0);
  const alert = f.d.one("select * from alerts");
  assert.equal(f.v.open(shop, alert.email), buyer);
  const profile = f.d.one("select * from signup_profiles");
  assert.equal(profile.code, alert.code);
  assert.equal(f.v.open(shop, profile.name), "Ana");
  const consent = f.v.open(shop, profile.consent);
  assert.equal(consent.optin, "confirmed");
  assert.equal(consent.source, "storefront_signup_form");
  assert.equal(consent.locale, "es");
  assert.match(consent.text, /^Envíenme también/);
  assert.ok(Math.abs(consent.at - Date.now()) < 60000);
  assert.ok(!JSON.stringify(profile).includes(buyer));
  // The link is single-use. A second press creates nothing.
  const reused = await request(f.app).post(path).expect(200);
  assert.match(reused.text, /no longer valid/);
  assert.equal(f.count("alerts"), 1);
});

test("double opt-in follows the country, covers the built-in route and retries its mail from the worker", async (t) => {
  const f = fixture(t);
  // Outside the listed countries the alert starts at once.
  const direct = await f.signup({ country: "US" }).expect(202);
  assert.equal(direct.body.confirm, false);
  assert.equal(f.count("alerts"), 1);
  assert.equal(f.count("signup_pending"), 0);
  // The built-in route sends no country: treated as unknown, so held. An
  // older storefront asset cannot bypass the confirmation.
  await request(f.app)
    .post("/proxy/subscribe" + signed)
    .send({ id: "102", email: buyer, version: 2 })
    .expect(202);
  assert.equal(f.count("alerts"), 1);
  assert.equal(f.count("signup_pending"), 1);
  assert.equal(f.mails.length, 0);
  f.d.run("update signup_pending set created=created-60000");
  // A throttled provider answer is retried with the same key, then accepted.
  f.mailer.status = 429;
  await feature.tick(f.ctx());
  assert.equal(f.d.one("select mail from signup_pending").mail, "retry");
  f.mailer.status = 200;
  await feature.tick(f.ctx());
  await feature.tick(f.ctx());
  assert.equal(f.d.one("select mail from signup_pending").mail, "accepted");
  assert.equal(f.mails.length, 2);
  assert.deepEqual(f.mails[0], f.mails[1]);
  // An expired link confirms nothing.
  f.d.run("update signup_pending set created=created-?", 2 * day);
  const page = await request(f.app)
    .post(linkIn(f.mails[1], "confirm"))
    .expect(200);
  assert.match(page.text, /no longer valid/);
  assert.equal(f.count("alerts"), 1);
  // "all" holds every buyer, "off" none.
  await f.save({ confirm: "all" }).expect(200);
  f.d.run("delete from alerts");
  assert.equal((await f.signup({ country: "US" })).body.confirm, true);
  assert.equal(f.count("alerts"), 0);
  await f.save({ confirm: "off" }).expect(200);
  assert.equal(
    (await f.signup({ country: "DE", id: "102" })).body.confirm,
    false,
  );
  assert.equal(f.count("alerts"), 1);
});

test("marketing consent and first name are stored only when enabled and asked for", async (t) => {
  const f = fixture(t);
  await f.save({ confirm: "off" }).expect(200);
  // Options off: the extras are ignored, the alert stays single-use.
  await f.signup({ name: "Ana", consent: true }).expect(202);
  assert.equal(f.count("alerts"), 1);
  assert.equal(f.count("signup_profiles"), 0);
  await f
    .save({
      consent: true,
      askName: true,
      consentText: { en: "Send me offers.", fr: "", es: "" },
    })
    .expect(200);
  // No tick in the box: a name, but no consent record and no reuse.
  await f.signup({ id: "102", name: "Ana", consent: false }).expect(202);
  let profile = f.d.one("select * from signup_profiles");
  assert.equal(profile.consent, null);
  assert.equal(f.v.open(shop, profile.name), "Ana");
  assert.deepEqual(
    (await f.admin({ action: "signupConsents" }).expect(200)).body.records,
    [],
  );
  // A markup-like name is dropped, not stored.
  f.d.run("delete from alerts");
  assert.equal(f.count("signup_profiles"), 0);
  await f.signup({ name: "<script>", consent: true }).expect(202);
  profile = f.d.one("select * from signup_profiles");
  assert.equal(profile.name, null);
  const consent = f.v.open(shop, profile.consent);
  assert.equal(consent.text, "Send me offers.");
  assert.equal(consent.optin, "single");
  assert.equal(consent.email, buyer);
  const list = await f.admin({ action: "signupConsents" }).expect(200);
  assert.equal(list.body.records.length, 1);
  assert.equal(list.body.records[0].email, buyer);
  assert.equal(list.body.records[0].consentText, "Send me offers.");
  assert.equal(list.body.records[0].optIn, "single");
  // A duplicate signup changes nothing.
  await f.signup({ name: "Bea", consent: true }).expect(202);
  assert.equal(f.count("signup_profiles"), 1);
  assert.equal(f.d.one("select name from signup_profiles").name, null);
});

test("rejoining pauses at the alert limit and the same link works after an upgrade", async (t) => {
  const { saveSnapshot } = await import("../plans/meter.js");
  const f = fixture(t, { extra: { FEATURE_PLANS: "1" }, plans: true });
  await f.save({ rejoin: true }).expect(200);
  await f.signup({}).expect(202);
  const { code } = f.d.one("select code from alerts");
  f.d.run("update alerts set sent=?,email=''", Date.now());
  const path = new URL(rejoinLink(f.env, f.v, shop, code, buyer)).pathname;
  const limit = (alerts) =>
    saveSnapshot(
      f.d,
      shop,
      { allowed: true, tier: "free", limits: { alerts } },
      Date.now(),
    );
  assert.match((await request(f.app).get(path)).text, /Alert me again/);
  limit(0);
  assert.match(
    (await request(f.app).post(path)).text,
    /Please try again later/,
  );
  assert.ok(f.d.one("select sent from alerts where code=?", code).sent);
  limit(10);
  assert.match((await request(f.app).post(path)).text, /Request received/);
  assert.notEqual(
    f.d.one("select code from alerts where sent is null").code,
    code,
  );
});

test("a used alert can be rejoined once from its restock email", async (t) => {
  const f = fixture(t);
  await f.save({ confirm: "off", rejoin: true }).expect(200);
  await f.signup({ locale: "fr" }).expect(202);
  const before = f.d.one("select * from alerts");
  // The restock mail carries the link. The built-in sender adds it once.
  f.d.run("update items set stock=3 where shop=? and id='101'", shop);
  const sent = [];
  await notifications(f.d, f.v, f.env).send(shop, async (url, options) => {
    sent.push(JSON.parse(options.body));
    return Response.json({ id: "restock-1" });
  });
  assert.equal(sent.length, 1);
  const path = linkIn(sent[0], "rejoin");
  const used = f.d.one("select * from alerts");
  assert.ok(used.sent);
  assert.equal(used.email, "");
  // Nothing is kept at rest for a buyer who never comes back.
  assert.equal(f.count("signup_profiles"), 0);
  assert.ok(!path.includes(encodeURIComponent(buyer)) && !path.includes("qa@"));

  const forged = path.replace(/\.[\w-]{43}$/, "." + "A".repeat(43));
  assert.match((await request(f.app).post(forged)).text, /no longer valid/);
  assert.match((await request(f.app).get(path)).text, /Alert me again/);
  assert.equal(f.d.one("select code from alerts").code, before.code);
  // Sold out again: one press renews the request for the same address.
  f.d.run("update items set stock=0 where shop=? and id='101'", shop);
  assert.match((await request(f.app).post(path)).text, /Request received/);
  const renewed = f.d.one("select * from alerts");
  assert.equal(renewed.sent, null);
  assert.notEqual(renewed.code, before.code);
  assert.equal(f.v.open(shop, renewed.email), buyer);
  assert.equal(f.count("alerts"), 1);
  // The link ended with the alert generation it belonged to.
  assert.match((await request(f.app).post(path)).text, /no longer valid/);
  assert.equal(f.d.one("select code from alerts").code, renewed.code);

  // Option off: no link in the mail, and an old link stops working.
  f.d.run("update alerts set sent=?,email=''", Date.now());
  const link = rejoinLink(f.env, f.v, shop, renewed.code, buyer).replace(
    f.env.APP_URL,
    "",
  );
  assert.match((await request(f.app).get(link)).text, /Alert me again/);
  await f.save({ confirm: "off", rejoin: false }).expect(200);
  assert.match((await request(f.app).post(link)).text, /no longer valid/);
  assert.ok(f.d.one("select sent from alerts").sent);
  const base = { text: "body", html: "<div>body</div>" };
  assert.equal(withRejoin(f.d, f.v, f.env, shop, renewed, buyer, base), base);
  // A withdrawal deletes the alert and ends the link with it.
  await f.save({ confirm: "off", rejoin: true }).expect(200);
  const message = withRejoin(f.d, f.v, f.env, shop, renewed, buyer, base);
  assert.match(
    message.html,
    /<a href="https:\/\/test\.invalid\/f\/signup\/rejoin\//,
  );
  withdraw(f.d, renewed.code);
  assert.match((await request(f.app).post(link)).text, /no longer valid/);
  assert.equal(f.count("alerts"), 0);
});

// A scripted Shopify. The app holds write_customers unless scopes says
// otherwise; the scope question is not counted among the calls.
function shopify(script, scopes = ["read_customers", "write_customers"]) {
  const calls = [];
  const g = async (query, variables) => {
    if (query === scopeQuery) {
      if (scopes instanceof Error) throw scopes;
      return {
        currentAppInstallation: {
          accessScopes: scopes.map((handle) => ({ handle })),
        },
      };
    }
    calls.push({ query, variables });
    const answer = script(query, variables, calls);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  return {
    g,
    calls,
    writes: () => calls.filter((c) => c.query !== findCustomer),
  };
}
async function consenting(t, extra = {}) {
  const f = fixture(t);
  await f
    .save({
      confirm: "off",
      consent: true,
      askName: true,
      saveCustomers: true,
      ...extra,
    })
    .expect(200);
  await f.signup({ name: "Ana", consent: true }).expect(202);
  return f;
}
const customerRow = (f) => f.d.one("select * from signup_customers");
const loaded = (f) => feature.load({ ...f.ctx(), staff: { owner: true } });

// An in-memory Shopify that keeps customers, so that every write can be
// confirmed by the read that follows it. `before(query, variables)` may
// return an Error to throw instead of answering; `lose` names a mutation
// that is applied and then answered with a timeout.
function store(customers = [], options = {}) {
  const state = { customers, next: 7, before: null, lose: null, ...options };
  const view = (c) =>
    c && {
      id: c.id,
      tags: [...(c.tags ?? [])],
      defaultEmailAddress: c.email
        ? {
            marketingState: c.emailState ?? "NOT_SUBSCRIBED",
            marketingUpdatedAt: c.emailAt ?? null,
          }
        : null,
      defaultPhoneNumber: c.phone
        ? {
            marketingState: c.smsState ?? "NOT_SUBSCRIBED",
            marketingUpdatedAt: c.smsAt ?? null,
          }
        : null,
    };
  const api = shopify((query, variables) => {
    const early = state.before?.(query, variables);
    if (early instanceof Error) return early;
    const answer = (() => {
      if (query === findCustomer) {
        const { emailAddress, phoneNumber, id } = variables.identifier;
        return {
          customerByIdentifier:
            view(
              state.customers.find((c) =>
                id
                  ? c.id === id
                  : emailAddress
                    ? c.email === emailAddress
                    : c.phone === phoneNumber,
              ),
            ) ?? null,
        };
      }
      if (query === createCustomer) {
        const { input } = variables;
        const taken = state.customers.find(
          (c) =>
            (input.email && c.email === input.email) ||
            (input.phone && c.phone === input.phone),
        );
        if (taken || state.refuse)
          return {
            customerCreate: {
              customer: null,
              userErrors: [
                { field: ["email"], message: "Email has already been taken" },
              ],
            },
          };
        const c = {
          id: "gid://shopify/Customer/" + state.next++,
          email: input.email,
          phone: input.phone,
          firstName: input.firstName,
          tags: input.tags ?? [],
          emailState: input.emailMarketingConsent?.marketingState,
          emailAt: input.emailMarketingConsent?.consentUpdatedAt,
          emailLevel: input.emailMarketingConsent?.marketingOptInLevel,
          smsState: input.smsMarketingConsent?.marketingState,
          smsAt: input.smsMarketingConsent?.consentUpdatedAt,
        };
        state.customers.push(c);
        return { customerCreate: { customer: { id: c.id }, userErrors: [] } };
      }
      if (query === addTag) {
        const c = state.customers.find((c) => c.id === variables.id);
        c.tags = [...new Set([...(c.tags ?? []), ...variables.tags])];
        return { tagsAdd: { node: { id: c.id }, userErrors: [] } };
      }
      const c = state.customers.find(
        (c) => c.id === variables.input.customerId,
      );
      if (query === updateConsent) {
        const consent = variables.input.emailMarketingConsent;
        c.emailState = consent.marketingState;
        c.emailAt = consent.consentUpdatedAt;
        return {
          customerEmailMarketingConsentUpdate: {
            customer: { id: c.id },
            userErrors: [],
          },
        };
      }
      if (query === updateSmsConsent) {
        const consent = variables.input.smsMarketingConsent;
        c.smsState = consent.marketingState;
        c.smsAt = consent.consentUpdatedAt;
        return {
          customerSmsMarketingConsentUpdate: {
            customer: { id: c.id },
            userErrors: [],
          },
        };
      }
      throw Error("unexpected document");
    })();
    if (state.lose === query) {
      state.lose = null;
      return Object.assign(new Error("timeout"), { name: "TimeoutError" });
    }
    return answer;
  });
  return Object.assign(api, { state });
}

test("a consenting signup is saved as a Shopify customer exactly once, tagged, and confirmed by reading", async (t) => {
  const f = await consenting(t);
  // Intent is on record before anything is sent, sealed.
  let row = customerRow(f);
  assert.equal(row.state, "queued");
  assert.ok(!row.payload.includes(buyer));
  const api = store();
  await feature.tick(f.ctx(api.g));
  assert.deepEqual(api.calls[0].variables, {
    identifier: { emailAddress: buyer },
  });
  assert.equal(api.writes().length, 1);
  assert.equal(api.writes()[0].query, createCustomer);
  const { input } = api.writes()[0].variables;
  assert.equal(input.email, buyer);
  assert.equal(input.firstName, "Ana");
  assert.deepEqual(input.tags, [customerTag]);
  assert.equal(input.phone, undefined);
  assert.equal(input.smsMarketingConsent, undefined);
  assert.equal(input.emailMarketingConsent.marketingState, "SUBSCRIBED");
  assert.equal(
    input.emailMarketingConsent.marketingOptInLevel,
    "SINGLE_OPT_IN",
  );
  assert.ok(
    Date.parse(input.emailMarketingConsent.consentUpdatedAt) <= Date.now(),
  );
  // The write was read back before the row was called done.
  assert.equal(api.calls.at(-1).query, findCustomer);
  assert.equal(api.calls.length, 3);
  row = customerRow(f);
  assert.equal(row.state, "done");
  assert.equal(row.customer, "gid://shopify/Customer/7");
  assert.equal(row.payload, "");
  assert.deepEqual(JSON.parse(row.marks), {
    email: api.state.customers[0].emailAt,
  });
  assert.equal(loaded(f).customers.synced, 1);
  // Later passes and a duplicate signup send nothing more.
  await feature.tick(f.ctx(api.g));
  await f.signup({ name: "Ana", consent: true }).expect(202);
  await feature.tick(f.ctx(api.g));
  assert.equal(api.calls.length, 3);
});

test("an existing customer gets a consent update and the tag, never a downgrade or an override", async (t) => {
  const cases = [
    // [state in Shopify, when, row state, mutations sent]
    ["NOT_SUBSCRIBED", null, "done", [updateConsent, addTag]],
    ["SUBSCRIBED", null, "done", [addTag]],
    ["REDACTED", null, "skipped", []],
    ["INVALID", null, "skipped", []],
    // An unsubscribe whose time Shopify does not report is never overridden.
    ["UNSUBSCRIBED", null, "skipped", []],
    // Shopify's own confirmation is in progress: a single opt-in here must
    // not complete it.
    ["PENDING", null, "skipped", []],
    ["SOMETHING_NEW", null, "skipped", []],
    ["UNSUBSCRIBED", new Date(Date.now() + 60000).toISOString(), "skipped", []],
    [
      "UNSUBSCRIBED",
      new Date(Date.now() - day).toISOString(),
      "done",
      [updateConsent, addTag],
    ],
  ];
  for (const [emailState, emailAt, state, writes] of cases) {
    const f = await consenting(t);
    const api = store([
      { id: "gid://shopify/Customer/9", email: buyer, emailState, emailAt },
    ]);
    await feature.tick(f.ctx(api.g));
    const row = customerRow(f);
    assert.equal(row.state, state, emailState);
    assert.equal(row.payload, "");
    assert.deepEqual(
      api.writes().map((c) => c.query),
      writes,
      emailState,
    );
    if (writes.includes(updateConsent)) {
      assert.equal(
        api.writes()[0].variables.input.customerId,
        "gid://shopify/Customer/9",
      );
      assert.equal(api.state.customers[0].emailState, "SUBSCRIBED");
    }
    // A subscription the app did not make is not the app's to end later.
    if (state === "done")
      assert.equal(
        "email" in JSON.parse(row.marks),
        writes.includes(updateConsent),
      );
    // The tag is only added once consent stands.
    assert.equal(
      api.state.customers[0].tags?.includes(customerTag) ?? false,
      state === "done",
    );
    // Shopify's later unsubscribe wins here too: the consent record goes.
    assert.equal(
      loaded(f).consents,
      emailState === "UNSUBSCRIBED" && emailAt && state === "skipped" ? 0 : 1,
      emailState,
    );
  }
  // After double opt-in the level is CONFIRMED_OPT_IN.
  const f = fixture(t);
  await f
    .save({ confirm: "all", consent: true, saveCustomers: true })
    .expect(200);
  await f.signup({ consent: true }).expect(202);
  await settle();
  assert.equal(f.count("signup_customers"), 0);
  await request(f.app).post(linkIn(f.mails[0], "confirm")).expect(200);
  const api = store();
  await feature.tick(f.ctx(api.g));
  assert.equal(api.state.customers[0].emailLevel, "CONFIRMED_OPT_IN");
  // Only a confirmed signup completes Shopify's pending confirmation.
  const g = fixture(t);
  await g
    .save({ confirm: "all", consent: true, saveCustomers: true })
    .expect(200);
  await g.signup({ consent: true }).expect(202);
  await settle();
  await request(g.app).post(linkIn(g.mails[0], "confirm")).expect(200);
  const pending = store([
    { id: "gid://shopify/Customer/9", email: buyer, emailState: "PENDING" },
  ]);
  await feature.tick(g.ctx(pending.g));
  assert.equal(customerRow(g).state, "done");
  assert.equal(pending.state.customers[0].emailState, "SUBSCRIBED");
});

test("an unconfirmed customer write is settled by reading and never repeated", async (t) => {
  const f = await consenting(t);
  // The create is refused by the network before it lands.
  const lost = store([], {
    before: (query) =>
      query === createCustomer
        ? Object.assign(new Error("timeout"), { name: "TimeoutError" })
        : null,
  });
  await feature.tick(f.ctx(lost.g));
  assert.equal(customerRow(f).state, "sending");
  assert.equal(customerRow(f).kind, "create");
  // Shopify cannot be read: the row waits, and still nothing is written.
  const down = shopify(() => new Error("down"));
  await feature.tick(f.ctx(down.g));
  assert.equal(customerRow(f).state, "sending");
  assert.equal(down.writes().length, 0);
  // Three reads show no customer: the outcome stays unconfirmed, and the
  // create is not sent a second time.
  const empty = store();
  await feature.tick(f.ctx(empty.g));
  await feature.tick(f.ctx(empty.g));
  assert.equal(customerRow(f).state, "sending");
  await feature.tick(f.ctx(empty.g));
  assert.equal(customerRow(f).state, "unconfirmed");
  assert.equal(customerRow(f).payload, "");
  await feature.tick(f.ctx(empty.g));
  assert.equal(empty.writes().length, 0);
  assert.equal(lost.writes().length, 1);

  // The write did land although its answer was lost: the next read confirms
  // it without a second write.
  const g = await consenting(t);
  const landed = store([], { lose: createCustomer });
  await feature.tick(g.ctx(landed.g));
  assert.equal(customerRow(g).state, "sending");
  await feature.tick(g.ctx(landed.g));
  assert.equal(customerRow(g).state, "done");
  assert.equal(customerRow(g).customer, "gid://shopify/Customer/7");
  assert.equal(landed.writes().length, 1);
  assert.equal(landed.state.customers.length, 1);

  // The same for each later step: a lost consent update and a lost tag.
  for (const lose of [updateConsent, addTag]) {
    const h = await consenting(t);
    const api = store([{ id: "gid://shopify/Customer/9", email: buyer }], {
      lose,
    });
    await feature.tick(h.ctx(api.g));
    assert.equal(customerRow(h).state, "sending");
    await feature.tick(h.ctx(api.g));
    assert.equal(customerRow(h).state, "done");
    assert.deepEqual(
      api.writes().map((c) => c.query),
      [updateConsent, addTag],
    );
  }

  // A definite refusal is final, and an unreadable Shopify cannot loop
  // forever.
  const h = await consenting(t);
  const refused = store([], { refuse: true });
  await feature.tick(h.ctx(refused.g));
  assert.equal(customerRow(h).state, "failed");
  assert.equal(refused.writes().length, 1);
  const k = await consenting(t);
  for (let pass = 0; pass < 12; pass++) await feature.tick(k.ctx(down.g));
  assert.equal(customerRow(k).state, "failed");
  assert.equal(down.writes().length, 0);
  const view = loaded(k).customers;
  assert.deepEqual(
    [view.synced, view.pending, view.failed, view.access],
    [0, 0, 1, true],
  );
  // Option off: nothing is queued at signup and nothing new is written.
  const off = await consenting(t, { saveCustomers: false });
  assert.equal(off.count("signup_customers"), 0);
  // Switched off after a signup: the queued intent waits, unsent.
  const later = await consenting(t);
  await later.save({ consent: true, saveCustomers: false }).expect(200);
  const idle = store();
  await feature.tick(later.ctx(idle.g));
  assert.equal(idle.calls.length, 0);
  assert.equal(customerRow(later).state, "queued");
});

test("without write_customers the sync says so and does nothing", async (t) => {
  const f = await consenting(t);
  const api = store([], {});
  const none = shopify(
    (...args) => api.g(...args),
    ["read_customers", "read_orders"],
  );
  for (let pass = 0; pass < 12; pass++) await feature.tick(f.ctx(none.g));
  // Not one customer read, no write, and the intent is neither struck nor
  // failed: it waits for the permission.
  assert.equal(none.calls.length, 0);
  assert.equal(customerRow(f).state, "queued");
  assert.equal(customerRow(f).attempts, 0);
  let view = loaded(f).customers;
  assert.equal(view.access, false);
  assert.equal(view.pending, 1);
  // The scope answer is cached, then asked again; once granted, work starts.
  f.d.run("update signup_access set checked=checked-11*60000");
  await feature.tick(f.ctx(api.g));
  assert.equal(customerRow(f).state, "done");
  view = loaded(f).customers;
  assert.deepEqual([view.access, view.synced, view.pending], [true, 1, 0]);

  // Scopes that cannot be read are "not known": nothing happens either.
  const g = await consenting(t);
  const unknown = shopify((...args) => api.g(...args), new Error("down"));
  await feature.tick(g.ctx(unknown.g));
  assert.equal(unknown.calls.length, 0);
  assert.equal(customerRow(g).state, "queued");
  assert.equal(loaded(g).customers.access, null);
});

test("a duplicate is matched, not created twice: taken address, and email before phone", async (t) => {
  // Somebody creates the customer between the read and the create. Shopify
  // refuses the duplicate; the app reads again and updates that customer.
  const f = await consenting(t);
  let raced = false;
  const api = store([], {
    before: (query) => {
      if (query === createCustomer && !raced) {
        raced = true;
        api.state.customers.push({
          id: "gid://shopify/Customer/3",
          email: buyer,
        });
      }
      return null;
    },
  });
  await feature.tick(f.ctx(api.g));
  assert.equal(customerRow(f).state, "done");
  assert.equal(customerRow(f).customer, "gid://shopify/Customer/3");
  assert.deepEqual(
    api.writes().map((c) => c.query),
    [createCustomer, updateConsent, addTag],
  );
  assert.equal(api.state.customers.length, 1);
  assert.equal(api.state.customers[0].emailState, "SUBSCRIBED");

  // An SMS marketing consent (queued by a feature that collects one): the
  // customer is created with the number, its consent and the tag.
  const phone = "+15550100001";
  const at = Date.now() - 5000;
  assert.equal(
    queueSmsCustomer(f.d, f.v, f.env, shop, { phone, at, optin: "single" }),
    true,
  );
  // An invalid number, or the option off, queues nothing.
  assert.equal(
    queueSmsCustomer(f.d, f.v, f.env, shop, { phone: "555", at, optin: "x" }),
    false,
  );
  assert.equal(
    queueSmsCustomer(f.d, f.v, { ...f.env, FEATURE_SIGNUP: "0" }, shop, {
      phone,
      at,
      optin: "single",
    }),
    false,
  );
  const sms = () =>
    f.d.one("select * from signup_customers where recipient like 'sms:%'");
  assert.ok(!sms().payload.includes("5550100001"));
  await feature.tick(f.ctx(api.g));
  assert.equal(sms().state, "done");
  const created = api.state.customers.find((c) => c.phone === phone);
  assert.equal(created.smsState, "SUBSCRIBED");
  assert.equal(created.smsAt, new Date(at).toISOString());
  assert.equal(created.email, undefined);
  assert.deepEqual(created.tags, [customerTag]);
  assert.deepEqual(Object.keys(JSON.parse(sms().marks)), ["sms"]);

  // A number that already belongs to a customer is matched by phone after
  // the email lookup found nobody. Only the SMS consent is written: that
  // customer's email address is not this buyer's.
  const g = fixture(t);
  await g.save({ consent: true, saveCustomers: true }).expect(200);
  g.d.run(
    "insert into signup_customers(shop,recipient,state,payload,created,updated) values(?,?,'queued',?,1,1)",
    shop,
    "both",
    g.v.seal(shop, {
      email: buyer,
      at,
      optin: "single",
      sms: { phone, at, optin: "confirmed" },
    }),
  );
  const held = store([
    {
      id: "gid://shopify/Customer/4",
      email: "someone-else@example.test",
      phone,
      emailState: "UNSUBSCRIBED",
    },
  ]);
  await feature.tick(g.ctx(held.g));
  assert.deepEqual(
    held.calls.slice(0, 2).map((c) => c.variables.identifier),
    [{ emailAddress: buyer }, { phoneNumber: phone }],
  );
  assert.deepEqual(
    held.writes().map((c) => c.query),
    [updateSmsConsent, addTag],
  );
  assert.equal(
    held.writes()[0].variables.input.smsMarketingConsent.marketingOptInLevel,
    "CONFIRMED_OPT_IN",
  );
  assert.equal(held.state.customers[0].emailState, "UNSUBSCRIBED");
  assert.equal(held.state.customers[0].smsState, "SUBSCRIBED");
  assert.equal(customerRow(g).state, "done");

  // A number the buyer unsubscribed in Shopify after consenting stays so.
  const h = fixture(t);
  await h.save({ consent: true, saveCustomers: true }).expect(200);
  queueSmsCustomer(h.d, h.v, h.env, shop, { phone, at, optin: "single" });
  const stopped = store([
    {
      id: "gid://shopify/Customer/4",
      phone,
      smsState: "UNSUBSCRIBED",
      smsAt: new Date().toISOString(),
    },
  ]);
  await feature.tick(h.ctx(stopped.g));
  assert.equal(customerRow(h).state, "skipped");
  assert.equal(stopped.writes().length, 0);
});

test("an unsubscribe in either system wins and is mirrored to the other", async (t) => {
  const hook = (f, topic, payload, mark = "signed") =>
    request(f.app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-" + Math.random())
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", mark)
      .send(payload);
  const emailTopic = "customers_email_marketing_consent/update";
  const synced = async () => {
    const f = await consenting(t);
    const api = store();
    await feature.tick(f.ctx(api.g));
    assert.equal(customerRow(f).state, "done");
    return { f, api };
  };

  // 1. The buyer withdraws here: the subscription made in Shopify ends.
  {
    const { f, api } = await synced();
    const before = api.writes().length;
    withdraw(f.d, f.d.one("select code from alerts").code);
    assert.equal(f.count("signup_profiles"), 0);
    let row = customerRow(f);
    assert.equal(row.state, "ending");
    assert.ok(row.ended <= Date.now());
    await feature.tick(f.ctx(api.g));
    row = customerRow(f);
    assert.equal(row.state, "ended");
    const write = api.writes().at(-1);
    assert.equal(api.writes().length, before + 1);
    assert.equal(write.query, updateConsent);
    assert.deepEqual(write.variables.input, {
      customerId: "gid://shopify/Customer/7",
      emailMarketingConsent: {
        marketingState: "UNSUBSCRIBED",
        consentUpdatedAt: new Date(row.ended).toISOString(),
      },
    });
    assert.equal(api.state.customers[0].emailState, "UNSUBSCRIBED");
    // Nothing more on later passes.
    await feature.tick(f.ctx(api.g));
    assert.equal(api.writes().length, before + 1);
  }

  // 2. An unsubscribe whose answer is lost is settled by reading.
  {
    const { f, api } = await synced();
    withdraw(f.d, f.d.one("select code from alerts").code);
    api.state.lose = updateConsent;
    const before = api.writes().length;
    await feature.tick(f.ctx(api.g));
    assert.equal(customerRow(f).state, "sending");
    assert.equal(customerRow(f).kind, "unsubscribe");
    await feature.tick(f.ctx(api.g));
    assert.equal(customerRow(f).state, "ended");
    assert.equal(api.writes().length, before + 1);
  }

  // 3. The buyer subscribed again in Shopify after withdrawing here: that
  // newer opt-in is not undone by the older withdrawal.
  {
    const { f, api } = await synced();
    withdraw(f.d, f.d.one("select code from alerts").code);
    api.state.customers[0].emailAt = new Date(Date.now() + 60000).toISOString();
    const before = api.writes().length;
    await feature.tick(f.ctx(api.g));
    assert.equal(customerRow(f).state, "ended");
    assert.equal(api.writes().length, before);
    assert.equal(api.state.customers[0].emailState, "SUBSCRIBED");
  }

  // 4. A subscription the app did not make is never ended by the app.
  {
    const f = await consenting(t);
    const api = store([
      {
        id: "gid://shopify/Customer/9",
        email: buyer,
        emailState: "SUBSCRIBED",
      },
    ]);
    await feature.tick(f.ctx(api.g));
    withdraw(f.d, f.d.one("select code from alerts").code);
    assert.equal(customerRow(f).state, "done");
    await feature.tick(f.ctx(api.g));
    assert.equal(api.state.customers[0].emailState, "SUBSCRIBED");
  }

  // 5. One of two consenting alerts withdrawn: consent is still on record,
  // so Shopify is left alone. A deleted product is not a withdrawal either.
  {
    const { f, api } = await synced();
    await f.signup({ id: "102", consent: true }).expect(202);
    const codes = f.d.all("select code,id from alerts order by id");
    // The second consent is queued; withdrawing the first alert leaves it.
    assert.equal(customerRow(f).state, "queued");
    withdraw(f.d, codes[0].code);
    assert.equal(customerRow(f).state, "queued");
    await feature.tick(f.ctx(api.g));
    assert.equal(customerRow(f).state, "done");
    assert.deepEqual(Object.keys(JSON.parse(customerRow(f).marks)), ["email"]);
    f.d.run("pragma foreign_keys=on");
    f.d.run("delete from items where shop=? and id='102'", shop);
    assert.equal(f.count("alerts"), 0);
    assert.equal(customerRow(f).state, "done");
    await feature.tick(f.ctx(api.g));
    assert.equal(api.state.customers[0].emailState, "SUBSCRIBED");
  }

  // 6. The buyer withdraws while the create is in flight: once the read
  // shows it landed, it is undone.
  {
    const f = await consenting(t);
    const api = store([], { lose: createCustomer });
    await feature.tick(f.ctx(api.g));
    assert.equal(customerRow(f).state, "sending");
    withdraw(f.d, f.d.one("select code from alerts").code);
    assert.equal(customerRow(f).state, "sending");
    await feature.tick(f.ctx(api.g));
    assert.equal(customerRow(f).state, "ended");
    assert.equal(api.state.customers[0].emailState, "UNSUBSCRIBED");
    assert.deepEqual(
      api.writes().map((c) => c.query),
      [createCustomer, updateConsent],
    );
  }

  // 7. The buyer unsubscribes in Shopify: the webhook removes the consent
  // record here, keeps the alert, and nothing is written back.
  {
    const { f, api } = await synced();
    const before = api.writes().length;
    const event = (state, at, extra = {}) => ({
      customer_id: 7,
      email_address: "QA@example.test",
      email_marketing_consent: {
        state,
        opt_in_level: "single_opt_in",
        consent_updated_at: at,
      },
      ...extra,
    });
    const soon = new Date(Date.now() + 1000).toISOString();
    await hook(f, emailTopic, event("unsubscribed", soon), "forged").expect(
      401,
    );
    // An opt-in or another state records nothing.
    await hook(f, emailTopic, event("subscribed", soon)).expect(200);
    await hook(f, emailTopic, event("not_subscribed", null)).expect(200);
    await hook(f, emailTopic, { unexpected: true }).expect(200);
    // An unsubscribe older than the consent given here does not remove it.
    await hook(
      f,
      emailTopic,
      event("unsubscribed", new Date(Date.now() - day).toISOString()),
    ).expect(200);
    assert.equal(loaded(f).consents, 1);
    assert.equal(customerRow(f).state, "done");
    await hook(f, emailTopic, event("unsubscribed", soon)).expect(200);
    // Delivered twice: the same result.
    await hook(f, emailTopic, event("unsubscribed", soon)).expect(200);
    assert.equal(loaded(f).consents, 0);
    assert.equal(f.count("alerts"), 1);
    assert.equal(customerRow(f).state, "ended");
    await feature.tick(f.ctx(api.g));
    assert.equal(api.writes().length, before);
    const view = loaded(f);
    assert.equal(view.consents, 0);
    assert.equal(view.customers.unsubscribed, 1);
  }

  // 8. The same by customer ID alone, and a queued intent older than the
  // unsubscribe is dropped unsent.
  {
    const { f } = await synced();
    await hook(f, emailTopic, {
      customer_id: 7,
      email_marketing_consent: {
        state: "unsubscribed",
        consent_updated_at: new Date(Date.now() + 1000).toISOString(),
      },
    }).expect(200);
    assert.equal(loaded(f).consents, 0);
    assert.equal(customerRow(f).state, "ended");
    const g = await consenting(t);
    await hook(g, emailTopic, {
      customer_id: 99,
      email_address: buyer,
      email_marketing_consent: {
        state: "unsubscribed",
        consent_updated_at: new Date(Date.now() + 1000).toISOString(),
      },
    }).expect(200);
    assert.equal(customerRow(g).state, "ended");
    assert.equal(customerRow(g).payload, "");
    const idle = store();
    await feature.tick(g.ctx(idle.g));
    assert.equal(idle.calls.length, 0);
  }

  // 9. SMS: an unsubscribe in Shopify ends the row; a withdrawal reported
  // by the collecting feature is mirrored to Shopify.
  {
    const f = fixture(t);
    await f.save({ consent: true, saveCustomers: true }).expect(200);
    const phone = "+15550100002";
    const consent = { phone, at: Date.now() - 5000, optin: "single" };
    queueSmsCustomer(f.d, f.v, f.env, shop, consent);
    const api = store();
    await feature.tick(f.ctx(api.g));
    assert.equal(customerRow(f).state, "done");
    await hook(f, "customers_marketing_consent/update", {
      id: 7,
      phone,
      sms_marketing_consent: { state: "subscribed" },
    }).expect(200);
    assert.equal(customerRow(f).state, "done");
    await hook(f, "customers_marketing_consent/update", {
      id: 7,
      phone,
      sms_marketing_consent: { state: "unsubscribed" },
    }).expect(200);
    assert.equal(customerRow(f).state, "ended");

    const g = fixture(t);
    await g.save({ consent: true, saveCustomers: true }).expect(200);
    queueSmsCustomer(g.d, g.v, g.env, shop, consent);
    const other = store();
    await feature.tick(g.ctx(other.g));
    assert.equal(endSmsCustomer(g.d, g.env, shop, phone), true);
    await feature.tick(g.ctx(other.g));
    assert.equal(customerRow(g).state, "ended");
    assert.equal(other.state.customers[0].smsState, "UNSUBSCRIBED");
    assert.equal(other.writes().at(-1).query, updateSmsConsent);
    // Erasure by phone number finds a row that has no Shopify ID yet.
    queueSmsCustomer(g.d, g.v, g.env, shop, { ...consent, at: Date.now() });
    assert.equal(customerRow(g).state, "queued");
    await feature.erase.customer(g.ctx(), { customer: { phone } });
    assert.equal(g.count("signup_customers"), 0);
  }

  // With the flag off the topics are not handled at all.
  const off = fixture(t, { flag: null });
  await hook(off, emailTopic, {}).expect(400);
});

test("an older signup_customers table is rebuilt once and keeps its rows", async (t) => {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE stores(shop TEXT PRIMARY KEY);
    CREATE TABLE items(shop TEXT,id TEXT);
    CREATE TABLE alerts(shop TEXT,id TEXT,recipient TEXT,code TEXT,created INTEGER,sent INTEGER,attempt INTEGER,failed_at INTEGER);
    INSERT INTO stores VALUES('${shop}');
    CREATE TABLE signup_customers(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      recipient TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('queued','sending','done','skipped','failed','unconfirmed')),
      kind TEXT,payload TEXT NOT NULL DEFAULT '',customer TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,recipient));
    CREATE INDEX signup_customers_work ON signup_customers(shop,state,updated);
    INSERT INTO signup_customers VALUES('${shop}','r1','sending','create','sealed',NULL,2,5,6);
  `);
  feature.migrate(db);
  feature.migrate(db);
  assert.deepEqual(
    { ...db.prepare("SELECT * FROM signup_customers").get() },
    {
      shop,
      recipient: "r1",
      state: "sending",
      kind: "create",
      payload: "sealed",
      customer: null,
      attempts: 2,
      created: 5,
      updated: 6,
      checks: 0,
      marks: null,
      ended: null,
    },
  );
  db.exec("UPDATE signup_customers SET state='ending'");
  assert.equal(
    db
      .prepare(
        "SELECT count(*) n FROM sqlite_master WHERE name IN('signup_customers_old','signup_customers_work','signup_alert_removed')",
      )
      .get().n,
    2,
  );
});

test("customer erasure, withdrawal and retention remove what the feature holds", async (t) => {
  // One alert with consent taken while confirmation was off, and one
  // request still waiting for confirmation. With confirmation on, consent
  // is always held, whatever country the form reports.
  const f = await consenting(t);
  const options = { consent: true, askName: true, saveCustomers: true };
  await f.save({ ...options, confirm: "eu" }).expect(200);
  await f
    .signup({ id: "102", name: "Ana", consent: true, country: "US" })
    .expect(202);
  await settle();
  await f.save(options).expect(200);
  assert.equal(f.count("signup_profiles"), 1);
  assert.equal(f.count("signup_pending"), 1);
  assert.equal(f.count("signup_customers"), 1);
  const exported = signupExport(
    {
      prepare: (sql) => ({
        get: (...a) => f.d.one(sql, ...a),
        all: (...a) => f.d.all(sql, ...a),
      }),
    },
    f.env.DATA_KEY,
    shop,
    buyer,
  );
  assert.deepEqual(exported.map((r) => r.kind).sort(), [
    "shopify_customer_sync",
    "signup_profile",
    "unconfirmed_signup",
  ]);
  // The frozen item title is not buyer data and is not exported.
  assert.ok(!JSON.stringify(exported).includes("Hat"));
  const profile = exported.find((r) => r.kind === "signup_profile");
  assert.equal(profile.firstName, "Ana");
  assert.equal(profile.marketingConsent.optin, "single");
  assert.ok(!JSON.stringify(exported).includes("/f/signup/"));
  assert.deepEqual(
    signupExport(
      {
        prepare: (sql) => ({
          get: (...a) => f.d.one(sql, ...a),
          all: (...a) => f.d.all(sql, ...a),
        }),
      },
      f.env.DATA_KEY,
      shop,
      "other@example.test",
    ),
    [],
  );

  const hook = (payload, mark = "signed") =>
    request(f.app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", "customers/redact")
      .set("X-Shopify-Event-Id", "event-1")
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", mark)
      .send(payload);
  await hook(
    { shop_domain: shop, customer: { email: buyer } },
    "forged",
  ).expect(401);
  assert.equal(f.count("signup_pending"), 1);
  await hook({
    shop_domain: shop,
    customer: { id: 1, email: "QA@example.test " },
    orders_to_redact: [],
  }).expect(200);
  for (const table of [
    "alerts",
    "signup_pending",
    "signup_profiles",
    "signup_customers",
  ])
    assert.equal(f.count(table), 0, table);

  // Erasure also finds a synced customer by Shopify ID alone, flag off too.
  await f.signup({ id: "101", consent: true, country: "US" }).expect(202);
  f.d.run(
    "update signup_customers set state='done',customer='gid://shopify/Customer/44',payload=''",
  );
  await feature.erase.customer(f.ctx(), { customer: { id: 44 } });
  assert.equal(f.count("signup_customers"), 0);
  assert.equal(f.count("signup_profiles"), 0);

  f.d.run("delete from alerts");
  // Withdrawal: the alert and everything stored for it go at once.
  await f
    .signup({ id: "101", name: "Ana", consent: true, country: "US" })
    .expect(202);
  assert.equal(f.count("signup_profiles"), 1);
  assert.equal(f.count("signup_customers"), 1);
  withdraw(f.d, f.d.one("select code from alerts").code);
  assert.equal(f.count("signup_profiles"), 0);
  assert.equal(f.count("signup_customers"), 0);
});

test("retention runs with the flag off: names follow the alert, consent records expire", async (t) => {
  // Write with the flag on, purge after it was switched off, same database.
  const on = fixture(t);
  const options = { consent: true, askName: true, saveCustomers: true };
  await on.save(options).expect(200);
  await on
    .signup({ id: "101", name: "Ana", consent: true, country: "US" })
    .expect(202);
  await on.save({ ...options, confirm: "eu" }).expect(200);
  await on.signup({ id: "102", name: "Ana", country: "US" }).expect(202);
  on.d.run(
    "insert into items(shop,id,title,url,stock) values(?,'103','Hat · Green','https://demo.example/products/hat',0)",
    shop,
  );
  await on.signup({ id: "103", name: "Ana", country: "DE" }).expect(202);
  await settle();
  assert.equal(on.count("signup_profiles"), 2);
  assert.equal(on.count("signup_pending"), 1);
  // The scheduled purge of a used alert keeps the consent record without
  // the name. The alert without consent leaves nothing behind.
  on.d.run("update alerts set sent=?,email=''", Date.now() - 31 * day);
  on.d.run(
    "delete from alerts where shop=? and sent<?",
    shop,
    Date.now() - 30 * day,
  );
  const kept = on.d.all("select * from signup_profiles");
  assert.equal(kept.length, 1);
  assert.equal(kept[0].name, null);
  assert.ok(kept[0].ended);
  assert.equal(on.v.open(shop, kept[0].consent).email, buyer);
  assert.equal(on.count("signup_customers"), 1);
  // Nothing is due yet.
  assert.notEqual(await feature.expire(on.ctx()), true);
  assert.equal(on.count("signup_profiles"), 1);
  // Age every row past its period, then purge without the flag.
  on.d.run("update signup_pending set created=created-?", 3 * day + 1000);
  on.d.run("update signup_profiles set created=created-?", 365 * day + 1000);
  on.d.run("update signup_customers set updated=updated-?", 30 * day + 1000);
  on.env.FEATURE_SIGNUP = "0";
  await on.work();
  for (const table of ["signup_pending", "signup_profiles", "signup_customers"])
    assert.equal(on.count(table), 0, table);
  // Uninstall: every table goes with the store row.
  const f = fixture(t);
  await f.signup({ country: "DE" }).expect(202);
  await f.save({ confirm: "off" }).expect(200);
  f.d.run("delete from stores where shop=?", shop);
  for (const table of ["signup_pending", "signup_settings"])
    assert.equal(f.d.one("select count(*) n from " + table).n, 0, table);
});

test("the storefront form shows the app's options and falls back to the built-in signup", async (t) => {
  const js = readFileSync("extensions/storefront-source/stock.js", "utf8");
  // The options code is a separate asset. stock.js requests it the first
  // time an alert form is shown.
  const optional = readFileSync(
    "extensions/storefront-source/signup.js",
    "utf8",
  );
  const liquid = readFileSync(
    "extensions/preorder/blocks/preorder.liquid",
    "utf8",
  );
  assert.match(liquid, /"id": "signup_options"/);
  const html =
    '<div class="shopify-section"><form id="product-form-s"><input name="id" value="10"><button type="submit">Add</button></form>' +
    liquid
      .split("{% schema")[0]
      .replace(/{%.*?%}/g, "")
      .replace("{{ localization.country.iso_code | escape }}", "DE")
      .replace(
        "{{ 'signup.js' | asset_url | escape }}",
        "https://cdn.example.test/signup.js",
      )
      .replaceAll("{{ section.id | escape }}", "s")
      .replaceAll("{{ block.id | escape }}", "b")
      .replace("{{ routes.root_url | escape }}", "/")
      .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options")
      .replace("{{ product.selected_or_first_available_variant.id }}", "10")
      .replace("{{ product.id }}", "800")
      .replace("{{ theme.id }}", "100") +
    "</div>";
  const next = () => new Promise((r) => setImmediate(r));
  async function mount(config, advertised = true) {
    const w = new JSDOM(html, {
      runScripts: "outside-only",
      url: "https://shop.example.org/products/demo",
      pretendToBeVisual: true,
    }).window;
    t.after(() => w.close());
    const calls = [];
    w.fetch = async (url, options) => {
      const body = options.body && JSON.parse(options.body);
      calls.push({ path: url.pathname, body });
      if (url.pathname.endsWith("/f/signup/config"))
        return config
          ? Response.json(config)
          : new Response("", { status: 404 });
      if (url.pathname.endsWith("/subscribe"))
        return Response.json(
          {
            accepted: true,
            receipt: "r".repeat(43),
            receiptCurrent: true,
            confirm: !!config,
          },
          { status: 202 },
        );
      return Response.json({
        mode: "alert",
        mail: true,
        ...(advertised ? { signup: true } : {}),
      });
    };
    w.eval(js);
    for (let turn = 0; turn < 5; turn++) await next();
    const block = w.document.querySelector("stock-options");
    if (!advertised) {
      // The app did not say it has signup options (flag off, older app):
      // no script is added and nothing is asked, now or on submit.
      assert.equal(w.document.head.querySelectorAll("script").length, 0);
      w.eval(optional);
      for (let turn = 0; turn < 5; turn++) await next();
      assert.equal(block.signup, undefined);
      return { block, calls, w };
    }
    // The alert form is showing, so stock.js asked for the asset, once.
    const tags = [...w.document.head.querySelectorAll("script")];
    assert.deepEqual(
      tags.map((tag) => tag.src),
      ["https://cdn.example.test/signup.js"],
    );
    assert.equal(
      calls.some((c) => c.path.endsWith("/config")),
      false,
    );
    // JSDOM does not fetch it here. Run it as the browser would.
    w.eval(optional);
    for (let turn = 0; turn < 5; turn++) await next();
    return { block, calls, w };
  }
  const on = await mount({
    name: true,
    consent: true,
    confirm: "eu",
    text: {
      name: "Prénom",
      consent: "<b>Offres</b>",
      check: "Vérifiez votre boîte.",
    },
  });
  const name = on.block.querySelector("[data-signup-name]");
  const consent = on.block.querySelector("[data-signup-consent]");
  assert.equal(name.hidden, false);
  assert.equal(consent.hidden, false);
  // Text only: markup in a merchant's consent text is never parsed.
  assert.equal(consent.querySelector("span").textContent, "<b>Offres</b>");
  assert.equal(consent.querySelector("b"), null);
  assert.equal(consent.querySelector("input").checked, false);
  on.block.querySelector("[type=email]").value = "ana@example.test";
  name.querySelector("input").value = " Ana ";
  consent.querySelector("input").checked = true;
  await on.block.submit(false);
  const sent = on.calls.at(-1);
  assert.equal(sent.path, "/apps/stock-options/f/signup/subscribe");
  assert.deepEqual(
    {
      name: sent.body.name,
      consent: sent.body.consent,
      country: sent.body.country,
    },
    { name: "Ana", consent: true, country: "DE" },
  );
  assert.equal(
    on.block.querySelector("[data-panel] > [role=status]").textContent,
    "Vérifiez votre boîte.",
  );
  // No withdrawal code before the buyer has confirmed.
  assert.equal(on.block.querySelector("[data-receipt]").hidden, true);
  assert.equal(consent.querySelector("input").checked, false);

  const silent = await mount(null, false);
  silent.block.querySelector("[type=email]").value = "ana@example.test";
  await silent.block.submit(false);
  assert.deepEqual(
    silent.calls.map((c) => c.path),
    ["/apps/stock-options/status", "/apps/stock-options/subscribe"],
  );

  const off = await mount(null);
  assert.equal(off.block.querySelector("[data-signup-name]").hidden, true);
  assert.equal(off.block.querySelector("[data-signup-consent]").hidden, true);
  off.block.querySelector("[type=email]").value = "ana@example.test";
  await off.block.submit(false);
  assert.equal(off.calls.at(-1).path, "/apps/stock-options/subscribe");
  assert.equal("consent" in off.calls.at(-1).body, false);
  assert.equal(off.block.querySelector("[data-receipt]").hidden, false);
});

test("a withdrawal during the customer read sends no Shopify write", async (t) => {
  const f = await consenting(t);
  const code = f.d.one("select code from alerts").code;
  // The buyer withdraws while the worker awaits customerByIdentifier.
  const api = store([], {
    before: (query) => {
      if (query === findCustomer) withdraw(f.d, code);
      return null;
    },
  });
  await feature.tick(f.ctx(api.g));
  assert.equal(api.calls.length, 1);
  assert.equal(api.writes().length, 0);
  assert.equal(f.count("signup_customers"), 0);

  // A stale snapshot row (already withdrawn) is not even read from Shopify.
  const g = await consenting(t);
  const stale = customerRow(g);
  withdraw(g.d, g.d.one("select code from alerts").code);
  const idle = store();
  await feature.tick(g.ctx(idle.g));
  assert.equal(idle.calls.length, 0);
  assert.equal(stale.state, "queued");

  // Withdrawn and signed up again during the read: the old intent is not
  // written. The new one is, on the next pass, exactly once.
  const h = await consenting(t);
  let again = true;
  const renewed = store([], {
    before: (query) => {
      if (query === findCustomer && again) {
        again = false;
        withdraw(h.d, h.d.one("select code from alerts").code);
        notifications(h.d, h.v, h.env).subscribePublic(
          shop,
          "101",
          buyer,
          false,
          "en",
          undefined,
          undefined,
          { name: "Bea", consent: true },
        );
      }
      return null;
    },
  });
  await feature.tick(h.ctx(renewed.g));
  assert.equal(renewed.writes().length, 0);
  assert.equal(customerRow(h).state, "queued");
  await feature.tick(h.ctx(renewed.g));
  assert.equal(renewed.writes().length, 1);
  assert.equal(renewed.writes()[0].variables.input.firstName, "Bea");
  assert.equal(customerRow(h).state, "done");
});

test("the body's country cannot skip confirmation for a signup with marketing consent", async (t) => {
  const f = fixture(t);
  await f
    .save({ confirm: "eu", consent: true, askName: true, saveCustomers: true })
    .expect(200);
  const held = await f
    .signup({ name: "Ana", consent: true, country: "US" })
    .expect(202);
  assert.equal(held.body.confirm, true);
  await settle();
  assert.equal(f.count("alerts"), 0);
  assert.equal(f.count("signup_profiles"), 0);
  assert.equal(f.count("signup_customers"), 0);
  assert.equal(f.count("signup_pending"), 1);
  assert.equal(f.mails.length, 1);
  // Consent and the customer intent follow only the confirmed address.
  await request(f.app).post(linkIn(f.mails[0], "confirm")).expect(200);
  assert.equal(f.count("alerts"), 1);
  const consent = f.v.open(
    shop,
    f.d.one("select consent from signup_profiles").consent,
  );
  assert.equal(consent.optin, "confirmed");
  assert.equal(f.v.open(shop, customerRow(f).payload).optin, "confirmed");
  // Without the box the country still decides for a plain alert, and a
  // ticked box counts for nothing while the shop does not offer consent.
  const plain = await f
    .signup({ id: "102", consent: false, country: "US" })
    .expect(202);
  assert.equal(plain.body.confirm, false);
  assert.equal(f.count("alerts"), 2);
  await f.save({ confirm: "eu", consent: false }).expect(200);
  f.d.run("delete from alerts");
  const ignored = await f.signup({ consent: true, country: "US" }).expect(202);
  assert.equal(ignored.body.confirm, false);
  assert.equal(f.count("signup_profiles"), 0);
});

test("a confirmation mail is retried unchanged after the product title changes", async (t) => {
  const f = fixture(t);
  f.mailer.status = 500;
  await f.signup({ country: "DE" }).expect(202);
  await settle();
  assert.equal(f.mails.length, 1);
  assert.equal(f.d.one("select mail from signup_pending").mail, "uncertain");
  f.d.run("update items set title='Cap · Red' where id='101'");
  f.d.run("update signup_pending set created=created-60000");
  f.mailer.status = 200;
  await feature.tick(f.ctx());
  assert.equal(f.d.one("select mail from signup_pending").mail, "accepted");
  assert.equal(f.mails.length, 2);
  assert.deepEqual(f.mails[1], f.mails[0]);
  assert.match(f.mails[1].text, /Hat · Red/);
  // The frozen title is sealed with the rest of the request.
  assert.ok(
    !f.d.one("select details from signup_pending").details.includes("Hat"),
  );
});

test("an unconfirmed address is never sent a restock alert, and an erasure ends its link", async (t) => {
  const f = fixture(t);
  await f.save({ confirm: "all" }).expect(200);
  // Neither route can skip the step, whatever the body claims.
  await f.signup({ country: "US", confirmed: true }).expect(400);
  await f.signup({ country: "US" }).expect(202);
  await request(f.app)
    .post("/proxy/subscribe" + signed)
    .send({ id: "102", email: buyer, version: 2 })
    .expect(202);
  await settle();
  assert.equal(f.count("alerts"), 0);
  assert.equal(f.count("signup_pending"), 2);
  // The item returns while the request is still unconfirmed.
  f.d.run("update items set stock=9 where shop=?", shop);
  const deliver = async (url, options) => {
    f.mails.push({ url, ...JSON.parse(options.body) });
    return Response.json({ id: "alert" });
  };
  await notifications(f.d, f.v, f.env, deliver).send(shop);
  await feature.tick(f.ctx(async () => ({})));
  assert.ok(f.mails.length >= 1);
  for (const mail of f.mails)
    assert.equal(mail.subject, "Confirm your stock alert");
  // The stored request is sealed: no table holds the address in the clear.
  assert.doesNotMatch(
    JSON.stringify(f.d.all("select * from signup_pending")),
    /example\.test/,
  );
  const link = linkIn(f.mails[0], "confirm");
  await request(f.app)
    .post("/hooks")
    .set("X-Shopify-Shop-Domain", shop)
    .set("X-Shopify-Topic", "customers/redact")
    .set("X-Shopify-Event-Id", "event-erase")
    .set("X-Shopify-Triggered-At", new Date().toISOString())
    .set("x-fixture", "signed")
    .send({ shop_domain: shop, customer: { id: 1, email: buyer } })
    .expect(200);
  assert.equal(f.count("signup_pending"), 0);
  const page = await request(f.app).post(link).expect(200);
  assert.match(page.text, /no longer valid/);
  assert.equal(f.count("alerts"), 0);
});

test("marketing consent is never assumed: only a literal true on an enabled box is recorded, with text, time and source", async (t) => {
  const f = fixture(t);
  await f.save({ consent: true, askName: true }).expect(200);
  // Anything but the boolean true is refused or ignored.
  await f.signup({ consent: "true" }).expect(400);
  await f.signup({ consent: 1 }).expect(400);
  await f.signup({ id: "102" }).expect(202);
  await f.signup({ id: "102", consent: false, name: "Ann" }).expect(202);
  assert.equal(
    f.d.one("select count(*) n from signup_profiles where consent is not null")
      .n,
    0,
  );
  const before = Date.now();
  await f.signup({ consent: true, locale: "es-MX" }).expect(202);
  const row = f.d.one(
    "select consent,consent_at from signup_profiles where consent is not null",
  );
  const record = f.v.open(shop, row.consent);
  assert.equal(record.source, "storefront_signup_form");
  assert.equal(record.locale, "es");
  assert.equal(record.optin, "single");
  assert.match(record.text, /novedades y ofertas/);
  assert.ok(record.at >= before && record.at <= Date.now());
  assert.equal(row.consent_at, record.at);
  assert.doesNotMatch(row.consent, /example\.test|novedades/);
  // With the box switched off again, a ticked request records nothing new.
  await f.save({ consent: false }).expect(200);
  await f.signup({ id: "102", email: buyer, consent: true }).expect(202);
  assert.equal(
    f.d.one("select count(*) n from signup_profiles where consent is not null")
      .n,
    1,
  );
  // A withdrawal removes the consent record at once.
  withdraw(f.d, f.d.one("select code from alerts where id='101'").code);
  assert.equal(
    f.d.one("select count(*) n from signup_profiles where consent is not null")
      .n,
    0,
  );
});

test("the signup route stops at the plan limit like the built-in route", async (t) => {
  const meter = await import("../plans/meter.js");
  // A build without the plans feature never pauses anything.
  const bare = fixture(t, { extra: { FEATURE_PLANS: "1" } });
  await bare.save().expect(200);
  await bare.signup({ id: "102" }).expect(202);
  const f = fixture(t, { extra: { FEATURE_PLANS: "1" }, plans: true });
  await f.save().expect(200);
  // Without a verified plan nothing is paused.
  await f.signup({ id: "102" }).expect(202);
  meter.saveSnapshot(
    f.d,
    shop,
    { allowed: true, tier: "free", limits: { orders: 0, alerts: 0 } },
    Date.now(),
  );
  assert.equal(
    meter.planGate(f.d, f.env, shop, "alerts").reason,
    "limit",
    "the fixture reached the plan limit",
  );
  // (The gate is ctx.withinPlan from the registry, the same one the built-in
  // route applies when the plans feature is loaded: see withinPlan in
  // server.js.)
  await f.signup({}).expect(409);
  assert.equal(f.count("alerts"), 1);
  // A request that already exists is not touched.
  assert.equal(f.d.one("select id from alerts").id, "102");
});

// A private removal capability belongs only in the link on the response to
// the verified buyer's POST. No request token, address or code in page text.
function removalFrom(page, input, label) {
  assert.match(page.get("Cache-Control"), /no-store/);
  assert.equal(page.get("Referrer-Policy"), "no-referrer");
  assert.match(page.get("X-Robots-Tag"), /noindex/);
  assert.match(page.get("Content-Security-Policy"), /default-src 'none'/);
  assert.ok(!page.text.includes(input.split("/").at(-1)));
  assert.ok(!page.text.includes(buyer));
  assert.ok(!page.text.includes(shop));
  const doc = JSDOM.fragment(page.text);
  assert.equal(doc.querySelectorAll("a").length, 1);
  const link = doc.querySelector("a");
  const path = link.getAttribute("href");
  assert.match(path, /^\/forget\/v2-[a-f0-9-]{36}\.[\w-]{43}$/);
  assert.equal(link.textContent, label);
  assert.equal(link.getAttribute("referrerpolicy"), "no-referrer");
  assert.doesNotMatch(
    page.text.replace(path, ""),
    /\/forget\/|v2-|\/f\/signup\//,
  );
  return path;
}

test("a confirmed buyer controls only the new alert without an extra email", async (t) => {
  const f = fixture(t);
  await f.save({ confirm: "eu", consent: true }).expect(200);
  await f.signup({ country: "US", id: "102" }).expect(202);
  const other = f.d.one("select code from alerts where id='102'").code;
  await f.signup({ country: "FR", consent: true }).expect(202);
  await settle();
  assert.equal(f.mails.length, 1);
  const input = linkIn(f.mails[0], "confirm");
  const scan = await request(f.app).get(input).expect(200);
  assert.doesNotMatch(scan.text, /\/forget\//);
  const page = await request(f.app)
    .post(input)
    .set("Accept-Language", "fr")
    .expect(200);
  const path = removalFrom(page, input, "Supprimer l’alerte");
  assert.match(page.text, /lien privé/);
  assert.ok(!page.text.includes(other));
  assert.equal(f.count("alerts"), 2);
  const replay = await request(f.app).post(input).expect(200);
  assert.doesNotMatch(replay.text, /\/forget\//);
  const form = await request(f.app)
    .get(path)
    .set("Accept-Language", "fr")
    .expect(200);
  assert.match(form.text, /Supprimer l’alerte/);
  assert.doesNotMatch(form.text, /v2-|\/forget\//);
  assert.equal(f.count("alerts"), 2);
  const bad = path.slice(0, -1) + (path.endsWith("A") ? "B" : "A");
  await request(f.app).post(bad).expect(200);
  assert.equal(f.count("alerts"), 2);
  await request(f.app).post(path).expect(200);
  await request(f.app).post(path).expect(200);
  assert.deepEqual(
    f.d.all("select code from alerts").map((r) => r.code),
    [other],
  );
  assert.equal(f.count("signup_profiles"), 0);
  assert.equal(f.mails.length, 1);
});

test("a rejoin supplies a new removal link and leaves the old email and receipt powerless", async (t) => {
  const f = fixture(t);
  await f.save({ rejoin: true }).expect(200);
  const previous = (await f.signup({}).expect(202)).body.receipt;
  const oldCode = f.d.one("select code from alerts").code;
  f.d.run("update alerts set sent=?,email=''", Date.now());
  const input = new URL(rejoinLink(f.env, f.v, shop, oldCode, buyer)).pathname;
  const { privateAlertLink } = await import("../../alert-link.js");
  const oldRemoval = new URL(privateAlertLink(f.env, shop, oldCode)).pathname;
  f.d.run("update items set stock=1 where id='101'");
  const available = await request(f.app).post(input).expect(200);
  assert.doesNotMatch(available.text, /\/forget\//);
  f.d.run("update items set stock=0 where id='101'");
  const page = await request(f.app)
    .post(input)
    .set("Accept-Language", "es")
    .expect(200);
  const path = removalFrom(page, input, "Eliminar aviso");
  assert.match(page.text, /enlace privado/);
  assert.ok(!page.text.includes(oldCode));
  assert.ok(!page.text.includes(previous));
  await request(f.app).post(oldRemoval).expect(200);
  withdraw(f.d, previous, shop);
  assert.equal(f.count("alerts"), 1);
  await f.save({ rejoin: false }).expect(200);
  await request(f.app).get(path).expect(200);
  assert.equal(f.count("alerts"), 1);
  await request(f.app).post(path).expect(200);
  assert.equal(f.count("alerts"), 0);
  assert.equal(f.mails.length, 0);
});

test("a pending confirmation cannot expose or replace an already active alert", async (t) => {
  const f = fixture(t);
  await f.save({ confirm: "eu" }).expect(200);
  await f.signup({ country: "FR" }).expect(202);
  await settle();
  const input = linkIn(f.mails[0], "confirm");
  // A separate request became active while the confirmation was pending.
  const active = (await f.signup({ country: "US" }).expect(202)).body.receipt;
  const code = f.d.one("select code from alerts").code;
  const page = await request(f.app).post(input).expect(200);
  assert.doesNotMatch(page.text, /\/forget\//);
  for (const value of [active, code, buyer, input.split("/").at(-1)])
    assert.ok(!page.text.includes(value));
  assert.equal(f.d.one("select code from alerts").code, code);
  withdraw(f.d, active, shop);
  assert.equal(f.count("alerts"), 0);
  assert.equal(f.mails.length, 1);
});

test("the panel shows synced, pending and failed customers, and says when the permission is missing", () => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const render = (customers, language = "en-US", saveCustomers = true) => {
    const w = new JSDOM("<main></main>" + html, { runScripts: "dangerously" })
      .window;
    Object.defineProperty(w.navigator, "language", { value: language });
    const parent = w.document.querySelector("main");
    w.psFeatures.signup(
      parent,
      {
        owner: true,
        settings: {
          confirm: "eu",
          consent: true,
          askName: false,
          rejoin: false,
          saveCustomers,
          consentText: { en: "", fr: "", es: "" },
          defaultConsentText: { en: "a", fr: "b", es: "c" },
        },
        retentionDays: { unconfirmed: 3, consent: 365, customerSync: 30 },
        awaitingConfirmation: 0,
        consents: 0,
        customers,
      },
      { canEdit: true },
      async () => ({}),
      async () => {},
    );
    return parent;
  };
  const counts = {
    synced: 4,
    pending: 2,
    failed: 1,
    skipped: 0,
    unsubscribed: 3,
  };
  const ok = render({ ...counts, access: true });
  assert.match(
    ok.textContent,
    /Saved to Shopify: 4 · Waiting to be saved: 2 · Failed or not confirmed by Shopify: 1 · Unsubscribed: 3/,
  );
  assert.equal(ok.querySelector("#signup-customer-access"), null);
  assert.match(ok.textContent, /tag PreStockIt/);
  const missing = render({ ...counts, access: false });
  assert.match(
    missing.querySelector("#signup-customer-access").textContent,
    /write_customers/,
  );
  assert.match(
    render({ ...counts, access: null }).querySelector("#signup-customer-access")
      .textContent,
    /not checked/,
  );
  // Option off and nothing waiting: no note about a permission nobody uses.
  assert.equal(
    render({ ...counts, pending: 0, access: false }, "en", false).querySelector(
      "#signup-customer-access",
    ),
    null,
  );
  for (const [language, text] of [
    ["fr-FR", /write_customers.*accordée/],
    ["es-ES", /write_customers.*conceda/],
  ])
    assert.match(
      render({ ...counts, access: false }, language).querySelector(
        "#signup-customer-access",
      ).textContent,
      text,
    );
});

test("localized confirmation carries a private removal link only after the first successful confirmation", async (t) => {
  const f = fixture(t, { extra: { FEATURE_I18N: "1" } });
  await f.save({ confirm: "all" }).expect(200);
  await f.signup({ locale: "de-DE" }).expect(202);
  await settle();
  const input = linkIn(f.mails[0], "confirm");
  const confirm = () =>
    request(f.app).post(input).set("Accept-Language", "de-DE").expect(200);
  const page = await confirm();
  assert.equal(page.headers["content-language"], "de");
  const path = removalFrom(page, input, "Benachrichtigung entfernen");
  assert.match(page.text, /privaten Link/);
  assert.match(page.text, /auf Lager/);
  assert.doesNotMatch(page.text, /undefined/);
  assert.doesNotMatch((await confirm()).text, /\/forget\//);
  await request(f.app).post(path).expect(200);
  assert.equal(f.count("alerts"), 0);
});
