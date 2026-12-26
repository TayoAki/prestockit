// Buyer-facing copy for the alert-triggers feature, in English, French and
// Spanish. Fixed strings only: the product title and the links are the only
// interpolated values, and both are escaped for the HTML part.
import { enabled, locales as wideLocales, resolveLocale } from "../i18n/t.js";
import { pick, shopLanguage } from "../i18n/buyer.js";
import { triggersCopy } from "../i18n/notify.js";

const copy = {
  en: {
    followup: {
      subject: (title) => "Still available: " + title,
      lead: (title) =>
        title +
        " is still in stock. You asked to hear when it came back, so here is a reminder. Stock may change.",
      action: "View the product",
    },
    any: {
      subject: (title) => "An option is back: " + title,
      lead: (title) =>
        title +
        " is available again. You asked to hear when any option of this product returned. Stock may change.",
      action: "View the product",
    },
    launch: {
      subject: (title) => "Now available: " + title,
      lead: (title) =>
        title +
        " has just been published. You asked to hear when it became available.",
      action: "View the product",
    },
    confirm: {
      subject: "Confirm your waitlist request",
      lead: (title) =>
        "Confirm that you want one email when " +
        (title || "this product") +
        " is published in the online store.",
      anyLead: (title) =>
        "Confirm that you want one email when a sold-out option for " +
        (title || "this product") +
        " is back in stock.",
      anyDone:
        "You’ll get one email when a sold-out option for this product is back in stock.",
      steps:
        "Open the confirmation link, then select “Confirm request” on the page.",
      expires:
        "The link works for 48 hours. If you did not ask for this, ignore this email and nothing else will be sent.",
      action: "Open confirmation page",
      page: [
        "Confirm waitlist request",
        "Confirm request",
        "Request confirmed",
        "You’ll get one email when this product is published in the online store.",
        "This link is no longer valid",
        "It was already used or has expired. Sign up again on the product page.",
      ],
    },
    check: "Check your email.",
    remove: "Stop these emails and remove your details:",
    page: [
      "Remove waitlist request",
      "Remove this request and its saved details? Your other alerts and orders will stay the same.",
      "Remove request",
      "To keep the request, close this page.",
      "Request processed",
      "Any matching request has been removed. You can close this page.",
    ],
  },
  fr: {
    followup: {
      subject: (title) => "Toujours disponible : " + title,
      lead: (title) =>
        title +
        " est toujours en stock. Vous avez demandé à être averti de son retour : voici un rappel. Le stock peut changer.",
      action: "Voir le produit",
    },
    any: {
      subject: (title) => "Une option est de retour : " + title,
      lead: (title) =>
        title +
        " est de nouveau disponible. Vous avez demandé à être averti du retour de n’importe quelle option de ce produit. Le stock peut changer.",
      action: "Voir le produit",
    },
    launch: {
      subject: (title) => "Désormais disponible : " + title,
      lead: (title) =>
        title +
        " vient d’être publié. Vous avez demandé à être averti de sa disponibilité.",
      action: "Voir le produit",
    },
    confirm: {
      subject: "Confirmez votre demande de liste d’attente",
      lead: (title) =>
        "Confirmez que vous souhaitez recevoir un e-mail lors de la publication de " +
        (title || "ce produit") +
        " sur la boutique en ligne.",
      anyLead: (title) =>
        "Confirmez que vous souhaitez recevoir un e-mail dès qu’une option en rupture de stock pour " +
        (title || "ce produit") +
        " sera de nouveau disponible.",
      anyDone:
        "Vous recevrez un e-mail dès qu’une option en rupture de stock pour ce produit sera de nouveau disponible.",
      steps:
        "Ouvrez le lien de confirmation, puis sélectionnez « Confirmer la demande » sur la page.",
      expires:
        "Le lien est valable 48 heures. Si vous n’êtes pas à l’origine de cette demande, ignorez cet e-mail : rien d’autre ne sera envoyé.",
      action: "Ouvrir la page de confirmation",
      page: [
        "Confirmer la demande de liste d’attente",
        "Confirmer la demande",
        "Demande confirmée",
        "Vous recevrez un e-mail lors de la publication de ce produit sur la boutique en ligne.",
        "Ce lien n’est plus valable",
        "Il a déjà été utilisé ou a expiré. Inscrivez-vous à nouveau sur la page du produit.",
      ],
    },
    check: "Consultez votre boîte de réception.",
    remove: "Ne plus recevoir ces e-mails et supprimer vos données :",
    page: [
      "Supprimer la demande de liste d’attente",
      "Supprimer cette demande et ses données enregistrées ? Vos autres alertes et commandes resteront inchangées.",
      "Supprimer la demande",
      "Pour conserver la demande, fermez cette page.",
      "Demande traitée",
      "Toute demande correspondante a été supprimée. Vous pouvez fermer cette page.",
    ],
  },
  es: {
    followup: {
      subject: (title) => "Sigue disponible: " + title,
      lead: (title) =>
        title +
        " sigue en stock. Pediste que te avisáramos cuando volviera, así que aquí tienes un recordatorio. El stock puede cambiar.",
      action: "Ver el producto",
    },
    any: {
      subject: (title) => "Una opción ha vuelto: " + title,
      lead: (title) =>
        title +
        " vuelve a estar disponible. Pediste que te avisáramos cuando volviera cualquier opción de este producto. El stock puede cambiar.",
      action: "Ver el producto",
    },
    launch: {
      subject: (title) => "Ya disponible: " + title,
      lead: (title) =>
        title +
        " se acaba de publicar. Pediste que te avisáramos cuando estuviera disponible.",
      action: "Ver el producto",
    },
    confirm: {
      subject: "Confirma tu solicitud de lista de espera",
      lead: (title) =>
        "Confirma que quieres recibir un correo cuando se publique " +
        (title || "este producto") +
        " en la tienda en línea.",
      anyLead: (title) =>
        "Confirma que quieres recibir un correo cuando vuelva a estar disponible una opción agotada de " +
        (title || "este producto") +
        ".",
      anyDone:
        "Recibirás un correo cuando vuelva a estar disponible una opción agotada de este producto.",
      steps:
        "Abre el enlace de confirmación y pulsa «Confirmar solicitud» en la página.",
      expires:
        "El enlace funciona durante 48 horas. Si no lo solicitaste, ignora este correo y no se enviará nada más.",
      action: "Abrir la página de confirmación",
      page: [
        "Confirmar solicitud de lista de espera",
        "Confirmar solicitud",
        "Solicitud confirmada",
        "Recibirás un correo cuando se publique este producto en la tienda en línea.",
        "Este enlace ya no es válido",
        "Ya se usó o ha caducado. Regístrate de nuevo en la página del producto.",
      ],
    },
    check: "Revisa tu correo electrónico.",
    remove: "Deja de recibir estos correos y elimina tus datos:",
    page: [
      "Eliminar solicitud de lista de espera",
      "¿Quieres eliminar esta solicitud y sus datos guardados? Tus otros avisos y pedidos no cambiarán.",
      "Eliminar solicitud",
      "Para conservar la solicitud, cierra esta página.",
      "Solicitud procesada",
      "Si existía una solicitud asociada, se ha eliminado. Puedes cerrar esta página.",
    ],
  },
};

