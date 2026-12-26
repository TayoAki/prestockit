import test from "node:test";
import assert from "node:assert/strict";
import { publish, updateShipDate, create } from "../../shop.js";
import "./index.js"; // registers the deposit lookup with shop.js
import {
  applyTerms,
  changeBalance,
  reconcile,
  reconcilePlans,
} from "./apply.js";
import {
  amounts,
  billingPolicy,
  description,
  matches,
  money,
  payInFull,
  pricingPolicies,
  publishTerms,
  refusal,
  termsInput,
} from "./plan.js";
import { recordPublished } from "./index.js";
import {
  context,
  day,
  iso,
  memory,
  noon,
  remotePlan,
  seed,
  shop,
} from "./fixture.mjs";

const deposit = (overrides = {}) =>
  termsInput.parse({
    deposit: { type: "percentage", value: 20 },
    balance: { mode: "fulfillment" },
    ...overrides,
  });
const planRow = (d) => d.one("select * from deposits_plans where shop=?", shop);

test("terms validation refuses malformed and unsellable terms", () => {
  for (const bad of [
    {
      deposit: { type: "percentage", value: 100 },
      balance: { mode: "fulfillment" },
    },
    {
      deposit: { type: "percentage", value: 0 },
      balance: { mode: "fulfillment" },
    },
    {
      deposit: { type: "percentage", value: 12.5 },
      balance: { mode: "fulfillment" },
    },
    {
      deposit: { type: "fixed", value: "1e3" },
      balance: { mode: "fulfillment" },
    },
    {
      deposit: { type: "fixed", value: "-5" },
      balance: { mode: "fulfillment" },
    },
    { deposit: { type: "full" }, extra: 1 },
    {
      deposit: { type: "percentage", value: 20 },
      balance: { mode: "date", date: "soon" },
    },
    { deposit: { type: "full" }, discount: { type: "percentage", value: 95 } },
  ])
    assert.equal(termsInput.safeParse(bad).success, false, JSON.stringify(bad));
  const at = { price: "100.00", eta: iso(60) };
  assert.equal(refusal(deposit(), at), null);
  assert.equal(
    refusal(termsInput.parse({ deposit: { type: "full" } }), at),
    "nothing_to_apply",
  );
  assert.equal(
    refusal(
      termsInput.parse({ deposit: { type: "percentage", value: 20 } }),
      at,
    ),
    "balance_required",
  );
  assert.equal(
    refusal(deposit({ deposit: { type: "fixed", value: "100.00" } }), at),
    "deposit_too_high",
  );
  // The deposit is measured against the discounted price.
  assert.equal(
    refusal(
      deposit({
        deposit: { type: "fixed", value: "60.00" },
        discount: { type: "percentage", value: 50 },
      }),
      at,
    ),
    "deposit_too_high",
  );
  assert.equal(
    refusal(deposit({ discount: { type: "fixed", value: "100.00" } }), at),
    "discount_too_high",
  );
  assert.equal(refusal(deposit(), { ...at, price: null }), "price_unknown");
  assert.equal(
    refusal(deposit({ balance: { mode: "date", date: iso(-1) } }), at),
    "balance_date_past",
  );
  assert.equal(
    refusal(deposit({ balance: { mode: "date", date: "2099-02-30" } }), at),
    "balance_date_invalid",
  );
  assert.equal(
    refusal(deposit({ balance: { mode: "date", date: iso(900) } }), at),
    "balance_date_far",
  );
  // A far ship date is the publisher's business, not a deposit refusal.
  assert.equal(
    refusal(deposit(), { price: "100.00", eta: "2099-04-01" }),
    null,
  );
});

