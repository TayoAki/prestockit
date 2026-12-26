import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { JSDOM } from "jsdom";
import { fixture, shop, variant } from "./fixture.mjs";
import { copy } from "./copy.js";
import { fixKinds, problemIds, problems } from "./repair.js";
import { carriesSecret, screen } from "./index.js";
import { diagnose } from "./diagnostics.js";

const inbox = "help@example.test";
const mailEnv = {
  FEATURE_SUPPORT: "1",
  SUPPORT_EMAIL: inbox,
  RESEND_API_KEY: "re_fixture",
  MAIL_FROM: "PreStockIt <app@example.test>",
  QA_INBOX: inbox,
};
const ticket = (fields = {}) => ({
  ticket: "abcdefghijkl0001",
  topic: "storefront",
  contact: "owner@example.test",
  language: "en",
  message: "The preorder button does not show on my product page.",
  ...fields,
});
const report = {
  format: "prestockit_diagnostics",
  ownerDashboard: "loaded",
  editorPermission: "granted",
  agreement: "recorded",
  plan: "verified_free",
  appApproval: "unknown",
  catalog: "fresh",
  inventoryReceipt: "processed",
  orderRead: "recorded",
  sender: "configured",
  mailWebhook: "configured",
  variant: "selected",
  draft: "none",
  draftCatalog: "candidate",
  liveBlock: "missing",
};
function check(d, id, outcome) {
  d.run(
    `insert into placement_checks(shop,id,theme,template,product,surface,checked,outcome)
     values(?,?,?,?,?,?,?,?)`,
    shop,
    String(id),
    "1",
    "product",
    "gid://shopify/Product/1",
    "live",
    Date.now(),
    outcome,
  );
}
// fields.job is the mail_jobs state of the delivery, fields.failed how long
// ago it ended for good, fields.began how long ago it was first tried.
function alert(d, id, recipient, fields = {}) {
  const failed = fields.failed ?? 0;
  d.run(
    "insert into alerts(shop,id,recipient,email,code,created,sent,attempt,failed_at) values(?,?,?,?,?,?,?,?,?)",
    shop,
    String(id),
    recipient,
    "sealed",
    "code-" + recipient,
    Date.now(),
    fields.sent ?? null,
    fields.attempt ?? 0,
    fields.attempt >= 7 ? Date.now() - failed : null,
  );
  if (fields.job)
    d.run(
      "insert into mail_jobs(shop,job,kind,alert_code,state,started,updated) values(?,?,'restock',?,?,?,?)",
      shop,
      "job-" + recipient,
      "code-" + recipient,
      fields.job,
      Date.now() - (fields.began ?? failed),
      Date.now() - failed,
    );
}
async function preview(admin, fields) {
  const { body } = await admin({
    action: "supportPreview",
    ...ticket(fields),
  }).expect(200);
  return body;
}
async function send(admin, fields, digest) {
  digest ??= (await preview(admin, fields)).digest;
  return (
    await admin({
      action: "supportSend",
      ...ticket(fields),
      consent: true,
      digest,
    }).expect(200)
  ).body;
}

test("every problem and fix has words in English, French and Spanish", () => {
  const shape = (value) =>
    Array.isArray(value)
      ? value.map(shape)
      : value && typeof value === "object"
        ? Object.fromEntries(
            Object.entries(value).map(([key, inner]) => [key, shape(inner)]),
          )
        : typeof value;
  assert.deepEqual(shape(copy.fr), shape(copy.en));
  assert.deepEqual(shape(copy.es), shape(copy.en));
  for (const words of Object.values(copy)) {
    assert.deepEqual(
      Object.keys(words.problems).sort(),
      [...problemIds].sort(),
    );
    for (const kind of fixKinds)
      if (kind !== "wait") assert.equal(typeof words.fix[kind], "string");
  }
  // A translation that was only copied from English would not differ.
  for (const id of problemIds) {
    assert.notEqual(copy.fr.problems[id].title, copy.en.problems[id].title);
    assert.notEqual(copy.es.problems[id].title, copy.en.problems[id].title);
  }
});

