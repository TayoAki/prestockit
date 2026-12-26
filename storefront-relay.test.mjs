import express from "express";
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { randomUUID, randomBytes } from "node:crypto";
import { registerPlacementRelay, remotePlacement } from "./placement-relay.js";

const token = randomBytes(32).toString("hex");
const product = {
  shop: "themelizard.myshopify.com",
  product: "100",
  variant: "42",
  template: "product",
  nonce: randomUUID(),
  theme: null,
  surface: "live",
  handle: "qa-product",
};
const { handle, ...fields } = product;
const receipt = { ...fields, theme: "31", total: 1, visible: 1, mounted: true };
function setup(env) {
  const app = express();
  app.use(express.json({ limit: "4kb" }));
  registerPlacementRelay(app, env);
  return (verb = "next", body = {}, key = token) =>
    request(app)
      .post("/placement-relay/" + verb)
      .set("Authorization", "Bearer " + key)
      .send(body);
}
test("PS-01-09 relay ignores production and unauthenticated work", async () => {
  for (const env of [
    { NODE_ENV: "production", PLACEMENT_RELAY_TOKEN: token },
    { NODE_ENV: "staging", PLACEMENT_RELAY_TOKEN: "short" },
    {},
  ]) {
    await setup(env)().expect(404);
    await assert.rejects(remotePlacement(product), /disabled/);
  }
});
test("PS-01-09 relay authenticates and matches exactly one job and proof", async () => {
  const post = setup({ NODE_ENV: "staging", PLACEMENT_RELAY_TOKEN: token });
  await post("next", {}, "bad").expect(401);
  await post("next", { url: "https://other.invalid" }).expect(400);
  await post().expect(204);
  await assert.rejects(
    remotePlacement({ ...product, shop: "other.myshopify.com" }),
  );
  await assert.rejects(remotePlacement({ ...product, handle: "../wrong" }));
  const pending = remotePlacement(product);
  await assert.rejects(remotePlacement(product), /busy/);
  await post("result", receipt).expect(409);
  await post("next", {}, randomBytes(32).toString("hex")).expect(401);
  const claimed = await post().expect(200);
  assert.deepEqual(claimed.body, product);
  assert.equal(claimed.headers["cache-control"], "no-store");
  await post().expect(204);
  await post("result", receipt, "bad").expect(401);
  await post("result", { ...receipt, nonce: randomUUID() }).expect(409);
  await post("result", { ...receipt, variant: "89" }).expect(409);
  await post("result", { ...receipt, auth: "unexpected" }).expect(400);
  await post("result", { ...receipt, total: 0, visible: 1 }).expect(400);
  await post("result", receipt).expect(204);
  assert.deepEqual(await pending, receipt);
  await post("result", receipt).expect(409);
});
test("PS-01-09 stale preview or failed worker cannot validate the live theme", async () => {
  const post = setup({ NODE_ENV: "staging", PLACEMENT_RELAY_TOKEN: token });
  const pending = assert.rejects(
    remotePlacement({ ...product, surface: "preview", theme: "17" }),
    /unavailable/,
  );
  await post().expect(200);
  await post("result", receipt).expect(409);
  await post("result", { ...receipt, surface: "preview" }).expect(409);
  await post("result", { nonce: product.nonce, error: "unavailable" }).expect(
    204,
  );
  await pending;
});
