import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import request from "supertest";
import { build } from "./server.js";
import { mailView } from "./mail.js";
import { recipientDigest } from "./alerts.js";
import { verifyResend } from "./tools/verify-resend.mjs";

const shop = "themelizard.myshopify.com";
const cedar = "69023331516452",
  pine = "69023331549220";
const send = "--send-approved-pair";
const status = "--check";
const remove = "--withdraw";
function setup() {
  const key = randomBytes(32);
  const env = {
    NODE_ENV: "staging",
    RAILWAY_ENVIRONMENT_NAME: "staging",
    RAILWAY_SERVICE_NAME: "prestockit",
    APP_URL: "https://prestockit-staging.up.railway.app",
    PORT: "3000",
    DB_PATH: "/data/app.db",
    SHOPIFY_API_KEY: "qa-client-placeholder",
    SHOPIFY_API_SECRET: "synthetic",
    DATA_KEY: randomBytes(32).toString("base64"),
    RESEND_WEBHOOK_SECRET: "whsec_" + key.toString("base64"),
    RESEND_WEBHOOK_SENDER: "alerts@example.test",
    RESEND_WEBHOOK_SOURCE: "isolated-staging-team",
    RESEND_API_KEY: "test-only",
    MAIL_FROM: "QA <alerts@example.test>",
    QA_INBOX: "test@example.test",
  };
  const approved = createHash("sha256").update(env.QA_INBOX).digest("hex");
  const { app, d } = build({ ...env, DB_PATH: ":memory:" });
  d.run("insert into stores(shop,dirty) values(?,0)", shop);
  for (const id of [cedar, pine])
    d.run(
      "insert into items(shop,id,title,url,stock) values(?,?,?,?,0)",
      shop,
      id,
      "QA",
      "https://" + shop + "/products/qa",
    );
  let visits = 0;
  const submissions = [];
  const transport = async (url, init) => {
    if (url === "https://api.resend.com/emails") {
      submissions.push(JSON.parse(init.body));
      return Response.json({ id: "synthetic-" + submissions.length });
    }
    ensureLocal(url);
    visits++;
    const path = new URL(url).pathname;
    assert.ok(
      path ===
        new URL(
          submissions[0].text.match(/https:\/\/[^\s]+\/forget\/[^\s]+/)[0],
        ).pathname,
    );
    const res = await request(app)[init.method.toLowerCase()](path);
    return new Response(res.text, { status: res.status, headers: res.headers });
  };
  function ensureLocal(url) {
    assert.ok(url.startsWith("http://127.0.0.1:3000/forget/"));
  }
  const event = async (i, type) => {
    const { to, from } = submissions[i];
    const body = JSON.stringify({
      type: "email." + type,
      created_at: new Date().toISOString(),
      data: { email_id: "synthetic-" + (i + 1), to, from },
    });
    const stamp = String(Math.floor(Date.now() / 1000)),
      id = "evt_" + i;
    const mac = createHmac("sha256", key)
      .update([id, stamp, body].join("."))
      .digest("base64");
    await request(app)
      .post("/hooks/resend")
      .set({
        "Content-Type": "application/json",
        "svix-id": id,
        "svix-timestamp": stamp,
        "svix-signature": "v1," + mac,
      })
      .send(body)
      .expect(204);
  };
  const run = (mode, changes = {}, via = transport) =>
    verifyResend(d, { ...env, ...changes }, mode, approved, via);
  return { d, run, event, submissions, env, visits: () => visits };
}

