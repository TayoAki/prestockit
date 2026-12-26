import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import express from "express";
import { database, expireRecords, vault } from "./db.js";
import { notifications } from "./alerts.js";
import { delays } from "./delays.js";
import {
  mailView,
  mailAdmin,
  registerMailHooks,
  waitlistEnabled,
  withdraw,
  applyMailDesign,
  cancellationCopy,
} from "./mail.js";
const shop = "themelizard.myshopify.com",
  other = "second.myshopify.com";
const email = "test@example.test";
const secret = Buffer.alloc(32, 9);
const env = {
  NODE_ENV: "staging",
  QA_INBOX: email,
  APP_URL: "https://example.test",
  MAIL_FROM: "qa@example.test",
  RESEND_WEBHOOK_SOURCE: "isolated-staging-team",
  RESEND_WEBHOOK_SENDER: "qa@example.test",
  RESEND_WEBHOOK_SECRET: "whsec_" + secret.toString("base64"),
  DATA_KEY: Buffer.alloc(32, 7).toString("base64"),
  RESEND_API_KEY: "test",
};
function setup() {
  const d = database(":memory:"),
    v = vault(Buffer.from(env.DATA_KEY, "base64"));
  for (const s of [shop, other]) {
    d.run("INSERT INTO stores(shop,dirty) VALUES(?,0)", s);
    for (const variant of ["101", "102"])
      d.run(
        "INSERT INTO items(shop,id,title,stock,url) VALUES(?,?,?,0,'https://example.test/product')",
        s,
        variant,
        "Blue " + variant,
      );
    d.run("INSERT INTO plans(shop,plan) VALUES(?,'1')", s);
  }
  const n = notifications(d, v, env);
  const action = (body) => mailAdmin(d, shop, body, env, true, v);
  const signup = (variant = "101") =>
    n.subscribe(shop, variant, email, true).receipt;
  const stock = (qty) =>
    d.run("UPDATE items SET stock=? WHERE shop=? AND id=?", qty, shop, "101");
  return { d, v, n, action, signup, stock };
}
const accepted = (id) => ({ ok: true, json: async () => ({ id }) });
function confirmation(id, qty = 1) {
  return {
    nodes: [
      {
        id,
        inventoryItem: { tracked: true },
        sellableOnlineQuantity: qty,
        product: {
          status: "ACTIVE",
          requiresSellingPlan: false,
          onlineStoreUrl: "https://example.test",
        },
      },
    ],
  };
}
test("PS-11-10 enabled flags use scoped revision checks, hold existing requests and gate stock minimum", async () => {
  const { d, action, n, signup, stock } = setup();
  signup();
  const body = {
    action: "enroll",
    id: "101",
    enabled: false,
    revision: 0,
    minimum: 2,
  };
  let res = await action(body);
  assert.equal(res.notifications.pending.held, 1);
  assert.equal(waitlistEnabled(d, shop, "101"), false);
  assert.equal(waitlistEnabled(d, other, "101"), true);
  assert.equal(n.subscribe(shop, "101", "blocked@example.test"), false);
  await action({ ...body, enabled: true }); // stale
  assert.equal(waitlistEnabled(d, shop, "101"), false);
  stock(1);
  let sent = 0;
  const send = () => {
    sent++;
    return accepted("message");
  };
  await n.send(shop, send);
  await action({ ...body, revision: 1, enabled: true });
  await n.send(shop, send);
  assert.equal(sent, 0);
  stock(2);
  await n.send(shop, send);
  assert.equal(sent, 1);
  assert.equal(mailView(d, shop).states.accepted, 1);
  assert.equal(mailView(d, other).states.accepted, undefined);
});
test("PS-11-08/11 receipts cannot reveal or revoke a duplicate or a different registration", () => {
  const { d, signup } = setup();
  const first = signup(),
    again = signup();
  assert.notEqual(first, again);
  assert.match(first, /^[a-zA-Z0-9_-]{43}$/);
  assert.notEqual(d.one("SELECT receipt FROM alert_receipts").receipt, first);
  withdraw(d, again, shop);
  withdraw(d, first, other);
  assert.equal(mailView(d, shop).pending.waiting, 1);
  signup("102");
  withdraw(d, first, shop);
  withdraw(d, first, shop);
  assert.equal(mailView(d, shop).pending.waiting, 1);
  assert.equal(mailView(d, shop).withdrawn, 1);
  signup();
  withdraw(d, first, shop);
  assert.equal(mailView(d, shop).pending.waiting, 2);
  expireRecords(d, shop, Date.now() + 31 * 86400000);
  assert.equal(mailView(d, shop).withdrawn, 0);
});
test("PS-11-16 withdrawal and changed cached stock during confirmation invalidate the claim", async () => {
  for (const mode of ["withdraw", "depleted", "disabled"]) {
    const { n, d, signup, stock, action } = setup(),
      receipt = signup();
    stock(1);
    let attempts = 0;
    const confirm = async (_, { ids }) => {
      if (mode === "withdraw") withdraw(d, receipt, shop);
      if (mode === "depleted") stock(0);
      if (mode === "disabled")
        await action({
          action: "enroll",
          id: "101",
          revision: 0,
          enabled: false,
        });
      return confirmation(ids[0]);
    };
    for (let i = 0; i < 2; i++)
      await n.send(
        shop,
        () => {
          attempts++;
          return accepted("x");
        },
        confirm,
      );
    assert.equal(attempts, 0, mode);
  }
});
test("PS-11-22 stock is rechecked between two sends in an ordered batch", async () => {
  const { v, d, stock } = setup();
  const n = notifications(d, v, { ...env, NODE_ENV: "production" });
  n.subscribe(shop, "101", "first@example.test");
  d.run("update alerts set created=created-10");
  n.subscribe(shop, "101", "second@example.test");
  stock(1);
  const sent = [];
  for (let i = 0; i < 2; i++)
    await n.send(
      shop,
      (_, r) => {
        sent.push(JSON.parse(r.body).to[0]);
        return accepted("x");
      },
      async (_, { ids }) => confirmation(ids[0], sent.length ? 0 : 1),
    );
  assert.deepEqual(sent, ["first@example.test"]);
  assert.equal(mailView(d, shop).pending.waiting, 1);
});
test("PS-12-08/09/10 authentic events deduplicate and reject invalid signatures and stale timestamps", async () => {
  const { d, n, signup, stock } = setup();
  const app = express();
  registerMailHooks(app, d, env);
  const receipt = signup();
  stock(1);
  await n.send(shop, () => accepted("provider-id"));
  function send(type, event = "evt_01", bad = false, age = 0) {
    const body = JSON.stringify({
      type,
      created_at: new Date().toISOString(),
      data: {
        email_id: "provider-id",
        from: env.MAIL_FROM,
        to: [email],
        shop: other,
      },
    });
    const stamp = Math.floor(Date.now() / 1000) - age;
    const signature = createHmac("sha256", secret)
      .update(event + "." + stamp + "." + body)
      .digest("base64");
    return request(app)
      .post("/hooks/resend")
      .set("Content-Type", "application/json")
      .set("svix-id", event)
      .set("svix-signature", "v0,bad v1," + signature)
      .set("svix-timestamp", String(stamp))
      .send(body + (bad ? " " : ""));
  }
  await send("email.bounced", "bad", true).expect(401);
  await send("email.bounced", "stale", false, 301).expect(401);
  assert.equal(mailView(d, shop).jobs[0].state, "accepted");
  await send("email.delivered").expect(204);
  await send("email.delivered").expect(204);
  await send("email.sent", "evt_late").expect(204);
  assert.equal(mailView(d, shop).jobs[0].state, "delivered");
  await send("email.bounced", "evt_bounced").expect(204);
  await send("email.delivered", "evt_later").expect(204);
  const { jobs } = mailView(d, shop);
  assert.equal(jobs[0].state, "bounced");
  assert.equal(jobs[0].confirmations, 4);
  assert.equal(jobs[0].retryable, false);
  assert.equal(mailView(d, other).jobs.length, 0);
  for (const table of ["mail_events", "mail_jobs"])
    assert.doesNotMatch(
      JSON.stringify(d.all("select * from " + table)),
      /provider-id|test@example/,
    );
  withdraw(d, receipt, shop);
  for (const table of ["mail_events", "mail_jobs"])
    assert.equal(d.one("select count(*) n from " + table).n, 0);
});
test("PS-12-12 retry uses stable intent and never resubmits a confirmed or uncertain message", async () => {
  const { d, n, action, signup, stock } = setup();
  signup();
  stock(1);
  await n.send(shop, async () => ({ ok: false, status: 429 }));
  const job = mailView(d, shop).jobs[0];
  assert.ok(job.retryable);
  const body = { action: "mailRetry", job: job.job, expected: job.updated };
  assert.match((await mailAdmin(d, other, body, env)).message, /unavailable/);
  assert.match((await action(body)).message, /Queued/);
  assert.match((await action(body)).message, /unavailable/);
  await n.send(shop, async () => {
    throw Error("No response");
  });
  assert.equal(mailView(d, shop).jobs[0].state, "uncertain");
  assert.match((await action(body)).message, /unavailable/);
});
test("PS-12-13/15 preview performs no send, QA-only test checks destination and deduplicates replay", async () => {
  const { d, v } = setup();
  const calls = [];
  const qa = { ...env, MAIL_QA_TESTS: "1" };
  const run = (body, e = qa) =>
    mailAdmin(d, shop, body, e, true, v, async (_, request) => {
      calls.push(JSON.parse(request.body));
      return accepted("qa-id");
    });
  const { sample } = await run({ action: "mailPreview", kind: "restock" });
  const body = { action: "mailTest", kind: "restock", proof: sample.proof };
  assert.equal(calls.length, 0);
  await assert.rejects(run(body, env));
  await assert.rejects(run(body, { ...qa, NODE_ENV: "production" }));
  await assert.rejects(run({ ...body, to: "unexpected@example.test" }));
  await assert.rejects(run({ ...body, proof: "altered" }));
  await run(body);
  await run(body);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].to, [email]);
  assert.deepEqual(mailView(d, shop).states, {});
  expireRecords(d, shop, Date.now() + 31 * 86400000);
  assert.equal(mailView(d, shop).jobs.length, 0);
});
test("PS-10-05 to 10 confirmed revisions, access checks, changed dates and erasure", async () => {
  const { d, v, n } = setup();
  let when = "2099-01-08T12:00Z",
    sent = 0;
  const group = "gid://shopify/FulfillmentOrder/7";
  const queue = delays(d, v, env, async () => accepted("delivered-" + ++sent));
  const enqueue = () =>
    queue.enqueue(shop, { fulfillment_order: { id: group, fulfill_at: when } });
  const g = async (q) =>
    q.includes("DelayRecipient")
      ? { order: { email } }
      : {
          fulfillmentOrder: {
            status: "SCHEDULED",
            fulfillAt: when,
            order: { id: "gid://shopify/Order/111", name: "#TEST", test: true },
            lineItems: {
              nodes: [
                {
                  remainingQuantity: 1,
                  lineItem: {
                    name: "Example",
                    sellingPlan: {
                      name: "Preorder · ships 2099-01-01",
                      sellingPlanId: "gid://shopify/SellingPlan/1",
                    },
                  },
                },
              ],
              pageInfo: {},
            },
          },
        };
  enqueue();
  await Promise.all([queue.tick(shop, g), queue.tick(shop, g)]);
  assert.equal(sent, 1);
  when = "2099-01-10T12:00Z";
  enqueue();
  when = "2099-01-12T12:00Z";
  enqueue();
  d.run("update delays set created=created-120000");
  await queue.tick(shop, g);
  assert.equal(sent, 2);
  const rows = mailView(d, shop, true, v).jobs;
  assert.ok(rows.find((x) => x.state === "superseded"));
  const current = rows.find((x) => x.prior === "2099-01-08");
  assert.equal(current.original, "2099-01-01");
  assert.equal(
    current.adminUrl,
    "https://admin.shopify.com/store/themelizard/orders/111",
  );
  assert.equal(mailView(d, shop, false, v).jobs.length, 0);
  n.hook(shop, "customers/redact", { orders_to_redact: [111] });
  assert.equal(
    d.one("select count(*) n from delay_context where order_ref is not null").n,
    0,
  );
});
test("PS-11-13/14 owner view searches and edits without leaking HTML", async () => {
  const { d, action } = setup();
  d.run("update items set title='<img src=invalid>' where shop=?", shop);
  const dom = new JSDOM(
    readFileSync(new URL("./mail-admin.html", import.meta.url), "utf8"),
    { runScripts: "dangerously" },
  );
  const { window: w } = dom,
    doc = w.document;
  w.mailAction = action;
  w.renderMail({
    mail: true,
    canViewAlerts: true,
    notifications: mailView(d, shop),
  });
  assert.equal(doc.querySelectorAll("#mailVariants img").length, 0);
  doc.querySelector("#mailSettings").open = true;
  doc.querySelector("#mailVariants input").click();
  doc.querySelector("#mailVariants button").click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(waitlistEnabled(d, shop, "101"), false);
  doc.querySelector("#mailTerm").value = "102";
  doc.querySelector("#mailSearch button").click();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(doc.querySelectorAll("#mailVariants form").length, 1);
  w.renderMail({ canViewAlerts: false });
  assert.ok(doc.querySelector("#mailCenter").hidden);
  dom.window.close();
});

