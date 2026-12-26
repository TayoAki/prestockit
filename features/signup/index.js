// Signup quality (parity rows 54, 57, 59, 60, 97): double opt-in, marketing
// consent, subscriber first name, one-click rejoin and saving consenting
// signups as Shopify customers. Rules and storage are in core.js. The alert
// itself is still created only by subscribe() in alerts.js.
import { createHash } from "node:crypto";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { notifications, recipientDigest } from "../../alerts.js";
import { withdrawalStyle } from "../../alert-link.js";
import { waitlistEnabled } from "../../mail.js";
import { recordSignupMarket } from "../markets/index.js";
import {
  recordedCountry,
  rememberMarket,
  signupGate,
  storefrontCountry,
} from "../markets/gate.js";
import {
  confirmLifetime,
  confirmLink,
  consentRetention,
  consentText,
  eraseRecipient,
  expireSignup,
  flag,
  localeOf,
  migrateSignup,
  readConfirmLink,
  readRejoinLink,
  signupSettings,
  words,
} from "./core.js";

const day = 86400000;
const text = (max) =>
  z
    .string()
    .trim()
    .max(max)
    .regex(/^[^\x00-\x1f\x7f<>]*$/u);

// Admin: settings.
const saveInput = z.strictObject({
  action: z.literal("signupSave"),
  confirm: z.enum(["off", "eu", "all"]),
  consent: z.boolean(),
  askName: z.boolean(),
  rejoin: z.boolean(),
  saveCustomers: z.boolean(),
  consentText: z
    .strictObject({ en: text(300), fr: text(300), es: text(300) })
    .optional(),
});
function settingsView(d, shop) {
  const s = signupSettings(d, shop);
  return {
    confirm: s.confirm,
    consent: !!s.consent,
    askName: !!s.ask_name,
    rejoin: !!s.rejoin,
    saveCustomers: !!s.save_customers,
    consentText: {
      en: s.consent_en ?? "",
      fr: s.consent_fr ?? "",
      es: s.consent_es ?? "",
    },
    defaultConsentText: {
      en: words.en.consent,
      fr: words.fr.consent,
      es: words.es.consent,
    },
  };
}

// Storefront input. The shop comes from the signed proxy query only.
const configInput = z.strictObject({ locale: z.string().max(35).optional() });
const subscribeInput = z.strictObject({
  id: z.string().regex(/^\d{1,24}$/),
  email: z.string().max(254),
  version: z.literal(2),
  locale: z.string().max(35).optional(),
  previousReceipt: z.string().max(128).optional(),
  requestedUnits: z.int().min(1).max(10).optional(),
  name: z.string().max(120).optional(),
  consent: z.boolean().optional(),
  country: z.string().max(8).optional(),
});

// Shopify Admin API 2026-10, checked against the published reference:
// customerByIdentifier takes { emailAddress } (read_customers),
// Customer.defaultEmailAddress is a CustomerEmailAddress with marketingState
// and a nullable marketingUpdatedAt, customerCreate accepts email with
// emailMarketingConsent, and both mutations need write_customers and accept
// only SUBSCRIBED, UNSUBSCRIBED or PENDING with a marketingOptInLevel and a
// consentUpdatedAt that is not in the future. Not checked against a live
// store: see docs/verification/signup.md.
export const findCustomer = `query SignupCustomer($identifier:CustomerIdentifierInput!){customerByIdentifier(identifier:$identifier){id defaultEmailAddress{marketingState marketingUpdatedAt}}}`;
export const createCustomer = `mutation SignupCustomerCreate($input:CustomerInput!){customerCreate(input:$input){customer{id} userErrors{field message}}}`;
export const updateConsent = `mutation SignupConsentUpdate($input:CustomerEmailMarketingConsentUpdateInput!){customerEmailMarketingConsentUpdate(input:$input){customer{id} userErrors{field message}}}`;

function mailReady(env, shop) {
  return Boolean(
    (env.localInbox && shop === "themelizard.myshopify.com") ||
    (env.RESEND_API_KEY &&
      env.MAIL_FROM &&
      (env.NODE_ENV === "production" ||
        z.email().safeParse(env.QA_INBOX).success)),
  );
}

