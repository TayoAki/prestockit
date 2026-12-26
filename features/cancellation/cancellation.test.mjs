import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { manageLink, resolveLink } from "./link.js";
import { assess, confirmWindow, decimal, refused, units } from "./engine.js";
import { verifySessionToken } from "./routes.js";
import { languages, strings } from "./page.js";
import {
  customer,
  fixture,
  merchant,
  order,
  sessionToken,
  shop,
} from "./fixture.mjs";

const preorder = (n, extra = {}) => ({
  n,
  title: "Walnut desk",
  price: "120.00",
  quantity: 1,
  plan: "501",
  ...extra,
});
const regular = (n, extra = {}) => ({
  n,
  title: "Desk mat",
  price: "30.00",
  quantity: 2,
  ...extra,
});
const path = (link) => new URL(link).pathname;

test("manage links are stable, opaque and bound to shop, order and nonce", async (t) => {
  const { app, ctx, d } = fixture(t, [order(1001, [preorder(1)])]);
  const link = manageLink(ctx, shop, "1001");
  assert.match(
    link,
    /^https:\/\/test\.invalid\/f\/cancellation\/m\/[\w-]{22}\.[\w-]{43}$/,
  );
  assert.equal(manageLink(ctx, shop, "1001"), link);
  assert.ok(!link.includes("1001") && !link.includes("demo"));
  const token = link.split("/").pop();
  assert.deepEqual(resolveLink(ctx, token), { shop, orderId: "1001" });
  // Another order gets another nonce. Swapping signatures does not work.
  const other = manageLink(ctx, shop, "1002").split("/").pop();
  assert.notEqual(other.split(".")[0], token.split(".")[0]);
  const forged = token.split(".")[0] + "." + other.split(".")[1];
  assert.equal(resolveLink(ctx, forged), undefined);
  for (const bad of [
    forged,
    "x",
    token + "a",
    "a".repeat(22) + "." + "b".repeat(43),
  ]) {
    const page = await request(app)
      .get("/f/cancellation/m/" + bad)
      .expect(404);
    assert.match(page.text, /This link is not valid/);
    await request(app)
      .post("/f/cancellation/m/" + bad)
      .expect(404);
  }
  // A token signed for the same nonce in another shop's row is refused.
  d.run("update cancellation_links set order_id='2002' where order_id='1001'");
  assert.equal(resolveLink(ctx, token), undefined);
  for (const [s, o] of [
    ["evil.example.com", "1"],
    [shop, "abc"],
    [shop, 1001],
    [shop, "gid://shopify/Order/1"],
  ])
    assert.throws(() => manageLink(ctx, s, o));
  assert.throws(() =>
    manageLink({ d, env: { ...ctx.env, APP_URL: "http://x" } }, shop, "1"),
  );
});

test("a buyer cancels a whole preorder order from the link and is refunded", async (t) => {
  const { app, ctx, fake, row, lines, work, mail } = fixture(t, [
    order(1001, [preorder(1, { quantity: 2 })], { name: "#PRIVATE-1001" }),
  ]);
  const link = path(manageLink(ctx, shop, "1001"));
  const review = await request(app)
    .get(link)
    .set("Accept-Language", "fr-CA,fr;q=0.9")
    .expect(200);
  assert.match(
    review.get("Content-Security-Policy"),
    /^default-src 'none'; style-src 'sha256-[^']+'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'$/,
  );
  assert.equal(review.get("X-Robots-Tag"), "noindex, nofollow");
  assert.equal(review.get("Referrer-Policy"), "no-referrer");
  assert.match(review.get("Cache-Control"), /no-store/);
  assert.equal(review.get("Content-Language"), "fr");
  assert.match(review.text, /<html lang="fr">/);
  assert.match(review.text, /Gérer votre précommande/);
  assert.match(review.text, /Walnut desk/);
  assert.match(review.text, /Quantité : 2/);
  assert.match(review.text, /Expédition prévue le 1 mars 2027/);
  assert.match(review.text, /240,00\s€/);
  assert.match(review.text, /Toute votre commande sera annulée/);
  // Reading changes nothing, and the first page has no form.
  assert.doesNotMatch(review.text, /<form/);
  assert.equal(fake.count("CancellationCancel"), 0);

  const confirm = await request(app)
    .get(link + "?confirm=1&lang=es")
    .expect(200);
  assert.match(confirm.text, /¿Cancelar esta reserva\?/);
  assert.match(confirm.text, /<form method="post" action="[^"]+\?lang=es">/);
  assert.match(confirm.text, /<button type="submit"/);

  const posted = await request(app).post(link).expect(303);
  assert.equal(posted.get("Location"), link);
  const sent = fake.calls.filter((c) => c.name === "CancellationCancel");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].variables, {
    orderId: "gid://shopify/Order/1001",
    staffNote: "Cancelled by the buyer through PreStockIt",
  });
  assert.match(
    sent[0].query,
    /reason:CUSTOMER,restock:true,notifyCustomer:true,refundMethod:\{originalPaymentMethodsRefund:true\}/,
  );
  assert.equal(fake.count("CancellationEditBegin"), 0);
  const saved = row(1001);
  assert.deepEqual(
    [saved.state, saved.step, saved.mode, saved.refund_state, saved.source],
    ["done", "complete", "full", "verified", "link"],
  );
  assert.equal(saved.refund_amount, "240.00");
  assert.ok(!saved.label.includes("PRIVATE"));

  const done = await request(app).get(link).expect(200);
  assert.match(done.text, /Preorder cancelled/);
  assert.match(done.text, /€240\.00 has been refunded/);
  // A second submit or a reload never cancels again.
  await request(app).post(link).expect(303);
  await work();
  assert.equal(fake.count("CancellationCancel"), 1);

  // The merchant hears about it afterwards, once, with no approval step.
  assert.equal(mail.length, 1);
  assert.deepEqual(mail[0].to, [merchant]);
  assert.match(
    mail[0].subject,
    /A buyer cancelled a preorder \(#PRIVATE-1001\)/,
  );
  assert.match(mail[0].text, /whole order was cancelled/);
  assert.match(mail[0].text, /€240\.00\. No action is needed/);
  await work();
  assert.equal(mail.length, 1);
  assert.equal(row(1001).notice, "sent");
  // Nothing about the buyer or the order reaches the logs.
  assert.ok(!lines.some((line) => /PRIVATE|1001|Walnut/.test(line)));
});

