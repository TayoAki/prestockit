import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { sendMail } from "../../feature-kit.js";
import { createSender, sendable, ownershipRecord } from "./index.js";
import { merchantSender, resolveSender } from "./resolve.js";
import { vault } from "../../db.js";
import { notifications } from "../../alerts.js";
import { mailView } from "../../mail.js";

const shop = "demo.myshopify.com";
const other = "other.myshopify.com";
const panel = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
const GLOBAL = "PreStockIt <alerts@prestockit.test>";

// A fake Resend account. Nothing here reaches the network.
function resend() {
  const domains = new Map();
  const calls = [];
  const state = { domains, calls, fail: null, next: 1, mail: [] };
  state.request = async (url, init) => {
    const { pathname, searchParams } = new URL(url);
    assert.equal(new URL(url).origin, "https://api.resend.com");
    assert.equal(init.headers.Authorization, "Bearer domains-key");
    calls.push(init.method + " " + pathname);
    const failure = state.fail?.(init.method, pathname);
    if (failure === "throw") throw Error("socket");
    if (failure && typeof failure === "object")
      return Response.json(failure.body, { status: failure.status });
    if (failure) return Response.json({}, { status: failure });
    if (init.method === "GET" && pathname === "/domains") {
      const all = [...domains.values()];
      const after = searchParams.get("after");
      const start = after ? all.findIndex((x) => x.id === after) + 1 : 0;
      const limit = state.page ?? Number(searchParams.get("limit"));
      const data = all.slice(start, start + limit);
      return Response.json({
        object: "list",
        has_more: start + limit < all.length,
        data: data.map(({ id, name, status }) => ({ id, name, status })),
      });
    }
    if (init.method === "POST" && pathname === "/domains") {
      const { name } = JSON.parse(init.body);
      if ([...domains.values()].some((x) => x.name === name))
        // As documented: 403 validation_error, "registered already".
        return Response.json(
          {
            statusCode: 403,
            name: "validation_error",
            message: "The " + name + " domain has been registered already.",
          },
          { status: 403 },
        );
      const id = "dom-" + state.next++;
      const domain = {
        id,
        name,
        status: "not_started",
        records: [
          {
            record: "SPF",
            name: "send",
            type: "MX",
            ttl: "Auto",
            status: "not_started",
            value: "feedback-smtp.us-east-1.amazonses.com",
            priority: 10,
          },
          {
            record: "DKIM",
            name: "resend._domainkey",
            type: "TXT",
            ttl: "Auto",
            status: "not_started",
            value: "p=MIGf",
          },
        ],
      };
      domains.set(id, domain);
      if (state.loseCreate) {
        state.loseCreate = false;
        throw Error("socket");
      }
      return Response.json(domain, { status: 201 });
    }
    const id = pathname.split("/")[2];
    const domain = domains.get(id);
    if (!domain) return Response.json({ name: "not_found" }, { status: 404 });
    if (init.method === "POST" && pathname.endsWith("/verify")) {
      if (domain.status === "not_started") domain.status = "pending";
      return Response.json({ object: "domain", id });
    }
    if (init.method === "GET")
      return Response.json({ object: "domain", ...domain });
    if (init.method === "DELETE") {
      domains.delete(id);
      return Response.json({ object: "domain", id, deleted: true });
    }
    throw Error("Unexpected provider request");
  };
  state.verify = (name) => {
    for (const domain of domains.values())
      if (domain.name === name) {
        domain.status = "verified";
        for (const record of domain.records) record.status = "verified";
      }
  };
  return state;
}

