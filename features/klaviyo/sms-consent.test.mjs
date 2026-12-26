// SMS marketing consent for Klaviyo (sms.js): the storefront record, the
// subscribe with read-back, opt-outs in both directions and restock events.
// Klaviyo is the recording transport of the shared fixture.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fixture, shop } from "../_marketing/fixture.mjs";
import { featureRecords } from "../_privacy/export.js";
import {
  expireSms,
  klaviyoRestockText,
  migrateSms,
  smsClock,
  smsConsentText,
  smsConsentVersion,
  smsStopTag,
  smsTag,
} from "./sms.js";

const apiKey = "pk_" + "0".repeat(32); // Synthetic credential for the local transport.
const host = "https://a.klaviyo.com/api";
const phone = "+15005550006";
const other = "+15005550007";
const minute = 60000;
const day = 86400000;
const signed = "?shop=" + shop + "&signature=good";
const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

// A small Klaviyo: profiles by number with their SMS consent, and every
// write recorded. doubleOptIn keeps a subscribe unconfirmed.
function klaviyoWorld({ doubleOptIn = false } = {}) {
  const world = {
    consent: new Map(),
    subscribes: [],
    unsubscribes: [],
    events: [],
    reads: 0,
    fail: null,
  };
  world.respond = (call) => {
    if (call.method === "GET" && call.url === host + "/accounts")
      return {
        status: 200,
        body: { data: [{ id: "A1", attributes: {} }] },
      };
    const one = /\/lists\/([^/?]+)\?fields\[list\]=name$/.exec(call.url);
    if (one)
      return {
        status: 200,
        body: { data: { type: "list", id: one[1], attributes: { name: "L" } } },
      };
    const kind = call.url.startsWith(host + "/profiles?")
      ? "read"
      : call.url === host + "/profile-subscription-bulk-create-jobs"
        ? "subscribe"
        : call.url === host + "/profile-subscription-bulk-delete-jobs"
          ? "unsubscribe"
          : call.url === host + "/events"
            ? "event"
            : null;
    if (!kind) throw Error("Unexpected provider request");
    const failure = world.fail?.(kind, call);
    if (failure === "lost") throw Error("offline");
    if (failure) return failure;
    if (kind === "read") {
      world.reads++;
      const url = new URL(call.url);
      const number = /^equals\(phone_number,"(\+\d+)"\)$/.exec(
        url.searchParams.get("filter"),
      )[1];
      assert.equal(
        url.searchParams.get("additional-fields[profile]"),
        "subscriptions",
      );
      const consent = world.consent.get(number);
      return {
        status: 200,
        body: {
          data: consent
            ? [
                {
                  type: "profile",
                  id: "P1",
                  attributes: {
                    phone_number: number,
                    subscriptions: { sms: { marketing: { consent } } },
                  },
                },
              ]
            : [],
        },
      };
    }
    const profiles = call.body.data.attributes.profiles?.data ?? [];
    if (kind === "subscribe") {
      world.subscribes.push(call.body);
      for (const p of profiles)
        world.consent.set(
          p.attributes.phone_number,
          doubleOptIn ? "NEVER_SUBSCRIBED" : "SUBSCRIBED",
        );
    } else if (kind === "unsubscribe") {
      world.unsubscribes.push(call.body);
      for (const p of profiles)
        world.consent.set(p.attributes.phone_number, "UNSUBSCRIBED");
    } else world.events.push(call.body.data.attributes);
    return { status: 202 };
  };
  return world;
}

async function connected(t, { settings = {}, world, flags, list } = {}) {
  world ??= klaviyoWorld();
  const start = Date.now();
  let offset = 0;
  smsClock.now = () => start + offset;
  t.after(() => (smsClock.now = () => Date.now()));
  const f = fixture(t, "klaviyo", {
    respond: world.respond,
    flags: { SMS_QA_PHONE: phone, ...flags },
  });
  await f.admin({ action: "klaviyoConnect", apiKey }).expect(200, { ok: true });
  await f
    .admin({
      action: "klaviyoSave",
      listId: list ?? null,
      smsMarketing: true,
      ...settings,
    })
    .expect(200, { ok: true });
  f.calls.length = 0;
  // One sold-out variant the storefront can ask about.
  const item = (id, stock = 0) =>
    f.d.run(
      `insert into items(shop,id,title,url,stock,product_gid,eta) values(?,?,?,?,?,?,?)
       on conflict(shop,id) do update set stock=excluded.stock`,
      shop,
      id,
      "Linen Shirt",
      "https://demo.example/products/linen-shirt",
      stock,
      "gid://shopify/Product/77",
      "2030-05-01",
    );
  item("9001");
  const live = new Set();
  f.shopify((query, variables) =>
    /ConfirmAvailability/.test(query)
      ? {
          nodes: variables.ids.map((id) =>
            live.has(id.split("/").pop())
              ? {
                  id,
                  sellableOnlineQuantity: 4,
                  inventoryItem: { tracked: true },
                  product: {
                    status: "ACTIVE",
                    requiresSellingPlan: false,
                    onlineStoreUrl: "https://demo.example/products/x",
                    publishedAt: null,
                  },
                }
              : null,
          ),
        }
      : null,
  );
  const consent = (body = {}) =>
    request(f.app)
      .post("/proxy/f/klaviyo/sms/consent" + signed)
      .send({
        id: "9001",
        phone,
        consent: smsConsentVersion,
        wording: "en",
        locale: "en-US",
        ...body,
      });
  return {
    ...f,
    world,
    item,
    consent,
    restock(id) {
      item(id, 5);
      live.add(id);
    },
    advance: (ms) => (offset += ms),
    row: (number = phone) =>
      f.d.one(
        "select * from klaviyo_sms_consent where shop=? and tag=?",
        shop,
        smsTag(f.env, shop, number),
      ),
    watches: () =>
      f.d.one(
        "select count(*) n from klaviyo_sms_watch where shop=? and state<>'done'",
        shop,
      ).n,
  };
}

