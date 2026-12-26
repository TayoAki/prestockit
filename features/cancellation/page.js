// The buyer portal page and every string a buyer or merchant reads from this
// feature. English, French and Spanish are below. The buyer page also ships
// in the other 21 languages of features/i18n (./locales/<code>.json, machine
// translated, see docs/translations.md); they are offered only with
// FEATURE_I18N=1. The merchant notice (mail*) stays in the three languages.
// All values that come from Shopify are escaped. Nothing here is logged.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  enabled,
  locales,
  machineTranslated,
  pageAttributes,
} from "../i18n/t.js";

export const languages = ["en", "fr", "es"];
// The languages the buyer page may answer in for this application.
export const pageLanguages = (env) => (enabled(env) ? locales : languages);

const copy = {
  en: {
    order: "Order {name}",
    reviewTitle: "Manage your preorder",
    reviewText:
      "You can cancel the preorder items below yourself. The refund goes back to your original payment method.",
    items: "Preorder items",
    quantity: "Quantity: {count}",
    ships: "Expected to ship {date}",
    shipsUnknown: "Ship date to be confirmed",
    refund: "Refund amount",
    wholeOrder: "Your whole order will be cancelled.",
    partOrder:
      "Estimated. Only these items are cancelled. The rest of your order stays as it is.",
    start: "Cancel preorder",
    confirmTitle: "Cancel this preorder?",
    confirmText:
      "This cannot be undone. The items below will be cancelled and {amount} will be refunded to your original payment method.",
    confirmButton: "Yes, cancel and refund",
    keep: "Keep my preorder",
    doneTitle: "Preorder cancelled",
    doneRefunded:
      "Your preorder is cancelled and {amount} has been refunded to your original payment method. It can take a few business days to appear on your statement.",
    donePending:
      "Your preorder is cancelled. Your refund of {amount} is on its way to your original payment method.",
    doneNothing:
      "Your preorder is cancelled. Nothing had been charged for these items, so there is nothing to refund.",
    doneReview:
      "Your preorder is cancelled. We could not confirm your refund of {amount}. The store needs to check it.",
    alreadyTitle: "Already cancelled",
    alreadyText:
      "This order was already cancelled. There is nothing more to do.",
    ineligibleTitle: "This preorder can no longer be cancelled here",
    fulfilled: "These items have already shipped or are being shipped.",
    no_preorder: "This order has no preorder items left to cancel.",
    unavailable: "This order cannot be changed here right now.",
    progressTitle: "Cancellation in progress",
    progressText:
      "We are cancelling your preorder. This usually takes less than a minute.",
    again: "Check again",
    retry:
      "We could not complete the cancellation. Nothing was changed. Please try again. If it keeps failing, contact the store with your order number.",
    invalidTitle: "This link is not valid",
    invalidText:
      "It may have expired. Use the link in your most recent order email, or open the order in your customer account.",
    errorTitle: "Something went wrong",
    errorText:
      "We could not reach the store right now. Nothing was changed. Please try again in a moment.",
    mailSubject: "A buyer cancelled a preorder ({name})",
    mailStaffSubject: "Check the refund for a cancelled preorder ({name})",
    mailStaffFull:
      "Order {name} was cancelled from PreStockIt by your team. The whole order was cancelled and restocked.",
    mailStaffPartial:
      "The preorder items on order {name} were cancelled from PreStockIt by your team. Those items were removed and restocked. The rest of the order is unchanged.",
    mailFull:
      "A buyer cancelled order {name} from the PreStockIt preorder page. The whole order was cancelled and restocked.",
    mailPartial:
      "A buyer cancelled the preorder items on order {name} from the PreStockIt preorder page. Those items were removed and restocked. The rest of the order is unchanged.",
    mailRefunded:
      "Refunded to the original payment method: {amount}. No action is needed.",
    mailNothing: "Nothing had been paid for these items. No action is needed.",
    mailReview:
      "Action needed: the refund of {amount} could not be confirmed. Open the order in Shopify admin and check that the buyer has been refunded.",
    mailFooter:
      "Buyers can cancel a preorder themselves until it is fulfilled. This is required for preorder apps in the Shopify App Store.",
  },
  fr: {
    order: "Commande {name}",
    reviewTitle: "Gérer votre précommande",
    reviewText:
      "Vous pouvez annuler vous-même les articles en précommande ci-dessous. Le remboursement est effectué sur votre moyen de paiement d’origine.",
    items: "Articles en précommande",
    quantity: "Quantité : {count}",
    ships: "Expédition prévue le {date}",
    shipsUnknown: "Date d’expédition à confirmer",
    refund: "Montant remboursé",
    wholeOrder: "Toute votre commande sera annulée.",
    partOrder:
      "Estimation. Seuls ces articles sont annulés. Le reste de votre commande ne change pas.",
    start: "Annuler la précommande",
    confirmTitle: "Annuler cette précommande ?",
    confirmText:
      "Cette action est définitive. Les articles ci-dessous seront annulés et {amount} seront remboursés sur votre moyen de paiement d’origine.",
    confirmButton: "Oui, annuler et rembourser",
    keep: "Conserver ma précommande",
    doneTitle: "Précommande annulée",
    doneRefunded:
      "Votre précommande est annulée et {amount} ont été remboursés sur votre moyen de paiement d’origine. Le remboursement peut mettre quelques jours ouvrés à apparaître sur votre relevé.",
    donePending:
      "Votre précommande est annulée. Votre remboursement de {amount} est en cours vers votre moyen de paiement d’origine.",
    doneNothing:
      "Votre précommande est annulée. Rien n’avait été débité pour ces articles, il n’y a donc rien à rembourser.",
    doneReview:
      "Votre précommande est annulée. Nous n’avons pas pu confirmer votre remboursement de {amount}. La boutique doit le vérifier.",
    alreadyTitle: "Déjà annulée",
    alreadyText: "Cette commande a déjà été annulée. Vous n’avez rien à faire.",
    ineligibleTitle: "Cette précommande ne peut plus être annulée ici",
    fulfilled:
      "Ces articles ont déjà été expédiés ou sont en cours d’expédition.",
    no_preorder:
      "Cette commande ne contient plus d’article en précommande à annuler.",
    unavailable: "Cette commande ne peut pas être modifiée ici pour le moment.",
    progressTitle: "Annulation en cours",
    progressText:
      "Nous annulons votre précommande. Cela prend généralement moins d’une minute.",
    again: "Vérifier à nouveau",
    retry:
      "Nous n’avons pas pu finaliser l’annulation. Rien n’a été modifié. Veuillez réessayer. Si le problème persiste, contactez la boutique en indiquant votre numéro de commande.",
    invalidTitle: "Ce lien n’est pas valide",
    invalidText:
      "Il a peut-être expiré. Utilisez le lien de votre dernier e-mail de commande ou ouvrez la commande dans votre compte client.",
    errorTitle: "Une erreur s’est produite",
    errorText:
      "Nous n’avons pas pu joindre la boutique. Rien n’a été modifié. Veuillez réessayer dans un instant.",
    mailSubject: "Un client a annulé une précommande ({name})",
    mailStaffSubject:
      "Vérifiez le remboursement d’une précommande annulée ({name})",
    mailStaffFull:
      "La commande {name} a été annulée depuis PreStockIt par votre équipe. Toute la commande a été annulée et remise en stock.",
    mailStaffPartial:
      "Les articles en précommande de la commande {name} ont été annulés depuis PreStockIt par votre équipe. Ces articles ont été retirés et remis en stock. Le reste de la commande ne change pas.",
    mailFull:
      "Un client a annulé la commande {name} depuis la page de précommande PreStockIt. Toute la commande a été annulée et remise en stock.",
    mailPartial:
      "Un client a annulé les articles en précommande de la commande {name} depuis la page de précommande PreStockIt. Ces articles ont été retirés et remis en stock. Le reste de la commande ne change pas.",
    mailRefunded:
      "Remboursé sur le moyen de paiement d’origine : {amount}. Aucune action n’est nécessaire.",
    mailNothing:
      "Rien n’avait été payé pour ces articles. Aucune action n’est nécessaire.",
    mailReview:
      "Action requise : le remboursement de {amount} n’a pas pu être confirmé. Ouvrez la commande dans l’interface administrateur Shopify et vérifiez que le client a bien été remboursé.",
    mailFooter:
      "Les clients peuvent annuler eux-mêmes une précommande tant qu’elle n’est pas expédiée. C’est une exigence pour les applications de précommande du Shopify App Store.",
  },
  es: {
    order: "Pedido {name}",
    reviewTitle: "Gestiona tu reserva",
    reviewText:
      "Puedes cancelar tú mismo los artículos reservados que aparecen abajo. El reembolso se envía a tu método de pago original.",
    items: "Artículos reservados",
    quantity: "Cantidad: {count}",
    ships: "Envío previsto el {date}",
    shipsUnknown: "Fecha de envío por confirmar",
    refund: "Importe del reembolso",
    wholeOrder: "Se cancelará todo tu pedido.",
    partOrder:
      "Estimación. Solo se cancelan estos artículos. El resto de tu pedido no cambia.",
    start: "Cancelar reserva",
    confirmTitle: "¿Cancelar esta reserva?",
    confirmText:
      "Esta acción no se puede deshacer. Los artículos de abajo se cancelarán y se reembolsarán {amount} a tu método de pago original.",
    confirmButton: "Sí, cancelar y reembolsar",
    keep: "Conservar mi reserva",
    doneTitle: "Reserva cancelada",
    doneRefunded:
      "Tu reserva está cancelada y se han reembolsado {amount} a tu método de pago original. Puede tardar unos días hábiles en aparecer en tu extracto.",
    donePending:
      "Tu reserva está cancelada. Tu reembolso de {amount} está en camino a tu método de pago original.",
    doneNothing:
      "Tu reserva está cancelada. No se había cobrado nada por estos artículos, así que no hay nada que reembolsar.",
    doneReview:
      "Tu reserva está cancelada. No pudimos confirmar tu reembolso de {amount}. La tienda debe revisarlo.",
    alreadyTitle: "Ya está cancelado",
    alreadyText:
      "Este pedido ya estaba cancelado. No tienes que hacer nada más.",
    ineligibleTitle: "Esta reserva ya no se puede cancelar aquí",
    fulfilled: "Estos artículos ya se han enviado o se están enviando.",
    no_preorder: "Este pedido ya no tiene artículos reservados que cancelar.",
    unavailable: "Este pedido no se puede modificar aquí en este momento.",
    progressTitle: "Cancelación en curso",
    progressText:
      "Estamos cancelando tu reserva. Normalmente tarda menos de un minuto.",
    again: "Comprobar de nuevo",
    retry:
      "No hemos podido completar la cancelación. No se ha cambiado nada. Inténtalo de nuevo. Si sigue fallando, contacta con la tienda e indica tu número de pedido.",
    invalidTitle: "Este enlace no es válido",
    invalidText:
      "Puede que haya caducado. Usa el enlace de tu último correo del pedido o abre el pedido en tu cuenta de cliente.",
    errorTitle: "Algo ha salido mal",
    errorText:
      "No hemos podido contactar con la tienda. No se ha cambiado nada. Inténtalo de nuevo en un momento.",
    mailSubject: "Un comprador ha cancelado una reserva ({name})",
    mailStaffSubject:
      "Comprueba el reembolso de una reserva cancelada ({name})",
    mailStaffFull:
      "Tu equipo ha cancelado el pedido {name} desde PreStockIt. Se ha cancelado todo el pedido y se ha repuesto el inventario.",
    mailStaffPartial:
      "Tu equipo ha cancelado los artículos reservados del pedido {name} desde PreStockIt. Esos artículos se han retirado y repuesto. El resto del pedido no cambia.",
    mailFull:
      "Un comprador ha cancelado el pedido {name} desde la página de reservas de PreStockIt. Se ha cancelado todo el pedido y se ha repuesto el inventario.",
    mailPartial:
      "Un comprador ha cancelado los artículos reservados del pedido {name} desde la página de reservas de PreStockIt. Esos artículos se han retirado y repuesto. El resto del pedido no cambia.",
    mailRefunded:
      "Reembolsado al método de pago original: {amount}. No tienes que hacer nada.",
    mailNothing:
      "No se había pagado nada por estos artículos. No tienes que hacer nada.",
    mailReview:
      "Acción necesaria: no se ha podido confirmar el reembolso de {amount}. Abre el pedido en el panel de control de Shopify y comprueba que el comprador ha recibido el reembolso.",
    mailFooter:
      "Los compradores pueden cancelar una reserva por su cuenta hasta que se envía. Es un requisito para las aplicaciones de reservas de la Shopify App Store.",
  },
};
// A translated table holds the buyer page keys only. English fills the rest
// (the merchant notice), so every table has every key.
for (const lang of machineTranslated)
  copy[lang] = {
    ...copy.en,
    ...JSON.parse(
      readFileSync(new URL("./locales/" + lang + ".json", import.meta.url)),
    ),
  };
