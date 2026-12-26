// Auto-discovered feature registry. A feature is one directory under
// features/ and touches no shared file. The contract is in features/README.md.
import express from "express";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join } from "node:path";
import {
  FeatureError,
  cleanKit,
  migrateKit,
  sendMail,
  signLink,
  verifyLink,
} from "./feature-kit.js";

const namePattern = /^[a-z][a-z0-9-]{0,39}$/;
const actionPattern = /^[a-z][A-Za-z0-9]{1,63}$/;
const topicPattern = /^[a-z_]+\/[a-z_]+$/;
const flagPattern = /^[A-Z][A-Z0-9_]{2,63}$/;
const panelPattern = /^[a-z0-9][a-z0-9-]*\.html$/;
const eventPattern = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/;
const fields = new Set([
  "name",
  "flag",
  "migrate",
  "actions",
  "proxy",
  "routes",
  "webhooks",
  "erase",
  "expire",
  "tick",
  "panel",
  "load",
  "events",
  "ungated",
]);
const actionFields = new Set(["owner", "canEdit", "canReport", "handler"]);
const eraseFields = new Set(["shop", "customer", "order"]);

function invalid(name, reason) {
  return Error("Feature " + name + ": " + reason);
}
function plain(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Read every features/<name>/index.js in sorted order and validate it.
// Any defect stops startup. A missing directory means no features.
export async function loadFeatures(directory) {
  const root =
    directory instanceof URL ? fileURLToPath(directory) : String(directory);
  if (!existsSync(root)) return [];
  const names = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !/^[._]/.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const loaded = [];
  const actions = new Map();
  for (const name of names) {
    if (!namePattern.test(name)) throw invalid(name, "invalid directory name");
    const file = join(root, name, "index.js");
    if (!existsSync(file)) throw invalid(name, "missing index.js");
    const feature = (await import(pathToFileURL(file).href)).default;
    if (!plain(feature))
      throw invalid(name, "default export must be an object");
    for (const key of Object.keys(feature))
      if (!fields.has(key)) throw invalid(name, "unknown field " + key);
    if (feature.name !== name)
      throw invalid(name, "name must equal its directory name");
    if (feature.flag !== undefined && !flagPattern.test(feature.flag))
      throw invalid(name, "invalid flag");
    for (const key of ["migrate", "proxy", "routes", "expire", "tick", "load"])
      if (feature[key] !== undefined && typeof feature[key] !== "function")
        throw invalid(name, key + " must be a function");
    if (feature.actions !== undefined && !plain(feature.actions))
      throw invalid(name, "actions must be an object");
    for (const [action, entry] of Object.entries(feature.actions ?? {})) {
      if (!actionPattern.test(action))
        throw invalid(name, "invalid action name " + action);
      if (!plain(entry) || typeof entry.handler !== "function")
        throw invalid(name, "action " + action + " needs a handler");
      for (const key of Object.keys(entry)) {
        if (!actionFields.has(key))
          throw invalid(name, "unknown action field " + key);
        if (key !== "handler" && typeof entry[key] !== "boolean")
          throw invalid(name, key + " must be a boolean");
      }
      if (actions.has(action))
        throw invalid(
          name,
          "action " + action + " already belongs to " + actions.get(action),
        );
      actions.set(action, name);
    }
    if (feature.webhooks !== undefined && !plain(feature.webhooks))
      throw invalid(name, "webhooks must be an object");
    for (const [topic, handler] of Object.entries(feature.webhooks ?? {}))
      if (!topicPattern.test(topic) || typeof handler !== "function")
        throw invalid(name, "invalid webhook " + topic);
    if (feature.events !== undefined && !plain(feature.events))
      throw invalid(name, "events must be an object");
    for (const [topic, handler] of Object.entries(feature.events ?? {}))
      if (!eventPattern.test(topic) || typeof handler !== "function")
        throw invalid(name, "invalid event " + topic);
    if (feature.erase !== undefined && !plain(feature.erase))
      throw invalid(name, "erase must be an object");
    for (const [key, handler] of Object.entries(feature.erase ?? {}))
      if (!eraseFields.has(key) || typeof handler !== "function")
        throw invalid(name, "invalid erase hook " + key);
    let panel;
    if (feature.panel !== undefined) {
      if (
        typeof feature.panel !== "string" ||
        !panelPattern.test(feature.panel)
      )
        throw invalid(name, "panel must be an .html file in its directory");
      panel = readFileSync(join(root, name, feature.panel), "utf8");
    }
    loaded.push({ feature, name, panel });
  }
  return loaded;
}

// Migrations run for every discovered feature, flag on or off, so that
// toggling a flag never meets a missing table.
// The second argument tells a migration whether its feature is switched on
// in this process, for the rare schema object that acts on a built-in table
// (a trigger): it must do nothing for buyers while the flag is off.
export function featureMigrations(loaded, env = {}) {
  if (!loaded.length) return [];
  return [
    migrateKit,
    ...loaded
      .filter(({ feature }) => feature.migrate)
      .map(
        ({ feature }) =>
          (db) =>
            feature.migrate(db, {
              enabled: !feature.flag || env[feature.flag] === "1",
            }),
      ),
  ];
}

// Bind the discovered features to one built application. server.js owns
// authentication, the agreement gate, signature checks and the per-shop
// lock. This object only runs feature code after those checks have passed.
export function featureRuntime(loaded, host) {
  const {
    env,
    d,
    v,
    builtInActions,
    graphql,
    access,
    entitlement,
    serial,
    accepted,
    permitted,
    deliver,
    planGate,
    channel,
    withinPlan,
    allowUnits,
    cancellationAuthority,
  } = host;
  const enabled = loaded.filter(
    ({ feature }) => !feature.flag || env[feature.flag] === "1",
  );
  for (const { feature, name } of loaded)
    for (const action of Object.keys(feature.actions ?? {}))
      if (builtInActions.includes(action))
        throw invalid(name, "action " + action + " is a built-in action");
  const actions = new Map();
  const topics = new Map();
  const listeners = new Map();
  for (const item of enabled)
    for (const [topic, handler] of Object.entries(item.feature.events ?? {}))
      listeners.set(topic, [
        ...(listeners.get(topic) ?? []),
        { handler, item },
      ]);
  for (const item of enabled) {
    for (const [action, entry] of Object.entries(item.feature.actions ?? {}))
      actions.set(action, { ...entry, feature: item });
    for (const [topic, handler] of Object.entries(item.feature.webhooks ?? {}))
      topics.set(topic, [...(topics.get(topic) ?? []), { handler, item }]);
  }
  // Erasure ignores the flag. Data written while a feature was on must
  // still be purged after it is switched off.
  const erasers = loaded.filter(({ feature }) => feature.erase);
  // Retention ignores it for the same reason.
  const expirers = loaded.filter(({ feature }) => feature.expire);

  // Fixed text only. A feature cannot put a buyer value in a log line.
  function report(event, name, error) {
    console.error(event, name, error?.name ?? "Error");
  }
  // In-process events between features (features/README.md, "events").
  // Only enabled features listen, so an event for a feature whose flag is
  // off goes nowhere. A listener never affects the code that emitted: a
  // throw or a rejected promise is reported by class name and dropped. The
  // emitting feature does not hear its own event.
  function emit(source, shop, topic, payload) {
    let delivered = 0;
    if (typeof shop !== "string" || !eventPattern.test(String(topic)))
      return delivered;
    for (const { handler, item } of listeners.get(topic) ?? []) {
      if (item.name === source) continue;
      try {
        // The real lock, not the "already held" one: work a listener starts
        // with ctx.serial waits until the emitting code has let go.
        const result = handler(forShop(item, shop, false), payload);
        if (typeof result?.then === "function")
          result.then(undefined, (error) =>
            report("Feature event failed", item.name, error),
          );
        delivered++;
      } catch (error) {
        report("Feature event failed", item.name, error);
      }
    }
    return delivered;
  }
  function base({ name }) {
    return {
      feature: name,
      emit: (shop, topic, payload) => emit(name, shop, topic, payload),
      d,
      v,
      env,
      // The plan limit pause (features/plans): false while new alert signups
      // ("alerts") or new preorder offers ("orders") are paused for a shop.
      // Always true without the plans feature or with its flag off.
      withinPlan: (shop, kind) => !withinPlan || withinPlan(shop, kind),
      mail: {
        // options.kind ("placed", "cancelled", ...) marks a buyer message
        // that a shop on Klaviyo delivery hands to Klaviyo instead.
        // message.replyTo (one address) is for mail to the merchant or the
        // operator only. A buyer message keeps the shop's own reply address.
        send: (shop, message, options) => {
          if (options?.kind && message?.replyTo !== undefined)
            throw new FeatureError("reply_to_not_allowed", 400);
          return sendMail(
            d,
            env,
            shop,
            name,
            message,
            (options?.kind && channel?.(shop, options.kind)) || deliver,
          );
        },
      },
      token: {
        sign: (parts) => signLink(env, name, parts),
        verify: (parts, signature) => verifyLink(env, name, parts, signature),
      },
      fail(code, status = 400) {
        throw new FeatureError(code, status);
      },
      serial,
      allowUnits,
      cancellationAuthority,
      accepted,
      permitted,
      offline: async (shop) => graphql(shop, await access(shop)),
    };
  }
  // Actions, ticks, erasure and load already hold the shop's lock. Taking it
  // again would wait on itself, so those contexts run the callback directly.
  function forShop(item, shop, locked = true) {
    const ctx = base(item);
    return {
      ...ctx,
      shop,
      now: Date.now(),
      offline: (target = shop) => ctx.offline(target),
      serial: locked
        ? async (target, fn) => {
            if (target !== shop) throw Error("Lock belongs to another shop");
            return fn();
          }
        : serial,
    };
  }
  function adminContext(
    item,
    { req, res, shop, staff, claims, token, contract },
  ) {
    const g = graphql(shop, staff.token);
    let offline, billing;
    const { token: _, ...roles } = staff;
    return {
      ...forShop(item, shop),
      body: req.body,
      res,
      staff: roles,
      subject: String(claims.sub),
      expires: claims.exp * 1000,
      revision: contract?.revision,
      g,
      offline: () =>
        (offline ??= access(shop, token).then((key) => graphql(shop, key))),
      entitlement: () => (billing ??= entitlement(env, shop, g)),
    };
  }

  return {
    enabled: enabled.map(({ name }) => name),
    panels: enabled.filter(({ panel }) => panel).map(({ panel }) => panel),
    action: (name) =>
      typeof name === "string" && actions.has(name)
        ? actions.get(name)
        : undefined,
    topics: (topic) => topics.get(topic) ?? [],
    // For the built-in code in server.js, alerts.js and delays.js.
    emit: (shop, topic, payload) => emit(null, shop, topic, payload),

    // Call only after the session, staff, lock and agreement checks.
    async runAction(entry, request) {
      const { res, staff } = request;
      res.set("Cache-Control", "private, no-store");
      if (
        (entry.owner && !staff.owner) ||
        (entry.canEdit !== false && !staff.canEdit) ||
        (entry.canReport && !staff.canReport)
      )
        return res.status(403).json({ error: "staff_access" });
      try {
        const ctx = adminContext(entry.feature, request);
        // Plan tiers (features/plans/gates.js). Checked only where a merchant
        // switches a capability on, and only with FEATURE_PLANS=1. 409, not
        // 403: a 403 would end the dashboard session.
        const refusal = planGate
          ? await planGate(entry.feature.name, request.req.body, ctx)
          : null;
        if (refusal)
          return res.status(409).json({ error: "plan_required", ...refusal });
        const result = await entry.handler(ctx);
        if (res.headersSent) return;
        if (result === undefined) return res.sendStatus(204);
        return res.json(result);
      } catch (error) {
        if (error instanceof FeatureError && !res.headersSent)
          return res.status(error.status).json({ error: error.message });
        throw error;
      }
    },

    // The "load" response. A failing feature cannot break the dashboard.
    async load(request) {
      const view = {};
      for (const item of enabled) {
        view[item.name] = true;
        if (!item.feature.load) continue;
        try {
          const extra = await item.feature.load(adminContext(item, request));
          if (plain(extra)) view[item.name] = extra;
        } catch (error) {
          report("Feature load failed", item.name, error);
          view[item.name] = { failed: true };
        }
      }
      return view;
    },

    mount(app) {
      for (const item of enabled) {
        const { feature, name } = item;
        if (feature.proxy) {
          const router = express.Router();
          feature.proxy(router, base(item));
          app.use("/proxy/f/" + name, router);
        }
        if (feature.routes) {
          const router = express.Router();
          feature.routes(router, base(item));
          app.use("/f/" + name, router);
        }
      }
    },

    // Call only after the signature and shop checks. Returns false when a
    // handler failed, so the caller can ask Shopify to deliver again.
    async webhook(handlers, shop, payload, meta) {
      let ok = true;
      for (const { handler, item } of handlers) {
        try {
          await handler(forShop(item, shop, false), payload, meta);
        } catch (error) {
          ok = false;
          report("Feature webhook failed", item.name, error);
        }
      }
      return ok;
    },

    hasErasers: erasers.length > 0,
    async eraseShop(shop) {
      let ok = true;
      for (const item of erasers) {
        if (!item.feature.erase.shop) continue;
        try {
          await item.feature.erase.shop(forShop(item, shop));
        } catch (error) {
          ok = false;
          report("Feature erasure failed", item.name, error);
        }
      }
      return ok;
    },
    async eraseCustomer(shop, payload) {
      let ok = true;
      const orders = [
        ...new Set((payload?.orders_to_redact ?? []).map(String)),
      ].filter((id) => /^\d+$/.test(id));
      for (const item of erasers) {
        const { customer, order } = item.feature.erase;
        try {
          const ctx = forShop(item, shop);
          if (customer) await customer(ctx, payload);
          if (order) for (const id of orders) await order(ctx, id);
        } catch (error) {
          ok = false;
          report("Feature erasure failed", item.name, error);
        }
      }
      return ok;
    },

    // Time-based retention, inside the worker's lock. The worker calls this
    // beside the built-in purge: for every shop, before the agreement check
    // and without Shopify. It covers every loaded feature, flag on or off.
    // ok is false when any step failed. The others still run. more asks for
    // another pass soon because a bounded delete left rows behind.
    async expire(shop) {
      let ok = true;
      let more = false;
      if (!loaded.length) return { ok, more };
      try {
        more = cleanKit(d, shop);
      } catch (error) {
        ok = false;
        report("Feature retention failed", "kit", error);
      }
      for (const item of expirers) {
        try {
          if ((await item.feature.expire(forShop(item, shop))) === true)
            more = true;
        } catch (error) {
          ok = false;
          report("Feature retention failed", item.name, error);
        }
      }
      return { ok, more };
    },

    // One pass per shop inside the worker's lock. Returns false when any
    // feature failed. The others still run.
    // With ungatedOnly (a shop that has not accepted the current merchant
    // agreement) only features that declare `ungated: true` run, so a
    // buyer's cancellation is still completed and confirmed.
    // With existingOrdersOnly (such a shop that holds a qualifying earlier
    // grant) the three features that service orders already placed run, and
    // each is told so.
    async tick(
      shop,
      g,
      { ungatedOnly = false, existingOrdersOnly = false } = {},
    ) {
      let ok = true;
      for (const item of enabled) {
        if (
          existingOrdersOnly &&
          !["cancellation", "order-mail", "deposits"].includes(item.name)
        )
          continue;
        if (!item.feature.tick) continue;
        if (ungatedOnly && item.feature.ungated !== true) continue;
        try {
          await item.feature.tick({
            ...forShop(item, shop),
            g,
            existingOrdersOnly,
          });
        } catch (error) {
          ok = false;
          report("Feature tick failed", item.name, error);
        }
      }
      return ok;
    },
  };
}
