import test from "node:test";
import assert from "node:assert/strict";
import { fixture, shop } from "../_reporting/fixture.mjs";

const day = 86400000;
function seeded(t, options) {
  const f = fixture(t, ["subscribers"], options);
  f.item("101", "Blue mug");
  f.item("102", "Amber lamp");
  f.item("103", "Chair", 4);
  const now = Date.now();
  f.codes = {
    ann: f.alert("101", "ann@example.test", { created: now - 10 * day }),
    bob: f.alert("101", "bob@example.test", { created: now - 2 * day }),
    cy: f.alert("102", "cy@example.test", { created: now - 5 * day }),
    done: f.alert("102", "done@example.test", {
      created: now - 6 * day,
      sent: now - day,
    }),
  };
  f.d.run("insert into alert_quantities(code,units) values(?,4)", f.codes.cy);
  return f;
}
const list = async (f, rest = {}) =>
  (await f.admin("subscribersList", "owner", rest).expect(200)).body;

test("the owner sorts and filters the waiting list by item, age and demand", async (t) => {
  const f = seeded(t);
  const newest = await list(f);
  assert.deepEqual(
    newest.records.map((r) => r.email),
    ["bob@example.test", "cy@example.test", "ann@example.test"],
  );
  assert.equal(newest.next, null);
  // Sent requests are not part of the waiting list and expose no address.
  assert.ok(!JSON.stringify(newest).includes("done@example.test"));
  assert.deepEqual(
    (await list(f, { sort: "oldest" })).records.map((r) => r.ageDays),
    [10, 5, 2],
  );
  assert.deepEqual(
    (await list(f, { sort: "item" })).records.map((r) => r.title),
    ["Amber lamp", "Blue mug", "Blue mug"],
  );
  // Demand counts requested units: the lamp has one buyer asking for four.
  const byDemand = await list(f, { sort: "demand" });
  assert.deepEqual(
    byDemand.records.map((r) => [r.id, r.demand, r.waiting, r.quantity]),
    [
      ["102", 4, 1, 4],
      ["101", 2, 2, 1],
      ["101", 2, 2, 1],
    ],
  );
  assert.deepEqual(
    byDemand.items.map((i) => [i.id, i.title, i.waiting, i.demand]),
    [
      ["102", "Amber lamp", 1, 4],
      ["101", "Blue mug", 2, 2],
    ],
  );
  assert.equal((await list(f, { variant: "101" })).records.length, 2);
  assert.equal((await list(f, { title: "LAMP" })).records.length, 1);
  assert.equal((await list(f, { title: "100%" })).records.length, 0);
  assert.deepEqual(
    (await list(f, { minAgeDays: 4 })).records.map((r) => r.email).sort(),
    ["ann@example.test", "cy@example.test"],
  );
  assert.deepEqual(
    (await list(f, { maxAgeDays: 3 })).records.map((r) => r.email),
    ["bob@example.test"],
  );
  assert.deepEqual(
    (await list(f, { minDemand: 3 })).records.map((r) => r.email),
    ["cy@example.test"],
  );
  // Access to buyer addresses is audited without the address itself.
  const audit = f.lines.filter((l) => l.includes("subscriber_records"));
  assert.ok(audit.length);
  assert.ok(!f.lines.some((l) => l.includes("@example.test")));
});

test("the list pages in steps of 25", async (t) => {
  const f = fixture(t, ["subscribers"]);
  f.item("101");
  for (let n = 0; n < 30; n++)
    f.alert("101", "buyer" + n + "@example.test", {
      created: Date.now() - n * 1000,
    });
  const first = await list(f);
  assert.equal(first.records.length, 25);
  assert.equal(first.next, 25);
  const second = await list(f, { offset: first.next });
  assert.equal(second.records.length, 5);
  assert.equal(second.next, null);
});