test("a mixed order loses only its preorder lines and the buyer gets a verified refund", async (t) => {
  const { app, ctx, fake, row, work, mail } = fixture(
    t,
    [order(1002, [preorder(1), regular(2), preorder(3, { plan: "999" })])],
    { locale: "es-MX" },
  );
  const link = path(manageLink(ctx, shop, "1002"));
  const review = await request(app).get(link).expect(200);
  assert.match(review.text, /Only these items are cancelled/);
  assert.match(review.text, /€120\.00/);
  // Only the line on a plan this app owns is listed.
  assert.equal(review.text.match(/<li>/g).length, 1);

  await request(app).post(link).expect(303);
  assert.equal(fake.count("CancellationCancel"), 0);
  assert.deepEqual(
    fake.calls
      .filter((c) => c.name === "CancellationEditQuantity")
      .map((c) => c.variables.line),
    ["gid://shopify/CalculatedLineItem/1"],
  );
  assert.match(
    fake.calls.find((c) => c.name === "CancellationEditQuantity").query,
    /quantity:0,restock:true/,
  );
  assert.equal(fake.count("CancellationEditCommit"), 1);
  const refunds = fake.calls.filter((c) => c.name === "CancellationRefund");
  assert.equal(refunds.length, 1);
  assert.deepEqual(refunds[0].variables.input, {
    orderId: "gid://shopify/Order/1002",
    notify: true,
    note: "Cancelled by the buyer through PreStockIt",
    currency: "EUR",
    transactions: [
      {
        orderId: "gid://shopify/Order/1002",
        parentId: "gid://shopify/OrderTransaction/10021",
        kind: "REFUND",
        gateway: "bogus",
        amount: "120.00",
      },
    ],
  });
  const saved = row(1002);
  assert.match(
    refunds[0].query,
    new RegExp(`@idempotent\\(key:"${saved.refund_key}"\\)`),
  );
  assert.deepEqual(
    [saved.state, saved.step, saved.mode, saved.refund_state],
    ["done", "complete", "partial", "verified"],
  );
  // The other lines and what was paid for them are untouched.
  const o = fake.store.get("1002");
  assert.deepEqual(
    o.lines.map((l) => l.currentQuantity),
    [0, 2, 1],
  );
  assert.equal(fake.net(o), fake.total(o));
  assert.equal(o.cancelledAt, null);
  assert.match(
    (await request(app).get(link)).text,
    /€120\.00 has been refunded/,
  );
  await work();
  assert.equal(mail.length, 1);
  assert.match(mail[0].subject, /Un comprador ha cancelado una reserva/);
  assert.match(mail[0].text, /El resto del pedido no cambia/);
  assert.equal(fake.count("CancellationRefund"), 1);
});

test("no second refund when Shopify already refunded on commit, and none when nothing was paid", async (t) => {
  const auto = fixture(t, [order(1, [preorder(1), regular(2)])], {
    autoRefund: true,
  });
  await request(auto.app)
    .post(path(manageLink(auto.ctx, shop, "1")))
    .expect(303);
  assert.equal(auto.fake.count("CancellationRefund"), 0);
  assert.deepEqual(
    [auto.row(1).state, auto.row(1).refund_state],
    ["done", "verified"],
  );
  // A deposit of 30 on a 180 order: after the edit the buyer still owes
  // money, so nothing is refunded.
  const unpaid = fixture(t, [
    order(2, [preorder(1), regular(2)], { paid: 30 }),
  ]);
  const link = path(manageLink(unpaid.ctx, shop, "2"));
  assert.match((await request(unpaid.app).get(link)).text, /€0\.00/);
  await request(unpaid.app).post(link).expect(303);
  assert.equal(unpaid.fake.count("CancellationRefund"), 0);
  assert.deepEqual(
    [unpaid.row(2).state, unpaid.row(2).refund_state],
    ["done", "none"],
  );
  assert.match((await request(unpaid.app).get(link)).text, /nothing to refund/);
  // A deposit of 100: 40 more than the remaining 60 comes back.
  const part = fixture(t, [order(3, [preorder(1), regular(2)], { paid: 100 })]);
  await request(part.app)
    .post(path(manageLink(part.ctx, shop, "3")))
    .expect(303);
  assert.equal(
    part.fake.calls.find((c) => c.name === "CancellationRefund").variables.input
      .transactions[0].amount,
    "40.00",
  );
});

test("eligibility is decided from a fresh read and every end state has its page", async (t) => {
  const { app, ctx, fake } = fixture(t, [
    order(1, [preorder(1, { quantity: 2, fulfilled: 1 })]),
    order(2, [regular(1), preorder(2, { plan: "999" })]),
    order(3, [preorder(1)], { cancelledAt: "2026-12-01T00:00:00Z" }),
    order(4, [preorder(1)], { test: false }),
    order(5, [preorder(1), preorder(2, { fulfilled: 1 }), regular(3)]),
    order(6, [preorder(1)]),
  ]);
  const page = async (id, expected) => {
    const link = path(manageLink(ctx, shop, String(id)));
    assert.match((await request(app).get(link).expect(200)).text, expected);
    await request(app).post(link).expect(303);
    return link;
  };
  await page(1, /already shipped or are being shipped/);
  await page(2, /no preorder items left to cancel/);
  await page(3, /Already cancelled/);
  // Outside production only test orders can be changed.
  await page(4, /cannot be changed here right now/);
  for (const name of ["CancellationCancel", "CancellationEditBegin"])
    assert.equal(fake.count(name), 0);
  // Rule D1 is per line: the untouched preorder line can still go.
  await page(5, /Manage your preorder/);
  assert.deepEqual(
    fake.store.get("5").lines.map((l) => l.currentQuantity),
    [0, 1, 2],
  );
  // The order changes between the page and the confirm: the confirm wins.
  const link = path(manageLink(ctx, shop, "6"));
  await request(app)
    .get(link + "?confirm=1")
    .expect(200);
  fake.store.get("6").lines[0].unfulfilledQuantity = 0;
  await request(app).post(link).expect(303);
  assert.equal(fake.count("CancellationCancel"), 0);
  assert.match((await request(app).get(link)).text, /already shipped/);
  // An order Shopify no longer returns.
  const gone = path(manageLink(ctx, shop, "404"));
  assert.match((await request(app).get(gone)).text, /cannot be changed here/);
});

test("a lost orderCancel answer is reconciled by reading and never sent twice", async (t) => {
  const { app, ctx, fake, row, work, d, hook } = fixture(
    t,
    [order(1, [preorder(1)]), order(2, [preorder(1)])],
    { faults: { CancellationCancel: "lost" } },
  );
  const link = path(manageLink(ctx, shop, "1"));
  await request(app).post(link).expect(303);
  assert.deepEqual([row(1).state, row(1).step], ["pending", "cancel_sent"]);
  // Shopify did cancel. The next read sees it. No second mutation.
  const page = await request(app).get(link).expect(200);
  assert.match(page.text, /Preorder cancelled/);
  assert.deepEqual([row(1).state, row(1).refund_state], ["done", "verified"]);
  await request(app).post(link).expect(303);
  assert.equal(fake.count("CancellationCancel"), 1);

  // The answer is lost and Shopify did not cancel: the buyer sees "in
  // progress" and nothing is sent again while the outcome is unconfirmed.
  fake.faults.CancellationCancel = "dropped";
  const second = path(manageLink(ctx, shop, "2"));
  await request(app).post(second).expect(303);
  assert.match(
    (await request(app).get(second)).text,
    /Cancellation in progress/,
  );
  await request(app).post(second).expect(303);
  await hook("orders/cancelled", { id: 2 }).expect(200);
  await work();
  assert.equal(fake.count("CancellationCancel"), 2);
  assert.equal(row(2).state, "pending");
  // A fresh negative read after the window settles it as not applied. Only
  // then may the buyer deliberately ask again.
  d.run(
    "update cancellation_requests set sent=? where order_id='2'",
    Date.now() - confirmWindow - 1000,
  );
  await work();
  assert.deepEqual([row(2).state, row(2).reason], ["failed", "try_again"]);
  assert.equal(fake.count("CancellationCancel"), 2);
  delete fake.faults.CancellationCancel;
  const retry = await request(app).post(second).expect(303);
  assert.equal(retry.get("Location"), second);
  assert.equal(fake.count("CancellationCancel"), 3);
  assert.equal(row(2).state, "done");
});

