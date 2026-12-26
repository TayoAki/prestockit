import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import express from "express";
import request from "supertest";
import { registerPlacementRelay, remotePlacement } from "./placement-relay.js";

const token = randomBytes(32).toString("hex");
const product = {
  shop: "themelizard.myshopify.com",
  product: "100",
  variant: "42",
  template: "product",
  theme: null,
  surface: "live",
  handle: "qa",
  nonce: randomUUID(),
};
function fixture() {
  const app = express();
  app.use(express.json());
  registerPlacementRelay(app, {
    NODE_ENV: "staging",
    PLACEMENT_RELAY_TOKEN: token,
  });
  return (body, endpoint = "next", key = token) =>
    request(app)
      .post("/placement-relay/" + endpoint)
      .set("Authorization", "Bearer " + key)
      .send(body);
}

test("PS-01-09 worker long poll denies bad credentials and unbounded or malformed waits", async () => {
  const post = fixture();
  await post({ waitMs: 10 }, "next", "bad").expect(401);
  for (const waitMs of [0, -1, 1.5, 15001, "100", null])
    await post({ waitMs }).expect(400);
  await post({ waitMs: 2, extra: true }).expect(400);
  const idle = await post({ waitMs: 12 }).expect(204);
  assert.equal(idle.headers["cache-control"], "no-store");
  await post({}).expect(204);
});

test("PS-01-09 exactly one waiting inspector claims a newly requested job", async () => {
  const app = express(),
    firstReady = Promise.withResolvers();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.body?.waitMs === 1200) firstReady.resolve();
    next();
  });
  registerPlacementRelay(app, {
    NODE_ENV: "staging",
    PLACEMENT_RELAY_TOKEN: token,
  });
  const post = (body, endpoint = "next") =>
    request(app)
      .post("/placement-relay/" + endpoint)
      .set("Authorization", "Bearer " + token)
      .send(body);
  const waiting = post({ waitMs: 1200 }).then((r) => r);
  await firstReady.promise;
  await post({ waitMs: 1 }).expect(409);
  const result = assert.rejects(remotePlacement(product), /unavailable/);
  const served = await waiting;
  assert.equal(served.statusCode, 200);
  assert.deepEqual(served.body, product);
  await post({}).expect(204);
  await post({ nonce: product.nonce, error: "unavailable" }, "result").expect(
    204,
  );
  await result;
  await post({ waitMs: 2 }).expect(204);
});

test("PS-01-09 a disconnected waiter cannot consume the next placement", async (t) => {
  const app = express();
  const accepted = Promise.withResolvers(),
    closed = Promise.withResolvers();
  app.use(express.json());
  app.use((req, res, next) => {
    if (req.body?.waitMs === 4000) {
      accepted.resolve();
      res.once("close", closed.resolve);
    }
    next();
  });
  registerPlacementRelay(app, {
    NODE_ENV: "staging",
    PLACEMENT_RELAY_TOKEN: token,
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const controller = new AbortController();
  const requestError = assert.rejects(
    fetch(`http://127.0.0.1:${server.address().port}/placement-relay/next`, {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ waitMs: 4000 }),
      signal: controller.signal,
    }),
    { name: "AbortError" },
  );
  await accepted.promise;
  controller.abort();
  await requestError;
  await closed.promise;
  const post = (endpoint, body) =>
    request(server)
      .post("/placement-relay/" + endpoint)
      .set("Authorization", "Bearer " + token)
      .send(body);
  const job = remotePlacement(product);
  const served = await post("next", { waitMs: 2 }).expect(200);
  assert.deepEqual(served.body, product);
  const { handle, ...identity } = product;
  const proof = {
    ...identity,
    theme: "28",
    total: 1,
    visible: 1,
    mounted: true,
  };
  await post("result", proof).expect(204);
  assert.deepEqual(await job, proof);
  await post("result", proof).expect(409);
});