test("only the verified owner can read or edit, and bodies are validated", async (t) => {
  const f = seeded(t);
  await f.admin("subscribersList", null).expect(401);
  await f.admin("subscribersList", "forged").expect(401);
  for (const token of ["staff", "viewer"]) {
    const refused = await f.admin("subscribersList", token).expect(403);
    assert.deepEqual(refused.body, { error: "staff_access" });
    await f
      .admin("subscribersEdit", token, {
        sequence: 1,
        proof: "x".repeat(43),
        until: Date.now() + 1000,
        quantity: 2,
      })
      .expect(403);
  }
  await f.admin("subscribersList", "owner", { sort: "random" }).expect(400);
  await f.admin("subscribersList", "owner", { shop: "other" }).expect(400);
  const [record] = (await list(f)).records;
  // An edit must change something, and may not carry unknown fields.
  await f.admin("subscribersEdit", "owner", record.edit).expect(400);
  await f
    .admin("subscribersEdit", "owner", { ...record.edit, quantity: 11 })
    .expect(400);
  await f
    .admin("subscribersEdit", "owner", { ...record.edit, email: "x@y.test" })
    .expect(400);
  // The non-owner dashboard payload carries no counts.
  const load = await f.admin("load", "staff").expect(200);
  assert.deepEqual(load.body.features.subscribers, { owner: false });
  const owner = await f.admin("load", "owner").expect(200);
  assert.deepEqual(owner.body.features.subscribers, {
    owner: true,
    waiting: 3,
  });
});

test("the owner edits variant, quantity and language of a waiting request", async (t) => {
  const f = seeded(t);
  const before = (await list(f, { variant: "101", sort: "oldest" })).records;
  const ann = before[0];
  assert.equal(ann.email, "ann@example.test");
  assert.equal(ann.locale, null);
  const saved = await f
    .admin("subscribersEdit", "owner", {
      ...ann.edit,
      variant: "102",
      quantity: 3,
      locale: "fr",
    })
    .expect(200);
  assert.deepEqual(saved.body, { ok: true });
  const row = f.d.one(
    `select a.id,q.units,l.locale,a.created from alerts a
     join alert_quantities q using(code) join mail_languages l using(code)
     where a.code=?`,
    f.codes.ann,
  );
  assert.deepEqual(
    { id: row.id, units: row.units, locale: row.locale },
    { id: "102", units: 3, locale: "fr" },
  );
  // The request keeps its place in the queue and the buyer's own code.
  assert.ok(Date.now() - row.created > 9 * day);
  // The grant named the old variant, so it cannot be replayed.
  const replay = await f
    .admin("subscribersEdit", "owner", { ...ann.edit, quantity: 5 })
    .expect(200);
  assert.deepEqual(replay.body, { ok: false, reason: "changed" });
  assert.equal(
    f.d.one("select units from alert_quantities where code=?", f.codes.ann)
      .units,
    3,
  );
  // A second edit with a fresh grant updates rather than duplicates.
  const again = (await list(f, { variant: "102" })).records.find(
    (r) => r.email === "ann@example.test",
  );
  assert.deepEqual([again.quantity, again.locale], [3, "fr"]);
  await f
    .admin("subscribersEdit", "owner", {
      ...again.edit,
      quantity: 2,
      locale: "es",
    })
    .expect(200, { ok: true });
  assert.equal(
    f.d.one("select count(*) n from mail_languages where code=?", f.codes.ann)
      .n,
    1,
  );
});

test("an edit is refused with a reason when the target or the request does not qualify", async (t) => {
  const f = seeded(t);
  f.item("104", "Paused item");
  f.d.run(
    "insert into alert_preferences(shop,id,enabled,revision) values(?,?,0,1)",
    shop,
    "104",
  );
  const records = (await list(f)).records;
  const bob = records.find((r) => r.email === "bob@example.test");
  const cy = records.find((r) => r.email === "cy@example.test");
  const attempt = async (record, rest) =>
    (
      await f
        .admin("subscribersEdit", "owner", { ...record.edit, ...rest })
        .expect(200)
    ).body;
  assert.deepEqual(await attempt(bob, { variant: "999" }), {
    ok: false,
    reason: "variant_unknown",
  });
  assert.deepEqual(await attempt(bob, { variant: "103" }), {
    ok: false,
    reason: "not_sold_out",
  });
  assert.deepEqual(await attempt(bob, { variant: "104" }), {
    ok: false,
    reason: "waitlist_off",
  });
  // Cy already waits for the lamp: moving a second request there is refused.
  f.alert("101", "cy@example.test");
  const second = (await list(f, { variant: "101" })).records.find(
    (r) => r.email === "cy@example.test",
  );
  assert.deepEqual(await attempt(second, { variant: "102" }), {
    ok: false,
    reason: "duplicate",
  });
  // A forged or expired grant changes nothing.
  assert.deepEqual(
    await attempt(
      { edit: { ...cy.edit, proof: "A".repeat(43) } },
      { quantity: 9 },
    ),
    { ok: false, reason: "changed" },
  );
  assert.deepEqual(
    await attempt(
      { edit: { ...cy.edit, until: Date.now() - 1 } },
      { quantity: 9 },
    ),
    { ok: false, reason: "changed" },
  );
  // Once sending has started the request is no longer editable.
  f.d.run("update alerts set attempt=1 where code=?", f.codes.bob);
  assert.deepEqual(await attempt(bob, { quantity: 2 }), {
    ok: false,
    reason: "changed",
  });
  const after = (await list(f)).records.find(
    (r) => r.email === "bob@example.test",
  );
  assert.equal(after.edit, undefined);
  assert.equal(f.d.one("select count(*) n from alerts where id='101'").n, 3);
});

