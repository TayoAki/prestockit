// Test double for the parts of Shopify the quantity-caps feature talks to.
// Nothing here reaches the network. It models three things that matter for a
// cap: the checkout validation Function reading the variant metafield, the
// atomic inventory decrement of a DENY variant whose plan reserves at sale,
// and a plan-only product that cannot be bought once its plan group is gone.
import { randomBytes } from "node:crypto";
import request from "supertest";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { checkGroup, planContents, remove } from "../../shop.js";
import { cartValidationsGenerateRun } from "../../extensions/prestockit-cap-guard/src/cart_validations_generate_run.js";
import { queries } from "./engine.js";

export const shop = "caps.myshopify.com";
const variantGid = "gid://shopify/ProductVariant/";
const planGid = "gid://shopify/SellingPlan/";
const orderGid = "gid://shopify/Order/";
export const eta = "2099-05-01";

export function fakeShopify({ guard = true } = {}) {
  const variants = new Map();
  const groups = new Map();
  const orders = new Map();
  const log = [];
  let nextOrder = 5000;
  // Orders are stamped just ahead of the test's own clock, so an order placed
  // "after" a rule was saved is never dated before it.
  let clock = Date.now() + 60000;
  const self = {
    variants,
    groups,
    orders,
    log,
    guard,
    // fault(name, variables) may return "refuse" (fails before anything is
    // applied) or "lost" (applied, then the answer never arrives).
    fault: null,
    addVariant(id, { stock = 0, policy = "CONTINUE" } = {}) {
      variants.set(id, { id, stock, policy, metafield: null });
    },
    addOffer(id, plan, reserve = "ON_FULFILLMENT") {
      const gid = "gid://shopify/SellingPlanGroup/" + plan;
      groups.set(gid, { id: gid, plan, variant: id, reserve });
      return gid;
    },
    offerFor(id) {
      return [...groups.values()].find((group) => group.variant === id);
    },
    unitsSold(id) {
      let units = 0;
      for (const order of orders.values())
        if (!order.cancelledAt)
          for (const line of order.lines)
            if (line.variant === id) units += line.quantity;
      return units;
    },
    // One buyer finishing checkout. Synchronous, as Shopify's own final
    // check and inventory decrement are atomic for a single order.
    checkout(id, quantity) {
      const variant = variants.get(id);
      const offer = self.offerFor(id);
      if (!variant || !offer) return { ok: false, reason: "unavailable" };
      if (self.guard) {
        const { operations } = cartValidationsGenerateRun({
          localization: { language: { isoCode: "EN" } },
          cart: {
            lines: [
              {
                quantity,
                sellingPlanAllocation: {
                  sellingPlan: { id: planGid + offer.plan },
                },
                merchandise: {
                  __typename: "ProductVariant",
                  id: variantGid + id,
                  title: "Default Title",
                  product: { title: "Tee" },
                  metafield:
                    variant.metafield == null
                      ? null
                      : { value: variant.metafield },
                },
              },
            ],
          },
        });
        if (operations[0].validationAdd.errors.length)
          return { ok: false, reason: "guard" };
      }
      if (offer.reserve === "ON_SALE") {
        if (variant.policy === "DENY" && variant.stock < quantity)
          return { ok: false, reason: "stock" };
        variant.stock -= quantity;
      }
      const order = String(nextOrder++);
      const at = new Date((clock += 1)).toISOString();
      orders.set(order, {
        id: order,
        createdAt: at,
        updatedAt: at,
        cancelledAt: null,
        lines: [{ variant: id, plan: offer.plan, quantity }],
      });
      return { ok: true, order, payload: self.payload(order) };
    },
    cancel(order) {
      const row = orders.get(order);
      row.cancelledAt = row.updatedAt = new Date((clock += 1)).toISOString();
      return self.payload(order);
    },
    payload(order) {
      const row = orders.get(order);
      return {
        id: Number(order),
        created_at: row.createdAt,
        cancelled_at: row.cancelledAt,
        line_items: row.lines.map((line) => ({
          variant_id: Number(line.variant),
          quantity: line.quantity,
        })),
      };
    },
    node(order) {
      const row = orders.get(order);
      return {
        id: orderGid + order,
        createdAt: row.createdAt,
        cancelledAt: row.cancelledAt,
        lineItems: {
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: row.lines.map((line) => ({
            currentQuantity: line.quantity,
            variant: { id: variantGid + line.variant },
            sellingPlan: { sellingPlanId: planGid + line.plan },
          })),
        },
      };
    },
    async g(query, variables = {}) {
      const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
      log.push(name);
      const fault = self.fault?.(name, variables);
      if (fault === "refuse") throw Error("Shopify unavailable");
      const answer = self.answer(query, variables, name);
      if (fault === "lost") throw Error("Response lost");
      return answer;
    },
    answer(query, variables, name) {
      if (query === queries.order)
        return {
          order: orders.has(variables.id.slice(orderGid.length))
            ? self.node(variables.id.slice(orderGid.length))
            : null,
        };
      if (query === queries.sweep) {
        const since = Date.parse(/'([^']+)'/.exec(variables.query)[1]);
        return {
          orders: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [...orders.values()]
              .filter((row) => Date.parse(row.updatedAt) >= since)
              .map((row) => self.node(row.id)),
          },
        };
      }
      if (query === queries.guard) {
        const variant = variants.get(variables.id.slice(variantGid.length));
        return {
          productVariant: variant
            ? {
                id: variables.id,
                inventoryPolicy: variant.policy,
                metafield:
                  variant.metafield == null
                    ? null
                    : { value: variant.metafield },
              }
            : null,
        };
      }
      if (query === queries.reserve) {
        const group = groups.get(variables.id);
        return {
          sellingPlanGroup: group
            ? {
                id: group.id,
                sellingPlans: {
                  nodes: [
                    {
                      id: planGid + group.plan,
                      inventoryPolicy: { reserve: group.reserve },
                    },
                  ],
                },
              }
            : null,
        };
      }
      if (query === queries.set) {
        const [input] = variables.metafields;
        const variant = variants.get(input.ownerId.slice(variantGid.length));
        if (!variant)
          return {
            metafieldsSet: {
              metafields: [],
              userErrors: [{ message: "Owner does not exist" }],
            },
          };
        variant.metafield = input.value;
        return {
          metafieldsSet: {
            metafields: [{ key: input.key, value: input.value }],
            userErrors: [],
          },
        };
      }
      if (query === planContents || query === checkGroup) {
        const group = groups.get(variables.id);
        return {
          sellingPlanGroup: group
            ? {
                id: group.id,
                products: { nodes: [] },
                productVariants: {
                  nodes: [{ id: variantGid + group.variant }],
                },
                sellingPlans: {
                  nodes: [
                    {
                      id: planGid + group.plan,
                      category: "PRE_ORDER",
                      billingPolicy: {
                        remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
                        checkoutCharge: {
                          type: "PERCENTAGE",
                          value: { percentage: 100 },
                        },
                      },
                      deliveryPolicy: {
                        fulfillmentExactTime: eta + "T12:00:00Z",
                      },
                    },
                  ],
                },
              }
            : null,
        };
      }
      if (query === remove) {
        const existed = groups.delete(variables.id);
        return {
          sellingPlanGroupDelete: {
            deletedSellingPlanGroupId: existed ? variables.id : null,
            userErrors: existed ? [] : [{ message: "Not found" }],
          },
        };
      }
      throw Error("Unexpected Shopify request " + name);
    },
  };
  return self;
}

