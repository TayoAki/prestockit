import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { withdraw } from "../../mail.js";
import request from "supertest";
import { fixture, ownerEmail, shop } from "../_reporting/fixture.mjs";
import { checkRow } from "./index.js";

const day = 86400000;
const iso = (ms) => new Date(ms).toISOString();
function seeded(t, options) {
  const f = fixture(t, ["waitlist-import"], options);
  f.item("101", "Blue mug");
  f.item("102", "Amber lamp");
  f.item("103", "Chair", 4);
  f.begin = async (rows = 10) =>
    (
      await f
        .admin("waitlistImportBegin", "owner", {
          origin: "standard_csv",
          rows,
          attest: true,
        })
        .expect(200)
    ).body.batch;
  f.send = async (batch, rows) =>
    (
      await f.admin("waitlistImportRows", "owner", { batch, rows }).expect(200)
    ).body.results.map((r) => r.outcome);
  return f;
}
const row = (line, email, rest = {}) => ({
  line,
  email,
  variant: "101",
  optIn: true,
  optInAt: iso(Date.now() - 3 * day),
  source: "restock_form",
  ...rest,
});

test("rows are enrolled with consent provenance and keep their original opt-in time", async (t) => {
  const f = seeded(t, { extra: { MAIL_TEMPLATES: "1" } });
  const batch = await f.begin(3);
  const at = Date.now() - 3 * day;
  const outcomes = await f.send(batch, [
    row(2, " Ann@Example.test ", {
      optInAt: iso(at),
      source: "Klaviyo Back-In-Stock",
      locale: "fr-CA",
      quantity: 2,
      status: "Waiting",
    }),
    row(3, "bob@example.test", {
      variant: "gid://shopify/ProductVariant/102",
      optInAt: iso(at).replace("Z", "+00:00"),
    }),
  ]);
  assert.deepEqual(outcomes, ["imported", "imported"]);
  const stored = f.d.all(
    `select a.id,a.email,a.recipient,a.created,a.sent,p.source,p.opted_in_at,p.batch,p.line,
      q.units,l.locale from alerts a join waitlist_import_provenance p using(code)
     left join alert_quantities q using(code) left join mail_languages l using(code)
     order by p.line`,
  );
  assert.equal(stored.length, 2);
  assert.deepEqual(
    stored.map((r) => [r.id, r.source, r.opted_in_at, r.batch, r.line]),
    [
      ["101", "klaviyo_back_in_stock", at, batch, 2],
      ["102", "restock_form", at, batch, 3],
    ],
  );
  // The request's age is the buyer's own opt-in, so it expires on schedule.
  assert.equal(stored[0].created, at);
  assert.equal(stored[0].units, 2);
  assert.equal(stored[0].locale, "fr");
  // The address is sealed at rest and matched by the built-in keyed hash.
  assert.equal(f.v.open(shop, stored[0].email), "Ann@Example.test");
  assert.equal(stored[0].recipient, f.digest("ann@example.test"));
  assert.ok(!stored[0].email.includes("Ann"));
  const summary = (
    await f.admin("waitlistImportFinish", "owner", { batch }).expect(200)
  ).body;
  assert.equal(summary.imported, 2);
  assert.equal(summary.rejected, 0);
  assert.ok(summary.finished);
  // A finished batch takes no more rows.
  await f
    .admin("waitlistImportRows", "owner", {
      batch,
      rows: [row(4, "late@example.test")],
    })
    .expect(409, { error: "batch_closed" });
  assert.ok(!f.lines.some((l) => l.includes("@example.test")));
});