// One confirmation message per held request. The key is the request's
// random reference, so a retry maps to the same provider idempotency key.
// The text is built only from the stored row (the item title was frozen by
// holdSignup): ctx.mail.send refuses a retry whose payload differs.
async function sendConfirmation(ctx, shop, ref) {
  const row = ctx.d.one(
    "SELECT ref,details FROM signup_pending WHERE shop=? AND ref=?",
    shop,
    ref,
  );
  if (!row) return;
  ctx.v.audit(shop, "signup_confirmation");
  const { email, locale, name, title } = ctx.v.open(shop, row.details);
  const w = words[localeOf(locale)];
  const state = await ctx.mail.send(shop, {
    key: "confirm-" + row.ref,
    to: email,
    subject: w.subject,
    text:
      w.hello +
      (name ? " " + name : "") +
      ",\n\n" +
      w.ask +
      "\n" +
      (title ? title + "\n" : "") +
      "\n" +
      confirmLink(ctx.env, shop, row.ref) +
      "\n\n" +
      w.expires,
  });
  ctx.d.run(
    "UPDATE signup_pending SET mail=? WHERE shop=? AND ref=?",
    state,
    shop,
    row.ref,
  );
  return state;
}

// Save one consenting signup as a Shopify customer. Intent ('queued') was
// recorded with the alert. Read first, mark 'sending' before the single
// write, and settle an unknown outcome only by reading: never write twice.
// The caller's row may be stale (tick works from a snapshot, and a withdrawal
// can delete the intent while a request is awaited), so it is read again
// here and the write is sent only if the 'sending' update matched it.
async function syncCustomer(ctx, { recipient }) {
  const { d, v, shop, g } = ctx;
  const row = d.one(
    "SELECT recipient,state,payload,attempts FROM signup_customers WHERE shop=? AND recipient=? AND state IN('queued','sending')",
    shop,
    recipient,
  );
  if (!row) return;
  const settle = (state, customer = null) =>
    d.run(
      "UPDATE signup_customers SET state=?,customer=coalesce(?,customer),payload='',updated=? WHERE shop=? AND recipient=?",
      state,
      customer,
      Date.now(),
      shop,
      row.recipient,
    );
  const strike = () => {
    // A read that keeps failing (for example a missing scope) must end.
    if (row.attempts >= 9)
      return settle(row.state === "sending" ? "unconfirmed" : "failed");
    d.run(
      "UPDATE signup_customers SET attempts=attempts+1,updated=? WHERE shop=? AND recipient=?",
      Date.now(),
      shop,
      row.recipient,
    );
  };
  let payload;
  try {
    payload = v.open(shop, row.payload);
  } catch {
    return settle("failed");
  }
  let found;
  try {
    found = (
      await g(findCustomer, { identifier: { emailAddress: payload.email } })
    ).customerByIdentifier;
  } catch {
    return strike();
  }
  const address = found?.defaultEmailAddress;
  if (row.state === "sending") {
    // The earlier write has no known outcome. Shopify is the only witness.
    return found && address?.marketingState === "SUBSCRIBED"
      ? settle("done", found.id)
      : settle("unconfirmed", found?.id);
  }
  const emailMarketingConsent = {
    marketingState: "SUBSCRIBED",
    marketingOptInLevel:
      payload.optin === "confirmed" ? "CONFIRMED_OPT_IN" : "SINGLE_OPT_IN",
    // Shopify refuses a time in the future, so a skewed clock is clamped.
    consentUpdatedAt: new Date(Math.min(payload.at, Date.now())).toISOString(),
  };
  let kind, variables, field;
  if (found) {
    const state = address?.marketingState;
    if (state === "SUBSCRIBED") return settle("done", found.id);
    // Never override a state Shopify owns, or a later choice by the buyer.
    // Admin API 2026-10: CustomerEmailAddressMarketingState is INVALID,
    // NOT_SUBSCRIBED, PENDING, SUBSCRIBED or UNSUBSCRIBED, and
    // marketingUpdatedAt is null when consent was never updated. An
    // unsubscribe without a readable time is treated as the later choice.
    // PENDING is Shopify's own confirmation in progress: only a signup that
    // was confirmed here may complete it.
    const changed = Date.parse(address?.marketingUpdatedAt);
    if (
      !address ||
      !["NOT_SUBSCRIBED", "PENDING", "UNSUBSCRIBED"].includes(state) ||
      (state === "UNSUBSCRIBED" &&
        !(Number.isFinite(changed) && changed < payload.at)) ||
      (state === "PENDING" && payload.optin !== "confirmed")
    )
      return settle("skipped", found.id);
    kind = "update";
    field = "customerEmailMarketingConsentUpdate";
    variables = { input: { customerId: found.id, emailMarketingConsent } };
  } else {
    kind = "create";
    field = "customerCreate";
    variables = {
      input: {
        email: payload.email,
        ...(payload.name ? { firstName: payload.name } : {}),
        emailMarketingConsent,
      },
    };
  }
  // The intent must still be the one that was read: the buyer may have
  // withdrawn (row gone) or signed up again (new payload) during the read.
  const marked = d.run(
    "UPDATE signup_customers SET state='sending',kind=?,customer=?,updated=? WHERE shop=? AND recipient=? AND state='queued' AND payload=?",
    kind,
    found?.id ?? null,
    Date.now(),
    shop,
    row.recipient,
    row.payload,
  );
  if (marked.changes !== 1) return;
  let result;
  try {
    result = (
      await g(kind === "update" ? updateConsent : createCustomer, variables)
    )[field];
  } catch {
    // Unknown outcome. The row stays 'sending' and the next pass reads.
    return;
  }
  if (result?.userErrors?.length || !result?.customer?.id)
    // A definite refusal: Shopify answered and nothing was written.
    return settle("failed", found?.id);
  settle("done", result.customer.id);
}

