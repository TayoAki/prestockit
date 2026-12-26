// Small server.js behaviours that features depend on and cannot set
// themselves: the trusted proxy, and the answers of the global error
// handler on feature routes.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { build, proxyHops } from "../../server.js";
import { loadFeatures } from "../../registry.js";

const all = await loadFeatures(new URL("..", import.meta.url));
const only = (...names) => all.filter(({ name }) => names.includes(name));
const app = (flags = {}, names = []) =>
  build(
    {
      DB_PATH: ":memory:",
      DATA_KEY: randomBytes(32).toString("base64"),
      APP_URL: "https://test.invalid",
      SHOPIFY_API_KEY: "fixture",
      SHOPIFY_API_SECRET: "fixture",
      ...flags,
    },
    () => ({}),
    { features: only(...names) },
  ).app;

test("the number of trusted proxies comes from the deployment, never from the request", () => {
  // Unset: none, as before the setting existed.
  assert.equal(proxyHops({}), 0);
  assert.equal(proxyHops({ TRUST_PROXY_HOPS: "" }), 0);
  // A Railway deployment has its one edge proxy.
  assert.equal(proxyHops({ RAILWAY_ENVIRONMENT_NAME: "production" }), 1);
  assert.equal(proxyHops({ RAILWAY_ENVIRONMENT: "production" }), 1);
  // The explicit setting wins, also to switch it off there.
  assert.equal(
    proxyHops({ RAILWAY_ENVIRONMENT_NAME: "x", TRUST_PROXY_HOPS: "0" }),
    0,
  );
  assert.equal(proxyHops({ TRUST_PROXY_HOPS: "2" }), 2);
  // Never "trust everything", a list, or a guess.
  for (const bad of ["true", "-1", "4", "1.5", "loopback", "1,2", " 1"])
    assert.throws(
      () => proxyHops({ TRUST_PROXY_HOPS: bad }),
      /TRUST_PROXY_HOPS/,
    );
  assert.throws(() => app({ TRUST_PROXY_HOPS: "true" }), /TRUST_PROXY_HOPS/);
  assert.equal(app().get("trust proxy"), false);
  assert.equal(app({ TRUST_PROXY_HOPS: "0" }).get("trust proxy"), false);
  assert.equal(app({ TRUST_PROXY_HOPS: "1" }).get("trust proxy"), 1);
  assert.equal(
    app({ RAILWAY_ENVIRONMENT_NAME: "production" }).get("trust proxy"),
    1,
  );
});

test("with one trusted proxy only the entry it appended identifies the caller", () => {
  const resolved = (flags, forwarded) => {
    const built = app(flags);
    // Express's own resolution, as req.ip uses it. The peer is the proxy.
    const trust = built.get("trust proxy fn");
    const chain = forwarded.split(",").map((part) => part.trim());
    let address = "10.0.0.1";
    for (let hop = 0; chain.length && trust(address, hop); hop++)
      address = chain.pop();
    return address;
  };
  const one = { TRUST_PROXY_HOPS: "1" };
  assert.equal(resolved(one, "203.0.113.7"), "203.0.113.7");
  // Whatever the client wrote to the left is not believed.
  assert.equal(resolved(one, "198.51.100.9, 203.0.113.7"), "203.0.113.7");
  assert.equal(resolved(one, "1.1.1.1, 2.2.2.2, 203.0.113.7"), "203.0.113.7");
  // Without the setting the header is ignored altogether.
  assert.equal(resolved({}, "198.51.100.9, 203.0.113.7"), "10.0.0.1");
});