function fixture({ flag = "1", owner = true, env: extra = {} } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_SENDER: flag,
    RESEND_API_KEY: "send-key",
    RESEND_DOMAINS_KEY: "domains-key",
    MAIL_FROM: GLOBAL,
    QA_INBOX: "qa@prestockit.test",
    ...extra,
  };
  const provider = resend();
  const txt = new Map();
  const dns = { fail: false };
  const feature = createSender({
    request: provider.request,
    lookupTxt: async (host) => {
      if (dns.fail) throw Object.assign(Error("dns"), { code: "ETIMEOUT" });
      if (!txt.has(host))
        throw Object.assign(Error("dns"), { code: "ENOTFOUND" });
      return txt.get(host);
    },
  });
  let current = shop;
  const api = {
    session: {
      decodeSessionToken: async () => ({
        sub: "1",
        dest: "https://" + current,
        iss: "https://" + current + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop: current,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: owner,
              email_verified: true,
            },
            associated_user_scope:
              "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: { validate: async () => ({ valid: false }) },
    utils: { validateHmac: async () => false },
  };
  const deliver = async (url, init) => {
    assert.equal(url, "https://api.resend.com/emails");
    provider.mail.push(JSON.parse(init.body));
    return Response.json({ id: "msg-" + provider.mail.length });
  };
  const { app, d } = build(env, () => api, {
    features: [{ feature, name: "sender", panel }],
    deliver,
  });
  d.run("insert into stores(shop) values(?)", shop);
  d.run("insert into stores(shop) values(?)", other);
  const admin = (body, as = shop) => {
    current = as;
    return request(app)
      .post("/admin")
      .set("Authorization", "Bearer t")
      .send(body);
  };
  const publishOwnership = (domain, as = shop) => {
    const { host, value } = ownershipRecord(env, as, domain);
    txt.set(host, [...(txt.get(host) ?? []), [value]]);
  };
  const ctx = (as = shop, now = Date.now()) => ({ d, env, shop: as, now });
  return {
    app,
    d,
    env,
    admin,
    provider,
    txt,
    dns,
    feature,
    publishOwnership,
    ctx,
    deliver,
  };
}

const settings = {
  action: "senderSave",
  domain: "mail.shop.example",
  local: "hello",
  name: "Demo Shop",
  replyTo: "help@shop.example",
};

test("a domain is registered, its records shown, and mail moves to it only after both proofs", async () => {
  const f = fixture();
  const saved = (await f.admin(settings).expect(200)).body;
  assert.equal(saved.ok, true);
  assert.equal(saved.sender.state, "pending");
  assert.deepEqual(
    saved.sender.records.map((r) => [r.purpose, r.type, r.name, r.status]),
    [
      ["SPF", "MX", "send", "not_started"],
      ["DKIM", "TXT", "resend._domainkey", "not_started"],
    ],
  );
  assert.equal(saved.sender.ownership.host, "_prestockit.mail.shop.example");
  assert.match(saved.sender.ownership.value, /^prestockit-verify=[\w-]{32}$/);
  // Not verified yet: the global sender with the merchant's reply-to.
  assert.deepEqual(resolveSender(f.d, f.env, shop), {
    from: GLOBAL,
    reply_to: "help@shop.example",
  });

  // Resend verified, but the shop's ownership record is missing.
  f.provider.verify("mail.shop.example");
  let checked = (await f.admin({ action: "senderVerify" }).expect(200)).body;
  assert.equal(checked.sender.state, "pending");
  assert.equal(checked.sender.ownership.found, false);
  assert.equal(resolveSender(f.d, f.env, shop).from, GLOBAL);

  f.publishOwnership("mail.shop.example");
  checked = (await f.admin({ action: "senderVerify" }).expect(200)).body;
  assert.equal(checked.sender.state, "verified");
  assert.equal(checked.sender.usingOwnDomain, true);
  assert.deepEqual(resolveSender(f.d, f.env, shop), {
    from: "Demo Shop <hello@mail.shop.example>",
    reply_to: "help@shop.example",
  });
  // Another shop is untouched.
  assert.deepEqual(resolveSender(f.d, f.env, other), { from: GLOBAL });
  // Exactly one provider domain was created.
  assert.equal(f.provider.calls.filter((c) => c === "POST /domains").length, 1);
});

test("a reply-to alone keeps the global sender", async () => {
  const f = fixture();
  const saved = (
    await f.admin({ ...settings, domain: "", local: "", name: "" }).expect(200)
  ).body;
  assert.equal(saved.sender.state, "reply_only");
  assert.deepEqual(resolveSender(f.d, f.env, shop), {
    from: GLOBAL,
    reply_to: "help@shop.example",
  });
  assert.deepEqual(f.provider.calls, []);
  const refused = await f
    .admin({ ...settings, domain: "", local: "", replyTo: "" })
    .expect(200);
  assert.deepEqual(refused.body, { ok: false, reason: "nothing_to_save" });
});

test("only the verified owner may use the actions, and bodies are validated", async () => {
  const staff = fixture({ owner: false });
  for (const action of [
    "senderSave",
    "senderVerify",
    "senderRemove",
    "senderTest",
  ])
    await staff.admin({ ...settings, action }).expect(403);
  assert.equal(staff.d.one("select count(*) n from sender_identities").n, 0);

  const f = fixture();
  await request(f.app).post("/admin").send(settings).expect(401);
  for (const bad of [
    { ...settings, domain: "not a domain" },
    { ...settings, domain: "UPPER.example" },
    { ...settings, local: "a b" },
    { ...settings, name: "Evil <x@y.example>" },
    { ...settings, name: "line\nbreak" },
    { ...settings, replyTo: "nope" },
    { ...settings, shop: other },
    { action: "senderVerify", shop: other },
  ])
    await f.admin(bad).expect(400);
  // Shopify's domains and the app's own sender can never be claimed.
  for (const domain of ["demo.myshopify.com", "prestockit.test"])
    assert.deepEqual((await f.admin({ ...settings, domain })).body, {
      ok: false,
      reason: "domain_reserved",
    });
  assert.deepEqual(f.provider.calls, []);
});

test("staff who are not the owner see the state but no addresses", async () => {
  const f = fixture();
  await f.admin(settings).expect(200);
  const seen = f.feature.load({ ...f.ctx(), staff: { owner: false } });
  assert.deepEqual(seen, { owner: false, state: "pending", mailReady: true });
});

test("the feature is inert with its flag off, and resolves to the global sender", async () => {
  const f = fixture({ flag: "0" });
  await f.admin(settings).expect(400);
  // Even with rows left over from when it was on.
  f.d.run(
    "insert into sender_history(shop,effective,from_address,reply_to) values(?,?,?,?)",
    shop,
    1,
    "x@mail.shop.example",
    "y@shop.example",
  );
  assert.deepEqual(resolveSender(f.d, f.env, shop), { from: GLOBAL });
  const on = { ...f.env, FEATURE_SENDER: "1" };
  assert.equal(resolveSender(f.d, on, shop).from, "x@mail.shop.example");
  // A build without the feature's tables falls back as well.
  const bare = { one: () => assert.fail("no such table") };
  assert.throws(() => bare.one());
  assert.deepEqual(
    resolveSender(
      {
        one() {
          throw Error("no such table");
        },
      },
      on,
      shop,
    ),
    { from: GLOBAL },
  );
});

test("a second shop cannot ride on, or block, another shop's domain", async () => {
  const f = fixture();
  await f.admin(settings).expect(200);
  f.provider.verify("mail.shop.example");
  f.publishOwnership("mail.shop.example");
  await f.admin({ action: "senderVerify" }).expect(200);

  // The other shop names the same, already verified, domain.
  const copied = (await f.admin(settings, other).expect(200)).body;
  assert.equal(copied.sender.state, "pending");
  const again = (await f.admin({ action: "senderVerify" }, other)).body;
  assert.equal(again.sender.state, "pending");
  assert.deepEqual(resolveSender(f.d, f.env, other), {
    from: GLOBAL,
    reply_to: "help@shop.example",
  });
  assert.notEqual(
    ownershipRecord(f.env, other, "mail.shop.example").value,
    ownershipRecord(f.env, shop, "mail.shop.example").value,
  );
  // The provider domain is shared, not created twice.
  assert.equal(f.provider.domains.size, 1);
  // Removing the copy does not delete the domain the first shop still uses.
  await f.admin({ action: "senderRemove" }, other).expect(200);
  await f.feature.tick(f.ctx(shop, Date.now() + 3600000));
  assert.equal(f.provider.domains.size, 1);
  assert.equal(
    resolveSender(f.d, f.env, shop).from,
    "Demo Shop <hello@mail.shop.example>",
  );
});

test("a provider domain that predates the app is never adopted or deleted", async () => {
  const f = fixture();
  f.provider.domains.set("pre", {
    id: "pre",
    name: "mail.shop.example",
    status: "verified",
    records: [],
  });
  f.publishOwnership("mail.shop.example");
  const saved = (await f.admin(settings).expect(200)).body;
  assert.equal(saved.issue, "domain_unavailable");
  assert.equal(saved.sender.state, "registering");
  assert.equal(resolveSender(f.d, f.env, shop).from, GLOBAL);
  await f.admin({ action: "senderRemove" }).expect(200);
  await f.feature.tick(f.ctx(shop, Date.now() + 3600000));
  assert.ok(f.provider.domains.has("pre"));
  assert.ok(!f.provider.calls.some((c) => c.startsWith("DELETE")));
});

test("a lost create answer is reconciled by reading, never by creating again", async () => {
  const f = fixture();
  f.provider.loseCreate = true;
  const first = (await f.admin(settings).expect(200)).body;
  assert.equal(first.issue, "provider_unreachable");
  assert.equal(first.sender.state, "registering");
  // The provider did create it. The retry finds it in the list.
  f.provider.page = 1;
  f.provider.domains.set("zzz", { id: "zzz", name: "unrelated.example" });
  const second = (await f.admin(settings).expect(200)).body;
  assert.equal(second.sender.state, "pending");
  assert.equal(f.provider.calls.filter((c) => c === "POST /domains").length, 1);
  assert.equal(
    f.d.one("select provider_id from sender_domains").provider_id,
    "dom-1",
  );
});

test("provider failures keep the settings and explain themselves", async () => {
  const f = fixture();
  f.provider.fail = () => 401;
  let saved = (await f.admin(settings).expect(200)).body;
  assert.equal(saved.issue, "provider_key");
  assert.equal(saved.sender.replyTo, "help@shop.example");
  f.provider.fail = (method) => (method === "POST" ? 429 : null);
  saved = (await f.admin(settings).expect(200)).body;
  assert.equal(saved.issue, "provider_busy");
  f.provider.fail = () => "throw";
  saved = (await f.admin(settings).expect(200)).body;
  assert.equal(saved.issue, "provider_unreachable");
  // The reply-to works throughout.
  assert.deepEqual(resolveSender(f.d, f.env, shop), {
    from: GLOBAL,
    reply_to: "help@shop.example",
  });
  f.provider.fail = null;
  saved = (await f.admin(settings).expect(200)).body;
  assert.equal(saved.sender.state, "pending");

  const none = fixture({
    env: { RESEND_DOMAINS_KEY: undefined, RESEND_API_KEY: undefined },
  });
  saved = (await none.admin(settings).expect(200)).body;
  assert.equal(saved.issue, "provider_not_configured");
});

test("the worker verifies a pending domain and demotes a lost ownership record after two checks", async () => {
  const f = fixture();
  await f.admin(settings).expect(200);
  f.provider.verify("mail.shop.example");
  f.publishOwnership("mail.shop.example");
  const t0 = Date.now();
  // Too soon: nothing is asked.
  const before = f.provider.calls.length;
  await f.feature.tick(f.ctx(shop, t0 + 1000));
  assert.equal(f.provider.calls.length, before);
  await f.feature.tick(f.ctx(shop, t0 + 6 * 60000));
  assert.equal(
    f.d.one("select state from sender_identities where shop=?", shop).state,
    "verified",
  );
  const verifiedAt = t0 + 6 * 60000;

  // DNS cannot be reached: no change, however often.
  f.dns.fail = true;
  for (let n = 1; n <= 3; n++)
    await f.feature.tick(f.ctx(shop, verifiedAt + n * 7 * 3600000));
  assert.equal(
    f.d.one("select state from sender_identities where shop=?", shop).state,
    "verified",
  );
  // The ownership record is definitely gone: one miss is tolerated.
  f.dns.fail = false;
  f.txt.clear();
  await f.feature.tick(f.ctx(shop, verifiedAt + 30 * 3600000));
  assert.equal(
    f.d.one("select state from sender_identities where shop=?", shop).state,
    "verified",
  );
  const demoted = verifiedAt + 37 * 3600000;
  await f.feature.tick(f.ctx(shop, demoted));
  assert.equal(
    f.d.one("select state from sender_identities where shop=?", shop).state,
    "failed",
  );
  // New mail falls back. A message first attempted while verified keeps
  // the identity it started with, so its retry payload is identical.
  assert.equal(resolveSender(f.d, f.env, shop, demoted + 1).from, GLOBAL);
  assert.equal(
    resolveSender(f.d, f.env, shop, demoted - 1).from,
    "Demo Shop <hello@mail.shop.example>",
  );
  assert.equal(resolveSender(f.d, f.env, shop, t0 - 1).from, GLOBAL);
});

test("a domain the provider no longer holds verified falls back within the hour, at the first check", async () => {
  const f = fixture();
  await f.admin(settings).expect(200);
  f.provider.verify("mail.shop.example");
  f.publishOwnership("mail.shop.example");
  const t0 = Date.now();
  await f.feature.tick(f.ctx(shop, t0 + 6 * 60000));
  const verifiedAt = t0 + 6 * 60000;
  const state = () =>
    f.d.one("select state from sender_identities where shop=?", shop).state;
  assert.equal(state(), "verified");
  const domain = [...f.provider.domains.values()][0];

  // The provider's own grace period still accepts the From.
  domain.status = "temporary_failure";
  await f.feature.tick(f.ctx(shop, verifiedAt + 3600000));
  assert.equal(state(), "verified");

  // Less than an hour since the last check: nothing is asked.
  domain.status = "failed";
  const before = f.provider.calls.length;
  await f.feature.tick(f.ctx(shop, verifiedAt + 2 * 3600000 - 1000));
  assert.equal(f.provider.calls.length, before);
  assert.equal(state(), "verified");

  // One hour after the last check, and one check is enough.
  const demoted = verifiedAt + 2 * 3600000;
  await f.feature.tick(f.ctx(shop, demoted));
  assert.equal(state(), "failed");
  assert.equal(resolveSender(f.d, f.env, shop, demoted + 1).from, GLOBAL);
  assert.equal(
    resolveSender(f.d, f.env, shop, demoted + 1).reply_to,
    "help@shop.example",
  );

  // Any status other than verified does the same, also on "Check again".
  for (const status of ["pending", "not_started", "partially_failed"]) {
    const g = fixture();
    await g.admin(settings).expect(200);
    g.provider.verify("mail.shop.example");
    g.publishOwnership("mail.shop.example");
    await g.admin({ action: "senderVerify" }).expect(200);
    assert.equal(
      resolveSender(g.d, g.env, shop).from,
      "Demo Shop <hello@mail.shop.example>",
    );
    [...g.provider.domains.values()][0].status = status;
    const checked = (await g.admin({ action: "senderVerify" }).expect(200))
      .body;
    assert.equal(checked.sender.usingOwnDomain, false);
    assert.equal(resolveSender(g.d, g.env, shop, Date.now() + 5).from, GLOBAL);
  }
});

test("delivery callbacks reach the mail log for mail sent from a merchant's own domain", async () => {
  const globalSender = "restock@example.test";
  const qaShop = "themelizard.myshopify.com";
  const own = "Demo Shop <hello@mail.shop.example>";
  const env = {
    NODE_ENV: "staging",
    DB_PATH: ":memory:",
    APP_URL: "https://staging.example.test",
    SHOPIFY_API_KEY: "client",
    SHOPIFY_API_SECRET: "synthetic",
    DATA_KEY: randomBytes(32).toString("base64"),
    QA_INBOX: "buyer@example.test",
    MAIL_FROM: "PreStockIt Alerts <" + globalSender + ">",
    RESEND_API_KEY: "synthetic",
    RESEND_WEBHOOK_SOURCE: "isolated-staging-team",
    RESEND_WEBHOOK_SENDER: globalSender,
    RESEND_WEBHOOK_SECRET: "whsec_" + randomBytes(32).toString("base64"),
    FEATURE_SENDER: "1",
  };
  const { app, d } = build(env, undefined, {
    features: [{ feature: createSender(), name: "sender", panel }],
  });
  const v = {
    ...vault(Buffer.from(env.DATA_KEY, "base64")),
    audit() {},
  };
  const queue = notifications(d, v, env, () => {
    throw Error("No external delivery");
  });
  d.run("insert into stores(shop,dirty) values (?,0)", qaShop);
  d.run("insert into stores(shop,dirty) values (?,0)", other);
  d.run("insert into plans(shop,plan) values (?,'1')", qaShop);
  d.run(
    "insert into items(shop,id,title,stock,url) values (?,'1','Product',0,'https://example.test/item')",
    qaShop,
  );
  queue.subscribe(qaShop, "1", env.QA_INBOX, true);
  d.run("update items set stock=1 where id='1'");
  d.run(
    "insert into sender_history(shop,effective,from_address,reply_to) values(?,?,?,?)",
    qaShop,
    Date.now() - 1000,
    own,
    "help@shop.example",
  );
  d.run(
    "insert into sender_history(shop,effective,from_address) values(?,?,?)",
    other,
    Date.now() - 1000,
    "else@other.example",
  );
  const posts = [];
  await queue.send(qaShop, async (_, options) => {
    posts.push(JSON.parse(options.body));
    return Response.json({ id: "receipt" });
  });
  assert.equal(posts.length, 1);
  assert.equal(posts[0].from, own);
  assert.equal(posts[0].reply_to, "help@shop.example");

  let n = 0;
  const event = (type, from) => {
    const body = JSON.stringify({
      type: "email." + type,
      created_at: new Date(Date.now() - 600000).toISOString(),
      data: { email_id: "receipt", from, to: [env.QA_INBOX] },
    });
    const id = "evt_" + n++;
    const stamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac(
      "sha256",
      Buffer.from(env.RESEND_WEBHOOK_SECRET.slice(6), "base64"),
    )
      .update(id + "." + stamp + "." + body)
      .digest("base64");
    return request(app)
      .post("/hooks/resend")
      .set({
        "Content-Type": "application/json",
        "svix-id": id,
        "svix-timestamp": stamp,
        "svix-signature": "v1," + signature,
      })
      .send(body);
  };
  const states = () => mailView(d, qaShop, true, v).states;
  assert.deepEqual(states(), { accepted: 1 });
  // A sender nobody verified, and another shop's sender, claim nothing.
  await event("bounced", "stranger@elsewhere.example").expect(204);
  await event("bounced", "else@other.example").expect(204);
  assert.deepEqual(states(), { accepted: 1 });
  assert.equal(d.one("select count(*) n from mail_events").n, 0);
  // The shop's own sender, as Resend echoes it.
  await event("delivered", own).expect(204);
  assert.deepEqual(states(), { delivered: 1 });
  await event("complained", "hello@mail.shop.example").expect(204);
  assert.deepEqual(states(), { complained: 1 });

  // With the flag off a merchant From is not recognised at all.
  assert.equal(merchantSender(d, env, "hello@mail.shop.example", qaShop), true);
  assert.equal(merchantSender(d, env, "hello@mail.shop.example", other), false);
  assert.equal(
    merchantSender(
      d,
      { ...env, FEATURE_SENDER: "0" },
      "hello@mail.shop.example",
    ),
    false,
  );
});

test("removing the settings releases the provider domain once, after a grace period", async () => {
  const f = fixture();
  await f.admin(settings).expect(200);
  const removed = (await f.admin({ action: "senderRemove" }).expect(200)).body;
  assert.equal(removed.sender.state, "none");
  assert.deepEqual(resolveSender(f.d, f.env, shop), { from: GLOBAL });
  assert.equal(f.provider.domains.size, 1);
  // Any shop's worker pass does the cleanup.
  await f.feature.tick(f.ctx(other, Date.now() + 1000));
  assert.equal(f.provider.domains.size, 1);
  f.provider.fail = (method) => (method === "DELETE" ? 500 : null);
  await f.feature.tick(f.ctx(other, Date.now() + 11 * 60000));
  assert.equal(f.provider.domains.size, 1);
  f.provider.fail = null;
  await f.feature.tick(f.ctx(other, Date.now() + 22 * 60000));
  assert.equal(f.provider.domains.size, 0);
  assert.equal(f.d.one("select count(*) n from sender_domains").n, 0);
  await f.feature.tick(f.ctx(other, Date.now() + 40 * 60000));
  assert.equal(
    f.provider.calls.filter((c) => c.startsWith("DELETE")).length,
    2,
  );
});

test("uninstalling purges the shop's rows and history is trimmed by expire with the flag off", async () => {
  const f = fixture();
  await f.admin(settings).expect(200);
  const now = Date.now();
  for (const [age, from] of [
    [100, "a@x.example"],
    [72, "b@x.example"],
    [60, "c@x.example"],
    [1, "d@x.example"],
  ])
    f.d.run(
      "insert into sender_history(shop,effective,from_address) values(?,?,?)",
      shop,
      now - age * 3600000,
      from,
    );
  const off = { ...f.env, FEATURE_SENDER: "0" };
  assert.equal(f.feature.expire({ d: f.d, env: off, shop, now }), false);
  f.feature.expire({ d: f.d, env: off, shop, now });
  // The newest entry older than two days is still needed by messages that
  // started after it.
  assert.deepEqual(
    f.d
      .all(
        "select from_address f from sender_history where shop=? and effective<? order by effective",
        shop,
        now - 1000,
      )
      .map((r) => r.f),
    ["c@x.example", "d@x.example"],
  );
  assert.equal(
    resolveSender(f.d, f.env, shop, now - 50 * 3600000).from,
    "c@x.example",
  );
  // shop/redact and uninstall delete the stores row: everything cascades.
  f.d.run("delete from stores where shop=?", shop);
  assert.equal(f.d.one("select count(*) n from sender_identities").n, 0);
  assert.equal(f.d.one("select count(*) n from sender_history").n, 0);
  assert.deepEqual(resolveSender(f.d, f.env, shop), { from: GLOBAL });
});

test("send me a test walks the whole path and uses the resolved identity", async () => {
  const f = fixture();
  // Nothing saved yet.
  let result = (await f.admin({ action: "senderTest" }).expect(200)).body;
  assert.deepEqual(
    result.steps.map((s) => s.code),
    ["settings_missing", "service_ready", "identity_global", "send_accepted"],
  );
  assert.equal(result.ok, true);
  assert.equal(result.qaOnly, true);
  assert.deepEqual(f.provider.mail[0].to, ["qa@prestockit.test"]);
  assert.equal(f.provider.mail[0].from, GLOBAL);
  assert.equal("reply_to" in f.provider.mail[0], false);

  await f.admin(settings).expect(200);
  result = (await f.admin({ action: "senderTest", locale: "fr" })).body;
  assert.deepEqual(
    result.steps.map((s) => [s.step, s.status, s.code]),
    [
      ["settings", "ok", "settings_saved"],
      ["service", "ok", "service_ready"],
      ["dns", "warn", "dns_pending"],
      ["ownership", "warn", "ownership_missing"],
      ["identity", "warn", "identity_global_reply"],
      ["send", "ok", "send_accepted"],
    ],
  );
  assert.equal(f.provider.mail[1].reply_to, "help@shop.example");
  assert.equal(f.provider.mail[1].subject, "Message de test PreStockIt");

  f.provider.verify("mail.shop.example");
  f.publishOwnership("mail.shop.example");
  result = (await f.admin({ action: "senderTest", locale: "es" })).body;
  assert.deepEqual(
    result.steps.map((s) => s.code),
    [
      "settings_saved",
      "service_ready",
      "dns_verified",
      "ownership_found",
      "identity_own",
      "send_accepted",
    ],
  );
  assert.equal(result.ok, true);
  assert.equal(result.from, "Demo Shop <hello@mail.shop.example>");
  assert.equal(f.provider.mail[2].from, "Demo Shop <hello@mail.shop.example>");
  // Repeating inside the window does not send a second message.
  result = (await f.admin({ action: "senderTest", locale: "es" })).body;
  assert.equal(result.steps.at(-1).code, "send_accepted");
  assert.equal(f.provider.mail.length, 3);
  // No address is stored with the mail intent.
  for (const row of f.d.all("select key from feature_mail"))
    assert.doesNotMatch(row.key, /@|example/);
});

test("send me a test reports a missing mail service and a missing recipient", async () => {
  const f = fixture({ env: { RESEND_API_KEY: undefined } });
  const result = (await f.admin({ action: "senderTest" }).expect(200)).body;
  assert.equal(result.ok, false);
  assert.deepEqual(
    result.steps.map((s) => s.code),
    [
      "settings_missing",
      "service_missing",
      "identity_global",
      "send_unavailable",
    ],
  );
  const g = fixture({ env: { QA_INBOX: undefined } });
  const missing = (await g.admin({ action: "senderTest" }).expect(200)).body;
  assert.equal(missing.steps.at(-1).code, "send_no_recipient");
  assert.equal(g.provider.mail.length, 0);
});

test("a retry of feature mail keeps the sender of its first attempt", async () => {
  const f = fixture();
  const bodies = [];
  let status = 429;
  const send = async (url, init) => {
    bodies.push(init.body);
    return status === 200
      ? Response.json({ id: "m1" })
      : Response.json({}, { status });
  };
  const message = {
    key: "k1",
    to: "qa@prestockit.test",
    subject: "Hello",
    text: "Body",
  };
  const t0 = Date.now() - 60000;
  assert.equal(
    await sendMail(f.d, f.env, shop, "demo", message, send, t0),
    "retry",
  );
  // The merchant's reply-to is saved between the attempts.
  await f.admin({ ...settings, domain: "", local: "", name: "" }).expect(200);
  status = 200;
  assert.equal(
    await sendMail(f.d, f.env, shop, "demo", message, send, Date.now()),
    "accepted",
  );
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(JSON.parse(bodies[0]).from, GLOBAL);
  // A new message picks up the new identity.
  await sendMail(f.d, f.env, shop, "demo", { ...message, key: "k2" }, send);
  assert.equal(JSON.parse(bodies[2]).reply_to, "help@shop.example");
});

test("the discovered feature loads under the contract with its panel", async () => {
  const loaded = await loadFeatures(new URL("..", import.meta.url));
  const entry = loaded.find(({ name }) => name === "sender");
  assert.equal(entry.feature.flag, "FEATURE_SENDER");
  assert.match(entry.panel, /psFeatures \?\?= \{\}\)\["sender"\]/);
  for (const language of ["en", "fr", "es"])
    assert.match(entry.panel, new RegExp("\\b" + language + ": \\{"));
});