test("the cancel job is polled, and a refusal changes nothing", async (t) => {
  const slow = fixture(t, [order(1, [preorder(1)])], { slowJob: true });
  const link = path(manageLink(slow.ctx, shop, "1"));
  await request(slow.app).post(link).expect(303);
  assert.deepEqual(
    [slow.row(1).state, slow.row(1).step],
    ["pending", "cancel_job"],
  );
  assert.ok(slow.fake.count("CancellationJob") >= 3);
  assert.match((await request(slow.app).get(link)).text, /in progress/);
  slow.fake.finishJobs();
  await slow.work();
  assert.equal(slow.row(1).state, "done");
  assert.equal(slow.fake.count("CancellationCancel"), 1);

  // The job ends without cancelling: settled as failed, a retry is allowed.
  const broken = fixture(t, [order(1, [preorder(1)])], { jobFails: true });
  const again = path(manageLink(broken.ctx, shop, "1"));
  const failed = await request(broken.app).post(again).expect(303);
  assert.equal(failed.get("Location"), again + "?retry=1");
  assert.equal(broken.row(1).state, "failed");
  assert.match(
    (await request(broken.app).get(again + "?retry=1")).text,
    /role="alert">We could not complete the cancellation/,
  );

  for (const fault of ["refused", "denied"]) {
    const no = fixture(t, [order(1, [preorder(1)])], {
      faults: { CancellationCancel: fault },
    });
    const target = path(manageLink(no.ctx, shop, "1"));
    await request(no.app).post(target).expect(303);
    assert.equal(no.row(1).state, "failed");
    assert.equal(no.fake.store.get("1").cancelledAt, null);
    await no.work();
    assert.equal(no.mail.length, 0);
  }
});

test("a lost commit or refund answer is confirmed by reading, and a refund is never doubled", async (t) => {
  const mixed = () => [order(1, [preorder(1), regular(2)])];
  // Commit applied, answer lost.
  const a = fixture(t, mixed(), { faults: { CancellationEditCommit: "lost" } });
  const link = path(manageLink(a.ctx, shop, "1"));
  await request(a.app).post(link).expect(303);
  assert.deepEqual([a.row(1).state, a.row(1).step], ["pending", "commit_sent"]);
  assert.equal(a.fake.count("CancellationRefund"), 0);
  await a.hook("orders/edited", { order_edit: { order_id: 1 } }).expect(200);
  await a.work();
  assert.deepEqual(
    [a.row(1).state, a.row(1).refund_state],
    ["done", "verified"],
  );
  assert.equal(a.fake.count("CancellationEditCommit"), 1);
  assert.equal(a.fake.count("CancellationRefund"), 1);

  // Commit not applied, answer lost: no refund, no second commit.
  const b = fixture(t, mixed(), {
    faults: { CancellationEditCommit: "dropped" },
  });
  await request(b.app)
    .post(path(manageLink(b.ctx, shop, "1")))
    .expect(303);
  await b.work();
  assert.equal(b.row(1).state, "pending");
  b.d.run("update cancellation_requests set sent=sent-?", confirmWindow + 1000);
  await b.work();
  assert.equal(b.row(1).state, "failed");
  assert.equal(b.fake.count("CancellationEditCommit"), 1);
  assert.equal(b.fake.count("CancellationRefund"), 0);

  // Refund applied, answer lost: the read confirms it, nothing is repeated.
  const c = fixture(t, mixed(), { faults: { CancellationRefund: "lost" } });
  await request(c.app)
    .post(path(manageLink(c.ctx, shop, "1")))
    .expect(303);
  assert.deepEqual([c.row(1).state, c.row(1).step], ["pending", "refund_sent"]);
  await c.work();
  assert.deepEqual(
    [c.row(1).state, c.row(1).refund_state],
    ["done", "verified"],
  );
  assert.equal(c.fake.count("CancellationRefund"), 1);

  // Refund not applied, answer lost: repeated only with the same
  // idempotency key and the identical input, then confirmed.
  const e = fixture(t, mixed(), { faults: { CancellationRefund: "dropped" } });
  await request(e.app)
    .post(path(manageLink(e.ctx, shop, "1")))
    .expect(303);
  await e.work();
  assert.equal(e.fake.count("CancellationRefund"), 1);
  e.d.run("update cancellation_requests set sent=sent-61000");
  delete e.fake.faults.CancellationRefund;
  await e.work();
  const sent = e.fake.calls.filter(
    (call) => call.name === "CancellationRefund",
  );
  assert.equal(sent.length, 2);
  assert.equal(sent[0].query, sent[1].query);
  assert.deepEqual(sent[0].variables, sent[1].variables);
  assert.deepEqual(
    [e.row(1).state, e.row(1).refund_state],
    ["done", "verified"],
  );
  const o = e.fake.store.get("1");
  assert.equal(o.transactions.filter((tx) => tx.kind === "REFUND").length, 1);
  assert.equal(e.fake.net(o), 6000);
});

test("after a dropped refund a partial merchant credit blocks the original amount", async (t) => {
  for (const status of ["SUCCESS", "PENDING", "AWAITING_RESPONSE", "UNKNOWN"]) {
    let credit;
    const mixed = order(1, [preorder(1, { price: "40.00" }), regular(2)]);
    const f = fixture(t, [mixed], {
      faults: { CancellationRefund: "dropped" },
      afterCommit: (_, refund) => {
        credit = refund;
      },
    });
    await request(f.app)
      .post(path(manageLink(f.ctx, shop, "1")))
      .expect(303);
    const original = f.row(1);
    assert.equal(original.step, "refund_sent");
    assert.equal(f.fake.total(mixed), 6000);
    credit(1000, status);
    delete f.fake.faults.CancellationRefund;
    f.d.run("UPDATE cancellation_requests SET sent=sent-61000");
    await f.work();
    await f.work();
    assert.equal(f.fake.count("CancellationRefund"), 1);
    assert.equal(f.fake.net(mixed), status === "SUCCESS" ? 9000 : 10000);
    assert.equal(f.row(1).refund_key, original.refund_key);
    assert.equal(f.row(1).refund_plan, original.refund_plan);
    assert.equal(f.row(1).state, "review");
    assert.match(f.mail[0].text, /Action needed/);
  }
});

test("pending credits on commit and after a lost refund wait for settlement", async (t) => {
  for (const initial of ["PENDING", "AWAITING_RESPONSE", "UNKNOWN", "lost"]) {
    const onCommit = initial !== "lost";
    for (const status of ["FAILURE", "SUCCESS"]) {
      const mixed = order(1, [preorder(1, { price: "40.00" }), regular(2)]);
      const f = fixture(
        t,
        [mixed],
        onCommit
          ? { afterCommit: (_, refund) => refund(4000, initial) }
          : { pendingRefund: true, faults: { CancellationRefund: "lost" } },
      );
      const link = path(manageLink(f.ctx, shop, "1"));
      await request(f.app).post(link).expect(303);
      f.d.run("UPDATE cancellation_requests SET sent=sent-61000");
      await f.work();
      assert.equal(
        f.fake.count("CancellationRefund"),
        onCommit ? 0 : 1,
        initial,
      );
      assert.equal(f.row(1).refund_state, "pending", initial);
      assert.equal(f.mail.length, 0);
      assert.match((await request(f.app).get(link)).text, /is on its way/);
      mixed.transactions.find((tx) => tx.kind === "REFUND").status = status;
      await f.hook("refunds/create", { order_id: 1 }).expect(200);
      await f.work();
      if (status === "SUCCESS") {
        assert.equal(f.row(1).refund_state, "verified");
        assert.equal(f.fake.net(mixed), 6000);
        assert.match(f.mail[0].text, /No action is needed/);
      } else {
        assert.notEqual(f.row(1).refund_state, "verified");
        assert.equal(f.fake.net(mixed), 10000);
        f.d.run(
          "UPDATE cancellation_requests SET updated=updated-86401000, recheck=1",
        );
        await f.work();
        assert.equal(f.row(1).state, "review");
        assert.match(f.mail[0].text, /Action needed/);
      }
      assert.equal(f.fake.count("CancellationRefund"), onCommit ? 0 : 1);
    }
  }
});

