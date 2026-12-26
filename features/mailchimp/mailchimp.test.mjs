import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { fixture, shop } from "../_marketing/fixture.mjs";

const apiKey = "0123456789abcdef" + "0123456789abcdef-us21";
const host = "https://us21.api.mailchimp.com/3.0";
const lists = [
  { id: "a1b2c3d4e5", name: "Newsletter" },
  { id: "f6f6f6f6f6", name: "VIP" },
];
function mailchimp(call) {
  if (call.url === host + "/?fields=account_name")
    return { status: 200, body: { account_name: "Demo Store" } };
  if (call.url.startsWith(host + "/lists?"))
    return { status: 200, body: { lists } };
  const one = /\/lists\/([^/?]+)\?fields=id,name$/.exec(call.url);
  if (one) {
    const list = lists.find(({ id }) => id === one[1]);
    return list ? { status: 200, body: list } : { status: 404, body: {} };
  }
  if (call.method === "PUT") return { status: 200, body: { id: "member" } };
  throw Error("Unexpected provider request");
}
async function connected(t, options) {
  const f = fixture(t, "mailchimp", { respond: mailchimp, ...options });
  assert.deepEqual(
    (await f.admin({ action: "mailchimpConnect", apiKey }).expect(200)).body,
    { ok: true },
  );
  await f
    .admin({ action: "mailchimpSave", listId: "a1b2c3d4e5" })
    .expect(200, { ok: true });
  return f;
}
const member = (email) =>
  host +
  "/lists/a1b2c3d4e5/members/" +
  createHash("md5").update(email).digest("hex");

test("mailchimp connects with an owner key, stores it sealed and lists audiences", async (t) => {
  const f = fixture(t, "mailchimp", { respond: mailchimp });
  // Authorization comes from the session, never from the body.
  await f.admin({ action: "mailchimpConnect", apiKey }, null).expect(401);
  await f
    .admin({ action: "mailchimpConnect", apiKey }, "staff")
    .expect(403, { error: "staff_access" });
  await f.admin({ action: "mailchimpConnect", apiKey: "nope" }).expect(400);
  await f
    .admin({ action: "mailchimpConnect", apiKey, shop: "other.myshopify.com" })
    .expect(400);
  assert.equal(f.calls.length, 0);
  await f
    .admin({ action: "mailchimpLists" })
    .expect(200, { ok: false, reason: "not_connected" });

  await f.admin({ action: "mailchimpConnect", apiKey }).expect(200, {
    ok: true,
  });
  assert.equal(f.calls[0].url, host + "/?fields=account_name");
  assert.equal(
    f.calls[0].headers.Authorization,
    "Basic " + Buffer.from("prestockit:" + apiKey).toString("base64"),
  );
  const row = f.d.one("select * from mailchimp_account");
  assert.ok(!JSON.stringify(row).includes(apiKey));
  assert.deepEqual(f.v.open(shop, row.secret), { apiKey });

  assert.deepEqual(
    (await f.admin({ action: "mailchimpLists" }).expect(200)).body,
    { ok: true, lists, freeText: false },
  );
  await f
    .admin({ action: "mailchimpSave", listId: "zzzzzzzz" })
    .expect(200, { ok: false, reason: "list_missing" });
  // The stored name is the provider's, not the caller's.
  await f
    .admin({ action: "mailchimpSave", listId: "f6f6f6f6f6", name: "Mine" })
    .expect(400);
  await f
    .admin({ action: "mailchimpSave", listId: "f6f6f6f6f6", doubleOptIn: true })
    .expect(200, { ok: true });
  const view = (await f.load()).features.mailchimp;
  assert.deepEqual(
    {
      connected: view.connected,
      label: view.label,
      list: view.list,
      settings: view.settings,
      status: view.status,
      queue: view.queue,
      consentReady: view.consentReady,
    },
    {
      connected: true,
      label: "Demo Store",
      list: { id: "f6f6f6f6f6", name: "VIP" },
      settings: { doubleOptIn: true },
      status: "connected",
      queue: { held: 0, pending: 0, done: 0, failed: 0 },
      consentReady: false,
    },
  );
  assert.ok(!JSON.stringify(view).includes(apiKey));
  // Staff without the owner role learn only that a connection exists.
  const staff = (await f.admin({ action: "load" }, "staff").expect(200)).body;
  assert.deepEqual(staff.features.mailchimp, { owner: false, connected: true });
});

