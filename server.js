import {
  authorizedRemoval,
  withdrawalPage,
  withdrawalStyle,
} from "./alert-link.js";
import {
  createHash as removalHash,
  createHmac,
  timingSafeEqual,
} from "node:crypto";
import { brotliCompressSync, constants, gzipSync } from "node:zlib";
import { orderTags, tagSettings } from "./order-tags.js";
import { paidTags } from "./tag-inbox.js";
import { launchAction, runLaunches, scheduled } from "./launches.js";
import { stockRules, observeStock } from "./stock-rules.js";
import { targetDrafts } from "./targeting.js";
import { inbound } from "./inbound.js";
import { workspace } from "./workspace-tools.js";
import { registerPlacementRelay } from "./placement-relay.js";
import { signingGate } from "./agreement.js";
import { delays } from "./delays.js";
import {
  designPreviewOnly,
  mailAdmin,
  mailView,
  mailWebhookReady,
  registerMailHooks,
  waitlistEnabled,
  withdraw,
} from "./mail.js";
import {
  collectionBadges,
  publicPlans,
  assertOfferFields,
  discardReview,
  batchDrafts,
  scheduleEnd,
  operations,
  CampaignError,
  catalogInfo,
  channelWindows,
  manageDraft,
  draftHistory,
  saveDraft,
  saveFamilyDraft,
  verifyPlacement,
  guardOffer,
  requireStandaloneProduct,
  checkProductStructure,
  finishOffer,
  reconcileKnownOffers,
} from "./campaigns.js";
import { report, orderReport, freePlanUsage } from "./reports.js";
import {
  ensureInventory,
  inventoryReconciler,
  inventorySignal,
  locationReport,
} from "./inventory.js";
import { entitlement } from "./billing.js";
import { planGate } from "./features/plans/meter.js";
import { tierGate } from "./features/plans/gates.js";
import { klaviyoChannel } from "./features/klaviyo/events.js";
import { clearanceState } from "./features/channels/index.js";
import {
  forgetTerms,
  pendingTerms,
  publishedWithTerms,
  recoveredWithTerms,
  rememberTerms,
  requestedTerms,
  termsRefusal,
} from "./features/_wiring/deposit-publish.js";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { readFileSync } from "node:fs";
import {
  client,
  domain,
  sessionManager,
  staffSession,
  graphql,
  sync,
  publish,
  protect,
  family,
  restoreSales,
  expirePlans,
  recoverPlan,
  updateShipDate,
  verifyExclusive,
  pause,
  fromStock,
} from "./shop.js";
import { vault, database, expireRecords } from "./db.js";
import { signupGate, storefrontCountry } from "./features/markets/gate.js";
import { featureMigrations, featureRuntime, loadFeatures } from "./registry.js";
import {
  notifications,
  alertStats,
  alertRecords,
  stopAlert,
} from "./alerts.js";

// The export is assembled locally. Bind its permission to the exact synced
// catalog, installation and owner. Never accept rows or an actor from a client.
function catalogExportProof(d, shop, actor, key) {
  const source = d.one(
    `select i.generation,h.attempted,h.completed
     from installations i join catalog_health h using(shop) join stores s using(shop)
     where i.shop=? and s.dirty=0 and h.state='ready'
     and not exists(select 1 from inventory_events e where e.shop=i.shop and e.processed is null)`,
    shop,
  );
  const now = Date.now();
  if (
    !source ||
    !Number.isSafeInteger(source.attempted) ||
    !Number.isSafeInteger(source.completed) ||
    source.attempted < 1 ||
    source.completed < source.attempted ||
    source.completed > now ||
    now - source.completed >= 600000
  )
    return;
  const mac = createHmac("sha256", key).update(
    JSON.stringify([
      "catalog-export-v1",
      shop,
      actor,
      source.generation,
      source.attempted,
      source.completed,
    ]),
  );
  for (const row of d.all(
    `select i.id,i.product_gid,i.title,i.stock,c.sku,c.price,c.currency
       from items i left join catalog_meta c using(shop,id)
      where i.shop=? and i.url is not null order by i.id`,
    shop,
  ))
    mac.update(JSON.stringify(row));
  return mac.digest("hex");
}

// Shopify sends numeric IDs in its signed webhooks. Preserve the original
// decimal digits rather than rounding to an adjacent shopper or order.
// Only invoke this after validating the original raw request bytes.
function webhookPayload(raw, topic) {
  try {
    const privacy =
      topic === "customers/data_request" || topic === "customers/redact";
    return JSON.parse(raw, (key, value, context) => {
      if (typeof value !== "number") return value;
      if (privacy || Math.abs(value) > Number.MAX_SAFE_INTEGER) {
        const digits = context?.source;
        if (typeof digits !== "string" || !/^\d+$/.test(digits)) throw Error();
        if (!Number.isSafeInteger(value)) return digits;
      }
      return value;
    });
  } catch {
    throw Object.assign(Error("Invalid webhook payload"), { status: 400 });
  }
}

// Every action the single admin endpoint handles itself. A feature action
// may not reuse one of these names.
const builtInActions = [
  "load",
  "catalogExport",
  "productStructure",
  "inventoryByLocation",
  "agreementStart",
  "agreementPDF",
  "alertRecords",
  "stopAlert",
  "deliveryStatus",
  "deliveryStart",
  "workspace",
  "requestedUnits",
  "launch",
  "stockRules",
  "inbound",
  "targetDrafts",
  "discardReview",
  "batchDrafts",
  "scheduleEnd",
  "draftHistory",
  "restoreDraft",
  "duplicateDraft",
  "deleteDraft",
  "saveDraft",
  "saveFamilyDraft",
  "verifyPlacement",
  "orders",
  "orderTags",
  "reviewSignups",
  "mail",
  "mailRetry",
  "mailTemplate",
  "mailPreview",
  "mailTest",
  "enroll",
  "sync",
  "publish",
  "changeDate",
  "protect",
  "restore",
  "pause",
];
const builtInTopics = [
  "app/uninstalled",
  "shop/redact",
  "customers/redact",
  "customers/data_request",
  "products/create",
  "products/update",
  "products/delete",
  "fulfillment_orders/rescheduled",
  "inventory_levels/update",
];
// Discovered once per process. See features/README.md.
const discovered = await loadFeatures(new URL("./features/", import.meta.url));

