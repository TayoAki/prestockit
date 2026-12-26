import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { build } from "./server.js";
import { privateAlertLink } from "./alert-link.js";

const env = {
  APP_URL: "https://example.test",
  DB_PATH: ":memory:",
  DATA_KEY: Buffer.alloc(32, 2).toString("base64"),
  SHOPIFY_API_KEY: "qa",
  SHOPIFY_API_SECRET: "qa-only",
};

function setup() {
  const { app, d } = build({ ...env }, () => ({}));
  const add = (shop, code, sent = Date.now()) => {
    d.run("insert or ignore into stores(shop) values(?)", shop);
    d.run("insert or ignore into items(shop,id) values(?,'1')", shop);
    d.run(
      "insert into alerts(shop,id,recipient,code,created,sent) values(?,'1',?,?,?,?)",
      shop,
      randomUUID(),
      code,
      Date.now(),
      sent,
    );
  };
  return { app, add, count: () => d.one("select count(*) n from alerts").n };
}
test("PS-11-08/11 scanner-safe withdrawal requires the signed shop link and only processes it once", async () => {
  const { app, add, count } = setup();
  const code = "v2-" + randomUUID();
  add("a", code);
  add("b", "v2-" + randomUUID());
  const path = new URL(privateAlertLink(env, "a", code)).pathname;
  const page = await request(app).get(path).expect(200);
  assert.equal(page.headers["referrer-policy"], "no-referrer");
  assert.equal(page.headers["cache-control"], "no-store");
  assert.ok(
    page.headers["content-security-policy"].includes("frame-ancestors 'none'"),
  );
  assert.ok(page.text.includes('method="post"') && !page.text.includes(code));
  const post = async (target) =>
    (await request(app).post(target).expect(200)).text;
  const neutral = await post("/forget/" + code);
  assert.equal(
    await post(new URL(privateAlertLink(env, "b", code)).pathname),
    neutral,
  );
  assert.equal(await post(path.slice(0, -2) + "!x"), neutral);
  assert.equal(count(), 2);
  assert.equal(await post(path), neutral);
  assert.equal(count(), 1);
  assert.equal(await post(path), neutral);
  assert.equal(count(), 1);
});
test("PS-11-08 previously issued UUID links remain usable, unsent rows stay private", async () => {
  const { app, add, count } = setup();
  const sent = randomUUID(),
    newer = randomUUID();
  add("a", sent);
  add("b", newer, null);
  const link = new URL(privateAlertLink(env, "a", sent)).pathname;
  await request(app)
    .post("/forget/" + newer)
    .expect(200);
  assert.equal(count(), 2);
  await request(app)
    .post("/forget/" + sent)
    .expect(200);
  await request(app).post(link).expect(200);
  assert.equal(count(), 1);
});
test("PS-11-08 throttles repeated requests without leaking alert existence", async () => {
  const { app } = setup();
  for (let i = 0; i < 60; i++)
    await request(app).post("/forget/unknown").expect(200);
  await request(app).post("/forget/unknown").expect(429);
});

test("PS-11-08 private withdrawal localizes static content and permits only the exact inline stylesheet", async () => {
  const { createHash } = await import("node:crypto");
  const { app, add, count } = setup();
  const code = "v2-" + randomUUID();
  add("a", code);
  for (const [language, locale, label] of [
    ["fr-CA", "fr", "Supprimer"],
    ["es-MX, en;q=0.6", "es", "Eliminar"],
    ["ja", "en", "Remove alert"],
  ]) {
    const get = (path) =>
      request(app).get(path).set("Accept-Language", language).expect(200);
    const html = await get("/forget/" + code);
    const css = /<style>([\s\S]+)<\/style>/.exec(html.text)[1];
    const digest = createHash("sha256").update(css).digest("base64");
    const policy = html.headers["content-security-policy"];
    assert.ok(policy.includes("style-src 'sha256-" + digest + "'"));
    assert.match(policy, /default-src 'none'/);
    assert.match(policy, /form-action 'self'/);
    assert.doesNotMatch(html.text, /<script|<link|src=|href=|action=|url\(/i);
    assert.ok(html.text.includes(label));
    assert.equal(html.headers["content-language"], locale);
    assert.equal(html.text, (await get("/forget/unmatched")).text);
    const response = await request(app)
      .post("/forget/unmatched")
      .set("Accept-Language", language)
      .expect(200);
    assert.equal(response.headers["content-language"], locale);
    assert.doesNotMatch(response.text, /<form|<button/);
    assert.equal(count(), 1);
  }
});