test("unresolved refunds reduce the quote and reserve the original payment", async (t) => {
  for (const status of ["AWAITING_RESPONSE", "UNKNOWN"]) {
    const mixed = order(1, [preorder(1, { price: "40.00" }), regular(2)]);
    const [first] = mixed.transactions;
    first.amount = 1000;
    const second = { ...first, id: first.id + "2", amount: 9000 };
    mixed.transactions.push(second, {
      ...first,
      id: first.id + "3",
      kind: "REFUND",
      parent: first.id,
      status,
    });
    const f = fixture(t, [mixed]);
    const link = path(manageLink(f.ctx, shop, "1"));
    assert.match((await request(f.app).get(link)).text, /€30\.00/, status);
    await request(f.app).post(link).expect(303);
    const sent = f.fake.calls.find(
      (call) => call.name === "CancellationRefund",
    );
    assert.deepEqual(
      sent.variables.input.transactions.map((tx) => [tx.parentId, tx.amount]),
      [[second.id, "30.00"]],
    );
    assert.equal(f.row(1).refund_state, "pending");
    mixed.transactions[2].status = "SUCCESS";
    await f.hook("refunds/create", { order_id: 1 }).expect(200);
    await f.work();
    assert.equal(f.row(1).refund_state, "verified");
    assert.equal(f.fake.net(mixed), f.fake.total(mixed));
  }
});

test("an order edit cannot verify a failed refund by absorbing the overpayment", async (t) => {
  const mixed = order(1, [preorder(1), regular(2)]);
  const f = fixture(t, [mixed], { pendingRefund: true });
  await request(f.app)
    .post(path(manageLink(f.ctx, shop, "1")))
    .expect(303);
  mixed.transactions.find((tx) => tx.kind === "REFUND").status = "FAILURE";
  mixed.lines[1].price += 6000;
  assert.equal(f.fake.net(mixed), f.fake.total(mixed));
  await f.hook("orders/edited", { order_edit: { order_id: 1 } }).expect(200);
  await f.work();
  assert.notEqual(f.row(1).refund_state, "verified");
  assert.equal(f.mail.length, 0);
});

test("a credit already pending when the refund is planned must settle too", async (t) => {
  const mixed = order(1, [preorder(1, { price: "40.00" }), regular(2)]);
  const f = fixture(t, [mixed], {
    afterCommit: (_, refund) => refund(1000, "PENDING"),
  });
  await request(f.app)
    .post(path(manageLink(f.ctx, shop, "1")))
    .expect(303);
  assert.equal(f.fake.net(mixed), 7000);
  assert.equal(f.row(1).refund_state, "pending");
  assert.deepEqual(
    mixed.transactions
      .filter((tx) => tx.kind === "REFUND")
      .map((tx) => [tx.amount, tx.status]),
    [
      [1000, "PENDING"],
      [3000, "SUCCESS"],
    ],
  );
  mixed.transactions.find((tx) => tx.status === "PENDING").status = "SUCCESS";
  await f.hook("refunds/create", { order_id: 1 }).expect(200);
  await f.work();
  assert.equal(f.row(1).refund_state, "verified");
  assert.equal(f.fake.count("CancellationRefund"), 1);
  assert.equal(f.fake.net(mixed), f.fake.total(mixed));
});

test("a refund that cannot be confirmed is escalated to the merchant, not hidden", async (t) => {
  const { app, ctx, fake, row, work, d, mail } = fixture(
    t,
    [order(1, [preorder(1), regular(2)])],
    { faults: { CancellationRefund: "refused" } },
  );
  const link = path(manageLink(ctx, shop, "1"));
  await request(app).post(link).expect(303);
  for (let pass = 0; pass < 4; pass++) {
    d.run("update cancellation_requests set sent=sent-61000");
    await work();
  }
  assert.equal(fake.count("CancellationRefund"), 3);
  assert.deepEqual([row(1).state, row(1).reason], ["review", "refund_refused"]);
  assert.match(
    (await request(app).get(link)).text,
    /could not confirm your refund of €120\.00/,
  );
  assert.equal(mail.length, 1);
  assert.match(
    mail[0].text,
    /Action needed: the refund of €120\.00 could not be confirmed/,
  );
  // A pending refund is verified later, when Shopify shows it.
  const slow = fixture(t, [order(2, [preorder(1), regular(2)])], {
    pendingRefund: true,
  });
  await request(slow.app)
    .post(path(manageLink(slow.ctx, shop, "2")))
    .expect(303);
  assert.deepEqual(
    [slow.row(2).state, slow.row(2).refund_state],
    ["done", "pending"],
  );
  await slow.work();
  assert.equal(slow.mail.length, 0);
  for (const tx of slow.fake.store.get("2").transactions) tx.status = "SUCCESS";
  await slow.work();
  assert.equal(slow.row(2).refund_state, "pending");
  await slow.hook("refunds/create", { order_id: 2 }).expect(200);
  await slow.hook("refunds/create", { order_id: 2 }, false).expect(401);
  await slow.work();
  assert.equal(slow.row(2).refund_state, "verified");
  assert.equal(slow.mail.length, 1);
  assert.equal(slow.fake.count("CancellationRefund"), 1);
});

test("customer accounts wait for settlement and never promise a refund under review", async (t) => {
  const f = fixture(t, [order(1, [preorder(1), regular(2)])], {
    pendingRefund: true,
  });
  await f.account("cancel", 1).expect(200, { state: "pending" });
  const waiting = (await f.account("status", 1).expect(200)).body;
  assert.equal(waiting.reason, "pending");
  assert.equal(waiting.eligible, false);
  const tx = f.fake.store
    .get("1")
    .transactions.find((x) => x.kind === "REFUND");
  tx.status = "SUCCESS";
  await f.hook("refunds/create", { order_id: 1 }).expect(200);
  await f.work();
  assert.equal((await f.account("status", 1)).body.reason, "cancelled");
  assert.equal(f.fake.count("CancellationRefund"), 1);

  const review = fixture(t, [order(2, [preorder(1), regular(2)])], {
    faults: { CancellationRefund: "refused" },
  });
  await review.account("cancel", 2).expect(200, { state: "pending" });
  for (let pass = 0; pass < 4; pass++) {
    review.d.run("UPDATE cancellation_requests SET sent=sent-61000");
    await review.work();
  }
  assert.equal(review.row(2).state, "review");
  const count = review.fake.count("CancellationRefund");
  await review
    .account("cancel", 2)
    .expect(200, { state: "pending", reason: "refund_review" });
  const status = (await review.account("status", 2).expect(200)).body;
  assert.equal(status.eligible, false);
  assert.equal(status.reason, "pending");
  assert.equal(status.refundState, "review");
  const page = await request(review.app)
    .get(path(status.manageUrl))
    .expect(200);
  assert.match(page.text, /could not confirm your refund/);
  assert.doesNotMatch(page.text, /has been refunded|has been told/);
  assert.equal(review.fake.count("CancellationRefund"), count);
});