test("the consent box is offered only when the owner switched it on", async (t) => {
  const f = await connected(t, { settings: { smsMarketing: false } });
  const config = () =>
    request(f.app).get("/proxy/f/klaviyo/sms/config" + signed);
  assert.deepEqual((await config().expect(200)).body, {
    enabled: false,
    consent: smsConsentVersion,
  });
  await f.consent().expect(503, { error: "unavailable" });
  assert.equal(f.row(), undefined);
  await f
    .admin({ action: "klaviyoSave", smsMarketing: true })
    .expect(200, { ok: true });
  assert.equal((await config().expect(200)).body.enabled, true);
  // A rejected key hides it again: nothing could be subscribed.
  f.d.run("update klaviyo_account set status='error' where shop=?", shop);
  assert.equal((await config().expect(200)).body.enabled, false);
  // An unsigned request never reaches the route.
  await request(f.app)
    .get("/proxy/f/klaviyo/sms/config?shop=" + shop + "&signature=bad")
    .expect((res) => assert.notEqual(res.status, 200));
});

test("the routes do not exist with the flag off, and nothing is collected", async (t) => {
  const f = fixture(t, "klaviyo", { flags: { FEATURE_KLAVIYO: "0" } });
  await request(f.app)
    .get("/proxy/f/klaviyo/sms/config" + signed)
    .expect(404);
  await request(f.app)
    .post("/proxy/f/klaviyo/sms/consent" + signed)
    .send({ id: "9001", phone, consent: smsConsentVersion, wording: "en" })
    .expect(404);
  await f.work();
  assert.equal(f.calls.length, 0);
});

test("consent is recorded with time, wording version, language and source, the number sealed", async (t) => {
  const f = await connected(t);
  // Anything but the exact wording version is refused: an unticked box
  // sends no request at all, and stale wording cannot create a record.
  await f.consent({ consent: "klaviyo-sms-marketing-v0" }).expect(400);
  await f.consent({ consent: true }).expect(400);
  await f.consent({ wording: "de" }).expect(400);
  await f.consent({ extra: 1 }).expect(400);
  await f.consent({ phone: "555 0100" }).expect(400, {
    error: "invalid_phone",
  });
  await f.consent({ id: "424242" }).expect(409, { error: "not_waiting" });
  // Outside production only the test number is recorded.
  await f.consent({ phone: other }).expect(403, { error: "test_only" });
  assert.equal(f.row(), undefined);

  await f
    .consent({ phone: "+1 (500) 555-0006", wording: "fr", locale: "fr-CA" })
    .expect(202, { accepted: true });
  const row = f.row();
  assert.equal(row.state, "new");
  assert.equal(row.version, smsConsentVersion);
  assert.equal(row.wording, "fr");
  assert.equal(row.locale, "fr-CA");
  assert.equal(row.source, "restock_text_block");
  assert.equal(row.at, smsClock.now());
  assert.equal(f.v.open(shop, row.phone), phone);
  // Nothing in the row or the logs shows the number.
  assert.ok(!JSON.stringify(row).includes("5005550006"));
  assert.ok(!f.lines.join("\n").includes("5005550006"));
  assert.equal(f.watches(), 1);
  // A repeat keeps the first record and its time.
  f.advance(5000);
  await f.consent().expect(202, { accepted: true });
  assert.equal(f.row().at, row.at);
  assert.equal(f.row().wording, "fr");
  assert.equal(f.watches(), 1);
  assert.equal(f.calls.length, 0);
});