// options.features replaces the discovered set. It exists for tests, which
// pass the result of loadFeatures() on a fixture directory. No environment
// variable can change where features are loaded from.
export function build(env, createClient = client, options = {}) {
  env = { ...env, APP_URL: env.SHOPIFY_APP_URL || env.APP_URL };
  const loaded = options.features ?? discovered;
  if (env.NODE_ENV === "production" && !env.BETA_PLAN)
    throw Error("Configure the no-charge beta plan");
  if (
    env.NODE_ENV === "production" &&
    (!/^https:\/\/[^/]+$/.test(env.APP_URL) ||
      !env.RESEND_API_KEY ||
      !env.MAIL_FROM ||
      env.LOCAL_QA_INBOX === "1" ||
      !env.PARTNER_TOKEN ||
      !env.APP_HANDLE ||
      !/^\d+$/.test(env.PARTNER_ID) ||
      !/^\d+$/.test(env.APP_ID))
  )
    throw Error("Incomplete production configuration");
  // This release's merchant documents, dashboard guide, help page and theme
  // text all promise the buyer's own "Manage or cancel your preorder" link.
  // That link exists only with both features on, so production never runs
  // with the promise and without the link (docs/flags.md, section 0).
  if (
    env.NODE_ENV === "production" &&
    !(env.FEATURE_CANCELLATION === "1" && env.FEATURE_ORDER_MAIL === "1")
  )
    throw Error(
      "Buyer self-cancellation is required: set FEATURE_CANCELLATION=1 and FEATURE_ORDER_MAIL=1",
    );
  const staging = env.NODE_ENV === "staging";
  const permitted = (shop) => !staging || shop === "themelizard.myshopify.com";
  if (
    staging &&
    (env.LOCAL_QA_INBOX === "1" || !env.APP_URL.startsWith("https://"))
  )
    throw Error("Staging requires HTTPS and external QA delivery only");
  env.localInbox =
    env.LOCAL_QA_INBOX === "1" &&
    env.NODE_ENV !== "production" &&
    !env.RESEND_API_KEY &&
    env.SHOPIFY_API_KEY === "qa-client-placeholder";
  const app = express(),
    d = database(env.DB_PATH || "app.db", featureMigrations(loaded, env)),
    v = vault(Buffer.from(env.DATA_KEY, "base64"));
  // Behind the hosting proxy every request arrives from the proxy's address.
  // Trust exactly the configured number of proxies, so req.ip is the address
  // the last trusted proxy saw, and nothing a client writes into
  // X-Forwarded-For is believed. Never `true`: that would trust any chain.
  const hops = proxyHops(env);
  if (hops) app.set("trust proxy", hops);
  // The plan limit gate (features/plans). Only the plans feature's own
  // tables can answer, so a build without it never pauses anything.
  const planned = loaded.some(({ name }) => name === "plans");
  const withinPlan = (shop, kind) =>
    !planned || planGate(d, env, shop, kind).allowed;
  // Klaviyo delivery (features/klaviyo): for a shop that chose it, buyer
  // messages are handed to Klaviyo in place of the mail provider. Null for
  // every other shop, and always without that feature or its two switches.
  const klaviyo = loaded.some(({ name }) => name === "klaviyo");
  const channel = (shop, kind) =>
    klaviyo ? klaviyoChannel({ d, v, env }, shop, kind) : null;
  const updates = delays(d, v, env, undefined, undefined, { channel });
  const gate = signingGate(env, d, v);
  const deliveryTest = env.SIGNUDOC_MODE === "delivery-test" ? gate : null;
  const signing = deliveryTest ? null : gate;
  const api = createClient(env),
    access = sessionManager(api, d, v),
    alerts = notifications(d, v, env, undefined, { channel });
  // Timed launches and order tags bind every record to the merchant terms
  // that were current when it was made, so a new revision invalidates them.
  // A deployment with no agreement gate has no revision. It binds to one
  // fixed marker instead, and adding a gate later invalidates those records
  // the same way a new revision does. Production always has a gate
  // (signingGate throws without one). The delivery rehearsal never runs them.
  const ungated = deliveryTest ? undefined : "no-agreement-gate";
  const termsOf = (contract) => (signing ? contract?.revision : ungated);
  const paidOrderTags = paidTags(
    d,
    v,
    env,
    signing ??
      (ungated
        ? { accepted: () => true, forShop: () => ({ revision: ungated }) }
        : null),
  );
  // Requested units. REQUESTED_UNITS=1 makes the option available to every
  // shop, and the server then accepts a quantity only for a shop whose owner
  // switched it on in the dashboard (the "requestedUnits" action). The theme
  // block setting only shows or hides the field, so without this switch a
  // hand-made request could inflate the demand figure of a store that never
  // asked for it. REQUESTED_UNITS_SHOP names one shop the operator switched
  // on directly, as before.
  const unitsOn = (shop) =>
    Boolean(d.one("select 1 from requested_units_shops where shop=?", shop));
  const allowUnits = (shop) =>
    Boolean(shop) &&
    (env.REQUESTED_UNITS_SHOP === shop ||
      (env.REQUESTED_UNITS === "1" && unitsOn(shop)));
  const mailFor = (shop) =>
    Boolean(
      (env.localInbox && shop === "themelizard.myshopify.com") ||
      (env.RESEND_API_KEY &&
        env.MAIL_FROM &&
        (env.NODE_ENV === "production" ||
          z.email().safeParse(env.QA_INBOX).success)),
    );
  const locks = new Map();
  async function serial(shop, fn) {
    const job = (locks.get(shop) || Promise.resolve()).catch(() => {}).then(fn);
    locks.set(shop, job);
    try {
      return await job;
    } finally {
      if (locks.get(shop) === job) locks.delete(shop);
    }
  }
  const features = featureRuntime(loaded, {
    env,
    d,
    v,
    builtInActions,
    graphql,
    access,
    entitlement,
    serial,
    accepted: (shop) => !signing || Boolean(signing.accepted(shop)),
    permitted,
    deliver: options.deliver,
    channel,
    withinPlan,
    allowUnits,
    // Per-order record of the agreement an order was placed under. Order
    // confirmations and the existing-orders worker pass use it. It closes
    // the buyer's cancel routes and the cancellation worker only with
    // CANCELLATION_REQUIRE_GRANT=1 (features/cancellation/engine.js): by
    // default buyers cancel whatever the shop's agreement state (owner
    // decision, App Store requirement 5.4.8, docs/review-notes.md G6).
    cancellationAuthority:
      env.FEATURE_CANCELLATION === "1"
        ? signing?.cancellationAuthority
        : undefined,
    // Tier gates apply only with the plans feature present and switched on.
    planGate:
      planned && env.FEATURE_PLANS === "1"
        ? (feature, body, ctx) => tierGate(feature, body, ctx)
        : null,
  });

  // Deposits (features/deposits): a publish sent with deposit terms stores
  // them until its outcome is recorded, so a lost response is reconciled with
  // the terms it was sent with. Without stored terms this is recoverPlan.
  const pendingWrite = (shop, id) =>
    d.one("select 1 from pending_plans where shop=? and id=?", shop, id);
  const recoverPending = async (shop, g, pending) => {
    const stored = pendingTerms(d, shop, pending.id);
    const done = await recoverPlan(d, shop, g, pending, stored);
    if (stored) {
      if (done) recoveredWithTerms(d, shop, pending.id, stored.terms);
      else if (!pendingWrite(shop, pending.id))
        forgetTerms(d, shop, pending.id);
    }
    return done;
  };

  const template = readFileSync(
    new URL("./admin.html", import.meta.url),
    "utf8",
  ).replace("<!-- OPERATIONS -->", () =>
    [
      "reports-admin.html",
      "tag-admin.html",
      "campaign-admin.html",
      "workspace-admin.html",
      "targeting-admin.html",
      "launch-admin.html",
      "stock-admin.html",
      "inbound-admin.html",
      "mail-admin.html",
      "help-admin.html",
      "diagnostics-admin.html",
      "document-admin.html",
      "migration-admin.html",
    ]
      .map((name) => readFileSync(new URL(name, import.meta.url), "utf8"))
      .concat(features.panels)
      .join("\n"),
  );
  // Cache only the public, immutable shell. Shop and user data belong in
  // the per-request frame policy and authenticated JSON responses.
  const identity = Buffer.from(
    template.replace("API_KEY", () => env.SHOPIFY_API_KEY),
  );
  const shell = {
    identity,
    gzip: gzipSync(identity, { level: 5 }),
    br: brotliCompressSync(identity, {
      params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
    }),
  };
  app.disable("x-powered-by");
  app.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    next();
  });
  let heartbeat = Date.now();
  let consecutiveFailures = 0;
  app.get("/health", (_, res) => {
    try {
      const overdue = d.one(
        "select 1 from inventory_events where processed is null and received<? limit 1",
        Date.now() - 300000,
      );
      const cutoff = Date.now() - 300000;
      const latePlan = d.one(
        `select 1 from items i left join end_schedule e
          on i.shop=e.shop and i.id=e.id and i.plan=e.plan
          where i.plan is not null and (i.eta||'T12:00:00.000Z'<=? or e.ends<=?) limit 1`,
        new Date(cutoff).toISOString(),
        cutoff,
      );
      const uncertain = d.one(
        "select 1 from pending_plans where created<? limit 1",
        cutoff,
      );
      if (
        !overdue &&
        !latePlan &&
        !uncertain &&
        consecutiveFailures < 3 &&
        Date.now() - heartbeat < 180000
      )
        return res.json({ ok: 1 });
    } catch {}
    return res.status(503).json({ ok: 0 });
  });
  app.get("/", (req, res) => {
    const shop = z.string().regex(domain).safeParse(req.query.shop);
    if (!shop.success || !permitted(shop.data))
      return res.status(400).send("Open this app in Shopify admin.");
    res.set(
      "Content-Security-Policy",
      "frame-ancestors https://admin.shopify.com https://" +
        shop.data +
        "; object-src 'none'; base-uri 'none'",
    );
    res.vary("Accept-Encoding");
    const encoding = req.acceptsEncodings("br", "gzip", "identity");
    if (!encoding) return res.status(406).end();
    if (encoding !== "identity") res.set("Content-Encoding", encoding);
    res.type("html").send(shell[encoding]);
  });
  app.post(
    ["/hooks", "/hooks/inventory"],
    express.text({ type: "*/*", limit: "5mb" }),
    async (req, res) => {
      const result = await api.webhooks.validate({
        rawBody: req.body,
        rawRequest: req,
        rawResponse: res,
      });
      const shop = req.get("X-Shopify-Shop-Domain");
      if (!result.valid || !domain.test(shop) || !permitted(shop))
        return res.sendStatus(401);
      const topic = req.get("X-Shopify-Topic");
      // Feature handlers run after the built-in handling of the same event.
      // A failed handler answers 500 so that Shopify delivers it again.
      const extra = req.path === "/hooks" ? features.topics(topic) : [];
      let erased = true;
      const finish = async (payload) => {
        const handled =
          !extra.length ||
          (await features.webhook(
            extra,
            shop,
            payload ?? webhookPayload(req.body, topic),
            {
              topic,
              eventId: req.get("X-Shopify-Event-Id"),
              webhookId: req.get("X-Shopify-Webhook-Id"),
              triggeredAt: req.get("X-Shopify-Triggered-At"),
            },
          ));
        return res.sendStatus(handled && erased ? 200 : 500);
      };
      if (
        topic === "orders/paid" &&
        env.ORDER_TAGS === "1" &&
        req.path === "/hooks"
      ) {
        const payload = webhookPayload(req.body, topic);
        paidOrderTags.accept(
          shop,
          payload.admin_graphql_api_id,
          req.get("X-Shopify-Triggered-At"),
        );
        return finish(payload);
      }
      if (!builtInTopics.includes(topic)) {
        if (!extra.length) return res.sendStatus(400);
        console.info("Verified webhook", topic);
        return finish();
      }
      console.info("Verified webhook", topic);
      if (
        req.path === "/hooks/inventory" &&
        topic !== "inventory_levels/update"
      )
        return res.sendStatus(400);
      if (topic === "fulfillment_orders/rescheduled") {
        const payload = webhookPayload(req.body, topic);
        updates.enqueue(
          shop,
          payload,
          req.get("X-Shopify-Event-Id") || req.get("X-Shopify-Webhook-Id"),
        );
        return finish(payload);
      }
      const run = () =>
        alerts.hook(
          shop,
          topic,
          webhookPayload(req.body, topic),
          req.get("X-Shopify-Event-Id") || req.get("X-Shopify-Webhook-Id"),
          req.path,
        );
      if (["app/uninstalled", "shop/redact"].includes(topic))
        await serial(shop, async () => {
          if (topic === "app/uninstalled") {
            const active = d.one(
              "select installed from installations where shop=?",
              shop,
            );
            const triggered = Date.parse(req.get("X-Shopify-Triggered-At"));
            if (
              active?.installed &&
              Number.isFinite(triggered) &&
              triggered < active.installed
            )
              return;
          }
          run();
          if (
            d.one(
              "SELECT 1 FROM sqlite_master WHERE type='table' AND name='agreements'",
            )
          )
            d.run("DELETE FROM agreements WHERE shop=?", shop);
          erased = await features.eraseShop(shop);
        });
      else {
        run();
        if (topic === "customers/redact" && features.hasErasers)
          erased = await serial(shop, () =>
            features.eraseCustomer(shop, webhookPayload(req.body, topic)),
          );
      }
      await finish();
    },
  );
  registerMailHooks(app, d, env);
  // The raw bytes are kept for feature routes that verify a signature over
  // the body as it was sent (features/flow, Shopify Flow requests).
  app.use(
    express.json({
      limit: "4kb",
      verify: (req, _res, buffer) => {
        req.rawBody = buffer;
      },
    }),
  );
  registerPlacementRelay(app, env);
  // Admin action sandboxes use bearer tokens and may have an opaque origin.
  app.all("/admin/plans", (req, res, next) => {
    res.set({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
    });
    if (req.method === "OPTIONS") return res.sendStatus(204);
    next();
  });
  app.post(["/admin", "/admin/plans"], async (req, res) => {
    const scoped = req.path.toLowerCase().replace(/\/$/, "") === "/admin/plans";
    const context = scoped ? planContext(req.body) : null;
    if (scoped && !context) return res.sendStatus(400);
    const token = req.get("Authorization")?.match(/^Bearer (.+)$/)?.[1];
    const claims =
      token && (await api.session.decodeSessionToken(token).catch(() => null));
    const shop = claims?.dest?.split("https://")[1];
    if (
      !permitted(shop) ||
      !domain.test(shop) ||
      claims.dest !== "https://" + shop ||
      claims.iss !== claims.dest + "/admin" ||
      !Number.isSafeInteger(claims.exp) ||
      claims.exp * 1000 <= Date.now() ||
      claims.aud !== env.SHOPIFY_API_KEY ||
      !claims.sub
    )
      return res.sendStatus(401);
    if (!context && req.body?.action === "changeDate")
      return res.sendStatus(400);
    // A feature action is validated by its own handler. It never reaches
    // the built-in branches below and never runs on the scoped endpoint.
    const featureAction = scoped
      ? undefined
      : features.action(req.body?.action);
    const { action, id, date } = featureAction
      ? { action: req.body.action }
      : z
          .object({
            action: z.enum(builtInActions),
            id: z.string().regex(/^\d+$/).optional(),
            date: z.iso.date().optional(),
          })
          .parse(req.body);
    // Without its switch this action does not exist: answer as for any
    // unknown action, before any session work.
    if (action === "requestedUnits" && env.REQUESTED_UNITS !== "1")
      return res.sendStatus(400);
    await serial(shop, async () => {
      if (claims.exp * 1000 <= Date.now()) return res.sendStatus(401);
      const staff = await staffSession(api, shop, token, claims.sub);
      if (!staff) return res.status(403).json({ error: "staff_access" });
      const contract = gate?.forShop(shop);
      if (action === "deliveryStatus" || action === "deliveryStart") {
        if (!deliveryTest || !staff.owner)
          return res.status(403).json({ error: "staff_access" });
        try {
          const { agreement } = await contract.handle(
            shop,
            staff,
            action === "deliveryStart" ? "agreementStart" : "load",
            req.body,
          );
          return res.json({ delivery: agreement });
        } catch {
          return res.status(503).json({ error: "delivery_failed" });
        }
      }
      if (signing && !contract)
        return res.status(503).json({ error: "agreement_unavailable" });
      if (action === "agreementPDF") {
        if (
          !staff.owner ||
          !contract?.pdf ||
          req.body.revision !== contract.revision
        )
          return res.status(403).json({ error: "staff_access" });
        res.set(
          "Content-Disposition",
          'attachment; filename="PreStockIt-agreement.pdf"',
        );
        return res.type("application/pdf").send(contract.pdf);
      }
      if (action === "alertRecords" || action === "stopAlert") {
        res.set("Cache-Control", "private, no-store");
        const allowed = Boolean(
          !context && staff.owner && (!signing || signing.accepted(shop)),
        );
        const stop = action === "stopAlert";
        v.audit(
          shop,
          stop ? "alert_stop" : "alert_records",
          claims.sub,
          allowed,
        );
        if (!allowed) return res.sendStatus(403);
        if (stop) {
          if (!stopAlert(d, env.DATA_KEY, shop, claims.sub, req.body))
            return res.status(409).json({ error: "request_changed" });
          return res.json({ removed: true });
        }
        return res.json(
          alertRecords(d, v, env.DATA_KEY, shop, claims.sub, req.body),
        );
      }
      const signingAction = action === "agreementStart";
      if (signingAction && !signing) return res.sendStatus(409);
      if (signing && (signingAction || !signing.accepted(shop))) {
        if (signingAction && !staff.owner)
          return res.status(403).json({ error: "staff_access" });
        if (!signingAction && action !== "load")
          return res.status(403).json({ error: "agreement_required" });
        try {
          // The first authorized electronic acceptance must refer to the
          // installation that will serve its orders, even when token
          // exchange crosses a second boundary or has to be retried.
          if (
            signingAction &&
            signing.cancellationAuthority &&
            req.body.authorized === true &&
            req.body.revision === contract.revision &&
            req.body.reviewedShop === shop &&
            !d.one("select 1 from installations where shop=?", shop)
          )
            await access(shop, token);
          const result = await contract.handle(shop, staff, action, req.body);
          if (result.agreement.state !== "completed") return res.json(result);
        } catch {
          return res.status(503).json({ error: "agreement_unavailable" });
        }
      }
      if (featureAction)
        return features.runAction(featureAction, {
          req,
          res,
          shop,
          staff,
          claims,
          token,
          contract,
        });
      if (
        [
          "reviewSignups",
          "mail",
          "mailRetry",
          "mailTemplate",
          "mailPreview",
          "mailTest",
          "enroll",
        ].includes(action)
      ) {
        if (
          context ||
          !staff.owner ||
          (!staff.canReport && req.body.kind === "delay")
        )
          return res.status(403).json({ error: "staff_access" });
        v.audit(shop, "mail_operations", claims.sub);
        return res.json(
          await mailAdmin(d, shop, req.body, env, staff.canReport, v),
        );
      }
      if (action === "inventoryByLocation") {
        res.set("Cache-Control", "private, no-store");
        if (context || env.DASHBOARD_TOOLS !== "1") return res.sendStatus(404);
        if (!staff.owner || !staff.canEdit)
          return res.status(403).json({ error: "staff_access" });
        const result = await locationReport(
          d,
          shop,
          graphql(shop, staff.token),
          req.body,
          claims.exp * 1000,
        );
        if (claims.exp * 1000 <= Date.now() || result?.error === "expired")
          return res.sendStatus(401);
        if (result?.error)
          return res
            .status(result.error === "catalog_changed" ? 409 : 503)
            .json(result);
        return res.json(result);
      }
      if (action === "productStructure") {
        res.set("Cache-Control", "private, no-store");
        if (context || env.DASHBOARD_TOOLS !== "1") return res.sendStatus(404);
        if (!staff.owner || !staff.canEdit)
          return res.status(403).json({ error: "staff_access" });
        const result = await checkProductStructure(
          d,
          shop,
          graphql(shop, staff.token),
          req.body,
        );
        if (claims.exp * 1000 <= Date.now()) return res.sendStatus(401);
        return res.json(result);
      }
      if (action === "catalogExport") {
        res.set("Cache-Control", "private, no-store");
        if (context || env.CAMPAIGN_TOOLS !== "1") return res.sendStatus(404);
        const { proof } = z
          .strictObject({
            action: z.literal("catalogExport"),
            proof: z.string().regex(/^[0-9a-f]{64}$/),
          })
          .parse(req.body);
        if (!staff.owner || !staff.canEdit)
          return res.status(403).json({ error: "staff_access" });
        // This read must never fall through to offline credential creation,
        // catalog sync, purchase option recovery or order reporting.
        const plan = await entitlement(
          env,
          shop,
          graphql(shop, staff.token),
        ).catch(() => null);
        if (claims.exp * 1000 <= Date.now()) return res.sendStatus(401);
        if (!plan?.allowed || plan.ending)
          return res.status(403).json({ error: "billing_access" });
        const current = catalogExportProof(d, shop, claims.sub, env.DATA_KEY);
        if (
          !current ||
          !timingSafeEqual(Buffer.from(proof), Buffer.from(current))
        )
          return res.status(409).json({ error: "catalog_changed" });
        if (claims.exp * 1000 <= Date.now()) return res.sendStatus(401);
        return res.json({ catalogExport: true, proof });
      }
      if (action === "orderTags") {
        if (context || env.ORDER_TAGS !== "1" || !termsOf(contract))
          return res.sendStatus(404);
        if (!staff.owner || !staff.canReport)
          return res.status(403).json({ error: "staff_access" });
        const reader = graphql(shop, staff.token);
        const manage = Boolean(staff.canEdit && staff.canTagOrders);
        const start = ["enable", "preview"].includes(req.body.mode);
        if (start) {
          if (!manage) return res.status(403).json({ error: "staff_access" });
          if (!(await entitlement(env, shop, reader)).allowed)
            return res.status(409).json({ error: "plan_required" });
        }
        v.audit(
          shop,
          "order_tag_" + (start ? "review" : "settings"),
          claims.sub,
        );
        const result = await orderTags(
          d,
          shop,
          reader,
          String(claims.sub),
          env,
          req.body,
          termsOf(contract),
        );
        const queue = d.one(
          "select count(payload) as waiting,count(*)-count(payload) as failed from order_tag_inbox where shop=?",
          shop,
        );
        return res.json({
          ...result,
          writeAccess: manage && result.writeAccess,
          queue,
        });
      }
      if (action === "inbound") {
        if (context || env.INBOUND_PLANNING !== "1") return res.sendStatus(404);
        if (!staff.owner || !staff.canEdit)
          return res.status(403).json({ error: "staff_access" });
        res.set("Cache-Control", "private, no-store");
        return res.json(inbound(d, shop, claims.sub, env.DATA_KEY, req.body));
      }
      if (action === "requestedUnits") {
        if (context) return res.sendStatus(400);
        const { enabled } = z
          .strictObject({
            action: z.literal("requestedUnits"),
            enabled: z.boolean(),
          })
          .parse(req.body);
        if (!staff.owner)
          return res.status(403).json({ error: "staff_access" });
        v.audit(shop, "requested_units", claims.sub);
        if (enabled)
          d.run(
            "insert or ignore into requested_units_shops(shop,changed) select shop,? from stores where shop=?",
            Date.now(),
            shop,
          );
        // Quantities already given stay with their requests.
        else d.run("delete from requested_units_shops where shop=?", shop);
        return res.json({ requestedUnits: { enabled: unitsOn(shop) } });
      }
      if (action === "workspace") {
        if (context || env.DASHBOARD_TOOLS !== "1") return res.sendStatus(404);
        return res.json(workspace(d, shop, claims.sub, env.DATA_KEY, req.body));
      }
      if (action === "orders") {
        if (context || !staff.canReport)
          return res.status(403).json({ error: "staff_access" });
        const reader = graphql(shop, staff.token);
        const { currentAppInstallation } = await reader(
          "query OrderScopes { currentAppInstallation { accessScopes { handle } } }",
          {},
        );
        const scopes = new Set(
          currentAppInstallation.accessScopes.map((s) => s.handle),
        );
        if (!scopes.has("read_orders") && !scopes.has("write_orders"))
          return res.status(403).json({ error: "staff_access" });
        v.audit(shop, "order_details", claims.sub);
        return res.json(
          await orderReport(
            d,
            shop,
            reader,
            {
              ...req.body.filters,
              now: Date.now(),
              actor: String(claims.sub),
              fulfillment:
                scopes.has("read_merchant_managed_fulfillment_orders") ||
                scopes.has("write_merchant_managed_fulfillment_orders"),
            },
            {
              waitlistReports: Boolean(staff.owner) && staff.canReport,
              demandPlanner:
                env.ENABLE_DEMAND_PLANNER === "1" && Boolean(staff.owner),
              exportReports:
                env.ENABLE_ORDER_EXPORTS === "1" &&
                Boolean(staff.owner) &&
                staff.canReport,
            },
          ),
        );
      }
      if (
        !staff.canEdit &&
        !["load", "sync", "agreementStart"].includes(action)
      )
        return res.status(403).json({ error: "staff_access" });
      // Deposit terms on the one-step publish (features/deposits). The key
      // is known only while that feature is on, and never on the scoped
      // endpoint. Everywhere else it stays an unsupported term.
      let offer = req.body,
        deposit = null;
      if (
        action === "publish" &&
        !context &&
        features.enabled.includes("deposits") &&
        Object.hasOwn(req.body, "terms")
      )
        ({ terms: deposit, offer } = requestedTerms(req.body));
      assertOfferFields(offer, action, Boolean(context));
      if (action === "launch") {
        if (
          context ||
          !staff.owner ||
          env.LAUNCH_SCHEDULER !== "1" ||
          !termsOf(contract)
        )
          return res.sendStatus(404);
        return res.json(
          await launchAction(
            d,
            shop,
            claims.sub,
            termsOf(contract),
            env,
            graphql(shop, staff.token),
            req.body,
          ),
        );
      }
      if (action === "stockRules") {
        if (context || env.INVENTORY_RULES !== "1") return res.sendStatus(404);
        return res.json(
          stockRules(d, shop, claims.sub, env.DATA_KEY, req.body, {
            owner: Boolean(staff.owner),
          }),
        );
      }
      if (action === "targetDrafts") {
        if (context || env.CAMPAIGN_TOOLS !== "1") return res.sendStatus(404);
        return res.json(
          await targetDrafts(
            d,
            shop,
            claims.sub,
            env.DATA_KEY,
            graphql(shop, staff.token),
            req.body,
          ),
        );
      }
      if (
        action === "batchDrafts" ||
        action === "scheduleEnd" ||
        action === "discardReview"
      ) {
        if (context || env.CAMPAIGN_TOOLS !== "1") return res.sendStatus(404);
        if (action === "discardReview")
          return res.json(
            discardReview(d, shop, claims.sub, env.DATA_KEY, req.body),
          );
        if (action === "scheduleEnd")
          return res.json(scheduleEnd(d, shop, req.body));
        return res.json(
          batchDrafts(d, shop, claims.sub, req.body, env.DATA_KEY),
        );
      }
      if (action === "draftHistory" || action === "restoreDraft") {
        if (context || env.CAMPAIGN_TOOLS !== "1") return res.sendStatus(404);
        res.set("Cache-Control", "private, no-store");
        return res.json(
          draftHistory(d, shop, claims.sub, env.DATA_KEY, req.body),
        );
      }
      if (action === "deleteDraft" || action === "duplicateDraft") {
        if (
          context ||
          (action === "duplicateDraft" && env.CAMPAIGN_TOOLS !== "1")
        )
          return res.sendStatus(404);
        return res.json(
          manageDraft(d, shop, claims.sub, env.DATA_KEY, req.body),
        );
      }
      if (action === "saveFamilyDraft")
        return res.json(saveFamilyDraft(d, shop, req.body));
      if (action === "saveDraft" || action === "verifyPlacement") {
        const item = d.one(
          "select * from items where shop=? and id=?",
          shop,
          id || "",
        );
        if (!item || (context && !inContext(context, item)))
          return res.sendStatus(404);
        if (action === "saveDraft")
          return res.json({ draft: saveDraft(d, shop, item, req.body) });
        const preview = z
          .string()
          .regex(/^[1-9][0-9]{0,19}$/)
          .optional()
          .parse(req.body.preview);
        return res.json({
          placement: await verifyPlacement(d, shop, item, env, preview),
          serverNow: Date.now(),
        });
      }
      const offline = await access(shop, token);
      if (action === "load" || signingAction)
        await ensureInventory(graphql(shop, offline), env.APP_URL);
      const g = graphql(shop, staff.token);
      const billing =
        !context && ["pause", "restore"].includes(action)
          ? null
          : await entitlement(env, shop, g).catch(() => ({
              allowed: false,
              mode: "Billing unavailable. New preorders are disabled.",
            }));
      if (billing && !staff.owner) delete billing.url;
      if (
        ["protect", "publish", "changeDate"].includes(action) &&
        !billing.allowed
      )
        return res.status(403).json({ error: "billing_access", billing });
      if (context || ["sync", "publish", "protect", "restore"].includes(action))
        await sync(d, shop, g);
      if (
        action === "sync" &&
        !context &&
        staff.canEdit &&
        billing?.allowed &&
        !billing.ending
      )
        await reconcileKnownOffers(d, shop, g);
      if (action === "sync" || action === "load" || signingAction) {
        for (const pending of d.all(
          "select * from pending_plans where shop=? limit 20",
          shop,
        ))
          await recoverPending(shop, g, pending);
      }
      if (
        ["publish", "protect", "restore", "pause", "changeDate"].includes(
          action,
        )
      ) {
        const item = d.one(
          "select * from items where shop=? and id=?",
          shop,
          id || "",
        );
        if (!item) return res.sendStatus(404);
        if (context && !inContext(context, item)) return res.sendStatus(404);
        if (
          ["pause", "changeDate"].includes(action) &&
          (!item.plan ||
            req.body.plan !== item.plan ||
            req.body.previous !== item.eta ||
            d.one(
              "select 1 from pending_plans where shop=? and id=?",
              shop,
              item.id,
            ))
        )
          return res.sendStatus(409);
        // Channels (features/channels): a product goes live only after its
        // channel check was run in the last 24 hours and its warnings were
        // confirmed. Reads the database only, before the offer guard and any
        // Shopify write. A check made while the offer is live never clears,
        // so this applies to a first publication only. 409 keeps the session.
        if (
          action === "publish" &&
          !item.plan &&
          features.enabled.includes("channels") &&
          !clearanceState(d, shop, item.id).ok
        )
          throw new CampaignError("channels_check_required", 409);
        // Deposit terms that cannot be sold are refused before the offer
        // guard and any Shopify write, with the reasons the deposits panel
        // already explains.
        if (deposit) {
          const refused = termsRefusal(
            d,
            env,
            shop,
            item,
            deposit.terms,
            date,
            { tiered: planned && env.FEATURE_PLANS === "1", billing },
          );
          if (refused) return res.status(409).json(refused);
        }
        const activation = action === "protect" || action === "publish";
        const execute =
          !activation ||
          (await guardOffer(d, shop, item, offer, env, fetch, async () => {
            await sync(d, shop, g);
            await requireStandaloneProduct(g, item.product_gid);
          }));
        if (execute) {
          // Bind the final read to the same sibling IDs and inventory policies
          // that passed the guarded second read. Never repeat the remote write.
          const before = activation ? family(d, shop, item) : null;
          if (action === "changeDate")
            await updateShipDate(d, shop, g, item, date);
          else if (action === "protect") {
            if (!(await protect(g, item, before)))
              throw new CampaignError("unowned_protection", 409);
            d.atomic(() => {
              for (const sibling of before)
                d.run(
                  "insert or ignore into protections values(?,?)",
                  shop,
                  sibling.id,
                );
            });
          } else if (action === "restore") {
            await restoreSales(d, shop, g, item);
            await sync(d, shop, g);
          } else if (action === "publish") {
            if (deposit) rememberTerms(d, shop, item.id, deposit.terms);
            try {
              await publish(d, shop, g, item, date, true, deposit);
            } catch (e) {
              // Kept while the write is uncertain, for the worker's recovery.
              if (deposit && !pendingWrite(shop, item.id))
                forgetTerms(d, shop, item.id);
              throw e;
            }
            if (deposit) publishedWithTerms(d, shop, item.id, deposit.terms);
            d.run(
              `UPDATE offer_changes SET plan=(SELECT plan FROM items WHERE shop=? AND id=?)
               WHERE shop=? AND id=? AND revision=? AND operation='publish' AND phase='pending'`,
              shop,
              item.id,
              shop,
              item.id,
              req.body.revision,
            );
          } else if (item.groupid) {
            await verifyExclusive(g, item);
            await pause(d, shop, g, item);
            await sync(d, shop, g);
          }
          if (activation) {
            try {
              await sync(d, shop, g);
            } catch {
              // Shopify accepted the write. Preserve its local ownership and
              // unresolved acknowledgment until a deliberate reconciliation.
              throw new CampaignError("repair_required", 409);
            }
            finishOffer(d, shop, item.id, offer, before);
          }
        }
      }
      if (context) {
        const col = context.kind === "Product" ? "product_gid" : "id";
        const value =
          context.kind === "Product" ? context.resource : context.number;
        const variants = d.all(
          `SELECT id,title,stock,policy,planonly,plan,groupid,eta,variant_count,has_group,
          exists(select 1 from protections p where p.shop=i.shop and p.id=i.id) owned,
          exists(select 1 from pending_plans p where p.shop=i.shop and p.id=i.id) pending
          FROM items i WHERE shop=? AND ${col}=? AND url IS NOT NULL ORDER BY title,id`,
          shop,
          value,
        );
        const canRestore =
          variants.length > 0 &&
          !d.one(
            "select 1 from items i where i.shop=? and i.product_gid=(select product_gid from items where shop=? and id=?) and i.url is not null and (i.plan is not null or i.policy!='DENY' or i.has_group is not 0 or exists(select 1 from pending_plans p where p.shop=i.shop and p.id=i.id))",
            shop,
            shop,
            variants[0].id,
          );
        return res.json({
          canRestore,
          variants: catalogInfo(d, shop, variants),
          canEdit: staff.canEdit,
          allowed: billing?.allowed === true,
        });
      }
      const { currentAppInstallation } = await g(
        "query Access { currentAppInstallation { accessScopes { handle } } }",
        {},
      );
      const ordersEnabled =
        staff.canReport &&
        currentAppInstallation.accessScopes.some((scope) =>
          ["read_orders", "write_orders"].includes(scope.handle),
        );
      if (ordersEnabled) v.audit(shop, "order_reporting", claims.sub);
      const totals =
        ordersEnabled && (await report(d, shop, g).catch(() => null));
      res.json({
        shop,
        features: features.enabled.length
          ? await features.load({
              req,
              res,
              shop,
              staff,
              claims,
              token,
              contract,
            })
          : undefined,
        canEdit: staff.canEdit,
        acceptance: signing?.receipt?.(shop),
        canManagePlan: Boolean(staff.owner),
        canViewAlerts: Boolean(staff.owner),
        canExportRegistrations: Boolean(
          staff.owner &&
          staff.canReport &&
          ordersEnabled &&
          env.ENABLE_ORDER_EXPORTS === "1",
        ),
        channelWindows:
          staff.canEdit &&
          (["staging", "production"].includes(env.NODE_ENV) ||
            env.PILOT_CHANNEL_REVIEWS !== undefined)
            ? channelWindows(d, shop, env)
            : undefined,
        orderTags:
          env.ORDER_TAGS === "1" &&
          termsOf(contract) &&
          staff.owner &&
          staff.canReport &&
          (tagSettings(d, shop, env).enabled ||
            (staff.canEdit &&
              staff.canTagOrders &&
              billing?.allowed &&
              currentAppInstallation.accessScopes.some(
                (scope) => scope.handle === "write_orders",
              )))
            ? { testsOnly: env.NODE_ENV !== "production" }
            : undefined,
        // Product permissions do not prove access to Shopify's theme editor.
        themeEditorAccess: staff.owner ? "owner" : "unverified",
        deliveryTest: Boolean(deliveryTest && staff.owner),
        mail: mailFor(shop),
        requestedUnits:
          env.REQUESTED_UNITS === "1" && staff.owner
            ? { enabled: unitsOn(shop) }
            : undefined,
        localInbox: env.localInbox,
        billing,
        ordersEnabled: Boolean(totals),
        planUsage: freePlanUsage(d, shop, {
          owner: staff.owner,
          ordersEnabled,
          billing,
          plan: env.BETA_PLAN,
        }),
        reportFailed: ordersEnabled && !totals,
        theme:
          "https://admin.shopify.com/store/" +
          shop.split(".")[0] +
          "/themes/current/editor?template=product&addAppBlockId=" +
          env.SHOPIFY_API_KEY +
          "/preorder&target=mainSection",
        mailTemplates:
          !!staff.owner &&
          (env.MAIL_TEMPLATES === "1" || designPreviewOnly(env, shop)),
        mailDesignPreview: !!staff.owner && designPreviewOnly(env, shop),
        webhookConfigured: !!staff.owner && mailWebhookReady(env),
        inventorySignal:
          staff.owner && env.DASHBOARD_TOOLS === "1"
            ? inventorySignal(d, shop)
            : undefined,
        preferences:
          env.DASHBOARD_TOOLS === "1"
            ? workspace(d, shop, claims.sub, env.DATA_KEY)
            : undefined,
        launches:
          staff.owner &&
          staff.canEdit &&
          env.LAUNCH_SCHEDULER === "1" &&
          termsOf(contract)
            ? scheduled(d, shop)
            : undefined,
        inboundPlanning: Boolean(
          staff.owner && staff.canEdit && env.INBOUND_PLANNING === "1",
        ),
        stockRules: staff.canEdit && env.INVENTORY_RULES === "1",
        campaignTools: staff.canEdit && env.CAMPAIGN_TOOLS === "1",
        catalogExportProof:
          staff.owner &&
          staff.canEdit &&
          env.CAMPAIGN_TOOLS === "1" &&
          billing?.allowed &&
          !billing.ending
            ? catalogExportProof(d, shop, claims.sub, env.DATA_KEY)
            : undefined,
        operations: operations(d, shop, Boolean(staff.owner), ordersEnabled),
        notifications: staff.owner
          ? mailView(d, shop, staff.canReport, v)
          : null,
        catalogHealth:
          d.one(
            "select attempted,completed,state from catalog_health where shop=?",
            shop,
          ) ?? null,
        items: catalogInfo(
          d,
          shop,
          d.all(
            "select id,title,stock,policy,planonly,variant_count,product_gid,has_group,plan,groupid,eta,url,exists(select 1 from protections r where r.shop=items.shop and r.id=items.id) owned,exists(select 1 from pending_plans p where p.shop=items.shop and p.id=items.id) pending from items where shop=? and (url is not null or plan is not null) order by title",
            shop,
          ),
          Boolean(staff.owner),
        ),
        stats: {
          ...(totals || {}),
          ...(staff.owner ? alertStats(d, shop) : {}),
        },
        serverNow: Date.now(),
      });
    });
  });
  app.use("/proxy", async (req, res, next) => {
    const valid = await api.utils
      .validateHmac(new URL(req.originalUrl, env.APP_URL).searchParams, {
        signator: "appProxy",
      })
      .catch(() => false);
    if (!valid || !domain.test(req.query.shop) || !permitted(req.query.shop))
      return res.sendStatus(401);
    // The market path of the same two routes (features/markets) is treated
    // like the built-in path: a buyer can always withdraw, and a shop that
    // has not accepted the agreement shows nothing. Only with that feature on.
    const market =
      features.enabled.includes("markets") &&
      /^\/f\/markets\/c\/[^/]+\/(withdraw|status)$/.exec(req.path);
    const route = market ? "/" + market[1] : req.path;
    if (route !== "/withdraw" && signing && !signing.accepted(req.query.shop))
      return route === "/status" ? res.json({}) : res.sendStatus(403);
    next();
  });
  // Feature routes: /proxy/f/<name>/ behind the checks above, /f/<name>/ public.
  features.mount(app);
  app.post(
    "/proxy/withdraw",
    rateLimit({
      windowMs: 60000,
      limit: 60,
      keyGenerator: (req) => req.query.shop,
    }),
    (req, res) => {
      withdraw(d, req.body.receipt, req.query.shop);
      res.sendStatus(202);
    },
  );
  app.post("/proxy/badges", (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(collectionBadges(d, req.query.shop, req.body));
  });
  // A line key, cart contents, prices and buyer identities stay in the theme.
  // Batch public variant state using the same family check as the product page.
  const cartInput = z.strictObject({
    version: z.literal(2),
    variants: z
      .array(z.string().regex(/^[1-9][0-9]{0,23}$/))
      .min(1)
      .max(50)
      .refine((ids) => new Set(ids).size === ids.length),
  });
  app.post("/proxy/cart", (req, res) => {
    res.set("Cache-Control", "no-store");
    const { variants } = cartInput.parse(req.body);
    const shop = req.query.shop;
    const serverNow = Date.now();
    const ready = d.one(
      `select 1 from catalog_health h join stores s using(shop)
       where shop=? and h.state='ready' and h.completed between ? and ?
       and s.dirty=0`,
      shop,
      serverNow - 600000,
      serverNow,
    );
    if (!ready) return res.sendStatus(503);
    const rows = d.all(
      `select i.id,i.product_gid,i.plan,i.planonly,i.url,i.stock,
       r.id is not null as owned,p.id is not null as pending,
       coalesce(a.enabled,1) as enabled
       from items i left join protections r using(shop,id)
       left join pending_plans p using(shop,id)
       left join alert_preferences a using(shop,id)
       where i.shop=? and i.id in (${variants.map(() => "?").join(",")})`,
      shop,
      ...variants,
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    const products = new Set(
      rows
        .filter((r) => r.plan && r.product_gid)
        .map((r) => r.product_gid.split("/").pop()),
    );
    // At a plan limit (FEATURE_PLANS) no NEW preorder is offered.
    const live = new Map(
      withinPlan(shop, "orders")
        ? publicPlans(d, shop, [...products], serverNow).map((r) => [r.id, r])
        : [],
    );
    const mail = mailFor(shop) && withinPlan(shop, "alerts");
    res.json({
      serverNow,
      variants: variants.map((id) => {
        const row = byId.get(id);
        const active = live.get(id);
        if (active)
          return {
            id,
            mode: "preorder",
            plan: row.plan,
            eta: active.eta,
            ...(active.ends ? { ends: active.ends } : {}),
          };
        if (row?.pending || row?.plan || row?.owned)
          return { id, mode: "blocked" };
        if (!row?.url || row.stock == null || row.planonly)
          return { id, mode: "unmanaged" };
        return {
          id,
          mode: row.stock <= 0 && mail && row.enabled ? "alert" : "native",
        };
      }),
    });
  });
  app.post("/proxy/status", (req, res) => {
    const item = d.one(
      "select product_gid,variant_count,has_group,plan,eta,stock,policy,planonly,(select ends from end_schedule e where e.shop=i.shop and e.id=i.id and e.plan=i.plan) ends from items i where shop=? and id=? and url is not null and not exists(select 1 from pending_plans p where p.shop=i.shop and p.id=i.id)",
      req.query.shop,
      z.string().regex(/^\d+$/).parse(req.body.id),
    );
    const v2 = req.body.version === 2;
    if (!item || item.stock == null) {
      const protectedItem =
        v2 &&
        d.one(
          "select 1 from items i where i.shop=? and i.id=? and (i.planonly=1 or i.plan is not null or exists(select 1 from pending_plans p where p.shop=i.shop and p.id=i.id))",
          req.query.shop,
          req.body.id,
        );
      return res.json(
        v2
          ? { mode: protectedItem ? "blocked" : "unmanaged", mail: false }
          : {},
      );
    }
    const managed =
      item.plan ||
      (item.planonly &&
        d.one(
          "select 1 from protections where shop=? and id=?",
          req.query.shop,
          req.body.id,
        ));
    // A live presale from stock (features/quantity-caps) holds stock by
    // design. publicPlans below decides. fromStock is false without the flag.
    if (
      item.stock > 0 &&
      !(item.plan && fromStock(d, req.query.shop, req.body.id))
    )
      return res.json(
        v2
          ? {
              mode: managed
                ? "blocked"
                : item.planonly
                  ? "unmanaged"
                  : "native",
              mail: false,
            }
          : {},
      );
    // At a plan limit (FEATURE_PLANS) no NEW alert signup is offered.
    const mail =
      mailFor(req.query.shop) &&
      waitlistEnabled(d, req.query.shop, req.body.id) &&
      withinPlan(req.query.shop, "alerts");
    // The pilot never advertises a paid option on mixed-stock products. This
    // also protects the old proxy contract. It is not a checkout quantity cap.
    const serverNow = Date.now();
    const active = Boolean(
      item.plan &&
      item.product_gid &&
      withinPlan(req.query.shop, "orders") &&
      publicPlans(
        d,
        req.query.shop,
        [item.product_gid.split("/").pop()],
        serverNow,
      ).some((line) => line.id === req.body.id),
    );
    res.json({
      ...(v2
        ? {
            mode: active
              ? "preorder"
              : managed
                ? "blocked"
                : item.planonly
                  ? "unmanaged"
                  : mail
                    ? "alert"
                    : "native",
          }
        : {}),
      mail,
      // Only with FEATURE_SIGNUP: the storefront then loads the signup
      // options. With the flag off the answer is what it always was.
      ...(mail && features.enabled.includes("signup") ? { signup: true } : {}),
      ...(v2 && mail && allowUnits(req.query.shop)
        ? { requestedUnits: true }
        : {}),
      ...(active ? { plan: item.plan, eta: item.eta } : {}),
      ...(active && v2 && item.ends ? { serverNow, ends: item.ends } : {}),
    });
  });
  app.post(
    "/proxy/subscribe",
    rateLimit({
      windowMs: 60000,
      limit: 60,
      keyGenerator: (req) => req.query.shop,
    }),
    (req, res) => {
      if (!mailFor(req.query.shop)) return res.sendStatus(503);
      const units = req.body?.requestedUnits;
      if (
        units !== undefined &&
        (req.body.version !== 2 ||
          !allowUnits(req.query.shop) ||
          !Number.isInteger(units) ||
          units < 1 ||
          units > 10)
      )
        return res.sendStatus(400);
      const { id, email } = z
        .object({ id: z.string().regex(/^\d+$/), email: z.string().max(254) })
        .parse(req.body);
      if (
        !d.one(
          "select 1 from items where shop=? and id=? and url is not null and stock<=0",
          req.query.shop,
          id,
        )
      )
        return res.sendStatus(409);
      if (env.localInbox && email !== "restock@example.test")
        return res.sendStatus(403);
      if (
        env.NODE_ENV !== "production" &&
        !env.localInbox &&
        email !== env.QA_INBOX
      )
        return res.sendStatus(403);
      if (!waitlistEnabled(d, req.query.shop, id)) return res.sendStatus(409);
      // At a plan limit (FEATURE_PLANS) no NEW signup is accepted. Signups
      // already stored and alerts already queued are not touched.
      if (!withinPlan(req.query.shop, "alerts")) return res.sendStatus(409);
      // Market signup rule (features/markets, FEATURE_MARKETS=1). The
      // country is the market path's, never the body's.
      if (!signupGate(d, env, req.query.shop, storefrontCountry(req)).ok)
        return res.sendStatus(409);
      const result = alerts.subscribePublic(
        req.query.shop,
        id,
        email,
        req.body.version === 2,
        req.body.locale,
        req.body.previousReceipt,
        units,
        // Set by the market path only (features/markets): a request held
        // for confirmation keeps its market. Never read from the body.
        req.marketSignup && { market: req.marketSignup },
      );
      if (result === false) return res.sendStatus(429);
      if (req.body.version === 2)
        return res.status(202).json({
          accepted: true,
          receipt: result.receipt,
          receiptCurrent: true,
          // Double opt-in (features/signup): nothing is stored as an alert
          // until the buyer opens the link in the confirmation email.
          ...(result.confirm === true ? { confirm: true } : {}),
        });
      res.sendStatus(202);
    },
  );
  const withdrawalDigest = removalHash("sha256")
    .update(withdrawalStyle)
    .digest("base64");
  const removePage = (req, res, next) => {
    res.set(
      "Content-Security-Policy",
      `default-src 'none'; style-src 'sha256-${withdrawalDigest}'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`,
    );
    res.set("X-Robots-Tag", "noindex, nofollow");
    next();
  };
  app.get("/forget/:code", removePage, (req, res) =>
    withdrawalPage(req, res, false, env),
  );
  app.post(
    "/forget/:code",
    removePage,
    rateLimit({
      windowMs: 60000,
      limit: 600,
      keyGenerator: () => "withdrawal",
    }),
    rateLimit({
      windowMs: 60000,
      limit: 60,
      keyGenerator: (req) =>
        removalHash("sha256").update(req.params.code).digest("hex"),
    }),
    (req, res) => {
      const code = authorizedRemoval(d, env, req.params.code);
      if (code) withdraw(d, code);
      withdrawalPage(req, res, true, env);
    },
  );
  app.use((e, req, res, next) => {
    if (e instanceof CampaignError)
      return res.status(e.status).json({ error: e.message });
    // The buyer's account extension (features/cancellation) calls from
    // another origin. Without this header a refused body reads as a network
    // failure there. The header grants nothing: those routes already answer
    // every origin, and authenticate by the session token in the request.
    if (
      features.enabled.includes("cancellation") &&
      req.path.startsWith("/f/cancellation/account/")
    )
      res.set("Access-Control-Allow-Origin", "*");
    if (e instanceof z.ZodError || e.status === 400) return res.sendStatus(400);
    // On a feature route a body over the parser's limit is the caller's
    // fault, not an upstream failure, and needs no log line. Built-in routes
    // keep their answer.
    if (
      (e.status === 413 || e.type === "entity.too.large") &&
      features.enabled.length &&
      /^\/(proxy\/)?f\//.test(req.path)
    )
      return res.sendStatus(413);
    console.error("Request failed", req.path.split("/")[1], e.name);
    res.sendStatus(502);
  });
  const reconcileInventory = inventoryReconciler(env.APP_URL);
  const retainedUntil = new Map();
  let running = false;
  async function work() {
    if (running) return;
    running = true;
    let failed = false;
    try {
      for (const { shop } of d.all("select shop from stores")) {
        if (!permitted(shop)) continue;
        try {
          await serial(shop, async () => {
            // Purge even when Shopify or the email provider is unavailable.
            const now = Date.now();
            if ((retainedUntil.get(shop) ?? 0) <= now) {
              const more = expireRecords(d, shop, now);
              // Feature tables follow the same schedule, for every shop and
              // every loaded feature, whatever the agreement or flag state.
              const kept = await features.expire(shop);
              if (!kept.ok) failed = true;
              retainedUntil.set(
                shop,
                more || kept.more || !kept.ok ? 0 : now + 3600000,
              );
            }
            // Reconcile uncertain writes even when nobody reopens admin. Never
            // send another mutation just because a previous response was lost.
            if (
              d.one("select 1 from pending_plans where shop=? limit 1", shop)
            ) {
              const check = graphql(shop, await access(shop));
              for (const pending of d.all(
                "select * from pending_plans where shop=? order by created limit 20",
                shop,
              )) {
                try {
                  await recoverPending(shop, check, pending);
                } catch {
                  failed = true;
                  console.error("Plan verification failed");
                }
              }
            }
            // Preserve the safety deadline for pre-existing plans on renewal.
            if (signing && !signing.accepted(shop)) {
              // Service only independently verified preorder obligations.
              // No new sales, launches, billing or other feature workers.
              const serving =
                env.FEATURE_CANCELLATION === "1" &&
                Boolean(signing.cancellationAuthority?.canServe(shop));
              if (serving) {
                const g = graphql(shop, await access(shop));
                if (
                  !(await features.tick(shop, g, { existingOrdersOnly: true }))
                )
                  failed = true;
              }
              if (
                d.one(
                  "select 1 from items where shop=? and plan is not null limit 1",
                  shop,
                )
              )
                await expirePlans(d, shop, graphql(shop, await access(shop)));
              await runLaunches(d, shop, null, env);
              // Buyer cancellation never waits for the merchant (5.4.8). A
              // shop served above has already had this pass.
              if (
                !serving &&
                !(await features.tick(shop, graphql(shop, await access(shop)), {
                  ungatedOnly: true,
                }))
              )
                failed = true;
              return;
            }
            const g = graphql(shop, await access(shop));
            await expirePlans(d, shop, g);
            await reconcileInventory(shop, g);
            await updates.tick(shop, g);
            await alerts.tick(shop, g);
            if (env.INVENTORY_RULES === "1") observeStock(d, shop);
            if (
              d.one(
                "select 1 from launches where shop=? and state in ('queued','checking') limit 1",
                shop,
              )
            ) {
              await runLaunches(
                d,
                shop,
                termsOf(signing?.forShop(shop)),
                env,
                g,
              );
            }
            await paidOrderTags.tick(shop, g);
            if (!(await features.tick(shop, g))) failed = true;
          });
        } catch (e) {
          failed = true;
          console.error("Worker failed", e.name);
        }
      }
      consecutiveFailures = failed ? consecutiveFailures + 1 : 0;
      heartbeat = Date.now();
    } finally {
      running = false;
    }
  }
  return { app, work, d };
}
if (import.meta.main) {
  if (
    process.env.NODE_ENV === "production" &&
    process.env.MERCHANT_ACCESS !== "enabled"
  )
    throw Error("Merchant access closed. Use the production gate.");
  const { app, work, d } = build(process.env);
  app.listen(process.env.PORT || 3000);
  setInterval(work, 30000);
  d.run("update stores set dirty=dirty+1");
  setInterval(() => d.run("update stores set dirty=dirty+1"), 300000);
  work();
}