function templates(envOverrides = {}) {
  const context = setup(),
    { d, v } = context;
  const e = { ...env, MAIL_TEMPLATES: "1", ...envOverrides };
  const edit = (body = {}, canReport = true) =>
    mailAdmin(
      d,
      shop,
      {
        action: "mailTemplate",
        kind: "restock",
        locale: "en",
        mode: "load",
        ...body,
      },
      e,
      canReport,
      v,
    );
  const cfg = async (...args) => (await edit(...args)).editor.configuration;
  const draft = async (kind, locale, overrides = {}) => {
    const { revision, design } = await cfg({ kind, locale });
    return cfg({
      kind,
      locale,
      mode: "save",
      revision,
      design: { ...design, ...overrides },
    });
  };
  const publish = async ({ kind, locale, revision, proof }, fallback = false) =>
    cfg({ kind, locale, mode: "publish", revision, proof, fallback });
  return { ...context, e, edit, cfg, draft, publish };
}
test("PS-12-16/17 templates default off, reject invalid logo, unsafe HTML, missing disclosures and poor contrast", async () => {
  await assert.rejects(templates({ MAIL_TEMPLATES: undefined }).edit());
  const { d, edit, cfg, draft, publish } = templates();
  await assert.rejects(edit({ kind: "delay" }, false));
  const valid = (await cfg()).design;
  for (const change of [
    { brand: "<img>" },
    { brand: "test\nBcc: x" },
    { accent: "#eeeefa" },
    { body: "[stock]\n[variant]" },
    { body: "[stock]\n[variant]\n<script>\n[withdrawal]" },
    { logo: "https://another.myshopify.com/cdn/shop/files/logo.png" },
    { logo: "https://" + shop + "/cdn/shop/files/logo.svg" },
    { external: "x" },
  ]) {
    assert.equal(
      (
        await edit({
          mode: "save",
          revision: 0,
          design: { ...valid, ...change },
        })
      ).editor.invalid,
      true,
    );
  }
  assert.equal(d.one("select count(*) n from mail_designs").n, 0);
  const one = await draft("restock", "en", {
    brand: "Merch & Supply",
    logo: "https://" + shop + "/cdn/shop/files/logo.png",
  });
  assert.equal(one.published, false);
  assert.equal(await publish({ ...one, proof: "forged" }), undefined);
  assert.equal((await publish(one)).published, true);
  assert.equal(await publish(one), undefined);
  assert.equal(d.one("select count(*) n from mail_jobs").n, 0);
  assert.equal(d.one("pragma integrity_check").integrity_check, "ok");
  assert.deepEqual(d.all("pragma foreign_key_check"), []);
});
test("PS-12-19 published localized restock uses owner fallback, safe HTML and skips unsaved drafts", async () => {
  const { d, v, e, stock, draft, publish } = templates();
  await publish(await draft("restock", "es", { brand: "Tienda & Co" }));
  await publish(await draft("restock", "en", { brand: "Fallback" }), true);
  await draft("restock", "es", { brand: "Unpublished" });
  const engine = notifications(d, v, e),
    deliveries = [];
  d.run("update items set title='<b>Test</b>' where shop=?", shop);
  for (const locale of ["es-MX", "fr-CA", "unknown"]) {
    stock(0);
    engine.subscribe(shop, "101", email, true, locale);
    stock(1);
    await engine.send(shop, async (_, request) => {
      deliveries.push(JSON.parse(request.body));
      return accepted("sent-" + deliveries.length);
    });
  }
  assert.match(deliveries[0].subject, /Tienda & Co/);
  assert.match(deliveries[0].text, /no reserva/);
  assert.match(deliveries[0].text, /variant=101/);
  assert.match(deliveries[0].html, /&lt;b&gt;Test/);
  assert.doesNotMatch(deliveries[0].html, /<b>|Unpublished/);
  for (const row of deliveries.slice(1)) assert.match(row.subject, /Fallback/);
  d.run("delete from stores where shop=?", shop);
  for (const table of ["mail_languages", "mail_designs", "mail_jobs"])
    assert.equal(d.one("select count(*) n from " + table).n, 0);
});
test("PS-10-13 revised date and cancellation guidance stay mandatory in every supported locale", async () => {
  const { edit, draft, publish, d, v, e } = templates();
  assert.equal(
    await draft("delay", "fr", { body: "[delay]\n[items]" }),
    undefined,
  );
  const saved = await publish(await draft("delay", "fr"));
  assert.match(saved.preview.text, /8 janvier 2099/);
  assert.ok(
    saved.preview.text.endsWith(
      "Gérer ou annuler votre précommande: https://example.test/manage",
    ),
  );
  assert.ok(
    saved.preview.html.includes(
      '" href="https://example.test/manage">Gérer ou annuler votre précommande</a>',
    ),
  );
  // Outbound copy: the link comes from the cancellation feature. A delay of
  // more than 30 days adds the cancel-and-refund offer in every language.
  const context = {
    when: "2099-03-01",
    order: "#1",
    lines: [{ count: 1, title: "Example", original: "2099-01-01" }],
  };
  const sent = (extra) =>
    applyMailDesign(d, shop, e, "delay", { ...context, ...extra }, {});
  const late = sent({ manage: "https://example.test/m?a=1&b=2", late: true });
  assert.match(late.text, /dépasse de plus de 30 jours la date initiale/);
  assert.match(late.text, /remboursé intégralement/);
  assert.ok(
    late.text.endsWith(
      "Annuler avec remboursement intégral ou gérer votre précommande: https://example.test/m?a=1&b=2",
    ),
  );
  assert.ok(late.html.includes('href="https://example.test/m?a=1&amp;b=2"'));
  assert.match(late.html, /<p>La nouvelle date d’expédition dépasse/);
  // No link available: the earlier guidance stays, and no refund is offered
  // because nothing in the app would carry it out.
  const bare = sent({ late: true });
  assert.equal(bare.text, sent({}).text);
  assert.doesNotMatch(bare.text, /remboursé intégralement|30 jours/);
  assert.match(bare.text, /contactez la boutique/);
  assert.doesNotMatch(bare.html, /href/);
  assert.doesNotMatch(sent({}).text, /30 jours/);
  assert.throws(() => sent({ manage: "http://insecure.example/" }));
  for (const locale of ["en", "es", "fr"]) {
    const copy = cancellationCopy(locale, {
      manage: "https://example.test/manage",
      late: true,
    });
    assert.ok(copy.offer && copy.label && copy.offer !== copy.label);
    assert.ok(copy.text.endsWith(": https://example.test/manage"));
    assert.doesNotMatch(copy.inert, /https:/);
    assert.equal(
      cancellationCopy(locale, {}).text,
      cancellationCopy(locale, { late: true }).text,
    );
    assert.equal(cancellationCopy(locale, { late: true }).offer, "");
  }
  const p = await mailAdmin(
    d,
    shop,
    { action: "mailPreview", kind: "delay" },
    e,
    true,
    v,
  );
  assert.match(p.sample.text, /8 janvier 2099/);
  assert.equal(d.one("select count(*) n from mail_jobs").n, 0);
  await edit({
    kind: "delay",
    locale: "fr",
    mode: "reset",
    revision: saved.revision,
  });
  const plain = await mailAdmin(
    d,
    shop,
    { action: "mailPreview", kind: "delay" },
    e,
    true,
    v,
  );
  assert.match(plain.sample.text, /New expected ship date/);
});
test("PS-12-17 owner UI loads, saves and publishes a draft, then clears privileged data on role change", async () => {
  const { d, v, e } = templates();
  const dom = new JSDOM(
    readFileSync(new URL("./mail-admin.html", import.meta.url), "utf8"),
    { runScripts: "dangerously" },
  );
  const { window: w } = dom;
  const el = (id) => w.document.getElementById("mail" + id);
  const click = async (id) => {
    el(id).click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  w.confirm = () => true;
  w.mailAction = (body) => mailAdmin(d, shop, body, e, true, v);
  w.renderMail({
    canViewAlerts: true,
    mailTemplates: true,
    notifications: mailView(d, shop, true, v),
  });
  assert.equal(el("Designer").hidden, false);
  el("Designer").open = true;
  await click("DesignLoad");
  el("Brand").value = "Local test";
  await click("Draft");
  assert.match(el("DesignPreview").textContent, /Local test/);
  assert.equal(el("Publish").hidden, false);
  await click("Publish");
  assert.match(el("DesignStatus").textContent, /Published/);
  w.renderMail(null);
  assert.equal(el("DesignPreview").textContent, "");
  assert.equal(el("Brand").value, "");
  assert.equal(el("Center").hidden, true);
  w.close();
});
test("PS-13-23 acceptance duration and censored open age use distinct shop and retention boundaries", async (t) => {
  const { d, action } = setup();
  const day = 86400000,
    now = Date.now();
  t.mock.method(Date, "now", () => now);
  const blank = mailView(d, shop).waits;
  assert.equal(blank.open.meanMs, null);
  assert.equal(blank.completed.meanMs, null);
  for (const [key, age, end, attempt] of [
    ["a", 4, 1, 1],
    ["b", 3, 2, 1],
    ["old", 35, 30, 1],
    ["inverted", 1, 4, 2],
    ["c", 5, null, 1],
    ["d", 1, null, 0],
    ["expired", 90, null, 1],
    ["failed", 6, null, 7],
    ["future", -1, null, 1],
  ]) {
    d.run(
      "insert into alerts(shop,id,recipient,created,sent,attempt) values(?,'101',?,?,?,?)",
      shop,
      key,
      now - age * day,
      end === null ? null : now - end * day,
      attempt,
    );
  }
  d.run(
    "insert into alerts(shop,id,recipient,created,sent,attempt) values(?,'101','other',?,?,1)",
    other,
    now - 15 * day,
    now - 1,
  );
  await action({ action: "enroll", id: "101", revision: 0, enabled: false });
  const result = mailView(d, shop);
  assert.equal(result.pending.waiting, 2);
  assert.equal(result.pending.held, 2);
  assert.equal(result.variants[0].waiting, 2);
  assert.deepEqual(
    { ...result.waits.open },
    { n: 2, meanMs: 3 * day, oldestMs: 5 * day },
  );
  assert.deepEqual({ ...result.waits.completed }, { n: 2, meanMs: 2 * day });
  const dom = new JSDOM(
    readFileSync(new URL("./mail-admin.html", import.meta.url), "utf8"),
    { runScripts: "dangerously" },
  );
  const { window: w } = dom;
  w.renderMail({ canViewAlerts: true, notifications: result });
  assert.match(
    w.document.querySelector("#mailAges").textContent,
    /completed wait2\.0 d/,
  );
  assert.match(
    w.document.querySelector("#mailAges").textContent,
    /open age3\.0 d/,
  );
  w.renderMail(null);
  assert.equal(w.document.querySelector("#mailAges").textContent, "");
  w.close();
});
test("PS-12-08 known retained hard bounces suppress queued variants in the originating shop only", async () => {
  const { d, n, stock, signup } = setup();
  signup();
  signup("102");
  stock(1);
  await n.send(shop, () => accepted("orig"));
  d.run("update mail_jobs set state='bounced'");
  d.run("update items set stock=1 where id='102'");
  let count = 0;
  await n.send(shop, () => {
    count++;
    return accepted("again");
  });
  assert.equal(count, 0);
  assert.equal(mailView(d, shop).states.suppressed, 1);
  stock(0);
  assert.equal(n.subscribe(shop, "101", email, true).changes, 0);
  assert.equal(n.subscribe(other, "101", email, true).changes, 1);
});

test("PS-11-10 email hold allows signup, respects revision changes, and survives legacy saves", async () => {
  const { d, action, signup, stock, n } = setup();
  const pref = { action: "enroll", enabled: true, id: "101", revision: 0 };
  for (const input of [
    { intervalMinutes: -1 },
    { intervalMinutes: 8 },
    { intervalMinutes: "5" },
    { emailEnabled: "false" },
  ])
    await assert.rejects(action({ ...pref, ...input }));
  await action({ ...pref, emailEnabled: false, intervalMinutes: 5 });
  await action({ ...pref, emailEnabled: true, intervalMinutes: 0 });
  await action({ ...pref, revision: 1, minimum: 2 });
  signup();
  assert.equal(mailView(d, shop).pending.held, 1);
  const settings = mailView(d, shop).variants.find((v) => v.id === "101");
  assert.equal(settings.emailEnabled, 0);
  assert.equal(settings.intervalMinutes, 5);
  assert.equal(mailView(d, other).variants[0].emailEnabled, 1);
  stock(3);
  let sent = 0;
  const deliver = () => accepted("message-" + ++sent);
  await n.send(shop, deliver);
  assert.equal(sent, 0);
  await action({ ...pref, revision: 2, emailEnabled: true });
  const graphql = () => confirmation("gid://shopify/ProductVariant/101", 3);
  await n.send(shop, deliver, graphql);
  await n.send(shop, deliver, async () => {
    await action({ ...pref, revision: 3, emailEnabled: false });
    return graphql();
  });
  assert.equal(sent, 0);
  assert.equal(d.one("select attempt from alerts").attempt, 0);
  await action({ ...pref, revision: 4, emailEnabled: true });
  await n.send(shop, deliver);
  assert.equal(sent, 1);
  d.run("delete from stores where shop=?", shop);
  assert.equal(d.one("select count(*) n from alert_pacing").n, 0);
});

test("PS-11-22 two workers share a persistent time gap across buyers without blocking siblings", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { d, action, v, signup, stock } = setup();
  const n = notifications(d, v, { ...env, NODE_ENV: "production" });
  await action({
    action: "enroll",
    enabled: true,
    id: "101",
    revision: 0,
    intervalMinutes: 5,
  });
  signup();
  t.mock.timers.tick(1);
  n.subscribe(shop, "101", "second@example.test");
  signup("102");
  stock(2);
  d.run("update items set stock=1 where shop=? and id='102'", shop);
  const sent = [];
  const deliver = async (_, init) => {
    sent.push(JSON.parse(init.body).to[0]);
    const call = sent.length;
    if (call === 1) await n.send(shop, deliver);
    return accepted("message-" + call);
  };
  await n.send(shop, deliver);
  assert.deepEqual(sent, [email, email]);
  assert.equal(
    d.one("select attempt from alerts where sent is null").attempt,
    0,
  );
  const restart = notifications(d, v, { ...env, NODE_ENV: "production" });
  t.mock.timers.tick(299999);
  await restart.send(shop, deliver);
  assert.equal(sent.length, 2);
  t.mock.timers.tick(1);
  await restart.send(shop, deliver);
  assert.deepEqual(sent, [email, email, "second@example.test"]);
});

