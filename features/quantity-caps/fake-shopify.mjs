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
import { sendMail } from "../../feature-kit.js";
import { checkGroup, planContents, remove } from "../../shop.js";
import { cartValidationsGenerateRun } from "../../extensions/prestockit-cap-guard/src/cart_validations_generate_run.js";
import { functionHandle, queries } from "./engine.js";

export const shop = "caps.myshopify.com";
const variantGid = "gid://shopify/ProductVariant/";
const planGid = "gid://shopify/SellingPlan/";
const orderGid = "gid://shopify/Order/";
export const eta = "2099-05-01";
// The store contact address Shopify reports, and the only inbox mail may
// reach outside production.
export const contact = "merchant@example.test";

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
  let nextLine = 900000;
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
    // The shop's checkout validations, as the `validations` query lists
    // them: { handle, enabled, blockOnFailure }. null models an app without
    // the read_validations scope: Shopify refuses the query.
    validations: null,
    activate(enabled = true, blockOnFailure = false) {
      self.validations = [{ handle: functionHandle, enabled, blockOnFailure }];
    },
    email: contact,
    // fault(name, variables) may return "refuse" (fails before anything is
    // applied) or "lost" (applied, then the answer never arrives).
    fault: null,
    addVariant(id, { stock = 0, policy = "CONTINUE", tracked = true } = {}) {
      variants.set(id, { id, stock, policy, tracked, metafield: null });
    },
    addOffer(id, plan, reserve = "ON_FULFILLMENT") {
      const gid = "gid://shopify/SellingPlanGroup/" + plan;
      groups.set(gid, { id: gid, plan, variant: id, reserve });
      return gid;
    },
    offerFor(id) {
      return [...groups.values()].find((group) => group.variant === id);
    },
    // Units Shopify counts as sold: currentQuantity of every line of an
    // order that is not cancelled. With plan, only lines bought with it.
    unitsSold(id, plan = undefined) {
      let units = 0;
      for (const order of orders.values())
        if (!order.cancelledAt)
          for (const line of order.lines)
            if (
              line.variant === id &&
              (plan === undefined || line.plan === plan)
            )
              units += line.current;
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
        // Shopify refuses only for a tracked variant that denies oversells.
        if (
          variant.tracked &&
          variant.policy === "DENY" &&
          variant.stock < quantity
        )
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
        lines: [
          {
            id: String(nextLine++),
            variant: id,
            plan: offer.plan,
            quantity,
            current: quantity,
            reserved: offer.reserve === "ON_SALE",
          },
        ],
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
          id: String(nextLine++),
          variant,
          plan,
          quantity,
          current: quantity,
          reserved: false,
        })),
      });
      return { order, payload: self.payload(order) };
    },
    // Cancelling restocks what the order had reserved. Returns the
    // orders/cancelled payload. Cancelling twice changes nothing.
    cancel(order) {
      const row = orders.get(order);
      if (!row.cancelledAt) {
        for (const line of row.lines)
          if (line.reserved && variants.has(line.variant))
            variants.get(line.variant).stock += line.current;
        row.cancelledAt = row.updatedAt = new Date((clock += 1)).toISOString();
      }
      return self.payload(order);
    },
    // An order edit in the Shopify admin. Shopify does not run checkout
    // validation on an edit, and this fake does not either. `set` is the new
    // quantity of the order's line for the variant (0 removes it); a variant
    // the order does not hold yet is added as a new line, with `plan` if
    // given. Returns the orders/edited payload, which names lines by ID and
    // carries no variant and no absolute quantity.
    edit(order, variant, set, plan = null) {
      const row = orders.get(order);
      let line = row.lines.find((entry) => entry.variant === variant);
      const additions = [];
      const removals = [];
      if (!line) {
        line = {
          id: String(nextLine++),
          variant,
          plan,
          quantity: 0,
          current: 0,
          reserved: false,
        };
        row.lines.push(line);
      }
      const delta = set - line.current;
      if (delta > 0) {
        line.quantity += delta;
        additions.push({ id: Number(line.id), delta });
      } else if (delta < 0)
        removals.push({ id: Number(line.id), delta: -delta });
      if (line.reserved && variants.has(variant))
        variants.get(variant).stock -= delta;
      line.current = set;
      row.updatedAt = new Date((clock += 1)).toISOString();
      return {
        order_edit: {
          id: nextLine++,
          order_id: Number(order),
          line_items: { additions, removals },
        },
      };
    },
    // A refund of `quantity` units of the order's line for the variant.
    // Either way the units leave currentQuantity ("the number of units
    // ordered, excluding refunded and removed units"). restock decides only
    // whether reserved inventory returns. A refund of money alone
    // (quantity 0) changes no line. Returns the refunds/create payload.
    refund(order, variant, quantity, restock = true) {
      const row = orders.get(order);
      const line = row.lines.find((entry) => entry.variant === variant);
      const units = Math.min(quantity, line.current);
      line.current -= units;
      if (restock && line.reserved && variants.has(variant))
        variants.get(variant).stock += units;
      row.updatedAt = new Date((clock += 1)).toISOString();
      return {
        id: nextLine++,
        order_id: Number(order),
        restock,
        refund_line_items: units
          ? [
              {
                id: nextLine++,
                quantity: units,
                line_item_id: Number(line.id),
                restock_type: restock ? "cancel" : "no_restock",
              },
            ]
          : [],
      };
    },
    payload(order) {
      const row = orders.get(order);
      return {
        id: Number(order),
        admin_graphql_api_id: orderGid + order,
        created_at: row.createdAt,
        updated_at: row.updatedAt,
        cancelled_at: row.cancelledAt,
        // As in Shopify's order payloads: quantity is what was ordered,
        // current_quantity what is left after edits and refunds.
        line_items: row.lines.map((line) => ({
          id: Number(line.id),
          variant_id: Number(line.variant),
          quantity: line.quantity,
          current_quantity: line.current,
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
            currentQuantity: line.current,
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
      if (query === queries.validations) {
        if (self.validations === null)
          throw Error("Access denied for validations field");
        return {
          validations: {
            pageInfo: { hasNextPage: false },
            nodes: self.validations.map((row, index) => ({
              id: "gid://shopify/Validation/" + (index + 1),
              enabled: row.enabled,
              blockOnFailure: row.blockOnFailure,
              shopifyFunction: { handle: row.handle },
            })),
          },
        };
      }
      if (query === queries.contact) return { shop: { email: self.email } };
      if (query === queries.guard) {
        const variant = variants.get(variables.id.slice(variantGid.length));
        return {
          productVariant: variant
            ? {
                id: variables.id,
                inventoryPolicy: variant.policy,
                inventoryItem: { tracked: variant.tracked },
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
// With mail: true the mail provider is replaced by a recorder: f.mails holds
// every request the server would have sent, and f.mailFault may return an
// HTTP status to answer with, or "lost" for a request that never answers.
export function fixture(
  t,
  { flag = "1", fake = fakeShopify(), mail = false, env: extra = {} } = {},
) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    ...(flag === null ? {} : { FEATURE_QUANTITY_CAPS: flag }),
    ...(mail
      ? {
          // Not a provider key: fixed words joined at run time.
          RESEND_API_KEY: ["fixture", "mail", "key"].join("-"),
          MAIL_FROM: "PreStockIt <app@example.test>",
          QA_INBOX: contact,
        }
      : {}),
    ...extra,
  };
  const mails = [];
  const state = { mailFault: null };
  const deliver = async (url, init) => {
    const body = JSON.parse(init.body);
    mails.push({ url, key: init.headers["Idempotency-Key"], ...body });
    const fault = state.mailFault?.(body);
    if (fault === "lost") throw Error("Response lost");
    if (fault) return new Response("{}", { status: fault });
    return Response.json({ id: "message-" + mails.length });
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
  // A second, flagless feature that only listens and speaks on the registry's
  // event bus, so tests see what the other features would be told
  // (f.events) and can announce what another feature would announce
  // (f.emit), both through the real registry.
  const events = [];
  let bus;
  const probe = {
    name: "probe",
    feature: {
      name: "probe",
      routes(_router, context) {
        bus = context.emit;
      },
      events: {
        "cap.reached": (context, payload) =>
          events.push({ shop: context.shop, topic: "cap.reached", payload }),
      },
    },
  };
  const { app, d, work } = build(env, () => api, {
    features: [...features, probe],
    deliver,
  });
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
  // emit records what the other features would be told. mail.send is the
  // real sender from feature-kit.js with the recorder as its transport.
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
    emit: (to, topic, payload) => events.push({ shop: to, topic, payload }),
    mail: {
      send: (to, message) =>
        sendMail(d, env, to, "quantity-caps", message, deliver),
    },
  });
  return {
    app,
    d,
    v,
    env,
    work,
    admin,
    hook,
    ctx,
    fake,
    events,
    // Announce an event as another feature would, for example
    // emit("preorder.cancelled", { orderId, whole: true, units, source, request }).
    emit: (topic, payload) => bus(shop, topic, payload),
    mails,
    set mailFault(value) {
      state.mailFault = value;
    },
  };
}