const style = createHash("sha256").update(withdrawalStyle).digest("base64");
function page(req, res, title, body, button) {
  const lang = req.acceptsLanguages(...Object.keys(words)) || "en";
  const w = words[lang];
  res.vary("Accept-Language");
  res.set("Content-Language", lang);
  res.send(
    `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${w[title]} · PreStockIt</title><style>${withdrawalStyle}</style></head><body><main><header>PreStockIt</header><h1>${w[title]}</h1><p>${w[body]}</p>${button ? `<form method="post"><button type="submit">${w[button]}</button></form>` : ""}</main></body></html>`,
  );
}

export default {
  name: "signup",
  flag,
  migrate: migrateSignup,

  actions: {
    signupSave: {
      owner: true,
      handler(ctx) {
        const input = saveInput.parse(ctx.body);
        const custom = input.consentText ?? { en: "", fr: "", es: "" };
        ctx.d.run(
          `INSERT INTO signup_settings(shop,confirm,consent,ask_name,rejoin,save_customers,consent_en,consent_fr,consent_es,updated)
           VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(shop) DO UPDATE SET
           confirm=excluded.confirm,consent=excluded.consent,ask_name=excluded.ask_name,rejoin=excluded.rejoin,
           save_customers=excluded.save_customers,consent_en=excluded.consent_en,consent_fr=excluded.consent_fr,
           consent_es=excluded.consent_es,updated=excluded.updated`,
          ctx.shop,
          input.confirm,
          +input.consent,
          +input.askName,
          +input.rejoin,
          +input.saveCustomers,
          custom.en || null,
          custom.fr || null,
          custom.es || null,
          ctx.now,
        );
        return { ok: true, settings: settingsView(ctx.d, ctx.shop) };
      },
    },
    // Consent records: the only place an alert address may be reused, and
    // only for buyers who ticked the box. Owner only, audited.
    signupConsents: {
      owner: true,
      canEdit: false,
      handler(ctx) {
        const { before } = z
          .strictObject({
            action: z.literal("signupConsents"),
            before: z.int().positive().optional(),
          })
          .parse(ctx.body);
        ctx.v.audit(ctx.shop, "signup_consent_list", "owner:" + ctx.subject);
        const rows = ctx.d.all(
          "SELECT rowid sequence,id,name,consent FROM signup_profiles WHERE shop=? AND consent IS NOT NULL AND rowid<? ORDER BY rowid DESC LIMIT 51",
          ctx.shop,
          before ?? Number.MAX_SAFE_INTEGER,
        );
        return {
          records: rows.slice(0, 50).map((row) => {
            const c = ctx.v.open(ctx.shop, row.consent);
            return {
              variant: row.id,
              email: c.email,
              name: row.name ? ctx.v.open(ctx.shop, row.name) : null,
              consentedAt: c.at,
              consentText: c.text,
              source: c.source,
              language: c.locale,
              optIn: c.optin,
            };
          }),
          next: rows.length > 50 ? rows[49].sequence : null,
        };
      },
    },
  },

  load(ctx) {
    const { d, shop } = ctx;
    const counts = Object.fromEntries(
      d
        .all(
          "SELECT state,count(*) n FROM signup_customers WHERE shop=? GROUP BY state",
          shop,
        )
        .map((row) => [row.state, row.n]),
    );
    return {
      owner: ctx.staff.owner,
      settings: settingsView(d, shop),
      retentionDays: {
        unconfirmed: 3,
        consent: consentRetention / day,
        customerSync: 30,
      },
      awaitingConfirmation: d.one(
        "SELECT count(*) n FROM signup_pending WHERE shop=? AND created>?",
        shop,
        ctx.now - confirmLifetime,
      ).n,
      consents: d.one(
        "SELECT count(*) n FROM signup_profiles WHERE shop=? AND consent IS NOT NULL",
        shop,
      ).n,
      customers: counts,
    };
  },
  panel: "panel.html",

  proxy(router, ctx) {
    const { d, env } = ctx;
    const alerts = notifications(d, ctx.v, env);
    const limit = (max) =>
      rateLimit({
        windowMs: 60000,
        limit: max,
        keyGenerator: (req) => String(req.query.shop),
      });
    // What the form shows. The consent text is the one that will be recorded.
    router.post("/config", limit(600), (req, res) => {
      const { locale } = configInput.parse(req.body ?? {});
      const policy = signupSettings(d, req.query.shop);
      const language = localeOf(locale);
      res.set("Cache-Control", "private, no-store");
      res.json({
        name: !!policy.ask_name,
        consent: !!policy.consent,
        confirm: policy.confirm,
        text: {
          name: words[language].name,
          consent: consentText(policy, language),
          check: words[language].check,
        },
      });
    });
    // The same gates as the built-in /proxy/subscribe, plus the form extras.
    router.post("/subscribe", limit(60), (req, res) => {
      const shop = req.query.shop;
      if (!mailReady(env, shop)) return res.sendStatus(503);
      const body = subscribeInput.parse(req.body);
      const unitsAllowed =
        ["test", "staging"].includes(env.NODE_ENV) &&
        env.REQUESTED_UNITS_SHOP === shop;
      if (body.requestedUnits !== undefined && !unitsAllowed)
        return res.sendStatus(400);
      if (
        !d.one(
          "SELECT 1 FROM items WHERE shop=? AND id=? AND url IS NOT NULL AND stock<=0",
          shop,
          body.id,
        )
      )
        return res.sendStatus(409);
      if (env.localInbox && body.email !== "restock@example.test")
        return res.sendStatus(403);
      if (
        env.NODE_ENV !== "production" &&
        !env.localInbox &&
        body.email !== env.QA_INBOX
      )
        return res.sendStatus(403);
      if (!waitlistEnabled(d, shop, body.id)) return res.sendStatus(409);
      // At a plan limit (FEATURE_PLANS) no NEW signup is accepted, exactly
      // as on the built-in route. This route must not be a way around it.
      if (!ctx.withinPlan(shop, "alerts")) return res.sendStatus(409);
      // Market signup rule (features/markets). The country used here is the
      // market path's. body.country only decides double opt-in below.
      if (!signupGate(d, env, shop, storefrontCountry(req)).ok)
        return res.sendStatus(409);
      const result = alerts.subscribePublic(
        shop,
        body.id,
        body.email,
        true,
        body.locale,
        body.previousReceipt,
        body.requestedUnits,
        {
          name: body.name,
          consent: body.consent,
          country: body.country,
          // Set by the market path only (features/markets), never by input.
          market: req.marketSignup,
        },
      );
      if (result === false) return res.sendStatus(429);
      res.set("Cache-Control", "private, no-store");
      res.status(202).json({
        accepted: true,
        receipt: result.receipt,
        // With double opt-in the code maps to nothing yet. The form then
        // shows the "check your inbox" text instead of a withdrawal code.
        receiptCurrent: true,
        confirm: result.confirm === true,
      });
      // Mail after answering, so timing says nothing about the address. A
      // failure is retried from tick with the same key.
      if (result.confirmation)
        sendConfirmation(ctx, shop, result.confirmation).catch(() => {
          console.error("Signup confirmation deferred");
        });
    });
  },

  routes(router, ctx) {
    const { d, v, env } = ctx;
    const alerts = notifications(d, v, env);
    const guard = (req, res, next) => {
      res.set(
        "Content-Security-Policy",
        `default-src 'none'; style-src 'sha256-${style}'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`,
      );
      res.set("X-Robots-Tag", "noindex, nofollow");
      res.set("Cache-Control", "private, no-store");
      res.set("Referrer-Policy", "no-referrer");
      next();
    };
    const limits = [
      rateLimit({
        windowMs: 60000,
        limit: 600,
        keyGenerator: () => "signup-links",
      }),
      rateLimit({
        windowMs: 60000,
        limit: 30,
        keyGenerator: (req) =>
          createHash("sha256").update(req.params.token).digest("hex"),
      }),
    ];
    const open = (shop) => ctx.permitted(shop) && ctx.accepted(shop);

    // Double opt-in. A mail scanner may fetch the link, so GET changes
    // nothing: the buyer confirms with the button.
    const pendingRow = (token) => {
      const row = readConfirmLink(d, env, token);
      return row && open(row.shop) && row.created > Date.now() - confirmLifetime
        ? row
        : undefined;
    };
    router.get("/confirm/:token", guard, limits, (req, res) =>
      pendingRow(req.params.token)
        ? page(req, res, "confirmTitle", "confirmText", "confirmButton")
        : page(req, res, "expired", "expiredText"),
    );
    router.post("/confirm/:token", guard, limits, async (req, res) => {
      const row = pendingRow(req.params.token);
      if (!row) return page(req, res, "expired", "expiredText");
      const saved = await ctx.serial(row.shop, () => {
        // Read again inside the lock: two clicks must create one alert.
        const current = d.one(
          "SELECT details FROM signup_pending WHERE shop=? AND ref=?",
          row.shop,
          row.ref,
        );
        if (!current) return true;
        v.audit(row.shop, "signup_confirmed", "buyer");
        const details = v.open(row.shop, current.details);
        // The market signup rule again (features/markets): the merchant
        // may have closed the market since the request was held. A closed
        // request is dropped and the link reads as expired.
        if (
          !signupGate(d, env, row.shop, details.market?.country || undefined).ok
        ) {
          d.run(
            "DELETE FROM signup_pending WHERE shop=? AND ref=?",
            row.shop,
            row.ref,
          );
          return "closed";
        }
        const started = Date.now();
        let result;
        try {
          result = alerts.subscribe(
            row.shop,
            row.id,
            details.email,
            false,
            details.locale,
            false,
            undefined,
            details.units,
            { name: details.name, consent: details.consent, confirmed: true },
          );
        } catch {
          result = false;
        }
        if (result === false) return false;
        // A request that came through a market path keeps its market, so
        // that market's alert rules, link and currency apply to the alert
        // (features/markets). Nothing is written with that feature off.
        if (details.market && result.changes)
          recordSignupMarket(d, env, row.shop, {
            id: row.id,
            email: details.email,
            market: details.market.key,
            country: details.market.country,
            since: started,
          });
        // Used once. An item that came back meanwhile needs no alert.
        d.run(
          "DELETE FROM signup_pending WHERE shop=? AND ref=?",
          row.shop,
          row.ref,
        );
        return true;
      });
      if (saved === "closed") return page(req, res, "expired", "expiredText");
      return saved
        ? page(req, res, "confirmed", "confirmedText")
        : page(req, res, "busy", "busyText");
    });

    // One-click rejoin from a restock email whose alert was used.
    const used = (token) => {
      const row = readRejoinLink(d, v, env, token);
      return row && open(row.shop) && signupSettings(d, row.shop).rejoin
        ? row
        : undefined;
    };
    router.get("/rejoin/:token", guard, limits, (req, res) =>
      used(req.params.token)
        ? page(req, res, "rejoinTitle", "rejoinText", "rejoinButton")
        : page(req, res, "expired", "expiredText"),
    );
    router.post("/rejoin/:token", guard, limits, async (req, res) => {
      const row = used(req.params.token);
      if (!row) return page(req, res, "expired", "expiredText");
      const saved = await ctx.serial(row.shop, () => {
        // The renewal replaces the alert's code, which ends this link.
        if (
          !d.one(
            "SELECT 1 FROM alerts WHERE shop=? AND code=? AND sent IS NOT NULL",
            row.shop,
            row.code,
          )
        )
          return true;
        // The market signup rule (features/markets), with the country kept
        // with the alert this link renews.
        const market = signupGate(
          d,
          env,
          row.shop,
          recordedCountry(d, env, row.shop, row.code),
        );
        if (!market.ok) return "closed";
        const started = Date.now();
        v.audit(row.shop, "signup_rejoin", "buyer");
        const locale = d.one(
          "SELECT locale FROM mail_languages WHERE shop=? AND code=?",
          row.shop,
          row.code,
        )?.locale;
        try {
          // The buyer received the alert at this address: it is verified.
          if (
            alerts.subscribe(
              row.shop,
              row.id,
              row.email,
              false,
              locale,
              false,
              undefined,
              undefined,
              { confirmed: true },
            ) === false
          )
            return false;
        } catch {
          return false;
        }
        // The renewed alert keeps the market of the one it replaces.
        if (market.market)
          rememberMarket(d, env, row.shop, {
            id: row.id,
            email: row.email,
            market: market.market,
            since: started,
          });
        return true;
      });
      if (saved === "closed") return page(req, res, "expired", "expiredText");
      return saved
        ? page(req, res, "rejoined", "rejoinedText")
        : page(req, res, "busy", "busyText");
    });
  },

  erase: {
    // Runs after the built-in erasure, which already deleted the alerts.
    customer(ctx, payload) {
      const { d, shop } = ctx;
      const people = new Set();
      const email = payload?.customer?.email;
      if (typeof email === "string" && email.trim())
        people.add(recipientDigest(ctx.env.DATA_KEY, shop, email));
      const id = payload?.customer?.id;
      if (id != null && /^\d+$/.test(String(id)))
        for (const row of d.all(
          "SELECT recipient FROM signup_customers WHERE shop=? AND customer=?",
          shop,
          "gid://shopify/Customer/" + id,
        ))
          people.add(row.recipient);
      d.atomic(() => {
        for (const recipient of people) eraseRecipient(d, shop, recipient);
      });
    },
  },

  expire(ctx) {
    return expireSignup(ctx.d, ctx.shop, ctx.now);
  },

  async tick(ctx) {
    const { d, shop } = ctx;
    // Confirmation mails that were not accepted on the first try, and those
    // held by the built-in signup route, which cannot send mail itself.
    for (const { ref } of d.all(
      `SELECT ref FROM signup_pending WHERE shop=? AND created>? AND created<=?
       AND (mail IS NULL OR mail IN('retry','uncertain')) ORDER BY created LIMIT 10`,
      shop,
      Date.now() - 23 * 3600000,
      Date.now() - 5000,
    )) {
      try {
        await sendConfirmation(ctx, shop, ref);
      } catch {
        console.error("Signup confirmation deferred");
      }
    }
    // With the option off nothing new is written, but a write already sent
    // is still settled by reading.
    const rows = d.all(
      `SELECT recipient,state,payload,attempts FROM signup_customers WHERE shop=?
       AND (state='sending' OR (state='queued' AND ?)) ORDER BY updated LIMIT 5`,
      shop,
      signupSettings(d, shop).save_customers ? 1 : 0,
    );
    if (rows.length) ctx.v.audit(shop, "signup_customer_sync");
    for (const row of rows) await syncCustomer(ctx, row);
  },
};