test("the public API's guess limit is per caller behind the trusted proxy, and shared without it", async () => {
  // A well-formed key that does not exist, with a new identifier each time.
  const wrong = () =>
    "Bearer " +
    ["psk", randomBytes(12).toString("base64url")].join("_") +
    "." +
    "A".repeat(43);
  const from = (built, forwarded) =>
    request(built)
      .get("/f/public-api/v1")
      .set("X-Forwarded-For", forwarded)
      .set("Authorization", wrong());
  const flags = { FEATURE_PUBLIC_API: "1" };
  const strict = app({ ...flags, TRUST_PROXY_HOPS: "1" }, ["public-api"]);
  for (let n = 0; n < 30; n++)
    assert.equal(
      (await from(strict, "198.51.100." + n + ", 203.0.113.7")).status,
      401,
    );
  // The guessing address is blocked, whatever it claims to be.
  assert.equal((await from(strict, "192.0.2.1, 203.0.113.7")).status, 429);
  // Another caller is not.
  assert.equal((await from(strict, "203.0.113.8")).status, 401);
  assert.equal((await from(strict, "203.0.113.7, 203.0.113.8")).status, 401);

  // Without a trusted proxy every caller shares the peer's address.
  const shared = app(flags, ["public-api"]);
  for (let n = 0; n < 30; n++)
    assert.equal((await from(shared, "203.0.113.7")).status, 401);
  assert.equal((await from(shared, "203.0.113.8")).status, 429);
});

test("the built-in limits are keyed by shop, link or route and do not depend on the caller's address", async () => {
  // /forget is limited per code. A different forwarded address every time
  // changes nothing, with or without a trusted proxy.
  for (const flags of [{}, { TRUST_PROXY_HOPS: "1" }]) {
    const built = app(flags);
    const code = randomBytes(24).toString("base64url");
    let last;
    for (let n = 0; n < 61; n++)
      last = await request(built)
        .post("/forget/" + code)
        .set("X-Forwarded-For", "203.0.113." + n);
    assert.equal(last.status, 429);
    assert.notEqual(
      (await request(built).post("/forget/" + code + "x")).status,
      429,
    );
  }
});

test("an oversize or malformed body on a feature route is the caller's error, with the account routes readable cross-origin", async (t) => {
  const lines = [];
  t.mock.method(console, "error", (...parts) => lines.push(parts.join(" ")));
  const big = JSON.stringify({ pad: "x".repeat(5000) });
  const json = (built, path, body) =>
    request(built)
      .post(path)
      .set("Content-Type", "application/json")
      .send(body);
  const on = app({ FEATURE_CANCELLATION: "1", FEATURE_PUBLIC_API: "1" }, [
    "cancellation",
    "public-api",
  ]);
  const large = await json(on, "/f/public-api/v1/restock-signups", big);
  assert.equal(large.status, 413);
  assert.deepEqual(lines, []);
  const broken = await json(on, "/f/cancellation/account/status", "{");
  assert.equal(broken.status, 400);
  assert.equal(broken.get("access-control-allow-origin"), "*");
  const largeAccount = await json(on, "/f/cancellation/account/cancel", big);
  assert.equal(largeAccount.status, 413);
  assert.equal(largeAccount.get("access-control-allow-origin"), "*");
  // Only those routes get the header.
  const other = await json(on, "/f/public-api/v1/restock-signups", "{");
  assert.equal(other.status, 400);
  assert.equal(other.get("access-control-allow-origin"), undefined);
  assert.equal(
    (await json(on, "/admin", "{")).get("access-control-allow-origin"),
    undefined,
  );

  // With every flag off the answers are what they were.
  const off = app({}, ["cancellation", "public-api"]);
  const plain = await json(off, "/f/cancellation/account/status", "{");
  assert.equal(plain.status, 400);
  assert.equal(plain.get("access-control-allow-origin"), undefined);
  assert.equal((await json(off, "/f/public-api/v1/x", big)).status, 502);
  // A built-in route keeps its answer for an oversize body in both builds.
  assert.equal((await json(on, "/admin", big)).status, 502);
  assert.equal((await json(off, "/admin", big)).status, 502);
});