test("the builder produces Shopify's billing and pricing policies without floats", () => {
  const eta = "2099-04-01";
  assert.deepEqual(billingPolicy(deposit(), eta), {
    fixed: {
      checkoutCharge: { type: "PERCENTAGE", value: { percentage: 20 } },
      remainingBalanceChargeTrigger: "EXACT_TIME",
      remainingBalanceChargeExactTime: "2099-04-01T12:00:00.000Z",
    },
  });
  const fixed = deposit({
    deposit: { type: "fixed", value: "25.50" },
    balance: { mode: "date", date: "2099-03-01" },
    discount: { type: "fixed", value: "10" },
  });
  assert.deepEqual(billingPolicy(fixed, eta).fixed, {
    checkoutCharge: { type: "PRICE", value: { fixedValue: "25.50" } },
    remainingBalanceChargeTrigger: "EXACT_TIME",
    remainingBalanceChargeExactTime: "2099-03-01T12:00:00.000Z",
  });
  assert.deepEqual(pricingPolicies(fixed), [
    {
      fixed: {
        adjustmentType: "FIXED_AMOUNT",
        adjustmentValue: { fixedValue: "10" },
      },
    },
  ]);
  assert.deepEqual(pricingPolicies(deposit()), []);
  // A discount alone keeps Shopify's pay-in-full policy.
  const promo = termsInput.parse({
    deposit: { type: "full" },
    discount: { type: "percentage", value: 15 },
  });
  assert.deepEqual(billingPolicy(promo, eta), {
    fixed: {
      checkoutCharge: { type: "PERCENTAGE", value: { percentage: 100 } },
      remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
    },
  });
  assert.match(description(fixed, eta), /balance due 2099-03-01$/);
  assert.match(
    description(deposit(), eta),
    /balance at shipping, balance due 2099-04-01$/,
  );
  const sums = amounts(fixed, "100.10");
  assert.deepEqual(
    [sums.price, sums.saving, sums.today, sums.later].map(money),
    ["90.10", "10.00", "25.50", "64.60"],
  );
  const third = amounts(
    deposit({ deposit: { type: "percentage", value: 33 } }),
    "0.10",
  );
  assert.equal(money(third.today + third.later), "0.10");
});

test("publish accepts builder terms on a separate path and leaves pay-in-full untouched", async () => {
  const eta = iso(60);
  const fresh = () => {
    const d = memory();
    const item = seed(d, { eta });
    d.run(
      "update items set plan=null,groupid=null,eta=null,has_group=0 where shop=?",
      shop,
    );
    return { d, item };
  };
  // Default: the request is exactly what it was before the hook existed.
  {
    const { d, item } = fresh();
    const remote = remotePlan({ eta });
    await publish(d, shop, remote.g, item(), eta, true);
    const [sent] = remote.state.mutations;
    assert.deepEqual(sent.input.sellingPlansToCreate, [
      {
        name: "Preorder · ships " + eta,
        options: [eta],
        category: "PRE_ORDER",
        billingPolicy: {
          fixed: {
            checkoutCharge: { type: "PERCENTAGE", value: { percentage: 100 } },
            remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
          },
        },
        deliveryPolicy: {
          fixed: {
            fulfillmentTrigger: "EXACT_TIME",
            fulfillmentExactTime: eta + "T12:00:00.000Z",
          },
        },
        inventoryPolicy: { reserve: "ON_FULFILLMENT" },
      },
    ]);
    assert.equal(item().plan, "42");
    assert.equal(planRow(d), undefined);
  }
  // With terms: same request, the builder's billing and pricing policies.
  {
    const { d, item } = fresh();
    const remote = remotePlan({ eta });
    const terms = deposit({ discount: { type: "percentage", value: 10 } });
    await publish(d, shop, remote.g, item(), eta, true, publishTerms(terms));
    const [plan] = remote.state.mutations[0].input.sellingPlansToCreate;
    assert.deepEqual(plan.billingPolicy, billingPolicy(terms, eta));
    assert.deepEqual(plan.pricingPolicies, pricingPolicies(terms));
    assert.equal(plan.category, "PRE_ORDER");
    assert.deepEqual(plan.inventoryPolicy, { reserve: "ON_FULFILLMENT" });
    assert.equal(item().plan, "42");
    recordPublished({ d }, shop, "10", terms);
    assert.equal(planRow(d).state, "active");
  }
  // With terms that Shopify did not store: the plan is not recorded.
  {
    const { d, item } = fresh();
    const remote = remotePlan({ eta });
    const g = async (query, variables) => {
      const answer = await remote.g(query, variables);
      if (query === create)
        remote.state.billing.checkoutCharge.value.percentage = 50;
      return answer;
    };
    await assert.rejects(
      publish(d, shop, g, item(), eta, true, publishTerms(deposit())),
      /deposit terms/,
    );
    assert.equal(item().plan, null);
    assert.equal(d.all("select * from pending_plans").length, 1);
  }
});