test("the panel explains the state and the test result in three languages", async () => {
  const { JSDOM } = await import("jsdom");
  const view = {
    owner: true,
    state: "pending",
    mailReady: true,
    domain: "mail.shop.example",
    local: "hello",
    name: "Demo",
    replyTo: "help@shop.example",
    from: GLOBAL,
    records: [
      {
        purpose: "DKIM",
        type: "TXT",
        name: "resend._domainkey",
        value: "p=MIGf",
        status: "pending",
      },
    ],
    ownership: {
      type: "TXT",
      host: "_prestockit.mail.shop.example",
      value: "prestockit-verify=abc",
      found: false,
    },
  };
  for (const [lang, title, accepted] of [
    ["en", "Sender address", /accepted for delivery.*help@shop\.example/],
    ["fr", "Adresse d’expéditeur", /accepté pour livraison/],
    ["es", "Dirección del remitente", /aceptado para su entrega/],
  ]) {
    const dom = new JSDOM(
      `<!doctype html><html lang="${lang}"><body><div id="wrap"></div>${panel}</body></html>`,
      { runScripts: "dangerously" },
    );
    const { document } = dom.window;
    const calls = [];
    const ask = async (body) => {
      calls.push(body);
      return {
        ok: true,
        to: "help@shop.example",
        steps: [
          { step: "dns", status: "warn", code: "dns_pending" },
          { step: "send", status: "ok", code: "send_accepted" },
        ],
      };
    };
    const draw = (v = view) =>
      dom.window.psFeatures.sender(
        document.getElementById("wrap"),
        v,
        {},
        ask,
        async () => draw(),
      );
    draw();
    draw();
    assert.equal(document.getElementById("senderTitle").textContent, title);
    assert.equal(document.getElementById("senderDomain").value, view.domain);
    // The provider's record plus the ownership record.
    assert.equal(document.getElementById("senderDnsRows").children.length, 2);
    assert.match(
      document.getElementById("senderDnsRows").textContent,
      /_prestockit\.mail\.shop\.example/,
    );
    document.getElementById("senderTest").click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      JSON.stringify(calls),
      JSON.stringify([{ action: "senderTest", locale: lang }]),
    );
    const steps = document.getElementById("senderSteps");
    assert.equal(steps.children.length, 2);
    assert.match(steps.children[1].textContent, accepted);
    // Staff who are not the owner get no controls.
    draw({ owner: false, state: "verified", mailReady: true });
    assert.equal(document.getElementById("senderOwner").hidden, true);
    draw({ failed: true });
    assert.equal(document.getElementById("senderPanel").hidden, true);
    dom.window.close();
  }
});

