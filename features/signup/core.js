// Signup quality: storage and rules shared by alerts.js (subscribe) and the
// feature module. This file must not import alerts.js: alerts.js imports it.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { signLink, verifyLink } from "../../feature-kit.js";
import {
  activeFor,
  enabled,
  machineTranslated,
  resolveLocale,
} from "../i18n/t.js";

export const flag = "FEATURE_SIGNUP";
const day = 86400000;
export const confirmLifetime = 2 * day;
const pendingRetention = 3 * day;
const alertPending = 90 * day;
const alertClosed = 30 * day;
// A consent record outlives the alert it came from. Everything else follows
// the alert. Shown to the merchant in the panel.
export const consentRetention = 365 * day;
const customerRetention = 30 * day;

// Buyers here get double opt-in unless the merchant turns it off: the EU,
// the EEA, the United Kingdom and Switzerland. An unknown country counts.
const confirmCountries = new Set(
  "AT BE BG HR CY CZ DK EE FI FR DE GR HU IE IT LV LT LU MT NL PL PT RO SK SI ES SE IS LI NO GB CH".split(
    " ",
  ),
);

export const locales = ["en", "fr", "es"];
export function localeOf(value) {
  const base =
    typeof value === "string" ? value.toLowerCase().split(/[-_]/)[0] : "";
  return locales.includes(base) ? base : "en";
}

// The other 21 languages of features/i18n (./locales/<code>.json, machine
// translated, see docs/translations.md): every string except the consent
// wording. They are used only with FEATURE_I18N=1.
const translated = Object.fromEntries(
  machineTranslated.map((code) => [
    code,
    JSON.parse(
      readFileSync(new URL("./locales/" + code + ".json", import.meta.url)),
    ),
  ]),
);
// The language of a page, a form label or a mail for a buyer's language tag:
// one of the 24 with FEATURE_I18N=1, otherwise one of the three.
export function pageLanguage(env, value) {
  return enabled(env) ? (resolveLocale(value) ?? "en") : localeOf(value);
}
// The strings of one of our own language codes. English for anything else.
export function wordsIn(code) {
  return Object.hasOwn(words, code)
    ? words[code]
    : Object.hasOwn(translated, code)
      ? translated[code]
      : words.en;
}
// The language kept with a request: any of the 24 with FEATURE_I18N active
// for this database, otherwise one of the three.
export const heldLocale = (d, value) =>
  (activeFor(d) && resolveLocale(value)) || localeOf(value);
// The wording of this feature's mails for a buyer's language.
export const mailWords = (env, locale) => wordsIn(pageLanguage(env, locale));

