import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  appOrigin,
  createClient,
  createManager,
  hasPlanLine,
  parseCancel,
  parseStatus,
  reasonKey,
  refundKind,
  REASONS,
} from "./client.js";
import { APP_URL } from "./config.js";

const here = new URL(".", import.meta.url);
const ORDER = "gid://shopify/Order/1001";
const APP = "https://app.example.test";
const TOKEN = "header.payload.signature";

const STATUS = {
  eligible: true,
  lines: [{ title: "Trail jacket", quantity: 2, shipDate: "2027-03-01" }],
  refund: { amount: "120.00", currencyCode: "EUR" },
  manageUrl: "https://shop.example.test/apps/stock-options/preorder/abc",
};

/** A fetch that answers from a queue and records every call. */
function fakeFetch(...answers) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const next = answers.shift();
    if (!next) throw new Error("unexpected request");
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next(init);
    const [status, body] = next;
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      {
        status,
      },
    );
  };
  return { fetch, calls };
}

function client(net, extra = {}) {
  return createClient({
    appUrl: APP,
    fetch: net.fetch,
    getToken: async () => TOKEN,
    ...extra,
  });
}

function manager(net, extra = {}) {
  const seen = [];
  const m = createManager({
    client: client(net),
    orderId: ORDER,
    onChange: (s) => seen.push(s.view),
    ...extra,
  });
  return { m, seen };
}

test("appOrigin accepts only a bare https origin", () => {
  assert.equal(appOrigin("https://app.example.test"), APP);
  assert.equal(appOrigin("https://app.example.test/"), APP);
  for (const bad of [
    "https://REPLACE_ME_APP_HOST",
    "http://app.example.test",
    "https://user:pw@app.example.test",
    "https://app.example.test/path",
    "https://app.example.test?x=1",
    "app.example.test",
    "",
    null,
    undefined,
  ])
    assert.equal(appOrigin(bad), null, String(bad));
});

test("the committed config is the placeholder or a valid origin", () => {
  assert.ok(/REPLACE_ME/.test(APP_URL) || appOrigin(APP_URL));
});

test("status sends the contract request and returns the parsed body", async () => {
  const net = fakeFetch([200, STATUS]);
  const result = await client(net).status(ORDER);
  assert.deepEqual(result, {
    ok: true,
    data: { ...STATUS, reason: null },
  });
  assert.equal(net.calls.length, 1);
  const { url, init } = net.calls[0];
  assert.equal(url, APP + "/f/cancellation/account/status");
  assert.equal(init.method, "POST");
  assert.equal(init.headers.Authorization, "Bearer " + TOKEN);
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.equal(init.credentials, "omit");
  assert.equal(init.redirect, "error");
  // The body names the order and nothing else: no token, no buyer data.
  assert.deepEqual(JSON.parse(init.body), { orderId: ORDER });
  assert.ok(!url.includes(TOKEN));
});

test("cancel posts to the cancel path and returns the state", async () => {
  const net = fakeFetch([200, { state: "cancelled" }]);
  const result = await client(net).cancel(ORDER);
  assert.deepEqual(result, {
    ok: true,
    data: { state: "cancelled", reason: null },
  });
  assert.equal(net.calls[0].url, APP + "/f/cancellation/account/cancel");
  assert.deepEqual(JSON.parse(net.calls[0].init.body), { orderId: ORDER });
});

test("a refusal sent with 409 or 422 is read like any other answer", async () => {
  for (const code of [409, 422]) {
    const net = fakeFetch([code, { state: "ineligible", reason: "fulfilled" }]);
    assert.deepEqual(await client(net).cancel(ORDER), {
      ok: true,
      data: { state: "ineligible", reason: "fulfilled" },
    });
  }
});

