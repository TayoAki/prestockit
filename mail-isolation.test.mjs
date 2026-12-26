import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import test from "node:test";
import request from "supertest";
import express from "express";
import { JSDOM } from "jsdom";
import { build } from "./server.js";
import { vault } from "./db.js";
import { notifications } from "./alerts.js";
import {
  mailAdmin,
  mailView,
  mailWebhookReady,
  registerMailHooks,
} from "./mail.js";

const shop = "themelizard.myshopify.com";
const sender = "restock@example.test";
const freshSecret = () => "whsec_" + randomBytes(32).toString("base64");

function fixture() {
  const key = randomBytes(32);
  const env = {
    NODE_ENV: "staging",
    DB_PATH: ":memory:",
    APP_URL: "https://staging.example.test",
    SHOPIFY_API_KEY: "client",
    SHOPIFY_API_SECRET: "synthetic",
    DATA_KEY: key.toString("base64"),
    QA_INBOX: "buyer@example.test",
    MAIL_FROM: "PreStockIt Alerts <" + sender + ">",
    RESEND_API_KEY: "synthetic",
    RESEND_WEBHOOK_SOURCE: "isolated-staging-team",
    RESEND_WEBHOOK_SENDER: sender,
    RESEND_WEBHOOK_SECRET: freshSecret(),
  };
  const { app, d } = build(env);
  const v = { ...vault(key), audit() {} };
  const queue = notifications(d, v, env, () => {
    throw Error("No external delivery");
  });
  d.run("insert into stores(shop,dirty) values (?,0)", shop);
  d.run("insert into plans(shop,plan) values (?,'1')", shop);
  for (const id of ["1", "2"]) {
    d.run(
      "insert into items(shop,id,title,stock,url) values (?,?,'Product',0,'https://example.test/item')",
      shop,
      id,
    );
    queue.subscribe(shop, id, env.QA_INBOX, true);
  }
  d.run("update items set stock=1 where id='1'");
  const posts = [];
  const send = (respond) =>
    queue.send(shop, async (_, options) => {
      posts.push({
        key: options.headers["Idempotency-Key"],
        message: JSON.parse(options.body),
      });
      return respond ? respond() : Response.json({ id: "receipt" });
    });
  function event(
    type = "delivered",
    data = {},
    {
      secret = env.RESEND_WEBHOOK_SECRET,
      created = new Date().toISOString(),
      id = "evt_" + type,
      target = app,
    } = {},
  ) {
    const body = JSON.stringify({
      type: "email." + type,
      created_at: created,
      data: {
        email_id: "receipt",
        from: sender,
        to: [env.QA_INBOX],
        subject: "Private message",
        ...data,
      },
    });
    const stamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac(
      "sha256",
      Buffer.from(secret.slice(6), "base64"),
    )
      .update(id + "." + stamp + "." + body)
      .digest("base64");
    return request(target)
      .post("/hooks/resend")
      .set({
        "Content-Type": "application/json",
        "svix-id": id,
        "svix-timestamp": stamp,
        "svix-signature": "v1," + signature,
      })
      .send(body);
  }
  const view = () => mailView(d, shop, true, v);
  const configured = async () =>
    (await mailAdmin(d, shop, { action: "mail" }, env, true, v))
      .webhookConfigured;
  function remount() {
    const target = express();
    registerMailHooks(target, d, env);
    return target;
  }
  return { app, d, env, event, view, send, posts, configured, remount };
}