export const locales = Object.keys(copy);

// "fr-CA", "ES_mx" and an Accept-Language header all resolve to a supported
// language, with English as the fallback.
export function pickLocale(value) {
  if (typeof value !== "string" || value.length > 200) return "en";
  for (const part of value.split(",")) {
    const tag = part.trim().toLowerCase().split(/[-_;]/)[0];
    if (locales.includes(tag)) return tag;
  }
  return "en";
}

// The language a buyer's messages are written in. Without FEATURE_I18N it
// is one of the three above. With it: the language given at signup, in any
// of the app's languages, then the shop's primary language, then English
// (features/i18n/buyer.js). The emails then use features/i18n/notify.js.
export function mailLocale(env, d, shop, value) {
  return enabled(env)
    ? (pick(wideLocales, value) ?? shopLanguage(d, shop) ?? "en")
    : pickLocale(value);
}

const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

// Subjects may not carry control characters, and stay under the mail limit.
const line = (value) =>
  String(value)
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim()
    .slice(0, 190) || "-";

export function message(kind, locale, { title, link, remove }) {
  const l =
    triggersCopy(locale) ?? copy[locales.includes(locale) ? locale : "en"];
  const t = l[kind];
  const name = line(title).slice(0, 150);
  return {
    subject: line(t.subject(name)),
    text: t.lead(name) + "\n" + link + "\n\n" + l.remove + " " + remove,
    html:
      "<p>" +
      escape(t.lead(name)) +
      '</p><p><a href="' +
      escape(link) +
      '">' +
      escape(t.action) +
      '</a></p><p style="font-size:12px;color:#555">' +
      escape(l.remove) +
      ' <a href="' +
      escape(remove) +
      '">' +
      escape(remove) +
      "</a></p>",
  };
}

// The removal page. Nothing from the request is interpolated.
export function page(locale, done) {
  const l = locales.includes(locale) ? locale : "en";
  const [title, question, button, keep, processed, removed] = copy[l].page;
  return (
    '<!doctype html><html lang="' +
    l +
    '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
    escape(done ? processed : title) +
    "</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#1c1c1c}button{font:inherit;padding:.6rem 1rem;border-radius:6px;border:1px solid #173933;background:#173933;color:#fff}</style></head><body><main><h1>" +
    escape(done ? processed : title) +
    "</h1>" +
    (done
      ? "<p>" + escape(removed) + "</p>"
      : "<p>" +
        escape(question) +
        '</p><form method="post"><button type="submit">' +
        escape(button) +
        "</button></form><p>" +
        escape(keep) +
        "</p>") +
    "</main></body></html>"
  );
}

