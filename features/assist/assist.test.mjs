import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { createAssist } from "./index.js";
import {
  API_VERSION,
  DEFAULT_MODEL,
  ENDPOINT,
  FALLBACK_BETA,
  buildRequest,
} from "./model.js";
import { LIMITS, kit as kitSchema, outputSchema } from "./schema.js";

const shop = "demo.myshopify.com";
const other = "other.myshopify.com";
const day = 86400000;
const loaded = (await loadFeatures(new URL("..", import.meta.url))).find(
  ({ name }) => name === "assist",
);

const tomorrow = () =>
  new Date(Date.now() + 40 * day).toISOString().slice(0, 10);
const mail = (subject) => ({ subject, intro: "", closing: "Thank you." });
const entry = (locale, note) => ({
  locale,
  preorderNote: note,
  alertNote: "",
  signupNote: "",
  restock: mail("Back in stock"),
  delay: mail("A short delay"),
});
function reply(overrides = {}) {
  return {
    offer: { name: "Jacket preorder", shipDate: tomorrow() },
    settings: {
      cartReminder: "both",
      acknowledge: true,
      choice: false,
      messageStyle: "accent",
    },
    buttons: { buyLabel: "", notifyLabel: "" },
    copy: [
      entry("en", "Reserve yours today."),
      entry("fr", "Réservez la vôtre dès aujourd’hui."),
    ],
    summary: "A reminder and a terms box suit a long wait.",
    ...overrides,
  };
}
const message = (value, stop_reason = "end_turn") =>
  Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: DEFAULT_MODEL,
    stop_reason,
    content: [
      { type: "thinking", thinking: "", signature: "x" },
      {
        type: "text",
        text: typeof value === "string" ? value : JSON.stringify(value),
      },
    ],
    usage: { input_tokens: 1, output_tokens: 1 },
  });