test("mailchimp rejects a key the provider refuses and reports an outage", async (t) => {
  const f = fixture(t, "mailchimp", { respond: () => ({ status: 401 }) });
  await f
    .admin({ action: "mailchimpConnect", apiKey })
    .expect(200, { ok: false, reason: "invalid_key" });
  f.answer(() => {
    throw Error("offline");
  });
  await f
    .admin({ action: "mailchimpConnect", apiKey })
    .expect(200, { ok: false, reason: "provider_unavailable" });
  assert.equal(f.d.one("select count(*) n from mailchimp_account").n, 0);
});

test("mailchimp is inert with its flag off", async (t) => {
  const f = fixture(t, "mailchimp", { flags: { FEATURE_MAILCHIMP: "0" } });
  await f.admin({ action: "mailchimpConnect", apiKey }).expect(400);
  assert.equal((await f.load()).features, undefined);
  assert.equal(f.calls.length, 0);
});

test("mailchimp syncs only consenting signups, once", async (t) => {
  const f = await connected(t);
  f.signup("no@example.test");
  const at = Date.now() - 5000;
  f.signup("Yes@Example.test", { consent: at });
  f.calls.length = 0;
  await f.work();
  assert.equal(f.calls.length, 1);
  assert.deepEqual(
    { url: f.calls[0].url, method: f.calls[0].method, body: f.calls[0].body },
    {
      url: member("yes@example.test"),
      method: "PUT",
      body: {
        email_address: "Yes@Example.test",
        status_if_new: "subscribed",
        timestamp_opt: new Date(at).toISOString(),
        tags: ["PreStockIt"],
      },
    },
  );
  // Done: the address is gone from the outbox, the marker stays.
  assert.deepEqual(
    { ...f.d.one("select kind,state,payload,attempts from mailchimp_outbox") },
    { kind: "subscribe", state: "done", payload: null, attempts: 1 },
  );
  // Later passes, including the hourly rescan, do not sync it again.
  f.d.run("update mailchimp_account set wrapped=0,cursor_created=0");
  await f.work();
  await f.work();
  assert.equal(f.calls.length, 1);
  // A withdrawn consent is not consent.
  f.signup("gone@example.test");
  f.consent("gone@example.test", Date.now(), "withdrawn");
  await f.work();
  assert.equal(f.calls.length, 1);
  // Nothing about a buyer reaches the logs.
  assert.ok(!f.lines.some((line) => /example\.test/i.test(line)));
  assert.ok(f.lines.some((line) => line.includes("personal_data_access")));
});

test("mailchimp double opt-in asks Mailchimp to confirm", async (t) => {
  const f = await connected(t);
  await f
    .admin({ action: "mailchimpSave", doubleOptIn: true })
    .expect(200, { ok: true });
  f.signup("yes@example.test", { consent: true });
  f.calls.length = 0;
  await f.work();
  assert.deepEqual(f.calls[0].body, {
    email_address: "yes@example.test",
    status_if_new: "pending",
    tags: ["PreStockIt"],
  });
});

