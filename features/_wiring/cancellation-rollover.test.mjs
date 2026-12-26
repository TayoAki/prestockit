// Entirely local, synthetic accounts, Shopify and mail. Verify the actual
// server worker and POST route, including the no-current-acceptance branch.
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { createHash, randomUUID } from "node:crypto";
import { acceptanceReview, signingGate } from "../../agreement.js";
import { fixture, order, shop } from "../cancellation/fixture.mjs";
import { manageLink } from "../cancellation/link.js";
const pre = { n: 1, title: "QA", plan: "501", quantity: 1, price: "40.00" };
const ordinary = { n: 2, title: "Standard", quantity: 1, price: "60.00" };

function scenario(
  t,
  {
    legacy = false,
    approved = true,
    qa = false,
    strict = true,
    ...options
  } = {},
) {
  const now = Date.now(),
    accepted = now - 300000,
    cutoff = now - 90000;
  const { bundle } = structuredClone(acceptanceReview(qa));
  bundle.version = "fixture-earlier";
  if (legacy)
    bundle.documents[0][1] = bundle.documents[0][1].filter(
      ([title]) => title !== "Buyer cancellations and refunds",
    );
  const revision = createHash("sha256")
    .update(JSON.stringify(bundle))
    .digest("hex");
  const env = {
    NODE_ENV: "production",
    ACCEPTANCE_MODE: "live",
    FEATURE_ORDER_MAIL: "1",
    APPROVED_AGREEMENT_SHA256: acceptanceReview().revision,
    BETA_PLAN: "test",
    PARTNER_TOKEN: "fixture",
    APP_HANDLE: "fixture",
    PARTNER_ID: "1",
    APP_ID: "2",
    // The per-order grant rule is opt-in (docs/flags.md).
    ...(strict ? { CANCELLATION_REQUIRE_GRANT: "1" } : {}),
    CONTINUING_CANCELLATION_REVISIONS: JSON.stringify(
      approved ? { [revision]: new Date(cutoff).toISOString() } : {},
    ),
  };
  const orders = [
    order(1, [pre]),
    order(2, [pre, ordinary]),
    order(3, [pre]),
    order(4, [pre]),
    order(5, [pre]),
  ];
  for (const [i, o] of orders.entries())
    o.createdAt = new Date(
      [accepted + 1000, cutoff - 1, cutoff, accepted - 1, now][i],
    ).toISOString();
  const f = fixture(t, orders, { env, ...options });
  f.d.run(
    "update installations set installed=? where shop=?",
    accepted - 10000,
    shop,
  );
  const evidence = f.v.seal(shop, {
    revision,
    shop,
    at: accepted,
    ownerId: "7",
    bundle,
  });
  f.d.run(
    "insert into agreements(shop,revision,attempt,started,evidence,state,completed) values(?,?,?,?,?,?,?)",
    shop,
    revision,
    randomUUID(),
    accepted,
    evidence,
    qa ? "test_accepted" : "accepted",
    accepted,
  );
  const gate = signingGate(env, f.d, f.v);
  assert.equal(gate.accepted(shop), false);
  const link = (id) => new URL(manageLink(f.ctx, shop, String(id))).pathname;
  return { ...f, gate, link, revision };
}