test("applying terms records intent, writes once and confirms by reading", async () => {
  const d = memory();
  const item = seed(d);
  const remote = remotePlan({ eta: item().eta });
  const ctx = context(d, remote.g);
  const terms = deposit({ discount: { type: "percentage", value: 10 } });
  const body = { id: "10", plan: "42", terms };

  // Refusals leave Shopify alone.
  await assert.rejects(
    applyTerms(ctx, remote.g, { ...body, plan: "43" }),
    /not_published/,
  );
  d.run(
    "insert into pending_plans values(?,?,?,?,?)",
    shop,
    "10",
    "code",
    item().eta,
    1,
  );
  await assert.rejects(applyTerms(ctx, remote.g, body), /publication_pending/);
  d.run("delete from pending_plans");
  assert.deepEqual(
    await applyTerms(ctx, remote.g, {
      ...body,
      terms: deposit({ deposit: { type: "fixed", value: "500" } }),
    }),
    { ok: false, reason: "deposit_too_high" },
  );
  assert.equal(remote.state.mutations.length, 0);

  // A definite refusal by Shopify clears the intent.
  remote.state.reject = true;
  assert.deepEqual(await applyTerms(ctx, remote.g, body), {
    ok: false,
    reason: "rejected",
  });
  assert.equal(planRow(d), undefined);
  remote.state.reject = false;

  assert.deepEqual(await applyTerms(ctx, remote.g, body), { ok: true });
  assert.equal(remote.state.mutations.length, 2);
  const sent = remote.state.mutations[1].input.sellingPlansToUpdate[0];
  assert.equal(sent.id, "gid://shopify/SellingPlan/42");
  assert.deepEqual(sent.billingPolicy, billingPolicy(terms, item().eta));
  assert.deepEqual(sent.pricingPolicies, pricingPolicies(terms));
  assert.equal(planRow(d).state, "active");
  assert.deepEqual(JSON.parse(planRow(d).terms), terms);

  // Idempotent: a second apply never writes again.
  assert.deepEqual(await applyTerms(ctx, remote.g, body), {
    ok: false,
    reason: "already_applied",
  });
  assert.equal(remote.state.mutations.length, 2);
});

test("a plan that is not the published pay-in-full plan is never overwritten", async () => {
  const d = memory();
  const item = seed(d);
  const remote = remotePlan({ eta: item().eta });
  remote.state.billing.checkoutCharge.value.percentage = 50;
  const ctx = context(d, remote.g);
  assert.deepEqual(
    await applyTerms(ctx, remote.g, { id: "10", plan: "42", terms: deposit() }),
    { ok: false, reason: "plan_changed" },
  );
  assert.equal(remote.state.mutations.length, 0);
  assert.equal(planRow(d), undefined);
});