test("subscribers is inert with its flag off", async (t) => {
  const f = seeded(t, { flags: { FEATURE_SUBSCRIBERS: "0" } });
  await f.admin("subscribersList").expect(400);
  await f
    .admin("subscribersEdit", "owner", {
      sequence: 1,
      proof: "x".repeat(43),
      until: Date.now() + 1000,
      quantity: 2,
    })
    .expect(400);
  const load = await f.admin("load").expect(200);
  assert.equal(load.body.features, undefined);
});

test("a withdrawn or erased subscriber leaves the list, and an old edit grant cannot bring the request back", async (t) => {
  const { withdraw } = await import("../../mail.js");
  const f = seeded(t);
  const before = (await list(f, { variant: "101", sort: "oldest" })).records;
  const ann = before.find((r) => r.email === "ann@example.test");
  assert.ok(ann?.edit);
  const total = f.d.one("select count(*) n from alerts").n;
  // Ann withdraws through her own link.
  withdraw(f.d, f.codes.ann);
  const stale = await f
    .admin("subscribersEdit", "owner", { ...ann.edit, quantity: 7 })
    .expect(200);
  assert.deepEqual(stale.body, { ok: false, reason: "changed" });
  assert.equal(f.d.one("select count(*) n from alerts").n, total - 1);
  assert.equal(
    f.d.one("select count(*) n from alert_quantities where units=7").n,
    0,
  );
  // Another buyer is erased by Shopify's customers/redact.
  const other = (await list(f, { sort: "oldest" })).records[0];
  await f
    .hook("customers/redact", { customer: { id: 9, email: other.email } })
    .expect(200);
  const after = (await list(f, {})).records.map((r) => r.email);
  assert.ok(!after.includes("ann@example.test"));
  assert.ok(!after.includes(other.email));
  // The feature keeps no table of its own, so nothing else remembers them.
  assert.deepEqual(
    f.d.all(
      "select name from sqlite_master where type='table' and name like 'subscribers%'",
    ),
    [],
  );
});

test("concurrent quantity or language corrections invalidate a stale edit", async (t) => {
  const f = seeded(t);
  for (const [field, value] of [
    ["quantity", 4],
    ["locale", "fr"],
  ]) {
    const { edit } = (await list(f)).records[0];
    await f
      .admin("subscribersEdit", "owner", { ...edit, [field]: value })
      .expect(200, { ok: true });
    await f
      .admin("subscribersEdit", "owner", { ...edit, variant: "102" })
      .expect(200, { ok: false, reason: "changed" });
    const current = (await list(f)).records[0];
    assert.equal(current.id, "101");
    assert.equal(current[field], value);
  }
});

test("the owner can correct a request to a sold-out variant without existing subscribers", async (t) => {
  const f = seeded(t);
  f.item("104", "Green mug");
  f.item("105", "Green mug - inactive");
  f.d.run(
    "insert into alert_preferences(shop,id,enabled,revision) values(?,?,0,1)",
    shop,
    "105",
  );
  const page = await list(f, { target: "mug" });
  assert.deepEqual(
    page.targets.map((e) => e.id),
    ["101", "104"],
  );
  assert.deepEqual(
    (await list(f, { target: "104" })).targets.map((e) => e.id),
    ["104"],
  );
  assert.deepEqual((await list(f, { target: "Chair" })).targets, []);
  const { edit } = page.records[0];
  await f
    .admin("subscribersEdit", "owner", { ...edit, variant: "104" })
    .expect(200, { ok: true });
  assert.equal((await list(f, { variant: "104" })).records.length, 1);
});