test("rejects carry a reason: consent, source, status, catalog, duplicates", async (t) => {
  const f = seeded(t);
  f.alert("102", "known@example.test");
  f.alert("102", "notified@example.test", { sent: Date.now() - day });
  f.d.run(
    "insert into alert_preferences(shop,id,enabled,revision) values(?,?,0,1)",
    shop,
    "102",
  );
  const batch = await f.begin(30);
  const cases = [
    [row(2, "not-an-email"), "email"],
    [row(3, "a@example.test", { variant: "sku-7" }), "variant"],
    [row(4, "a@example.test", { variant: "999" }), "variant_unknown"],
    [row(5, "a@example.test", { variant: "103" }), "in_stock"],
    [row(6, "a@example.test", { variant: "102" }), "waitlist_off"],
    [row(7, "a@example.test", { optIn: false }), "no_consent"],
    [row(8, "a@example.test", { optInAt: "2026-12-01 10:00" }), "consent_time"],
    [
      row(9, "a@example.test", { optInAt: "2026-12-01T10:00:00" }),
      "consent_time",
    ],
    [
      row(10, "a@example.test", { optInAt: iso(Date.now() + day) }),
      "consent_time",
    ],
    [
      row(11, "a@example.test", { optInAt: iso(Date.now() - 91 * day) }),
      "consent_expired",
    ],
    [row(12, "a@example.test", { source: "newsletter" }), "source"],
    [row(13, "a@example.test", { status: "Unsubscribed" }), "withdrawn"],
    [row(14, "a@example.test", { status: "withdrawn" }), "withdrawn"],
    [row(15, "a@example.test", { status: "notified" }), "not_waiting"],
    [row(16, "a@example.test", { quantity: 11 }), "quantity"],
    [row(17, "a@example.test"), "imported"],
    [row(18, "A@example.test "), "duplicate_in_file"],
  ];
  const outcomes = [];
  for (let i = 0; i < cases.length; i += 6)
    outcomes.push(
      ...(await f.send(
        batch,
        cases.slice(i, i + 6).map(([r]) => r),
      )),
    );
  assert.deepEqual(
    outcomes,
    cases.map(([, outcome]) => outcome),
  );
  f.d.run("delete from alert_preferences where shop=?", shop);
  assert.deepEqual(
    await f.send(batch, [
      row(19, "known@example.test", { variant: "102" }),
      row(20, "notified@example.test", { variant: "102" }),
    ]),
    ["already_registered", "already_notified"],
  );
  // The existing request is untouched: no new code, no provenance.
  assert.equal(
    f.d.one("select count(*) n from waitlist_import_provenance").n,
    1,
  );
  const status = (
    await f.admin("waitlistImportStatus", "owner", { batch }).expect(200)
  ).body;
  assert.equal(status.imported, 1);
  assert.equal(status.rejected, 18);
  assert.equal(status.reasons.consent_time, 3);
  assert.deepEqual(status.rejects[0], { line: 2, reason: "email" });
  assert.equal(status.rejects.length, 18);
  const paged = (
    await f
      .admin("waitlistImportStatus", "owner", { batch, after: 19 })
      .expect(200)
  ).body;
  assert.deepEqual(paged.rejects, [{ line: 20, reason: "already_notified" }]);
  // Rejected rows leave no address behind, sealed or not.
  assert.equal(f.d.one("select count(*) n from alerts").n, 3);
  assert.equal(f.d.one("select count(*) n from waitlist_import_seen").n, 1);
});

test("a repeated chunk reports the first outcome and enrols nobody twice", async (t) => {
  const f = seeded(t);
  const batch = await f.begin(2);
  const chunk = [row(2, "ann@example.test"), row(3, "bob@example.test")];
  assert.deepEqual(await f.send(batch, chunk), ["imported", "imported"]);
  const codes = f.d.all("select code from alerts order by code");
  assert.deepEqual(await f.send(batch, chunk), ["imported", "imported"]);
  assert.deepEqual(f.d.all("select code from alerts order by code"), codes);
  // The same line number with other content is flagged, never applied.
  assert.deepEqual(await f.send(batch, [row(3, "eve@example.test")]), [
    "line_reused",
  ]);
  // No more rows than the batch declared.
  assert.deepEqual(await f.send(batch, [row(4, "cy@example.test")]), [
    "batch_full",
  ]);
  assert.equal(f.d.one("select count(*) n from alerts").n, 2);
  // Another batch with the same file: everyone is already registered.
  const second = await f.begin(2);
  assert.deepEqual(await f.send(second, chunk), [
    "already_registered",
    "already_registered",
  ]);
});