test("customer account endpoints authorize from the session token and the order's customer", async (t) => {
  const { app, account, fake, row } = fixture(t, [
    order(1, [preorder(1), regular(2)]),
    order(2, [preorder(1)], { customer: "gid://shopify/Customer/8" }),
    order(3, [preorder(1)], { customer: null }),
  ]);
  const preflight = await request(app)
    .options("/f/cancellation/account/cancel")
    .set("Origin", "https://extensions.shopifycdn.com")
    .set("Access-Control-Request-Method", "POST")
    .expect(204);
  assert.equal(preflight.get("Access-Control-Allow-Origin"), "*");
  assert.match(preflight.get("Access-Control-Allow-Headers"), /Authorization/);

  const now = Math.floor(Date.now() / 1000);
  for (const token of [
    null,
    "garbage",
    sessionToken({}, "wrong-secret"),
    sessionToken({ exp: now - 1 }),
    sessionToken({ nbf: now + 600 }),
    sessionToken({ aud: "another-app" }),
    sessionToken({ dest: "other.myshopify.com" }),
    sessionToken({ dest: "evil.example.com" }),
    sessionToken({ iss: "https://" + shop + "/admin" }),
    sessionToken({ alg: "none" }),
  ])
    for (const op of ["status", "cancel"]) {
      const refused = await account(op, 1, token).expect(401);
      assert.deepEqual(refused.body, { error: "unauthorized" });
      assert.equal(refused.get("Access-Control-Allow-Origin"), "*");
    }
  await account("cancel", 1, sessionToken({ sub: undefined })).expect(403, {
    error: "customer_required",
  });
  // Someone else's order, a guest order and a missing order look the same.
  for (const id of [2, 3, 999])
    for (const op of ["status", "cancel"])
      await account(op, id).expect(404, { error: "not_found" });
  // The body cannot name the shop or the customer.
  await request(app)
    .post("/f/cancellation/account/cancel")
    .set("Authorization", "Bearer " + sessionToken())
    .send({
      orderId: "gid://shopify/Order/2",
      customer: "gid://shopify/Customer/8",
    })
    .expect(400, { error: "invalid" });
  await account("cancel", undefined).expect(400);
  await request(app)
    .post("/f/cancellation/account/status")
    .set("Authorization", "Bearer " + sessionToken())
    .send({ orderId: "1" })
    .expect(400);
  assert.equal(fake.count("CancellationEditBegin"), 0);
  assert.equal(row(1), undefined);

  const status = await account("status", 1).expect(200);
  assert.equal(status.get("Access-Control-Allow-Origin"), "*");
  const { manageUrl, ...rest } = status.body;
  assert.deepEqual(rest, {
    eligible: true,
    lines: [{ title: "Walnut desk", quantity: 1, shipDate: "2027-03-01" }],
    refund: { amount: "120.00", currencyCode: "EUR" },
  });
  assert.match(manageUrl, /^https:\/\/test\.invalid\/f\/cancellation\/m\//);
  assert.match(
    (await request(app).get(path(manageUrl))).text,
    /Manage your preorder/,
  );

  await account("cancel", 1).expect(200, { state: "cancelled" });
  assert.equal(row(1).source, "account");
  // Asking again is safe and changes nothing.
  await account("cancel", 1).expect(200, { state: "cancelled" });
  assert.equal(fake.count("CancellationEditCommit"), 1);
  assert.equal(fake.count("CancellationRefund"), 1);
  const after = await account("status", 1).expect(200);
  assert.deepEqual(
    { ...after.body, manageUrl: undefined },
    {
      eligible: false,
      reason: "cancelled",
      lines: [],
      refund: { amount: "120.00", currencyCode: "EUR" },
      manageUrl: undefined,
    },
  );
});

test("customer account cancel reports every contract state", async (t) => {
  const { account, fake } = fixture(
    t,
    [
      order(1, [preorder(1)], { cancelledAt: "2026-12-01T00:00:00Z" }),
      order(2, [preorder(1, { fulfilled: 1 })]),
      order(3, [preorder(1)]),
    ],
    { faults: { CancellationCancel: "dropped" } },
  );
  await account("cancel", 1).expect(200, { state: "already_cancelled" });
  await account("status", 1)
    .expect(200)
    .then(({ body }) => {
      assert.equal(body.eligible, false);
      assert.equal(body.reason, "cancelled");
    });
  await account("cancel", 2).expect(200, {
    state: "ineligible",
    reason: "fulfilled",
  });
  await account("cancel", 3).expect(200, { state: "pending" });
  await account("cancel", 3).expect(200, { state: "pending" });
  assert.equal(fake.count("CancellationCancel"), 1);
  await account("status", 3)
    .expect(200)
    .then(({ body }) => {
      assert.equal(body.eligible, false);
      assert.equal(body.reason, "pending");
    });
  // Shopify is unreachable: a clear failure, never a guess.
  fake.options.down = true;
  await account("status", 2).expect(503, { error: "unavailable" });
});

test("session token verification covers signature, audience, expiry and shop", () => {
  const env = { SHOPIFY_API_KEY: "fixture", SHOPIFY_API_SECRET: "fixture" };
  assert.deepEqual(verifySessionToken(env, sessionToken()), { shop, customer });
  assert.deepEqual(
    verifySessionToken(env, sessionToken({ dest: "https://" + shop })),
    { shop, customer },
  );
  assert.equal(
    verifySessionToken({ ...env, SHOPIFY_API_SECRET: "" }, sessionToken()),
    undefined,
  );
  assert.equal(verifySessionToken(env, sessionToken() + "x"), undefined);
  assert.equal(
    verifySessionToken(env, sessionToken(), Date.now() + 301000),
    undefined,
  );
});

test("with the flag off nothing is served, and stored data is still erased and expired", async (t) => {
  const on = fixture(t, [order(1, [preorder(1)])]);
  const link = path(manageLink(on.ctx, shop, "1"));
  const off = fixture(t, [order(1, [preorder(1)]), order(2, [preorder(1)])], {
    env: { FEATURE_CANCELLATION: "0" },
  });
  const dead = path(manageLink(off.ctx, shop, "1"));
  await request(off.app).get(dead).expect(404);
  await request(off.app).post(dead).expect(404);
  await off.account("status", 1).expect(404);
  await off.account("cancel", 1).expect(404);
  await off.hook("refunds/create", { order_id: 1 }).expect(400);
  assert.equal(off.fake.calls.length, 0);
  assert.ok(link);

  // Data written while the feature was on.
  const day = 86400000;
  const insert = (id, state, age) => {
    manageLink(off.ctx, shop, id);
    off.d.run(
      "update cancellation_links set touched=? where order_id=?",
      Date.now() - age * day,
      id,
    );
    off.d.run(
      `insert into cancellation_requests(shop,order_id,id,source,mode,state,step,targets,owed_before,refund_amount,currency,label,created,sent,checked,updated)
       values(?,?,?,'link','full',?,'complete','[]','0.00','1.00','EUR',?,?,?,?,?)`,
      shop,
      id,
      "id-" + id,
      state,
      off.v.seal(shop, { name: "#" + id }),
      ...Array(4).fill(Date.now() - age * day),
    );
  };
  insert("10", "done", 181);
  insert("11", "done", 179);
  insert("12", "pending", 181);
  insert("13", "pending", 401);
  insert("14", "review", 1);
  insert("15", "done", 1);
  const ids = (table) =>
    off.d
      .all(`select order_id from ${table} order by order_id`)
      .map((r) => r.order_id);
  await off.work();
  assert.deepEqual(ids("cancellation_requests"), ["11", "12", "14", "15"]);
  assert.deepEqual(ids("cancellation_links"), [
    "1",
    "10",
    "11",
    "12",
    "14",
    "15",
  ]);
  assert.equal(off.fake.calls.length, 0);

  // customers/redact names the orders to forget.
  await off
    .hook(
      "customers/redact",
      {
        shop_domain: shop,
        customer: { id: 7 },
        orders_to_redact: [14, 1],
      },
      false,
    )
    .expect(401);
  await off
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 7 },
      orders_to_redact: [14, 1],
    })
    .expect(200);
  assert.deepEqual(ids("cancellation_requests"), ["11", "12", "15"]);
  assert.deepEqual(ids("cancellation_links"), ["10", "11", "12", "15"]);
  await request(off.app).get(dead).expect(404);
  // shop/redact removes everything through the stores cascade.
  await off.hook("shop/redact", { shop_domain: shop }).expect(200);
  assert.deepEqual(ids("cancellation_requests"), []);
  assert.deepEqual(ids("cancellation_links"), []);
});