// Local rows for one plan-only product with a live offer on each variant.
export function seedItem(d, id, fake, { plan, stock = 0, source } = {}) {
  const policy = source === "stock" ? "DENY" : "CONTINUE";
  fake.addVariant(id, { stock, policy });
  const groupid = plan
    ? fake.addOffer(id, plan, source === "stock" ? "ON_SALE" : "ON_FULFILLMENT")
    : null;
  d.run(
    `insert into items(shop,id,title,url,stock,policy,plan,groupid,eta,planonly,variant_count,has_group,product_gid)
     values(?,?,?,?,?,?,?,?,?,1,1,?,?)`,
    shop,
    id,
    "Tee " + id,
    "https://" + shop + "/products/tee-" + id,
    stock,
    policy,
    plan ?? null,
    groupid,
    plan ? eta : null,
    plan ? 1 : 0,
    "gid://shopify/Product/9" + id,
  );
  d.run("insert or ignore into protections values(?,?)", shop, id);
  if (plan)
    d.run("insert or ignore into plans(shop,plan) values(?,?)", shop, plan);
}

const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "quantity-caps",
);

// A built server with the feature loaded and Shopify replaced by the fake.
// Tokens: "owner" (everything), "viewer" (cannot edit or report).
export function fixture(t, { flag = "1", fake = fakeShopify() } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    ...(flag === null ? {} : { FEATURE_QUANTITY_CAPS: flag }),
  };
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (token === "forged") throw Error("Invalid signature");
        return {
          sub: "1",
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          exp: Math.ceil(Date.now() / 1000) + 300,
          aud: "fixture",
        };
      },
    },
    auth: {
      tokenExchange: async ({ sessionToken }) => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: true,
              email_verified: true,
            },
            associated_user_scope:
              sessionToken === "viewer"
                ? "read_inventory,read_products,read_purchase_options"
                : "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest }) => ({
        valid: rawRequest.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  globalThis.fetch = async (url, { body }) => {
    const { query, variables } = JSON.parse(body);
    try {
      return Response.json({ data: await fake.g(query, variables) });
    } catch {
      return new Response("", { status: 500 });
    }
  };
  const { app, d, work } = build(env, () => api, { features });
  d.run(
    "insert into stores(shop,token,dirty) values(?,?,0)",
    shop,
    v.seal(shop, {
      accessToken: "offline",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  const admin = (body, token = "owner") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  let event = 0;
  const hook = (topic, payload, signed = true) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-" + ++event)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "invalid")
      .set("Content-Type", "application/json")
      .send(JSON.stringify(payload));
  // The context a worker pass hands to the feature, with the fake as reader.
  const ctx = (now = Date.now()) => ({
    d,
    v,
    env,
    shop,
    now,
    g: fake.g,
    accepted: () => true,
    serial: async (_shop, fn) => fn(),
    offline: async () => fake.g,
  });
  return { app, d, v, env, work, admin, hook, ctx, fake };
}
