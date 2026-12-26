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

// The requested cost of a query as Shopify's Admin API calculates it before
// running it: an object costs 1, a scalar 0, a connection 2 plus its page
// size times the cost of one node, a mutation 10. A single query above
// 1,000 points is refused outright, whatever the shop's rate limit is.
export const maxCost = 1000;
export function requestedCost(query) {
  const tokens = query.match(
    /"(?:[^"\\]|\\.)*"|\.\.\.|[A-Za-z_$][\w]*|\d+|[{}():]/g,
  );
  let at = 0;
  // Skips a parenthesised argument list and returns its page size, if any.
  const args = () => {
    let size = null;
    if (tokens[at] !== "(") return size;
    for (at++; tokens[at] !== ")"; at++)
      if (
        (tokens[at] === "first" || tokens[at] === "last") &&
        tokens[at + 1] === ":"
      ) {
        if (!/^\d+$/.test(tokens[at + 2]))
          throw Error("Page size must be a literal in this fake");
        size = Number(tokens[at + 2]);
      }
    at++;
    return size;
  };
  // The cost of the fields between a pair of braces.
  const fields = () => {
    let cost = 0;
    for (at++; tokens[at] !== "}";) {
      if (tokens[at] === "...") {
        at += tokens[at + 1] === "on" ? 3 : 1;
        cost += fields();
        continue;
      }
      const name = tokens[at++];
      const size = args();
      if (tokens[at] !== "{") continue; // a scalar
      const inner = fields();
      if (size != null) cost += 2 + size * inner;
      else if (name === "pageInfo") cost += 0;
      else if (name === "nodes" || name === "node" || name === "edges")
        cost += name === "edges" ? inner : 1 + inner;
      else cost += 1 + inner;
    }
    at++;
    return cost;
  };
  const mutation = tokens[at] === "mutation";
  while (tokens[at] !== "{" && tokens[at] !== "(") at++;
  args();
  const cost = fields();
  return mutation ? Math.max(10, cost) : cost;
}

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
    // Requests refused for their cost, by name.
    refused: [],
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
    // An order that did not come through the storefront checkout: a draft
    // order, point of sale or another channel. Lines are
    // { variant, quantity, plan? }; without a plan the line is an ordinary
    // sale of that variant.
    place(lines) {
      const order = String(nextOrder++);
      const at = new Date((clock += 1)).toISOString();
      orders.set(order, {
        id: order,
        createdAt: at,
        updatedAt: at,
        cancelledAt: null,
        lines: lines.map(({ variant, quantity, plan = null }) => ({
          variant,
          plan,
          quantity,
        })),
      });
      return { order, payload: self.payload(order) };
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
    node(order, first = Infinity) {
      const row = orders.get(order);
      return {
        id: orderGid + order,
        createdAt: row.createdAt,
        cancelledAt: row.cancelledAt,
        lineItems: {
          pageInfo: { hasNextPage: row.lines.length > first, endCursor: null },
          nodes: row.lines.slice(0, first).map((line) => ({
            currentQuantity: line.quantity,
            variant: { id: variantGid + line.variant },
            sellingPlan: line.plan
              ? { sellingPlanId: planGid + line.plan }
              : null,
          })),
        },
      };
    },
    async g(query, variables = {}) {
      const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1];
      log.push(name);
      if (requestedCost(query) > maxCost) {
        self.refused.push(name);
        throw Error("Query exceeds the single query max cost limit (1000)");
      }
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
        // Pages as Shopify does: by update time, as many orders and lines
        // as the query asks for, with a cursor for the rest.
        const since = Date.parse(/'([^']+)'/.exec(variables.query)[1]);
        const [size, lines] = [...query.matchAll(/first:(\d+)/g)].map((m) =>
          Number(m[1]),
        );
        const found = [...orders.values()]
          .filter((row) => Date.parse(row.updatedAt) >= since)
          .sort(
            (a, b) =>
              Date.parse(a.updatedAt) - Date.parse(b.updatedAt) ||
              Number(a.id) - Number(b.id),
          );
        const start = variables.after ? Number(variables.after) : 0;
        const more = found.length > start + size;
        return {
          orders: {
            pageInfo: {
              hasNextPage: more,
              endCursor: more ? String(start + size) : null,
            },
            nodes: found
              .slice(start, start + size)
              .map((row) => self.node(row.id, lines)),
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
