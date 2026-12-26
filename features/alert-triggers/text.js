// Buyer-facing copy for the alert-triggers feature, in English, French and
// Spanish. Fixed strings only: the product title and the links are the only
// interpolated values, and both are escaped for the HTML part.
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
  const l = copy[locales.includes(locale) ? locale : "en"];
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