test("a withdrawn or completed request is not enrolled again by the same opt-in", async (t) => {
  const f = seeded(t);
  const first = await f.begin(3);
  const at = Date.now() - 3 * day;
  const original = [
    row(2, "ann@example.test", { optInAt: iso(at) }),
    row(3, "bob@example.test", { optInAt: iso(at) }),
    row(4, "cy@example.test", { optInAt: iso(at) }),
  ];
  assert.deepEqual(await f.send(first, original), [
    "imported",
    "imported",
    "imported",
  ]);
  const code = (email) =>
    f.d.one("select code from alerts where recipient=?", f.digest(email)).code;
  // Ann withdraws through the link in her email (the built-in path).
  withdraw(f.d, code("ann@example.test"));
  // Bob is notified and his closed request later expires.
  f.d.run(
    "update alerts set sent=?,email='' where code=?",
    Date.now(),
    code("bob@example.test"),
  );
  f.d.run("delete from alerts where code=?", code("bob@example.test"));
  assert.equal(
    f.d.one("select count(*) n from waitlist_import_provenance").n,
    1,
  );
  const second = await f.begin(5);
  assert.deepEqual(await f.send(second, original), [
    "already_imported",
    "already_imported",
    "already_registered",
  ]);
  // An opt-in dated before the withdrawal does not outrank it either.
  assert.deepEqual(
    await f.send(second, [
      row(5, "ann@example.test", { optInAt: iso(Date.now() - 60000) }),
    ]),
    ["already_imported"],
  );
  assert.equal(f.d.one("select count(*) n from alerts").n, 1);
  // Consent given after the removal is a new request with its own record.
  f.d.run(
    "update waitlist_import_seen set gone_at=? where recipient=?",
    Date.now() - 2 * day,
    f.digest("ann@example.test"),
  );
  assert.deepEqual(
    await f.send(second, [
      row(6, "ann@example.test", { optInAt: iso(Date.now() - day) }),
    ]),
    ["imported"],
  );
  assert.equal(
    f.d.one(
      "select line from waitlist_import_provenance where code=?",
      code("ann@example.test"),
    ).line,
    6,
  );
});

test("a storefront signup that was withdrawn is not enrolled again by an older opt-in", async (t) => {
  const f = seeded(t);
  // The buyer signs up on the storefront (the built-in path, no import).
  const signup = await request(f.app)
    .post("/proxy/subscribe?shop=" + shop + "&signature=good")
    .send({ id: "101", email: ownerEmail, version: 2 });
  assert.equal(signup.status, 202);
  const { code, created } = f.d.one("select code,created from alerts");
  assert.equal(f.d.one("select count(*) n from waitlist_import_seen").n, 0);
  // ...and withdraws through the link in the confirmation email.
  withdraw(f.d, code);
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
  // Only the keyed hash is remembered, with no batch.
  assert.deepEqual(
    { ...f.d.one("select * from waitlist_import_seen") },
    {
      shop,
      id: "101",
      recipient: f.digest(ownerEmail),
      opted_in_at: created,
      batch: "",
      imported_at: f.d.one("select gone_at from waitlist_import_seen").gone_at,
      gone_at: f.d.one("select gone_at from waitlist_import_seen").gone_at,
    },
  );
  const batch = await f.begin(4);
  assert.deepEqual(
    await f.send(batch, [
      // The older opt-in from the previous app, still inside 90 days.
      row(2, ownerEmail, { optInAt: iso(Date.now() - 20 * day) }),
      // Another variant was never withdrawn.
      row(3, ownerEmail, { variant: "102" }),
    ]),
    ["already_imported", "imported"],
  );
  assert.deepEqual(
    f.d.all("select id from alerts").map((r) => r.id),
    ["102"],
  );
  // Consent given after the withdrawal enrols again.
  f.d.run(
    "update waitlist_import_seen set opted_in_at=?,gone_at=? where id='101'",
    Date.now() - 3 * day,
    Date.now() - 2 * day,
  );
  assert.deepEqual(
    await f.send(batch, [
      row(4, ownerEmail, { optInAt: iso(Date.now() - day) }),
    ]),
    ["imported"],
  );
});

test("with the flag off a deleted alert leaves no record of the buyer behind", async (t) => {
  const f = seeded(t, { flags: { FEATURE_WAITLIST_IMPORT: "0" } });
  const now = Date.now();
  const code = f.alert("101", "sent@example.test", {
    created: now - 5 * day,
    sent: now - day,
  });
  const other = f.alert("102", "ann@example.test", { created: now - 5 * day });
  // The buyer's own removal link, and a plain deletion (owner, expiry).
  withdraw(f.d, code);
  f.d.run("delete from alerts where code=?", other);
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
  assert.equal(f.d.one("select count(*) n from waitlist_import_seen").n, 0);
  // A row an import wrote while the flag was on is still marked gone, so a
  // later import does not enrol that buyer again.
  const kept = f.alert("101", "bob@example.test", { created: now - 2 * day });
  f.d.run(
    "insert into waitlist_import_seen(shop,id,recipient,opted_in_at,batch,imported_at) values(?,?,?,?,?,?)",
    shop,
    "101",
    f.digest("bob@example.test"),
    now - 2 * day,
    "b1",
    now - day,
  );
  withdraw(f.d, kept);
  const rows = f.d.all("select recipient,gone_at from waitlist_import_seen");
  assert.equal(rows.length, 1);
  // The trigger stamps whole seconds.
  assert.ok(rows[0].gone_at > now - 1000);
});