test("PS-12-08 callbacks stay off for a secret alone, a wrong environment, or an ambiguous sender", async () => {
  const { env, configured, event, remount } = fixture();
  assert.equal(await configured(), true);
  for (const update of [
    { RESEND_WEBHOOK_SOURCE: undefined },
    { RESEND_WEBHOOK_SOURCE: "shared" },
    { RESEND_WEBHOOK_SENDER: undefined },
    { RESEND_WEBHOOK_SENDER: "different@example.test" },
    { RESEND_WEBHOOK_SENDER: env.MAIL_FROM },
    { MAIL_FROM: "a@example.test, " + env.MAIL_FROM },
    { MAIL_FROM: env.MAIL_FROM + "\nBcc: other@example.test" },
    { RESEND_WEBHOOK_SECRET: "whsec_bad" },
    { RESEND_WEBHOOK_SECRET: env.RESEND_WEBHOOK_SECRET + "=" },
    { RESEND_WEBHOOK_SECRET: undefined },
    { APP_URL: "http://staging.example.test" },
    { APP_URL: env.APP_URL + "/wrong/path" },
    { NODE_ENV: "production" },
    { NODE_ENV: "development" },
    { DATA_KEY: undefined },
  ]) {
    assert.equal(
      mailWebhookReady({ ...env, ...update }),
      false,
      Object.keys(update)[0],
    );
  }
  assert.equal(
    mailWebhookReady({
      ...env,
      NODE_ENV: "production",
      RESEND_WEBHOOK_SOURCE: "isolated-production-team",
    }),
    true,
  );
  delete env.RESEND_WEBHOOK_SOURCE;
  assert.equal(await configured(), false);
  await event("delivered", {}, { target: remount() }).expect(503);
});

test("PS-12-08/09 signed traffic cannot claim another sender, endpoint, environment, recipient or unscoped submission", async () => {
  const { env, event, send, view, d, remount } = fixture();
  await send();
  await event("delivered", {}, { secret: freshSecret() }).expect(401);
  for (const data of [
    { from: "other@example.test" },
    { from: null },
    { from: env.MAIL_FROM + ", " + sender },
    { to: [env.QA_INBOX, "extra@example.test"] },
    { to: [] },
    { to: null },
    { cc: ["extra@example.test"] },
    { bcc: ["extra@example.test"] },
    { broadcast_id: "broadcast" },
    { template_id: "template" },
  ])
    await event("delivered", data).expect(204);
  await event("delivered", {}, { created: "yesterday" }).expect(400);
  await event(
    "delivered",
    {},
    { created: new Date(Date.now() + 600000).toISOString() },
  ).expect(400);
  const stale = { created: new Date(Date.now() - 600000).toISOString() };
  await event("delivered", { to: ["other@example.test"] }, stale).expect(204);
  const original = { ...env };
  for (const update of [
    { RESEND_WEBHOOK_SECRET: freshSecret() },
    { APP_URL: "https://another.example.test" },
    {
      NODE_ENV: "production",
      RESEND_WEBHOOK_SOURCE: "isolated-production-team",
    },
  ]) {
    Object.assign(env, update);
    await event("delivered", {}, { ...stale, target: remount() }).expect(204);
    Object.assign(env, original);
  }
  assert.deepEqual(view().states, { accepted: 1 });
  assert.equal(view().lastVerifiedAt, null);
  assert.equal(d.one("select count(*) n from mail_events").n, 0);
  await event("delivered", { from: env.MAIL_FROM }).expect(204);
  assert.deepEqual(view().states, { delivered: 1 });
  const disabled = fixture();
  const source = disabled.env.RESEND_WEBHOOK_SOURCE;
  delete disabled.env.RESEND_WEBHOOK_SOURCE;
  await disabled.send();
  disabled.env.RESEND_WEBHOOK_SOURCE = source;
  await disabled.event("delivered", {}, stale).expect(204);
  assert.deepEqual(disabled.view().states, { accepted: 1 });
  assert.equal(disabled.view().lastVerifiedAt, null);
});

