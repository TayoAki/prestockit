import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHmac } from "node:crypto";
import { JSDOM } from "jsdom";
import express from "express";
import request from "supertest";
import { database, vault, expireRecords } from "./db.js";
import { notifications } from "./alerts.js";
import { delays } from "./delays.js";
import {
  mailAdmin,
  mailView,
  startDelivery,
  registerMailHooks,
  retryWindow,
} from "./mail.js";

const shop = "themelizard.myshopify.com",
  other = "second.myshopify.com";
const signing = Buffer.alloc(32, 9);
const env = {
  NODE_ENV: "staging",
  APP_URL: "https://example.test",
  MAIL_FROM: "qa@example.test",
  RESEND_WEBHOOK_SOURCE: "isolated-staging-team",
  RESEND_WEBHOOK_SENDER: "qa@example.test",
  RESEND_API_KEY: "unit",
  QA_INBOX: "buyer@example.test",
  DATA_KEY: Buffer.alloc(32, 7).toString("base64"),
  RESEND_WEBHOOK_SECRET: "whsec_" + signing.toString("base64"),
};
const accepted = (id) => ({ ok: true, json: async () => ({ id }) });
function fixture() {
  const d = database(":memory:"),
    v = { ...vault(Buffer.from(env.DATA_KEY, "base64")), audit() {} };
  for (const name of [shop, other]) {
    d.run("insert into stores(shop,dirty) values(?,0)", name);
    d.run("insert into plans(shop,plan) values(?,'1')", name);
  }
  const liveEnv = { ...env };
  const alerts = notifications(d, v, liveEnv, () => {
    throw Error("No network");
  });
  function signup(id = "1", tenant = shop) {
    d.run(
      "insert into items(shop,id,stock,url,title) values(?,?,0,'https://example.test/item','Item')",
      tenant,
      id,
    );
    alerts.subscribe(tenant, id, liveEnv.QA_INBOX, true);
    d.run("update items set stock=1 where shop=? and id=?", tenant, id);
    return d.one("select code from alerts where shop=? and id=?", tenant, id)
      .code;
  }
  const admin = (body, canReport = true) =>
    mailAdmin(d, shop, body, env, canReport, v, () => {
      throw Error("No network");
    });
  const view = (filters = {}, canReport = true) =>
    mailView(d, shop, canReport, v, filters);
  const app = express();
  registerMailHooks(app, d, env);
  const event = async (
    type,
    id,
    eventId,
    time = Date.now(),
    to = env.QA_INBOX,
  ) => {
    const payload = JSON.stringify({
      type: "email." + type,
      created_at: new Date(time).toISOString(),
      data: { email_id: id, from: env.MAIL_FROM, to: [to], shop: other },
    });
    const stamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", signing)
      .update(eventId + "." + stamp + "." + payload)
      .digest("base64");
    await request(app)
      .post("/hooks/resend")
      .set({
        "Content-Type": "application/json",
        "svix-id": eventId,
        "svix-timestamp": stamp,
        "svix-signature": "v1," + signature,
      })
      .send(payload)
      .expect(204);
  };
  return { d, v, alerts, signup, admin, view, event, liveEnv };
}
test("PS-12-05/06/07 uncertain submissions survive restart in quarantine and never enter either retry path", async () => {
  for (const send of [
    async () => {
      throw Error("No response");
    },
    async () => ({ ok: true, json: async () => ({}) }),
    async () => ({ ok: true }),
    ...[408, 409, 500, 502, 503].map((status) => async () => ({
      ok: false,
      status,
    })),
  ]) {
    const { alerts, d, signup, view, admin, v } = fixture();
    signup();
    await alerts.send(shop, send);
    const [job] = view().jobs;
    assert.equal(job.state, "uncertain");
    assert.equal(job.retryable, false);
    assert.equal(job.attempts, 1);
    assert.equal(job.retryAt, null);
    assert.equal(view().variants[0].retries, 0);
    assert.match(
      (
        await admin({
          action: "mailRetry",
          job: job.job,
          expected: job.updated,
        })
      ).message,
      /unavailable/,
    );
    d.run("update alerts set retry=0");
    let submitted = 0;
    await notifications(d, v, env).send(shop, async () => {
      submitted++;
      return accepted("accidental");
    });
    assert.equal(submitted, 0);
    assert.equal(view().states.uncertain, 1);
    expireRecords(d, shop, job.started + retryWindow);
    assert.equal(view().jobs[0].attempts, 1);
    assert.equal(d.one("select delivery from alerts").delivery, null);
    assert.equal(d.one("select email from alerts").email, "");
  }
});
test("PS-12-05/12 throttling retains one request and permits a single eligible retry, rejection is terminal", async () => {
  const { alerts, d, signup, view, admin } = fixture();
  signup();
  const keys = [];
  await alerts.send(shop, async (_, r) => {
    keys.push(r.headers["Idempotency-Key"]);
    return { ok: false, status: 429 };
  });
  const [job] = view().jobs;
  assert.equal(job.state, "retry");
  assert.equal(job.retryable, true);
  assert.equal(job.retryDeadline, job.started + retryWindow);
  d.run("update items set stock=0");
  assert.equal(view().jobs[0].retryable, false);
  d.run("update items set stock=1");
  const body = { action: "mailRetry", job: job.job, expected: job.updated };
  assert.match((await admin(body)).message, /Queued/);
  assert.match((await admin(body)).message, /unavailable/);
  await alerts.send(shop, async (_, r) => {
    keys.push(r.headers["Idempotency-Key"]);
    return { ok: false, status: 422 };
  });
  assert.equal(keys.length, 2);
  assert.equal(new Set(keys).size, 1);
  assert.equal(view().states.failed, 1);
  assert.equal(view().jobs[0].attempts, 2);
  assert.equal(view().jobs[0].retryAt, null);
});
test("PS-12-07 interrupted submissions are held before resuming either worker", async () => {
  const { d, v, signup, alerts, view } = fixture();
  const past = Date.now() - 15 * 60000;
  const code = signup();
  d.run("update alerts set attempt=1,retry=0");
  startDelivery(d, shop, "restock", code, past);
  d.run(
    "insert into delays(shop,key,payload,created) values(?,'delay','sealed',?)",
    shop,
    past,
  );
  d.run(
    "insert into delay_context(shop,key,group_tag,revision_ms,body_tag) values(?,'delay','group',1,'body')",
    shop,
  );
  startDelivery(d, shop, "delay", "delay", past);
  let calls = 0;
  const transport = async () => {
    calls++;
    return accepted("unwanted");
  };
  await alerts.send(shop, transport);
  await delays(d, v, env, transport).tick(shop, transport);
  assert.equal(calls, 0);
  assert.equal(view().states.uncertain, 2);
  assert.equal(d.one("select payload from delays").payload, null);
  assert.equal(view({}, false).states.uncertain, 1);
});
test("PS-02-12/12-08/09/10 signed outcomes stay distinct, redacted and scoped after out-of-order replays", async () => {
  const { d, alerts, signup, event, view } = fixture();
  const stamp = Date.now() - 60000;
  signup();
  await alerts.send(shop, () => accepted("receipt-id"));
  signup("2");
  await alerts.send(shop, () => accepted("another-id"));
  signup("3");
  await alerts.send(shop, () => accepted("third-id"));
  signup("1", other);
  await alerts.send(other, () => accepted("other-id"));
  assert.equal(view().states.accepted, 3);
  assert.equal(view().lastVerifiedAt, null);
  await event("sent", "receipt-id", "initial-event", stamp - 1);
  await event("delivered", "another-id", "ready", stamp);
  await event("sent", "another-id", "late", stamp - 1);
  await event("bounced", "receipt-id", "rejected", stamp + 2);
  await event("bounced", "receipt-id", "rejected", stamp + 2);
  await event("delivered", "other-id", "other", stamp + 500);
  d.run(
    "insert into mail_jobs(shop,job,kind,state,started,updated) values(?,'setup','test','bounced',?,?)",
    shop,
    stamp + 501,
    stamp + 501,
  );
  assert.deepEqual(view().states, { accepted: 1, bounced: 1, delivered: 1 });
  assert.equal(view().lastVerifiedAt, stamp + 2);
  assert.equal(
    view({ kind: "buyer", state: "accepted" }).jobs[0].verifiedAt,
    null,
  );
  assert.equal(
    view({ kind: "buyer", state: "delivered" }).jobs[0].verifiedAt,
    stamp,
  );
  const bounced = view({ kind: "buyer", state: "bounced" });
  assert.equal(bounced.jobs.length, 1);
  assert.equal(bounced.jobs[0].verifiedAt, stamp + 2);
  assert.equal(bounced.jobs[0].confirmations, 2);
  assert.equal(bounced.jobs[0].retryable, false);
  assert.doesNotMatch(
    JSON.stringify(bounced),
    /receipt-id|another-id|buyer@|other-id|rejected|initial-event|provider_tag|alert_code/,
  );
  assert.equal(view({ kind: "test", state: "bounced" }).jobs.length, 1);
});
test("PS-02-12 owner filters open buyer outcomes, expose safe next actions and clear on permission loss", async (t) => {
  const { d, alerts, signup, event, view, admin, liveEnv } = fixture();
  liveEnv.QA_INBOX = "bounce@example.test";
  signup();
  await alerts.send(shop, () => accepted("receipt"));
  liveEnv.QA_INBOX = env.QA_INBOX;
  signup("2");
  await alerts.send(shop, async () => {
    throw Error("No reply");
  });
  signup("3");
  await alerts.send(shop, async () => ({ ok: false, status: 429 }));
  await event("bounced", "receipt", "event", Date.now(), "bounce@example.test");
  d.run(
    "insert into mail_jobs(shop,job,kind,state,started,updated) values(?,'setup','test','bounced',1,1)",
    shop,
  );
  const dom = new JSDOM(readFileSync("mail-admin.html", "utf8"), {
    runScripts: "dangerously",
  });
  const w = dom.window;
  t.after(() => w.close());
  w.mailAction = (body) => admin(body);
  w.renderMail({
    mail: true,
    canViewAlerts: true,
    webhookConfigured: true,
    notifications: view(),
  });
  const field = (id) => w.document.getElementById("mail" + id);
  async function open(outcome) {
    const card = field("Grid").querySelector(
      '[data-outcome="' + outcome + '"]',
    );
    assert.ok(card);
    card.click();
    await new Promise((r) => setImmediate(r));
    assert.equal(field("History").open, true);
    assert.equal(field("State").value, outcome);
    assert.equal(field("Type").value, "buyer");
    assert.equal(w.document.activeElement, field("State"));
    assert.equal(field("Results").children.length, 1);
  }
  await open("bounced");
  assert.match(field("Results").textContent, /Verified provider event/);
  assert.doesNotMatch(
    field("Results").textContent,
    /Test email|receipt|buyer@/,
  );
  assert.equal(field("Results").querySelector("button"), null);
  await open("uncertain");
  assert.equal(
    field("Results").querySelector("summary").textContent,
    "Investigate",
  );
  assert.equal(field("Results").querySelector("button"), null);
  await open("retry");
  assert.match(field("Results").textContent, /Retry window closes/);
  field("Results").querySelector("button").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(w.document.activeElement, field("Message"));
  assert.match(field("Message").textContent, /Queued/);
  assert.equal(view().states.queued, 1);
  let resolve;
  w.mailAction = () =>
    new Promise((r) => {
      resolve = r;
    });
  field("Reload").click();
  w.renderMail({ canViewAlerts: false });
  resolve({ notifications: view(), message: "sensitive" });
  await new Promise((r) => setImmediate(r));
  assert.equal(field("Center").hidden, true);
  for (const id of ["Note", "Results", "Grid", "Message"])
    assert.equal(field(id).textContent, "");
});
test("PS-12-12 bounce during backoff hides and denies manual retry, worker suppresses remaining requests", async () => {
  const { d, signup, view, alerts, admin, event } = fixture();
  signup();
  await alerts.send(shop, () => accepted("original"));
  signup("2");
  await alerts.send(shop, async () => ({ ok: false, status: 429 }));
  const [job] = view({ state: "retry" }).jobs;
  assert.equal(job.retryable, true);
  await event("bounced", "original", "bounce");
  assert.equal(view({ state: "retry" }).jobs[0].retryable, false);
  assert.match(
    (await admin({ action: "mailRetry", job: job.job, expected: job.updated }))
      .message,
    /unavailable/,
  );
  d.run("update alerts set retry=0");
  let calls = 0;
  await alerts.send(shop, () => {
    calls++;
    return accepted("unexpected");
  });
  assert.equal(calls, 0);
  assert.equal(view().states.suppressed, 1);
  assert.equal(view({ state: "review", kind: "buyer" }).jobs.length, 2);
});
test("PS-12-07 untracked pre-migration attempts cannot be automatically repeated", async () => {
  const { d, v, signup, view, alerts } = fixture();
  signup();
  const message = { to: [env.QA_INBOX], text: "synthetic retry" };
  d.run(
    "update alerts set delivery=?,attempt=1,retry=0",
    v.seal(shop, { started: Date.now(), message }),
  );
  let calls = 0;
  await alerts.send(shop, () => {
    calls++;
    return accepted("unexpected");
  });
  assert.equal(calls, 0);
  assert.equal(view().states.uncertain, 1);
  assert.equal(d.one("select delivery from alerts").delivery, null);
});

test("PS-12-05 expired dispatch leases preserve terminal failures and drop sealed payloads without another call", async () => {
  const { d, v, view } = fixture(),
    past = Date.now() - 1800000;
  for (const key of ["tick", "sweep"]) {
    d.run(
      "insert into delays(shop,key,payload,created,retry) values(?,?,'sealed',?,?)",
      shop,
      key,
      past,
      key === "tick" ? 0 : Date.now() + 60000,
    );
    d.run(
      "insert into delay_context(shop,key,group_tag,revision_ms,body_tag) values(?,?,'group',1,'body')",
      shop,
      key,
    );
    const job = startDelivery(d, shop, "delay", key, past);
    d.run(
      "update mail_jobs set state='failed' where shop=? and job=?",
      shop,
      job,
    );
  }
  let calls = 0;
  const transport = async () => {
    calls++;
    return accepted("unexpected");
  };
  await delays(d, v, env, transport).tick(shop, transport);
  assert.equal(
    d.one("select state from delays where key='tick'").state,
    "failed",
  );
  expireRecords(d, shop, past + retryWindow);
  assert.equal(calls, 0);
  assert.equal(view().states.failed, 2);
  assert.equal(
    d.one("select count(*) n from delays where payload is not null").n,
    0,
  );
});