test("an unconfigured build makes no request", async () => {
  const net = fakeFetch();
  const c = createClient({
    appUrl: "https://REPLACE_ME_APP_HOST",
    fetch: net.fetch,
    getToken: async () => TOKEN,
  });
  assert.equal(c.configured, false);
  assert.deepEqual(await c.status(ORDER), { ok: false, error: "unconfigured" });
  assert.deepEqual(await c.cancel(ORDER), { ok: false, error: "unconfigured" });
  assert.equal(net.calls.length, 0);
});

test("a malformed order id makes no request", async () => {
  const net = fakeFetch();
  for (const bad of [
    "1001",
    "gid://shopify/Order/",
    "gid://shopify/Order/1001/../2",
    "gid://shopify/Customer/1",
    undefined,
    { id: ORDER },
  ])
    assert.deepEqual(await client(net).status(bad), {
      ok: false,
      error: "bad_order",
    });
  assert.equal(net.calls.length, 0);
});

test("no session token means no request", async () => {
  const net = fakeFetch();
  const failing = client(net, {
    getToken: async () => {
      throw new Error("no token");
    },
  });
  assert.deepEqual(await failing.cancel(ORDER), {
    ok: false,
    error: "unauthorized",
  });
  const empty = client(net, { getToken: async () => "" });
  assert.deepEqual(await empty.status(ORDER), {
    ok: false,
    error: "unauthorized",
  });
  assert.equal(net.calls.length, 0);
});

test("a fresh token is requested for every call", async () => {
  let n = 0;
  const net = fakeFetch([200, STATUS], [200, { state: "pending" }]);
  const c = client(net, { getToken: async () => "t" + ++n });
  await c.status(ORDER);
  await c.cancel(ORDER);
  assert.deepEqual(
    net.calls.map((call) => call.init.headers.Authorization),
    ["Bearer t1", "Bearer t2"],
  );
});

test("http failures map to stable errors", async () => {
  const cases = [
    [401, "unauthorized"],
    [403, "unauthorized"],
    [404, "unavailable"],
    [429, "failed"],
    [500, "failed"],
    [503, "failed"],
  ];
  for (const [code, error] of cases) {
    const net = fakeFetch([code, { error: "x" }]);
    assert.deepEqual(await client(net).status(ORDER), { ok: false, error });
  }
});

test("network errors, timeouts and bad bodies never throw", async () => {
  assert.deepEqual(
    await client(fakeFetch(new TypeError("fetch failed"))).cancel(ORDER),
    { ok: false, error: "network" },
  );
  const hang = fakeFetch(
    (init) =>
      new Promise((_, reject) =>
        init.signal.addEventListener("abort", () =>
          reject(new DOMException("aborted", "AbortError")),
        ),
      ),
  );
  assert.deepEqual(await client(hang, { timeoutMs: 5 }).cancel(ORDER), {
    ok: false,
    error: "network",
  });
  for (const body of [
    "<html>",
    "null",
    "[]",
    { state: "refunded" },
    { eligible: "yes", lines: [] },
    "x".repeat(100_001),
  ]) {
    assert.deepEqual(await client(fakeFetch([200, body])).status(ORDER), {
      ok: false,
      error: "invalid",
    });
    assert.deepEqual(await client(fakeFetch([200, body])).cancel(ORDER), {
      ok: false,
      error: "invalid",
    });
  }
});