test("an erased link stops working while the feature is on", async (t) => {
  const { app, ctx, hook } = fixture(t, [order(1, [preorder(1)])]);
  const link = path(manageLink(ctx, shop, "1"));
  await request(app).get(link).expect(200);
  await hook("customers/redact", {
    shop_domain: shop,
    customer: { id: 7 },
    orders_to_redact: [1],
  }).expect(200);
  await request(app).get(link).expect(404);
});

test("the portal is rate limited per link", async (t) => {
  const { app, ctx, fake } = fixture(t, [
    order(1, [preorder(1, { fulfilled: 1 })]),
  ]);
  const link = path(manageLink(ctx, shop, "1"));
  for (let n = 0; n < 6; n++) await request(app).post(link).expect(303);
  await request(app).post(link).expect(429);
  const reads = fake.count("CancellationOrder");
  await request(app).post(link).expect(429);
  assert.equal(fake.count("CancellationOrder"), reads);
});

test("the merchant list needs order access and shows no approval step", async (t) => {
  const { app, ctx } = fixture(t, [order(1, [preorder(1)], { name: "#1" })]);
  await request(app)
    .post(path(manageLink(ctx, shop, "1")))
    .expect(303);
  const load = (target) =>
    request(target)
      .post("/admin")
      .set("Authorization", "Bearer t")
      .send({ action: "load" });
  const view = (await load(app).expect(200)).body.features.cancellation;
  assert.equal(view.canView, true);
  assert.equal(view.rows.length, 1);
  const { at, ...listed } = view.rows[0];
  assert.deepEqual(listed, {
    order: "#1",
    source: "link",
    mode: "full",
    status: "refunded",
    amount: "120.00",
    currency: "EUR",
  });
  await request(app).post("/admin").send({ action: "load" }).expect(401);
  const viewer = fixture(t, [order(1, [preorder(1)])], {
    scope: "write_products,write_purchase_options",
  });
  await request(viewer.app)
    .post(path(manageLink(viewer.ctx, shop, "1")))
    .expect(303);
  assert.deepEqual(
    (await load(viewer.app).expect(200)).body.features.cancellation,
    {
      canView: false,
      rows: [],
    },
  );

  // The panel renders the list in the merchant's language, as text only.
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  for (const [language, title, state] of [
    ["en-US", "Buyer cancellations", "Cancelled and refunded"],
    ["fr-FR", "Annulations par les clients", "Annulée et remboursée"],
    ["es-ES", "Cancelaciones de compradores", "Cancelado y reembolsado"],
  ]) {
    const w = new JSDOM("<div id=cards></div>", { runScripts: "outside-only" })
      .window;
    Object.defineProperty(w.navigator, "language", { value: language });
    w.eval(/<script>([\s\S]*)<\/script>/.exec(html)[1]);
    const parent = w.document.getElementById("cards");
    const rows = [{ ...view.rows[0], order: "<b>#1</b>" }];
    w.psFeatures.cancellation(parent, { canView: true, rows });
    assert.equal(parent.querySelector("summary").textContent, title);
    assert.equal(parent.querySelector("tbody th").textContent, "<b>#1</b>");
    assert.equal(
      parent.querySelector("tbody td:last-child").textContent,
      state,
    );
    assert.equal(parent.querySelectorAll("button,form,input").length, 0);
    parent.replaceChildren();
    w.psFeatures.cancellation(parent, { canView: false, rows: [] });
    w.psFeatures.cancellation(parent, { failed: true });
    assert.equal(parent.querySelectorAll("table").length, 0);
    w.close();
  }
});

test("money and eligibility arithmetic", () => {
  assert.equal(decimal(units("12.5")), "12.50");
  assert.equal(decimal(units("0.125")), "0.125");
  assert.equal(decimal(units("1000")), "1000.00");
  assert.equal(decimal(units("-3.07")), "-3.07");
  assert.throws(() => units("1e3"));
  const d = {
    one: (sql, s, plan) => (plan === "501" ? { eta: null } : undefined),
  };
  const money = (amount) => ({
    presentmentMoney: { amount, currencyCode: "USD" },
  });
  const line = (id, plan, extra = {}) => ({
    id: "gid://shopify/LineItem/" + id,
    name: "Line " + id,
    quantity: 2,
    currentQuantity: 2,
    unfulfilledQuantity: 2,
    sellingPlan: plan
      ? { sellingPlanId: "gid://shopify/SellingPlan/" + plan, name: "Later" }
      : null,
    discountedUnitPriceAfterAllDiscountsSet: money("10.00"),
    taxLines: [{ priceSet: money("4.00") }],
    ...extra,
  });
  const base = {
    id: "gid://shopify/Order/1",
    name: "#1",
    test: true,
    cancelledAt: null,
    taxesIncluded: false,
    presentmentCurrencyCode: "USD",
    netPaymentSet: money("53.00"),
    currentTotalPriceSet: money("53.00"),
    incomplete: false,
  };
  // Taxes on top: 2 x 10 + 4 tax for the preorder line, shipping stays paid.
  const mixed = assess(d, { NODE_ENV: "production" }, shop, {
    ...base,
    lines: [line(1, "501"), line(2, null)],
  });
  assert.equal(mixed.mode, "partial");
  assert.deepEqual(mixed.refund, { amount: "24.00", currencyCode: "USD" });
  assert.equal(mixed.lines[0].shipDate, null);
  // In production a real order is eligible. A whole-order cancel returns
  // everything that was paid, shipping included.
  const whole = assess(d, { NODE_ENV: "production" }, shop, {
    ...base,
    test: false,
    lines: [line(1, "501")],
  });
  assert.equal(whole.mode, "full");
  assert.equal(whole.refund.amount, "53.00");
  assert.equal(
    assess(d, {}, shop, { ...base, incomplete: true, lines: [line(1, "501")] })
      .reason,
    "unavailable",
  );
});

