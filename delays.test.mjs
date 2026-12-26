import test from "node:test";
import assert from "node:assert/strict";
import { database, vault, expireRecords } from "./db.js";
import { delays } from "./delays.js";
const shop = "themelizard.myshopify.com",
  email = "qa@example.test",
  id = "gid://shopify/FulfillmentOrder/987";
function setup(link) {
  const d = database(":memory:"),
    v = vault(Buffer.alloc(32, 3)),
    sent = [];
  d.run("insert into stores(shop) values(?),('other.myshopify.com')", shop);
  d.run("insert into plans values(?,'2'),('other.myshopify.com','3')", shop);
  const env = {
    NODE_ENV: "staging",
    QA_INBOX: email,
    DELAY_QA_ALIAS: "alias@example.test",
  };
  const jobs = delays(
    d,
    v,
    env,
    async (u, r) => {
      sent.push(r);
      return {
        ok: !env.fail,
        status: env.fail ? 429 : 200,
        json: async () => ({ id: "x" }),
      };
    },
    link,
  );
  const line = (n) => ({
    remainingQuantity: 1,
    lineItem: {
      name: "item" + n,
      sellingPlan: {
        name: "Preorder · ships 2099-01-01",
        sellingPlanId: "gid://shopify/SellingPlan/" + n,
      },
    },
  });
  const f = {
    status: "SCHEDULED",
    fulfillAt: "2099-01-08T12:00:00Z",
    order: { id: "order", name: "#1", test: true },
    lineItems: {
      nodes: [
        line(2),
        line(3),
        { remainingQuantity: 1, lineItem: { name: "standard" } },
      ],
      pageInfo: {},
    },
  };
  const buyer = { email };
  const g = async (q) =>
    q.includes("DelayRecipient") ? { order: buyer } : { fulfillmentOrder: f };
  const enqueue = () =>
    jobs.enqueue(shop, { fulfillment_order: { id, fulfill_at: f.fulfillAt } });
  enqueue();
  return {
    d,
    f,
    env,
    buyer,
    enqueue,
    sent,
    tick: (reader = g) => jobs.tick(shop, reader),
    row: () => d.one("select * from delays"),
  };
}
test("duplicate reschedules send once, only owned preorder lines, no persistent address", async () => {
  const x = setup();
  x.enqueue();
  assert.ok(!x.row().payload.includes(id));
  await x.tick();
  x.enqueue();
  await x.tick();
  assert.equal(x.sent.length, 1);
  const m = JSON.parse(x.sent[0].body);
  assert.deepEqual(m.to, [email]);
  assert.match(m.text, /2099-01-08/);
  assert.match(m.text, /item2/);
  assert.doesNotMatch(m.text, /item3|standard/);
  assert.equal(x.row().payload, null);
  assert.equal(x.row().state, "accepted");
  expireRecords(x.d, shop, Date.now() + 31 * 86400000);
  assert.equal(x.row(), undefined);
});
for (const [label, change] of Object.entries({
  cancelled: (x) => (x.f.order.cancelledAt = "now"),
  removed: (x) => (x.f.lineItems.nodes[0].remainingQuantity = 0),
  stale: (x) => (x.f.fulfillAt = "2099-01-09"),
  earlier: (x) =>
    (x.f.lineItems.nodes[0].lineItem.sellingPlan.name =
      "Preorder · ships 2099-01-12"),
  ordinary: (x) => (x.f.lineItems.nodes[0].lineItem.sellingPlan = null),
  closed: (x) => (x.f.status = "CLOSED"),
  real: (x) => (x.f.order.test = false),
  unapproved: (x) => (x.buyer.email = "other@example.test"),
  uninstall: (x) => x.d.run("delete from stores where shop=?", shop),
})) {
  test("suppress " + label, async () => {
    const x = setup();
    change(x);
    await x.tick();
    assert.equal(x.sent.length, 0);
  });
}
test("QA alias sends to QA inbox only and provider retries reuse key", async () => {
  const x = setup();
  x.buyer.email = x.env.DELAY_QA_ALIAS;
  x.env.fail = true;
  await x.tick();
  assert.equal(x.row().state, "pending");
  await x.tick();
  assert.equal(x.sent.length, 1);
  x.d.run("update delays set retry=0");
  x.env.fail = false;
  await x.tick();
  assert.equal(x.sent.length, 2);
  assert.equal(
    x.sent[0].headers["Idempotency-Key"],
    x.sent[1].headers["Idempotency-Key"],
  );
  assert.deepEqual(JSON.parse(x.sent[1].body).to, [email]);
});
test("audit records separate shops and actors without raw identity", (t) => {
  const out = [];
  t.mock.method(console, "info", (line) => out.push(JSON.parse(line)));
  const v = vault(Buffer.alloc(32, 1));
  v.audit(shop, "alert_records", "private-operator", false);
  v.audit(shop, "alert_records", "different");
  v.audit("other.myshopify.com", "alert_records", "private-operator");
  assert.equal(out[0].allowed, false);
  assert.equal(out[0].tenant, out[1].tenant);
  assert.notEqual(out[0].actor, out[1].actor);
  assert.notEqual(out[0].actor, out[2].actor);
  assert.doesNotMatch(
    JSON.stringify(out),
    /myshopify|private-operator|different/,
  );
});