test("self-repair turns diagnostics codes into ordered fixes", async (t) => {
  const { admin, d } = fixture(t, ["support"], { FEATURE_SUPPORT: "1" });
  const repair = async (body = {}) =>
    (await admin({ action: "supportRepair", ...body }).expect(200)).body
      .problems;
  // A shop that has not synced yet gets one non-blocking step.
  assert.deepEqual(await repair(), [
    { id: "catalog_sync", fix: "sync", blocking: false },
  ]);
  d.run(
    "insert into catalog_health(shop,attempted,completed,state) values(?,?,?,'ready')",
    shop,
    Date.now(),
    Date.now(),
  );
  assert.deepEqual(await repair(), []);

  // Missing button.
  variant(d, 11, { plan: "501", eta: "2027-03-01" });
  assert.deepEqual(await repair(), [
    {
      id: "block_unchecked",
      fix: "check_placement",
      blocking: false,
      variant: "11",
    },
  ]);
  check(d, 11, "missing");
  assert.deepEqual(await repair(), [
    { id: "block_missing", fix: "theme_editor", blocking: true, variant: "11" },
  ]);
  // Wrong proxy path outranks a missing block elsewhere and names the path.
  variant(d, 12, { plan: "502", eta: "2027-03-01" });
  check(d, 12, "disconnected");
  assert.deepEqual(await repair(), [
    {
      id: "proxy_path",
      fix: "theme_editor",
      blocking: true,
      variant: "12",
      path: "/apps/stock-options",
    },
  ]);
  // The merchant fixes both. The next check confirms it by reading.
  d.run("update placement_checks set outcome='verified' where shop=?", shop);
  assert.deepEqual(await repair(), []);

  // Alerts not sending: waiting signups with no sender cannot be fixed by
  // the merchant, failed deliveries can.
  alert(d, 11, "r1");
  assert.deepEqual(await repair(), [
    { id: "alerts_no_sender", fix: "ticket", blocking: true },
  ]);
  alert(d, 11, "r2", { attempt: 7, job: "failed" });
  assert.deepEqual(await repair(), [
    { id: "alerts_failing", fix: "mail_log", blocking: true },
  ]);
  d.run("delete from alerts");

  // The dashboard report adds what only the browser knows, and a report
  // with an unknown shape is ignored instead of failing the check.
  assert.deepEqual(await repair({ report: { ...report, plan: "expired" } }), [
    { id: "block_missing", fix: "theme_editor", blocking: true },
    { id: "plan_blocked", fix: "billing", blocking: true },
  ]);
  assert.deepEqual(
    await repair({ report: { ...report, liveBlock: "<script>" } }),
    [],
  );
  await admin({ action: "supportRepair", extra: 1 }).expect(400);
  // Stuck offer changes and late inventory events.
  d.run(
    "insert into pending_plans(shop,id,code,eta,created) values(?,?,?,?,?)",
    shop,
    "11",
    "c1",
    "2027-03-01",
    Date.now() - 600000,
  );
  d.run(
    "insert into inventory_events(shop,event,received,source) values(?,?,?,?)",
    shop,
    "e1",
    Date.now() - 600000,
    "webhook",
  );
  assert.deepEqual(
    (await repair()).map(({ id }) => id),
    ["offer_repair", "inventory_overdue"],
  );
});

test("only a sender that is not delivering counts as failing alerts", (t) => {
  const { d } = fixture(t, ["support"], {});
  const hour = 3600000;
  variant(d, 11);
  const state = () => {
    const found = diagnose(d, {}, shop);
    return [
      found.codes.alerts,
      problems(found)
        .filter(({ id }) => id.startsWith("alerts_"))
        .map(({ blocking }) => blocking),
    ];
  };
  // Terminal states about one recipient are not a problem at all: an
  // unsubscribed address and a delivery the provider never confirmed.
  alert(d, 11, "r1", { attempt: 7, job: "suppressed" });
  alert(d, 11, "r2", { attempt: 7, job: "uncertain" });
  assert.deepEqual(state(), ["idle", []]);
  // A refusal with nothing delivered since: sending may be broken.
  alert(d, 11, "r3", { attempt: 7, job: "failed", failed: 2 * hour });
  assert.deepEqual(state(), ["failing", [true]]);
  // An alert that went out days earlier proves nothing about today.
  alert(d, 11, "r4", { sent: Date.now() - 30 * hour });
  assert.deepEqual(state(), ["failing", [true]]);
  // A later delivery shows the sender works. The merchant is told, and
  // nothing is blocked.
  alert(d, 11, "r5", { sent: Date.now() - hour });
  assert.deepEqual(state(), ["some_failed", [false]]);
  d.run("delete from alerts where recipient in('r4','r5')");
  // So does one that went out while the failing address was still being
  // retried: the refusal is newer than every sent alert.
  d.run(
    "update mail_jobs set started=? where job='job-r3'",
    Date.now() - 4 * hour,
  );
  alert(d, 11, "r6", { sent: Date.now() - 3 * hour });
  assert.deepEqual(state(), ["some_failed", [false]]);
  d.run("delete from alerts where recipient='r6'");
  // A row from before delivery jobs existed counts as a refusal.
  d.run("delete from mail_jobs where job='job-r3'");
  assert.deepEqual(state(), ["failing", [true]]);
  // After two days it no longer holds anything back, although the row
  // itself is kept for 30 days.
  d.run(
    "update alerts set failed_at=? where recipient='r3'",
    Date.now() - 49 * hour,
  );
  assert.deepEqual(state(), ["idle", []]);
  assert.equal(d.one("select count(*) n from alerts").n, 3);
});

