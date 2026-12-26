import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { database, expireRecords, vault } from "./db.js";
import { notifications } from "./alerts.js";
import { delays } from "./delays.js";
import { privacyExport } from "./privacy-export.mjs";
import { checkExport } from "./privacy-check.mjs";
import { mailView, retryWindow } from "./mail.js";

const key = Buffer.alloc(32, 42).toString("base64");
const owner = "themelizard.myshopify.com",
  other = "other.myshopify.com";
const email = "synthetic@example.test",
  when = "2099-01-08T12:00Z";
const env = {
  NODE_ENV: "staging",
  QA_INBOX: email,
  DATA_KEY: key,
  MAIL_FROM: "test@example.test",
  MAIL_TEMPLATES: "1",
  APP_URL: "https://example.test",
};
const accepted = (id) => ({ ok: true, json: async () => ({ id }) });
const day = 86400000;
function setup(t) {
  const folder = mkdtempSync(join(tmpdir(), "ps-mail-privacy-"));
  t.after(() => rmSync(folder, { force: true, recursive: true }));
  const file = join(folder, "qa.sqlite");
  const d = database(file);
  const v = vault(Buffer.from(key, "base64"));
  const jobs = notifications(d, v, env);
  const sent = [];
  const updates = delays(d, v, env, async (_, request) => {
    sent.push(request.body);
    return accepted("provider-delay-" + sent.length);
  });
  for (const shop of [owner, other]) {
    d.run("insert into stores(shop) values(?)", shop);
    d.run(
      "insert into items(shop,id,title,url,stock) values(?,'1','Sample','https://example.test/sample',0)",
      shop,
    );
    d.run("insert into plans(shop,plan) values(?,'51')", shop);
    jobs.subscribe(shop, "1", email, true, "es-MX");
  }
  const enqueue = (id) =>
    updates.enqueue(owner, {
      fulfillment_order: {
        id: "gid://shopify/FulfillmentOrder/" + id,
        fulfill_at: when,
      },
    });
  const read = async (q, { id }) =>
    q.includes("DelayRecipient")
      ? { order: { email } }
      : {
          fulfillmentOrder: {
            status: "SCHEDULED",
            fulfillAt: when,
            order: {
              id: "gid://shopify/Order/" + id.split("/").at(-1),
              name: "#QA",
              test: true,
            },
            lineItems: {
              nodes: [
                {
                  remainingQuantity: 1,
                  lineItem: {
                    name: "Sample",
                    sellingPlan: {
                      name: "Preorder · ships 2099-01-02",
                      sellingPlanId: "gid://shopify/SellingPlan/51",
                    },
                  },
                },
              ],
              pageInfo: {},
            },
          },
        };
  const erase = (orderIds) =>
    jobs.hook(owner, "customers/redact", {
      shop_domain: owner,
      customer: { id: 9, email },
      orders_to_redact: orderIds,
    });
  const deliver = async () => {
    d.run("update items set stock=1 where shop=?", owner);
    await jobs.send(owner, async () => accepted("provider-restock"));
    d.run(`insert into mail_events(shop,job,event_tag,outcome,observed)
      select shop,job,'private-event','delivered',12345 from mail_jobs where kind='restock'`);
  };
  return {
    d,
    file,
    folder,
    jobs,
    sent,
    updates,
    enqueue,
    read,
    erase,
    deliver,
  };
}
test("PS-16-06/07 data handoff includes only requested alerts, language, message outcomes and selected shipping notices", async (t) => {
  const { d, file, folder, jobs, updates, enqueue, read, erase, deliver } =
    setup(t);
  await deliver();
  enqueue(41);
  enqueue(42);
  await updates.tick(owner, read);
  jobs.hook(owner, "customers/data_request", {
    shop_domain: owner,
    customer: { id: 9, email },
    orders_requested: [41, 41],
    data_request: { id: 801 },
  });
  const out = join(folder, "export.json");
  privacyExport(file, key, owner, "801", out);
  const raw = readFileSync(out, "utf8"),
    record = JSON.parse(raw);
  assert.equal(record.notifications.length, 2);
  const [restock, notice] = record.notifications;
  assert.equal(restock.language, "es");
  assert.equal(restock.variantId, "1");
  assert.deepEqual(restock.events, [
    { observedAtMs: 12345, status: "delivered" },
  ]);
  assert.equal(notice.orderId, "41");
  assert.equal(notice.originalDispatch, "2099-01-02");
  assert.equal(notice.revisedDispatchAtMs, Date.parse(when));
  assert.doesNotMatch(
    raw,
    /private-event|provider-|order_ref|payload|job|code|receipt|tag|withdrawal|signed|other\.myshopify/,
  );
  assert.equal(checkExport(file, key, owner, "801").verified, true);
  for (const table of [
    "mail_languages",
    "delay_context",
    "delays",
    "mail_jobs",
    "mail_events",
    "alert_receipts",
  ]) {
    assert.doesNotMatch(
      JSON.stringify(d.all("select * from " + table)),
      /synthetic@example|gid:\/\/shopify|provider-restock/,
    );
  }
  erase([41]);
  erase([41]);
  assert.equal(d.one("select count(*) n from alerts where shop=?", owner).n, 0);
  assert.equal(d.one("select count(*) n from alerts where shop=?", other).n, 1);
  assert.equal(
    d.one("select count(*) n from mail_languages where shop=?", other).n,
    1,
  );
  for (const table of ["mail_events", "mail_languages", "requests"])
    assert.equal(
      d.one("select count(*) n from " + table + " where shop=?", owner).n,
      0,
    );
  assert.equal(d.one("select count(*) n from alert_receipts").n, 1);
  for (const table of ["delays", "delay_context", "mail_jobs"])
    assert.equal(d.one("select count(*) n from " + table).n, 1);
  assert.throws(() => checkExport(file, key, owner, "801"));
  assert.deepEqual(d.all("pragma foreign_key_check"), []);
});
test("PS-16-07 erasure during the first fulfillment read blocks buyer lookup and delivery; unrelated order continues", async (t) => {
  const { d, read, updates, enqueue, erase, sent } = setup(t);
  enqueue(51);
  enqueue(52);
  let erased = false;
  await updates.tick(owner, async (q, args) => {
    if (!erased) {
      erased = true;
      erase([51]);
      assert.equal(d.one("select count(*) n from delay_erasures").n, 1);
    }
    if (q.includes("DelayRecipient")) assert.ok(args.id.endsWith("/52"));
    return read(q, args);
  });
  assert.equal(sent.length, 1);
  assert.equal(d.one("select count(*) n from delay_erasures").n, 0);
  assert.equal(d.one("select count(*) n from delays").n, 1);
});
test("PS-16-07/08 a customer erasure in the recipient lookup cannot re-create a pending job", async (t) => {
  const { d, read, updates, enqueue, erase, sent } = setup(t);
  enqueue(51);
  await updates.tick(owner, async (q, args) => {
    if (q.includes("DelayRecipient")) erase([51]);
    return read(q, args);
  });
  assert.equal(sent.length, 0);
  assert.equal(d.one("select count(*) n from delays").n, 0);
  assert.equal(d.one("select count(*) n from mail_jobs").n, 0);
});
test("PS-16-08 provider metadata, translation settings and temporary guards do not outlive their source retention", async (t) => {
  const { d, read, updates, enqueue, deliver, erase } = setup(t);
  await deliver();
  enqueue(51);
  await updates.tick(owner, read);
  const now = Date.now();
  expireRecords(d, owner, now + 29 * day);
  assert.equal(d.one("select count(*) n from mail_jobs").n, 2);
  expireRecords(d, owner, now + 30 * day);
  for (const table of [
    "mail_events",
    "mail_jobs",
    "mail_languages",
    "delays",
    "delay_context",
  ])
    assert.equal(
      d.one("select count(*) n from " + table + " where shop=?", owner).n,
      0,
    );
  enqueue(52);
  erase([52]);
  assert.equal(d.one("select count(*) n from delay_erasures").n, 1);
  expireRecords(d, owner, Date.now() + retryWindow);
  assert.equal(d.one("select count(*) n from delay_erasures").n, 0);
  expireRecords(d, other, now + 90 * day);
  assert.equal(d.one("select count(*) n from mail_languages").n, 0);
  assert.equal(d.one("select count(*) n from alert_receipts").n, 0);
});
test("PS-16-08 lost restock response and a paused shipping queue release encrypted payloads at their retry deadline", async (t) => {
  const { d, jobs, enqueue } = setup(t);
  d.run("update items set stock=1 where shop=?", owner);
  await jobs.send(owner, async () => {
    throw Error("response lost");
  });
  d.run("update items set stock=0 where shop=?", owner);
  const alert = () => d.one("select * from alerts where shop=?", owner);
  const job = () => d.one("select * from mail_jobs where shop=?", owner);
  const due = job().started + retryWindow;
  enqueue(51);
  const notice = () => d.one("select * from delays where shop=?", owner);
  const noticeDue = notice().created + retryWindow;
  expireRecords(d, owner, due - 1);
  assert.ok(alert().delivery && alert().email);
  expireRecords(d, owner, due);
  assert.equal(alert().delivery, null);
  assert.equal(alert().email, "");
  assert.equal(alert().failed_at, due);
  assert.equal(alert().attempt, 7);
  assert.equal(job().state, "uncertain");
  assert.equal(job().retryable, 0);
  expireRecords(d, owner, noticeDue);
  assert.equal(notice().state, "expired");
  assert.equal(notice().payload, null);
  assert.equal(notice().attempt, 0);
  assert.ok(d.one("select email from alerts where shop=?", other).email);
  expireRecords(d, owner, due + 30 * day - 1);
  assert.ok(alert());
  expireRecords(d, owner, due + 30 * day);
  assert.equal(alert(), undefined);
  assert.equal(job(), undefined);
  assert.deepEqual(d.all("pragma foreign_key_check"), []);
});
test("PS-16-08 an in-flight lookup cannot restore or send a notice after the retry deadline sweep", async (t) => {
  const { d, read, updates, enqueue, sent } = setup(t);
  enqueue(51);
  await updates.tick(owner, async (query, args) => {
    if (query.includes("DelayRecipient"))
      expireRecords(d, owner, Date.now() + retryWindow);
    return read(query, args);
  });
  assert.equal(sent.length, 0);
  assert.equal(d.one("select state from delays").state, "expired");
  assert.equal(d.one("select payload from delays").payload, null);
  assert.equal(d.one("select state from mail_jobs").state, "expired");
});
test("PS-11-11 public quota responses hide whether an address has registered for a specific variant", (t) => {
  const { d, jobs } = setup(t);
  for (let i = 2; i <= 6; i++) {
    d.run(
      "insert into items(shop,id,title,url,stock) values(?,?,'Sample','https://example.test/sample',0)",
      owner,
      String(i),
    );
    if (i < 6) jobs.subscribePublic(owner, String(i), email, true);
  }
  const receipt = () => d.one("select count(*) n from alert_receipts").n;
  const initial = receipt();
  for (const version of [false, true]) {
    const again = jobs.subscribePublic(owner, "1", email, version);
    const limited = jobs.subscribePublic(owner, "6", email, version);
    assert.deepEqual(Object.keys(again), Object.keys(limited));
    assert.equal(again.accepted, true);
    assert.equal(limited.accepted, true);
    if (version) {
      assert.match(again.receipt, /^[A-Za-z0-9_-]{43}$/);
      assert.match(limited.receipt, /^[A-Za-z0-9_-]{43}$/);
      assert.notEqual(again.receipt, limited.receipt);
    }
    assert.equal(receipt(), initial);
    assert.equal(
      d.one("select count(*) n from alerts where shop=?", owner).n,
      5,
    );
  }
  d.atomic(() => {
    for (let i = 5; i < 500; i++)
      d.run(
        "insert into alerts(shop,id,recipient,created) values(?,'1',?,?)",
        owner,
        "quota-" + i,
        Date.now(),
      );
  });
  assert.equal(jobs.subscribePublic(owner, "1", email, true), false);
  assert.equal(
    jobs.subscribePublic(owner, "6", "new@example.test", true),
    false,
  );
  assert.equal(jobs.subscribePublic(other, "1", email, true).accepted, true);
});
test("PS-16-08 stalled delivery sweeps keep each source bounded and drain on subsequent worker passes", (t) => {
  const { d } = setup(t);
  const now = Date.now(),
    old = now - retryWindow;
  d.atomic(() => {
    for (let i = 0; i < 501; i++) {
      const id = "retry-" + i;
      d.run(
        "insert into alerts(shop,id,recipient,code,email,created,attempt) values(?,'1',?,?,?, ?,1)",
        owner,
        id,
        id,
        "sealed",
        old,
      );
      d.run(
        "insert into mail_jobs(shop,job,kind,alert_code,state,started,updated,retryable) values(?,?,'restock',?,'retry',?,?,1)",
        owner,
        id,
        id,
        old,
        old,
      );
      d.run(
        "insert into delays(shop,key,payload,created) values(?,?,?,?)",
        owner,
        id,
        "sealed",
        old,
      );
    }
  });
  const remaining = () => [
    d.one("select count(*) n from delays where payload is not null").n,
    d.one("select count(*) n from alerts where email='sealed'").n,
    d.one("select count(*) n from mail_jobs where retryable=1").n,
  ];
  assert.equal(expireRecords(d, owner, now), true);
  assert.deepEqual(remaining(), [1, 1, 1]);
  assert.equal(expireRecords(d, owner, now), false);
  assert.deepEqual(remaining(), [0, 0, 0]);
  assert.equal(
    d.one("select count(*) n from mail_jobs where state='failed'").n,
    501,
  );
  assert.equal(
    d.one("select count(*) n from delays where state='expired'").n,
    501,
  );
});