test("every string exists in English, French and Spanish", () => {
  const keys = Object.keys(strings("en")).sort();
  for (const lang of languages) {
    assert.deepEqual(Object.keys(strings(lang)).sort(), keys);
    for (const key of keys) assert.ok(strings(lang)[key].length > 3, key);
  }
  for (const key of keys.filter((k) => !["order", "quantity"].includes(k))) {
    assert.notEqual(strings("fr")[key], strings("en")[key], key);
    assert.notEqual(strings("es")[key], strings("en")[key], key);
  }
});

test("a GraphQL-level error after a write is settled by reading, never taken as a refusal", async (t) => {
  const named = (name) => Object.assign(Error("x"), { name });
  for (const name of [
    "ShopifyThrottled",
    "ShopifyScopeDenied",
    "ShopifyHttp400",
  ])
    assert.equal(refused(named(name)), true);
  for (const name of ["ShopifyGraphQL", "ShopifyHttp502", "TimeoutError"])
    assert.equal(refused(named(name)), false);

  // orderEditCommit applied, answered with INTERNAL_SERVER_ERROR on a 200.
  const a = fixture(t, [order(1, [preorder(1), regular(2)])], {
    faults: { CancellationEditCommit: "errored" },
  });
  const link = path(manageLink(a.ctx, shop, "1"));
  const sent = await request(a.app).post(link).expect(303);
  assert.equal(sent.get("Location"), link);
  assert.deepEqual([a.row(1).state, a.row(1).step], ["pending", "commit_sent"]);
  assert.equal(a.fake.count("CancellationRefund"), 0);
  await a.work();
  assert.deepEqual(
    [a.row(1).state, a.row(1).refund_state, a.row(1).refund_amount],
    ["done", "verified", "120.00"],
  );
  assert.equal(a.fake.count("CancellationEditCommit"), 1);
  assert.equal(a.fake.count("CancellationRefund"), 1);
  const o = a.fake.store.get("1");
  assert.equal(a.fake.net(o), 6000);
  assert.equal(a.fake.total(o), 6000);
  await a.work();
  assert.equal(a.mail.length, 1);
  assert.match(
    (await request(a.app).get(link)).text,
    /€120\.00 has been refunded/,
  );

  // The same answer with nothing applied: no second commit, no refund, and
  // the request fails only after a late negative read.
  const b = fixture(t, [order(1, [preorder(1), regular(2)])], {
    faults: { CancellationEditCommit: "failed" },
  });
  await request(b.app)
    .post(path(manageLink(b.ctx, shop, "1")))
    .expect(303);
  await b.work();
  assert.equal(b.row(1).state, "pending");
  b.d.run("update cancellation_requests set sent=sent-?", confirmWindow + 1000);
  await b.work();
  assert.deepEqual([b.row(1).state, b.row(1).reason], ["failed", "try_again"]);
  assert.equal(b.fake.count("CancellationEditCommit"), 1);
  assert.equal(b.fake.count("CancellationRefund"), 0);

  // orderCancel applied, same answer: the request is kept and completed.
  const c = fixture(t, [order(1, [preorder(1)])], {
    faults: { CancellationCancel: "errored" },
  });
  await request(c.app)
    .post(path(manageLink(c.ctx, shop, "1")))
    .expect(303);
  assert.deepEqual([c.row(1).state, c.row(1).step], ["pending", "cancel_sent"]);
  await c.work();
  assert.deepEqual(
    [c.row(1).state, c.row(1).refund_state],
    ["done", "verified"],
  );
  assert.equal(c.fake.count("CancellationCancel"), 1);
  await c.work();
  assert.equal(c.mail.length, 1);
});

test("the merchant notice needs no extra scope and never fails the worker", async (t) => {
  // Without read_locales the notice is sent in English.
  const a = fixture(t, [order(1, [preorder(1)])], {
    locale: "fr",
    faults: { CancellationLocale: "denied" },
  });
  await request(a.app)
    .post(path(manageLink(a.ctx, shop, "1")))
    .expect(303);
  await a.work();
  assert.equal(a.mail.length, 1);
  assert.match(a.mail[0].subject, /A buyer cancelled a preorder/);
  assert.equal(a.row(1).notice, "sent");
  assert.ok(!a.lines.some((line) => /Feature tick failed/.test(line)));

  // The shop read itself is refused: the notice waits, the pass does not
  // fail, and the health check stays green.
  const b = fixture(t, [order(1, [preorder(1)])], {
    faults: { CancellationShop: "denied" },
  });
  await request(b.app)
    .post(path(manageLink(b.ctx, shop, "1")))
    .expect(303);
  for (let pass = 0; pass < 4; pass++) await b.work();
  assert.equal(b.mail.length, 0);
  assert.equal(b.row(1).notice, "pending");
  assert.ok(!b.lines.some((line) => /Feature tick failed/.test(line)));
  assert.ok(
    b.lines.includes("Cancellation notice postponed ShopifyScopeDenied"),
  );
  await request(b.app).get("/health").expect(200);
  delete b.fake.faults.CancellationShop;
  await b.work();
  assert.equal(b.mail.length, 1);
  assert.equal(b.row(1).notice, "sent");
});

test("someone else's refund or edit between the reads never changes the buyer's refund silently", async (t) => {
  // 40.00 is already owed for something the merchant removed earlier.
  const owing = () => [order(1, [preorder(1), regular(2)], { paid: "220.00" })];
  const run = async (options) => {
    const f = fixture(t, owing(), options);
    await request(f.app)
      .post(path(manageLink(f.ctx, shop, "1")))
      .expect(303);
    await f.work();
    return f;
  };
  const amounts = (f) =>
    f.fake.calls
      .filter((c) => c.name === "CancellationRefund")
      .map((c) => c.variables.input.transactions[0].amount);

  // Nothing else happens: 120.00 is refunded and the 40.00 is left alone.
  const a = await run({});
  assert.deepEqual(amounts(a), ["120.00"]);
  assert.deepEqual(
    [a.row(1).state, a.row(1).refund_state],
    ["done", "verified"],
  );
  assert.equal(a.fake.net(a.fake.store.get("1")), 10000);

  // The commit answer is lost and the merchant refunds their 40.00 before
  // the next read. The buyer still gets the full 120.00.
  for (const status of ["SUCCESS", "PENDING"]) {
    const b = await run({
      faults: { CancellationEditCommit: "lost" },
      afterCommit: (o, refund) => refund(4000, status),
    });
    assert.deepEqual(amounts(b), ["120.00"]);
    assert.equal(b.row(1).refund_amount, "120.00");
    const o = b.fake.store.get("1");
    for (const tx of o.transactions) tx.status = "SUCCESS";
    assert.equal(b.fake.net(o), b.fake.total(o));
    await b.hook("refunds/create", { order_id: 1 }).expect(200);
    await b.work();
    assert.deepEqual(
      [b.row(1).state, b.row(1).refund_state],
      ["done", "verified"],
    );
    assert.equal(amounts(b).length, 1);
  }

  // The merchant removes another line in the same window. That money is
  // theirs to refund: nothing is sent and the merchant is told to check.
  const c = await run({
    faults: { CancellationEditCommit: "lost" },
    afterCommit: (o) => {
      o.lines[1].currentQuantity = 0;
    },
  });
  assert.deepEqual(amounts(c), []);
  assert.deepEqual(
    [c.row(1).state, c.row(1).reason],
    ["review", "order_changed"],
  );
  await c.work();
  assert.equal(c.mail.length, 1);
  assert.match(c.mail[0].text, /Action needed/);

  // The same without a lost answer: the edit lands between the two reads.
  const e = await run({
    afterCommit: (o) => {
      o.lines[1].currentQuantity = 0;
    },
  });
  assert.deepEqual(amounts(e), []);
  assert.equal(e.row(1).state, "review");
});