test("a removed request is remembered only while its opt-in could still be imported, and erased with the buyer", async (t) => {
  const f = seeded(t);
  const now = Date.now();
  // Expired request: an opt-in this old is refused anyway, so no memory.
  const old = f.alert("101", "old@example.test", { created: now - 91 * day });
  // A notified buyer who then uses the removal link has withdrawn too.
  const sent = f.alert("101", "sent@example.test", {
    created: now - 5 * day,
    sent: now - day,
  });
  f.alert("102", "ann@example.test", { created: now - 5 * day });
  f.d.run("delete from alerts where code=?", old);
  withdraw(f.d, sent);
  const seen = () =>
    f.d
      .all("select recipient from waitlist_import_seen order by recipient")
      .map((r) => r.recipient);
  assert.deepEqual(seen(), [f.digest("sent@example.test")]);
  // customers/redact removes the request, and the hook the memory of it.
  await f
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 7, email: "ann@example.test" },
      orders_to_redact: [],
    })
    .expect(200);
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
  assert.deepEqual(seen(), [f.digest("sent@example.test")]);
  // Retention: the memory goes 90 days after the removal.
  f.d.run("update waitlist_import_seen set gone_at=?", now - 91 * day);
  await f.work();
  assert.deepEqual(seen(), []);
  // Uninstall with a pending request: nothing is written for the purged shop.
  f.alert("101", "bob@example.test");
  await f.hook("app/uninstalled", {}).expect(200);
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
  assert.equal(f.d.one("select count(*) n from waitlist_import_seen").n, 0);
});

test("a new storefront signup replaces the imported consent record", async (t) => {
  const f = seeded(t);
  const batch = await f.begin(1);
  await f.send(batch, [row(2, "ann@example.test")]);
  const before = f.d.one("select code from alerts").code;
  // What alerts.js does when a buyer signs up again over a closed request.
  f.d.run("update alerts set code='v2-renewed' where code=?", before);
  assert.equal(
    f.d.one("select count(*) n from waitlist_import_provenance").n,
    0,
  );
  assert.equal(f.d.one("select count(*) n from alerts").n, 1);
});

test("a suppressed address is not enrolled", async (t) => {
  const f = seeded(t);
  const code = f.alert("102", "bounce@example.test", {
    sent: Date.now() - day,
  });
  f.d.run(
    `insert into mail_jobs(shop,job,kind,alert_code,state,started,updated)
     values(?,?,'restock',?,'bounced',?,?)`,
    shop,
    "job-1",
    code,
    Date.now(),
    Date.now(),
  );
  const batch = await f.begin(1);
  assert.deepEqual(await f.send(batch, [row(2, "bounce@example.test")]), [
    "suppressed",
  ]);
});

test("only the verified owner can import, and every body is validated", async (t) => {
  const f = seeded(t);
  const batch = await f.begin(5);
  const body = { batch, rows: [row(2, "ann@example.test")] };
  await f.admin("waitlistImportRows", null, body).expect(401);
  await f.admin("waitlistImportRows", "forged", body).expect(401);
  for (const token of ["staff", "viewer"]) {
    for (const [action, rest] of [
      ["waitlistImportBegin", { origin: "klaviyo", rows: 1, attest: true }],
      ["waitlistImportRows", body],
      ["waitlistImportFinish", { batch }],
      ["waitlistImportStatus", { batch }],
    ]) {
      const refused = await f.admin(action, token, rest).expect(403);
      assert.deepEqual(refused.body, { error: "staff_access" });
    }
  }
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
  // The attestation is required, and the shop never comes from the body.
  await f
    .admin("waitlistImportBegin", "owner", { origin: "klaviyo", rows: 1 })
    .expect(400);
  await f
    .admin("waitlistImportBegin", "owner", {
      origin: "klaviyo",
      rows: 5001,
      attest: true,
    })
    .expect(400);
  await f
    .admin("waitlistImportRows", "owner", { ...body, shop: "x.myshopify.com" })
    .expect(400);
  await f
    .admin("waitlistImportRows", "owner", {
      batch,
      rows: [{ ...row(2, "a@example.test"), optIn: "yes" }],
    })
    .expect(400);
  await f.admin("waitlistImportRows", "owner", { batch, rows: [] }).expect(400);
  await f
    .admin("waitlistImportRows", "owner", {
      batch: "11111111-1111-4111-8111-111111111111",
      rows: body.rows,
    })
    .expect(404, { error: "batch_unknown" });
  // A batch older than a day is closed to new rows.
  f.d.run("update waitlist_import_batches set created=?", Date.now() - 2 * day);
  await f
    .admin("waitlistImportRows", "owner", body)
    .expect(409, { error: "batch_expired" });
  const load = await f.admin("load", "staff").expect(200);
  assert.deepEqual(load.body.features["waitlist-import"], { owner: false });
});

