// Rendering of merchant HTML templates. Every failure path returns the
// message the app would have sent without this feature.
import { z } from "zod";
import {
  escapeHtml,
  fill,
  inert,
  missing,
  sanitize,
  variables,
} from "./sanitize.js";
import { t } from "../i18n/t.js";
import { translations } from "../order-mail/copy.js";

export const locales = ["en", "fr", "es"];

// Mandatory copy is generated here, never typed by the merchant.
// `manage` is the fallback for a message without the buyer's own link
// (cancellation feature absent or off). With a link the block says that the
// buyer cancels alone (manageCopy below) and never names the store's
// contact details or Shopify's "Cancel items" request.
export const copy = {
  en: {
    original: "originally",
    manage:
      "For cancellation options before shipping, open your order confirmation and select Cancel items if available, or contact the store with your order number.",
    manageLink: "Manage or cancel your preorder",
  },
  fr: {
    original: "date initiale",
    manage:
      "Pour demander une annulation avant l’expédition, ouvrez la confirmation de commande et sélectionnez Annuler des articles si cette option est disponible, ou contactez la boutique avec votre numéro de commande.",
    manageLink: "Gérer ou annuler votre précommande",
  },
  es: {
    original: "fecha inicial",
    manage:
      "Para solicitar la cancelación antes del envío, abre la confirmación del pedido y selecciona Cancelar artículos si está disponible, o contacta con la tienda indicando el número de pedido.",
    manageLink: "Gestionar o cancelar tu pedido anticipado",
  },
};

// The mandatory {{manage}} block. With a link: the self-service sentence of
// the confirmation email, or for a delay of more than 30 days the
// cancel-and-refund offer of the delay notice, then the link.
export function manageCopy(locale, { manage, late } = {}) {
  const l = copy[locale];
  if (!manage) return { text: l.manage, link: null, label: l.manageLink };
  return late
    ? {
        text: t(locale, "mail.late"),
        link: manage,
        label: t(locale, "mail.lateManage"),
      }
    : { text: translations[locale].cancel, link: manage, label: l.manageLink };
}

const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const httpsUrl = (value) => {
  if (
    typeof value !== "string" ||
    value.length > 2000 ||
    !/^https:\/\//.test(value) ||
    !URL.canParse(value)
  )
    throw Error("Unsupported transactional URL");
  return value;
};
function longDate(locale, iso) {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(new Date(day.parse(iso) + "T12:00:00Z"));
}
const line = (value) =>
  String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .slice(0, 300);

// Raw (unescaped) values for one message. Throws when the context lacks
// something the kind needs.
function rawValues(shop, kind, locale, context) {
  const l = copy[locale];
  if (kind === "restock")
    return {
      shop_name: shop,
      product_title: line(context.title),
      product_url: httpsUrl(context.variantLink),
      unsubscribe_url: httpsUrl(context.forget),
    };
  if (!Array.isArray(context.lines) || !context.lines.length)
    throw Error("Missing order lines");
  const items = context.lines.map((x) => {
    const when = x.original ?? x.when;
    return (
      line(x.count) +
      " × " +
      line(x.title) +
      (when
        ? " (" +
          (x.original ? l.original + " " : "") +
          longDate(locale, when) +
          ")"
        : "")
    );
  });
  return {
    shop_name: shop,
    order_name: line(context.order),
    ship_date: context.when ? longDate(locale, context.when) + " (UTC)" : "",
    items,
    manage: manageCopy(locale, {
      manage: context.manage ? httpsUrl(context.manage) : null,
      late: context.late === true,
    }),
  };
}

function htmlValues(raw) {
  const out = {};
  for (const [name, value] of Object.entries(raw)) {
    if (name === "items") out.items = value.map(escapeHtml).join("<br>");
    else if (name === "manage")
      out.manage =
        escapeHtml(value.text) +
        (value.link
          ? ' <a href="' +
            escapeHtml(value.link) +
            '">' +
            escapeHtml(value.label) +
            "</a>"
          : "");
    else out[name] = escapeHtml(value);
  }
  return out;
}

export const subjectSchema = z
  .string()
  .max(150)
  .regex(/^[^\x00-\x1f\x7f<>]*$/);
const subjectNames = {
  restock: ["shop_name", "product_title"],
  delay: ["shop_name", "order_name", "ship_date"],
  confirmation: ["shop_name", "order_name", "ship_date"],
};
export function subjectProblems(subject, kind) {
  return [...subject.matchAll(/\{\{\s*([a-z_]{1,40})\s*\}\}/g)]
    .map((m) => m[1])
    .filter((name) => !subjectNames[kind].includes(name));
}
function renderSubject(subject, kind, raw) {
  const text = subject
    .replace(/\{\{\s*([a-z_]{1,40})\s*\}\}/g, (match, name) => {
      if (!subjectNames[kind].includes(name))
        throw Error("Unknown subject value");
      return raw[name];
    })
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim()
    .slice(0, 200);
  if (!text) throw Error("Empty subject");
  return text;
}

