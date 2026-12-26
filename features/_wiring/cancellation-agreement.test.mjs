// The buyer's cancel routes and the merchant agreement gate. Release gate G6
// in docs/review-notes.md and section 9.1 of docs/owner-tasks.md state this
// behaviour: until a shop's owner has accepted the current agreement
// revision, the emailed cancel link and the order status block do not work
// for that shop. Changing it is an owner decision; if it changes, change
// those documents and the dashboard's "How buyers cancel a preorder" too.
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

test("buyer cancel routes are closed while the shop has not accepted the current agreement", async (t) => {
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

  // Not accepted: the link reads as invalid, the block is unauthorized,
  // and nothing is asked of Shopify.
  const page = await request(app).get(link).expect(404);
  assert.match(page.text, /not valid/i);
  await request(app)
    .post(link + "/cancel")
    .expect(404);
  await account().expect(401, { error: "unauthorized" });
  assert.equal(state.reads, 0);

  // Accepted: the same link and token pass the gate.
  state.accepted = true;
  assert.notEqual((await request(app).get(link)).status, 404);
  assert.notEqual((await account()).status, 401);
  assert.ok(state.reads > 0);
});