test("merged schedule follows pages and sends only for affected owned lines", async () => {
  const x = setup(),
    pages = [];
  await x.tick(async (q, { after }) => {
    if (q.includes("DelayRecipient")) return { order: x.buyer };
    pages.push(after);
    const lineItems = after
      ? x.f.lineItems
      : {
          nodes: x.f.lineItems.nodes.slice(1),
          pageInfo: { hasNextPage: true, endCursor: "next" },
        };
    return { fulfillmentOrder: { ...x.f, lineItems } };
  });
  assert.deepEqual(pages, [null, "next"]);
  assert.equal(x.sent.length, 1);
  assert.equal(JSON.parse(x.sent[0].body).text.match(/item2/g).length, 1);
});
test("a later second date is independently deliverable", async () => {
  const x = setup();
  await x.tick();
  x.f.fulfillAt = "2099-01-12T12:00:00Z";
  x.enqueue();
  await x.tick();
  assert.equal(x.sent.length, 2);
  assert.notEqual(
    x.sent[0].headers["Idempotency-Key"],
    x.sent[1].headers["Idempotency-Key"],
  );
  assert.match(JSON.parse(x.sent[1].body).text, /2099-01-12/);
});
test("missing protected email exhausts retries and erases the reference", async () => {
  const x = setup();
  x.buyer.email = null;
  for (let i = 0; i < 8; i++) {
    x.d.run("update delays set retry=0");
    await x.tick();
  }
  assert.equal(x.sent.length, 0);
  assert.equal(x.row().state, "failed");
  assert.equal(x.row().attempt, 7);
  assert.equal(x.row().payload, null);
});
test("old or inaccessible orders do not result in an email", async () => {
  const x = setup();
  await x.tick(async () => ({ fulfillmentOrder: null }));
  assert.equal(x.sent.length, 0);
  assert.equal(x.row().state, "inactive");
});
test("reject a canceled recipient order on the second lookup", async () => {
  const x = setup();
  x.buyer.cancelledAt = "now";
  await x.tick();
  assert.equal(x.sent.length, 0);
});

const manage = "https://themelizard.myshopify.com/apps/stock-options/manage";
test("delay notice carries the manage link from the cancellation feature", async () => {
  const calls = [];
  const x = setup(async (host, target, order) => {
    calls.push([Object.keys(host).sort().join(), target, order]);
    return manage;
  });
  await x.tick();
  const { text } = JSON.parse(x.sent[0].body);
  assert.ok(text.endsWith("Manage or cancel your preorder: " + manage));
  assert.doesNotMatch(text, /Cancel items|contact the store|30 days|refund/);
  assert.deepEqual(calls, [["d,env,v", shop, "order"]]);
});
test("a delay of more than 30 days past the original date offers cancel-and-refund", async () => {
  for (const [date, late] of [
    ["2099-01-31T12:00:00Z", false],
    ["2099-02-01T12:00:00Z", true],
  ]) {
    const x = setup(async () => manage);
    x.f.fulfillAt = date;
    x.d.run("delete from delays");
    x.enqueue();
    await x.tick();
    const { text } = JSON.parse(x.sent[0].body);
    assert.equal(
      /more than 30 days after the original date\. You can cancel your preorder now for a full refund to your original payment method\./.test(
        text,
      ),
      late,
    );
    assert.ok(
      text.endsWith(
        (late
          ? "Cancel for a full refund or manage your preorder: "
          : "Manage or cancel your preorder: ") + manage,
      ),
    );
  }
  // Without a link no refund is promised: the notice is exactly the one
  // sent for a short delay without the cancellation feature.
  const texts = [];
  for (const date of ["2099-01-10T12:00:00Z", "2099-03-01T12:00:00Z"]) {
    const x = setup(async () => null);
    x.f.fulfillAt = date;
    x.d.run("delete from delays");
    x.enqueue();
    await x.tick();
    const { text } = JSON.parse(x.sent[0].body);
    assert.match(text, /contact the store with your order number/);
    assert.doesNotMatch(text, /https:|30 days|refund/);
    texts.push(text.split("\n").at(-1));
  }
  assert.equal(texts[0], texts[1]);
  assert.equal(
    texts[1],
    "For cancellation options before shipping, open your order confirmation and select Cancel items if available, or contact the store with your order number.",
  );
});
test("without the cancellation feature the notice keeps the earlier guidance", async () => {
  // The default resolver: the cancellation module is absent or switched off.
  const x = setup();
  await x.tick();
  const { text } = JSON.parse(x.sent[0].body);
  assert.match(text, /select Cancel items if available/);
  assert.doesNotMatch(text, /https:|30 days/);
});
test("a retried notice must carry the same link", async () => {
  let url = manage;
  const x = setup(async () => url);
  x.env.fail = true;
  await x.tick();
  assert.equal(x.sent.length, 1);
  url = manage + "?changed=1";
  x.env.fail = false;
  x.d.run("update delays set retry=0");
  await x.tick();
  // A different payload is never submitted under the recorded key.
  assert.equal(x.sent.length, 1);
  assert.equal(x.row().state, "uncertain");
});