test("mailchimp retries with backoff, shows the error and gives up visibly", async (t) => {
  const f = await connected(t);
  f.signup("yes@example.test", { consent: true });
  f.signup("two@example.test", { consent: true });
  f.calls.length = 0;
  f.answer(() => ({ status: 503 }));
  await f.work();
  // An outage stops the pass after one request.
  assert.equal(f.calls.length, 1);
  let rows = f.d.all(
    "select state,attempts,error,next_at from mailchimp_outbox order by seq",
  );
  assert.deepEqual(
    rows.map(({ state, attempts, error }) => ({ state, attempts, error })),
    [
      { state: "pending", attempts: 1, error: "http_503" },
      { state: "pending", attempts: 0, error: null },
    ],
  );
  assert.ok(rows[0].next_at > Date.now() + 60000);
  let view = (await f.load()).features.mailchimp;
  assert.equal(view.error, "http_503");
  assert.equal(view.status, "connected");
  // Not due yet: only the second row is tried on the next pass.
  await f.work();
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].url, member("two@example.test"));
  // Due again, and the provider has recovered.
  f.d.run("update mailchimp_outbox set next_at=0");
  f.answer(mailchimpOk);
  await f.work();
  assert.equal(f.calls.length, 4);
  assert.deepEqual(
    f.d.all("select state from mailchimp_outbox").map((r) => r.state),
    ["done", "done"],
  );
  view = (await f.load()).features.mailchimp;
  assert.equal(view.error, null);

  // A request the provider refuses outright fails at once and stays visible.
  f.signup("bad@example.test", { consent: true });
  f.answer(() => ({ status: 400, body: { detail: "bad@example.test" } }));
  f.d.run("update mailchimp_account set wrapped=0");
  await f.work();
  view = (await f.load()).features.mailchimp;
  assert.deepEqual(view.queue, { held: 0, pending: 0, done: 2, failed: 1 });
  assert.equal(view.error, "http_400");
  await f.work();
  assert.equal(f.calls.length, 5);
  // The owner retries, and only the owner.
  await f.admin({ action: "mailchimpRetry" }, "staff").expect(403);
  f.answer(mailchimpOk);
  await f
    .admin({ action: "mailchimpRetry" })
    .expect(200, { ok: true, retried: 1 });
  await f.work();
  assert.deepEqual((await f.load()).features.mailchimp.queue, {
    held: 0,
    pending: 0,
    done: 3,
    failed: 0,
  });

  // The retry budget is finite.
  f.signup("slow@example.test", { consent: true });
  f.answer(() => {
    throw Error("offline");
  });
  f.d.run("update mailchimp_account set wrapped=0");
  for (let pass = 0; pass < 9; pass++) {
    await f.work();
    f.d.run("update mailchimp_outbox set next_at=0 where state='pending'");
  }
  assert.deepEqual(
    {
      ...f.d.one(
        "select state,attempts,error from mailchimp_outbox order by seq desc",
      ),
    },
    { state: "failed", attempts: 8, error: "network" },
  );
  assert.ok(!f.lines.some((line) => /example\.test/i.test(line)));
});
const mailchimpOk = () => ({ status: 200, body: {} });

test("mailchimp pauses on a rejected key until the owner reconnects", async (t) => {
  const f = await connected(t);
  f.signup("yes@example.test", { consent: true });
  f.calls.length = 0;
  f.answer(() => ({ status: 401 }));
  await f.work();
  await f.work();
  await f.work();
  // One request, not one per pass, and the attempt is not spent.
  assert.equal(f.calls.length, 1);
  assert.deepEqual(
    { ...f.d.one("select state,attempts from mailchimp_outbox") },
    { state: "pending", attempts: 0 },
  );
  const view = (await f.load()).features.mailchimp;
  assert.equal(view.status, "error");
  assert.equal(view.error, "auth");
  // A new key clears the pause. The list must be chosen again, because the
  // key may belong to another account, and old queued work is dropped.
  f.answer(mailchimp);
  await f.admin({ action: "mailchimpConnect", apiKey }).expect(200, {
    ok: true,
  });
  const after = (await f.load()).features.mailchimp;
  assert.equal(after.status, "connected");
  assert.equal(after.list, null);
  assert.equal(after.queue.pending, 0);
  await f
    .admin({ action: "mailchimpSave", listId: "a1b2c3d4e5" })
    .expect(200, { ok: true });
  f.calls.length = 0;
  await f.work();
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].method, "PUT");
});