test("parseStatus keeps only safe, well-formed fields", () => {
  const parsed = parseStatus({
    eligible: false,
    reason: "fulfilled",
    lines: [
      { title: "  Boots  ", quantity: 1, shipDate: "2027-02-27T00:00:00Z" },
      { title: "Hat", quantity: 3, shipDate: "soon", email: "a@b.test" },
    ],
    refund: { amount: 12.5, currencyCode: "USD" },
    manageUrl: "javascript:alert(1)",
    customer: { email: "a@b.test" },
  });
  assert.deepEqual(parsed, {
    eligible: false,
    reason: "fulfilled",
    lines: [
      { title: "Boots", quantity: 1, shipDate: "2027-02-27" },
      { title: "Hat", quantity: 3, shipDate: null },
    ],
    refund: { amount: "12.5", currencyCode: "USD" },
    manageUrl: null,
  });
  assert.equal(
    parseStatus({ ...STATUS, manageUrl: "http://shop.example.test/x" })
      .manageUrl,
    null,
  );
  assert.equal(
    parseStatus({ ...STATUS, refund: { amount: "-1", currencyCode: "USD" } })
      .refund,
    null,
  );
  assert.equal(parseStatus({ ...STATUS, reason: "<b>No</b>" }).reason, null);
  assert.equal(
    parseStatus({
      ...STATUS,
      lines: [{ title: "x", quantity: 1, shipDate: "2027-02-30" }],
    }).lines[0].shipDate,
    null,
  );
  assert.equal(
    parseStatus({ ...STATUS, lines: [{ title: "x", quantity: 0 }] }),
    null,
  );
  assert.equal(parseStatus({ ...STATUS, lines: [{ quantity: 1 }] }), null);
  assert.equal(parseStatus({ eligible: true }), null);
});

test("parseCancel accepts only the four contract states", () => {
  for (const state of [
    "cancelled",
    "already_cancelled",
    "ineligible",
    "pending",
  ])
    assert.deepEqual(parseCancel({ state }), { state, reason: null });
  assert.equal(parseCancel({ state: "done" }), null);
  assert.equal(parseCancel(null), null);
});

test("hasPlanLine and reasonKey", () => {
  assert.equal(hasPlanLine([{ merchandise: {} }]), false);
  assert.equal(
    hasPlanLine([{ merchandise: {} }, { merchandise: { sellingPlan: {} } }]),
    true,
  );
  assert.equal(hasPlanLine(undefined), false);
  assert.equal(reasonKey("fulfilled"), "reason.fulfilled");
  assert.equal(reasonKey("something_new"), "reason.other");
  // A transient failure and a Shopify refusal share the retry sentence.
  assert.equal(reasonKey("try_again"), "reason.try_again");
  assert.equal(reasonKey("refused"), "reason.try_again");
  assert.equal(reasonKey("unavailable"), "reason.unavailable");
  assert.equal(reasonKey(null), "reason.other");
});

test("happy path: load, ask, confirm, cancelled", async () => {
  const net = fakeFetch([200, STATUS], [200, { state: "cancelled" }]);
  const { m, seen } = manager(net);
  await m.load();
  assert.equal(m.state().view, "ready");
  assert.equal(m.state().status.lines[0].shipDate, "2027-03-01");
  m.ask();
  assert.equal(m.state().view, "confirm");
  await m.confirm();
  assert.equal(m.state().view, "cancelled");
  assert.equal(m.state().busy, false);
  assert.deepEqual(seen, [
    "loading",
    "ready",
    "confirm",
    "working",
    "cancelled",
  ]);
  assert.equal(net.calls.length, 2);
});

test("cancel is never sent without the confirm step", async () => {
  const net = fakeFetch([200, STATUS]);
  const { m } = manager(net);
  await m.confirm(); // before load
  await m.load();
  await m.confirm(); // ready, not confirmed
  assert.equal(m.state().view, "ready");
  m.ask();
  m.back();
  await m.confirm(); // backed out
  assert.equal(m.state().view, "ready");
  assert.equal(net.calls.length, 1);
});

test("pressing confirm repeatedly sends one cancel", async () => {
  let release;
  const net = fakeFetch(
    [200, STATUS],
    () =>
      new Promise((resolve) => {
        release = () => resolve(Response.json({ state: "cancelled" }));
      }),
  );
  const { m } = manager(net);
  await m.load();
  m.ask();
  const first = m.confirm();
  const second = m.confirm();
  m.back(); // cannot back out mid-flight
  await m.refresh(); // cannot start a read mid-flight
  assert.equal(m.state().view, "working");
  await new Promise((r) => setTimeout(r, 0));
  release();
  await Promise.all([first, second]);
  await m.confirm(); // and not again from the end state
  assert.equal(m.state().view, "cancelled");
  assert.equal(net.calls.length, 2);
});