test("PS-12-10/16-06 privacy receipts distinguish a single rejection from the failure sentinel before and after upgrades", async (t) => {
  const { d, file, folder, jobs, read, updates, enqueue } = setup(t);
  d.run("update items set stock=1 where shop=?", owner);
  await jobs.send(owner, async () => ({ ok: false, status: 422 }));
  enqueue(55);
  await updates.tick(owner, read);
  jobs.hook(owner, "customers/data_request", {
    shop_domain: owner,
    customer: { id: 99, email },
    orders_requested: [55],
    data_request: { id: 288 },
  });
  function check(label, expected) {
    const out = join(folder, label + ".json");
    privacyExport(file, key, owner, "288", out);
    const { notifications: records } = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(records.length, 2);
    assert.equal(records[0].status, "failed");
    assert.equal(records[0].attempts, expected);
    assert.equal(records[1].attempts, 1);
    assert.equal(checkExport(file, key, owner, "288").verified, true);
  }
  assert.equal(
    d.one("select attempt from alerts where shop=?", owner).attempt,
    7,
  );
  check("current", 1);
  d.run("alter table mail_jobs drop column attempts");
  check("legacy", null);
  assert.ok(
    !d.all("pragma table_info(mail_jobs)").some((c) => c.name === "attempts"),
  );
  for (let i = 1; i <= 2; i++) {
    const upgraded = database(file);
    assert.equal(
      upgraded
        .all("pragma table_info(mail_jobs)")
        .filter((c) => c.name === "attempts").length,
      1,
    );
    assert.deepEqual(upgraded.all("pragma foreign_key_check"), []);
    assert.equal(upgraded.one("pragma integrity_check").integrity_check, "ok");
    assert.equal(mailView(upgraded, owner).jobs[0].attempts, null);
    check("upgraded" + i, null);
  }
});