test("waitlist import is inert with its flag off, but its privacy hooks still run", async (t) => {
  const on = seeded(t);
  const batch = await on.begin(2);
  await on.send(batch, [
    row(2, "ann@example.test"),
    row(3, "bob@example.test"),
  ]);
  const f = seeded(t, { flags: { FEATURE_WAITLIST_IMPORT: "0" } });
  await f
    .admin("waitlistImportBegin", "owner", {
      origin: "klaviyo",
      rows: 1,
      attest: true,
    })
    .expect(400);
  assert.equal((await f.admin("load").expect(200)).body.features, undefined);
  // Data written while the flag was on: seed it directly, flag off.
  const now = Date.now();
  const code = f.alert("101", "ann@example.test");
  f.alert("101", "bob@example.test");
  f.d.run(
    "insert into waitlist_import_batches(shop,batch,created,origin,declared) values(?,?,?,?,?)",
    shop,
    "old",
    now - 31 * day,
    "klaviyo",
    1,
  );
  f.d.run(
    "insert into waitlist_import_rows(shop,batch,line,outcome,row_tag) values(?,?,?,?,?)",
    shop,
    "old",
    2,
    "imported",
    "x",
  );
  f.d.run(
    "insert into waitlist_import_provenance(shop,code,source,opted_in_at,batch,line,imported_at) values(?,?,?,?,?,?,?)",
    shop,
    code,
    "restock_form",
    now,
    "old",
    2,
    now,
  );
  for (const [email, gone] of [
    ["ann@example.test", null],
    ["bob@example.test", null],
    ["stale@example.test", now - 91 * day],
    ["recent@example.test", now - 5 * day],
  ])
    f.d.run(
      "insert into waitlist_import_seen(shop,id,recipient,opted_in_at,batch,imported_at,gone_at) values(?,?,?,?,?,?,?)",
      shop,
      "101",
      f.digest(email),
      now - 95 * day,
      "old",
      now - 95 * day,
      gone,
    );
  // customers/redact: the built-in erasure removes the request (and the
  // provenance with it), the hook removes the remembered opt-in.
  await f
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 7, email: "Ann@example.test" },
      orders_to_redact: [],
    })
    .expect(200);
  assert.equal(
    f.d.one("select count(*) n from waitlist_import_provenance").n,
    0,
  );
  assert.deepEqual(
    f.d
      .all("select recipient from waitlist_import_seen order by recipient")
      .map((r) => r.recipient),
    ["bob@example.test", "stale@example.test", "recent@example.test"]
      .map(f.digest)
      .sort(),
  );
  // Retention: old batches and stale memories go, live ones stay.
  await f.work();
  assert.equal(f.d.one("select count(*) n from waitlist_import_batches").n, 0);
  assert.equal(f.d.one("select count(*) n from waitlist_import_rows").n, 0);
  assert.deepEqual(
    f.d
      .all("select recipient from waitlist_import_seen order by recipient")
      .map((r) => r.recipient),
    ["bob@example.test", "recent@example.test"].map(f.digest).sort(),
  );
  // Uninstall: everything cascades with the store row.
  await f.hook("app/uninstalled", {}).expect(200);
  for (const table of [
    "waitlist_import_batches",
    "waitlist_import_rows",
    "waitlist_import_provenance",
    "waitlist_import_seen",
  ])
    assert.equal(f.d.one("select count(*) n from " + table).n, 0, table);
});