test("each cancel outcome has its own end state", async () => {
  for (const [body, view, reason] of [
    [{ state: "already_cancelled" }, "already_cancelled", null],
    [{ state: "pending" }, "pending", null],
    [{ state: "ineligible", reason: "fulfilled" }, "ineligible", "fulfilled"],
  ]) {
    const { m } = manager(fakeFetch([200, STATUS], [200, body]));
    await m.load();
    m.ask();
    await m.confirm();
    assert.equal(m.state().view, view);
    assert.equal(m.state().reason, reason);
  }
});

test("a cancel that changed nothing and may be retried returns to the button with a notice", async () => {
  for (const reason of ["try_again", "refused"]) {
    const net = fakeFetch(
      [200, STATUS],
      [200, { state: "ineligible", reason }],
      // The re-read: the server still reports the failed attempt.
      [200, { ...STATUS, eligible: false, reason }],
      [200, { state: "cancelled" }],
    );
    const { m } = manager(net);
    await m.load();
    m.ask();
    await m.confirm();
    // Not the "can no longer be cancelled here / contact the store" end
    // state: the order is still cancellable. The buyer is offered a retry,
    // which re-reads the order and returns to the button with the notice,
    // even when the status itself carries the retryable reason.
    assert.equal(m.state().view, "failed");
    await m.refresh();
    assert.equal(m.state().view, "ready");
    assert.equal(m.state().reason, "try_again");
    assert.equal(m.state().status.lines.length, 1);
    // The buyer can ask again, and the second attempt goes through.
    m.ask();
    assert.equal(m.state().view, "confirm");
    await m.confirm();
    assert.equal(m.state().view, "cancelled");
  }
  // The sentences: a retry, not the store. "unavailable" is neutral too.
  for (const name of ["en.default", "fr", "es"]) {
    const { reason } = JSON.parse(
      readFileSync(new URL("../locales/" + name + ".json", here), "utf8"),
    );
    for (const key of ["try_again", "unavailable"]) {
      assert.ok(reason[key].length > 20, name + " " + key);
      assert.doesNotMatch(
        reason[key],
        /Contact the store|Contactez la boutique|Contacta con la tienda/,
      );
    }
  }
  const block = readFileSync(new URL("OrderStatusBlock.jsx", here), "utf8");
  assert.match(block, /state\.reason === "try_again"/);
  assert.match(block, /t\("reason\.try_again"\)/);
});

test("a lost cancel answer is never retried, only re-read", async () => {
  for (const lost of [
    new TypeError("fetch failed"),
    [502, "bad gateway"],
    [200, "<html>"],
  ]) {
    const net = fakeFetch([200, STATUS], lost, [
      200,
      { ...STATUS, eligible: false, reason: "cancelled" },
    ]);
    const { m } = manager(net);
    await m.load();
    m.ask();
    await m.confirm();
    assert.equal(m.state().view, "unconfirmed");
    await m.confirm(); // no path back to the write from here
    m.ask();
    assert.equal(m.state().view, "unconfirmed");
    await m.refresh();
    assert.equal(m.state().view, "already_cancelled");
    assert.deepEqual(
      net.calls.map((c) => c.url.split("/").pop()),
      ["status", "cancel", "status"],
    );
  }
});

test("after a lost answer a failed re-read keeps the warning", async () => {
  const net = fakeFetch(
    [200, STATUS],
    new TypeError("x"),
    [500, {}],
    [200, STATUS],
  );
  const { m } = manager(net);
  await m.load();
  m.ask();
  await m.confirm();
  await m.refresh();
  assert.equal(m.state().view, "unconfirmed");
  // The server says the order is still cancellable: offer the button again
  // and let the buyer decide.
  await m.refresh();
  assert.equal(m.state().view, "ready");
});