test("a consenting number is subscribed once and confirmed by reading the profile back", async (t) => {
  const f = await connected(t, { list: "LISTA1" });
  await f.consent().expect(202);
  await f.work();
  // Read first, then one subscribe.
  assert.equal(f.world.reads, 1);
  assert.deepEqual(f.world.subscribes, [
    {
      data: {
        type: "profile-subscription-bulk-create-job",
        attributes: {
          custom_source: "PreStockIt restock text signup",
          profiles: {
            data: [
              {
                type: "profile",
                attributes: {
                  phone_number: phone,
                  subscriptions: {
                    sms: { marketing: { consent: "SUBSCRIBED" } },
                  },
                },
              },
            ],
          },
        },
        relationships: { list: { data: { type: "list", id: "LISTA1" } } },
      },
    },
  ]);
  const call = f.calls.find((c) => c.method === "POST");
  assert.equal(call.headers.revision, "2026-10-15");
  assert.equal(call.headers.Authorization, "Klaviyo-API-Key " + apiKey);
  assert.equal(f.row().state, "sent");
  // The read-back waits a minute.
  await f.work();
  assert.equal(f.world.reads, 1);
  f.advance(minute + 1);
  await f.work();
  assert.equal(f.world.reads, 2);
  assert.equal(f.row().state, "subscribed");
  for (let i = 0; i < 3; i++) await f.work();
  assert.equal(f.world.subscribes.length, 1);
  const view = (await f.load()).features.klaviyo;
  assert.deepEqual(view.sms, {
    pending: 0,
    subscribed: 1,
    ended: 0,
    waiting: 1,
  });
  assert.equal(view.settings.smsMarketing, true);
  assert.ok(!JSON.stringify(view).includes("5005550006"));
});

test("without a list the subscribe names none, and an already subscribed number is not subscribed again", async (t) => {
  const f = await connected(t);
  f.world.consent.set(phone, "SUBSCRIBED");
  await f.consent().expect(202);
  await f.work();
  assert.equal(f.world.subscribes.length, 0);
  assert.equal(f.row().state, "subscribed");

  const g = await connected(t);
  await g.consent().expect(202);
  await g.work();
  assert.equal(g.world.subscribes[0].data.relationships, undefined);
});

test("a lost subscribe answer is settled by reading, never by subscribing again", async (t) => {
  for (const failure of ["lost", { status: 503 }]) {
    const f = await connected(t);
    await f.consent().expect(202);
    // The request arrives at Klaviyo, the answer does not.
    f.world.fail = (kind, call) => {
      if (kind !== "subscribe") return null;
      f.world.subscribes.push(call.body);
      f.world.consent.set(phone, "SUBSCRIBED");
      return failure;
    };
    await f.work();
    assert.equal(f.row().state, "uncertain");
    f.world.fail = null;
    f.advance(minute + 1);
    await f.work();
    assert.equal(f.row().state, "subscribed");
    assert.equal(f.world.subscribes.length, 1);
  }
  // The request never arrived: the record ends unconfirmed after two days
  // and still was sent once only.
  const f = await connected(t);
  await f.consent().expect(202);
  f.world.fail = (kind) => (kind === "subscribe" ? "lost" : null);
  await f.work();
  f.world.fail = null;
  for (let i = 0; i < 12; i++) {
    f.advance(6 * 3600000 + 1);
    await f.work();
  }
  assert.equal(f.world.subscribes.length, 0);
  const row = f.row();
  assert.equal(row.state, "ended");
  assert.equal(row.reason, "unconfirmed");
  assert.equal(row.phone, null);
  assert.equal(f.watches(), 0);
});

test("a throttled subscribe is a definite refusal and is tried again; a rejected key pauses", async (t) => {
  const f = await connected(t);
  await f.consent().expect(202);
  let refusals = 0;
  f.world.fail = (kind) =>
    kind === "subscribe" && refusals++ === 0
      ? { status: 429, headers: { "Retry-After": "120" } }
      : null;
  await f.work();
  assert.equal(f.row().state, "new");
  assert.equal(f.row().attempts, 1);
  await f.work();
  assert.equal(f.world.subscribes.length, 0);
  f.advance(121000);
  await f.work();
  assert.equal(f.world.subscribes.length, 1);
  assert.equal(f.row().state, "sent");

  const g = await connected(t);
  await g.consent().expect(202);
  g.world.fail = (kind) => (kind === "subscribe" ? { status: 401 } : null);
  await g.work();
  assert.equal(g.row().state, "new");
  assert.equal(g.row().attempts, 0);
  assert.equal(
    g.d.one("select status from klaviyo_account where shop=?", shop).status,
    "error",
  );
  // Nothing is requested while the key is rejected.
  g.calls.length = 0;
  await g.work();
  assert.equal(g.calls.length, 0);
});