test("problems() covers every block outcome", () => {
  const base = {
    catalog: "fresh",
    inventoryReceipt: "processed",
    alerts: "idle",
    pendingChanges: "none",
  };
  const ids = (liveBlock) =>
    problems({ codes: { ...base, liveBlock }, blockVariant: "5" }).map(
      ({ id }) => id,
    );
  assert.deepEqual(ids("hidden"), ["block_hidden"]);
  assert.deepEqual(ids("duplicate"), ["block_duplicate"]);
  assert.deepEqual(ids("wrong_target"), ["block_wrong_target"]);
  assert.deepEqual(ids("verified"), []);
  assert.deepEqual(
    problems({ codes: { ...base, liveBlock: "none", alerts: "waiting" } }),
    [{ id: "alerts_waiting", fix: "wait", blocking: false }],
  );
});

test("the owner reviews the exact ticket text before it is sent", async (t) => {
  const { admin, d, sent } = fixture(t, ["support"], mailEnv);
  variant(d, 11, { plan: "501", eta: "2027-03-01", title: "Secret Jacket" });
  check(d, 11, "missing");
  alert(d, 11, "buyer-recipient-digest");
  const shown = await preview(admin, { report });
  assert.equal(shown.ok, true);
  assert.equal(shown.address, inbox);
  // The text carries the message, codes and configuration.
  for (const part of [
    "abcdefghijkl0001",
    "Store: " + shop,
    "Reply to: owner@example.test",
    "The preorder button does not show",
    '"block_missing"',
    '"liveBlock": "missing"',
    '"draftCatalog": "candidate"',
    '"variant": "11"',
    '"shipDate": "2027-03-01"',
    '"waiting": 1',
    "FEATURE_SUPPORT",
  ])
    assert.ok(shown.text.includes(part), part);
  // And nothing about buyers, products' names or secrets.
  for (const part of [
    "buyer-recipient-digest",
    "sealed",
    "Secret Jacket",
    "re_fixture",
    "offline-secret",
  ])
    assert.ok(!shown.text.includes(part), part);
  // A preview stores and sends nothing.
  assert.equal(sent.length, 0);
  assert.equal(d.one("select count(*) n from support_tickets").n, 0);

  // Without consent, or with consent to a different text, nothing is sent.
  const body = { action: "supportSend", ...ticket({ report }) };
  assert.equal(
    (await admin({ ...body, digest: shown.digest }).expect(200)).body.reason,
    "invalid",
  );
  assert.equal(
    (await admin({ ...body, consent: false, digest: shown.digest }).expect(200))
      .body.reason,
    "invalid",
  );
  assert.equal(sent.length, 0);
});

test("a ticket is mailed once with the reviewed text", async (t) => {
  const { admin, d, sent, work } = fixture(t, ["support"], mailEnv);
  const shown = await preview(admin);
  // The evidence moves on between the preview and the send.
  variant(d, 11, { plan: "501" });
  const stale = await send(admin, {}, shown.digest);
  assert.equal(stale.ok, false);
  assert.equal(stale.reason, "changed");
  assert.ok(stale.text.includes('"offers": 1'));
  assert.equal(sent.length, 0);

  const done = await send(admin, {}, stale.digest);
  assert.deepEqual(done, {
    ok: true,
    state: "sent",
    ticket: "abcdefghijkl0001",
  });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].body.to, [inbox]);
  assert.equal(sent[0].body.text, stale.text);
  assert.equal(
    sent[0].body.subject,
    "[PreStockIt] storefront abcdefghijkl0001",
  );
  // The message is not kept once the provider accepted it.
  assert.deepEqual(
    { ...d.one("select state,payload,topic from support_tickets") },
    { state: "sent", payload: null, topic: "storefront" },
  );
  // A double submit, a retry and the worker never send it again.
  assert.equal((await send(admin, {}, stale.digest)).state, "sent");
  await work();
  assert.equal(sent.length, 1);
  const { body } = await admin({ action: "load" }).expect(200);
  assert.equal(body.features.support.tickets[0].state, "sent");
  assert.equal(body.features.support.address, inbox);
});