test("PS-11-22 owner can hold email and set the interval independently in the rendered form", async () => {
  const { d, action } = setup();
  const dom = new JSDOM(
    readFileSync(new URL("./mail-admin.html", import.meta.url), "utf8"),
    { runScripts: "dangerously" },
  );
  const w = dom.window;
  w.mailAction = action;
  w.renderMail({
    mail: true,
    canViewAlerts: true,
    notifications: mailView(d, shop),
  });
  const form = w.document.querySelector("#mailVariants form");
  form.querySelector('[aria-label="Send emails for variant 101"]').click();
  form.querySelector('[aria-label="Email interval for variant 101"]').value =
    "15";
  form.querySelector("button").click();
  await new Promise((r) => setTimeout(r, 0));
  const row = mailView(d, shop).variants[0];
  assert.equal(row.enabled, 1);
  assert.equal(row.emailEnabled, 0);
  assert.equal(row.intervalMinutes, 15);
  assert.match(
    w.document.querySelector("#mailVariants").textContent,
    /Emails held/,
  );
  dom.window.close();
});

test("PS-11-13 new signup notices isolate shops, suppress duplicates and preserve racing requests", async () => {
  const { d, n, action, signup, stock } = setup();
  const view = (tenant = shop) => mailView(d, tenant).signups;
  assert.equal(view(), null);
  const receipt = signup();
  signup();
  n.subscribe(other, "101", email);
  const first = view();
  assert.equal(first.count, 1);
  assert.notEqual(first.cursor, receipt);
  assert.notEqual(
    first.cursor,
    d.one("SELECT code FROM alerts WHERE shop=?", shop).code,
  );
  const mark = (cursor) => action({ action: "reviewSignups", cursor });
  await mark(view(other).cursor);
  assert.deepEqual(view(), first);
  signup("102");
  const latest = view();
  assert.equal(latest.count, 2);
  await mark(first.cursor);
  assert.equal(view().count, 1);
  assert.equal(view().cursor, latest.cursor);
  assert.equal(view(other).count, 1);
  await mark(first.cursor);
  assert.equal(view().count, 1);
  assert.equal(mailView(d, shop).pending.waiting, 2);
  await mark(latest.cursor);
  signup("102");
  assert.equal(view(), null);
  withdraw(d, receipt, shop);
  const fresh = signup();
  assert.notEqual(fresh, receipt);
  assert.equal(view().count, 1);
  stock(1);
  await n.send(shop, () => accepted("qa-message"));
  assert.equal(view(), null);
  assert.equal(
    d.one("select count(*) n from signup_notices where shop=?", shop).n,
    0,
  );
  assert.equal(view(other).count, 1);
  d.run("delete from stores where shop=?", other);
  assert.equal(d.one("select count(*) n from signup_notices").n, 0);
});