// How many reverse proxies stand between the internet and this process.
// TRUST_PROXY_HOPS decides (0 to 3; 0 trusts none). Unset, a Railway
// deployment has its one edge proxy and every other environment has none,
// which is Express's default and what the app did before this setting.
// Anything else is a configuration error: guessing would either hide every
// caller behind one address or believe an address the caller invented.
export function proxyHops(env) {
  const set = env.TRUST_PROXY_HOPS;
  if (set === undefined || set === "")
    return env.RAILWAY_ENVIRONMENT_NAME || env.RAILWAY_ENVIRONMENT ? 1 : 0;
  if (!/^[0-3]$/.test(set)) throw Error("TRUST_PROXY_HOPS must be 0 to 3");
  return Number(set);
}
export function planContext(body) {
  const match =
    typeof body?.resource === "string" &&
    /^gid:\/\/shopify\/(Product|ProductVariant)\/([1-9][0-9]*)$/.exec(
      body.resource,
    );
  if (
    !match ||
    ![
      "sync",
      "saveDraft",
      "protect",
      "publish",
      "pause",
      "restore",
      "changeDate",
    ].includes(body.action)
  )
    return null;
  if (
    body.action !== "sync" &&
    (typeof body.id !== "string" || !/^[1-9]\d*$/.test(body.id))
  )
    return null;
  return { kind: match[1], number: match[2], resource: body.resource };
}
export function inContext(context, item) {
  return (
    !!item.url &&
    (context.kind === "Product"
      ? context.resource === item.product_gid
      : context.number === item.id)
  );
}
