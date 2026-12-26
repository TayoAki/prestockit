// customers/data_request and customers/redact across every feature: what a
// feature holds about a buyer is exported, nothing about anyone else is,
// and the same records are gone after the erasure webhook.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import request from "supertest";
import { recipientDigest } from "../../alerts.js";
import { database, vault } from "../../db.js";
import { signLink } from "../../feature-kit.js";
import { privacyExport } from "../../privacy-export.mjs";
import { featureMigrations, loadFeatures } from "../../registry.js";
import { manageLink } from "../cancellation/link.js";
import * as meter from "../plans/meter.js";
import { settled } from "../quantity-caps/index.js";
import {
  buyer,
  featureNames,
  order,
  shop,
  wired,
} from "../_wiring/fixture.mjs";
import { coverage, featureRecords } from "./export.js";

const other = "other@example.test";
const number = "+14155550123";
const otherNumber = "+14155550199";

test("every table a feature creates is either exported or declared free of buyer data", async () => {
  const loaded = await loadFeatures(new URL("..", import.meta.url));
  const plain = new DatabaseSync(":memory:");
  const before = new Set(
    database(":memory:")
      .all("select name from sqlite_master where type='table'")
      .map(({ name }) => name),
  );
  plain.close();
  const d = database(":memory:", featureMigrations(loaded));
  const created = d
    .all("select name from sqlite_master where type='table'")
    .map(({ name }) => name)
    .filter(
      (name) =>
        !before.has(name) &&
        !name.startsWith("sqlite_") &&
        // The registry's own mail log: no address, subject or body.
        name !== "feature_mail",
    )
    .sort();
  assert.deepEqual(created, Object.keys(coverage).sort());
  // Every feature that the export covers also erases: it has an erase hook
  // for the customer or the order.
  const exported = new Set(
    Object.entries(coverage)
      .filter(([, section]) => section !== "none")
      .map(([table]) => table),
  );
  const prefix = (table) =>
    loaded
      .map(({ name }) => name)
      .sort((a, b) => b.length - a.length)
      .find((name) => table.startsWith(name.replaceAll("-", "_") + "_"));
  for (const table of exported) {
    const owner = prefix(table);
    assert.ok(owner, table + " has an owning feature");
    const erase = loaded.find(({ name }) => name === owner).feature.erase;
    assert.ok(
      erase?.customer || erase?.order,
      owner + " stores buyer or order data and needs an erase hook",
    );
  }
});