test("pending stays pending until the server stops calling it eligible", async () => {
  const net = fakeFetch(
    [200, STATUS],
    [200, { state: "pending" }],
    [200, STATUS],
    [200, { ...STATUS, eligible: false, reason: "already_cancelled" }],
  );
  const { m } = manager(net);
  await m.load();
  m.ask();
  await m.confirm();
  await m.refresh();
  assert.equal(m.state().view, "pending");
  await m.refresh();
  assert.equal(m.state().view, "already_cancelled");
});

test("orders without a preorder line show nothing", async () => {
  const { m } = manager(fakeFetch([200, { eligible: false, lines: [] }]));
  await m.load();
  assert.equal(m.state().view, "hidden");
});

test("an ineligible preorder shows its lines and the reason", async () => {
  const { m } = manager(
    fakeFetch([200, { ...STATUS, eligible: false, reason: "fulfilled" }]),
  );
  await m.load();
  assert.equal(m.state().view, "ineligible");
  assert.equal(m.state().reason, "fulfilled");
  assert.equal(m.state().status.lines.length, 1);
  m.ask();
  await m.confirm();
  assert.equal(m.state().view, "ineligible");
});

test("flag off (404), unconfigured and bad ids hide the block", async () => {
  const off = manager(fakeFetch([404, { error: "not_found" }]), {
    hint: () => true,
  });
  await off.m.load();
  assert.equal(off.m.state().view, "hidden");

  const net = fakeFetch();
  const m = createManager({
    client: createClient({
      appUrl: "https://REPLACE_ME_APP_HOST",
      fetch: net.fetch,
      getToken: async () => TOKEN,
    }),
    orderId: ORDER,
    hint: () => true,
  });
  await m.load();
  assert.equal(m.state().view, "hidden");
  assert.equal(net.calls.length, 0);

  const bad = manager(fakeFetch(), { orderId: "1001", hint: () => true });
  await bad.m.load();
  assert.equal(bad.m.state().view, "hidden");
});

test("authorization failures hide the block or ask for sign-in", async () => {
  for (const code of [401, 403]) {
    // Signed in but not allowed (someone else's order): nothing is shown.
    const denied = manager(fakeFetch([code, {}]), { hint: () => true });
    await denied.m.load();
    assert.equal(denied.m.state().view, "hidden");
    assert.equal(denied.m.state().status, null);
  }
  // Viewing from an order link without signing in, and the order has a plan.
  const guest = manager(fakeFetch([401, {}], [200, STATUS]), {
    hint: () => true,
    preAuthenticated: () => true,
  });
  await guest.m.load();
  assert.equal(guest.m.state().view, "signin");
  await guest.m.refresh(); // after signing in
  assert.equal(guest.m.state().view, "ready");
  // Same, but no plan on the order: do not nag.
  const plain = manager(fakeFetch([401, {}]), { preAuthenticated: () => true });
  await plain.m.load();
  assert.equal(plain.m.state().view, "hidden");
});

test("a session that expires at confirm time cancels nothing", async () => {
  const net = fakeFetch([200, STATUS], [401, {}]);
  const { m } = manager(net, { preAuthenticated: () => true });
  await m.load();
  m.ask();
  await m.confirm();
  assert.equal(m.state().view, "signin");
});

test("a first read that fails stays hidden even when the order has a plan line", async () => {
  // What a browser reports when the preflight meets a 404 without CORS
  // headers (flag off, backend not deployed) or network access is not
  // approved: fetch rejects with a TypeError, no status is readable.
  for (const answer of [
    new TypeError("Failed to fetch"),
    [500, {}],
    [200, "<html>not json</html>"],
  ]) {
    const { m, seen } = manager(fakeFetch(answer), {
      hint: () => true,
      preAuthenticated: () => true,
    });
    await m.load();
    assert.equal(m.state().view, "hidden");
    assert.equal(m.state().busy, false);
    assert.ok(!seen.includes("error"));
    assert.ok(!seen.includes("signin"));
  }
});

