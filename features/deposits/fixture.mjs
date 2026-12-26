// Test doubles for the deposits tests. Nothing here reaches the network.
import { createHash } from "node:crypto";
import { database } from "../../db.js";
import { planContents, updateOffer, create } from "../../shop.js";
import {
  collectBalance,
  migrate,
  orderBuyer,
  orderMandate,
  orderState,
} from "./collect.js";
import { changeTerms, planTerms } from "./plan.js";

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

const money = (amount) => ({
  shopMoney: { amount, currencyCode: "EUR" },
  presentmentMoney: { amount, currencyCode: "EUR" },
});
// Orders as Shopify would hold them, with a payment gateway that can be
// told how the next charge ends.
export function remoteOrders() {
  const orders = new Map();
  const state = {
    charges: [],
    buyerReads: 0,
    outcome: "success", // success | decline | reject | lose | drop | silent
    scopeDenied: false,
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
      dueAt: null,
      mandate: "gid://shopify/PaymentMandate/7",
      transactions: [],
      email: "buyer@example.test",
      locale: "fr-FR",
      ...fields,
    };
    orders.set(String(id), order);
    return order;
  }
  const owed = (order) =>
    order.cancelledAt
      ? "0.00"
      : (Number(order.total) - Number(order.received)).toFixed(2);
  const find = (id) => orders.get(id.split("/").pop());
  async function g(query, variables) {
    const order = find(variables.id);
    if (query === orderState)
      return {
        order: order && {
          id: order.id,
          cancelledAt: order.cancelledAt,
          totalPriceSet: money(order.total),
          totalReceivedSet: money(order.received),
          totalRefundedSet: money(order.refunded),
          totalOutstandingSet: money(owed(order)),
          paymentTerms: order.dueAt && {
            paymentSchedules: {
              nodes: [
                {
                  id: "gid://shopify/PaymentSchedule/9",
                  dueAt: order.dueAt,
                  completedAt: null,
                },
              ],
            },
          },
          lineItems: {
            nodes: [
              { sellingPlan: null },
              {
                sellingPlan: order.plan && {
                  sellingPlanId: "gid://shopify/SellingPlan/" + order.plan,
                },
              },
            ],
          },
          transactions: order.transactions,
        },
      };
    if (query === orderMandate) {
      if (state.scopeDenied)
        throw Object.assign(Error("Admin GraphQL error"), {
          name: "ShopifyScopeDenied",
        });
      return {
        order: {
          paymentCollectionDetails: {
            vaultedPaymentMethods: order.mandate ? [{ id: order.mandate }] : [],
          },
        },
      };
    }
    if (query === orderBuyer) {
      state.buyerReads++;
      return {
        order: {
          name: "#1001",
          email: order.email,
          customerLocale: order.locale,
          statusPageUrl: "https://example.test/orders/status",
          totalOutstandingSet: money(owed(order)),
        },
      };
    }
    if (query === collectBalance) {
      state.charges.push(variables);
      const at = new Date(state.clock()).toISOString();
      if (state.outcome === "drop") throw Error("Connection reset");
      if (state.outcome === "reject")
        return {
          orderCreateMandatePayment: {
            job: null,
            userErrors: [
              { field: null, code: null, message: "Payment method revoked" },
            ],
          },
        };
      if (state.outcome === "success" || state.outcome === "lose") {
        order.received = order.total;
        order.transactions.push({
          kind: "SALE",
          status: "SUCCESS",
          createdAt: at,
        });
      }
      if (state.outcome === "decline")
        order.transactions.push({
          kind: "SALE",
          status: "FAILURE",
          errorCode: "CARD_DECLINED",
          createdAt: at,
        });
      if (state.outcome === "lose") throw Error("Connection reset");
      return {
        orderCreateMandatePayment: { job: { id: "job" }, userErrors: [] },
      };
    }
    throw Error("Unexpected Shopify request");
  }
  return { state, g, place, orders };
}

// A shop context like the one the registry hands to tick and actions.
export function context(d, g, overrides = {}) {
  const audits = [];
  const ctx = {
    feature: "deposits",
    d,
    shop,
    now: Date.now(),
    env: {},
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
