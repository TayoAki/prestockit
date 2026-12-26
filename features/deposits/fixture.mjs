// Test doubles for the deposits tests. Nothing here reaches the network.
import { createHash } from "node:crypto";
import { database } from "../../db.js";
import { planContents, updateOffer, create } from "../../shop.js";
import {
  basicState,
  collectBalance,
  migrate,
  orderBuyer,
  orderMandate,
  orderState,
  paymentStatus,
} from "./collect.js";
import { changeTerms, planTerms } from "./plan.js";
import { fixedTemplates, moveBuyer, moveDue, orderTerms } from "./move.js";
import feature from "./index.js";
import { charge, collectDue } from "./collect.js";

export const shop = "demo.myshopify.com";
export const day = 86400000;
export const iso = (offsetDays) =>
  new Date(Date.now() + offsetDays * day).toISOString().slice(0, 10);
export const noon = (date) => Date.parse(date + "T12:00:00Z");

// One published pay-in-full preorder for variant 10, plan 42.
export function seed(d, { eta = iso(60), price = "100.00" } = {}) {
  d.run("insert or ignore into stores(shop) values(?)", shop);
  d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group,plan,groupid,eta)
     values(?,?,?,?,0,'CONTINUE',1,1,1,'42','gid://shopify/SellingPlanGroup/54',?)`,
    shop,
    "10",
    "Blue lamp",
    "https://example.test/p",
    eta,
  );
  d.run("insert into protections values(?,?)", shop, "10");
  d.run(
    "insert into catalog_meta(shop,id,price,currency,template,options) values(?,?,?,'EUR','product','[]')",
    shop,
    "10",
    price,
  );
  return () => d.one("select * from items where shop=? and id='10'", shop);
}
export function memory() {
  return database(":memory:", [migrate]);
}

// A selling plan group as Shopify would hold and return it.
export function remotePlan({ eta, id = "10", plan = "42" } = {}) {
  const state = {
    eta,
    billing: {
      remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
      checkoutCharge: { type: "PERCENTAGE", value: { percentage: 100 } },
    },
    pricing: [],
    description: null,
    mutations: [],
    reject: false, // answer with userErrors
    lose: false, // apply the write, then lose the response
    drop: false, // lose the request before Shopify sees it
  };
  const group = () => ({
    id: "gid://shopify/SellingPlanGroup/54",
    products: { nodes: [] },
    productVariants: { nodes: [{ id: "gid://shopify/ProductVariant/" + id }] },
    sellingPlans: {
      nodes: [
        {
          id: "gid://shopify/SellingPlan/" + plan,
          category: "PRE_ORDER",
          billingPolicy: state.billing,
          pricingPolicies: state.pricing,
          deliveryPolicy: { fulfillmentExactTime: state.eta + "T12:00:00Z" },
        },
      ],
    },
  });
  function store(input) {
    if (input.billingPolicy) {
      const { checkoutCharge: charge, ...rest } = input.billingPolicy.fixed;
      state.billing = {
        ...rest,
        checkoutCharge: {
          type: charge.type,
          value:
            charge.type === "PERCENTAGE"
              ? { percentage: charge.value.percentage }
              : { amount: charge.value.fixedValue },
        },
      };
    }
    if (input.pricingPolicies)
      state.pricing = input.pricingPolicies.map(({ fixed }) => ({
        adjustmentType: fixed.adjustmentType,
        adjustmentValue:
          fixed.adjustmentType === "PERCENTAGE"
            ? { percentage: fixed.adjustmentValue.percentage }
            : { amount: fixed.adjustmentValue.fixedValue },
      }));
    if (input.description) state.description = input.description;
    if (input.deliveryPolicy)
      state.eta = input.deliveryPolicy.fixed.fulfillmentExactTime.slice(0, 10);
  }
  async function g(query, variables) {
    if (query === planTerms || query === planContents)
      return { sellingPlanGroup: group() };
    if (query === changeTerms || query === updateOffer) {
      state.mutations.push(variables);
      if (state.drop) throw Error("Connection reset");
      if (state.reject)
        return {
          sellingPlanGroupUpdate: {
            userErrors: [{ message: "Refused" }],
            sellingPlanGroup: null,
          },
        };
      store(variables.input.sellingPlansToUpdate[0]);
      if (state.lose) throw Error("Connection reset");
      return {
        sellingPlanGroupUpdate: { userErrors: [], sellingPlanGroup: group() },
      };
    }
    if (query === create) {
      state.mutations.push(variables);
      store(variables.input.sellingPlansToCreate[0]);
      return {
        sellingPlanGroupCreate: { userErrors: [], sellingPlanGroup: group() },
      };
    }
    throw Error("Unexpected Shopify request");
  }
  return { state, g, group };
}

// rate and buyerCurrency model an order paid in another currency.
const money = (amount, order) => ({
  shopMoney: { amount, currencyCode: "EUR" },
  presentmentMoney: {
    amount: (Number(amount) * (order?.rate ?? 1)).toFixed(2),
    currencyCode: order?.buyerCurrency ?? "EUR",
  },
});
const denied = () =>
  Object.assign(Error("Admin GraphQL error"), { name: "ShopifyScopeDenied" });
// Orders as Shopify would hold them, with a payment gateway that can be
// told how the next charge ends. Shapes follow the Admin GraphQL reference
// 2026-10: Order, PaymentTerms, PaymentSchedule, OrderTransaction,
// OrderPaymentCollectionDetails.vaultedPaymentMethods (PaymentMandate),
// orderCreateMandatePayment and orderPaymentStatus.
export function remoteOrders() {
  const orders = new Map();
  const state = {
    // Every orderCreateMandatePayment request that was sent.
    charges: [],
    // Payments Shopify actually started. A request that repeats a known
    // idempotency key starts none: it gets the first answer again.
    payments: 0,
    statusReads: 0,
    buyerReads: 0,
    //   success  captured at once
    //   decline  a failed transaction appears on the order
    //   reject   userErrors, no payment started (code is null, as Shopify
    //            answers for a revoked payment method)
    //   error    accepted, fails before the gateway: no transaction at all,
    //            only orderPaymentStatus says ERROR
    //   silent   accepted, still processing, nothing to see yet
    //   lose     captured, and the response is lost
    //   drop     the request is lost before Shopify sees it
    outcome: "success",
    // Every paymentTermsUpdate request that was sent, and how the next one
    // ends: success | reject (userErrors) | lose (applied, answer lost) |
    // drop (never arrives) | denied (write_payment_terms is missing).
    dueWrites: [],
    due: "success",
    templates: [
      { id: "gid://shopify/PaymentTermsTemplate/7", paymentTermsType: "FIXED" },
    ],
    scopeDenied: false, // read_payment_mandate is missing
    termsDenied: false, // read_payment_terms is missing
    clock: () => Date.now(),
  };
  function place(id, fields = {}) {
    const order = {
      id: "gid://shopify/Order/" + id,
      cancelledAt: null,
      total: "100.00",
      received: "20.00",
      refunded: "0.00",
      plan: "42",
      // Overrides the two default lines: [{ plan, quantity }].
      lines: null,
      financial: null, // displayFinancialStatus, derived when null
      fulfillment: "UNFULFILLED", // displayFulfillmentStatus
      dueAt: null,
      termsType: "FIXED",
      schedule: true, // false: Shopify holds no payment schedule
      scheduleId: 9, // replaced when the payment terms are updated
      mandate: "gid://shopify/PaymentMandate/7",
      transactions: [],
      email: "buyer@example.test",
      locale: "fr-FR",
      ...fields,
    };
    orders.set(String(id), order);
    return order;
  }
  let serial = 0;
  // A payment as Shopify lists it on the order.
  function pay(order, fields) {
    const entry = {
      id: "gid://shopify/OrderTransaction/" + ++serial,
      kind: "SALE",
      createdAt: new Date(state.clock()).toISOString(),
      errorCode: null,
      ...fields,
    };
    order.transactions.push(entry);
    return entry;
  }
  const owed = (order) =>
    order.cancelledAt
      ? "0.00"
      : (Number(order.total) - Number(order.received)).toFixed(2);
  const find = (id) => orders.get(id.split("/").pop());
  const fields = (order) => ({
    id: order.id,
    cancelledAt: order.cancelledAt,
    displayFinancialStatus:
      order.financial ??
      (Number(owed(order)) > 0 && !order.cancelledAt
        ? "PARTIALLY_PAID"
        : "PAID"),
    displayFulfillmentStatus: order.fulfillment,
    totalPriceSet: money(order.total, order),
    totalReceivedSet: money(order.received, order),
    totalRefundedSet: money(order.refunded, order),
    totalOutstandingSet: money(owed(order), order),
    lineItems: {
      nodes: (
        order.lines ?? [
          { plan: null, quantity: 1 },
          { plan: order.plan, quantity: 1 },
        ]
      ).map((line) => ({
        currentQuantity: line.quantity,
        sellingPlan: line.plan
          ? { sellingPlanId: "gid://shopify/SellingPlan/" + line.plan }
          : null,
      })),
    },
    transactions: order.transactions,
  });
  // idempotencyKey -> the payment Shopify started for it.
  const known = new Map();
  const references = new Map();
  async function g(query, variables) {
    if (query === fixedTemplates)
      return { paymentTermsTemplates: state.templates };
    if (query === moveDue) {
      state.dueWrites.push(variables);
      if (state.due === "denied") throw denied();
      if (state.due === "drop") throw Error("Connection reset");
      if (state.due === "reject")
        return {
          paymentTermsUpdate: {
            paymentTerms: null,
            userErrors: [
              {
                field: null,
                message: "Refused",
                code: "PAYMENT_TERMS_UPDATE_UNSUCCESSFUL",
              },
            ],
          },
        };
      const { paymentTermsId, paymentTermsAttributes } = variables.input;
      const target = orders.get(paymentTermsId.split("/").pop());
      target.dueAt = paymentTermsAttributes.paymentSchedules[0].dueAt;
      // The update replaces the schedule.
      target.scheduleId++;
      if (state.due === "lose") throw Error("Connection reset");
      return {
        paymentTermsUpdate: {
          paymentTerms: { id: paymentTermsId },
          userErrors: [],
        },
      };
    }
    if (query === paymentStatus) {
      state.statusReads++;
      const payment = references.get(variables.paymentReferenceId);
      return {
        orderPaymentStatus: payment ? { status: payment.status } : null,
      };
    }
    const order = find(variables.id);
    if (query === orderState || query === basicState) {
      if (query === orderState && state.termsDenied) throw denied();
      return {
        order: order && {
          ...fields(order),
          ...(query === orderState
            ? {
                paymentTerms: order.schedule
                  ? {
                      paymentTermsType: order.termsType,
                      paymentSchedules: {
                        nodes: [
                          {
                            id:
                              "gid://shopify/PaymentSchedule/" +
                              order.scheduleId,
                            dueAt: order.dueAt,
                            completedAt: null,
                          },
                        ],
                      },
                    }
                  : null,
              }
            : {}),
        },
      };
    }
    if (query === orderTerms) {
      if (state.termsDenied) throw denied();
      return {
        order: order && {
          id: order.id,
          cancelledAt: order.cancelledAt,
          totalOutstandingSet: money(owed(order), order),
          paymentTerms: order.schedule
            ? {
                id: "gid://shopify/PaymentTerms/" + order.id.split("/").pop(),
                paymentTermsType: order.termsType,
                paymentSchedules: {
                  nodes: [
                    {
                      id: "gid://shopify/PaymentSchedule/" + order.scheduleId,
                      dueAt: order.dueAt,
                      completedAt: null,
                    },
                  ],
                },
              }
            : null,
        },
      };
    }
    if (query === orderMandate) {
      if (state.scopeDenied) throw denied();
      return {
        order: {
          paymentCollectionDetails: {
            vaultedPaymentMethods: order.mandate ? [{ id: order.mandate }] : [],
          },
        },
      };
    }
    if (query === orderBuyer || query === moveBuyer) {
      state.buyerReads++;
      return {
        order: {
          name: "#1001",
          email: order.email,
          customerLocale: order.locale,
          statusPageUrl: "https://example.test/orders/status",
          cancelledAt: order.cancelledAt,
          totalOutstandingSet: money(owed(order), order),
        },
      };
    }
    if (query === collectBalance) {
      state.charges.push(variables);
      if (state.outcome === "drop") throw Error("Connection reset");
      // A known key returns the original payment and starts nothing.
      const before = known.get(variables.idempotencyKey);
      if (before) {
        if (state.outcome === "lose") throw Error("Connection reset");
        return { orderCreateMandatePayment: before.answer };
      }
      if (state.outcome === "reject")
        return {
          orderCreateMandatePayment: {
            job: null,
            paymentReferenceId: null,
            userErrors: [
              {
                field: null,
                code: null,
                message: "Payment method was revoked",
              },
            ],
          },
        };
      state.payments++;
      const payment = {
        status: "PROCESSING",
        answer: {
          job: { id: "gid://shopify/Job/" + state.payments },
          paymentReferenceId: "ref-" + state.payments,
          userErrors: [],
        },
      };
      known.set(variables.idempotencyKey, payment);
      references.set(payment.answer.paymentReferenceId, payment);
      if (state.outcome === "success" || state.outcome === "lose") {
        // No amount is sent: Shopify takes what is outstanding.
        order.received = order.cancelledAt
          ? (Number(order.received) + 80).toFixed(2)
          : order.total;
        pay(order, { status: "SUCCESS" });
        payment.status = "SUCCESS";
      }
      if (state.outcome === "decline") {
        pay(order, { status: "FAILURE", errorCode: "CARD_DECLINED" });
        payment.status = "ERROR";
      }
      if (state.outcome === "error") payment.status = "ERROR";
      if (state.outcome === "lose") throw Error("Connection reset");
      return { orderCreateMandatePayment: payment.answer };
    }
    throw Error("Unexpected Shopify request");
  }
  return { state, g, place, pay, orders };
}

// A shop context like the one the registry hands to tick and actions.
export function context(d, g, overrides = {}) {
  const audits = [];
  const ctx = {
    feature: "deposits",
    d,
    shop,
    now: Date.now(),
    env: { DEPOSITS_STOREFRONT: "1" },
    g,
    offline: async () => g,
    v: { audit: (...entry) => audits.push(entry) },
    token: {
      sign: (parts) =>
        createHash("sha256").update(JSON.stringify(parts)).digest("base64url"),
    },
    mail: {
      sent: [],
      status: "accepted",
      send: async (target, message) => {
        ctx.mail.sent.push({ target, message });
        return ctx.mail.status;
      },
    },
    fail(code, status = 400) {
      throw Object.assign(Error(code), { status, refusal: true });
    },
    audits,
    ...overrides,
  };
  return ctx;
}

// Everything a test needs to drive balance collection without a server:
// a database with one published preorder (variant 10, plan 42) that has
// confirmed deposit terms, fake Shopify orders with a payment gateway, and
// the feature's own entry points.
//   const h = harness();
//   h.remote.place(1);                         an order in Shopify, 20 of 100 paid
//   h.hook("orders/create", { id: 1, financial_status: "partially_paid" });
//   await h.tick();                            intake: the order is scheduled
//   await h.tick(h.at(11 * day));              the worker, 11 days later: charges
//   await h.collectNow(1, h.at(11 * day));     a merchant's "Collect now"
//   h.emit({ orderId: "1", whole: true });     the preorder.cancelled event
//   h.order(1), h.kinds(1)                     the row and its timeline kinds
//   h.remote.state.payments                    payments Shopify really started
// at(offset) returns the context at ctx.now + offset milliseconds and moves
// the fake gateway's clock with it. plans adds further deposit plans:
// [{ plan: "43", balance: { mode: "date", date } }].
export function harness({
  balance = { mode: "date", date: iso(10) },
  deposit = { type: "percentage", value: 20 },
  plans = [],
} = {}) {
  const d = memory();
  const item = seed(d);
  const insert = (plan, terms) =>
    d.run(
      `insert into deposits_plans(shop,plan,id,groupid,state,terms,eta,created,updated)
       values(?,?,'10','gid://shopify/SellingPlanGroup/54','active',?,?,1,1)`,
      shop,
      plan,
      JSON.stringify(terms),
      item().eta,
    );
  insert("42", { deposit, balance, discount: null });
  for (const extra of plans)
    insert(extra.plan, {
      deposit: extra.deposit ?? deposit,
      balance: extra.balance ?? balance,
      discount: null,
    });
  const remote = remoteOrders();
  const ctx = context(d, remote.g);
  const at = (offset) => {
    const now = ctx.now + offset;
    remote.state.clock = () => now;
    return { ...ctx, now };
  };
  return {
    d,
    item,
    remote,
    ctx,
    at,
    hook: (topic, payload, when = ctx) =>
      feature.webhooks[topic](when, payload, {}),
    emit: (payload, when = ctx) =>
      feature.events["preorder.cancelled"](when, payload),
    // The collection half of feature.tick (plan reconciliation needs
    // remotePlan() and is not part of charging).
    tick: (when = ctx, g = remote.g) => collectDue(when, g),
    collectNow: (id, when = ctx, g = remote.g) =>
      charge(when, g, String(id), true),
    order: (id = "1") =>
      d.one(
        "select * from deposits_orders where shop=? and order_id=?",
        shop,
        String(id),
      ),
    kinds: (id = "1") =>
      d
        .all(
          "select kind from deposits_events where order_id=? order by n",
          String(id),
        )
        .map(({ kind }) => kind),
    details: (id = "1", kind) =>
      d
        .all(
          "select kind,detail from deposits_events where order_id=? order by n",
          String(id),
        )
        .filter((entry) => !kind || entry.kind === kind)
        .map((entry) => JSON.parse(entry.detail)),
  };
}