// Every string a buyer sees from this feature, in the three original
// languages. The marketing consent wording exists in these three only: it is
// the text the server records, and a merchant may replace it per language.
export const words = {
  en: {
    consent:
      "Also email me news and offers from this store. I can unsubscribe at any time.",
    name: "First name (optional)",
    check:
      "Almost done. If eligible, we sent a confirmation link to that address. Open the link and press the confirmation button on the page.",
    subject: "Confirm your stock alert",
    hello: "Hi",
    ask: "Please confirm that you want one email when this item is back in stock:",
    expires:
      "The link works for 48 hours. If you did not ask for this, ignore this email and nothing else will be sent.",
    confirmTitle: "Confirm stock alert",
    confirmText:
      "Confirm that you want one email when this item is back in stock.",
    confirmButton: "Confirm alert",
    confirmed: "Alert confirmed",
    active: "You’ll get one email when this item is back in stock.",
    privateLink:
      "Save this private link to remove your alert later. Anyone with the link can remove it.",
    confirmedText:
      "If the item is still out of stock, you will get one email when it returns. You can close this page.",
    expired: "This link is no longer valid",
    expiredText:
      "It was already used or has expired. Sign up again on the product page.",
    busy: "Please try again later",
    busyText: "We could not save your request just now. Open the link again.",
    rejoinTitle: "Get the next restock alert",
    rejoinText:
      "Sign up again for one email the next time this item is back in stock.",
    rejoinButton: "Alert me again",
    rejoined: "Request received",
    rejoinedText:
      "If the item is out of stock, you will get one email when it returns. You can close this page.",
    rejoinLine: "Missed it? Get one more alert the next time it is back:",
    rejoinLink: "Alert me again",
  },
  fr: {
    consent:
      "Envoyez-moi aussi les nouveautés et offres de cette boutique. Je peux me désabonner à tout moment.",
    name: "Prénom (facultatif)",
    check:
      "Presque terminé. Si la demande est admissible, un lien de confirmation a été envoyé à cette adresse. Ouvrez le lien, puis appuyez sur le bouton de confirmation de la page.",
    subject: "Confirmez votre alerte de stock",
    hello: "Bonjour",
    ask: "Veuillez confirmer que vous souhaitez recevoir un e-mail lorsque cet article sera de nouveau en stock :",
    expires:
      "Le lien est valable 48 heures. Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail : rien d’autre ne sera envoyé.",
    confirmTitle: "Confirmer l’alerte de stock",
    confirmText:
      "Confirmez que vous souhaitez recevoir un e-mail lorsque cet article sera de nouveau en stock.",
    confirmButton: "Confirmer l’alerte",
    confirmed: "Alerte confirmée",
    active: "Vous recevrez un seul e-mail au retour de cet article en stock.",
    privateLink:
      "Gardez ce lien privé pour supprimer votre alerte plus tard. Toute personne qui possède ce lien peut la supprimer.",
    confirmedText:
      "Si l’article est toujours en rupture, vous recevrez un e-mail à son retour. Vous pouvez fermer cette page.",
    expired: "Ce lien n’est plus valable",
    expiredText:
      "Il a déjà été utilisé ou a expiré. Inscrivez-vous à nouveau sur la page du produit.",
    busy: "Veuillez réessayer plus tard",
    busyText:
      "Votre demande n’a pas pu être enregistrée pour le moment. Ouvrez à nouveau le lien.",
    rejoinTitle: "Recevoir la prochaine alerte",
    rejoinText:
      "Inscrivez-vous à nouveau pour recevoir un e-mail au prochain retour en stock de cet article.",
    rejoinButton: "M’alerter à nouveau",
    rejoined: "Demande reçue",
    rejoinedText:
      "Si l’article est en rupture, vous recevrez un e-mail à son retour. Vous pouvez fermer cette page.",
    rejoinLine: "Trop tard ? Recevez une alerte au prochain retour en stock :",
    rejoinLink: "M’alerter à nouveau",
  },
  es: {
    consent:
      "Envíenme también novedades y ofertas de esta tienda. Puedo darme de baja en cualquier momento.",
    name: "Nombre (opcional)",
    check:
      "Casi listo. Si la solicitud es válida, enviamos un enlace de confirmación a esa dirección. Abre el enlace y pulsa el botón de confirmación de la página.",
    subject: "Confirma tu aviso de disponibilidad",
    hello: "Hola",
    ask: "Confirma que quieres recibir un correo cuando este artículo vuelva a estar disponible:",
    expires:
      "El enlace funciona durante 48 horas. Si no lo solicitaste, ignora este correo y no se enviará nada más.",
    confirmTitle: "Confirmar aviso de disponibilidad",
    confirmText:
      "Confirma que quieres recibir un correo cuando este artículo vuelva a estar disponible.",
    confirmButton: "Confirmar aviso",
    confirmed: "Aviso confirmado",
    active:
      "Recibirás un solo correo cuando este artículo vuelva a estar disponible.",
    privateLink:
      "Guarda este enlace privado para eliminar tu aviso más adelante. Cualquier persona con el enlace puede eliminarlo.",
    confirmedText:
      "Si el artículo sigue agotado, recibirás un correo cuando vuelva. Puedes cerrar esta página.",
    expired: "Este enlace ya no es válido",
    expiredText:
      "Ya se usó o ha caducado. Regístrate de nuevo en la página del producto.",
    busy: "Inténtalo de nuevo más tarde",
    busyText:
      "No pudimos guardar tu solicitud en este momento. Abre el enlace otra vez.",
    rejoinTitle: "Recibir el próximo aviso",
    rejoinText:
      "Regístrate de nuevo para recibir un correo la próxima vez que este artículo vuelva a estar disponible.",
    rejoinButton: "Avisarme otra vez",
    rejoined: "Solicitud recibida",
    rejoinedText:
      "Si el artículo está agotado, recibirás un correo cuando vuelva. Puedes cerrar esta página.",
    rejoinLine: "¿Llegaste tarde? Recibe un aviso la próxima vez que vuelva:",
    rejoinLink: "Avisarme otra vez",
  },
};