test("a key that cannot read profiles shows its own error and does not pause the account", async (t) => {
  const f = await connected(t);
  await f.consent().expect(202);
  f.world.fail = (kind) => (kind === "read" ? { status: 403 } : null);
  await f.work();
  assert.equal(f.world.subscribes.length, 0);
  assert.equal(f.row().state, "new");
  assert.deepEqual(
    {
      ...f.d.one("select status,error from klaviyo_account where shop=?", shop),
    },
    { status: "connected", error: "sms_scope" },
  );
  // A revoked key (401) is not a missing scope: the account pauses.
  f.advance(10 * minute);
  f.world.fail = (kind) => (kind === "read" ? { status: 401 } : null);
  await f.work();
  assert.equal(
    f.d.one("select status from klaviyo_account where shop=?", shop).status,
    "error",
  );
});

test("a number that unsubscribed at Klaviyo is never subscribed from the form", async (t) => {
  const f = await connected(t);
  f.world.consent.set(phone, "UNSUBSCRIBED");
  await f.consent().expect(202);
  await f.work();
  assert.equal(f.world.subscribes.length, 0);
  let row = f.row();
  assert.equal(row.state, "ended");
  assert.equal(row.reason, "klaviyo");
  assert.equal(row.phone, null);
  // Ticking the box again changes nothing, today or next month.
  f.advance(40 * day);
  await f.consent().expect(202, { accepted: true });
  await f.work();
  row = f.row();
  assert.equal(row.state, "ended");
  assert.equal(f.world.subscribes.length, 0);
});

test("double opt-in: no event until Klaviyo shows the number as subscribed", async (t) => {
  const f = await connected(t, { world: klaviyoWorld({ doubleOptIn: true }) });
  await f.consent().expect(202);
  await f.work();
  f.restock("9001");
  f.advance(minute + 1);
  await f.work();
  assert.equal(f.row().state, "sent");
  assert.equal(f.world.events.length, 0);
  // The buyer answers Klaviyo's confirmation text.
  f.world.consent.set(phone, "SUBSCRIBED");
  f.advance(3 * minute);
  await f.work();
  assert.equal(f.row().state, "subscribed");
  assert.equal(f.world.events.length, 1);
});

test("a restock is handed to Klaviyo once, as an event for the phone profile", async (t) => {
  const f = await connected(t);
  await f.consent().expect(202);
  await f.work();
  f.advance(minute + 1);
  await f.work();
  assert.equal(f.row().state, "subscribed");
  // Cached stock alone is not enough: Shopify must confirm.
  f.item("9001", 5);
  await f.work();
  assert.equal(f.world.events.length, 0);
  f.advance(11 * minute);
  f.restock("9001");
  const reads = f.world.reads;
  await f.work();
  // Consent was read again immediately before the event.
  assert.equal(f.world.reads, reads + 1);
  assert.equal(f.world.events.length, 1);
  const event = f.world.events[0];
  assert.equal(event.metric.data.attributes.name, "Back In Stock");
  assert.deepEqual(event.profile.data.attributes, { phone_number: phone });
  assert.match(event.unique_id, /^sms-restock\.[a-f0-9]{40}$/);
  assert.deepEqual(event.properties, {
    ProductName: "Linen Shirt",
    VariantID: "9001",
    ProductID: "77",
    URL: "https://demo.example/products/linen-shirt?variant=9001",
    ShopDomain: shop,
    ExpectedDate: "2030-05-01",
    Channel: "sms",
    SendMessage: false,
  });
  assert.equal(f.watches(), 0);
  await f.work();
  assert.equal(f.world.events.length, 1);
});

test("a lost event answer repeats the same unique_id; events can be switched off", async (t) => {
  const f = await connected(t);
  await f.consent().expect(202);
  await f.work();
  f.advance(minute + 1);
  await f.work();
  f.restock("9001");
  let lost = 0;
  const seen = [];
  f.world.fail = (kind, call) => {
    if (kind !== "event") return null;
    seen.push(call.body.data.attributes.unique_id);
    return lost++ === 0 ? "lost" : null;
  };
  await f.work();
  assert.equal(f.watches(), 1);
  f.advance(3 * minute);
  await f.work();
  assert.equal(f.watches(), 0);
  assert.equal(seen.length, 2);
  assert.equal(seen[0], seen[1]);

  const g = await connected(t, { settings: { events: false } });
  await g.consent().expect(202);
  await g.work();
  g.advance(minute + 1);
  await g.work();
  g.restock("9001");
  await g.work();
  assert.equal(g.row().state, "subscribed");
  assert.equal(g.world.events.length, 0);
});

test("a new request for the same variant after its event is a new event", async (t) => {
  const f = await connected(t);
  await f.consent().expect(202);
  await f.work();
  f.advance(minute + 1);
  await f.work();
  f.restock("9001");
  await f.work();
  assert.equal(f.world.events.length, 1);
  // Sold out again, and the buyer asks again.
  f.item("9001", 0);
  f.advance(day);
  await f.consent().expect(202);
  assert.equal(f.watches(), 1);
  f.restock("9001");
  await f.work();
  assert.equal(f.world.events.length, 2);
  assert.notEqual(f.world.events[0].unique_id, f.world.events[1].unique_id);
});

