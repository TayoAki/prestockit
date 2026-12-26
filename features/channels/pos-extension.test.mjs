// The POS UI extension itself runs only inside Shopify POS. What can be
// checked here: its server client, its configuration and its translations.
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  call,
  failure,
  newKey,
  validEmail,
} from "../../extensions/prestockit-pos/src/client.js";

import { configurePos } from "../../extensions/prestockit-pos/prepare.mjs";
const root = new URL("../../extensions/prestockit-pos/", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const shopify = (token) => ({
  session: { getSessionToken: async () => token },
});

test("POS client sends the session token and nothing else as identity", async () => {
  const seen = [];
  const send = async (url, options) => {
    seen.push({ url, options });
    return Response.json({ state: "preorder" });
  };
  const result = await call(
    shopify("token-1"),
    "https://app.example",
    "offer",
    { variant: "12" },
    send,
  );
  assert.deepEqual(result, {
    ok: true,
    status: 200,
    data: { state: "preorder" },
  });
  assert.equal(seen[0].url, "https://app.example/f/channels/pos/offer");
  assert.equal(seen[0].options.headers.Authorization, "Bearer token-1");
  assert.equal(seen[0].options.credentials, "omit");
  assert.equal(seen[0].options.redirect, "error");
  // The shop is never part of the body: the server reads it from the token.
  assert.deepEqual(JSON.parse(seen[0].options.body), { variant: "12" });
});

test("POS never reports success for a rejected session or malformed backend acknowledgement", async () => {
  const offline = {
    session: {
      getSessionToken: async () => {
        throw Error("no session");
      },
    },
  };
  assert.equal(
    (
      await call(offline, "https://app.example", "alert", {}, async () => {
        throw Error("unexpected request");
      })
    ).status,
    401,
  );
  for (const [path, body] of [
    ["alert", {}],
    ["alert", { accepted: false }],
    ["handoff", { state: "unknown" }],
    ["offer", null],
  ]) {
    const result = await call(
      shopify("token"),
      "https://app.example",
      path,
      {},
      async () => Response.json(body, { status: 202 }),
    );
    assert.equal(result.ok, false);
  }
  const pending = await call(
    shopify("token"),
    "https://app.example",
    "alert",
    {},
    async () =>
      Response.json({ accepted: true, confirm: true }, { status: 202 }),
  );
  assert.equal(pending.ok, true);
  assert.equal(pending.data.confirm, true);
});

test("POS client fails closed without a token, a backend or a network", async () => {
  const never = async () => {
    throw Error("must not be called");
  };
  // No app permission: POS returns no token, and no request is made.
  assert.deepEqual(
    await call(shopify(undefined), "https://app.example", "offer", {}, never),
    { ok: false, status: 401, data: { error: "session" } },
  );
  // The placeholder backend, or anything that is not plain https.
  for (const backend of [
    "https://REPLACE_ME_APP_HOST",
    "http://app.example",
    "https://app.example/path",
  ])
    assert.equal(
      (await call(shopify("t"), backend, "offer", {}, never)).data.error,
      "config",
    );
  const offline = await call(
    shopify("t"),
    "https://app.example",
    "offer",
    {},
    never,
  );
  assert.deepEqual(offline, {
    ok: false,
    status: 0,
    data: { error: "offline" },
  });
  const empty = await call(
    shopify("t"),
    "https://app.example",
    "offer",
    {},
    async () => new Response("", { status: 502 }),
  );
  assert.deepEqual(empty, { ok: false, status: 502, data: null });
  assert.equal(failure(offline), "error.offline");
  assert.equal(failure(empty), "error.generic");
  assert.equal(
    failure({ status: 401, data: { error: "session" } }),
    "error.session",
  );
  assert.equal(
    failure({ status: 403, data: { error: "test_inbox" } }),
    "error.testInbox",
  );
  assert.equal(failure({ status: 503, data: { error: "mail" } }), "error.mail");
  assert.equal(
    failure({ status: 409, data: { error: "unavailable" } }),
    "error.unavailable",
  );
  assert.equal(
    failure({ status: 429, data: { error: "limit" } }),
    "error.limit",
  );
  assert.equal(
    failure({ status: 400, data: { error: "input" } }),
    "error.email",
  );
  assert.equal(
    failure({ status: 0, data: { error: "config" } }),
    "error.config",
  );
});

test("POS client helpers", () => {
  assert.ok(validEmail(" buyer@example.test "));
  for (const bad of ["", "buyer", "buyer@", "a b@example.test", "a@b"])
    assert.equal(validEmail(bad), false, bad);
  const uuid =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  assert.match(newKey(), uuid);
  const crypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", {
    value: undefined,
    configurable: true,
  });
  try {
    assert.match(newKey(), uuid);
    assert.notEqual(newKey(), newKey());
  } finally {
    Object.defineProperty(globalThis, "crypto", crypto);
  }
});

