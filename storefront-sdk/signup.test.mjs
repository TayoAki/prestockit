import test from "node:test";
import assert from "node:assert/strict";
import { createRestockClient, RestockApiError } from "./signup.js";

const apiUrl = "https://app.example.test/f/public-api/v1";
const apiKey = "psk_" + "a".repeat(16) + "." + "b".repeat(43);
const code = "c".repeat(43);
const row = (id, extra = {}) => ({
  id,
  gid: "gid://shopify/ProductVariant/" + id,
  productId: "7",
  mode: "alert",
  offer: null,
  waitlist: { enabled: true, open: true, count: 2 },
  ...extra,
});
function client(reply) {
  const calls = [];
  const api = createRestockClient({
    apiUrl,
    apiKey,
    fetch: async (url, init) => {
      calls.push({ url, ...init, body: init.body && JSON.parse(init.body) });
      return reply(url, init);
    },
  });
  return { api, calls };
}
const fails = (promise, expected) =>
  assert.rejects(promise, (error) => {
    assert.ok(error instanceof RestockApiError);
    assert.equal(error.code, expected);
    // No key, address or URL in the message.
    assert.equal(error.message, "PreStockIt: " + expected);
    return true;
  });

test("the client refuses a browser, a weak URL and a malformed key", () => {
  const bad = (options, expected = "invalid_input") =>
    assert.throws(
      () => createRestockClient(options),
      (error) => error.code === expected,
    );
  bad({ apiUrl: "http://app.example.test/f/public-api/v1", apiKey });
  bad({ apiUrl: "https://app.example.test/", apiKey });
  bad({ apiUrl: apiUrl + "?shop=x", apiKey });
  bad({ apiUrl: "nonsense", apiKey });
  bad({ apiUrl, apiKey: "psk_short" });
  bad({ apiUrl, apiKey, extra: 1 });
  bad(null);
  globalThis.document = {};
  try {
    bad({ apiUrl, apiKey }, "server_only");
  } finally {
    delete globalThis.document;
  }
});

test("requestRestock sends one authorized request and hides the receipt from JSON", async () => {
  const { api, calls } = client(() =>
    Response.json({ accepted: true, receipt: code }, { status: 202 }),
  );
  const result = await api.requestRestock({
    variantId: "gid://shopify/ProductVariant/43",
    email: "buyer@example.test",
    locale: "fr",
    confirmed: true,
  });
  assert.equal(result.receipt, code);
  assert.equal(JSON.stringify(result), "{}");
  assert.ok(Object.isFrozen(result));
  assert.equal(calls.length, 1);
  const [call] = calls;
  assert.equal(call.url, apiUrl + "/restock-signups");
  assert.equal(call.method, "POST");
  assert.equal(call.headers.Authorization, "Bearer " + apiKey);
  assert.equal(call.redirect, "error");
  assert.deepEqual(call.body, {
    variantId: "43",
    email: "buyer@example.test",
    locale: "fr",
    confirmed: true,
  });
  await api.requestRestock({
    variantId: "43",
    email: "buyer@example.test",
    confirmed: true,
    previousReceipt: code,
  });
  assert.equal(calls[1].body.previousReceipt, code);
  assert.equal(calls[1].body.locale, "en");
});

test("requestRestock validates before sending and never retries", async () => {
  const { api, calls } = client(() => new Response(null, { status: 502 }));
  const input = {
    variantId: "43",
    email: "buyer@example.test",
    confirmed: true,
  };
  await fails(
    api.requestRestock({ ...input, confirmed: false }),
    "confirmation_required",
  );
  await fails(
    api.requestRestock({ variantId: "43", email: "buyer@example.test" }),
    "confirmation_required",
  );
  for (const bad of [
    { ...input, variantId: "0" },
    { ...input, variantId: 43 },
    { ...input, email: "nope" },
    { ...input, locale: "de" },
    { ...input, previousReceipt: "x" },
    { ...input, shop: "other.myshopify.com" },
  ])
    await fails(api.requestRestock(bad), "invalid_input");
  await fails(api.requestRestock(null), "invalid_input");
  assert.equal(calls.length, 0);
  await fails(api.requestRestock(input), "write_unconfirmed");
  assert.equal(calls.length, 1);
});