test("the merchant's address is used for no status short of a verification of the sending records", async () => {
  const domain = "mail.shop.example";
  const own = "Demo Shop <hello@mail.shop.example>";
  const ok = { status: "verified" };
  assert.equal(sendable("verified", []), true);
  assert.equal(
    sendable("partially_verified", [
      { record: "SPF", ...ok },
      { record: "DKIM", ...ok },
      { record: "Receiving", status: "pending" },
    ]),
    true,
  );
  for (const [status, records] of [
    ["partially_verified", [{ record: "SPF", ...ok }]],
    [
      "partially_verified",
      [
        { record: "SPF", ...ok },
        { record: "DKIM", status: "pending" },
      ],
    ],
    ["partially_verified", undefined],
    [
      "partially_failed",
      [
        { record: "SPF", ...ok },
        { record: "DKIM", ...ok },
      ],
    ],
    [
      "temporary_failure",
      [
        { record: "SPF", ...ok },
        { record: "DKIM", ...ok },
      ],
    ],
    ["pending", []],
    ["not_started", []],
    ["failed", []],
    ["VERIFIED", []],
    [undefined, []],
  ])
    assert.equal(sendable(status, records), false, String(status));

  // A new domain with the ownership record published, at every status the
  // provider documents: mail keeps the global sender until it is verified.
  for (const status of [
    "not_started",
    "pending",
    "failed",
    "temporary_failure",
    "partially_failed",
    "partially_verified",
  ]) {
    const f = fixture();
    await f.admin(settings).expect(200);
    f.publishOwnership(domain);
    [...f.provider.domains.values()][0].status = status;
    const checked = (await f.admin({ action: "senderVerify" }).expect(200))
      .body;
    assert.equal(checked.sender.usingOwnDomain, false, status);
    await f.feature.tick(f.ctx(shop, Date.now() + 3600000));
    assert.equal(
      resolveSender(f.d, f.env, shop, Date.now() + 2 * 3600000).from,
      GLOBAL,
      status,
    );
  }

  // Provider verified, but this shop never proved ownership: still global.
  const f = fixture();
  await f.admin(settings).expect(200);
  f.provider.verify(domain);
  await f.admin({ action: "senderVerify" }).expect(200);
  assert.equal(resolveSender(f.d, f.env, shop, Date.now() + 5).from, GLOBAL);
  f.publishOwnership(domain);
  await f.admin({ action: "senderVerify" }).expect(200);
  assert.equal(resolveSender(f.d, f.env, shop, Date.now() + 5).from, own);
  // A domain that also receives mail is partially verified while its
  // sending records are verified: the address stays.
  const held = [...f.provider.domains.values()][0];
  held.status = "partially_verified";
  held.records.push({
    record: "Receiving",
    name: "mail",
    type: "MX",
    status: "pending",
    value: "inbound-smtp.example",
    priority: 10,
  });
  await f.admin({ action: "senderVerify" }).expect(200);
  assert.equal(resolveSender(f.d, f.env, shop, Date.now() + 5).from, own);
  // Naming another domain drops the verified address at once, before any
  // provider answer about the new one.
  await f.admin({ ...settings, domain: "news.other.example" }).expect(200);
  assert.equal(resolveSender(f.d, f.env, shop, Date.now() + 5).from, GLOBAL);
  // Removing the settings does too.
  await f.admin(settings).expect(200);
  await f.admin({ action: "senderVerify" }).expect(200);
  await f.admin({ action: "senderRemove" }).expect(200);
  assert.deepEqual(resolveSender(f.d, f.env, shop, Date.now() + 5), {
    from: GLOBAL,
  });
});