function seed(f, who, orderId, phone, { link = true } = {}) {
  const { d, v, env } = f;
  const now = Date.now();
  const recipient = recipientDigest(env.DATA_KEY, shop, who);
  const run = (sql, ...args) => d.run(sql, ...args);
  const tag = (parts) =>
    createHmac("sha256", env.DATA_KEY)
      .update(JSON.stringify(parts))
      .digest("hex")
      .slice(0, 40);
  // deposits
  run(
    `INSERT INTO deposits_orders(shop,order_id,plan,mode,state,currency,total,paid,refunded,owed,agreed,due,next,created,updated)
     VALUES(?,?,'501','date','scheduled','EUR','100.00','20.00','0.00','80.00',?,?,?,?,?)`,
    shop,
    orderId,
    now,
    now,
    now + 86400000,
    now,
    now,
  );
  run(
    "INSERT INTO deposits_events(shop,order_id,at,kind,detail) VALUES(?,?,?,?,?)",
    shop,
    orderId,
    now,
    "deposit",
    JSON.stringify({ amount: "20.00" }),
  );
  // plans
  meter.recordUsage(d, shop, "orders", orderId, now - 1000, now);
  run(
    "INSERT OR IGNORE INTO plans_events(shop,order_id,received) VALUES(?,?,?)",
    shop,
    orderId,
    now,
  );
  // sms
  run(
    `INSERT INTO sms_subs(shop,id,tag,phone,locale,country,consent,created)
     VALUES(?,'101',?,?,'en','US','sms-restock-v1',?)`,
    shop,
    tag(["sms-phone-v1", shop, phone]),
    v.seal(shop, phone),
    now,
  );
  run(
    `INSERT INTO sms_messages(mid,shop,kind,ref,tag,payload,country,segments,cost_micros,period,charged,state,started,created,updated)
     VALUES(?,?,'restock','101',?,?,'US',1,8000,'2026-12',1,'delivered',?,?,?)`,
    "mid-" + orderId,
    shop,
    tag(["sms-phone-v1", shop, phone]),
    v.seal(shop, { phone, body: "SECRET-BODY" }),
    now,
    now,
    now,
  );
  run(
    "INSERT OR IGNORE INTO sms_orders(shop,order_id,queued) VALUES(?,?,?)",
    shop,
    orderId,
    now,
  );
  run(
    "INSERT OR IGNORE INTO sms_delay_texts(shop,key,order_id,state,queued) VALUES(?,?,?,'done',?)",
    shop,
    "notice-" + orderId,
    orderId,
    now,
  );
  run(
    "INSERT OR IGNORE INTO sms_order_links(code,shop,order_id,created) VALUES(?,?,?,?)",
    "LINKCODE-" + orderId,
    shop,
    orderId,
    now,
  );
  // fulfillment
  run(
    `INSERT INTO fulfillment_jobs(shop,id,kind,digest,total,created,updated)
     VALUES(?,?,'hold','digest',1,?,?)`,
    shop,
    "job-" + orderId,
    now,
    now,
  );
  run(
    `INSERT INTO fulfillment_targets(shop,job,seq,order_tag,payload,state,updated)
     VALUES(?,?,0,?,?,'done',?)`,
    shop,
    "job-" + orderId,
    signLink(env, "fulfillment", ["order", shop, orderId]),
    v.seal(shop, { id: orderId }),
    now,
  );
  // alert-triggers
  run(
    `INSERT INTO alert_triggers_followups(shop,code,id,recipient,email,created,count,opted_at,opted_max,opted_hours)
     VALUES(?,?,'101',?,?,?,1,?,2,48)`,
    shop,
    "followup-" + orderId,
    recipient,
    v.seal(shop, who),
    now,
    now + 1000,
  );
  run(
    `INSERT INTO alert_triggers_waitlist(shop,kind,product,recipient,email,code,created)
     VALUES(?,'launch','9',?,?,?,?)`,
    shop,
    recipient,
    v.seal(shop, who),
    "waitlist-" + orderId,
    now,
  );
  // A second waitlist request that still awaits the buyer's confirmation
  // by email (double opt-in). Its sealed confirmation mail is never exported.
  run(
    `INSERT INTO alert_triggers_waitlist(shop,kind,product,recipient,email,code,created,pending,confirm_message,confirm_state)
     VALUES(?,'any','8',?,?,?,?,1,?,'pending')`,
    shop,
    recipient,
    v.seal(shop, who),
    "waiting-" + orderId,
    now,
    v.seal(shop, "CONFIRMATION-MAIL-BODY"),
  );
  // waitlist-import
  run(
    `INSERT INTO waitlist_import_seen(shop,id,recipient,opted_in_at,batch,imported_at)
     VALUES(?,'101',?,?,'batch',?)`,
    shop,
    recipient,
    now - 5000,
    now,
  );
  // attribution
  run(
    `INSERT INTO attribution_matches(shop,order_tag,id,recipient,alert_tag,units,amount,currency,alert_sent,ordered,created)
     VALUES(?,?,'101',?,?,1,40000,'EUR',?,?,?)`,
    shop,
    signLink(env, "attribution", ["order", shop, orderId]),
    recipient,
    "alert-" + orderId,
    now - 2000,
    now - 1000,
    now,
  );
  // marketing
  for (const provider of ["klaviyo", "omnisend", "mailchimp"])
    run(
      `INSERT INTO ${provider}_outbox(shop,kind,dedupe,recipient,order_id,payload,state,at,created,updated)
       VALUES(?,'subscribe',?,?,NULL,?,'pending',?,?,?)`,
      shop,
      "dedupe-" + orderId,
      recipient,
      v.seal(shop, { email: who }),
      now,
      now,
      now,
    );
  run(
    "INSERT OR IGNORE INTO klaviyo_inbox(shop,topic,ref,order_id,received) VALUES(?,'orders/paid',?,?,?)",
    shop,
    "gid://shopify/Order/" + orderId,
    orderId,
    now,
  );
  // flow
  run(
    `INSERT INTO flow_outbox(shop,topic,dedupe,payload,state,created,updated,order_ref,recipient)
     VALUES(?,'restock_alert_delivery',?,?,'queued',?,?,NULL,?)`,
    shop,
    "flow-" + orderId,
    v.seal(shop, { email: who }),
    now,
    now,
    recipient,
  );
  run(
    "INSERT OR IGNORE INTO flow_orders(shop,order_id,kind,queued) VALUES(?,?,'placed',?)",
    shop,
    orderId,
    now,
  );
  // channels
  run(
    `INSERT INTO channels_handoffs(shop,key,id,recipient,payload,state,created,updated)
     VALUES(?,?,'101',?,?,'pending',?,?)`,
    shop,
    "handoff-" + orderId,
    recipient,
    v.seal(shop, who),
    now,
    now,
  );
  // cancellation: a link was issued for the order.
  if (link) manageLink({ d, env }, shop, orderId);
}

