import test from "node:test";
import assert from "node:assert/strict";
import feature from "./index.js";
import { collecting, basicState, paymentStatus } from "./collect.js";
import { day, harness, shop } from "./fixture.mjs";

const start = 11 * day;
const minute = 60000;

async function attempt(outcome) {
  const h = harness();
  h.remote.place(1);
  h.hook("orders/create", { id: 1, financial_status: "partially_paid" });
  await h.tick();
  h.remote.state.outcome = outcome;
  await h.tick(h.at(start));
  assert.equal(collecting(h.d, shop, "1"), true);
  h.remote.state.outcome = "success";
  const calls = [];
  const rollover = (offset, allowed = true) =>
    feature.tick({
      ...h.at(start + offset),
      existingOrdersOnly: true,
      cancellationAuthority:
        allowed == null
          ? undefined
          : {
              covers: (domain, id) => allowed && domain === shop && id === "1",
            },
      g: async (query, args) => {
        calls.push([query, args.id ?? args.orderId]);
        return h.remote.g(query, args);
      },
    });
  return { h, calls, rollover };
}

test("rollover checks only authorized charges and releases a paid order for cancellation", async () => {
  const { h, calls, rollover } = await attempt("success");
  h.remote.place(2);
  h.hook("orders/create", { id: 2, financial_status: "partially_paid" });
  h.d.run("UPDATE deposits_plans SET state='intended',wanted=terms");
  h.remote.place(3);
  h.d.run(
    `INSERT INTO deposits_orders(shop,order_id,state,attempts,next,notice,notice_next,created,updated)
     VALUES(?,'3','failed',1,0,'failed',0,1,1)`,
    shop,
  );
  await rollover(2 * minute, false);
  await rollover(3 * minute, null);
  assert.deepEqual(calls, []);
  assert.equal(collecting(h.d, shop, "1"), true);
  await rollover(4 * minute);
  assert.deepEqual(calls, [[basicState, "gid://shopify/Order/1"]]);
  assert.equal(h.order().state, "paid");
  assert.equal(collecting(h.d, shop, "1"), false);
  assert.equal(h.order("2").state, "new");
  assert.equal(h.order("3").notice, "failed");
  assert.equal(h.remote.state.charges.length, 1);
  assert.equal(h.ctx.mail.sent.length, 0);
});

test("rollover never resends a dropped charge and releases the lock after the confirmation window", async () => {
  const { h, calls, rollover } = await attempt("drop");
  await rollover(12 * minute);
  assert.equal(collecting(h.d, shop, "1"), true);
  await rollover(7 * 3600000);
  assert.equal(h.order().reason, "unconfirmed");
  assert.equal(collecting(h.d, shop, "1"), false);
  assert.equal(h.order().resent, 0);
  assert.deepEqual(
    calls.map(([query]) => query),
    [basicState, basicState],
  );
  assert.equal(h.remote.state.charges.length, 1);
  assert.equal(h.remote.state.payments, 0);
  assert.equal(h.ctx.mail.sent.length, 0);
});

test("rollover records a declined charge without queuing another charge or message", async () => {
  for (const outcome of ["decline", "error"]) {
    const { h, calls, rollover } = await attempt(outcome);
    await rollover(2 * minute);
    await rollover(2 * day);
    assert.equal(collecting(h.d, shop, "1"), false);
    assert.equal(h.order().state, "action");
    assert.equal(h.order().notice, null);
    assert.deepEqual(
      calls.map(([query]) => query),
      outcome === "error" ? [basicState, paymentStatus] : [basicState],
    );
    assert.equal(h.remote.state.charges.length, 1);
    assert.equal(h.ctx.mail.sent.length, 0);
  }
});