test("a lost response is reconciled by reading and never sent twice", async () => {
  // The write landed and the answer was lost.
  {
    const d = memory();
    const item = seed(d);
    const remote = remotePlan({ eta: item().eta });
    const ctx = context(d, remote.g);
    remote.state.lose = true;
    await assert.rejects(
      applyTerms(ctx, remote.g, { id: "10", plan: "42", terms: deposit() }),
      /Connection reset/,
    );
    assert.equal(planRow(d).state, "intended");
    // A second request while unresolved reads first and finds it applied.
    assert.deepEqual(
      await applyTerms(ctx, remote.g, {
        id: "10",
        plan: "42",
        terms: deposit(),
      }),
      { ok: false, reason: "already_applied" },
    );
    assert.equal(planRow(d).state, "active");
    assert.equal(remote.state.mutations.length, 1);
  }
  // The request never arrived: the intent blocks a repeat until a later
  // negative read releases it, and only a new request writes again.
  {
    const d = memory();
    const item = seed(d);
    const remote = remotePlan({ eta: item().eta });
    const ctx = context(d, remote.g);
    remote.state.drop = true;
    const body = { id: "10", plan: "42", terms: deposit() };
    await assert.rejects(applyTerms(ctx, remote.g, body), /Connection reset/);
    remote.state.drop = false;
    await assert.rejects(
      applyTerms(ctx, remote.g, body),
      /awaiting_reconciliation/,
    );
    await reconcilePlans(ctx, remote.g);
    assert.equal(planRow(d).state, "intended");
    assert.equal(remote.state.mutations.length, 1);
    await reconcilePlans({ ...ctx, now: ctx.now + 6 * 60000 }, remote.g);
    assert.equal(planRow(d), undefined);
    assert.equal(remote.state.mutations.length, 1);
    assert.deepEqual(await applyTerms(ctx, remote.g, body), { ok: true });
  }
  // Shopify holds something else entirely: flagged, not repaired blindly.
  {
    const d = memory();
    const item = seed(d);
    const remote = remotePlan({ eta: item().eta });
    const ctx = context(d, remote.g);
    remote.state.lose = true;
    const body = { id: "10", plan: "42", terms: deposit() };
    await assert.rejects(applyTerms(ctx, remote.g, body));
    remote.state.billing.checkoutCharge.value.percentage = 35;
    assert.equal(await reconcile(ctx, remote.g, planRow(d)), "mismatch");
    assert.deepEqual(await applyTerms(ctx, remote.g, body), {
      ok: false,
      reason: "mismatch",
    });
    assert.equal(remote.state.mutations.length, 1);
  }
});

test("changing the balance date confirms in Shopify and moves open orders only later", async () => {
  const d = memory();
  const item = seed(d);
  const eta = item().eta;
  const remote = remotePlan({ eta });
  const ctx = context(d, remote.g);
  const body = { id: "10", plan: "42", orders: true };
  assert.deepEqual(
    await changeBalance(ctx, remote.g, {
      ...body,
      balance: { mode: "date", date: iso(30) },
    }),
    { ok: false, reason: "no_deposit" },
  );
  await applyTerms(ctx, remote.g, { id: "10", plan: "42", terms: deposit() });
  const order = (id, agreed) =>
    d.run(
      `insert into deposits_orders(shop,order_id,plan,mode,state,agreed,due,next,created,updated)
       values(?,?,'42','fulfillment','scheduled',?,?,?,1,1)`,
      shop,
      id,
      agreed,
      agreed,
      agreed,
    );
  order("1", noon(eta));
  order("2", noon(iso(50)));
  assert.deepEqual(
    await changeBalance(ctx, remote.g, {
      ...body,
      balance: { mode: "fulfillment" },
    }),
    { ok: false, reason: "unchanged" },
  );
  assert.deepEqual(
    await changeBalance(ctx, remote.g, {
      ...body,
      balance: { mode: "date", date: iso(-3) },
    }),
    { ok: false, reason: "balance_date_past" },
  );
  const before = remote.state.mutations.length;

  // Later than every buyer agreed to: all open orders move.
  const later = iso(90);
  assert.deepEqual(
    await changeBalance(ctx, remote.g, {
      ...body,
      balance: { mode: "date", date: later },
    }),
    { ok: true },
  );
  assert.equal(remote.state.mutations.length, before + 1);
  const sent = remote.state.mutations.at(-1).input.sellingPlansToUpdate[0];
  assert.equal(
    sent.billingPolicy.fixed.remainingBalanceChargeExactTime,
    later + "T12:00:00.000Z",
  );
  assert.equal(sent.pricingPolicies, undefined);
  assert.equal(
    Date.parse(remote.state.billing.remainingBalanceChargeExactTime),
    noon(later),
  );
  assert.deepEqual(JSON.parse(planRow(d).terms).balance, {
    mode: "date",
    date: later,
  });
  const dues = () =>
    d
      .all("select order_id,due,next from deposits_orders order by order_id")
      .map((o) => [o.due, o.next]);
  assert.deepEqual(dues(), [
    [noon(later), noon(later)],
    [noon(later), noon(later)],
  ]);
  assert.equal(
    d.all("select * from deposits_events where kind='moved'").length,
    2,
  );

  // Earlier: no buyer is charged before the date agreed at checkout.
  const earlier = iso(40);
  assert.deepEqual(
    await changeBalance(ctx, remote.g, {
      ...body,
      balance: { mode: "date", date: earlier },
    }),
    { ok: true },
  );
  assert.deepEqual(dues(), [
    [noon(eta), noon(eta)],
    [noon(iso(50)), noon(iso(50))],
  ]);

  // Without the option, orders keep their dates.
  assert.deepEqual(
    await changeBalance(ctx, remote.g, {
      ...body,
      orders: false,
      balance: { mode: "date", date: iso(100) },
    }),
    { ok: true },
  );
  assert.deepEqual(dues()[0], [noon(eta), noon(eta)]);

  // A refused change restores the confirmed terms.
  remote.state.reject = true;
  assert.deepEqual(
    await changeBalance(ctx, remote.g, {
      ...body,
      balance: { mode: "date", date: iso(70) },
    }),
    { ok: false, reason: "rejected" },
  );
  assert.equal(planRow(d).state, "active");
  assert.equal(JSON.parse(planRow(d).terms).balance.date, iso(100));
});

