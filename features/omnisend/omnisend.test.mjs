import test from "node:test";
import assert from "node:assert/strict";
import { fixture, shop } from "../_marketing/fixture.mjs";

const apiKey = "5f2a9c0e7b1d4a66-ExampleExampleExample";
const host = "https://api.omnisend.com/api";
function omnisend(call) {
  if (call.method === "GET" && call.url === host + "/contacts?limit=1")
    return { status: 200, body: { contacts: [] } };
  if (call.method === "POST" && call.url === host + "/contacts")
    return { status: 201, body: { contactID: "c1" } };
  throw Error("Unexpected provider request");
}
async function connected(t, options) {
  const f = fixture(t, "omnisend", { respond: omnisend, ...options });
  await f
    .admin({ action: "omnisendConnect", apiKey })
    .expect(200, { ok: true });
  await f
    .admin({ action: "omnisendSave", listId: "restock waitlist" })
    .expect(200, { ok: true });
  return f;
}

test("omnisend connects as the owner only and keeps the key sealed", async (t) => {
  const f = fixture(t, "omnisend", { respond: omnisend });
  await f.admin({ action: "omnisendConnect", apiKey }, null).expect(401);
  await f.admin({ action: "omnisendConnect", apiKey }, "staff").expect(403);
  await f.admin({ action: "omnisendConnect", apiKey: "short" }).expect(400);
  assert.equal(f.calls.length, 0);
  await f
    .admin({ action: "omnisendConnect", apiKey })
    .expect(200, { ok: true });
  assert.deepEqual(
    {
      Authorization: f.calls[0].headers.Authorization,
      version: f.calls[0].headers["Omnisend-Version"],
    },
    { Authorization: "Omnisend-API-Key " + apiKey, version: "2026-03-15" },
  );
  const row = f.d.one("select * from omnisend_account");
  assert.ok(!JSON.stringify(row).includes(apiKey));
  assert.deepEqual(f.v.open(shop, row.secret), { apiKey });
  // Omnisend has tags, not lists: the owner types one.
  assert.deepEqual(
    (await f.admin({ action: "omnisendLists" }).expect(200)).body,
    { ok: true, lists: [], freeText: true },
  );
  await f.admin({ action: "omnisendSave", listId: "<script>" }).expect(400);
  await f
    .admin({ action: "omnisendSave", listId: "restock waitlist" })
    .expect(200, { ok: true });
  const view = (await f.load()).features.omnisend;
  assert.deepEqual(view.list, {
    id: "restock waitlist",
    name: "restock waitlist",
  });
  assert.ok(!JSON.stringify(view).includes(apiKey));

  const refused = fixture(t, "omnisend", { respond: () => ({ status: 403 }) });
  await refused
    .admin({ action: "omnisendConnect", apiKey })
    .expect(200, { ok: false, reason: "invalid_key" });
});

test("omnisend is inert with its flag off", async (t) => {
  const f = fixture(t, "omnisend", { flags: { FEATURE_OMNISEND: "0" } });
  await f.admin({ action: "omnisendConnect", apiKey }).expect(400);
  assert.equal((await f.load()).features, undefined);
  f.signup("yes@example.test", { consent: true });
  await f.work();
  assert.equal(f.calls.length, 0);
});

test("omnisend syncs a consenting signup once, with its consent state", async (t) => {
  const f = await connected(t);
  const at = Date.now() - 7000;
  f.signup("yes@example.test", { consent: at });
  f.signup("no@example.test");
  f.calls.length = 0;
  await f.work();
  await f.work();
  assert.equal(f.calls.length, 1);
  const when = new Date(at).toISOString();
  assert.deepEqual(f.calls[0].body, {
    tags: ["restock waitlist"],
    identifiers: [
      {
        type: "email",
        id: "yes@example.test",
        channels: { email: { status: "subscribed", statusChangedAt: when } },
        consent: { createdAt: when, source: "prestockit-restock_form" },
      },
    ],
  });
  assert.deepEqual((await f.load()).features.omnisend.queue, {
    held: 0,
    pending: 0,
    done: 1,
    failed: 0,
  });
  // No tag chosen: nothing is synced.
  await f
    .admin({ action: "omnisendSave", listId: null })
    .expect(200, { ok: true });
  f.signup("later@example.test", { consent: true });
  await f.work();
  assert.equal(f.calls.length, 1);
  assert.ok(!f.lines.some((line) => /example\.test/i.test(line)));
});

test("omnisend retries a throttled request after the wait it was given", async (t) => {
  const f = await connected(t);
  f.signup("yes@example.test", { consent: true });
  f.calls.length = 0;
  // Omnisend's documented 429: a problem body whose retryAfter is seconds.
  f.answer(() => ({
    status: 429,
    body: {
      type: "https://problems.omnisend.com/rate-limit-exceeded",
      title: "Rate limit exceeded",
      status: 429,
      retryAfter: 900,
    },
  }));
  await f.work();
  const row = f.d.one("select state,error,next_at from omnisend_outbox");
  assert.equal(row.state, "pending");
  assert.equal(row.error, "http_429");
  assert.ok(row.next_at >= Date.now() + 890000);
  assert.equal((await f.load()).features.omnisend.error, "http_429");
  await f.work();
  assert.equal(f.calls.length, 1);
  f.d.run("update omnisend_outbox set next_at=0");
  f.answer(omnisend);
  await f.work();
  assert.equal(f.d.one("select state from omnisend_outbox").state, "done");
  assert.equal((await f.load()).features.omnisend.error, null);
});

test("omnisend erases a redacted buyer and expires old rows", async (t) => {
  const f = await connected(t);
  f.d.run(
    `insert into omnisend_outbox(shop,kind,dedupe,recipient,payload,state,at,created,updated)
     values(?,'subscribe','old','r','sealed','failed',0,?,?)`,
    shop,
    Date.now() - 31 * 86400000,
    Date.now() - 31 * 86400000,
  );
  f.signup("yes@example.test", { consent: true });
  f.answer(() => ({ status: 500 }));
  // The first pass runs retention, then queues and tries the new signup.
  await f.work();
  assert.deepEqual(
    f.d.all("select kind,state from omnisend_outbox").map((r) => ({ ...r })),
    [{ kind: "subscribe", state: "pending" }],
  );
  await f
    .hook("customers/redact", {
      customer: { id: 1, email: "yes@example.test" },
      orders_to_redact: [],
    })
    .expect(200);
  assert.equal(f.d.one("select count(*) n from omnisend_outbox").n, 0);
});
