// Double opt-in for the any-option and coming-soon waitlists: the shop's
// confirmation rule (features/signup) cannot be bypassed through them, and a
// withdrawn or erased request is never mailed.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import express from "express";
import request from "supertest";
import { database, vault } from "../../db.js";
import {
  migrateKit,
  sendMail,
  signLink,
  verifyLink,
} from "../../feature-kit.js";
import { confirmAvailability } from "../../alerts.js";
import { migrateSignup } from "../signup/core.js";
import feature, { confirmLifetime, join, productState } from "./index.js";

const shop = "demo.myshopify.com";
const day = 86400000;
const buyer = "buyer@example.test";

function world(extra = {}) {
  const env = {
    NODE_ENV: "production",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    RESEND_API_KEY: "fixture",
    MAIL_FROM: "Shop <alerts@example.test>",
    FEATURE_SIGNUP: "1",
    ...extra,
  };
  const d = database(":memory:", [migrateKit, migrateSignup, feature.migrate]);
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  d.run("insert into stores(shop) values(?)", shop);
  const sent = [];
  const deliver = async (url, init) => {
    sent.push(JSON.parse(init.body));
    return Response.json({ id: "message-" + sent.length });
  };
  const products = {};
  const g = async (query, variables) => {
    if (query === productState)
      return {
        nodes: variables.ids.map((gid) => products[gid.split("/").pop()]),
      };
    if (query === confirmAvailability)
      return {
        nodes: variables.ids.map((gid) => ({
          id: gid,
          sellableOnlineQuantity: 5,
          inventoryItem: { tracked: true },
          product: {
            status: "ACTIVE",
            requiresSellingPlan: false,
            onlineStoreUrl: "https://demo.example/products/shirt",
            publishedAt: null,
          },
        })),
      };
    throw Error("Unexpected Shopify request");
  };
  const ctx = () => ({
    feature: "alert-triggers",
    d,
    v,
    env,
    shop,
    now: Date.now(),
    g,
    mail: {
      send: (target, mail) =>
        sendMail(d, env, target, "alert-triggers", mail, deliver),
    },
    token: {
      sign: (parts) => signLink(env, "alert-triggers", parts),
      verify: (parts, signature) =>
        verifyLink(env, "alert-triggers", parts, signature),
    },
    permitted: () => true,
    accepted: () => true,
    staff: { canEdit: true },
  });
  // A coming-soon product that Shopify reports as published.
  d.run(
    "insert into alert_triggers_products(shop,product,title,created) values(?,?,?,?)",
    shop,
    "700",
    "New lamp",
    Date.now(),
  );
  products["700"] = {
    id: "gid://shopify/Product/700",
    title: "New lamp",
    handle: "lamp",
    status: "ACTIVE",
    onlineStoreUrl: "https://demo.example/products/lamp",
    publishedAt: "2026-01-01T00:00:00Z",
  };
  const router = express.Router();
  feature.routes(router, ctx());
  const app = express().use("/f/alert-triggers", router);
  const signup = (more = {}) =>
    join(ctx(), shop, {
      version: 1,
      kind: "launch",
      product: "700",
      email: buyer,
      ...more,
    });
  // The worker looks at a launch at most every two minutes.
  const tick = async () => {
    d.run(
      "update alert_triggers_products set checked=0 where published is null",
    );
    d.run("update alert_triggers_waitlist set created=created-6000");
    await feature.tick(ctx());
  };
  const row = () => d.one("select * from alert_triggers_waitlist");
  const link = () =>
    /https:\/\/test\.invalid(\/f\/alert-triggers\/confirm\/\S+)/.exec(
      sent.at(-1).text,
    )[1];
  return { env, d, v, sent, ctx, app, signup, tick, row, link };
}

test("a waitlist signup is held until the buyer confirms, and only the confirmation is mailed", async () => {
  const w = world();
  const result = w.signup({ locale: "fr" });
  assert.equal(result.status, 200);
  assert.equal(result.body.confirm, true);
  assert.match(result.body.check, /lien de confirmation/);
  assert.equal(w.row().pending, 1);
  // The product is published. The unconfirmed address hears nothing about it.
  await w.tick();
  await w.tick();
  assert.equal(w.sent.length, 1, "one confirmation, no alert, no repeat");
  assert.deepEqual(w.sent[0].to, [buyer]);
  assert.match(w.sent[0].subject, /Confirmez/);
  assert.doesNotMatch(w.sent[0].text, /products\/lamp/);
  assert.equal(w.row().sent, null);

  // A mail scanner fetching the link confirms nothing.
  const page = await request(w.app)
    .get(w.link())
    .set("Accept-Language", "es")
    .expect(200);
  assert.match(page.text, /<html lang="es">/);
  assert.match(page.text, /<form method="post">/);
  assert.match(page.headers["content-security-policy"], /default-src 'none'/);
  assert.equal(w.row().pending, 1);
  // A forged signature confirms nothing either.
  const forged = w.link().replace(/.$/, (c) => (c === "A" ? "B" : "A"));
  const refused = await request(w.app).post(forged).expect(200);
  assert.match(refused.text, /no longer valid/);
  assert.equal(w.row().pending, 1);

  const done = await request(w.app).post(w.link()).expect(200);
  assert.match(done.text, /Request confirmed/);
  assert.equal(w.row().pending, 0);
  assert.equal(w.row().confirm_message, null);
  // Used once.
  assert.match(
    (await request(w.app).post(w.link()).expect(200)).text,
    /no longer valid/,
  );
  await w.tick();
  assert.equal(w.sent.length, 2);
  assert.match(w.sent[1].text, /products\/lamp/);
  assert.ok(w.row().sent);
});