test("provider refusals are told apart as documented: a taken name, a bad key", async () => {
  const cases = [
    [
      {
        status: 403,
        body: {
          name: "validation_error",
          message: "The domain has been registered already.",
        },
      },
      "domain_unavailable",
    ],
    [{ status: 403, body: { name: "invalid_permission" } }, "provider_key"],
    [
      {
        status: 400,
        body: { name: "validation_error", message: "API key is invalid" },
      },
      "provider_key",
    ],
    [{ status: 401, body: { name: "restricted_api_key" } }, "provider_key"],
    [{ status: 422, body: { name: "invalid_parameter" } }, "domain_rejected"],
  ];
  for (const [failure, issue] of cases) {
    const f = fixture();
    f.provider.fail = (method, path) =>
      method === "POST" && path === "/domains" ? failure : undefined;
    const saved = (await f.admin(settings).expect(200)).body;
    assert.equal(saved.issue, issue);
    assert.equal(saved.sender.usingOwnDomain, false);
    // A definite refusal withdraws the intent: nothing is left to adopt.
    assert.equal(f.d.one("select count(*) n from sender_domains").n, 0);
  }
});

test("the owner is shown a recommended DMARC record that nothing depends on", async () => {
  const f = fixture();
  const saved = (await f.admin(settings).expect(200)).body;
  assert.deepEqual(saved.sender.dmarc, {
    type: "TXT",
    host: "_dmarc.mail.shop.example",
    value: "v=DMARC1; p=none;",
  });
  const none = fixture();
  const reply = (
    await none.admin({ ...settings, domain: "", local: "" }).expect(200)
  ).body;
  assert.equal(reply.sender.dmarc, null);
});