test("an unconfirmed ticket is retried with the same payload, never rebuilt", async (t) => {
  const { admin, d, sent, mail, work } = fixture(t, ["support"], mailEnv);
  mail.fail = true;
  const first = await send(admin);
  assert.deepEqual(first, {
    ok: true,
    state: "pending",
    ticket: "abcdefghijkl0001",
  });
  assert.equal(sent.length, 1);
  // The stored text is sealed at rest.
  const stored = d.one("select payload from support_tickets").payload;
  assert.ok(stored && !stored.includes("owner@example.test"));
  // The shop changes, but the retry carries the reviewed text and key.
  variant(d, 11, { plan: "501" });
  mail.fail = false;
  await work();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].body, sent[0].body);
  assert.equal(
    sent[1].headers["Idempotency-Key"],
    sent[0].headers["Idempotency-Key"],
  );
  assert.equal(d.one("select state from support_tickets").state, "sent");
  await work();
  assert.equal(sent.length, 2);

  // A throttled ticket resumed from the browser also reuses the payload.
  mail.status = 429;
  const second = await send(admin, { ticket: "abcdefghijkl0002" });
  assert.equal(second.state, "pending");
  mail.status = 200;
  const resumed = await send(
    admin,
    { ticket: "abcdefghijkl0002", message: "A different message entirely." },
    "0".repeat(64),
  );
  assert.equal(resumed.state, "sent");
  assert.deepEqual(sent.at(-1).body, sent.at(-2).body);

  // Past the provider's idempotency window the outcome stays unknown.
  mail.fail = true;
  await send(admin, { ticket: "abcdefghijkl0003" });
  d.run(
    "update support_tickets set created=? where id='abcdefghijkl0003'",
    Date.now() - 25 * 3600000,
  );
  const before = sent.length;
  await work();
  assert.equal(sent.length, before);
  assert.deepEqual(
    {
      ...d.one(
        "select state,payload from support_tickets where id='abcdefghijkl0003'",
      ),
    },
    { state: "unconfirmed", payload: null },
  );
});

test("tickets are refused without an inbox, with buyer addresses, or past the daily limit", async (t) => {
  const none = fixture(t, ["support"], { ...mailEnv, SUPPORT_EMAIL: "" });
  assert.equal((await send(none.admin)).reason, "unavailable");
  assert.equal(none.d.one("select count(*) n from support_tickets").n, 0);

  // Outside production only the QA inbox can receive mail.
  const blocked = fixture(t, ["support"], {
    ...mailEnv,
    QA_INBOX: "qa@example.test",
  });
  const refused = await send(blocked.admin);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "blocked");
  assert.equal(blocked.sent.length, 0);
  assert.equal(
    blocked.d.one("select payload from support_tickets").payload,
    null,
  );

  const { admin, sent } = fixture(t, ["support"], mailEnv);
  const leak = {
    message: "Please look at the order of jane@buyer.example now",
  };
  assert.equal((await preview(admin, leak)).reason, "personal_data");
  assert.equal(
    (await send(admin, leak, "0".repeat(64))).reason,
    "personal_data",
  );
  // The owner's own address is fine.
  assert.equal(
    (await preview(admin, { message: "Reply to owner@example.test please." }))
      .ok,
    true,
  );
  for (const bad of [
    { contact: "not-an-address" },
    { message: "short" },
    { topic: "refund" },
    { ticket: "../../etc" },
    { language: "de" },
  ])
    assert.equal((await preview(admin, bad)).reason, "invalid");
  for (let n = 0; n < 5; n++)
    assert.equal(
      (await send(admin, { ticket: "abcdefghijkl100" + n })).state,
      "sent",
    );
  assert.equal(
    (await send(admin, { ticket: "abcdefghijkl1009" })).reason,
    "limit",
  );
  assert.equal(sent.length, 5);
});

test("support actions need a session, and tickets need the store owner", async (t) => {
  const { admin, app } = fixture(t, ["support"], mailEnv);
  await request(app)
    .post("/admin")
    .send({ action: "supportRepair" })
    .expect(401);
  await admin({ action: "supportRepair" }, "forged").expect(401);

  const staff = fixture(t, ["support"], mailEnv, { staff: { owner: false } });
  await staff.admin({ action: "supportRepair" }).expect(200);
  await staff
    .admin({ action: "supportPreview", ...ticket() })
    .expect(403, { error: "staff_access" });
  await staff
    .admin({
      action: "supportSend",
      ...ticket(),
      consent: true,
      digest: "0".repeat(64),
    })
    .expect(403, { error: "staff_access" });
  assert.equal(staff.sent.length, 0);
  const { body } = await staff.admin({ action: "load" }).expect(200);
  assert.equal(body.features.support.owner, false);
  assert.deepEqual(body.features.support.tickets, []);
});