export const strings = (lang, allowed = languages) =>
  copy[allowed.includes(lang) ? lang : "en"];

const escape = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const fill = (text, values) =>
  text.replace(/\{(\w+)\}/g, (_, key) => values[key] ?? "");

export function formatMoney(lang, refund) {
  try {
    return new Intl.NumberFormat(lang, {
      style: "currency",
      currency: refund.currencyCode,
    }).format(Number(refund.amount));
  } catch {
    return refund.amount + " " + refund.currencyCode;
  }
}
function formatDate(lang, date) {
  return new Intl.DateTimeFormat(lang, {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(new Date(date + "T12:00:00Z"));
}

// Measured contrast ratios: body text #142c36 on white 14.5:1, muted
// #425859 on white 7.6:1 and on #f2f6f4 6.9:1, white on #13523f 9.1:1 and
// on #9c2b2b 7.5:1, links #0f5c8a 7.2:1, header #12674f 6.8:1. WCAG AA
// needs 4.5:1.
export const style = `
*{box-sizing:border-box}
body{margin:0;background:#f2f6f4;color:#142c36;font:1rem/1.55 system-ui,sans-serif}
main{width:min(32rem,92%);margin:clamp(1.5rem,10vh,6rem) auto;padding:clamp(1rem,6vw,2.5rem);background:#fff;border:1px solid #cfddd7;border-radius:1.25rem;overflow-wrap:anywhere}
header{color:#12674f;font-weight:700;letter-spacing:-.02em}
h1{font-size:clamp(1.5rem,6vw,2rem);line-height:1.2;letter-spacing:-.03em;margin:1.4rem 0 .6rem}
h2{font-size:1.05rem;margin:1.5rem 0 .4rem}
p{margin:.75rem 0}
ul{list-style:none;margin:0;padding:0;border-top:1px solid #cfddd7}
li{padding:.7rem 0;border-bottom:1px solid #cfddd7}
li strong{display:block}
li span,small,.muted{color:#425859;font-size:.925rem}
li span{display:block}
dl{margin:1.2rem 0;padding:.9rem 1rem;background:#f2f6f4;border-radius:.65rem}
dt{font-size:.925rem;color:#425859}
dd{margin:0;font-size:1.35rem;font-weight:700}
.notice{padding:.8rem 1rem;border:2px solid #9c2b2b;border-radius:.65rem;background:#fdf3f3}
form{margin:1.4rem 0 .8rem}
button,.action{display:block;width:100%;border:none;border-radius:.65rem;background:#13523f;color:#fff;padding:.85rem;min-height:48px;cursor:pointer;font:inherit;font-weight:650;text-align:center;text-decoration:none}
button:hover,.action:hover{background:#0b392b}
.danger{background:#9c2b2b}
.danger:hover{background:#7a1f1f}
a{color:#0f5c8a}
.quiet{display:block;text-align:center;padding:.85rem;min-height:48px;font-weight:650}
button:focus-visible,a:focus-visible{outline:3px solid #174da7;outline-offset:3px}`;
export const policy =
  "default-src 'none'; style-src 'sha256-" +
  createHash("sha256").update(style).digest("base64") +
  "'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'";

function lineList(t, lang, lines) {
  if (!lines?.length) return "";
  return (
    `<h2 id="items">${escape(t.items)}</h2><ul aria-labelledby="items">` +
    lines
      .map(
        (line) =>
          `<li><strong>${escape(line.title)}</strong><span>${escape(fill(t.quantity, { count: line.quantity }))}</span><span>${escape(line.shipDate ? fill(t.ships, { date: formatDate(lang, line.shipDate) }) : t.shipsUnknown)}</span></li>`,
      )
      .join("") +
    "</ul>"
  );
}

// view: { kind, path, lang, explicit, name, shopName, lines, refund, mode,
//         refundState, reason, retry, languages }
// kind: review | confirm | done | already | ineligible | progress | invalid | error
// languages: the list the page may use (pageLanguages(env)). Without it the
// page knows the three original languages, as before.
export function render(view) {
  const wide = view.languages === locales;
  const lang = (wide ? locales : languages).includes(view.lang)
    ? view.lang
    : "en";
  const t = copy[lang];
  const query = view.explicit ? "?lang=" + lang : "";
  const path = escape(view.path ?? "");
  const money = view.refund ? formatMoney(lang, view.refund) : "";
  let title;
  let body = "";
  if (view.kind === "review" || view.kind === "confirm") {
    const confirm = view.kind === "confirm";
    title = confirm ? t.confirmTitle : t.reviewTitle;
    body =
      (view.retry
        ? `<p class="notice" role="alert">${escape(t.retry)}</p>`
        : "") +
      `<p>${escape(confirm ? fill(t.confirmText, { amount: money }) : t.reviewText)}</p>` +
      lineList(t, lang, view.lines) +
      `<dl><dt>${escape(t.refund)}</dt><dd>${escape(money)}</dd></dl>` +
      `<p class="muted">${escape(view.mode === "full" ? t.wholeOrder : t.partOrder)}</p>` +
      (confirm
        ? `<form method="post" action="${path}${query}"><button type="submit" class="danger">${escape(t.confirmButton)}</button></form><a class="quiet" href="${path}${query}">${escape(t.keep)}</a>`
        : `<p><a class="action danger" href="${path}?confirm=1${view.explicit ? "&amp;lang=" + lang : ""}">${escape(t.start)}</a></p>`);
  } else if (view.kind === "done") {
    title = t.doneTitle;
    const text =
      view.refundState === "review"
        ? t.doneReview
        : view.refundState === "pending"
          ? t.donePending
          : view.refundState === "verified"
            ? t.doneRefunded
            : t.doneNothing;
    body = `<p role="status">${escape(fill(text, { amount: money }))}</p>`;
  } else if (view.kind === "already") {
    title = t.alreadyTitle;
    body = `<p role="status">${escape(t.alreadyText)}</p>`;
  } else if (view.kind === "ineligible") {
    title = t.ineligibleTitle;
    body =
      `<p role="status">${escape(t[view.reason] ?? t.unavailable)}</p>` +
      lineList(t, lang, view.lines);
  } else if (view.kind === "progress") {
    title = t.progressTitle;
    body = `<p role="status">${escape(t.progressText)}</p><p><a class="action" href="${path}${query}">${escape(t.again)}</a></p>`;
  } else if (view.kind === "invalid") {
    title = t.invalidTitle;
    body = `<p>${escape(t.invalidText)}</p>`;
  } else {
    title = t.errorTitle;
    body =
      `<p role="alert">${escape(t.errorText)}</p>` +
      (path
        ? `<p><a class="action" href="${path}${query}">${escape(t.again)}</a></p>`
        : "");
  }
  const order = view.name
    ? `<p class="muted">${escape(fill(t.order, { name: view.name }))}</p>`
    : "";
  return `<!doctype html><html ${wide ? pageAttributes(lang) : `lang="${lang}"`}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><title>${escape(title)} · ${escape(view.shopName || "PreStockIt")}</title><style>${style}</style></head><body><main><header>${escape(view.shopName || "PreStockIt")}</header><h1>${escape(title)}</h1>${order}${body}</main></body></html>`;
}

// The merchant notice. Built only from the stored request, so a retry sends
// the identical message.
export function notice(lang, row, name) {
  const t = strings(lang);
  const money = formatMoney(lang, {
    amount: row.refund_amount,
    currencyCode: row.currency,
  });
  const outcome =
    row.state === "review"
      ? t.mailReview
      : row.refund_state === "verified"
        ? t.mailRefunded
        : t.mailNothing;
  // A cancellation the merchant's own team started (features/fulfillment).
  // The team already saw the result, so this is only sent when the refund
  // needs a check, and without the note about buyer self-service.
  const staff = row.source === "merchant";
  return {
    subject: fill(staff ? t.mailStaffSubject : t.mailSubject, { name }).replace(
      /[\x00-\x1f\x7f]/g,
      " ",
    ),
    text: [
      fill(
        row.mode === "full"
          ? staff
            ? t.mailStaffFull
            : t.mailFull
          : staff
            ? t.mailStaffPartial
            : t.mailPartial,
        { name },
      ),
      fill(outcome, { amount: money }),
      ...(staff ? [] : [t.mailFooter]),
    ].join("\n\n"),
  };
}
