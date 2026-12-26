// marketing-sync -> signup: the list sync reads the consent a buyer gave on
// the real signup form, and nobody without that record is ever synced.
import test from "node:test";
import assert from "node:assert/strict";
import { recipientDigest } from "../../alerts.js";
import { consentReady, marketingConsent } from "../_marketing/consent.js";
import { buyer, shop, wired } from "./fixture.mjs";

const features = ["signup", "mailchimp", "klaviyo"];
function setup(t, env = {}) {
  const calls = [];
  const provider = (host) => async (url, init) => {
    calls.push({
      host,
      method: init.method,
      path: new URL(url).pathname,
      body: init.body ? JSON.parse(init.body) : null,
    });
    return Response.json({}, { status: 200 });
  };
  const f = wired(t, features, [], {
    env,
    http: {
      "us1.api.mailchimp.com": provider("mailchimp"),
      "a.klaviyo.com": provider("klaviyo"),
    },
  });
  for (const id of ["101", "102"])
    f.d.run(
      `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group)
       values(?,?,?,?,0,'DENY',0,1,0)`,
      shop,
      id,
      "Mug " + id,
      "https://" + shop + "/products/mug",
    );
  const now = Date.now();
  f.d.run(
    "INSERT INTO mailchimp_account(shop,secret,label,list_id,list_name,settings,connected) VALUES(?,?,?,?,?,?,?)",
    shop,
    f.v.seal(shop, { apiKey: "0123456789abcdef" + "0123456789abcdef-us1" }),
    "Fixture",
    "list1234",
    "Newsletter",
    "{}",
    now,
  );
  f.d.run(
    "INSERT INTO klaviyo_account(shop,secret,label,list_id,list_name,settings,connected) VALUES(?,?,?,?,?,?,?)",
    shop,
    f.v.seal(shop, { apiKey: "pk_fixture_fixture" }),
    "Fixture",
    "LIST01",
    "Newsletter",
    JSON.stringify({ events: false }),
    now,
  );
  const save = (overrides) =>
    f
      .admin({
        action: "signupSave",
        confirm: "off",
        consent: true,
        askName: false,
        rejoin: false,
        saveCustomers: false,
        consentText: { en: "Send me offers.", fr: "", es: "" },
        ...overrides,
      })
      .expect(200);
  const signup = (body) =>
    f.proxy("f/signup/subscribe", {
      id: "101",
      email: buyer,
      version: 2,
      ...body,
    });
  const recipient = recipientDigest(f.env.DATA_KEY, shop, buyer);
  return { ...f, calls, save, signup, recipient };
}
const subscribes = (f) =>
  f.calls.filter(
    ({ host, method, path }) =>
      (host === "mailchimp" && method === "PUT") ||
      (host === "klaviyo" && /subscription/.test(path)),
  );

test("a buyer who ticked the marketing box on the real form is synced, with the time they consented", async (t) => {
  const f = setup(t);
  await f.save();
  const before = Date.now();
  await f.signup({ consent: true }).expect(202);
  const consent = marketingConsent(f.d, shop, f.recipient);
  assert.ok(consent, "the adapter sees the signup feature's record");
  assert.ok(consent.at >= before && consent.at <= Date.now());
  assert.equal(consentReady(f.d, f.env), true);
  await f.work();
  const sent = subscribes(f);
  assert.deepEqual(sent.map(({ host }) => host).sort(), [
    "klaviyo",
    "mailchimp",
  ]);
  const mailchimp = sent.find(({ host }) => host === "mailchimp");
  assert.equal(mailchimp.body.email_address, buyer);
  assert.equal(mailchimp.body.status_if_new, "subscribed");
  assert.equal(
    mailchimp.body.timestamp_opt,
    new Date(consent.at).toISOString(),
  );
  // Once. Later passes send nothing more.
  await f.work();
  assert.equal(subscribes(f).length, 2);
});

test("a signup without the tick, or with the option off, is never synced", async (t) => {
  const f = setup(t);
  await f.save();
  await f.signup({ consent: false }).expect(202);
  assert.equal(marketingConsent(f.d, shop, f.recipient), false);
  await f.work();
  assert.equal(subscribes(f).length, 0);
  // The shop stops asking for consent. A tick sent by a stale page is ignored.
  await f.save({ consent: false });
  await f.signup({ id: "102", consent: true }).expect(202);
  assert.equal(marketingConsent(f.d, shop, f.recipient), false);
  await f.work();
  assert.equal(subscribes(f).length, 0);
});

test("the built-in signup route never creates consent", async (t) => {
  const f = setup(t);
  await f.save();
  await f
    .proxy("subscribe", { id: "101", email: buyer, version: 2, consent: true })
    .expect(202);
  assert.equal(f.d.all("select * from alerts").length, 1);
  assert.equal(marketingConsent(f.d, shop, f.recipient), false);
  await f.work();
  assert.equal(subscribes(f).length, 0);
});

test("withdrawing removes the consent before anything is sent", async (t) => {
  const f = setup(t);
  await f.save();
  const { body } = await f.signup({ consent: true }).expect(202);
  assert.ok(marketingConsent(f.d, shop, f.recipient));
  // "Remove my details" on the storefront, with the receipt from the form.
  await f.proxy("withdraw", { receipt: body.receipt }).expect(202);
  assert.equal(f.d.all("select * from alerts").length, 0);
  assert.equal(marketingConsent(f.d, shop, f.recipient), false);
  await f.work();
  assert.equal(subscribes(f).length, 0);
});

test("with double opt-in consent only counts once the buyer confirmed", async (t) => {
  const f = setup(t);
  await f.save({ confirm: "all" });
  const { body } = await f.signup({ consent: true }).expect(202);
  assert.equal(body.confirm, true);
  assert.equal(marketingConsent(f.d, shop, f.recipient), false);
  await f.work();
  assert.equal(subscribes(f).length, 0);
});

test("with the signup feature off nothing is consent, and the panels can say so", async (t) => {
  const f = setup(t, { FEATURE_SIGNUP: "0" });
  assert.equal(consentReady(f.d, f.env), false);
  await f
    .proxy("subscribe", { id: "101", email: buyer, version: 2 })
    .expect(202);
  assert.equal(marketingConsent(f.d, shop, f.recipient), false);
  await f.work();
  assert.equal(subscribes(f).length, 0);
});

test("the built-in subscribe route tells the storefront when a confirmation email is required", async (t) => {
  const f = setup(t);
  await f.save({ confirm: "all", consent: false });
  const held = await f
    .proxy("subscribe", { id: "101", email: buyer, version: 2 })
    .expect(202);
  assert.equal(held.body.confirm, true);
  assert.equal(f.d.all("select * from alerts").length, 0);
  await f.save({ confirm: "off", consent: false });
  const direct = await f
    .proxy("subscribe", { id: "102", email: buyer, version: 2 })
    .expect(202);
  assert.equal("confirm" in direct.body, false);
  assert.equal(f.d.all("select * from alerts").length, 1);
});