test("support is inert with its flag off", async (t) => {
  for (const flag of [undefined, "0", "true"]) {
    const { admin, app, sent } = fixture(t, ["support"], {
      ...mailEnv,
      FEATURE_SUPPORT: flag,
    });
    await admin({ action: "supportRepair" }).expect(400);
    await admin({ action: "supportPreview", ...ticket() }).expect(400);
    const { body } = await admin({ action: "load" }).expect(200);
    assert.equal(body.features, undefined);
    const page = await request(app)
      .get("/?shop=" + shop)
      .expect(200);
    assert.ok(!page.text.includes("supportPanel"));
    assert.equal(sent.length, 0);
  }
});

test("the chat hook is off unless a valid https script is configured", async (t) => {
  const chat = async (value) => {
    const { admin } = fixture(t, ["support"], {
      FEATURE_SUPPORT: "1",
      SUPPORT_CHAT_SCRIPT_URL: value,
    });
    return (await admin({ action: "load" }).expect(200)).body.features.support
      .chat;
  };
  assert.equal(await chat(undefined), null);
  assert.equal(await chat("http://chat.example/widget.js"), null);
  assert.equal(await chat("javascript:alert(1)"), null);
  assert.equal(await chat("https://user:pw@chat.example/w.js"), null);
  assert.equal(
    await chat("https://chat.example/widget.js"),
    "https://chat.example/widget.js",
  );
});

test("stored ticket text is dropped on erasure, expiry and uninstall", async (t) => {
  // The flag is off: privacy hooks still run.
  const on = fixture(t, ["support"], mailEnv);
  on.mail.fail = true;
  await send(on.admin);
  assert.ok(on.d.one("select payload from support_tickets").payload);
  await on
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 7, email: "jane@buyer.example" },
      orders_to_redact: [],
    })
    .expect(200);
  assert.deepEqual(
    { ...on.d.one("select state,payload from support_tickets") },
    { state: "failed", payload: null },
  );
  on.mail.fail = false;
  await on.work();
  assert.equal(on.sent.length, 1);

  const off = fixture(t, ["support"], { ...mailEnv, FEATURE_SUPPORT: "0" });
  const day = 86400000;
  for (const [id, age] of [
    ["old", 91],
    ["waiting", 3],
    ["fresh", 1],
  ])
    off.d.run(
      "insert into support_tickets(shop,id,topic,state,payload,created,updated) values(?,?,?,?,?,?,?)",
      shop,
      id,
      "other",
      "pending",
      "sealed-text",
      Date.now() - age * day,
      Date.now() - age * day,
    );
  await off.work();
  assert.deepEqual(
    off.d
      .all("select id,state,payload from support_tickets order by id")
      .map((row) => ({ ...row })),
    [
      { id: "fresh", state: "pending", payload: "sealed-text" },
      { id: "waiting", state: "unconfirmed", payload: null },
    ],
  );
  assert.equal(off.sent.length, 0);
  await off.hook("app/uninstalled", { myshopify_domain: shop }).expect(200);
  assert.equal(off.d.one("select count(*) n from support_tickets").n, 0);
});

test("diagnose reads only codes and counts", (t) => {
  const { d } = fixture(t, ["support"], {});
  const result = diagnose(d, {}, shop);
  assert.deepEqual(result, {
    codes: {
      catalog: "never",
      inventoryReceipt: "unknown",
      sender: "disabled",
      mailWebhook: "disabled",
      alerts: "idle",
      liveBlock: "none",
      offers: "none",
      pendingChanges: "none",
    },
    blockVariant: null,
  });
});

