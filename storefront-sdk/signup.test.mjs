import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
  bad({ apiUrl: apiUrl.replace("https://", "https://:password@"), apiKey });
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
  assert.equal(call.redirect, "manual");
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
    { ...input, locale: "not a language tag" },
    { ...input, locale: 7 },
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
    [row("43", { mode: "preorder", offer: false })],
    [row("43", { mode: "sale" })],
    [row("43", { gid: "gid://shopify/ProductVariant/44" })],
    [row("43", { waitlist: { enabled: false, open: true, count: 0 } })],
    [row("43", { waitlist: { enabled: true, open: true, count: -1 } })],
    ...[
      { sellingPlanId: "gid://shopify/Product/9" },
      { expectedShipDate: "2099-02-30" },
      { expectedShipDate: { toString: false } },
      { endsAt: "expired" },
      { endsAt: "1970-01-01T00:00:00.000Z" },
    ].map((extra) => [
      row("43", {
        mode: "preorder",
        offer: {
          sellingPlanId: "gid://shopify/SellingPlan/9",
          expectedShipDate: "2099-01-02",
          endsAt: null,
          ...extra,
        },
      }),
    ]),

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

// Shopify Oxygen runs on Cloudflare workerd, whose fetch throws a TypeError
// for redirect: "error" unless a recent compatibility date or flag is set.
function workerd(reply) {
  const calls = [];
  const api = createRestockClient({
    apiUrl,
    apiKey,
    fetch: async (url, init) => {
      calls.push(init);
      if (!["follow", "manual"].includes(init.redirect ?? "follow"))
        throw new TypeError("Invalid redirect value");
      return reply(url, init);
    },
  });
  return { api, calls };
}

test("every call works on a runtime that rejects redirect: error", async () => {
  const { api, calls } = workerd((url) =>
    url.endsWith("/variants?ids=43")
      ? Response.json({ serverNow: 1, variants: [row("43")] })
      : Response.json({ accepted: true, receipt: code }, { status: 202 }),
  );
  assert.equal((await api.variantStates(["43"]))[0].variantId, "43");
  const { receipt } = await api.requestRestock({
    variantId: "43",
    email: "buyer@example.test",
    confirmed: true,
  });
  assert.equal(receipt, code);
  await api.withdrawRestock({ receipt: code });
  assert.equal(calls.length, 3);
  for (const init of calls) assert.equal(init.redirect, "manual");
});

test("a redirect is never followed and never read as success", async () => {
  const input = {
    variantId: "43",
    email: "buyer@example.test",
    confirmed: true,
  };
  const elsewhere = { Location: "https://elsewhere.example.test/" };
  for (const status of [301, 302, 303, 307, 308]) {
    const redirect = () =>
      new Response(JSON.stringify({ accepted: true, receipt: code }), {
        status,
        headers: elsewhere,
      });
    const read = workerd(redirect);
    await fails(read.api.variantStates(["43"]), "unavailable");
    assert.equal(read.calls.length, 1);
    const write = workerd(redirect);
    await fails(write.api.requestRestock(input), "write_unconfirmed");
    await fails(
      write.api.withdrawRestock({ receipt: code }),
      "write_unconfirmed",
    );
    assert.equal(write.calls.length, 2);
  }
  // A custom fetch adapter must not turn a followed redirect into success.
  const forwarded = () => ({
    status: 202,
    redirected: true,
    json: async () => ({ accepted: true, receipt: code }),
  });
  await fails(
    workerd(forwarded).api.requestRestock(input),
    "write_unconfirmed",
  );
  // What a browser-like fetch returns for redirect: "manual".
  const opaque = () => ({
    status: 0,
    type: "opaqueredirect",
    json: async () => ({ accepted: true, receipt: code }),
  });
  await fails(workerd(opaque).api.requestRestock(input), "write_unconfirmed");
  await fails(workerd(opaque).api.variantStates(["43"]), "unavailable");
});

test("requestRestock reports a pending double opt-in without exposing it to JSON", async () => {
  const plain = client(() =>
    Response.json({ accepted: true, receipt: code }, { status: 202 }),
  );
  const input = {
    variantId: "43",
    email: "buyer@example.test",
    confirmed: true,
  };
  const direct = await plain.api.requestRestock(input);
  assert.equal(direct.confirmationPending, false);
  const held = client(() =>
    Response.json(
      { accepted: true, receipt: code, confirm: true },
      { status: 202 },
    ),
  );
  const pending = await held.api.requestRestock(input);
  assert.equal(pending.confirmationPending, true);
  assert.equal(pending.receipt, code);
  assert.equal(JSON.stringify(pending), "{}");
  assert.deepEqual(Object.keys(pending), []);
  // Anything but the literal true is not a pending confirmation.
  const odd = client(() =>
    Response.json(
      { accepted: true, receipt: code, confirm: "yes" },
      { status: 202 },
    ),
  );
  assert.equal(
    (await odd.api.requestRestock(input)).confirmationPending,
    false,
  );
});

test("the client's documented surface matches what it does", async () => {
  const types = readFileSync(new URL("./signup.d.ts", import.meta.url), "utf8");
  const guide = readFileSync(new URL("./signup.md", import.meta.url), "utf8");
  const source = readFileSync(new URL("./signup.js", import.meta.url), "utf8");
  // Every error code the client can throw is typed and explained.
  const thrown = new Set(
    [...source.matchAll(/"([a-z_]+)"/g)]
      .map((match) => match[1])
      .filter((word) =>
        /^(server_only|invalid_input|confirmation_required|unauthorized|forbidden|alert_unavailable|rate_limited|unavailable|write_unconfirmed)$/.test(
          word,
        ),
      ),
  );
  assert.equal(thrown.size, 9);
  for (const name of thrown) {
    assert.ok(types.includes('"' + name + '"'), name);
    assert.ok(guide.includes("`" + name + "`"), name);
  }
  // Every status the API documents maps to a code here.
  const statuses = {
    400: "invalid_input",
    401: "unauthorized",
    403: "forbidden",
    409: "alert_unavailable",
    429: "rate_limited",
    503: "unavailable",
    500: "write_unconfirmed",
    502: "write_unconfirmed",
    413: "write_unconfirmed",
  };
  for (const [status, expected] of Object.entries(statuses)) {
    const { api } = client(
      () =>
        new Response(JSON.stringify({ error: "x" }), {
          status: Number(status),
        }),
    );
    await fails(
      api.requestRestock({
        variantId: "43",
        email: "buyer@example.test",
        confirmed: true,
      }),
      expected,
    );
  }
  for (const member of ["variantStates", "requestRestock", "withdrawRestock"]) {
    assert.ok(types.includes(member + "("), member);
    assert.ok(
      guide.includes("`" + member + "`") || guide.includes(member + "("),
      member,
    );
  }
  assert.ok(types.includes("confirmationPending"));
  assert.ok(guide.includes("confirmationPending"));
});