test("the export holds every feature's records for this buyer and nobody else's, and erasure removes them", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "privacy-features-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  t.after(settled);
  const file = join(dir, "store.db");
  const lamp = (id) => {
    const o = order(id, [
      { n: id, title: "Lamp · Brass", price: "40.00", quantity: 2, plan: 501 },
    ]);
    o.lines[0].variant = "10";
    return o;
  };
  const f = wired(t, featureNames, [lamp(5001), lamp(6001)], {
    env: { DB_PATH: file },
    http: {
      "partners.shopify.com": async () => new Response("", { status: 503 }),
      "a.klaviyo.com": async () => new Response(null, { status: 202 }),
      "us1.api.mailchimp.com": async () => Response.json({}),
      "api.omnisend.com": async () => Response.json({}),
    },
  });
  const { d, env } = f;
  d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group)
     values(?,'101','Mug',?,0,'DENY',0,1,0)`,
    shop,
    "https://" + shop + "/products/mug",
  );
  d.run(
    `insert into items(shop,id,title,url,stock,policy,plan,groupid,eta,planonly,variant_count,has_group,product_gid)
     values(?,'10','Lamp · Brass',?,0,'CONTINUE','501','gid://shopify/SellingPlanGroup/54','2027-03-01',1,1,1,'gid://shopify/Product/9')`,
    shop,
    "https://" + shop + "/products/lamp",
  );
  d.run(
    `INSERT INTO quantity_caps_rules(shop,id,cap,per_order,hold_back,source,started,updated)
     VALUES(?,'10',50,NULL,0,'backorder',?,?)`,
    shop,
    Date.now() - 3600000,
    Date.now(),
  );

  // Records made by the features' own code paths, for our buyer.
  await f
    .admin({
      action: "signupSave",
      confirm: "off",
      consent: true,
      askName: true,
      rejoin: false,
      saveCustomers: false,
      consentText: { en: "Send me offers.", fr: "", es: "" },
    })
    .expect(200);
  await f
    .proxy("f/signup/subscribe", {
      id: "101",
      email: buyer,
      version: 2,
      name: "Ana",
      consent: true,
    })
    .expect(202);
  const alert = d.one("select code from alerts where shop=?", shop);
  d.run(
    `INSERT INTO waitlist_import_provenance(shop,code,source,opted_in_at,batch,line,imported_at)
     VALUES(?,?,'restock_form',?,'batch',3,?)`,
    shop,
    alert.code,
    Date.now() - 5000,
    Date.now(),
  );
  d.run(
    "INSERT INTO markets_signups(shop,code,market,country,created) VALUES(?,?,'europe','FR',?)",
    shop,
    alert.code,
    Date.now(),
  );
  for (const id of [5001, 6001])
    await f
      .hook("orders/create", {
        id,
        created_at: new Date(f.state.placed).toISOString(),
        line_items: [{ variant_id: 10, quantity: 2 }],
      })
      .expect(200);
  await f
    .hook("orders/paid", {
      id: 5001,
      admin_graphql_api_id: "gid://shopify/Order/5001",
      customer: { id: 7 },
    })
    .expect(200);
  await settled();
  // Rows for the buyer, and the same kinds of rows for somebody else.
  seed(f, buyer, "5001", number);
  seed(f, other, "6001", otherNumber);
  // The buyer cancels order 5001 through the portal.
  await request(f.app)
    .post(new URL(manageLink({ d, env }, shop, "5001")).pathname)
    .expect(303);
  await settled();

  d.run(
    "INSERT INTO cancellation_authority(shop,order_id,proof,created) VALUES(?,?,?,?)",
    shop,
    "5001",
    vault(Buffer.from(env.DATA_KEY, "base64")).seal(shop, {
      shop,
      order: "5001",
      placed: 12345,
      revision: "never-export-merchant-evidence",
    }),
    Date.now(),
  );
  const customer = { id: 7, email: buyer, phone: number };
  await f
    .hook("customers/data_request", {
      shop_domain: shop,
      customer,
      data_request: { id: 31 },
      orders_requested: [5001],
    })
    .expect(200);
  const output = join(dir, "export.json");
  privacyExport(file, env.DATA_KEY, shop, "31", output);
  const raw = readFileSync(output, "utf8");
  const report = JSON.parse(raw);
  assert.equal(report.incompleteFeatureSections, undefined);
  const kinds = Object.fromEntries(
    Object.entries(report.features).map(([section, records]) => [
      section,
      [...new Set(records.map(({ kind }) => kind))].sort(),
    ]),
  );
  assert.deepEqual(kinds, {
    alertTriggers: [
      "any_option_waitlist_signup",
      "launch_waitlist_signup",
      "restock_reminders",
    ],
    attribution: ["order_after_restock_alert"],
    cancellation: [
      "cancellation",
      "manage_link_issued",
      "preorder_cancellation_coverage",
    ],
    channels: ["preorder_link_sent_from_point_of_sale"],
    deposits: ["deposit_order"],
    flow: ["shopify_flow_event", "shopify_flow_order_check"],
    fulfillment: ["fulfillment_action"],
    marketing: ["marketing_event_waiting", "marketing_list_subscription"],
    markets: ["restock_alert_market"],
    orderConfirmations: ["order_confirmation_email"],
    planUsage: ["metered_preorder_order", "order_waiting_to_be_counted"],
    quantityCaps: ["capped_order"],
    signup: ["signup_profile"],
    textMessages: [
      "text_alert",
      "text_alert_signup",
      "text_confirmation_check",
      "text_delay_notice_check",
      "text_manage_link",
    ],
    waitlistImport: ["import_memory", "imported_waitlist_request"],
  });
  // Every section the coverage table promises is present.
  assert.deepEqual(
    Object.keys(report.features).sort(),
    [...new Set(Object.values(coverage))]
      .filter((section) => section !== "none")
      .sort(),
  );
  const reminder = report.features.alertTriggers.find(
    (row) => row.kind === "restock_reminders",
  );
  assert.equal(reminder.status, "waiting");
  assert.equal(reminder.optedInAtMs, reminder.startedAtMs + 1000);
  assert.equal(reminder.maximumReminders, 2);
  assert.equal(reminder.minimumHoursBetweenReminders, 48);
  // Content, where it matters.
  // The buyer sees which waitlist request is still unconfirmed, and nothing
  // of the stored confirmation mail.
  const waitlist = report.features.alertTriggers.filter(({ kind }) =>
    kind.endsWith("waitlist_signup"),
  );
  assert.deepEqual(
    waitlist.map(({ kind, awaitingConfirmation }) => [
      kind,
      awaitingConfirmation,
    ]),
    [
      ["launch_waitlist_signup", undefined],
      ["any_option_waitlist_signup", true],
    ],
  );
  assert.doesNotMatch(raw, /CONFIRMATION-MAIL-BODY|confirm_message|waiting-/);
  const profile = report.features.signup[0];
  assert.equal(profile.firstName, "Ana");
  assert.equal(profile.marketingConsent.text, "Send me offers.");
  const cancelled = report.features.cancellation.find(
    ({ kind }) => kind === "cancellation",
  );
  assert.equal(cancelled.orderId, "5001");
  assert.equal(cancelled.orderName, "#5001");
  assert.equal(cancelled.refundAmount, "80.00");
  // The cancelled order no longer holds any capped unit.
  assert.equal(report.features.quantityCaps[0].orderId, "5001");
  assert.deepEqual(report.features.quantityCaps[0].units, []);
  assert.equal(report.features.deposits[0].timeline[0].event, "deposit");
  assert.equal(report.features.marketing.length, 4);
  assert.deepEqual(
    (({ requestedAtMs, ...rest }) => rest)(report.features.markets[0]),
    {
      kind: "restock_alert_market",
      variantId: "101",
      market: "europe",
      country: "FR",
    },
  );
  // Nobody else's records, and nothing that grants access or identifies a
  // row internally.
  assert.doesNotMatch(raw, /6001|other@example|4155550199/);
  assert.doesNotMatch(
    raw,
    /SECRET-BODY|LINKCODE|dedupe|nonce|order_tag|"tag"|"mid/,
  );
  const nonce = d.one(
    "select nonce from cancellation_links where order_id='5001'",
  ).nonce;
  assert.ok(!raw.includes(nonce));
  assert.ok(!raw.includes(recipientDigest(env.DATA_KEY, shop, buyer)));
  assert.ok(!raw.includes(alert.code));
  assert.ok(!raw.includes("never-export-merchant-evidence"));

  // The erasure webhook, with the same subject, removes all of it.
  await f
    .hook("customers/redact", {
      shop_domain: shop,
      customer,
      orders_to_redact: [5001],
    })
    .expect(200);
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  const subject = (who, phone, id, orders) => ({
    email: who,
    phone,
    customerId: id,
    orders,
  });
  assert.deepEqual(
    featureRecords(db, env.DATA_KEY, shop, subject(buyer, number, 7, ["5001"])),
    { records: {}, incomplete: [] },
  );
  // The other buyer's records are untouched by it.
  const kept = featureRecords(
    db,
    env.DATA_KEY,
    shop,
    subject(other, otherNumber, 8, ["6001"]),
  );
  assert.deepEqual(kept.incomplete, []);
  for (const section of [
    "alertTriggers",
    "attribution",
    "cancellation",
    "channels",
    "deposits",
    "flow",
    "fulfillment",
    "marketing",
    "planUsage",
    "quantityCaps",
    "textMessages",
    "waitlistImport",
  ])
    assert.ok(kept.records[section]?.length, section + " kept for the other");
});

test("an older database without feature tables exports as before", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "privacy-plain-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "plain.db");
  database(file);
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  assert.deepEqual(
    featureRecords(db, Buffer.alloc(32, 4).toString("base64"), shop, {
      email: buyer,
      phone: number,
      customerId: 7,
      orders: ["5001", "not-an-order"],
    }),
    { records: {}, incomplete: [] },
  );
});

test("a data request keeps the customer's phone number only when text message records can exist", async (t) => {
  const stored = async (f, id) => {
    await f
      .hook("customers/data_request", {
        shop_domain: shop,
        customer: { id: 7, email: buyer, phone: "+1 (415) 555-0100" },
        data_request: { id },
        orders_requested: [],
      })
      .expect(200);
    const row = f.d.one(
      "select payload from requests where shop=? and id=?",
      shop,
      String(id),
    );
    return vault(Buffer.from(f.env.DATA_KEY, "base64")).open(shop, row.payload)
      .customer;
  };
  // Text messages off and nothing stored: the request is what it was
  // before the feature existed.
  const off = wired(t, featureNames, [], { env: { FEATURE_SMS: "0" } });
  assert.deepEqual(await stored(off, 41), { id: 7, email: buyer });
  // Rows written while the feature was on stay exportable after it is off.
  off.d.run(
    `INSERT INTO sms_subs(shop,id,tag,phone,locale,country,consent,created)
     VALUES(?,?,?,?,?,?,?,?)`,
    shop,
    "101",
    "tag",
    "sealed",
    "en",
    "US",
    "{}",
    Date.now(),
  );
  assert.deepEqual(await stored(off, 42), {
    id: 7,
    email: buyer,
    phone: "+14155550100",
  });
  // Switched on: the number is kept, because records may be written later.
  const on = wired(t, featureNames, []);
  assert.equal((await stored(on, 43)).phone, "+14155550100");
  // A build without the feature at all (no sms tables) keeps none.
  const none = wired(t, ["cancellation"], []);
  assert.deepEqual(await stored(none, 44), { id: 7, email: buyer });
});

test("reminder exports distinguish offers from consent and never invent it for older snapshots", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const key = Buffer.alloc(32, 4).toString("base64");
  const digest = recipientDigest(key, shop, buyer);
  db.exec(`create table alert_triggers_followups(shop text,recipient text,code text,id text,
         created integer,count integer,last integer,state text,email text,message text)`);
  const insert = db.prepare(`insert into alert_triggers_followups
      values(?,?,'private-code',?,100,0,null,'waiting','sealed-email','sealed-message')`);
  insert.run(shop, digest, "101");
  insert.run(shop, recipientDigest(key, shop, other), "102");
  insert.run("another.myshopify.com", digest, "103");
  const records = () => featureRecords(db, key, shop, { email: buyer });
  const historical = {
    kind: "restock_reminders",
    variantId: "101",
    status: "waiting",
    remindersSent: 0,
    startedAtMs: 100,
  };
  const expected = (record) => ({
    records: { alertTriggers: [record] },
    incomplete: [],
  });
  assert.deepEqual(records(), expected(historical));
  db.exec(`alter table alert_triggers_followups add column opted_at integer;
           alter table alert_triggers_followups add column opted_hours integer;
           alter table alert_triggers_followups add column opted_max integer;`);
  assert.deepEqual(records(), expected({ ...historical, status: "offered" }));
  db.exec(
    `update alert_triggers_followups set opted_at=120,opted_hours=6,opted_max=2`,
  );
  assert.deepEqual(
    records(),
    expected({
      ...historical,
      optedInAtMs: 120,
      maximumReminders: 2,
      minimumHoursBetweenReminders: 6,
    }),
  );
});