test("POS extension ships its strings in English, French and Spanish", () => {
  const flat = (value, prefix = "") =>
    Object.entries(value).flatMap(([key, inner]) =>
      typeof inner === "string"
        ? [[prefix + key, [...inner.matchAll(/\{\{(\w+)\}\}/g)].join()]]
        : flat(inner, prefix + key + "."),
    );
  const english = flat(JSON.parse(read("locales/en.default.json")));
  for (const file of ["locales/fr.json", "locales/es.json"]) {
    const other = JSON.parse(read(file));
    assert.deepEqual(flat(other), english, file);
    assert.notEqual(
      other.preorder.why,
      JSON.parse(read("locales/en.default.json")).preorder.why,
    );
  }
  // Every key the sources ask for exists, and every failure message too.
  const keys = new Set(english.map(([key]) => key));
  const sources = ["Tile", "Modal", "MenuItem", "Action", "Flow"]
    .map((name) => read("src/" + name + ".jsx"))
    .join("\n");
  const used = [...sources.matchAll(/\bt\(\s*"([\w.]+)"/g)]
    .concat([...sources.matchAll(/translate\(\s*"([\w.]+)"/g)])
    .map((match) => match[1]);
  assert.ok(used.length > 15);
  for (const key of used) assert.ok(keys.has(key), key);
  for (const key of [...read("src/client.js").matchAll(/"(error\.\w+)"/g)])
    assert.ok(keys.has(key[1]), key[1]);
  for (const key of [
    "alert.done",
    "alert.confirm",
    "preorder.queued",
    "preorder.done",
    "none",
    "noneMail",
  ])
    assert.ok(keys.has(key), key);
});

test("POS packaging binds exactly one public origin from the staged app config", () => {
  const source = read("src/config.js");
  const toml =
    'application_url = "https://staging.example.test" # app\n[auth]\nredirect_urls = ["https://other.example.test"]';
  const prepared = configurePos(source, toml);
  assert.ok(prepared.includes('backend = "https://staging.example.test"'));
  assert.equal(configurePos(prepared, toml), prepared);
  assert.throws(() =>
    configurePos(prepared, 'application_url = "https://other.example.test"'),
  );
  for (const bad of [
    "",
    "[auth]\n" + toml,
    'application_url = "https://other.example.test"\n' + toml,
    ...[
      "http://shop.example",
      "https://host.example/redirect",
      "https://example.test?a=1",
      "https://a@b.test",
      "https://REPLACE_ME_APP_HOST",
    ].map((origin) => 'application_url = "' + origin + '"'),
  ])
    assert.throws(() => configurePos(source, bad));
});

test("POS extension declares its four targets and no secret", () => {
  const toml = read("shopify.extension.toml");
  for (const [module, target] of [
    ["Tile", "pos.home.tile.render"],
    ["Modal", "pos.home.modal.render"],
    ["MenuItem", "pos.product-details.action.menu-item.render"],
    ["Action", "pos.product-details.action.render"],
  ]) {
    assert.ok(
      toml.includes(`module = "./src/${module}.jsx"\ntarget = "${target}"`),
      target,
    );
    assert.match(read("src/" + module + ".jsx"), /export default function/);
  }
  // The only configuration is the public app URL. It ships as a placeholder
  // that the client refuses to call.
  assert.match(
    read("src/config.js"),
    /backend = "https:\/\/REPLACE_ME_APP_HOST"/,
  );
  // The documented configuration shape: a root api_version, one
  // [[extensions]] of type ui_extension with name, handle and description,
  // and no placeholder uid (the CLI writes the real one).
  assert.match(toml, /^api_version = "20\d\d-(01|04|07|10)"$/m);
  for (const line of [
    'type = "ui_extension"',
    'handle = "prestockit-pos"',
    'name = "t:name"',
  ])
    assert.ok(toml.includes(line), line);
  assert.match(toml, /^description = ".+"$/m);
  assert.doesNotMatch(toml, /^uid\s*=\s*""/m);
  assert.equal(toml.match(/\[\[extensions\.targeting\]\]/g).length, 4);
  // The extension never sells a preorder through the POS cart: no source
  // file touches the Cart API at all, so no line and no selling plan can be
  // added, whatever the server answers.
  const sources = readdirSync(new URL("src/", root))
    .map((name) => read("src/" + name))
    .join("\n");
  assert.doesNotMatch(
    sources,
    /addLineItem|addLineItemSellingPlan|addCustomSale|bulkCartUpdate|shopify\.cart|api\.cart|\.cart\b/,
  );
  // Nor a QR code: Shopify documents that component for receipt targets
  // only (docs/channels.md).
  assert.doesNotMatch(sources, /s-qr-code/);
  // Nothing in the bundle is a credential.
  assert.doesNotMatch(
    sources,
    /shp(at|ss|ca)_|(secret|api[_-]?key|password)\s*[:=]/i,
  );
});

test("POS extension type-checks against the installed POS API", () => {
  const run = spawnSync(
    process.execPath,
    [
      fileURLToPath(
        new URL("../../node_modules/typescript/bin/tsc", import.meta.url),
      ),
      "-p",
      fileURLToPath(new URL("tsconfig.json", root)),
    ],
    { encoding: "utf8" },
  );
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("POS home-tile search pages through results with the documented cursor", () => {
  const modal = read("src/Modal.jsx");
  // ProductSearchParams.afterCursor in, PaginatedResult.lastCursor and
  // hasNextPage out (Product Search API, 2026-10).
  assert.match(modal, /afterCursor: after/);
  assert.match(modal, /found\.hasNextPage && found\.lastCursor/);
  assert.match(modal, /t\("search\.more"\)/);
  assert.doesNotMatch(modal, /variants\.slice/);
  assert.match(modal, /revision !== generation.current/);
});

test("the wholesale notice block is Liquid only and trilingual", () => {
  const block = readFileSync(
    new URL(
      "../../extensions/preorder/blocks/wholesale-notice.liquid",
      import.meta.url,
    ),
    "utf8",
  );
  // Shown only to B2B buyers, only on products limited to a purchase option.
  assert.match(block, /product\.requires_selling_plan/);
  assert.match(block, /customer\.b2b\?/);
  for (const language of ["'fr'", "'es'", "else"])
    assert.ok(block.includes(language));
  assert.match(block, /\{\{ notice \| escape \}\}/);
  // No script, stylesheet or app request: nothing to rebuild or review.
  assert.doesNotMatch(
    block,
    /<script|"javascript"|"stylesheet"|fetch\(|apps\/stock-options/,
  );
  const schema = JSON.parse(
    /\{% schema %\}([\s\S]*)\{% endschema %\}/.exec(block)[1],
  );
  assert.equal(schema.target, "section");
  assert.deepEqual(schema.enabled_on, { templates: ["product"] });
});