// The double opt-in message for a waitlist request. Sent to an address that
// nobody has verified yet, so it says nothing but the request itself.
export function confirmation(locale, { kind, title, link }) {
  const code = resolveLocale(locale) ?? "en";
  const translated = triggersCopy(code);
  const t = (translated ?? copy[code]).confirm;
  const product = title?.trim() ? line(title).slice(0, 150) : "";
  // Translated prompts present the optional product as a separate heading.
  const name = translated && product ? product + " —" : product;
  const lead = (kind === "any" ? t.anyLead(name) : t.lead(name)).trim();
  return {
    subject: t.subject,
    text: lead + "\n\n" + t.steps + "\n" + link + "\n\n" + t.expires,
    html:
      "<p>" +
      escape(lead) +
      "</p><p>" +
      escape(t.steps) +
      '</p><p><a href="' +
      escape(link) +
      '">' +
      escape(t.action) +
      "</a></p><p>" +
      escape(t.expires) +
      "</p>",
  };
}

// What the storefront shows after a signup that still needs confirming.
export function checkText(locale) {
  const translated = triggersCopy(locale);
  if (translated) return translated.confirm.steps;
  const l = copy[locales.includes(locale) ? locale : "en"];
  return l.check + " " + l.confirm.steps;
}

const shell = (l, title, body) =>
  '<!doctype html><html lang="' +
  l +
  '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
  escape(title) +
  "</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem;color:#1c1c1c}button{font:inherit;padding:.6rem 1rem;border-radius:6px;border:1px solid #173933;background:#173933;color:#fff}</style></head><body><main><h1>" +
  escape(title) +
  "</h1>" +
  body +
  "</main></body></html>";

// The confirmation page. state: "ask" (a button, because a mail scanner may
// fetch the link), "done" or "expired". Nothing from the request is used.
export function confirmPage(locale, state, kind) {
  const l = locales.includes(locale) ? locale : "en";
  const t = copy[l].confirm;
  const [title, button, done, doneText, expired, expiredText] = t.page;
  const question = kind === "any" ? t.anyLead("") : t.lead("");
  if (state === "ask")
    return shell(
      l,
      title,
      "<p>" +
        escape(question) +
        '</p><form method="post"><button type="submit">' +
        escape(button) +
        "</button></form>",
    );
  return state === "done"
    ? shell(
        l,
        done,
        "<p>" + escape(kind === "any" ? t.anyDone : doneText) + "</p>",
      )
    : shell(l, expired, "<p>" + escape(expiredText) + "</p>");
}

const reminders = {
  en: {
    offer: "Request optional stock reminders",
    detail: (n, h) =>
      `Receive up to ${n} additional emails about this item, at least ${h} hour(s) apart, while stock lasts. Use the removal link in any email to stop.`,
    address: "Email that received this alert",
    action: "Request reminders",
    done: "You requested reminders",
    mismatch: "Enter the email address that received this alert.",
  },
  fr: {
    offer: "Demander des rappels de stock",
    detail: (n, h) =>
      `Recevez jusqu’à ${n} e-mail(s) de rappel pour cet article, espacés d’au moins ${h} h, tant qu’il est en stock. Utilisez le lien de retrait dans chaque e-mail pour arrêter.`,
    address: "Adresse ayant reçu cette alerte",
    action: "Demander des rappels",
    done: "Rappels demandés",
    mismatch: "Saisissez l’adresse ayant reçu cette alerte.",
  },
  es: {
    offer: "Solicitar recordatorios de disponibilidad",
    detail: (n, h) =>
      `Recibe hasta ${n} correos adicionales sobre este artículo, separados por un mínimo de ${h} h, mientras haya existencias. Usa el enlace de baja de cualquier correo para detenerlos.`,
    address: "Correo que recibió el aviso",
    action: "Solicitar recordatorios",
    done: "Recordatorios solicitados",
    mismatch: "Ingresa la dirección que recibió el aviso.",
  },
};

export function appendReminder(mail, locale, link) {
  const label = reminders[locale].offer;
  mail.text += "\n\n" + label + "\n" + link;
  if (mail.html) {
    const block =
      '<p><a href="' + escape(link) + '">' + escape(label) + "</a></p>";
    mail.html = /<\/body>/i.test(mail.html)
      ? mail.html.replace(/<\/body>/i, block + "</body>")
      : mail.html + block;
  }
}

export function reminderPage(locale, state, row) {
  if (state === "expired") return confirmPage(locale, state);
  const t = reminders[locale];
  if (state === "done") return shell(locale, t.done, "");
  return shell(
    locale,
    t.offer,
    "<p>" +
      escape(t.detail(row.maximum, row.hours)) +
      "</p>" +
      (state === "mismatch"
        ? '<p role="alert">' + escape(t.mismatch) + "</p>"
        : "") +
      '<form method="post"><label>' +
      escape(t.address) +
      '<br><input name="email" type="email" maxlength="254" required autocomplete="email"></label><p><button type="submit">' +
      escape(t.action) +
      "</button></p></form>",
  );
}