test("PS-11-13 reviewed snapshots cannot dismiss a renewal or a subsequent registration", async () => {
  const { d, signup, action } = setup();
  signup();
  const old = mailView(d, shop).signups;
  d.run(
    "update alerts set created=? where shop=?",
    Date.now() - 91 * 86400000,
    shop,
  );
  assert.equal(mailView(d, shop).signups, null);
  const receipt = signup();
  const current = mailView(d, shop).signups;
  assert.notEqual(current.cursor, old.cursor);
  await action({ action: "reviewSignups", cursor: old.cursor });
  assert.deepEqual(mailView(d, shop).signups, current);
  withdraw(d, receipt, shop);
  assert.equal(mailView(d, shop).signups, null);
});

test("PS-11-13 activity banner marks only notices reviewed and clears on permission loss", async (t) => {
  const { d, signup, action } = setup();
  signup();
  const dom = new JSDOM(
    readFileSync(new URL("./mail-admin.html", import.meta.url), "utf8"),
    { runScripts: "dangerously" },
  );
  t.after(() => dom.window.close());
  const w = dom.window,
    box = w.document.querySelector("#mailSignups");
  w.mailAction = action;
  const draw = () =>
    w.renderMail({
      mail: true,
      canViewAlerts: true,
      notifications: mailView(d, shop),
    });
  draw();
  assert.match(box.textContent, /1 new waitlist signup/);
  assert.doesNotMatch(box.textContent, /@/);
  box.querySelector("button").click();
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(box.hidden);
  assert.equal(mailView(d, shop).pending.waiting, 1);
  signup("102");
  draw();
  assert.equal(box.hidden, false);
  w.renderMail({ canViewAlerts: false });
  assert.equal(box.textContent, "");
});