test("a failed re-read shows a retry once the preorder was on screen", async () => {
  const net = fakeFetch(
    [200, STATUS],
    new TypeError("Failed to fetch"),
    [500, {}],
    [200, STATUS],
  );
  const { m } = manager(net); // no plan-line hint needed
  await m.load();
  assert.equal(m.state().view, "ready");
  await m.refresh();
  assert.equal(m.state().view, "error");
  assert.equal(m.state().status.lines.length, 1);
  await m.refresh();
  assert.equal(m.state().view, "error");
  await m.refresh();
  assert.equal(m.state().view, "ready");
});

test("a failed re-read from the sign-in prompt keeps the prompt", async () => {
  const net = fakeFetch([401, {}], new TypeError("Failed to fetch"), [
    200,
    STATUS,
  ]);
  const { m } = manager(net, {
    hint: () => true,
    preAuthenticated: () => true,
  });
  await m.load();
  assert.equal(m.state().view, "signin");
  await m.refresh();
  assert.equal(m.state().view, "signin");
  assert.equal(m.state().busy, false);
  await m.refresh();
  assert.equal(m.state().view, "ready");
});

test("locales: en, fr and es have the same keys and placeholders", () => {
  const dir = new URL("../locales/", here);
  // The other 21 languages are checked in features/i18n/surfaces.test.mjs.
  const files = ["en.default.json", "es.json", "fr.json"];
  for (const file of files) assert.ok(readdirSync(dir).includes(file));
  const flat = (obj, prefix = "") =>
    Object.entries(obj).flatMap(([k, v]) =>
      typeof v === "string" ? [[prefix + k, v]] : flat(v, prefix + k + "."),
    );
  const marks = (s) => (s.match(/\{\{\w+\}\}/g) || []).sort().join();
  const [en, es, fr] = files.map((f) =>
    Object.fromEntries(flat(JSON.parse(readFileSync(new URL(f, dir), "utf8")))),
  );
  for (const other of [es, fr]) {
    assert.deepEqual(Object.keys(other).sort(), Object.keys(en).sort());
    for (const key of Object.keys(en)) {
      assert.equal(marks(other[key]), marks(en[key]), key);
      assert.ok(other[key].trim(), key);
      if (!["line"].includes(key)) assert.notEqual(other[key], en[key], key);
    }
  }
  // Every key the block asks for exists, and every reason has a sentence.
  const source = readFileSync(new URL("OrderStatusBlock.jsx", here), "utf8");
  const used = [...source.matchAll(/"([a-zA-Z]+(?:\.[a-zA-Z]+)?)"/g)]
    .map((m) => m[1])
    .filter((k) => k in en);
  for (const key of [
    "heading",
    "cancel",
    "confirm.heading",
    "confirm.yes",
    "confirm.no",
    "cancelled.heading",
    "pending.heading",
    "unconfirmed.heading",
    "signin.action",
    "portal",
  ])
    assert.ok(used.includes(key), key);
  for (const call of source.matchAll(/\bt\(\s*"([^"]+)"/g))
    assert.ok(call[1] in en, "missing locale key " + call[1]);
  for (const reason of [...REASONS, "other"])
    assert.ok(reasonKey(reason) in en, reason);
});

test("the block is headed with the name the product page and the emails promise", () => {
  // The Preorder theme block tells buyers their order status page has a
  // "Manage or cancel your preorder" link. The block must carry that name.
  for (const name of ["en.default", "fr", "es"]) {
    const { heading } = JSON.parse(
      readFileSync(new URL("../locales/" + name + ".json", here), "utf8"),
    );
    const theme = JSON.parse(
      readFileSync(
        new URL("../../preorder/locales/" + name + ".json", here),
        "utf8",
      ),
    ).preorder.step;
    assert.ok(heading.length > 10);
    assert.ok(theme.includes(heading), name + ": " + heading);
  }
});

test("the block never logs, stores or reads buyer data itself", () => {
  for (const file of ["client.js", "OrderStatusBlock.jsx"]) {
    const source = readFileSync(new URL(file, here), "utf8");
    assert.doesNotMatch(
      source,
      /console\.|localStorage|sessionStorage|\.storage\b/,
    );
    assert.doesNotMatch(
      source,
      /buyerIdentity|shippingAddress|billingAddress|\.email\b/,
    );
  }
});

test("a cancel the server could not carry out offers another try, not a dead end", async () => {
  for (const reason of ["try_again", "refused"]) {
    const net = fakeFetch(
      [200, STATUS],
      [200, { state: "ineligible", reason }],
      [200, STATUS],
      [200, { state: "cancelled" }],
    );
    const { m } = manager(net);
    await m.load();
    m.ask();
    await m.confirm();
    // Nothing changed on the order: no "can no longer be cancelled" message.
    assert.equal(m.state().view, "failed");
    assert.equal(m.state().busy, false);
    // Trying again is a deliberate new read, then a new confirm step.
    await m.confirm();
    assert.equal(net.calls.length, 2);
    await m.refresh();
    assert.equal(m.state().view, "ready");
    m.ask();
    await m.confirm();
    assert.equal(m.state().view, "cancelled");
    assert.equal(net.calls.filter((c) => c.url.endsWith("/cancel")).length, 2);
  }
  // A real refusal still ends the flow.
  const net = fakeFetch(
    [200, STATUS],
    [200, { state: "ineligible", reason: "fulfilled" }],
  );
  const { m } = manager(net);
  await m.load();
  m.ask();
  await m.confirm();
  assert.equal(m.state().view, "ineligible");
});

test("refundKind: an amount, nothing charged yet, or unknown", () => {
  const status = (refund) => parseStatus({ ...STATUS, refund });
  assert.equal(
    refundKind(status({ amount: "12.50", currencyCode: "EUR" })),
    "amount",
  );
  // A preorder whose payment was not captured yet: never "a refund of 0.00".
  assert.equal(
    refundKind(status({ amount: "0.00", currencyCode: "EUR" })),
    "nothing",
  );
  assert.equal(refundKind(status(undefined)), "unknown");
  assert.equal(
    refundKind(status({ amount: "x", currencyCode: "EUR" })),
    "unknown",
  );
  assert.equal(refundKind(null), "unknown");
  const source = readFileSync(new URL("OrderStatusBlock.jsx", here), "utf8");
  assert.match(source, /confirm\.bodyNothing/);
  assert.match(source, /cancelled\.bodyNothing/);
});

test("the link is named exactly as the storefront and the emails promise it", () => {
  for (const [file, theme] of [
    ["en.default.json", "en.default.json"],
    ["fr.json", "fr.json"],
    ["es.json", "es.json"],
  ]) {
    const mine = JSON.parse(
      readFileSync(new URL("../locales/" + file, here), "utf8"),
    );
    const promised = readFileSync(
      new URL("../../preorder/locales/" + theme, here),
      "utf8",
    );
    assert.ok(promised.includes(mine.portal), file + ": " + mine.portal);
  }
});

test("authorization loss clears previously rendered lines and the signed management URL", async () => {
  for (const status of [401, 403, 404]) {
    for (const action of ["refresh", "cancel"]) {
      const { m } = manager(fakeFetch([200, STATUS], [status, {}]), {
        hint: () => true,
        preAuthenticated: () => true,
      });
      await m.load();
      assert.equal(m.state().status.manageUrl, STATUS.manageUrl);
      if (action === "refresh") await m.refresh();
      else {
        m.ask();
        await m.confirm();
      }
      assert.equal(m.state().status, null, action + " " + status);
      assert.equal(m.state().view, status === 404 ? "hidden" : "signin");
    }
  }
});

test("order status editor has a readable block name without translating a locale key", () => {
  const toml = readFileSync(new URL("../shopify.extension.toml", here), "utf8");
  const label = toml.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
  const english = JSON.parse(
    readFileSync(new URL("../locales/en.default.json", here), "utf8"),
  );
  assert.match(label, /^PreStockIt .+preorder/i);
  assert.equal(label, english.name);
});