test("a ship date change verifies deposit terms and moves a shipping-time balance with it", async () => {
  const d = memory();
  const item = seed(d);
  const eta = item().eta;
  const remote = remotePlan({ eta });
  const ctx = context(d, remote.g);
  const moved = iso(75);

  // Pay-in-full plans keep the strict check and the unchanged request.
  await updateShipDate(d, shop, remote.g, item(), iso(61));
  assert.deepEqual(
    Object.keys(remote.state.mutations[0].input.sellingPlansToUpdate[0]),
    ["id", "name", "options", "deliveryPolicy"],
  );
  const current = item().eta;

  await applyTerms(ctx, remote.g, { id: "10", plan: "42", terms: deposit() });
  assert.equal(
    Date.parse(remote.state.billing.remainingBalanceChargeExactTime),
    noon(current),
  );
  await updateShipDate(d, shop, remote.g, item(), moved);
  assert.equal(item().eta, moved);
  assert.equal(
    Date.parse(remote.state.billing.remainingBalanceChargeExactTime),
    noon(moved),
  );
  assert.match(
    remote.state.description,
    new RegExp("balance due " + moved + "$"),
  );
  assert.equal(
    matches(remote.group().sellingPlans.nodes[0], deposit(), moved),
    true,
  );
  assert.equal(
    matches(remote.group().sellingPlans.nodes[0], payInFull, moved),
    false,
  );

  // A fixed balance date stays where the merchant put it.
  const fixedDay = iso(80);
  await changeBalance(ctx, remote.g, {
    id: "10",
    plan: "42",
    orders: false,
    balance: { mode: "date", date: fixedDay },
  });
  await updateShipDate(d, shop, remote.g, item(), iso(76));
  assert.equal(
    Date.parse(remote.state.billing.remainingBalanceChargeExactTime),
    noon(fixedDay),
  );

  // Deposit terms that Shopify no longer holds stop the date change.
  remote.state.billing.checkoutCharge.value.percentage = 60;
  const writes = remote.state.mutations.length;
  await assert.rejects(
    updateShipDate(d, shop, remote.g, item(), iso(77)),
    /deposit terms/,
  );
  assert.equal(remote.state.mutations.length, writes);

  // An unconfirmed deposit is not trusted either: the strict check refuses.
  d.run("update deposits_plans set state='intended'");
  await assert.rejects(
    updateShipDate(d, shop, remote.g, item(), iso(77)),
    /charge/,
  );
  assert.equal(day > 0, true);
});
