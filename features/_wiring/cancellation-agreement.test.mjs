// The buyer's cancel routes and the merchant agreement gate. App Store
// requirement 5.4.8: a buyer cancels without the merchant. So the emailed
// cancel link, the order status block and the cancellation worker pass keep
// working for a shop whose owner has not accepted the current agreement
// revision (owner decision, docs/review-notes.md G6).
// With CANCELLATION_REQUIRE_GRANT=1 the host supplies a per-order authority
// and a shop without a qualifying grant is closed again; the rollover tests
// (cancellation-rollover.test.mjs) cover that mode through the real server.
import test from "node:test";
import assert from "node:assert/strict";
import express from "express";
import request from "supertest";
import { database, vault } from "../../db.js";
import {
  featureMigrations,
  featureRuntime,
  loadFeatures,
} from "../../registry.js";
import { manageLink } from "../cancellation/link.js";
import { sessionToken, shop } from "../cancellation/fixture.mjs";

const loaded = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "cancellation",
);

test("buyer cancel routes stay open while the shop has not accepted the current agreement", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = {
    FEATURE_CANCELLATION: "1",
    DATA_KEY: Buffer.alloc(32, 3).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
  };
  const d = database(":memory:", featureMigrations(loaded, env));
  const v = vault(Buffer.alloc(32, 3));
  d.run("insert into stores(shop) values(?)", shop);
  const state = { accepted: false, reads: 0 };
  const run = featureRuntime(loaded, {
    env,
    d,
    v,
    builtInActions: [],
    // Any Shopify read means the request got past the gate.
    graphql: () => async () => {
      state.reads++;
      throw Error("Shopify is not part of this test");
    },
    access: async () => "token",
    entitlement: async () => ({ allowed: true }),
    serial: async (_, fn) => fn(),
    accepted: () => state.accepted,
    permitted: () => true,
  });
  const app = express();
  app.use(express.json());
  run.mount(app);
  app.use((error, req, res, next) => res.sendStatus(500));
  const link = new URL(manageLink({ d, env }, shop, "1001")).pathname;
  const account = () =>
    request(app)
      .post("/f/cancellation/account/status")
      .set("Authorization", "Bearer " + sessionToken())
      .send({ orderId: "gid://shopify/Order/1001" });

  // Not accepted: the link and the block still pass the gate and read the
  // order from Shopify.
  assert.notEqual((await request(app).get(link)).status, 404);
  assert.notEqual((await request(app).post(link)).status, 404);
  assert.notEqual((await account()).status, 401);
  assert.ok(state.reads > 0);

  // Accepted: unchanged.
  state.accepted = true;
  const before = state.reads;
  assert.notEqual((await request(app).get(link)).status, 404);
  assert.notEqual((await account()).status, 401);
  assert.ok(state.reads > before);

  // An uninstalled shop's link stays invalid.
  d.run("delete from stores where shop=?", shop);
  await request(app).get(link).expect(404);
});

test("with a required grant, buyer cancel routes are closed for a shop that holds none", async (t) => {
  t.mock.method(console, "error", () => {});
  const env = {
    FEATURE_CANCELLATION: "1",
    CANCELLATION_REQUIRE_GRANT: "1",
    DATA_KEY: Buffer.alloc(32, 3).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
  };
  const d = database(":memory:", featureMigrations(loaded, env));
  d.run("insert into stores(shop) values(?)", shop);
  const state = { serves: false, reads: 0 };
  const run = featureRuntime(loaded, {
    env,
    d,
    v: vault(Buffer.alloc(32, 3)),
    builtInActions: [],
    graphql: () => async () => {
      state.reads++;
      throw Error("Shopify is not part of this test");
    },
    access: async () => "token",
    entitlement: async () => ({ allowed: true }),
    serial: async (_, fn) => fn(),
    // The shop's current acceptance is not what decides.
    accepted: () => true,
    permitted: () => true,
    cancellationAuthority: {
      canServe: () => state.serves,
      covers: () => false,
      bind: () => false,
    },
  });
  const app = express();
  app.use(express.json());
  run.mount(app);
  app.use((error, req, res, next) => res.sendStatus(500));
  const link = new URL(manageLink({ d, env }, shop, "1001")).pathname;
  const account = () =>
    request(app)
      .post("/f/cancellation/account/status")
      .set("Authorization", "Bearer " + sessionToken())
      .send({ orderId: "gid://shopify/Order/1001" });

  // No grant: the link reads as invalid, the block is unauthorized, and
  // nothing is asked of Shopify.
  const page = await request(app).get(link).expect(404);
  assert.match(page.text, /not valid/i);
  await request(app).post(link).expect(404);
  await account().expect(401, { error: "unauthorized" });
  assert.equal(state.reads, 0);

  // A grant: the same link and token pass the shop gate.
  state.serves = true;
  await request(app).get(link);
  assert.notEqual((await account()).status, 401);
  assert.ok(state.reads > 0);
});

test("the worker pass for a shop that has not accepted runs only ungated features", async () => {
  const env = { FEATURE_A: "1", FEATURE_B: "1" };
  const ran = [];
  const features = [
    { name: "a", flag: "FEATURE_A", ungated: true, tick: () => ran.push("a") },
    { name: "b", flag: "FEATURE_B", tick: () => ran.push("b") },
  ].map((feature) => ({ name: feature.name, feature }));
  const d = database(":memory:", featureMigrations(features, env));
  const run = featureRuntime(features, {
    env,
    d,
    v: vault(Buffer.alloc(32, 3)),
    builtInActions: [],
    graphql: () => async () => ({}),
    access: async () => "token",
    entitlement: async () => ({ allowed: true }),
    serial: async (_, fn) => fn(),
    accepted: () => false,
    permitted: () => true,
  });
  await run.tick(shop, null, { ungatedOnly: true });
  assert.deepEqual(ran, ["a"]);
  await run.tick(shop, null);
  assert.deepEqual(ran, ["a", "a", "b"]);
  assert.equal(loaded[0].feature.ungated, true);
});