test("PS-11-08/12-08/09/10 operator checks both receipts, validates real link handler and never repeats sends", async () => {
  const { d, run, event, submissions, visits } = setup();
  const preflight = await run(status);
  assert.ok(
    preflight.ready &&
      preflight.eligibleVariant === "Cedar" &&
      !preflight.delivery &&
      !preflight.rejection,
  );
  assert.equal(submissions.length, 0);
  const pair = await run(send);
  assert.equal(pair.pairVerified, false);
  assert.equal(pair.delivery.state, "accepted");
  assert.deepEqual(
    submissions.map((x) => x.to),
    [["test@example.test"], ["bounced@resend.dev"]],
  );
  assert.ok(submissions.every((m) => m.subject.startsWith("[QA]")));
  await assert.rejects(run(send));
  await assert.rejects(run(remove));
  assert.equal(visits(), 0);
  assert.equal(
    d.one(
      "select count(*) n from alerts where sent is not null and email='' and delivery is null",
    ).n,
    1,
  );
  assert.deepEqual(mailView(d, shop).states, {});
  await event(0, "delivered");
  await event(0, "delivered");
  assert.equal((await run(status)).pairVerified, false);
  await event(1, "bounced");
  const verified = await run(status);
  assert.ok(verified.pairVerified);
  assert.equal(verified.delivery.events, 1);
  assert.doesNotMatch(JSON.stringify(verified), /synthetic|@|forget|whsec/);
  assert.equal((await run(remove)).removalVerified, true);
  assert.equal(visits(), 3);
  assert.equal(d.one("select count(*) n from alerts").n, 0);
  assert.equal(d.one("select count(*) n from mail_events").n, 1);
  assert.equal(d.one("select sum(stock) n from items").n, 0);
  await assert.rejects(run(send));
  assert.equal(submissions.length, 2);
});
test("operator keeps staging signup and alert scheduling out of the isolated test queue", async () => {
  const { run, submissions, event } = setup();
  const flags = { FEATURE_SIGNUP: "1", FEATURE_ALERT_TRIGGERS: "1" };
  const preflight = await run(status, flags);
  assert.equal(preflight.ready, true);
  assert.equal(preflight.eligibleVariant, "Cedar");
  const pair = await run(send, flags);
  assert.equal(pair.delivery.state, "accepted");
  assert.equal(pair.rejection.state, "accepted");
  await event(0, "delivered");
  await event(1, "bounced");
  assert.equal((await run(remove, flags)).removalVerified, true);
  await assert.rejects(run(send, flags));
  assert.equal(submissions.length, 2);
});
test("operator refuses non-staging services, wrong inboxes, unverified delivery settings and both occupied variants", async () => {
  const { d, env, run, submissions } = setup();
  for (const change of [
    { NODE_ENV: "production" },
    { RAILWAY_ENVIRONMENT_NAME: "production" },
    { RAILWAY_SERVICE_NAME: "another" },
    { APP_URL: "https://other.example.test" },
    { DB_PATH: "/tmp/another" },
    { QA_INBOX: "other@example.test" },
    { RESEND_WEBHOOK_SOURCE: "" },
    { SHOPIFY_API_KEY: "other" },
  ])
    await assert.rejects(run(send, change));
  for (const id of [cedar, pine]) {
    d.run(
      "insert into alerts(shop,id,recipient,email,code,created) values(?,?,?,'sealed',?,?)",
      shop,
      id,
      recipientDigest(env.DATA_KEY, shop, env.QA_INBOX),
      id,
      Date.now(),
    );
    assert.equal(
      (await run(status)).eligibleVariant,
      id === cedar ? "Pine" : null,
    );
  }
  await assert.rejects(run(send));
  assert.equal(submissions.length, 0);
  assert.equal(d.one("select count(*) n from mail_jobs").n, 0);
});
test("operator quarantines a missing receipt without another attempt", async () => {
  const { run, submissions } = setup();
  let attempts = 0;
  await assert.rejects(
    run(send, {}, async () => {
      attempts++;
      throw Error("Connection interrupted");
    }),
  );
  assert.equal(attempts, 1);
  await assert.rejects(run(send));
  assert.equal(submissions.length, 0);
  const result = await run(status);
  assert.equal(result.pairVerified, false);
  assert.equal(result.delivery.state, "uncertain");
  assert.equal(result.rejection.state, "failed");
});