test("requests without a valid link or session token cannot lock buyers out", async (t) => {
  const { app, ctx, account } = fixture(t, [
    order(1, [preorder(1)]),
    order(2, [preorder(1)]),
  ]);
  const junk = [];
  for (let n = 0; n < 610; n++)
    junk.push(
      request(app)
        .get(
          "/f/cancellation/m/" +
            "a".repeat(22) +
            "." +
            String(n).padStart(43, "b"),
        )
        .expect(404),
    );
  for (let n = 0; n < 130; n++)
    junk.push(
      request(app)
        .post(
          "/f/cancellation/m/" +
            "c".repeat(22) +
            "." +
            String(n).padStart(43, "d"),
        )
        .expect(404),
    );
  for (let n = 0; n < 1210; n++)
    junk.push(
      account(
        n % 2 ? "status" : "cancel",
        2,
        n % 3 ? "bad.token.x" : "",
      ).expect(401),
    );
  await Promise.all(junk);
  const link = path(manageLink(ctx, shop, "1"));
  await request(app).get(link).expect(200);
  await request(app).post(link).expect(303);
  assert.equal((await account("status", 2).expect(200)).body.eligible, true);
  assert.equal(
    (await account("cancel", 2).expect(200)).body.state,
    "cancelled",
  );
});

test("a forged, borrowed or malformed session token is never a buyer", () => {
  const env = { SHOPIFY_API_KEY: "fixture", SHOPIFY_API_SECRET: "fixture" };
  const now = Math.floor(Date.now() / 1000);
  const none = (claims) => verifySessionToken(env, sessionToken(claims));
  // Signed with another app's secret, or not signed at all.
  assert.equal(verifySessionToken(env, sessionToken({}, "other")), undefined);
  const [head, body] = sessionToken().split(".");
  assert.equal(verifySessionToken(env, head + "." + body + "."), undefined);
  const unsigned = Buffer.from('{"alg":"none"}').toString("base64url");
  assert.equal(verifySessionToken(env, unsigned + "." + body + "."), undefined);
  // A correct HMAC under a header that claims another algorithm.
  for (const alg of ["none", "HS512", "RS256"])
    assert.equal(none({ alg }), undefined);
  // Issued for another app, or for the Shopify admin (a staff user in sub).
  assert.equal(none({ aud: "another-app" }), undefined);
  assert.equal(none({ aud: ["another-app"] }), undefined);
  assert.equal(
    none({ iss: "https://" + shop + "/admin", sub: "1" }),
    undefined,
  );
  // No expiry, expired, or not valid yet.
  assert.equal(none({ exp: undefined }), undefined);
  assert.equal(none({ exp: String(now + 300) }), undefined);
  assert.equal(none({ exp: now - 1 }), undefined);
  assert.equal(none({ nbf: now + 60 }), undefined);
  // The shop must be a plain myshopify domain.
  for (const dest of [
    "evil.example",
    "https://" + shop + "/path",
    shop + ".evil.example",
    "http://" + shop,
    42,
    undefined,
  ])
    assert.equal(none({ dest }), undefined, String(dest));
  // Valid token, but sub is not a customer: a visitor, never a buyer.
  for (const sub of [
    undefined,
    "7",
    7,
    "gid://shopify/Customer/0",
    "gid://shopify/User/7",
    "gid://shopify/Customer/7 ",
  ])
    assert.deepEqual(none({ sub }), { shop, customer: undefined });
  assert.equal(verifySessionToken(env, "a".repeat(5000)), undefined);
  assert.equal(verifySessionToken(env, undefined), undefined);
});

test("a cancellation Shopify keeps refusing tells the buyer what to do next, in every language", async (t) => {
  const no = fixture(t, [order(1, [preorder(1)])], {
    faults: { CancellationCancel: "refused" },
  });
  const link = path(manageLink(no.ctx, shop, "1"));
  const posted = await request(no.app)
    .post(link + "?lang=fr")
    .expect(303);
  assert.equal(posted.get("Location"), link + "?retry=1&lang=fr");
  const page = await request(no.app).get(posted.get("Location")).expect(200);
  // Nothing changed, the buyer may try again, and there is a way out.
  assert.match(page.text, /role="alert">[^<]*Rien n’a été modifié/);
  assert.match(page.text, /contactez la boutique/);
  assert.match(page.text, /Annuler la précommande/);
  assert.equal(no.fake.store.get("1").cancelledAt, null);
  assert.match(strings("en").retry, /contact the store with your order number/);
  assert.match(strings("es").retry, /contacta con la tienda/);
});

test("a refund is never reported without evidence on the order", async (t) => {
  // The preorder lines are gone, a refund of 120.00 was expected, but the
  // order shows nothing overpaid and no refund: here another change raised
  // the total in the same moment and absorbed the money.
  const f = fixture(t, [order(1, [preorder(1), regular(2)])], {
    afterCommit: (o) => {
      o.lines[1].price += 6000;
    },
  });
  const link = path(manageLink(f.ctx, shop, "1"));
  await request(f.app).post(link).expect(303);
  assert.equal(f.fake.count("CancellationRefund"), 0);
  // Not "refunded": still being worked on, and read again by the worker.
  assert.deepEqual(
    [f.row(1).state, f.row(1).step, f.row(1).refund_state],
    ["pending", "committed", "none"],
  );
  assert.match((await request(f.app).get(link)).text, /in progress/);
  await f.work();
  assert.equal(f.row(1).state, "pending");
  assert.equal(f.mail.length, 0);
  // Still nothing after the confirmation window: the merchant must check.
  f.d.run(
    "update cancellation_requests set sent=? where order_id='1'",
    Date.now() - confirmWindow - 1000,
  );
  await f.work();
  assert.deepEqual(
    [f.row(1).state, f.row(1).reason],
    ["review", "refund_unverified"],
  );
  assert.equal(f.fake.count("CancellationRefund"), 0);
  const page = (await request(f.app).get(link)).text;
  assert.match(page, /We could not confirm your refund of €120\.00/);
  assert.doesNotMatch(page, /has been refunded/);
  await f.work();
  assert.equal(f.mail.length, 1);
  assert.match(
    f.mail[0].text,
    /Action needed: the refund of €120\.00 could not be confirmed/,
  );

  // When the totals catch up within the window, the refund is sent as usual.
  let stale = true;
  const g = fixture(t, [order(2, [preorder(1), regular(2)])], {
    afterCommit: (o) => {
      o.lines[1].price += 6000;
      stale = o;
    },
  });
  await request(g.app)
    .post(path(manageLink(g.ctx, shop, "2")))
    .expect(303);
  assert.equal(g.row(2).state, "pending");
  stale.lines[1].price -= 6000;
  await g.work();
  assert.deepEqual(
    [g.row(2).state, g.row(2).refund_state],
    ["done", "verified"],
  );
  assert.equal(g.fake.count("CancellationRefund"), 1);
  assert.equal(g.fake.net(stale), g.fake.total(stale));
});