test("checkRow accepts every listed source and both variant forms", () => {
  const now = Date.now();
  for (const source of [
    "restock_form",
    "product_page",
    "back_in_stock_form",
    "notify_me_form",
    "klaviyo_back_in_stock",
  ])
    assert.equal(
      checkRow(row(2, "a@example.test", { source }), now).source,
      source,
    );
  assert.equal(
    checkRow(
      row(2, "a@example.test", {
        variant: "gid://shopify/ProductVariant/42",
      }),
      now,
    ).id,
    "42",
  );
});

test("the panel parses a CSV and keeps every chunk under the 4 kB body limit", () => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const w = new JSDOM(html, { runScripts: "dangerously" }).window;
  const lines = [
    "Email,Variant ID,Restock Opt In,Restock Opt In At,Restock Source,Status,Quantity",
  ];
  for (let n = 0; n < 120; n++)
    lines.push(
      `"buyer${n}@example.test",101,yes,2026-12-01T10:00:00Z,"restock_form",waiting,${n % 3 ? "" : 2}`,
    );
  lines.push('"quoted, ""name""@example.test",101,no,,restock_form,,');
  const rows = w.psWaitlistImportRows("\uFEFF" + lines.join("\r\n") + "\r\n");
  assert.equal(rows.length, 121);
  assert.equal(rows[0].line, 2);
  assert.equal(rows[0].quantity, 2);
  assert.equal(rows[1].quantity, undefined);
  assert.equal(rows[120].email, 'quoted, "name"@example.test');
  assert.equal(rows[120].optIn, false);
  const chunks = w.psWaitlistImportChunks(rows);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.flat().length, 121);
  for (const chunk of chunks) {
    assert.ok(chunk.length <= 50);
    const body = JSON.stringify({
      action: "waitlistImportRows",
      batch: "11111111-1111-4111-8111-111111111111",
      rows: chunk,
    });
    assert.ok(Buffer.byteLength(body) < 4096, String(body.length));
  }
  assert.equal(w.psWaitlistImportRows("email,variant_id\na@b.test,1\n"), null);
  assert.equal(w.psWaitlistImportRows('email\n"broken'), null);
  w.close();
});

test("with double opt-in on, an import enrols nobody and marks no consent: the buyer confirms first", async (t) => {
  const f = fixture(t, ["waitlist-import", "signup"]);
  f.item("101", "Blue mug");
  f.item("102", "Amber lamp");
  const begin = async (rows) =>
    (
      await f
        .admin("waitlistImportBegin", "owner", {
          origin: "standard_csv",
          rows,
          attest: true,
        })
        .expect(200)
    ).body.batch;
  const send = async (batch, rows) =>
    (
      await f.admin("waitlistImportRows", "owner", { batch, rows }).expect(200)
    ).body.results.map((r) => r.outcome);
  const count = (table) => f.d.one(`select count(*) n from ${table}`).n;
  // The default rule is "EU buyers". A file names no country, so it confirms.
  const batch = await begin(3);
  assert.deepEqual(
    await send(batch, [
      row(2, ownerEmail),
      row(3, ownerEmail, { variant: "102" }),
      row(4, ownerEmail, { status: "unsubscribed" }),
    ]),
    ["confirmation_sent", "confirmation_sent", "withdrawn"],
  );
  assert.equal(count("alerts"), 0, "nothing can be alerted yet");
  assert.equal(count("signup_pending"), 2);
  // An import never creates marketing consent.
  assert.equal(count("signup_profiles"), 0);
  assert.equal(count("signup_customers"), 0);
  const status = (
    await f.admin("waitlistImportStatus", "owner", { batch }).expect(200)
  ).body;
  assert.equal(status.imported, 0);
  assert.equal(status.confirming, 2);
  assert.equal(status.rejected, 1);
  // Importing the same file again mails nobody a second time.
  const again = await begin(2);
  assert.deepEqual(
    await send(again, [
      row(2, ownerEmail),
      row(3, ownerEmail, { variant: "102" }),
    ]),
    ["already_imported", "already_imported"],
  );
  assert.equal(count("signup_pending"), 2);
  // With confirmation switched off by the owner, rows enrol as before.
  f.d.run(
    "insert into signup_settings(shop,confirm,updated) values(?,'off',0)",
    shop,
  );
  const plain = await begin(1);
  assert.deepEqual(
    await send(plain, [
      row(5, "other@example.test", { optInAt: iso(Date.now() - day) }),
    ]),
    ["imported"],
  );
  assert.equal(count("alerts"), 1);
  assert.equal(count("signup_profiles"), 0, "still no marketing consent");
});