test("approved earlier orders remain cancellable by both buyer routes through renewal", async (t) => {
  const f = scenario(t, { slowJob: true });
  await request(f.app).get(f.link(1)).expect(200);
  await request(f.app).post(f.link(1)).expect(303);
  assert.equal(f.fake.count("CancellationCancel"), 1);
  assert.equal(f.row(1).state, "pending");
  f.fake.finishJobs();
  await f.work();
  assert.equal(f.row(1).refund_state, "verified");
  await request(f.app).post(f.link(1)).expect(303);
  assert.equal(f.fake.count("CancellationCancel"), 1);
  await f.account("status", 2).expect(200);
  await f.account("cancel", 2).expect(200);
  assert.equal(f.fake.total(f.fake.store.get("2")), 6000);
  assert.equal(f.fake.net(f.fake.store.get("2")), 6000);
  assert.equal(f.fake.count("CancellationRefund"), 1);
  assert.equal(f.gate.accepted(shop), false);
  for (const id of [3, 4, 5]) {
    await request(f.app).post(f.link(id)).expect(404);
    await f.account("cancel", id).expect(404);
    assert.equal(f.row(id), undefined);
  }
  assert.equal(f.fake.count("CancellationCancel"), 1);
  assert.equal(f.fake.count("CancellationRefund"), 1);
});
for (const options of [{ legacy: true }, { approved: false }, { qa: true }])
  test("no refund grant for " + JSON.stringify(options), async (t) => {
    const f = scenario(t, options);
    await request(f.app).post(f.link(1)).expect(404);
    await f.account("cancel", 1).expect(401);
    assert.equal(f.fake.calls.length, 0);
  });
test("a receipt cannot be substituted across orders, erased customers, revocation or installations", async (t) => {
  const f = scenario(t);
  await request(f.app).get(f.link(1)).expect(200);
  const a = f.gate.cancellationAuthority;
  assert.ok(a.covers(shop, "1"));
  f.d.run("update cancellation_authority set order_id='2' where shop=?", shop);
  assert.equal(a.covers(shop, "2"), false);
  f.d.run("update cancellation_authority set order_id='1' where shop=?", shop);
  f.d.run("update installations set generation='new' where shop=?", shop);
  assert.equal(a.covers(shop, "1"), false);
  f.d.run("delete from agreements where shop=?", shop);
  await request(f.app).post(f.link(1)).expect(404);
  await f.hook("customers/redact", { orders_to_redact: [1] }).expect(200);
  assert.equal(f.d.one("select count(*) n from cancellation_authority").n, 0);
});
test("the current receipt cannot authorize a purchase before acceptance", async (t) => {
  const f = scenario(t, { approved: false });
  const c = f.gate.forShop(shop);
  c.handle(shop, { owner: { id: "7" } }, "agreementStart", {
    revision: c.revision,
    authorized: true,
    reviewedShop: shop,
  });
  assert.ok(f.gate.accepted(shop));
  await request(f.app).post(f.link(1)).expect(404);
  f.fake.store.get("5").createdAt = new Date().toISOString();
  await request(f.app).post(f.link(5)).expect(303);
  assert.equal(f.fake.count("CancellationCancel"), 1);
});

// The default (owner decision, App Store requirement 5.4.8): without
// CANCELLATION_REQUIRE_GRANT the same shops and orders that the tests above
// refuse are served. The buyer never needs the merchant's acceptance.
for (const options of [{ legacy: true }, { approved: false }])
  test(
    "by default a buyer cancels without any grant: " + JSON.stringify(options),
    async (t) => {
      const f = scenario(t, { ...options, strict: false, slowJob: true });
      assert.equal(f.gate.accepted(shop), false);
      assert.equal(f.gate.cancellationAuthority.canServe(shop), false);
      // The emailed link: whole order, placed before any cutoff.
      await request(f.app).get(f.link(1)).expect(200);
      await request(f.app).post(f.link(1)).expect(303);
      assert.equal(f.fake.count("CancellationCancel"), 1);
      assert.equal(f.row(1).state, "pending");
      // The worker pass still completes and verifies it for this shop.
      f.fake.finishJobs();
      await f.work();
      assert.equal(f.row(1).state, "done");
      assert.equal(f.row(1).refund_state, "verified");
      // The order status block: a mixed order, and an order placed after
      // the cutoff the strict rule would apply.
      await f.account("status", 2).expect(200);
      await f.account("cancel", 2).expect(200);
      assert.equal(f.fake.count("CancellationRefund"), 1);
      await request(f.app).post(f.link(5)).expect(303);
      assert.equal(f.fake.count("CancellationCancel"), 2);
    },
  );