test("mailchimp recovers a request interrupted by a restart", async (t) => {
  const f = await connected(t);
  f.signup("yes@example.test", { consent: true });
  f.calls.length = 0;
  f.answer(() => ({ status: 503 }));
  await f.work();
  f.d.run(
    "update mailchimp_outbox set state='sending',next_at=0,updated=?",
    Date.now() - 60000,
  );
  f.answer(mailchimpOk);
  await f.work();
  // Too recent to be sure the first request is dead.
  assert.equal(f.calls.length, 1);
  f.d.run("update mailchimp_outbox set updated=?", Date.now() - 130000);
  await f.work();
  assert.equal(f.calls.length, 2);
  assert.equal(f.d.one("select state from mailchimp_outbox").state, "done");
});

test("mailchimp privacy hooks: redact, retention with the flag off, disconnect", async (t) => {
  const f = await connected(t);
  f.signup("yes@example.test", { consent: true });
  f.signup("other@example.test", { consent: true });
  f.answer(() => ({ status: 503 }));
  await f.work();
  assert.equal(f.d.one("select count(*) n from mailchimp_outbox").n, 2);
  await f
    .hook(
      "customers/redact",
      { customer: { id: 5, email: "YES@example.test" }, orders_to_redact: [] },
      { signed: false },
    )
    .expect(401);
  assert.equal(f.d.one("select count(*) n from mailchimp_outbox").n, 2);
  await f
    .hook("customers/redact", {
      customer: { id: 5, email: "YES@example.test" },
      orders_to_redact: [],
    })
    .expect(200);
  assert.deepEqual(
    f.d.all("select recipient from mailchimp_outbox").map((r) => r.recipient),
    [f.recipient("other@example.test")],
  );
  await f.admin({ action: "mailchimpDisconnect" }, "staff").expect(403);
  await f.admin({ action: "mailchimpDisconnect" }).expect(200, { ok: true });
  for (const table of ["mailchimp_outbox", "mailchimp_account"])
    assert.equal(f.d.one("select count(*) n from " + table).n, 0);

  // Retention and erasure still run after the feature is switched off.
  const off = fixture(t, "mailchimp", { flags: { FEATURE_MAILCHIMP: "0" } });
  const day = 86400000;
  off.d.run(
    "insert into mailchimp_account(shop,secret,connected) values(?,?,?)",
    shop,
    off.v.seal(shop, { apiKey }),
    Date.now(),
  );
  const put = (dedupe, state, age, recipient = "r") =>
    off.d.run(
      `insert into mailchimp_outbox(shop,kind,dedupe,recipient,payload,state,at,created,updated)
       values(?,'subscribe',?,?,?,?,0,?,?)`,
      shop,
      dedupe,
      recipient,
      state === "done" ? null : "sealed",
      state,
      Date.now() - age * day,
      Date.now() - age * day,
    );
  put("old-done", "done", 46);
  put("new-done", "done", 44);
  put("old-failed", "failed", 31);
  put("new-failed", "failed", 29);
  put("old-pending", "pending", 31);
  put("redact-me", "failed", 1, off.recipient("yes@example.test"));
  await off.work();
  assert.deepEqual(
    off.d
      .all("select dedupe from mailchimp_outbox order by dedupe")
      .map((r) => r.dedupe),
    ["new-done", "new-failed", "redact-me"],
  );
  await off
    .hook("customers/redact", {
      customer: { id: 5, email: "yes@example.test" },
      orders_to_redact: [],
    })
    .expect(200);
  assert.equal(
    off.d.one(
      "select count(*) n from mailchimp_outbox where dedupe='redact-me'",
    ).n,
    0,
  );
  assert.equal(off.calls.length, 0);
  // Uninstall removes the stored key and everything else.
  await off.hook("app/uninstalled", {}).expect(200);
  for (const table of ["mailchimp_outbox", "mailchimp_account"])
    assert.equal(off.d.one("select count(*) n from " + table).n, 0);
});