test("the confirmation link expires, a repeat signup sends no second mail, and the request is purged", async () => {
  const w = world();
  w.signup();
  // The same address again: the same neutral answer, no second message.
  const again = w.signup();
  assert.equal(again.body.confirm, true);
  assert.equal(again.confirmation, undefined);
  await w.tick();
  await w.tick();
  assert.equal(w.sent.length, 1);

  w.d.run(
    "update alert_triggers_waitlist set created=?",
    Date.now() - confirmLifetime - 1000,
  );
  assert.match(
    (await request(w.app).post(w.link()).expect(200)).text,
    /no longer valid/,
  );
  assert.equal(w.row().pending, 1);
  await w.tick();
  assert.equal(w.sent.length, 1, "an expired request is never mailed");
  // Retention runs from expire, whatever the flags say.
  w.d.run("update alert_triggers_waitlist set created=?", Date.now() - 3 * day);
  feature.expire({ ...w.ctx(), env: {} });
  assert.equal(w.row(), undefined);
});

test("the country only skips confirmation where the shop's rule allows it", async () => {
  const set = (w, confirm) =>
    w.d.run(
      "insert into signup_settings(shop,confirm,updated) values(?,?,0)",
      shop,
      confirm,
    );
  // Default rule (EU buyers): an unknown or EU country confirms.
  let w = world();
  assert.equal(w.signup().body.confirm, true);
  w = world();
  assert.equal(w.signup({ country: "DE" }).body.confirm, true);
  w = world();
  const plain = w.signup({ country: "US" });
  assert.equal(plain.body.confirm, undefined);
  assert.equal(w.row().pending, 0);
  // "Everyone": the storefront's country cannot skip it.
  w = world();
  set(w, "all");
  assert.equal(w.signup({ country: "US" }).body.confirm, true);
  assert.equal(w.row().pending, 1);
  // "Off", and the signup feature switched off: as before.
  w = world();
  set(w, "off");
  assert.equal(w.signup().body.confirm, undefined);
  w = world({ FEATURE_SIGNUP: "0" });
  assert.equal(w.signup().body.confirm, undefined);
  assert.equal(w.row().pending, 0);
  await w.tick();
  assert.equal(w.sent.length, 1);
  assert.match(w.sent[0].text, /products\/lamp/);
});

test("a request removed or erased before the email is never mailed, confirmed or not", async () => {
  for (const confirm of [true, false]) {
    for (const how of ["receipt", "erasure"]) {
      const w = world(confirm ? {} : { FEATURE_SIGNUP: "0" });
      const { body } = w.signup();
      if (how === "receipt")
        await request(w.app)
          .post("/f/alert-triggers/forget/" + body.receipt)
          .expect(200);
      else feature.erase.customer(w.ctx(), { customer: { email: buyer } });
      assert.equal(w.row(), undefined);
      await w.tick();
      assert.equal(w.sent.length, 0, how);
    }
  }
});

test("the dashboard counts unconfirmed requests apart, without an address", () => {
  const w = world();
  w.signup();
  const view = feature.load(w.ctx());
  assert.equal(view.waiting.unconfirmed, 1);
  assert.equal(view.launches[0].waiting, 0);
  assert.doesNotMatch(JSON.stringify(view), /buyer@/);
});

test("a timed group never releases an alert to a buyer who withdrew or was erased", async () => {
  const { notifications, recipientDigest } = await import("../../alerts.js");
  const { withdraw } = await import("../../mail.js");
  const { applyGroups } = await import("./index.js");
  const w = world({ FEATURE_SIGNUP: "0" });
  w.d.run(
    `insert into items(shop,id,title,url,stock,product_gid)
     values(?,'1','Shirt','https://demo.example/products/shirt',0,'gid://shopify/Product/900')`,
    shop,
  );
  const people = ["a", "b", "c", "d"].map((n) => n + "@example.test");
  for (const [index, email] of people.entries())
    w.d.run(
      "insert into alerts(shop,id,recipient,email,code,created) values(?,?,?,?,?,?)",
      shop,
      "1",
      recipientDigest(w.env.DATA_KEY, shop, email),
      w.v.seal(shop, email),
      "v2-" + index,
      Date.now() - (10 - index) * 60000,
    );
  feature.actions.alertTriggersSave.handler({
    ...w.ctx(),
    body: {
      action: "alertTriggersSave",
      followupMax: 0,
      followupHours: 24,
      locations: null,
      groupSize: 2,
      groupMinutes: 15,
      anyOption: false,
    },
  });
  // The first in line withdraws and the second is erased while they wait.
  withdraw(w.d, "v2-0");
  w.d.run(
    "delete from alerts where shop=? and recipient=?",
    shop,
    recipientDigest(w.env.DATA_KEY, shop, people[1]),
  );
  feature.erase.customer(w.ctx(), { customer: { email: people[1] } });
  // The item returns. The group goes to the next two in line only.
  w.d.run("update items set stock=5 where shop=?", shop);
  applyGroups(w.ctx());
  const deliver = async (url, init) => {
    w.sent.push(JSON.parse(init.body));
    return Response.json({ id: "m" });
  };
  const built = notifications(w.d, w.v, w.env, deliver);
  await built.send(shop);
  applyGroups(w.ctx(), Date.now() + 16 * 60000);
  await built.send(shop);
  assert.deepEqual(w.sent.map((m) => m.to[0]).sort(), [people[2], people[3]]);
  assert.equal(
    w.d.one("select count(*) n from alert_holds where code in ('v2-0','v2-1')")
      .n,
    0,
  );
});