// One row per address (or, for an SMS-only consent, per number) whose consent
// goes to Shopify. state: queued (intent), sending (one write is out, named
// by kind), done (read back from Shopify), skipped (Shopify's own state
// stands), failed (refused), unconfirmed (a write whose outcome Shopify never
// showed), ending (a withdrawal here waits to be mirrored), ended
// (unsubscribed in both). marks holds, per channel this app subscribed, the
// consent time Shopify reported. Rules: customers.js.
const customersTable = `CREATE TABLE IF NOT EXISTS signup_customers(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      recipient TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('queued','sending','done','skipped','failed','unconfirmed','ending','ended')),
      kind TEXT,payload TEXT NOT NULL DEFAULT '',customer TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,updated INTEGER NOT NULL,
      checks INTEGER NOT NULL DEFAULT 0,marks TEXT,ended INTEGER,
      PRIMARY KEY(shop,recipient));`;

export function migrateSignup(db) {
  const now = "(unixepoch()*1000)";
  // True when the built-in retention purge is the one deleting the alert.
  const natural = `((OLD.sent IS NOT NULL AND OLD.sent<=${now}-${alertClosed})
    OR (OLD.sent IS NULL AND OLD.created<=${now}-${alertPending})
    OR (OLD.sent IS NULL AND OLD.attempt>=7 AND OLD.failed_at<=${now}-${alertClosed}))`;
  // When the buyer gave marketing consent, readable without the vault. The
  // marketing integrations read it (features/_marketing/consent.js).
  if (
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='signup_profiles'",
      )
      .get() &&
    !db
      .prepare("PRAGMA table_info(signup_profiles)")
      .all()
      .some(({ name }) => name === "consent_at")
  )
    db.exec("ALTER TABLE signup_profiles ADD COLUMN consent_at INTEGER");
  // The customer sync grew states and columns. SQLite cannot alter a CHECK,
  // so an older table is rebuilt once, keeping every row.
  const customers = db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='signup_customers'",
    )
    .get()?.sql;
  if (customers && !customers.includes("'ending'"))
    db.exec(`
      SAVEPOINT signup_customers_rebuild;
      DROP TRIGGER IF EXISTS signup_alert_removed;
      ALTER TABLE signup_customers RENAME TO signup_customers_old;
      ${customersTable}
      INSERT INTO signup_customers(shop,recipient,state,kind,payload,customer,attempts,created,updated)
        SELECT shop,recipient,state,kind,payload,customer,attempts,created,updated FROM signup_customers_old;
      DROP TABLE signup_customers_old;
      RELEASE signup_customers_rebuild;
    `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS signup_settings(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      confirm TEXT NOT NULL DEFAULT 'eu' CHECK(confirm IN('off','eu','all')),
      consent INTEGER NOT NULL DEFAULT 0,ask_name INTEGER NOT NULL DEFAULT 0,
      rejoin INTEGER NOT NULL DEFAULT 0,save_customers INTEGER NOT NULL DEFAULT 0,
      consent_en TEXT,consent_fr TEXT,consent_es TEXT,updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS signup_pending(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      ref TEXT PRIMARY KEY,id TEXT NOT NULL,recipient TEXT NOT NULL,
      details TEXT NOT NULL,created INTEGER NOT NULL,mail TEXT);
    CREATE INDEX IF NOT EXISTS signup_pending_person ON signup_pending(shop,recipient,created);
    CREATE INDEX IF NOT EXISTS signup_pending_age ON signup_pending(shop,created);
    CREATE TABLE IF NOT EXISTS signup_profiles(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      code TEXT NOT NULL,id TEXT NOT NULL,recipient TEXT NOT NULL,
      name TEXT,consent TEXT,created INTEGER NOT NULL,ended INTEGER,
      consent_at INTEGER,
      PRIMARY KEY(shop,code));
    CREATE INDEX IF NOT EXISTS signup_profiles_person ON signup_profiles(shop,recipient);
    CREATE INDEX IF NOT EXISTS signup_profiles_age ON signup_profiles(shop,created);
    ${customersTable}
    CREATE TABLE IF NOT EXISTS signup_access(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      granted INTEGER NOT NULL,checked INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS signup_customers_work ON signup_customers(shop,state,updated);
    -- A withdrawal, an owner stop, a customer erasure or a deleted product
    -- removes the alert at once. What this feature holds for that alert goes
    -- with it. Only the scheduled retention purge leaves a consent record.
    DROP TRIGGER IF EXISTS signup_alert_removed;
    CREATE TRIGGER signup_alert_removed AFTER DELETE ON alerts BEGIN
      DELETE FROM signup_profiles WHERE shop=OLD.shop AND code=OLD.code
        AND (consent IS NULL OR NOT ${natural});
      UPDATE signup_profiles SET name=NULL,ended=${now}
        WHERE shop=OLD.shop AND code=OLD.code;
      DELETE FROM signup_customers WHERE shop=OLD.shop AND recipient=OLD.recipient
        AND state='queued' AND NOT ${natural}
        AND NOT EXISTS(SELECT 1 FROM signup_profiles p WHERE p.shop=OLD.shop
          AND p.recipient=OLD.recipient AND p.consent IS NOT NULL);
      -- The buyer (or the owner) removed the last alert that carried
      -- marketing consent: the subscription this app made in Shopify is
      -- withdrawn too, from tick. Not when the product itself was deleted
      -- (its item row is gone by then): that is not the buyer's choice.
      UPDATE signup_customers SET state='ending',ended=${now},updated=${now},attempts=0,checks=0
        WHERE shop=OLD.shop AND recipient=OLD.recipient AND state='done'
        AND customer IS NOT NULL AND marks IS NOT NULL AND marks<>'{}' AND NOT ${natural}
        AND EXISTS(SELECT 1 FROM items i WHERE i.shop=OLD.shop AND i.id=OLD.id)
        AND NOT EXISTS(SELECT 1 FROM signup_profiles p WHERE p.shop=OLD.shop
          AND p.recipient=OLD.recipient AND p.consent IS NOT NULL);
    END;
  `);
}

const defaults = {
  confirm: "eu",
  consent: 0,
  ask_name: 0,
  rejoin: 0,
  save_customers: 0,
};
export function signupSettings(d, shop) {
  return {
    ...defaults,
    ...d.one(
      "SELECT confirm,consent,ask_name,rejoin,save_customers,consent_en,consent_fr,consent_es FROM signup_settings WHERE shop=?",
      shop,
    ),
  };
}
// Null while the flag is off: callers then behave exactly as before.
export function signupPolicy(d, env, shop) {
  return env[flag] === "1" ? signupSettings(d, shop) : null;
}
export function consentText(policy, locale) {
  const language = localeOf(locale);
  return policy["consent_" + language] || words[language].consent;
}
// The country is an unverified value from the storefront form, so it may
// only decide for a plain single-use alert. Marketing consent (and with it
// the Shopify customer write) always waits for a confirmed address unless
// the merchant turned confirmation off. "all" is the strict setting.
export function confirmationNeeded(policy, country, consent = false) {
  if (policy.confirm === "all") return true;
  if (policy.confirm !== "eu") return false;
  if (consent) return true;
  return (
    typeof country !== "string" ||
    !/^[A-Za-z]{2}$/.test(country) ||
    confirmCountries.has(country.toUpperCase())
  );
}

const nameInput = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^\x00-\x1f\x7f<>@/\\:]+$/u);
// Reduce what the storefront sent to what the shop's settings allow. The
// consent text is the server's own, never the client's.
export function signupExtras(policy, raw, locale, now = Date.now()) {
  const name = policy.ask_name ? nameInput.safeParse(raw?.name) : null;
  return {
    ...(name?.success ? { name: name.data } : {}),
    ...(policy.consent && raw?.consent === true
      ? {
          consent: {
            text: consentText(policy, locale),
            at: now,
            source: "storefront_signup_form",
            locale: localeOf(locale),
          },
        }
      : {}),
  };
}

// Double opt-in: keep the request aside until the buyer opens the link.
// Returns the reference of a new request, or null when nothing must be
// mailed. The caller answers identically in both cases.
export function holdSignup(d, v, shop, request, now = Date.now()) {
  const { id, recipient, email, locale, units, extras } = request;
  if (
    d.one(
      "SELECT 1 FROM signup_pending WHERE shop=? AND created>? LIMIT 1 OFFSET 499",
      shop,
      now - 3600000,
    )
  )
    return false;
  let ref = null;
  d.atomic(() => {
    ref = holdSignupRow(d, v, shop, request, now);
  });
  return ref;
}
// The same, for a caller that is already inside a transaction (the waiting
// list import). No shop-wide limit: the caller bounds its own batch.
export function holdSignupRow(d, v, shop, request, now = Date.now()) {
  const { id, recipient, email, locale, units, extras } = request;
  // The market a request came through (features/markets), kept so that the
  // alert created on confirmation follows that market's alert rules.
  const market =
    typeof request.market?.key === "string" &&
    /^[a-z0-9-]{0,80}$/.test(request.market.key) &&
    /^([A-Z]{2})?$/.test(request.market.country ?? "")
      ? { key: request.market.key, country: request.market.country ?? "" }
      : undefined;
  let ref = null;
  {
    const item = d.one(
      "SELECT title FROM items WHERE shop=? AND id=? AND url IS NOT NULL AND stock<=0",
      shop,
      id,
    );
    if (
      !item ||
      // An active request needs no second confirmation.
      d.one(
        "SELECT 1 FROM alerts WHERE shop=? AND id=? AND recipient=? AND sent IS NULL AND attempt<7 AND created>?",
        shop,
        id,
        recipient,
        now - alertPending,
      )
    )
      return null;
    // One confirmation per item and address a day, three per address. This
    // route mails an unverified address, so it must not be a way to flood it.
    const recent = d.one(
      "SELECT count(*) n,max(id=?) same FROM signup_pending WHERE shop=? AND recipient=? AND created>?",
      id,
      shop,
      recipient,
      now - day,
    );
    if (recent.same || recent.n >= 3) return null;
    ref = randomUUID();
    d.run(
      "INSERT INTO signup_pending(shop,ref,id,recipient,details,created) VALUES(?,?,?,?,?,?)",
      shop,
      ref,
      id,
      recipient,
      v.seal(shop, {
        email,
        locale: localeOf(locale),
        // With FEATURE_I18N=1 the buyer's own language is frozen here too,
        // so the confirmation mail and every retry use the same wording.
        ...(activeFor(d) && resolveLocale(locale)
          ? { lang: resolveLocale(locale) }
          : {}),
        ...(units === undefined ? {} : { units }),
        ...extras,
        ...(market ? { market } : {}),
        // Frozen here: the confirmation mail is built only from this row,
        // so a retry carries the identical payload after a title change.
        ...(typeof item.title === "string" && item.title
          ? { title: item.title }
          : {}),
      }),
      now,
    );
  }
  return ref;
}

// Called inside the transaction that created or renewed an alert.
export function recordSignup(d, v, policy, shop, signup, now = Date.now()) {
  const { id, recipient, code, email, extras } = signup;
  // A renewal replaces the alert's code. Earlier consent from the same
  // address stays on record: signing up again is not a withdrawal.
  const prior = d.one(
    "SELECT name,consent,coalesce(consent_at,created) consent_at FROM signup_profiles WHERE shop=? AND id=? AND recipient=? ORDER BY created DESC LIMIT 1",
    shop,
    id,
    recipient,
  );
  d.run(
    "DELETE FROM signup_profiles WHERE shop=? AND id=? AND recipient=?",
    shop,
    id,
    recipient,
  );
  const optin = extras?.confirmed ? "confirmed" : "single";
  const name = extras?.name ? v.seal(shop, extras.name) : (prior?.name ?? null);
  const consent = extras?.consent
    ? v.seal(shop, { email, ...extras.consent, optin })
    : (prior?.consent ?? null);
  if (name || consent)
    d.run(
      "INSERT INTO signup_profiles(shop,code,id,recipient,name,consent,created,consent_at) VALUES(?,?,?,?,?,?,?,?)",
      shop,
      code,
      id,
      recipient,
      name,
      consent,
      now,
      extras?.consent
        ? extras.consent.at
        : consent
          ? (prior?.consent_at ?? now)
          : null,
    );
  // Intent for the Shopify customer write. The worker reads before writing.
  if (extras?.consent && policy.save_customers)
    d.run(
      `INSERT INTO signup_customers(shop,recipient,state,payload,created,updated) VALUES(?,?,'queued',?,?,?)
       ON CONFLICT(shop,recipient) DO UPDATE SET state='queued',kind=NULL,customer=NULL,attempts=0,
         checks=0,ended=NULL,payload=excluded.payload,updated=excluded.updated
       WHERE signup_customers.state NOT IN('queued','sending')`,
      shop,
      recipient,
      v.seal(shop, {
        email,
        ...(extras.name ? { name: extras.name } : {}),
        at: extras.consent.at,
        optin,
      }),
      now,
      now,
    );
}

// Links. The purpose "signup" matches ctx.token of the feature module.
const b64url = (value) => Buffer.from(value, "base64").toString("base64url");
const b64 = (value) => Buffer.from(value, "base64url").toString("base64");
export function confirmLink(env, shop, ref) {
  return (
    env.APP_URL +
    "/f/signup/confirm/" +
    ref +
    "." +
    signLink(env, "signup", ["confirm", shop, ref])
  );
}
export function readConfirmLink(d, env, token) {
  if (typeof token !== "string" || token.length > 90) return;
  const match =
    /^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.([\w-]{43})$/.exec(token);
  if (!match) return;
  const row = d.one(
    "SELECT shop,ref,id,recipient,details,created FROM signup_pending WHERE ref=?",
    match[1],
  );
  if (
    row &&
    verifyLink(env, "signup", ["confirm", row.shop, row.ref], match[2])
  )
    return row;
}
// The address is wiped from a used alert, so the link carries it sealed for
// this shop. Nothing is kept at rest for a buyer who never comes back.
export function rejoinLink(env, v, shop, code, email) {
  const sealed = b64url(v.seal(shop, { email }));
  return (
    env.APP_URL +
    "/f/signup/rejoin/" +
    code +
    "." +
    sealed +
    "." +
    signLink(env, "signup", ["rejoin", shop, code, sealed])
  );
}
export function readRejoinLink(d, v, env, token) {
  if (typeof token !== "string" || token.length > 600) return;
  const match =
    /^(v2-[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.([\w-]{40,480})\.([\w-]{43})$/.exec(
      token,
    );
  if (!match) return;
  const [, code, sealed, signature] = match;
  // Only a used alert can be rejoined, and only while its record is kept.
  // A withdrawal or an erasure deletes the row and ends the link with it.
  const row = d.one(
    "SELECT shop,id,code FROM alerts WHERE code=? AND sent IS NOT NULL",
    code,
  );
  if (
    !row ||
    !verifyLink(env, "signup", ["rejoin", row.shop, code, sealed], signature)
  )
    return;
  try {
    const { email } = v.open(row.shop, b64(sealed));
    if (typeof email !== "string") return;
    return { ...row, email };
  } catch {
    return;
  }
}

const escape = (value) =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
// Add the rejoin link to a new restock message. Called once per alert, before
// the message is stored for retries, so a retry repeats the identical body.
export function withRejoin(d, v, env, shop, row, email, message) {
  const policy = signupPolicy(d, env, shop);
  if (!policy?.rejoin || !env.APP_URL) return message;
  const language = pageLanguage(
    env,
    d.one(
      "SELECT locale FROM mail_languages WHERE shop=? AND code=?",
      shop,
      row.code,
    )?.locale,
  );
  const link = rejoinLink(env, v, shop, row.code, email);
  const { rejoinLine, rejoinLink: label } = wordsIn(language);
  return {
    ...message,
    text: message.text + "\n\n" + rejoinLine + "\n" + link,
    ...(typeof message.html === "string"
      ? {
          html:
            message.html +
            "<p>" +
            escape(rejoinLine) +
            ' <a href="' +
            escape(link) +
            '">' +
            escape(label) +
            "</a></p>",
        }
      : {}),
  };
}

// Customer erasure: everything held for one address.
export function eraseRecipient(d, shop, recipient) {
  for (const table of ["signup_pending", "signup_profiles", "signup_customers"])
    d.run(`DELETE FROM ${table} WHERE shop=? AND recipient=?`, shop, recipient);
}

// Retention. Bounded per pass; true means rows may remain.
export function expireSignup(d, shop, now = Date.now()) {
  const purge = (table, where, ...values) =>
    d.run(
      `DELETE FROM ${table} WHERE shop=? AND rowid IN(
        SELECT rowid FROM ${table} WHERE shop=? AND ${where} LIMIT 500)`,
      shop,
      shop,
      ...values,
    ).changes === 500;
  const more = [
    purge("signup_pending", "created<=?", now - pendingRetention),
    // A name follows its alert. The trigger removes it with the alert; this
    // is the backstop, at the longest time an alert can live.
    purge(
      "signup_profiles",
      "consent IS NULL AND (created<=? OR NOT EXISTS(SELECT 1 FROM alerts a WHERE a.shop=signup_profiles.shop AND a.code=signup_profiles.code))",
      now - alertPending - alertClosed,
    ),
    purge("signup_profiles", "created<=?", now - consentRetention),
    // A synced customer's row is needed for as long as the consent it
    // carries is on record, to mirror a later unsubscribe. Every other row
    // goes after 30 days.
    purge(
      "signup_customers",
      "updated<=? AND (state<>'done' OR NOT EXISTS(SELECT 1 FROM signup_profiles p WHERE p.shop=signup_customers.shop AND p.recipient=signup_customers.recipient AND p.consent IS NOT NULL))",
      now - customerRetention,
    ),
    purge("signup_customers", "updated<=?", now - consentRetention),
  ];
  return more.includes(true);
}