test("under Klaviyo delivery the event is the restock text and the app's own text stands down", async (t) => {
  const f = await connected(t, {
    flags: { KLAVIYO_DELIVERY: "1" },
    // "Send events" off does not stop the buyer's own message.
    settings: { delivery: "klaviyo", events: false },
  });
  const asks = () => klaviyoRestockText(f, shop, phone, "9001");
  // No consent record: the app texts as usual.
  assert.equal(asks(), null);
  await f.consent().expect(202);
  await f.work();
  // Not confirmed by Klaviyo yet: the app sends its text, and the request
  // is withdrawn so that Klaviyo cannot send a second one later.
  assert.equal(asks(), null);
  assert.equal(f.watches(), 0);
  f.advance(minute + 1);
  await f.work();
  assert.equal(f.row().state, "subscribed");
  f.advance(day);
  await f.consent().expect(202);
  assert.equal(f.watches(), 1);
  // Confirmed, event not yet accepted: the app waits.
  assert.equal(asks(), "wait");
  assert.equal(klaviyoRestockText(f, shop, phone, "9002"), null);
  assert.equal(klaviyoRestockText(f, shop, other, "9001"), null);
  f.restock("9001");
  await f.work();
  assert.equal(f.world.events.length, 1);
  assert.equal(f.world.events[0].properties.SendMessage, true);
  assert.equal(f.world.events[0].properties.Channel, "sms");
  assert.equal(asks(), "sent");
  // Klaviyo keeps failing for a later request: after three tries the app
  // sends its own text and the request is withdrawn.
  f.item("9002");
  f.advance(day);
  await f.consent({ id: "9002" }).expect(202);
  const later = () => klaviyoRestockText(f, shop, phone, "9002");
  assert.equal(later(), "wait");
  f.d.run("update klaviyo_sms_watch set attempts=3 where id='9002'");
  assert.equal(later(), null);
  assert.equal(f.watches(), 0);
  // A rejected key hands the text back to the app.
  f.d.run("update klaviyo_account set status='error' where shop=?", shop);
  assert.equal(asks(), null);

  // Without Klaviyo delivery the app always sends its own text.
  const g = await connected(t);
  await g.consent().expect(202);
  await g.work();
  g.advance(minute + 1);
  await g.work();
  assert.equal(klaviyoRestockText(g, shop, phone, "9001"), null);
  assert.equal(g.watches(), 1);
  // Safe when the tables do not exist or the flag is off.
  assert.equal(
    klaviyoRestockText(
      {
        d: {
          one() {
            throw Error("no such table");
          },
        },
        env: { FEATURE_KLAVIYO: "1", KLAVIYO_DELIVERY: "1" },
      },
      shop,
      phone,
      "9001",
    ),
    null,
  );
  // The SMS feature asks immediately before composing its text.
  const source = read("../sms/index.js").replace(/\s+/g, " ");
  assert.match(
    source,
    /const handed = klaviyoRestockText\(ctx, ctx\.shop, phone, row\.id\); if \(handed\) { if \(handed === "sent"\) drop\(row\); else defer\(row, now \+ 300000\); continue; } const body = restockText\(/,
  );
});

test("an unsubscribe at Klaviyo ends the record here and no event is sent", async (t) => {
  const f = await connected(t);
  await f.consent().expect(202);
  await f.work();
  f.advance(minute + 1);
  await f.work();
  assert.equal(f.row().state, "subscribed");
  // STOP to the store's Klaviyo number, seen at the next send.
  f.world.consent.set(phone, "UNSUBSCRIBED");
  f.advance(11 * minute);
  f.restock("9001");
  await f.work();
  assert.equal(f.world.events.length, 0);
  assert.equal(f.row().state, "ended");
  assert.equal(f.row().reason, "klaviyo");
  assert.equal(f.row().phone, null);
  assert.equal(f.watches(), 0);
  // Nothing is pushed back to Klaviyo: it already knows.
  assert.equal(f.world.unsubscribes.length, 0);

  // Without anything to send, the daily check finds it.
  const g = await connected(t);
  await g.consent().expect(202);
  await g.work();
  g.advance(minute + 1);
  await g.work();
  g.world.consent.set(phone, "UNSUBSCRIBED");
  g.advance(minute);
  await g.work();
  assert.equal(g.row().state, "subscribed");
  g.advance(day);
  await g.work();
  assert.equal(g.row().state, "ended");
  assert.equal(g.row().reason, "klaviyo");
});

test("STOP at the app's own sender unsubscribes the number at Klaviyo", async (t) => {
  const f = await connected(t);
  // The SMS feature's opt-out table, as its migration creates it.
  f.d.run(
    "CREATE TABLE IF NOT EXISTS sms_optouts(tag TEXT PRIMARY KEY,at INTEGER NOT NULL)",
  );
  await f.consent().expect(202);
  await f.work();
  f.advance(minute + 1);
  await f.work();
  assert.equal(f.row().state, "subscribed");
  f.d.run(
    "insert into sms_optouts(tag,at) values(?,?)",
    smsStopTag(f.env, phone),
    Date.now(),
  );
  // The first attempt is lost. Unsubscribing twice is harmless, so it is
  // sent again.
  let lost = 0;
  f.world.fail = (kind) =>
    kind === "unsubscribe" && lost++ === 0 ? "lost" : null;
  await f.work();
  assert.equal(f.row().state, "leaving");
  assert.equal(f.watches(), 0);
  f.advance(3 * minute);
  await f.work();
  assert.deepEqual(f.world.unsubscribes, [
    {
      data: {
        type: "profile-subscription-bulk-delete-job",
        attributes: {
          profiles: {
            data: [
              {
                type: "profile",
                attributes: {
                  phone_number: phone,
                  subscriptions: {
                    sms: { marketing: { consent: "UNSUBSCRIBED" } },
                  },
                },
              },
            ],
          },
        },
      },
    },
  ]);
  const row = f.row();
  assert.equal(row.state, "ended");
  assert.equal(row.reason, "stop");
  assert.equal(row.phone, null);
  // The form cannot undo it, and nothing more is sent for the number.
  f.restock("9001");
  f.item("9001", 0);
  await f.consent().expect(202, { accepted: true });
  await f.work();
  assert.equal(f.row().state, "ended");
  assert.equal(f.watches(), 0);
  assert.equal(f.world.subscribes.length, 1);
  assert.equal(f.world.events.length, 0);
});

test("a STOP before Klaviyo heard of the number ends the record without a request", async (t) => {
  const f = await connected(t);
  f.d.run(
    "CREATE TABLE IF NOT EXISTS sms_optouts(tag TEXT PRIMARY KEY,at INTEGER NOT NULL)",
  );
  await f.consent().expect(202);
  f.d.run(
    "insert into sms_optouts(tag,at) values(?,?)",
    smsStopTag(f.env, phone),
    Date.now(),
  );
  await f.work();
  assert.equal(f.calls.length, 0);
  assert.equal(f.row().state, "ended");
  assert.equal(f.row().reason, "stop");
});

test("the opt-out digest is the one the SMS feature writes", () => {
  // smsStopTag must equal stopTag in features/sms/index.js, which keeps
  // only that digest of a number that replied STOP.
  const source = read("../sms/index.js").replace(/\s+/g, " ");
  assert.ok(
    source.includes(
      'const digest = (env, parts) => createHmac("sha256", env.DATA_KEY) .update(JSON.stringify(parts)) .digest("hex") .slice(0, 40);',
    ),
  );
  assert.ok(
    source.includes(
      'const stopTag = (env, e164) => digest(env, ["sms-optout-v1", e164]);',
    ),
  );
  assert.ok(source.includes("SELECT 1 FROM sms_optouts WHERE tag=?"));
});

test("erasure, disconnect and retention remove the records", async (t) => {
  const f = await connected(t);
  await f.consent().expect(202);
  await f.work();
  await f
    .hook("customers/redact", {
      customer: { id: 1, email: "a@example.test", phone: "+1 500 555 0006" },
      orders_to_redact: [],
    })
    .expect(200);
  assert.equal(f.row(), undefined);
  assert.equal(f.watches(), 0);

  f.advance(2 * day);
  await f.consent().expect(202);
  assert.equal(f.row().state, "new");
  await f.admin({ action: "klaviyoDisconnect" }).expect(200, { ok: true });
  assert.equal(f.row(), undefined);
  assert.equal(f.watches(), 0);

  // Retention, with rows written directly.
  const now = Date.now();
  const put = (tag, state, reason, at, updated) =>
    f.d.run(
      `insert into klaviyo_sms_consent(shop,tag,stop_tag,phone,version,wording,source,at,state,reason,updated)
       values(?,?,?,?,?,?,?,?,?,?,?)`,
      shop,
      tag,
      "s" + tag,
      state === "ended" ? null : f.v.seal(shop, phone),
      smsConsentVersion,
      "en",
      "restock_text_block",
      at,
      state,
      reason,
      updated,
    );
  put("fresh", "subscribed", null, now - 399 * day, now - 399 * day);
  put("old", "subscribed", null, now - 401 * day, now - 401 * day);
  put("stuck", "sent", null, now - 31 * day, now - 31 * day);
  put("refused", "ended", "refused", now - 31 * day, now - 31 * day);
  put("stopped", "ended", "stop", now - 700 * day, now - 700 * day);
  put("ancient", "ended", "klaviyo", now - 731 * day, now - 731 * day);
  for (const [tag, created] of [
    ["fresh", now - 89 * day],
    ["fresh2", now - 10],
    ["old", now - 10],
  ])
    f.d.run(
      "insert into klaviyo_sms_watch(shop,tag,id,created,updated) values(?,?,?,?,?)",
      shop,
      tag === "fresh2" ? "fresh" : tag,
      tag === "fresh2" ? "2" : "1",
      created,
      created,
    );
  f.d.run(
    "insert into klaviyo_sms_watch(shop,tag,id,created,updated) values(?,?,?,?,?)",
    shop,
    "fresh",
    "3",
    now - 91 * day,
    now,
  );
  assert.equal(expireSms(f.d, shop, now), false);
  assert.deepEqual(
    f.d
      .all("select tag from klaviyo_sms_consent order by tag")
      .map((r) => r.tag),
    ["fresh", "stopped"],
  );
  assert.deepEqual(
    f.d
      .all("select tag,id from klaviyo_sms_watch order by id")
      .map((r) => r.tag + r.id),
    ["fresh1", "fresh2"],
  );
});

test("a data request for the number lists the consent record and the open request", () => {
  const db = new DatabaseSync(":memory:");
  db.exec("create table stores(shop text primary key)");
  db.prepare("insert into stores(shop) values(?)").run(shop);
  migrateSms(db);
  const key = randomBytes(32).toString("base64");
  const tag = smsTag({ DATA_KEY: key }, shop, phone);
  db.prepare(
    `insert into klaviyo_sms_consent(shop,tag,stop_tag,phone,version,wording,locale,source,at,state,updated)
     values(?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    shop,
    tag,
    "s",
    "sealed",
    smsConsentVersion,
    "fr",
    "fr-CA",
    "restock_text_block",
    1000,
    "subscribed",
    2000,
  );
  db.prepare(
    "insert into klaviyo_sms_watch(shop,tag,id,created,updated) values(?,?,?,?,?)",
  ).run(shop, tag, "9001", 1500, 1500);
  const records = (subject) =>
    featureRecords(db, key, shop, subject).records.marketing;
  assert.deepEqual(records({ phone: "+1 500 555 0006" }), [
    {
      kind: "sms_marketing_consent",
      sentTo: "klaviyo",
      consentWording: smsConsentVersion,
      wordingLanguage: "fr",
      language: "fr-CA",
      source: "restock_text_block",
      consentedAtMs: 1000,
      status: "subscribed",
      updatedAtMs: 2000,
    },
    {
      kind: "sms_restock_request",
      sentTo: "klaviyo",
      variantId: "9001",
      status: "waiting",
      requestedAtMs: 1500,
    },
  ]);
  // Another number, or no number, finds nothing.
  assert.equal(records({ phone: other }), undefined);
  assert.equal(records({ email: "a@example.test" }), undefined);
});

// ---- Storefront ----

const block = read("../../extensions/preorder/blocks/sms-signup.liquid");

test("the block shows the exact wording the server records, in a separate unticked box", () => {
  for (const wording of Object.values(smsConsentText))
    assert.ok(
      block.includes(wording.replace("{shop}", "{{ shop.name | escape }}")),
    );
  assert.equal(Object.keys(smsConsentText).join(), "en,fr,es");
  // Required disclosures, in each language.
  for (const [lang, words] of Object.entries({
    en: [
      /recurring automated marketing/,
      /not a condition of purchase/,
      /frequency varies/,
      /rates may apply/,
      /STOP/,
      /HELP/,
    ],
    fr: [
      /marketing automatiques et récurrents/,
      /pas une condition d’achat/,
      /fréquence des messages varie/,
      /frais/,
      /STOP/,
      /HELP/,
    ],
    es: [
      /marketing automáticos y recurrentes/,
      /no es una condición de compra/,
      /frecuencia de los mensajes varía/,
      /tarifas/,
      /STOP/,
      /HELP/,
    ],
  }))
    for (const word of words) assert.match(smsConsentText[lang], word);
  assert.ok(block.includes(`data-marketing="${smsConsentVersion}"`));
  const label = /<label data-marketing-label hidden>[\s\S]*?<\/label>/.exec(
    block,
  )[0];
  // Hidden until the app says the store collects it, never required and
  // never pre-ticked, and after the box for the one restock text.
  assert.match(
    label,
    /<input type="checkbox" data-marketing-box autocomplete="off">/,
  );
  assert.ok(!/checked|required/.test(label));
  assert.ok(block.indexOf("data-consent-label") < block.indexOf(label));
  assert.ok(label.includes("shop.privacy_policy.url"));
  assert.ok(label.includes("shop.terms_of_service.url"));
  // The language recorded is the language shown.
  assert.ok(
    block.includes(
      `data-marketing-lang="{% if sms_lang == 'fr' or sms_lang == 'es' %}{{ sms_lang }}{% else %}en{% endif %}"`,
    ),
  );
});

function storefront(t, { marketing, attribute = true }) {
  const w = new JSDOM(
    `<div class="shopify-section"><form action="/cart/add"><input name="id" value="11"></form>
     <prestockit-sms hidden data-proxy="/apps/stock-options" data-selected="11" data-out="11"
       data-locale="fr-CA" data-consent="sms-restock-v1" data-msg-ok="OK"
       ${attribute ? `data-marketing="${smsConsentVersion}" data-marketing-lang="fr"` : ""}>
       <form novalidate><input type="tel"><label><input type="checkbox"></label>
       ${attribute ? `<label data-marketing-label hidden><input type="checkbox" data-marketing-box></label>` : ""}
       <button type="submit">Go</button><p role="status"></p></form>
     </prestockit-sms></div>`,
    {
      runScripts: "outside-only",
      url: "https://shop.example.com/products/mug",
    },
  ).window;
  t.after(() => w.close());
  const calls = [];
  w.fetch = async (url, options = {}) => {
    calls.push({ url, ...options });
    if (url.endsWith("/f/sms/config"))
      return {
        ok: true,
        json: async () => ({ enabled: true, consent: "sms-restock-v1" }),
      };
    if (url.endsWith("/f/klaviyo/sms/config")) {
      if (marketing === "missing")
        return {
          ok: false,
          status: 404,
          json: async () => {
            throw Error("not JSON");
          },
        };
      return { ok: true, json: async () => marketing };
    }
    return { ok: true, status: 202, json: async () => ({ accepted: true }) };
  };
  w.eval(read("../../extensions/storefront-source/sms.js"));
  const element = w.document.querySelector("prestockit-sms");
  const turn = () => new Promise((resolve) => setTimeout(resolve, 15));
  return {
    w,
    element,
    calls,
    turn,
    label: () => element.querySelector("[data-marketing-label]"),
    async submit({ main = true, more = false } = {}) {
      element.querySelector("[type=tel]").value = "+1 500 555 0006";
      element.querySelector("[type=checkbox]").checked = main;
      const box = element.querySelector("[data-marketing-box]");
      if (box) box.checked = more;
      element
        .querySelector("form")
        .dispatchEvent(new w.Event("submit", { cancelable: true }));
      await turn();
    },
  };
}

test("the marketing box shows only when the store collects it, and a ticked box sends its own record", async (t) => {
  const on = { enabled: true, consent: smsConsentVersion };
  const page = storefront(t, { marketing: on });
  await page.turn();
  assert.equal(page.element.hidden, false);
  assert.equal(page.label().hidden, false);
  assert.equal(page.label().querySelector("input").checked, false);
  // Unticked: only the restock text request.
  await page.submit();
  assert.deepEqual(
    page.calls.map((c) => c.url.replace("/apps/stock-options/f/", "")),
    ["sms/config", "klaviyo/sms/config", "sms/subscribe"],
  );
  // Ticked: its own request, after the first was accepted.
  page.calls.length = 0;
  await page.submit({ more: true });
  assert.deepEqual(
    page.calls.map((c) => c.url.replace("/apps/stock-options/f/", "")),
    ["sms/subscribe", "klaviyo/sms/consent"],
  );
  assert.deepEqual(JSON.parse(page.calls[1].body), {
    id: "11",
    phone: "+15005550006",
    consent: smsConsentVersion,
    wording: "fr",
    locale: "fr-CA",
  });
  // The first request is unchanged: the SMS feature refuses unknown fields.
  assert.deepEqual(Object.keys(JSON.parse(page.calls[0].body)), [
    "id",
    "phone",
    "consent",
    "locale",
  ]);
  assert.equal(page.label().querySelector("input").checked, false);
  // The marketing box alone sends nothing: the first box is still required.
  page.calls.length = 0;
  await page.submit({ main: false, more: true });
  assert.equal(page.calls.length, 0);
});

test("the marketing box stays hidden and sends nothing when the store does not collect it", async (t) => {
  for (const marketing of [
    { enabled: false, consent: smsConsentVersion },
    // Other wording than this page shows.
    { enabled: true, consent: "klaviyo-sms-marketing-v0" },
    { enabled: "true", consent: smsConsentVersion },
    // FEATURE_KLAVIYO is off: the route does not exist.
    "missing",
  ]) {
    const page = storefront(t, { marketing });
    await page.turn();
    assert.equal(page.element.hidden, false);
    assert.equal(page.label().hidden, true);
    // Even a box ticked by a script is not sent while it is hidden.
    await page.submit({ more: true });
    assert.ok(!page.calls.some((c) => c.url.endsWith("/consent")));
  }
  // A theme with the block as it was before: no question, no request.
  const old = storefront(t, { marketing: "missing", attribute: false });
  await old.turn();
  await old.submit();
  assert.deepEqual(
    old.calls.map((c) => c.url.replace("/apps/stock-options/f/", "")),
    ["sms/config", "sms/subscribe"],
  );
});