test("an erased buyer is forgotten by the import and receives nothing from it", async (t) => {
  const f = seeded(t);
  const batch = await f.begin(2);
  assert.deepEqual(await f.send(batch, [row(2, ownerEmail)]), ["imported"]);
  await f
    .hook("customers/redact", { customer: { id: 7, email: ownerEmail } })
    .expect(200);
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
  assert.equal(f.d.one("select count(*) n from waitlist_import_seen").n, 0);
  assert.equal(
    f.d.one("select count(*) n from waitlist_import_provenance").n,
    0,
  );
  // No table of this feature holds a readable address.
  for (const table of [
    "waitlist_import_rows",
    "waitlist_import_batches",
    "waitlist_import_seen",
  ])
    assert.doesNotMatch(
      JSON.stringify(f.d.all(`select * from ${table}`)),
      /example\.test/,
    );
});

test("an import retry must match quantity and the requested language", async (t) => {
  const f = seeded(t, { extra: { MAIL_TEMPLATES: "1" } });
  const batch = await f.begin(1);
  const request = row(2, ownerEmail, { quantity: 2, locale: "es" });
  assert.deepEqual(await f.send(batch, [request]), ["imported"]);
  assert.deepEqual(await f.send(batch, [request]), ["imported"]);
  for (const change of [
    { quantity: 1 },
    { locale: "fr" },
    { quantity: undefined },
    { locale: undefined },
  ])
    assert.deepEqual(await f.send(batch, [{ ...request, ...change }]), [
      "line_reused",
    ]);
  assert.equal(f.d.one("select units from alert_quantities").units, 2);
  assert.equal(f.d.one("select locale from mail_languages").locale, "es");
});

test("CSV consent must not accept impossible dates or contradictory header aliases", () => {
  const now = Date.parse("2026-03-10T10:00:00Z");
  assert.equal(
    checkRow(row(2, ownerEmail, { optInAt: "2026-02-30T12:00:00Z" }), now)
      .reason,
    "consent_time",
  );
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const w = new JSDOM(html, { runScripts: "dangerously" }).window;
  try {
    const header =
      "email,variant_id,restock_opt_in,restock_opt_in_at,restock_source,status";
    const line =
      "buyer@example.test,101,yes,2026-03-01T09:05:00Z,restock_form,waiting";
    const withCountry = (name, value) =>
      w.psWaitlistImportRows(header + "," + name + "\n" + line + "," + value);
    assert.equal(withCountry("country_code", "ca")[0].country, "CA");
    assert.equal(withCountry("country,country code", "CA,US"), null);
    assert.equal(withCountry("country", "CA        US"), null);
    assert.equal(withCountry("quantity", "Infinity")[0].quantity, 0);
    assert.equal(
      w.psWaitlistImportRows(
        header + ",restock_status\n" + line + ",withdrawn",
      ),
      null,
    );
    assert.equal(
      w.psWaitlistImportRows(header + "\n" + line.replace("yes", '"ye"s')),
      null,
    );
    assert.equal(
      w.psWaitlistImportRows(header + "\n" + line + ",withdrawn"),
      null,
    );
  } finally {
    w.close();
  }
});

