import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { build } from "./server.js";

const key = "public-qa-key";
const valid = "/?shop=themelizard.myshopify.com";
async function serve(t, env = {}) {
  const { app } = build(
    {
      APP_URL: "https://qa.example.test",
      DB_PATH: ":memory:",
      DATA_KEY: Buffer.alloc(32, 5).toString("base64"),
      SHOPIFY_API_KEY: key,
      SHOPIFY_API_SECRET: "test-secret-unshared",
      ...env,
    },
    () => ({}),
  );
  // Read the wire bytes directly. Supertest automatically decodes gzip.
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await once(server, "listening");
  return async (accept, path = valid, method = "GET") => {
    const headers = accept === undefined ? {} : { "Accept-Encoding": accept };
    const req = request({
      host: "127.0.0.1",
      port: server.address().port,
      path,
      method,
      headers,
    });
    const pending = once(req, "response");
    req.end();
    const [response] = await pending;
    const chunks = [];
    for await (const part of response) chunks.push(part);
    return {
      status: response.statusCode,
      headers: response.headers,
      body: Buffer.concat(chunks),
    };
  };
}
function shell(response, encoding, shop = "themelizard.myshopify.com") {
  const { status, headers, body } = response;
  assert.equal(status, 200);
  assert.equal(headers["content-encoding"], encoding);
  assert.equal(Number(headers["content-length"]), body.length);
  assert.match(headers["content-type"], /^text\/html; charset=utf-8$/i);
  assert.match(headers.vary, /\bAccept-Encoding\b/i);
  assert.equal(headers["cache-control"], "no-store");
  assert.equal(headers["referrer-policy"], "no-referrer");
  assert.equal(headers["x-powered-by"], undefined);
  assert.equal(
    headers["content-security-policy"],
    "frame-ancestors https://admin.shopify.com https://" +
      shop +
      "; object-src 'none'; base-uri 'none'",
  );
  return body;
}
test("PS-01-02 static shell preserves the exact public HTML and isolates shop-specific frame policy", async (t) => {
  const get = await serve(t);
  const raw = shell(await get());
  assert.match(
    raw.toString(),
    /<meta name="shopify-api-key" content="public-qa-key"/,
  );
  assert.match(raw.toString(), /id="ps-orders"/);
  assert.doesNotMatch(
    raw.toString(),
    /test-secret-unshared|<!-- OPERATIONS -->/,
  );
  for (const [coding, decode] of [
    ["gzip", gunzipSync],
    ["br", brotliDecompressSync],
  ]) {
    const first = shell(await get(coding), coding);
    assert.ok(first.length < raw.length * 0.5);
    assert.deepEqual(decode(first), raw);
    const other = shell(
      await get(coding, "/?shop=second.myshopify.com&host=private-query-value"),
      coding,
      "second.myshopify.com",
    );
    assert.deepEqual(other, first);
    const head = await get(coding, valid, "HEAD");
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
    assert.equal(head.headers["content-encoding"], coding);
    assert.equal(Number(head.headers["content-length"]), first.length);
  }
});
test("PS-01-02 negotiates priorities, wildcards, unsupported encodings and explicit exclusions", async (t) => {
  const get = await serve(t);
  const raw = shell(await get("identity"));
  for (const encoding of [
    "",
    "deflate",
    "gzip;q=0, br;q=0",
    "br;q=0.2, identity;q=0.9",
  ])
    assert.deepEqual(shell(await get(encoding)), raw);
  shell(await get("br;q=0.4,gzip;q=0.9"), "gzip");
  shell(await get("BR;q=1,gzip;q=0.7"), "br");
  shell(await get("gzip;q=0,*;q=1"), "br");
  shell(await get("br;q=0,*;q=0.4,identity;q=0"), "gzip");
  for (const encoding of [
    "identity;q=0",
    "*;q=0",
    "deflate, identity;q=0,br;q=0,gzip;q=0",
  ]) {
    const refused = await get(encoding);
    assert.equal(refused.status, 406);
    assert.equal(refused.body.length, 0);
    assert.match(refused.headers.vary, /Accept-Encoding/i);
  }
});
test("PS-16-18 rejects invalid or denied shops before negotiation and never compresses dynamic responses", async (t) => {
  const get = await serve(t, { NODE_ENV: "staging" });
  shell(await get("br"), "br");
  for (const path of [
    "/",
    "/?shop=other.myshopify.com",
    "/?shop=bad.example.test",
    valid + "&shop=second.myshopify.com",
  ]) {
    const denied = await get("gzip", path);
    assert.equal(denied.status, 400);
    assert.equal(denied.headers["content-encoding"], undefined);
    assert.equal(denied.headers["content-security-policy"], undefined);
    assert.doesNotMatch(denied.body.toString(), /shopify-api-key/);
  }
  for (const [path, method, status] of [
    ["/health", "GET", 200],
    ["/admin", "POST", 401],
  ]) {
    const response = await get("br,gzip", path, method);
    assert.equal(response.status, status);
    assert.equal(response.headers["content-encoding"], undefined);
    assert.equal(response.headers.vary, undefined);
    assert.equal(response.headers["cache-control"], "no-store");
  }
});