// Check a template as it will be sent. Returns { html, removed, unknown,
// missing }. `html` is the only form that is ever stored or sent.
export function inspect(source, kind, shop) {
  const cleaned = sanitize(source, kind, shop);
  return { ...cleaned, missing: missing(cleaned.html, kind) };
}

// Render one stored template. Throws on any problem. The stored HTML is
// sanitised again on every send, so a row altered in the database cannot
// carry anything the sanitiser would refuse, or lose a required element.
export function render(stored, subject, shop, kind, locale, context) {
  const checked = inspect(stored, kind, shop);
  if (checked.missing.length || checked.unknown.length)
    throw Error("Template lost a required element");
  const raw = rawValues(shop, kind, locale, context);
  const html =
    '<div lang="' +
    locale +
    '">' +
    fill(checked.html, htmlValues(raw)) +
    "</div>";
  if (html.length > 400000) throw Error("Rendered template too large");
  return {
    html,
    ...(subject ? { subject: renderSubject(subject, kind, raw) } : {}),
  };
}

export function sampleContext(kind) {
  if (kind === "restock")
    return {
      title: "Example · Medium",
      variantLink: "https://example.test/products/sample?variant=101",
      forget: "https://example.test/withdraw",
    };
  return {
    order: "#1001",
    when: "2099-01-08",
    lines: [
      kind === "delay"
        ? { count: 1, title: "Example · Medium", original: "2099-01-01" }
        : { count: 1, title: "Example · Medium", when: "2099-01-08" },
    ],
    manage: "https://example.test/manage",
  };
}

// A self-contained document for a sandboxed frame: no script, no remote
// content, no working links.
export function previewDocument(stored, subject, shop, kind, locale) {
  const result = render(
    stored,
    subject,
    shop,
    kind,
    locale,
    sampleContext(kind),
  );
  return {
    subject: result.subject ?? null,
    html:
      '<!doctype html><html><head><meta charset="utf-8">' +
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; style-src 'unsafe-inline'\">" +
      '<meta name="referrer" content="no-referrer"></head>' +
      '<body style="margin:0;padding:16px;background:#fff;color:#222;font:16px/1.5 system-ui,sans-serif">' +
      inert(result.html) +
      "</body></html>",
  };
}

function liveTemplate(d, shop, kind, requested) {
  const rows = d.all(
    "SELECT locale,live,live_subject FROM html_templates WHERE shop=? AND kind=? AND live IS NOT NULL",
    shop,
    kind,
  );
  const usable = rows.filter((x) => locales.includes(x.locale));
  // The same order as the built-in designs (`published` in mail.js): the
  // buyer's language, the shop's default mail language, then English.
  let fallback;
  try {
    fallback = d.one(
      "SELECT locale FROM mail_designs WHERE shop=? AND kind=? AND is_default=1",
      shop,
      kind,
    )?.locale;
  } catch {
    // No built-in designs in this build.
  }
  for (const locale of new Set([requested, fallback, "en"])) {
    const row = usable.find((x) => x.locale === locale);
    if (row) return row;
  }
  // A shop that publishes a single language means it for everyone. Many
  // delay and confirmation messages carry no buyer language at all.
  return usable.length === 1 ? usable[0] : null;
}

// The hook for the send paths. `base` is the message that would be sent
// without this feature (built-in copy or the built-in design). The plain
// text part is always kept from `base`, so every required notice is present
// in text whatever the HTML looks like. Never throws.
//
//   kind "restock":      context { code, title, variantLink, forget }
//   kind "delay":        context { order, when, lines:[{count,title,original}], manage? }
//   kind "confirmation": context { order, when?, lines:[{count,title,when?}], manage?, locale? }
export function applyHtmlTemplate(d, shop, env, kind, context, base) {
  if (env.FEATURE_HTML_TEMPLATES !== "1") return base;
  try {
    if (!Object.hasOwn(variables, kind)) return base;
    let requested = context.locale;
    if (kind === "restock" && context.code)
      requested = d.one(
        "SELECT locale FROM mail_languages WHERE shop=? AND code=?",
        shop,
        context.code,
      )?.locale;
    const row = liveTemplate(d, shop, kind, requested);
    if (!row) return base;
    return {
      ...base,
      ...render(row.live, row.live_subject, shop, kind, row.locale, context),
    };
  } catch {
    // Any render error: the built-in message goes out instead.
    return base;
  }
}