test("a feature may set a reply address on merchant mail, never on a buyer message", async () => {
  const shop = "edges.myshopify.com";
  const dest = "https://" + shop;
  const sent = [];
  const demo = {
    name: "demo",
    feature: {
      name: "demo",
      actions: {
        demoSend: {
          handler: async (ctx) => ({
            state: await ctx.mail.send(
              ctx.shop,
              {
                key: ctx.body.key,
                to: "qa@example.test",
                subject: "Ticket",
                text: "Body",
                replyTo: ctx.body.replyTo,
              },
              ctx.body.kind ? { kind: ctx.body.kind } : undefined,
            ),
          }),
        },
      },
    },
  };
  const { app: built, d } = build(
    {
      DB_PATH: ":memory:",
      DATA_KEY: randomBytes(32).toString("base64"),
      APP_URL: "https://test.invalid",
      SHOPIFY_API_KEY: "fixture",
      SHOPIFY_API_SECRET: "fixture",
      RESEND_API_KEY: "fixture",
      MAIL_FROM: "PreStockIt <mail@example.test>",
      QA_INBOX: "qa@example.test",
    },
    () => ({
      session: {
        decodeSessionToken: async () => ({
          dest,
          iss: dest + "/admin",
          sub: "1",
          exp: Math.floor(Date.now() / 1000) + 120,
          aud: "fixture",
        }),
      },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop,
            isOnline: true,
            accessToken: "online",
            onlineAccessInfo: {
              associated_user: { id: 1 },
              associated_user_scope:
                "write_products,read_inventory,write_purchase_options",
            },
          },
        }),
      },
    }),
    {
      features: [demo],
      deliver: async (_, options) => {
        sent.push(JSON.parse(options.body));
        return Response.json({ id: "receipt-" + sent.length });
      },
    },
  );
  d.run("insert into stores(shop,dirty) values(?,0)", shop);
  const send = (body) =>
    request(built)
      .post("/admin")
      .set("Authorization", "Bearer QA")
      .send({ action: "demoSend", ...body });
  await send({ key: "a", replyTo: "owner@example.test" }).expect(200, {
    state: "accepted",
  });
  assert.equal(sent[0].reply_to, "owner@example.test");
  await send({ key: "b" }).expect(200, { state: "accepted" });
  assert.equal("reply_to" in sent[1], false);
  // A buyer message (options.kind) cannot carry one.
  const refused = await send({
    key: "c",
    kind: "placed",
    replyTo: "owner@example.test",
  });
  assert.equal(refused.status, 400);
  assert.equal(sent.length, 2);
  assert.equal(d.one("select count(*) n from feature_mail where key='c'").n, 0);
});

test("the staff session says whether the user may manage fulfillment orders", async () => {
  const { staffSession } = await import("../../shop.js");
  const shop = "edges.myshopify.com";
  const session = (scope) =>
    staffSession(
      {
        auth: {
          tokenExchange: async () => ({
            session: {
              shop,
              isOnline: true,
              accessToken: "online",
              onlineAccessInfo: {
                associated_user: { id: 1 },
                associated_user_scope: scope,
              },
            },
          }),
        },
      },
      shop,
      "token",
      "1",
    );
  const base = "read_products,read_inventory,read_purchase_options";
  assert.equal((await session(base)).canFulfill, false);
  assert.equal(
    (await session(base + ",read_merchant_managed_fulfillment_orders"))
      .canFulfill,
    false,
  );
  assert.equal(
    (await session(base + ",write_merchant_managed_fulfillment_orders"))
      .canFulfill,
    true,
  );
});

test("the withdrawal page offers each built application's own languages, whatever was built last", async () => {
  const code = randomBytes(24).toString("base64url");
  const page = (built, language) =>
    request(built)
      .get("/forget/" + code)
      .set("Accept-Language", language);
  const plain = () => app({}, ["i18n"]);
  const wide = () => app({ FEATURE_I18N: "1" }, ["i18n"]);
  // Built in both orders: the answer never depends on the other build.
  for (const [first, second] of [
    [plain, wide],
    [wide, plain],
  ]) {
    const a = first();
    const b = second();
    for (const built of [a, b]) {
      const on = built === (first === wide ? a : b);
      const german = await page(built, "de").expect(200);
      assert.equal(german.get("content-language"), on ? "de" : "en");
      // The wide list states the direction. The built-in three keep their
      // exact markup.
      assert.match(
        german.text,
        on ? /<html lang="de" dir="ltr">/ : /<html lang="en"><head>/,
      );
      const french = await page(built, "fr").expect(200);
      assert.equal(french.get("content-language"), "fr");
      assert.match(
        french.text,
        on ? /<html lang="fr" dir="ltr">/ : /<html lang="fr"><head>/,
      );
    }
  }
});