// The model is reached only through this injected transport. Any other
// network use in a test throws.
function fixture(t, { flag = "1", key = "sk-test", extra = {}, respond } = {}) {
  const calls = [];
  const transport = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return (respond ?? (() => message(reply())))(calls.length);
  };
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    ...(flag === null ? {} : { FEATURE_ASSIST: flag }),
    ...(key ? { ANTHROPIC_API_KEY: key } : {}),
    ...extra,
  };
  const api = {
    session: {
      decodeSessionToken: async (token) => ({
        sub: token === "owner" ? "1" : "2",
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async ({ sessionToken }) => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online",
          onlineAccessInfo: {
            associated_user: {
              id: sessionToken === "owner" ? "1" : "2",
              email: "owner@example.test",
              account_owner: sessionToken === "owner",
              email_verified: true,
            },
            associated_user_scope:
              sessionToken === "viewer"
                ? "read_inventory,read_products,read_purchase_options"
                : "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest }) => ({
        valid: rawRequest.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  globalThis.fetch = async () => {
    throw Error("Unexpected network request");
  };
  const lines = [];
  for (const level of ["error", "info", "warn", "log"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
  const features = [{ ...loaded, feature: createAssist({ transport }) }];
  const { app, d, work } = build(env, () => api, { features });
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  for (const name of [shop, other])
    d.run(
      "insert into stores(shop,token) values(?,?)",
      name,
      v.seal(name, {
        accessToken: "offline",
        refreshToken: "refresh",
        expires: Date.now() + 3600000,
      }),
    );
  const admin = (body, token = "owner") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  // The action answers { pending: true } at once. Like the panel, wait for
  // the outcome through assistStatus.
  const outcome = async (requestId, token) => {
    for (let turn = 0; turn < 500; turn++) {
      const { body } = await admin(
        { action: "assistStatus", requestId },
        token,
      ).expect(200);
      if (!body.pending) return { body };
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw Error("The draft never settled");
  };
  const start = (rest = {}, token) =>
    admin(
      {
        action: "assistDraft",
        requestId: randomUUID(),
        prompt: "Preorder for the new jacket, ships in March, friendly tone",
        languages: ["en", "fr"],
        ...rest,
      },
      token,
    );
  const draft = (rest = {}, token) => {
    const requestId = rest.requestId ?? randomUUID();
    return {
      async expect(status) {
        const first = await start({ ...rest, requestId }, token).expect(status);
        return first.body?.pending ? outcome(requestId, token) : first;
      },
    };
  };
  return {
    app,
    d,
    v,
    work,
    env,
    admin,
    draft,
    start,
    outcome,
    calls,
    lines,
    features,
  };
}

test("a draft is requested with a minimal, tool-free request and stored for review only", async (t) => {
  const { d, draft, calls, lines } = fixture(t);
  const prompt = "Preorder for the new jacket, ships in March, friendly tone";
  const { body } = await draft({ prompt, ui: "fr" }).expect(200);
  assert.equal(body.ok, true);
  assert.equal(body.draft.state, "draft");
  assert.equal(body.draft.revision, 1);
  assert.deepEqual(body.draft.kit, reply());
  assert.deepEqual(body.draft.warnings, []);
  assert.equal(body.remaining, 9);

  // Exactly one request, to the Messages API, in the documented shape.
  assert.equal(calls.length, 1);
  const [{ url, init, body: sent }] = calls;
  assert.equal(url, ENDPOINT);
  assert.equal(init.method, "POST");
  assert.deepEqual(init.headers, {
    "content-type": "application/json",
    "x-api-key": "sk-test",
    "anthropic-version": API_VERSION,
    "anthropic-beta": FALLBACK_BETA,
  });
  assert.ok(init.signal instanceof AbortSignal);
  assert.deepEqual(Object.keys(sent).sort(), [
    "fallbacks",
    "max_tokens",
    "messages",
    "model",
    "output_config",
    "system",
  ]);
  assert.equal(sent.model, "claude-sonnet-5-6");
  assert.equal(sent.fallbacks, "default");
  // No tools: the model cannot call Shopify or anything else.
  assert.ok(!("tools" in sent) && !("mcp_servers" in sent));
  // Removed or rejected parameters on this model are never sent.
  for (const gone of ["temperature", "top_p", "top_k", "thinking"])
    assert.ok(!(gone in sent), gone);
  assert.deepEqual(sent.output_config, {
    effort: "low",
    format: { type: "json_schema", schema: outputSchema },
  });
  assert.equal(sent.messages.length, 1);
  assert.equal(sent.messages[0].role, "user");
  assert.ok(sent.messages[0].content.endsWith(prompt));
  assert.match(sent.messages[0].content, /English \(en\), French \(fr\)/);
  assert.match(sent.messages[0].content, /Write the summary in: French/);
  // Nothing identifying the shop or anyone in it leaves the process.
  assert.ok(!init.body.includes(shop) && !init.body.includes("myshopify"));
  assert.ok(!init.body.includes("owner@example.test"));

  // Stored sealed, and nowhere else: no template, offer or plan was touched.
  const row = d.one("select * from assist_drafts where shop=?", shop);
  assert.ok(!row.kit.includes("Reserve yours"));
  for (const table of ["mail_designs", "draft_history", "pending_plans"])
    assert.equal(d.one("select count(*) n from " + table).n, 0, table);
  assert.ok(!lines.some((line) => line.includes("jacket")));
});

test("the JSON schema sent to the model uses only supported keywords", () => {
  const allowed = new Set([
    "type",
    "properties",
    "required",
    "additionalProperties",
    "description",
    "enum",
    "items",
  ]);
  (function walk(node) {
    for (const key of Object.keys(node)) assert.ok(allowed.has(key), key);
    if (node.type === "object") {
      assert.equal(node.additionalProperties, false);
      assert.deepEqual(node.required, Object.keys(node.properties));
      Object.values(node.properties).forEach(walk);
    }
    if (node.items) walk(node.items);
  })(outputSchema);
  // A reply that follows the schema passes the stricter local validation.
  assert.ok(kitSchema.safeParse(reply()).success);
});

test("the model and fallback are configurable, with safe defaults", () => {
  const input = {
    prompt: "A preorder",
    languages: ["en"],
    ui: "en",
    today: "2026-01-01",
  };
  const base = { ANTHROPIC_API_KEY: "k" };
  assert.equal(buildRequest(base, input).body.model, DEFAULT_MODEL);
  assert.equal(
    buildRequest({ ...base, ASSIST_MODEL: "claude-opus-5-6" }, input).body
      .model,
    "claude-opus-5-6",
  );
  assert.equal(
    buildRequest({ ...base, ASSIST_MODEL: "gpt x\n" }, input).body.model,
    DEFAULT_MODEL,
  );
  const plain = buildRequest({ ...base, ASSIST_FALLBACKS: "0" }, input);
  assert.ok(!("fallbacks" in plain.body));
  assert.ok(!("anthropic-beta" in plain.headers));
  assert.equal(
    buildRequest({ ...base, ASSIST_EFFORT: "medium" }, input).body.output_config
      .effort,
    "medium",
  );
  assert.equal(
    buildRequest({ ...base, ASSIST_EFFORT: "max" }, input).body.output_config
      .effort,
    "low",
  );
  assert.throws(() => buildRequest(base, { ...input, languages: ["de"] }));
});

test("review, edit and confirm: nothing is confirmed without the merchant, at the revision they saw", async (t) => {
  const { d, admin, draft, calls } = fixture(t);
  const {
    body: { draft: first },
  } = await draft().expect(200);
  const edit = (rest) =>
    admin({ action: "assistEdit", id: first.id, revision: 1, ...rest });

  // Edit one section. The revision moves on.
  const edited = await edit({
    section: "storefront",
    locale: "fr",
    values: { preorderNote: "  Réservez-la.  ", alertNote: "", signupNote: "" },
  }).expect(200);
  assert.equal(edited.body.ok, true);
  assert.equal(edited.body.draft.revision, 2);
  assert.equal(edited.body.draft.kit.copy[1].preorderNote, "Réservez-la.");
  assert.equal(
    edited.body.draft.kit.copy[0].preorderNote,
    "Reserve yours today.",
  );

  // A stale revision neither edits nor confirms.
  const stale = await edit({
    section: "buttons",
    values: { buyLabel: "Preorder", notifyLabel: "" },
  }).expect(200);
  assert.equal(stale.body.reason, "conflict");
  assert.equal(stale.body.draft.revision, 2);
  const early = await admin({
    action: "assistConfirm",
    id: first.id,
    revision: 1,
  }).expect(200);
  assert.deepEqual([early.body.ok, early.body.reason], [false, "conflict"]);
  assert.equal(d.one("select state from assist_drafts").state, "draft");

  // Field limits are the limits of the real fields.
  const at = (revision, section, values, locale) =>
    admin({
      action: "assistEdit",
      id: first.id,
      revision,
      section,
      values,
      ...(locale ? { locale } : {}),
    });
  const notes = { alertNote: "", signupNote: "" };
  await at(
    2,
    "storefront",
    { ...notes, preorderNote: "x".repeat(161) },
    "en",
  ).expect(400);
  await at(
    2,
    "storefront",
    { ...notes, preorderNote: "<b>Hi</b>" },
    "en",
  ).expect(400);
  await at(
    2,
    "storefront",
    { ...notes, preorderNote: "See www.example.com" },
    "en",
  ).expect(400);
  await at(2, "buttons", { buyLabel: "x".repeat(49), notifyLabel: "" }).expect(
    400,
  );
  await at(2, "restock", { subject: "", intro: "", closing: "" }, "en").expect(
    400,
  );
  await at(
    2,
    "restock",
    { subject: "[stock]", intro: "", closing: "" },
    "en",
  ).expect(400);
  await at(2, "offer", { name: "x".repeat(121), shipDate: null }).expect(400);
  await at(2, "offer", { name: "Jacket", shipDate: null, extra: 1 }).expect(
    400,
  );
  const past = await at(2, "offer", {
    name: "Jacket",
    shipDate: "2020-01-01",
  }).expect(200);
  assert.equal(past.body.reason, "elapsed_date");
  const missing = await at(
    2,
    "storefront",
    { ...notes, preorderNote: "Hola" },
    "es",
  ).expect(200);
  assert.equal(missing.body.reason, "language");
  assert.equal(d.one("select revision from assist_drafts").revision, 2);

  // Confirm what was reviewed. Repeating it changes nothing.
  for (let turn = 0; turn < 2; turn++) {
    const { body } = await admin({
      action: "assistConfirm",
      id: first.id,
      revision: 2,
    }).expect(200);
    assert.equal(body.ok, true);
    assert.equal(body.draft.state, "confirmed");
    assert.equal(body.draft.revision, 2);
  }
  // Still nothing outside this feature's own table, and no second request.
  for (const table of ["mail_designs", "draft_history", "pending_plans"])
    assert.equal(d.one("select count(*) n from " + table).n, 0, table);
  assert.equal(calls.length, 1);

  // Editing confirmed wording returns it to draft until confirmed again.
  const reopened = await at(2, "buttons", {
    buyLabel: "Preorder",
    notifyLabel: "",
  }).expect(200);
  assert.equal(reopened.body.draft.state, "draft");
  assert.equal(reopened.body.draft.revision, 3);

  // A newer confirmation replaces the earlier confirmed kit.
  await admin({ action: "assistConfirm", id: first.id, revision: 3 }).expect(
    200,
  );
  const {
    body: { draft: second },
  } = await draft().expect(200);
  await admin({ action: "assistConfirm", id: second.id, revision: 1 }).expect(
    200,
  );
  assert.deepEqual(
    d.all("select id,state from assist_drafts").map((row) => ({ ...row })),
    [{ id: second.id, state: "confirmed" }],
  );

  // Discard removes it. Further use reports that it is gone.
  await admin({ action: "assistDiscard", id: second.id }).expect(200, {
    ok: true,
  });
  await admin({ action: "assistDiscard", id: second.id }).expect(200, {
    ok: true,
  });
  const gone = await admin({
    action: "assistConfirm",
    id: second.id,
    revision: 1,
  }).expect(200);
  assert.equal(gone.body.reason, "gone");
});

test("actions need a session that may edit, and never reach another shop's drafts", async (t) => {
  const { d, v, admin, draft, calls } = fixture(t);
  const id = randomUUID();
  const bodies = [
    {
      action: "assistDraft",
      requestId: randomUUID(),
      prompt: "A preorder for the jacket",
      languages: ["en"],
    },
    {
      action: "assistEdit",
      id,
      revision: 1,
      section: "buttons",
      values: { buyLabel: "", notifyLabel: "" },
    },
    { action: "assistConfirm", id, revision: 1 },
    { action: "assistDiscard", id },
    { action: "assistStatus", requestId: id },
  ];
  for (const body of bodies) {
    const anonymous = await admin(body, null);
    assert.equal(anonymous.status, 401, body.action);
    await admin(body, "viewer").expect(403, { error: "staff_access" });
  }
  assert.equal(calls.length, 0);
  assert.equal(d.one("select count(*) n from assist_usage").n, 0);

  // Staff who can edit (not the owner) may use it.
  assert.equal((await draft({}, "staff").expect(200)).body.ok, true);

  // A draft that belongs to another shop: its id is useless here, and a
  // shop named in the body is rejected outright.
  const foreign = randomUUID();
  d.run(
    `insert into assist_drafts(shop,id,request,state,kit,created,updated)
     values(?,?,?,'draft',?,?,?)`,
    other,
    foreign,
    randomUUID(),
    v.seal(other, { kit: reply(), warnings: [] }),
    Date.now(),
    Date.now(),
  );
  const reach = await admin({
    action: "assistConfirm",
    id: foreign,
    revision: 1,
  }).expect(200);
  assert.equal(reach.body.reason, "gone");
  await admin({ action: "assistDiscard", id: foreign }).expect(200);
  await admin({
    action: "assistConfirm",
    id: foreign,
    revision: 1,
    shop: other,
  }).expect(400);
  assert.equal(
    d.one("select state from assist_drafts where shop=?", other).state,
    "draft",
  );
});

test("the feature is inert with its flag off or unset", async (t) => {
  for (const flag of ["0", null]) {
    const { d, draft, admin, app, calls } = fixture(t, { flag });
    await draft().expect(400);
    await admin({
      action: "assistConfirm",
      id: randomUUID(),
      revision: 1,
    }).expect(400);
    assert.equal(calls.length, 0);
    // The tables exist all the same, so switching it on meets no gap.
    assert.equal(d.one("select count(*) n from assist_drafts").n, 0);
    assert.equal(d.one("select count(*) n from assist_usage").n, 0);
    const page = await request(app).get("/?shop=" + shop);
    assert.ok(!page.text.includes("assistPanel"));
  }
});

test("a retry with the same request id returns the stored draft without a second request", async (t) => {
  let fail = true;
  const { d, draft, calls } = fixture(t, {
    respond: () =>
      fail ? new Response("overloaded", { status: 529 }) : message(reply()),
  });
  const requestId = randomUUID();
  // The first attempt fails: nothing stored, the retry asks again.
  assert.equal((await draft({ requestId }).expect(200)).body.reason, "busy");
  assert.equal(d.one("select count(*) n from assist_drafts").n, 0);
  fail = false;
  const first = await draft({ requestId }).expect(200);
  assert.equal(first.body.ok, true);
  assert.equal(calls.length, 2);
  // The response was lost and the panel retries: same draft, no request,
  // nothing more counted against the limit.
  const again = await draft({
    requestId,
    prompt: "A different description",
  }).expect(200);
  assert.equal(again.body.replayed, true);
  assert.equal(again.body.draft.id, first.body.draft.id);
  assert.equal(calls.length, 2);
  assert.equal(d.one("select count(*) n from assist_drafts").n, 1);
  assert.equal(d.one("select count(*) n from assist_usage").n, 2);
  assert.deepEqual(
    d
      .all("select outcome from assist_usage order by rowid")
      .map((r) => r.outcome),
    ["busy", "drafted"],
  );
});

test("per-shop limits count every attempt and stop further requests", async (t) => {
  let ok = false;
  const { d, draft, calls } = fixture(t, {
    extra: { ASSIST_HOURLY_LIMIT: "2", ASSIST_DAILY_LIMIT: "3" },
    respond: () => (ok ? message(reply()) : new Response("", { status: 500 })),
  });
  // A failing provider still uses up the allowance.
  assert.equal((await draft().expect(200)).body.reason, "busy");
  ok = true;
  assert.equal((await draft().expect(200)).body.remaining, 0);
  const blocked = await draft().expect(200);
  assert.equal(blocked.body.reason, "rate_limited");
  assert.ok(blocked.body.retryAfter > 0 && blocked.body.retryAfter <= 3600);
  assert.equal(calls.length, 2);
  // The limit is per shop.
  assert.equal(
    d.one("select count(*) n from assist_usage where shop=?", other).n,
    0,
  );
  // An hour later the hourly window is clear, and the daily one applies.
  d.run("update assist_usage set at=at-?", 2 * 3600000);
  assert.equal((await draft().expect(200)).body.ok, true);
  const daily = await draft().expect(200);
  assert.equal(daily.body.reason, "rate_limited");
  assert.ok(daily.body.retryAfter > 3600);
  assert.equal(calls.length, 3);
  // Kept drafts are bounded too.
  d.run("delete from assist_usage");
  d.run("update assist_drafts set updated=updated-1000");
  assert.ok(d.one("select count(*) n from assist_drafts").n <= 5);
});

test("provider and model failures end gracefully, with no draft and nothing sensitive logged", async (t) => {
  const prompt = "Secret launch of the amber jacket";
  const cases = [
    [
      "busy",
      () => new Response('{"error":"echo ' + prompt + '"}', { status: 529 }),
    ],
    ["busy", () => new Response("", { status: 429 })],
    ["busy", () => new Response("", { status: 503 })],
    ["unavailable", () => new Response("", { status: 401 })],
    ["unavailable", () => new Response("", { status: 400 })],
    [
      "busy",
      () => {
        throw new DOMException("timed out", "TimeoutError");
      },
    ],
    ["refused", () => message("", "refusal")],
    ["invalid_output", () => message(reply(), "max_tokens")],
    ["invalid_output", () => message(reply(), "schema_enforcement_failed")],
    ["invalid_output", () => message("{not json")],
    ["invalid_output", () => new Response("<html>", { status: 200 })],
    [
      "invalid_output",
      () => Response.json({ stop_reason: "end_turn", content: [] }),
    ],
    // Valid JSON that does not fit the real fields is discarded whole.
    ["invalid_output", () => message(reply({ extra: true }))],
    [
      "invalid_output",
      () =>
        message(
          reply({ copy: [entry("en", "x".repeat(161)), entry("fr", "ok")] }),
        ),
    ],
    [
      "invalid_output",
      () =>
        message(reply({ copy: [entry("en", "Visit https://evil.example")] })),
    ],
    [
      "invalid_output",
      () =>
        message(
          reply({
            copy: [entry("en", "<script>alert(1)</script>"), entry("fr", "ok")],
          }),
        ),
    ],
    // A requested language is missing, or appears twice.
    ["invalid_output", () => message(reply({ copy: [entry("en", "ok")] }))],
    [
      "invalid_output",
      () =>
        message(
          reply({
            copy: [entry("en", "a"), entry("en", "b"), entry("fr", "c")],
          }),
        ),
    ],
    [
      "invalid_output",
      () =>
        message(
          reply({
            settings: {
              cartReminder: "always",
              acknowledge: true,
              choice: false,
              messageStyle: "plain",
            },
          }),
        ),
    ],
  ];
  for (const [reason, respond] of cases) {
    const { d, draft, lines } = fixture(t, { respond });
    const { body } = await draft({ prompt }).expect(200);
    assert.deepEqual([body.ok, body.reason], [false, reason]);
    assert.equal(d.one("select count(*) n from assist_drafts").n, 0);
    assert.equal(d.one("select outcome from assist_usage").outcome, reason);
    assert.ok(lines.some((line) => line.startsWith("assist draft failed")));
    assert.ok(!lines.some((line) => /amber|sk-test|echo/.test(line)));
  }
});

test("a reply is trimmed to the requested languages and an unusable ship date is dropped", async (t) => {
  const { draft } = fixture(t, {
    respond: () =>
      message(
        reply({
          offer: { name: "Jacket preorder", shipDate: "2020-03-31" },
          copy: [
            entry("es", "Hola"),
            entry("fr", "Bonjour"),
            entry("en", "Hello"),
          ],
        }),
      ),
  });
  const { body } = await draft({ languages: ["fr", "en"] }).expect(200);
  assert.deepEqual(
    body.draft.kit.copy.map((c) => c.locale),
    ["fr", "en"],
  );
  assert.equal(body.draft.kit.offer.shipDate, null);
  assert.deepEqual(body.draft.warnings, ["ship_date"]);
});

test("without a key, with buyer data, or with a malformed body, no request is made", async (t) => {
  const none = fixture(t, { key: null });
  assert.equal((await none.draft().expect(200)).body.reason, "unavailable");
  assert.equal(none.calls.length, 0);
  assert.equal(none.d.one("select count(*) n from assist_usage").n, 0);

  const { d, draft, admin, calls } = fixture(t);
  const personal = await draft({
    prompt: "Email jane.doe@example.com when the jacket ships",
  }).expect(200);
  assert.equal(personal.body.reason, "personal_data");
  for (const prompt of [
    "Text the buyer on +1 (415) 555-0123 when the jacket ships",
    "Call 0612345678 about the preorder for the blue mug",
    "Preorder for the mug, questions to 415.555.0123 please",
  ])
    assert.equal(
      (await draft({ prompt }).expect(200)).body.reason,
      "personal_data",
    );
  assert.equal(calls.length, 0);
  for (const bad of [
    { prompt: "short" },
    { prompt: "x".repeat(LIMITS.prompt + 1) },
    { prompt: "€".repeat(LIMITS.prompt) }, // within characters, over bytes
    { languages: [] },
    { languages: ["en", "en"] },
    { languages: ["de"] },
    { requestId: "1" },
    { ui: "de" },
    { shop: other },
    { model: "claude-opus-5-6" },
  ])
    await draft(bad).expect(400);
  // The shared 4 kB body limit applies before the action runs.
  const big = await admin({
    action: "assistDraft",
    requestId: randomUUID(),
    prompt: "x".repeat(5000),
    languages: ["en"],
  });
  assert.ok(big.status >= 400, "refused before the action runs");
  assert.equal(calls.length, 0);
  assert.equal(d.one("select count(*) n from assist_usage").n, 0);
  // The longest accepted description still fits the body limit.
  assert.equal(
    (await draft({ prompt: "é".repeat(LIMITS.promptBytes / 2) }).expect(200))
      .body.ok,
    true,
  );
});

test("retention and erasure run with the flag off", async (t) => {
  const { d, v, work, app } = fixture(t, { flag: "0" });
  const add = (state, age, target = shop) => {
    const id = randomUUID();
    d.run(
      `insert into assist_drafts(shop,id,request,state,kit,created,updated)
       values(?,?,?,?,?,?,?)`,
      target,
      id,
      randomUUID(),
      state,
      v.seal(target, { kit: reply(), warnings: [] }),
      Date.now() - age * day,
      Date.now() - age * day,
    );
    return id;
  };
  const keep = [add("draft", 6), add("confirmed", 179)];
  add("draft", 8);
  add("confirmed", 181);
  add("draft", 8, other);
  for (const age of [1, 3]) {
    d.run(
      "insert into assist_usage(shop,id,at,outcome) values(?,?,?,'drafted')",
      shop,
      randomUUID(),
      Date.now() - age * day,
    );
    d.run(
      "insert into assist_jobs(shop,request,attempt,state,reason,at) values(?,?,?,'failed','busy',?)",
      shop,
      randomUUID(),
      randomUUID(),
      Date.now() - age * day,
    );
  }
  await work();
  assert.equal(d.one("select count(*) n from assist_jobs").n, 1);
  assert.deepEqual(
    d
      .all("select id from assist_drafts where shop=?", shop)
      .map((r) => r.id)
      .sort(),
    [...keep].sort(),
  );
  assert.equal(
    d.one("select count(*) n from assist_drafts where shop=?", other).n,
    0,
  );
  assert.equal(d.one("select count(*) n from assist_usage").n, 1);

  // Uninstall removes everything this feature holds for the shop.
  await request(app)
    .post("/hooks")
    .set("X-Shopify-Shop-Domain", shop)
    .set("X-Shopify-Topic", "app/uninstalled")
    .set("X-Shopify-Event-Id", "event-1")
    .set("X-Shopify-Triggered-At", new Date().toISOString())
    .set("x-fixture", "signed")
    .send({})
    .expect(200);
  assert.equal(
    d.one("select count(*) n from assist_drafts where shop=?", shop).n,
    0,
  );
  assert.equal(
    d.one("select count(*) n from assist_usage where shop=?", shop).n,
    0,
  );
  assert.equal(
    d.one("select count(*) n from assist_jobs where shop=?", shop).n,
    0,
  );
});

// A provider that answers only when the test says so.
function slow() {
  const waiting = [];
  return {
    waiting,
    respond: () => new Promise((resolve) => waiting.push(resolve)),
    release: (value = message(reply())) => waiting.shift()(value),
  };
}
const within = (promise, ms) =>
  Promise.race([
    promise.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), ms)),
  ]);
const hook = (app, topic, event) =>
  request(app)
    .post("/hooks")
    .set("X-Shopify-Shop-Domain", shop)
    .set("X-Shopify-Topic", topic)
    .set("X-Shopify-Event-Id", event)
    .set("X-Shopify-Triggered-At", new Date().toISOString())
    .set("x-fixture", "signed")
    .send({});

test("a slow model never holds the per-shop lock: the worker, webhooks and other actions go on", async (t) => {
  const provider = slow();
  const { app, d, work, admin, start, outcome, calls } = fixture(t, {
    respond: provider.respond,
  });
  const requestId = randomUUID();
  // The action answers while the provider is still silent.
  const begun = start({ requestId }).then((r) => r);
  assert.ok(await within(begun, 1000), "assistDraft waited for the model");
  const first = (await begun).body;
  assert.deepEqual(first, { ok: true, pending: true, remaining: 9 });
  assert.equal(calls.length, 1);
  assert.equal(provider.waiting.length, 1);
  assert.equal(d.one("select outcome from assist_usage").outcome, "started");

  // Everything else that takes this shop's lock runs meanwhile: the worker
  // pass, a privacy webhook and another admin action.
  assert.ok(await within(work(), 1000), "the worker pass was stalled");
  assert.ok(
    await within(
      hook(app, "customers/redact", "event-redact").then((r) =>
        assert.equal(r.status, 200),
      ),
      1000,
    ),
    "the webhook was stalled",
  );
  const status = await admin({ action: "assistStatus", requestId }).expect(200);
  assert.deepEqual(status.body, { ok: true, pending: true });

  // A retry of the same request waits for the first. Another request for
  // the shop is turned away. Neither reaches the provider or the allowance.
  assert.deepEqual((await start({ requestId }).expect(200)).body, {
    ok: true,
    pending: true,
  });
  assert.equal((await start().expect(200)).body.reason, "busy");
  assert.equal(calls.length, 1);
  assert.equal(d.one("select count(*) n from assist_usage").n, 1);

  provider.release();
  const { body } = await outcome(requestId);
  assert.equal(body.ok, true);
  assert.equal(body.draft.state, "draft");
  assert.equal(body.remaining, 9);
  assert.equal(d.one("select outcome from assist_usage").outcome, "drafted");
  assert.equal(d.one("select count(*) n from assist_jobs").n, 0);
  // An unknown request id is not pending for ever.
  assert.equal(
    (await admin({ action: "assistStatus", requestId: randomUUID() })).body
      .reason,
    "gone",
  );
});

test("a failed attempt is reported by status and the same request id may try again", async (t) => {
  const provider = slow();
  const { d, start, outcome, calls } = fixture(t, {
    respond: provider.respond,
  });
  const requestId = randomUUID();
  await start({ requestId }).expect(200);
  provider.release(new Response("", { status: 529 }));
  assert.deepEqual((await outcome(requestId)).body, {
    ok: false,
    reason: "busy",
    remaining: 9,
  });
  assert.equal(d.one("select state from assist_jobs").state, "failed");
  await start({ requestId }).expect(200);
  provider.release();
  assert.equal((await outcome(requestId)).body.ok, true);
  assert.equal(calls.length, 2);
  assert.equal(d.one("select count(*) n from assist_usage").n, 2);
});

test("a reply that arrives after an uninstall, or after its attempt was given up, is dropped", async (t) => {
  const provider = slow();
  const { app, d, v, admin, start, outcome, calls } = fixture(t, {
    respond: provider.respond,
    extra: { ASSIST_TIMEOUT_MS: "1000" },
  });
  // The process lost a request (pending for longer than any request can
  // run): status reports a failure, and the id may be used again.
  const lost = randomUUID();
  await start({ requestId: lost }).expect(200);
  d.run("update assist_jobs set at=at-?", 31001);
  assert.deepEqual(
    (await admin({ action: "assistStatus", requestId: lost })).body,
    { ok: false, reason: "busy", remaining: 9 },
  );
  await start({ requestId: lost }).expect(200);
  assert.equal(calls.length, 2);
  // The abandoned first attempt answers late: nothing is stored for it.
  provider.release(
    message(reply({ offer: { name: "Late", shipDate: tomorrow() } })),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(d.one("select count(*) n from assist_drafts").n, 0);
  assert.equal(d.one("select state from assist_jobs").state, "pending");
  provider.release();
  assert.equal(
    (await outcome(lost)).body.draft.kit.offer.name,
    "Jacket preorder",
  );

  // Uninstall while a request is in flight, then reinstall: the reply
  // belongs to the erased installation and is not written to the new one.
  const requestId = randomUUID();
  await start({ requestId }).expect(200);
  await hook(app, "app/uninstalled", "event-gone").expect(200);
  assert.equal(d.one("select count(*) n from stores where shop=?", shop).n, 0);
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    v.seal(shop, {
      accessToken: "offline",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  provider.release();
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (const table of ["assist_drafts", "assist_jobs", "assist_usage"])
    assert.equal(
      d.one("select count(*) n from " + table + " where shop=?", shop).n,
      0,
      table,
    );
});

test("the panel drafts, shows the wording as text and confirms only on the merchant's click", async (t) => {
  const { admin, d } = fixture(t);
  // One sold-out product the merchant could preorder, and one in stock.
  for (const [id, stock] of [
    ["11", 0],
    ["12", 5],
  ]) {
    d.run(
      "insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group,product_gid) values(?,?,?,?,?,'DENY',0,1,0,?)",
      shop,
      id,
      "Jacket " + id,
      "https://example.test/" + id,
      stock,
      "gid://shopify/Product/9" + id,
    );
    d.run(
      "insert into catalog_meta(shop,id,sku,price,currency,template,handle) values(?,?,?,'19.95','CAD','product',?)",
      shop,
      id,
      "SKU-" + id,
      "jacket-" + id,
    );
  }
  const items = d
    .all("select * from items where shop=? order by id", shop)
    .map((item) => ({ ...item, sku: "SKU-" + item.id, draft: null }));
  const w = new JSDOM(
    `<!doctype html><html lang="en"><body><div id="cards"></div>${readFileSync(
      new URL("./panel.html", import.meta.url),
      "utf8",
    )}</body></html>`,
    { runScripts: "outside-only", url: "https://example.test/" },
  ).window;
  t.after(() => w.close());
  const doc = w.document;
  w.eval(doc.querySelector("script").textContent);
  const sent = [];
  const send = async (body) => {
    sent.push(body);
    const r = await admin(JSON.parse(JSON.stringify(body)));
    if (!r.ok) throw Error("failed");
    return r.body;
  };
  const view = {
    canEdit: true,
    available: true,
    remaining: 10,
    limits: LIMITS,
    draft: null,
    confirmed: null,
  };
  const data = {
    canEdit: true,
    billing: { allowed: true },
    items,
    preferences: { tour: { values: { language: "fr" } } },
  };
  let reloads = 0;
  const draw = (v = view, d = data) =>
    w.psFeatures.assist(doc.getElementById("cards"), v, d, send, async () => {
      reloads++;
    });
  const panel = doc.getElementById("assistPanel");
  const settle = async (done) => {
    for (let turn = 0; turn < 300 && !done(); turn++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(done(), doc.getElementById("assistStatus").textContent);
  };
  const button = (label) =>
    [...panel.querySelectorAll("button")].find((b) => b.textContent === label);

  // Hidden for staff who cannot edit, and on a failed load.
  draw({ canEdit: false });
  assert.ok(panel.hidden);
  draw({ failed: true });
  assert.ok(panel.hidden);
  draw(view, { canEdit: false });
  assert.ok(panel.hidden);

  // Localized, and safe to draw repeatedly.
  draw();
  draw();
  assert.ok(!panel.hidden);
  assert.equal(
    doc.getElementById("assistTitle").textContent,
    "Configurer avec l’IA",
  );
  assert.equal(doc.querySelectorAll("#assistLanguages input").length, 3);

  doc.getElementById("assistPrompt").value =
    "Précommande pour la veste, ton chaleureux";
  doc.querySelector('#assistLanguages input[value="fr"]').click();
  button("Rédiger avec l’IA").click();
  await settle(() => !doc.getElementById("assistReview").hidden);
  // The draft request returns at once and the panel polls for the result.
  assert.deepEqual(
    sent.map(({ action }) => action),
    ["assistDraft", "assistStatus"],
  );
  assert.equal(sent[1].requestId, sent[0].requestId);
  assert.deepEqual([...sent[0].languages], ["en", "fr"]);
  assert.equal(sent[0].ui, "fr");
  // Drafting alone confirms nothing, and offers no way to create an offer.
  assert.ok(!sent.some(({ action }) => action === "assistConfirm"));
  assert.equal(doc.getElementById("assistOffer"), null);
  assert.equal(button("Créer un brouillon d’offre"), undefined);
  const values = [
    ...panel.querySelectorAll("#assistReview input, #assistReview textarea"),
  ].map((input) => input.value);
  assert.ok(values.includes("Réservez la vôtre dès aujourd’hui."));
  assert.equal(
    panel.querySelectorAll("#assistReview script, #assistReview a").length,
    0,
  );

  button("Confirmer ce texte").click();
  await settle(
    () =>
      sent.some(({ action }) => action === "assistConfirm") &&
      button("Modifier à nouveau"),
  );
  assert.deepEqual([...Object.keys(sent.at(-1))].sort(), [
    "action",
    "id",
    "revision",
  ]);
  assert.equal(
    doc.getElementById("assistStatus").textContent,
    "Confirmé. Rien n’a été publié.",
  );
  // Confirmed wording is read-only until the merchant chooses to edit again.
  assert.ok(
    [...panel.querySelectorAll("#assistReview textarea")].every(
      (x) => x.disabled,
    ),
  );

  // After confirmation the merchant can turn the confirmed name and date
  // into an offer draft for a variant they pick. Only the sold-out product
  // is offered, and nothing is saved before the click.
  const variant = doc.getElementById("assistOfferVariant");
  assert.deepEqual(
    [...variant.options].map((o) => [o.value, o.textContent]),
    [["11", "Jacket 11 · SKU-11"]],
  );
  assert.equal(d.one("select count(*) n from draft_history").n, 0);
  // Compare first: the table shows what would change and nothing is saved.
  button("Comparer avec le brouillon actuel").click();
  await settle(() => button("Appliquer ces changements"));
  assert.equal(sent.at(-1).action, "assistPreview");
  assert.equal(d.one("select count(*) n from draft_history").n, 0);
  assert.deepEqual(
    [...panel.querySelectorAll(".assistDiff tbody tr")].map((row) =>
      [...row.children].map((cell) => cell.textContent),
    ),
    [
      ["Nom de l’offre", "Aucun brouillon", "Jacket preorder"],
      ["Date d’expédition estimée", "Aucun brouillon", reply().offer.shipDate],
    ],
  );
  const reviewed = sent.find(({ action }) => action === "assistConfirm");
  button("Appliquer ces changements").click();
  await settle(() => reloads === 1);
  assert.deepEqual(
    { ...sent.at(-1) },
    {
      action: "assistApply",
      target: "offer",
      id: reviewed.id,
      revision: reviewed.revision,
      item: "11",
      base: 0,
    },
  );
  assert.deepEqual(
    d.all("select id,revision,name,date from draft_history").map((r) => ({
      ...r,
    })),
    [
      {
        id: "11",
        revision: 1,
        name: "Jacket preorder",
        date: reply().offer.shipDate,
      },
    ],
  );
  assert.match(
    doc.getElementById("assistStatus").textContent,
    /^Brouillon d’offre enregistré\. Boutique inchangée/,
  );
  // A draft is local: no plan was created and nothing was published.
  assert.equal(d.one("select count(*) n from pending_plans").n, 0);
  // The undo is offered at once, and removes the draft this created.
  button("Annuler : rétablir le brouillon précédent").click();
  await settle(() => reloads === 2);
  assert.deepEqual(
    { ...sent.at(-1) },
    { action: "assistUndo", target: "offer", item: "11" },
  );
  assert.equal(
    d.one(
      "select name from draft_history where id='11' order by revision desc limit 1",
    ).name,
    "",
  );
  assert.equal(
    doc.getElementById("assistStatus").textContent,
    "Annulé. Les valeurs précédentes sont rétablies.",
  );
  assert.equal(button("Annuler : rétablir le brouillon précédent"), undefined);
  // Without a billing plan, a ship date or a candidate, there is no button.
  const confirmed = {
    ...view,
    confirmed: (
      await admin({ action: "assistStatus", requestId: sent[0].requestId })
    ).body.draft,
  };
  assert.equal(confirmed.confirmed.state, "confirmed");
  draw(confirmed, { ...data, billing: { allowed: false } });
  assert.equal(button("Comparer avec le brouillon actuel"), undefined);
  assert.ok(doc.getElementById("assistOffer").textContent.includes("Aucune"));
  draw(confirmed);
  assert.ok(button("Comparer avec le brouillon actuel"));

  // Every panel request body stays far below the 4 kB limit.
  for (const body of sent) assert.ok(JSON.stringify(body).length < 2000);

  // Unavailable: the compose controls go away and the reason is shown.
  w.psFeatures.assist(
    doc.getElementById("cards"),
    { ...view, available: false },
    { canEdit: true },
    send,
    async () => {},
  );
  assert.ok(doc.getElementById("assistCompose").hidden);
});

test("panel text exists in English, French and Spanish with the same keys", () => {
  const source = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const w = new JSDOM("<!doctype html><body></body>", {
    runScripts: "outside-only",
  }).window;
  const table = source.slice(
    source.indexOf("const text = {") + 13,
    source.indexOf("const codes ="),
  );
  const text = w.eval("(" + table.trim().replace(/;$/, "") + ")");
  const keys = (o) =>
    Object.entries(o)
      .flatMap(([k, v]) =>
        v && typeof v === "object" ? keys(v).map((x) => k + "." + x) : [k],
      )
      .sort();
  assert.deepEqual(Object.keys(text), ["en", "fr", "es"]);
  assert.deepEqual(keys(text.fr), keys(text.en));
  assert.deepEqual(keys(text.es), keys(text.en));
  w.close();
});

test("the model sees only the description: no catalog, buyer or shop data, and Shopify is never called", async (t) => {
  const f = fixture(t);
  let network = 0;
  globalThis.fetch = async () => {
    network++;
    throw Error("Unexpected network request");
  };
  // Catalog and buyer data the app holds for this shop.
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy) values(?,?,?,?,0,'DENY')`,
    shop,
    "42",
    "Secret Prototype Parka",
    "https://demo.test/products/parka",
  );
  const { notifications } = await import("../../alerts.js");
  const buyer = "waiting.buyer@example.test";
  assert.equal(
    notifications(f.d, f.v, f.env).subscribe(shop, "42", buyer).changes,
    1,
  );
  // Dates in a description are not mistaken for phone numbers.
  const prompt =
    "Preorder for the winter coat, ships 2027-03-15, restock 15/03/2027 - 20/03/2027";
  const { body } = await f
    .draft({ prompt, languages: ["en", "fr"] })
    .expect(200);
  assert.equal(body.ok, true);
  assert.equal(f.calls.length, 1);
  const sent = f.calls[0].init.body;
  for (const hidden of [
    "Parka",
    "demo.test",
    buyer,
    "example.test",
    shop,
    "offline",
    "online",
    f.env.DATA_KEY,
    f.env.SHOPIFY_API_SECRET + '"',
  ])
    assert.ok(!sent.includes(hidden), hidden);
  // The whole user turn is fixed text plus the description.
  assert.equal(
    f.calls[0].body.messages[0].content,
    [
      "Today's date: " + new Date().toISOString().slice(0, 10),
      "Languages to write: English (en), French (fr)",
      "Write the summary in: English",
      "",
      "The merchant's description:",
      prompt,
    ].join("\n"),
  );
  // Drafting, editing and confirming never reach Shopify or any other host.
  const draft = body.draft;
  await f
    .admin({
      action: "assistEdit",
      id: draft.id,
      revision: draft.revision,
      section: "buttons",
      values: { buyLabel: "Reserve", notifyLabel: "" },
    })
    .expect(200);
  await f
    .admin({
      action: "assistConfirm",
      id: draft.id,
      revision: draft.revision + 1,
    })
    .expect(200);
  assert.equal(network, 0);
  // The API key is sent in its header only: never logged, stored or shown.
  const shown = JSON.stringify([
    body,
    (
      await f
        .admin({ action: "assistStatus", requestId: randomUUID() })
        .expect(200)
    ).body,
  ]);
  const stored = JSON.stringify(
    ["assist_drafts", "assist_usage", "assist_jobs"].map((table) =>
      f.d.all("select * from " + table).map((row) => ({ ...row })),
    ),
  );
  for (const text of [shown, stored, f.lines.join("\n"), sent])
    assert.ok(!text.includes("sk-test"));
});

test("a reply that carries a phone number, a link or an over-long line is discarded whole", async (t) => {
  const bad = [
    entry("en", "Questions? Call 415 555 0123 today."),
    entry("en", "See www.example.test for details."),
    entry("en", "x".repeat(LIMITS.note + 1)),
    entry("en", "Write to help@example.test"),
    entry("en", "<b>Reserve</b> yours"),
  ];
  for (const first of bad) {
    const f = fixture(t, {
      respond: () => message(reply({ copy: [first, entry("fr", "Bonjour")] })),
    });
    const { body } = await f.draft().expect(200);
    assert.deepEqual(
      { ok: body.ok, reason: body.reason },
      { ok: false, reason: "invalid_output" },
    );
    assert.equal(f.d.one("select count(*) n from assist_drafts").n, 0);
  }
  // The same rule applies to what a merchant types while reviewing.
  const f = fixture(t);
  const { body } = await f.draft().expect(200);
  await f
    .admin({
      action: "assistEdit",
      id: body.draft.id,
      revision: body.draft.revision,
      section: "storefront",
      locale: "en",
      values: {
        preorderNote: "Call +1 415 555 0123",
        alertNote: "",
        signupNote: "",
      },
    })
    .expect(400);
});