test("the support panel renders problems and the consent flow", async (t) => {
  const { app, admin, d } = fixture(t, ["support"], {
    ...mailEnv,
    SUPPORT_CHAT_SCRIPT_URL: "https://chat.example/widget.js",
  });
  d.run(
    "insert into catalog_health(shop,attempted,completed,state) values(?,?,?,'ready')",
    shop,
    Date.now(),
    Date.now(),
  );
  variant(d, 11, { plan: "501" });
  check(d, 11, "disconnected");
  const page = await request(app)
    .get("/?shop=" + shop)
    .expect(200);
  const fragment = page.text.slice(
    page.text.indexOf('<section id="supportPanel"'),
  );
  const dom = new JSDOM(
    "<!doctype html><body><div id=wrap></div>" +
      fragment.slice(0, fragment.indexOf("</script>") + 9),
    { runScripts: "dangerously", url: "https://test.invalid/" },
  );
  const { window } = dom;
  const { body: data } = await admin({ action: "load" }).expect(200);
  const calls = [];
  const call = async (body) => {
    calls.push(body.action);
    return (await admin(body)).body;
  };
  const render = (view = data.features.support, extra = {}) =>
    window.psFeatures.support(
      window.document.getElementById("wrap"),
      view,
      { ...data, ...extra },
      call,
      async () => {},
    );
  render();
  render();
  const root = window.document.getElementById("supportPanel");
  assert.equal(root.hidden, false);
  assert.equal(root.querySelectorAll("li.support-problem").length, 1);
  assert.ok(root.textContent.includes("/apps/stock-options"));
  assert.ok(root.textContent.includes("wrong app proxy path"));
  const link = root.querySelector("li.support-problem a");
  assert.ok(
    link.href.startsWith("https://admin.shopify.com/store/demo/themes/"),
  );
  assert.equal(link.target, "_top");
  // Only a missing block gets the link that inserts one. Every other
  // repair opens the product template without adding a second block.
  const insert =
    "https://admin.shopify.com/store/demo/themes/current/editor?template=product&addAppBlockId=fixture/preorder&target=mainSection";
  assert.equal(data.theme, insert);
  const themeHref = (id) => {
    render({
      ...data.features.support,
      problems: [{ id, fix: "theme_editor", blocking: true }],
    });
    return root.querySelector("li.support-problem a").href;
  };
  assert.equal(themeHref("block_missing"), insert);
  for (const id of ["proxy_path", "block_hidden", "block_duplicate"])
    assert.equal(
      themeHref(id),
      "https://admin.shopify.com/store/demo/themes/current/editor?template=product",
    );
  render();

  // The merchant fixes the path in the theme editor and checks again.
  d.run("update placement_checks set outcome='verified'");
  const buttons = () => [...root.querySelectorAll("button")];
  const press = async (label) => {
    buttons()
      .find((button) => button.textContent === label)
      .click();
    for (let n = 0; n < 40; n++) await new Promise((r) => setTimeout(r, 10));
  };
  await press("Check again");
  assert.equal(root.querySelectorAll("li.support-problem").length, 0);
  assert.ok(
    root.querySelector("li[data-fixed]").textContent.startsWith("Fixed: "),
  );

  // Get help: the send button stays locked until the text was reviewed
  // and the consent box is ticked.
  const form = root.querySelector("form");
  form.querySelector('input[type="email"]').value = "owner@example.test";
  form.querySelector("textarea").value = "My button is missing on one page.";
  const sendButton = buttons().find((b) => b.textContent === "Send to support");
  assert.equal(sendButton.disabled, true);
  assert.equal(form.querySelector("section").hidden, true);
  await press("Review what will be sent");
  assert.equal(form.querySelector("section").hidden, false);
  assert.ok(form.querySelector("pre").textContent.includes("Store: " + shop));
  assert.ok(form.querySelector("strong").textContent.includes(inbox));
  assert.equal(sendButton.disabled, true);
  const box = form.querySelector('input[type="checkbox"]');
  box.checked = true;
  box.onchange();
  assert.equal(sendButton.disabled, false);
  // Editing after the review withdraws the consent.
  form.querySelector("textarea").oninput();
  assert.equal(box.checked, false);
  assert.equal(sendButton.disabled, true);
  await press("Review what will be sent");
  box.checked = true;
  box.onchange();
  await press("Send to support");
  assert.ok(root.textContent.includes("Your request number is"));
  assert.deepEqual(calls, [
    "supportRepair",
    "supportPreview",
    "supportPreview",
    "supportSend",
  ]);
  assert.equal(d.one("select state from support_tickets").state, "sent");

  // French, and a member of staff who is not the owner.
  render(
    { ...data.features.support, owner: false, chat: null },
    { preferences: { tour: { values: { language: "fr" } } } },
  );
  assert.equal(root.lang, "fr");
  assert.ok(root.textContent.includes("Aide et réparation"));
  assert.equal(root.querySelector("form").hidden, true);
  assert.ok(buttons().at(-1).hidden);
  // A failed load hides the panel.
  render({ failed: true });
  assert.equal(root.hidden, true);
  window.close();
});

// Fake credentials are assembled from pieces so that no string in this file
// has the shape of a real provider key.
const fake = (...parts) => parts.join("");