test("refusals map to stable codes and transport failures stay opaque", async () => {
  const input = {
    variantId: "43",
    email: "buyer@example.test",
    confirmed: true,
  };
  for (const [status, expected] of [
    [400, "invalid_input"],
    [401, "unauthorized"],
    [403, "forbidden"],
    [409, "alert_unavailable"],
    [429, "rate_limited"],
    [503, "unavailable"],
    [500, "write_unconfirmed"],
    [200, "write_unconfirmed"],
  ])
    await fails(
      client(() =>
        Response.json({ error: "x" }, { status }),
      ).api.requestRestock(input),
      expected,
    );
  await fails(
    client(() => {
      throw Error("secret " + apiKey);
    }).api.requestRestock(input),
    "write_unconfirmed",
  );
  await fails(
    client(() =>
      Response.json({ accepted: true, receipt: "bad" }, { status: 202 }),
    ).api.requestRestock(input),
    "write_unconfirmed",
  );
  await fails(
    client(() => new Response("<html>", { status: 202 })).api.requestRestock(
      input,
    ),
    "write_unconfirmed",
  );
});

test("withdrawRestock sends only the receipt", async () => {
  const { api, calls } = client(() =>
    Response.json({ accepted: true }, { status: 202 }),
  );
  assert.equal(await api.withdrawRestock({ receipt: code }), undefined);
  assert.equal(calls[0].url, apiUrl + "/restock-signups/withdraw");
  assert.deepEqual(calls[0].body, { receipt: code });
  await fails(api.withdrawRestock({ receipt: "short" }), "invalid_input");
  await fails(
    api.withdrawRestock({ receipt: code, email: "x" }),
    "invalid_input",
  );
  assert.equal(calls.length, 1);
});

test("variantStates returns checked rows in the order asked", async () => {
  const { api, calls } = client(() =>
    Response.json({
      serverNow: 1,
      variants: [
        row("43"),
        row("42", {
          mode: "preorder",
          offer: {
            sellingPlanId: "gid://shopify/SellingPlan/9",
            expectedShipDate: "2099-01-02",
            endsAt: null,
          },
          extra: "ignored",
        }),
      ],
    }),
  );
  const states = await api.variantStates([
    "43",
    "gid://shopify/ProductVariant/42",
  ]);
  assert.equal(calls[0].url, apiUrl + "/variants?ids=43,42");
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].body, undefined);
  assert.deepEqual(states, [
    {
      variantId: "43",
      productId: "7",
      mode: "alert",
      offer: null,
      waitlist: { enabled: true, open: true, count: 2 },
    },
    {
      variantId: "42",
      productId: "7",
      mode: "preorder",
      offer: {
        sellingPlanId: "gid://shopify/SellingPlan/9",
        expectedShipDate: "2099-01-02",
        endsAt: null,
      },
      waitlist: { enabled: true, open: true, count: 2 },
    },
  ]);
  for (const bad of [[], ["43", "43"], ["x"], "43", Array(51).fill("1")])
    await fails(api.variantStates(bad), "invalid_input");
  // A malformed or mismatched answer is never passed on as a buy signal.
  for (const variants of [
    [row("44")],
    [row("43", { mode: "preorder" })],
    [row("43", { mode: "sale" })],
    [row("43"), row("42")],
  ])
    await fails(
      client(() => Response.json({ serverNow: 1, variants })).api.variantStates(
        ["43"],
      ),
      "unavailable",
    );
  await fails(
    client(() => new Response(null, { status: 503 })).api.variantStates(["43"]),
    "unavailable",
  );
});