test("PS-12-16/17/19 staging sample renders six complete designs without saving, signing or dispatching", async () => {
  const options = { DASHBOARD_TOOLS: "1", MAIL_TEMPLATES: "0" };
  const { d, v, edit, cfg, e } = templates(options);
  const initial = d.one("select total_changes() n").n;
  for (const kind of ["restock", "delay"])
    for (const locale of ["en", "fr", "es"]) {
      const loaded = await cfg({ kind, locale });
      assert.equal(loaded.previewOnly, true);
      assert.equal(loaded.revision, 0);
      const body = { ...loaded.design, brand: "Cedar & Pine" };
      const sample = await cfg({ kind, locale, mode: "preview", design: body });
      assert.equal(sample.proof, null);
      assert.equal(sample.published, false);
      assert.ok(sample.preview.html.includes('lang="' + locale + '"'));
      assert.ok(sample.preview.html.includes("Cedar &amp; Pine"));
      assert.ok(sample.preview.subject.includes(body.brand));
      assert.ok(sample.preview.text.includes("Example"));
      assert.deepEqual(await cfg({ kind, locale }), loaded);
      const bad = await edit({
        kind,
        locale,
        mode: "preview",
        design: { ...body, body: "<iframe>" },
      });
      assert.equal(bad.editor.invalid, true);
      assert.equal(bad.editor.configuration, undefined);
    }
  for (const mode of ["reset", "publish", "save"])
    await assert.rejects(edit({ mode }), /access disabled/);
  await assert.rejects(edit({ kind: "delay" }, false), /access disabled/);
  await assert.rejects(edit({ revision: 1 }), /access disabled/);
  const load = {
    action: "mailTemplate",
    kind: "restock",
    locale: "en",
    mode: "load",
  };
  await assert.rejects(
    mailAdmin(d, other, load, e, true, v),
    /access disabled/,
  );
  for (const disabled of [{ NODE_ENV: "production" }, { DASHBOARD_TOOLS: "0" }])
    await assert.rejects(
      mailAdmin(d, shop, load, { ...e, ...disabled }, true, v),
      /access disabled/,
    );
  assert.equal(d.one("select total_changes() n").n, initial);
});