test("owner CSV upload, queued confirmation, buyer opt-in and subscriber correction through both panels", async (t) => {
  const f = fixture(t, ["waitlist-import", "signup", "subscribers"], {
    extra: { MAIL_TEMPLATES: "1" },
  });
  f.item("101", "Blue mug");
  f.item("102", "Coral mug");
  const panels = ["waitlist-import", "subscribers"]
    .map((name) =>
      readFileSync(
        new URL("../" + name + "/panel.html", import.meta.url),
        "utf8",
      ),
    )
    .join("\n");
  const w = new JSDOM(panels, { runScripts: "outside-only" }).window;
  t.after(() => w.close());
  for (const script of w.document.querySelectorAll("script"))
    w.eval(script.textContent);
  const el = (id) => w.document.getElementById(id);
  let report;
  w.URL.createObjectURL = (blob) => {
    report = blob;
    return "blob:report";
  };
  const calls = [];
  const post = ({ action, ...body }) => {
    const response = f
      .admin(action, "owner", body)
      .expect(200)
      .then((r) => r.body);
    calls.push(response);
    return response;
  };
  const settle = async () => {
    do {
      await Promise.all(calls.splice(0));
      // Panel code crosses the JSDOM promise realm before requesting the next page.
      await new Promise((resolve) => setImmediate(resolve));
    } while (calls.length);
  };
  const load = async (name) => {
    const data = (await f.admin("load", "owner").expect(200)).body;
    w.psFeatures[name](
      w.document.body,
      data.features[name],
      data,
      post,
      async () => {},
    );
    await settle();
  };
  await load("waitlist-import");
  const csv = [
    "email,variant_id,restock_opt_in,restock_opt_in_at,restock_source,status,quantity,locale",
    [
      ownerEmail,
      "101",
      "yes",
      iso(Date.now() - day),
      "restock_form",
      "waiting",
      3,
      "es",
    ].join(","),
    [
      ownerEmail,
      "102",
      "yes",
      iso(Date.now() - day),
      "restock_form",
      "withdrawn",
      1,
      "en",
    ].join(","),
  ].join("\n");
  Object.defineProperty(el("waitlistImportFile"), "files", {
    value: [{ size: csv.length, text: async () => csv }],
  });
  el("waitlistImportAttest").checked = true;
  await el("waitlistImportStart").onclick();
  await settle();
  assert.equal(
    el("waitlistImportStatus").textContent,
    "0 enrolled, 1 awaiting confirmation, 1 rejected.",
  );
  assert.equal(
    el("waitlistImportResult").querySelectorAll("tbody tr").length,
    1,
  );
  assert.equal(await report.text(), "line,reason\n3,withdrawn\n");
  const { batch } = f.d.one("select batch from waitlist_import_batches");
  const summary = await post({ action: "waitlistImportStatus", batch });
  assert.deepEqual(summary.reasons, { withdrawn: 1 });
  assert.deepEqual(summary.rejects, [{ line: 3, reason: "withdrawn" }]);
  const count = () => f.d.one("select count(*) n from alerts").n;
  assert.equal(count(), 0);
  f.d.run("update signup_pending set created=created-6000");
  await f.work();
  assert.equal(f.sent.length, 1);
  const [path] = f.sent[0].text.match(/\/f\/signup\/confirm\/[\w.-]+/);
  await request(f.app).get(path).expect(200);
  assert.equal(count(), 0, "a link preview never confirms");
  await request(f.app).post(path).expect(200);
  await request(f.app).post(path).expect(200);
  assert.equal(count(), 1);
  await load("subscribers");
  const table = el("subscribersTable");
  assert.ok(table.textContent.includes(ownerEmail));
  const filters = el("subscribersFilters");
  filters.querySelector("input[type=search]").value = "Coral";
  filters.querySelector("button").click();
  await settle();
  const row = table.querySelector("tbody tr");
  assert.equal(row.querySelector("input").value, "3");
  row.querySelector("select").value = "102";
  row.querySelector("button").click();
  await settle();
  assert.equal(f.d.one("select id from alerts").id, "102");
  assert.equal(table.querySelector("tbody select").value, "102");
  assert.equal(
    f.d.one("select count(*) n from signup_profiles where consent is not null")
      .n,
    0,
  );
  w.psFeatures.subscribers(w.document.body, { owner: false }, {}, post);
  assert.equal(table.textContent, "");
});

test("correcting a storefront subscription prevents an old CSV recreating the previous request", async (t) => {
  const f = fixture(t, ["waitlist-import", "subscribers"]);
  f.item("101", "Blue mug");
  f.item("102", "Coral mug");
  const code = f.alert("101", ownerEmail, { created: Date.now() - 10 * day });
  const { edit } = (await f.admin("subscribersList", "owner").expect(200)).body
    .records[0];
  await f
    .admin("subscribersEdit", "owner", { ...edit, variant: "102" })
    .expect(200, { ok: true });
  const { batch } = (
    await f
      .admin("waitlistImportBegin", "owner", {
        rows: 1,
        attest: true,
        origin: "standard_csv",
      })
      .expect(200)
  ).body;
  const { results } = (
    await f
      .admin("waitlistImportRows", "owner", {
        batch,
        rows: [row(2, ownerEmail)],
      })
      .expect(200)
  ).body;
  assert.deepEqual(results, [{ line: 2, outcome: "already_imported" }]);
  assert.deepEqual(
    f.d.all("select id,code from alerts").map((r) => ({ ...r })),
    [{ id: "102", code }],
  );
  await f
    .hook("customers/redact", { customer: { id: 7, email: ownerEmail } })
    .expect(200);
  assert.equal(f.d.one("select count(*) n from waitlist_import_seen").n, 0);
});
