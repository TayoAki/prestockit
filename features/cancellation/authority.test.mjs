import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { acceptanceReview, signingGate } from "../../agreement.js";
import { graphql } from "../../shop.js";
import cancellation from "./index.js";
import { manageLink } from "./link.js";
import { fixture, order, shop } from "./fixture.mjs";

function worker(f) {
  const { revision } = acceptanceReview();
  const gate = signingGate(
    {
      NODE_ENV: "production",
      ACCEPTANCE_MODE: "live",
      APPROVED_AGREEMENT_SHA256: revision,
    },
    f.d,
    f.v,
  );
  gate.forShop(shop).handle(shop, { owner: { id: "1" } }, "agreementStart", {
    authorized: true,
    revision,
    reviewedShop: shop,
  });
  const events = [];
  const notices = [];
  const ctx = {
    ...f.ctx,
    // Verify the explicit grant setting as well as the default in rollover tests.
    env: { ...f.ctx.env, CANCELLATION_REQUIRE_GRANT: "1" },
    shop,
    v: f.v,
    g: graphql(shop, "test", f.fake.fetch),
    cancellationAuthority: gate.cancellationAuthority,
    emit: (_, topic, payload) => events.push(payload.orderId),
    mail: {
      send: async (_, message) => {
        notices.push(message.key);
        return "accepted";
      },
    },
  };
  return { ctx, events, notices, tick: () => cancellation.tick(ctx) };
}

test("the worker recovers a pre-migration committed edit only from an authorized Shopify preorder", async (t) => {
  const mixed = (id) =>
    order(id, [
      { n: 1, title: "Desk", price: "120.00", quantity: 1, plan: "501" },
      { n: 2, title: "Mat", price: "15.00", quantity: 1 },
    ]);
  const f = fixture(t, [1, 2, 3].map(mixed), {
    faults: { CancellationEditCommit: "lost" },
  });
  const w = worker(f);
  for (const id of ["1", "2", "3"]) {
    const sale = f.fake.store.get(id);
    sale.createdAt = new Date(
      Date.now() - (id === "2" ? 86400000 : 0),
    ).toISOString();
    // A previous release committed the edit but received no answer. The
    // worker starts with requests and no per-order authorization records.
    await request(f.app)
      .post(new URL(manageLink(f.ctx, shop, id)).pathname)
      .expect(303);
    assert.equal(f.row(id).step, "commit_sent");
    assert.equal(sale.lines[0].currentQuantity, 0);
    if (id === "3")
      sale.lines[0].sellingPlan.sellingPlanId = "gid://shopify/SellingPlan/999";
  }
  assert.equal(f.d.one("select count(*) n from cancellation_authority").n, 0);
  await w.tick();
  await w.tick();
  assert.equal(f.fake.count("CancellationEditCommit"), 3);
  assert.equal(f.fake.count("CancellationRefund"), 1);
  assert.equal(f.row(1).refund_state, "verified");
  assert.deepEqual(w.events, ["1"]);
  assert.deepEqual(w.notices, ["notice-" + f.row(1).id]);
  for (const id of ["2", "3"]) {
    assert.equal(f.row(id).step, "commit_sent");
    assert.equal(f.row(id).announced, 0);
    assert.equal(f.row(id).notice, "pending");
    assert.equal(w.ctx.cancellationAuthority.covers(shop, id), false);
  }
});

test("suspended grants cannot monopolize the announcement or merchant notice batch", async (t) => {
  const f = fixture(t, []);
  const w = worker(f);
  const now = Date.now();
  for (let n = 1; n <= 61; n++) {
    const id = String(n);
    f.d.run(
      `insert into cancellation_requests(shop,order_id,id,source,mode,state,step,targets,owed_before,refund_amount,currency,label,created,sent,checked,updated)
       values(?,?,?,'link','full','done','complete','[]','0.00','0.00','EUR',?,?,?,?,?)`,
      shop,
      id,
      "id-" + id,
      f.v.seal(shop, { name: "#" + id }),
      ...Array(4).fill(now - 1000 + n),
    );
    if (n === 61)
      assert.equal(
        w.ctx.cancellationAuthority.bind(shop, id, {
          id: "gid://shopify/Order/" + id,
          createdAt: new Date(now).toISOString(),
        }),
        true,
      );
    else
      f.d.run(
        "insert into cancellation_authority(shop,order_id,proof,created) values(?,?,?,?)",
        shop,
        id,
        f.v.seal(shop, { order: id, generation: "old" }),
        now,
      );
  }
  for (let tick = 0; tick < 8; tick++) await w.tick();
  assert.deepEqual(w.events, ["61"]);
  assert.deepEqual(w.notices, ["notice-id-61"]);
  assert.equal(
    f.d.one(
      "select count(*) n from cancellation_requests where announced=0 and notice='pending'",
    ).n,
    60,
  );
});