test("a message with buyer details or anything shaped like a credential is refused", async (t) => {
  const owner = "owner@example.test";
  const personal = [
    "Please look at the order of jane@buyer.example now",
    "The buyer called from +44 20 7946 0958 about the button.",
    "Call the customer back on (555) 010-4477 about it please.",
    "Order #10482 did not get the preorder tag, please check.",
    "La commande numéro 20931 est restée sans réponse du tout.",
    "El pedido 30417 no recibió el aviso de reposición ayer.",
  ];
  const secrets = [
    "My token is " + fake("shp", "at_", "0123456789abcdef0123456789abcdef"),
    "Resend key " + fake("re", "_", "AbCdEfGh12345678IjKlMnOp") + " fails",
    "Use " + fake("sk", "_live_", "51AbCdEfGh1234") + " to test it",
    "Authorization: " + fake("Bea", "rer ", "abcDEF123456ghiJKL789") + " ok",
    "Here it is: password: hunter2hunter2 for the admin",
    "Mi contraseña = tortuga-9912 para entrar al panel",
    "The key is " + fake("9f86d081884c7d65", "9a2feaa0c55ad015") + " ok",
    "JWT " +
      fake("eyJ", "hbGciOiJIUzI1", ".", "eyJzdWIiOiIxMjM0", ".", "abcd1234"),
  ];
  const fine = [
    "The preorder button does not show on my product page.",
    "Reply to owner@example.test please, I am the owner.",
    "Variant 45678901234567 shows the wrong ship date 2027-03-01.",
    "See https://demo.example/products/winter-jacket-2027-limited-edition-blue",
    "I have 3 offers and 120 signups waiting since 2026-12-01.",
  ];
  for (const message of personal)
    assert.equal(screen(message, owner), "personal_data", message);
  for (const message of secrets)
    assert.equal(screen(message, owner), "secret", message);
  for (const message of fine)
    assert.equal(screen(message, owner), null, message);

  // The same refusals through the real actions. Nothing is stored or sent.
  const { admin, d, sent } = fixture(t, ["support"], mailEnv);
  for (const [message, reason] of [
    [personal[1], "personal_data"],
    [personal[3], "personal_data"],
    [secrets[0], "secret"],
    [secrets[4], "secret"],
  ]) {
    const shown = await preview(admin, { message });
    assert.deepEqual(shown, { ok: false, reason });
    assert.equal(
      (await send(admin, { message }, "0".repeat(64))).reason,
      reason,
    );
  }
  assert.equal(sent.length, 0);
  assert.equal(d.one("select count(*) n from support_tickets").n, 0);
  // Every refusal has words in the three languages.
  for (const lang of ["en", "fr", "es"])
    for (const reason of ["personal_data", "secret"])
      assert.ok(copy[lang].reasons[reason].length > 20, lang + reason);
});

test("no configured credential and no stored buyer record can reach a ticket", async (t) => {
  const env = {
    ...mailEnv,
    RESEND_API_KEY: fake("re", "_fixture_", "provider_key_0001"),
    SHOPIFY_API_SECRET: fake("fixture", "-client-", "secret-0001"),
    PARTNER_TOKEN: fake("fixture", "-partner-", "token-0001"),
    RESEND_WEBHOOK_SECRET: fake("fixture", "-webhook-", "secret-0001"),
    TWILIO_AUTH_TOKEN: fake("fixture", "-twilio-", "token-0001"),
    SUPPORT_CHAT_SCRIPT_URL: "https://chat.example.test/widget.js",
  };
  const { admin, d, sent } = fixture(t, ["support"], env);
  variant(d, 21, { plan: "601", eta: "2027-04-01", title: "Buyer Named Coat" });
  check(d, 21, "verified");
  alert(d, 21, "recipient-hash-0001", { sent: Date.now() });
  alert(d, 21, "recipient-hash-0002");
  const shown = await preview(admin, { report });
  assert.equal(shown.ok, true);
  const mailed = await send(admin, { report }, shown.digest);
  assert.equal(mailed.state, "sent");
  const whole = JSON.stringify(sent.at(-1).body);
  for (const text of [shown.text, whole]) {
    for (const [name, value] of Object.entries(env))
      if (/KEY|SECRET|TOKEN/.test(name)) assert.ok(!text.includes(value), name);
    for (const part of [
      "recipient-hash",
      "sealed",
      "code-recipient",
      "Buyer Named Coat",
      "demo.example/products",
      "offline-secret",
      "chat.example.test",
    ])
      assert.ok(!text.includes(part), part);
  }
  // Only switch names leave the environment, never a value.
  assert.match(shown.text, /"switchesOn": \[\s*"FEATURE_SUPPORT"\s*\]/);

  // The final guard: a credential value anywhere in the text stops the ticket.
  assert.equal(carriesSecret(env, "x " + env.PARTNER_TOKEN + " y"), true);
  assert.equal(carriesSecret(env, shown.text), false);
  // Short ordinary values are not credentials.
  assert.equal(carriesSecret({ MODE_TOKEN: "test" }, "a test"), false);
});