test("PS-12-08/09/10 early callbacks retry after provider acceptance, delayed delivery never schedules a duplicate", async () => {
  const { event, view, send, posts, d } = fixture();
  let raceStatus;
  await send(async () => {
    raceStatus = (await event("sent")).status;
    return Response.json({ id: "receipt" });
  });
  assert.equal(raceStatus, 503);
  assert.equal(view().lastVerifiedAt, null);
  await event("sent").expect(204);
  assert.deepEqual(view().states, { accepted: 1 });
  await event("delivery_delayed").expect(204);
  assert.deepEqual(view().states, { delayed: 1 });
  await send();
  assert.equal(posts.length, 1);
  await event().expect(204);
  await event("delivery_delayed", {}, { id: "evt_late" }).expect(204);
  assert.deepEqual(view().states, { delivered: 1 });
  await event("complained").expect(204);
  await event("complained").expect(204);
  assert.deepEqual(view().states, { complained: 1 });
  assert.equal(view().jobs[0].confirmations, 5);
  assert.equal(view().jobs[0].retryable, false);
  for (const table of ["mail_jobs", "mail_events"])
    assert.doesNotMatch(
      JSON.stringify(d.all("select * from " + table)),
      /receipt|@example|evt_|Private message|whsec_/,
    );
});

test("PS-12-09/10 signed failures are terminal, and a QA bounce cannot affect buyer totals or suppression", async () => {
  for (const outcome of ["failed", "suppressed", "bounced"]) {
    const { env, d, event, view, send, posts } = fixture();
    const run = (body) =>
      mailAdmin(
        d,
        shop,
        body,
        { ...env, MAIL_QA_TESTS: "1" },
        true,
        undefined,
        async () => Response.json({ id: "test-receipt" }),
      );
    const { sample } = await run({ action: "mailPreview", kind: "restock" });
    await run({ action: "mailTest", kind: "restock", proof: sample.proof });
    await event(
      "bounced",
      { email_id: "test-receipt" },
      { id: "evt_test" },
    ).expect(204);
    assert.deepEqual(view().states, {});
    assert.equal(view().lastVerifiedAt, null);
    assert.equal(view().jobs[0].state, "bounced");
    await send();
    assert.equal(posts.length, 1);
    await event(outcome).expect(204);
    await event("sent").expect(204);
    assert.deepEqual(view().states, { [outcome]: 1 });
    const job = view().jobs.find((entry) => entry.kind === "restock");
    assert.equal(job.retryable, false);
    const result = await run({
      action: "mailRetry",
      job: job.job,
      expected: job.updated,
    });
    assert.match(result.message, /unavailable/);
    await send();
    assert.equal(posts.length, 1);
  }
});

test("PS-11-08 a confirmed delivery can be withdrawn on another device and later replays cannot revive it", async () => {
  const { app, d, send, posts, event, view } = fixture();
  await send(async () => new Response("", { status: 429 }));
  assert.equal(view().jobs[0].state, "retry");
  d.run("update alerts set retry=0");
  await send();
  assert.equal(posts.length, 2);
  assert.ok(JSON.stringify(posts[0]) === JSON.stringify(posts[1]));
  await event().expect(204);
  assert.deepEqual(view().states, { delivered: 1 });
  const path = new URL(
    posts.at(-1).message.text.match(/https:\/\/[^\s]+\/forget\/[^\s]+/)[0],
  ).pathname;
  await request(app).get(path).expect(200);
  assert.equal(view().jobs.length, 1);
  const browser = request.agent(app);
  const result = await browser.get(path).expect(200);
  const dom = new JSDOM(result.text, {
    url: "https://staging.example.test" + path,
  });
  const form = dom.window.document.forms[0];
  assert.ok(form.method === "post" && new URL(form.action).pathname === path);
  dom.window.close();
  await browser.post(path).expect(200);
  await browser.post(path).expect(200);
  assert.equal(view().jobs.length, 0);
  assert.equal(d.one("select count(*) n from mail_events").n, 0);
  assert.deepEqual(
    d.all("select id from alerts").map((r) => r.id),
    ["2"],
  );
  // Removing delivered history is distinct from leaving a waiting list.
  assert.equal(view().withdrawn, 0);
  await event(
    "delivered",
    {},
    { created: new Date(Date.now() - 600000).toISOString() },
  ).expect(204);
  assert.equal(view().lastVerifiedAt, null);
  assert.equal(view().jobs.length, 0);
});