test("consent covers the recipient and subject, and the mail is exactly what was shown", async (t) => {
  const { admin, sent } = fixture(t, ["support"], mailEnv);
  const shown = await preview(admin);
  assert.equal(shown.address, inbox);
  assert.equal(shown.subject, "[PreStockIt] storefront abcdefghijkl0001");
  // A digest of the text alone (what an older page would send) is not consent.
  const { createHash } = await import("node:crypto");
  const textOnly = createHash("sha256").update(shown.text).digest("hex");
  const stale = await send(admin, {}, textOnly);
  assert.equal(stale.reason, "changed");
  assert.equal(stale.subject, shown.subject);
  assert.equal(sent.length, 0);
  assert.equal((await send(admin, {}, shown.digest)).state, "sent");
  assert.equal(sent.length, 1);
  const { body } = sent[0];
  assert.deepEqual([].concat(body.to), [shown.address]);
  assert.equal(body.subject, shown.subject);
  assert.equal(body.text, shown.text);
  // Plain text only: no HTML part, no attachment, no copy to anyone else.
  for (const field of ["html", "attachments", "cc", "bcc"])
    assert.equal(body[field], undefined, field);

  // A different inbox at send time is a different consent.
  const moved = fixture(t, ["support"], mailEnv);
  const first = await preview(moved.admin);
  const other = fixture(t, ["support"], {
    ...mailEnv,
    SUPPORT_EMAIL: "other@example.test",
    QA_INBOX: "other@example.test",
  });
  const refused = await send(other.admin, {}, first.digest);
  assert.equal(refused.reason, "changed");
  assert.equal(refused.address, "other@example.test");
  assert.equal(other.sent.length, 0);
});

// The report attached to a ticket is read from the dashboard's own
// "Developer diagnostics" panel. This drives the real panel, not a stand-in,
// so a change to its report format that the server would silently drop
// (clientReport is strict) fails here.
test("the real Developer diagnostics panel yields a report the server accepts", async (t) => {
  const { readFileSync } = await import("node:fs");
  const { clientReport } = await import("./diagnostics.js");
  const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
  const { window } = new JSDOM(
    "<!doctype html><body><main></main><div id=wrap></div>" +
      read("../../diagnostics-admin.html") +
      read("./panel.html"),
    { runScripts: "dangerously", url: "https://test.invalid/" },
  );
  t.after(() => window.close());
  const now = Date.now();
  const data = {
    shop,
    canManagePlan: true,
    themeEditorAccess: "owner",
    canEdit: true,
    preferences: {},
    items: [],
    billing: { allowed: true, ending: false, mode: "Free plan verified" },
    catalogHealth: { state: "ready", attempted: now - 2500, completed: now },
    operations: { needsReview: [] },
    mail: true,
    webhookConfigured: true,
    ordersEnabled: true,
    reportFailed: false,
  };
  const main = window.document.querySelector("main");
  window.renderDiagnostics(main, data, () => true);
  const pane = window.diagnosticsPanel(data);
  assert.equal(pane?.id, "ps-developer-diagnostics");
  // A browser fires "toggle" when a script sets details.open. JSDOM does
  // not, so the same call is made here when the support panel opens it.
  let opened = 0;
  const proto = Object.getOwnPropertyDescriptor(
    window.HTMLDetailsElement.prototype,
    "open",
  );
  Object.defineProperty(pane, "open", {
    configurable: true,
    get: () => proto.get.call(pane),
    set(value) {
      const before = proto.get.call(pane);
      proto.set.call(pane, value);
      if (before !== Boolean(value)) {
        if (value) opened++;
        pane.ontoggle?.();
      }
    },
  });
  const bodies = [];
  const view = {
    owner: true,
    problems: [],
    address: inbox,
    chat: null,
    tickets: [],
    copy,
  };
  window.psFeatures.support(
    window.document.getElementById("wrap"),
    view,
    data,
    async (body) => {
      bodies.push(body);
      return { ok: true, problems: [] };
    },
    async () => {},
  );
  const again = [
    ...window.document.querySelectorAll("#supportPanel button"),
  ].find((button) => button.textContent === copy.en.checkAgain);
  again.click();
  for (let tries = 0; tries < 100 && !bodies.length; tries++)
    await new Promise((done) => setTimeout(done, 10));
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].action, "supportRepair");
  // The panel was opened to read it and closed again afterwards.
  assert.equal(opened, 1);
  assert.equal(pane.open, false);
  const parsed = clientReport.safeParse(bodies[0].report);
  assert.equal(parsed.success, true, JSON.stringify(bodies[0].report));
  assert.equal(parsed.data.ownerDashboard, "loaded");
  // Status codes only: every value is a short lowercase code.
  for (const value of Object.values(parsed.data))
    assert.match(value, /^[a-z_]{1,24}$/);

  // A staff member the dashboard gives no diagnostics panel sends none.
  const staffData = { ...data, canManagePlan: false };
  assert.equal(window.diagnosticsPanel(staffData), undefined);
});
