// Every text a buyer receives, and the consent wording shown at signup, in
// English, French and Spanish. Fixed strings: only the shop's display name,
// the product title, the order name, a date and our own link are inserted.
import { gsmSafe } from "./segments.js";

// Bump the version whenever the consent wording changes. The version a
// buyer agreed to is stored with the signup.
export const consentVersion = "sms-restock-v1";
export const consentText = {
  en: "I agree to receive one automated text message at this number when this item is back in stock. Message and data rates may apply. Reply STOP to opt out, HELP for help. Consent is not a condition of purchase.",
  fr: "J’accepte de recevoir un SMS automatique à ce numéro lorsque cet article sera de nouveau en stock. Des frais de messagerie et de données peuvent s’appliquer. Répondez STOP pour vous désabonner, HELP pour obtenir de l’aide. Ce consentement n’est pas une condition d’achat.",
  es: "Acepto recibir un mensaje de texto automático en este número cuando este artículo vuelva a estar disponible. Pueden aplicarse tarifas de mensajes y datos. Responde STOP para darte de baja o HELP para obtener ayuda. El consentimiento no es una condición de compra.",
};

export const language = (locale) => {
  const tag =
    typeof locale === "string" ? locale.slice(0, 2).toLowerCase() : "";
  return tag === "fr" || tag === "es" ? tag : "en";
};

const clip = (text, limit) => {
  const clean = String(text ?? "")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...clean].length > limit
    ? [...clean]
        .slice(0, limit - 3)
        .join("")
        .trimEnd() + "..."
    : clean;
};

const restock = {
  en: (brand, title, link) =>
    `${brand}: ${title} is back in stock. ${link} Reply STOP to opt out.`,
  fr: (brand, title, link) =>
    `${brand} : ${title} est de retour en stock. ${link} Répondez STOP pour vous désabonner.`,
  es: (brand, title, link) =>
    `${brand}: ${title} vuelve a estar disponible. ${link} Responde STOP para darte de baja.`,
};
export function restockText(locale, { brand, title, link }) {
  return gsmSafe(
    restock[language(locale)](clip(brand, 30), clip(title, 48), link),
  );
}

const confirm = {
  en: (brand, name, date) =>
    `${brand}: your preorder ${name} is confirmed.` +
    (date ? ` Estimated shipping: ${date}.` : "") +
    " Reply STOP to opt out.",
  fr: (brand, name, date) =>
    `${brand} : votre précommande ${name} est confirmée.` +
    (date ? ` Expédition estimée : ${date}.` : "") +
    " Répondez STOP pour vous désabonner.",
  es: (brand, name, date) =>
    `${brand}: tu pedido anticipado ${name} está confirmado.` +
    (date ? ` Envío estimado: ${date}.` : "") +
    " Responde STOP para darte de baja.",
};
export function confirmText(locale, { brand, name, eta }) {
  const lang = language(locale);
  let date = "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(eta ?? "")) {
    const value = new Date(eta + "T12:00:00Z");
    if (!Number.isNaN(+value))
      date = new Intl.DateTimeFormat(lang, {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      }).format(value);
  }
  return gsmSafe(confirm[lang](clip(brand, 30), clip(name, 20), date));
}

// Reply to HELP. The sender is shared by every store on the app, so the
// reply names the service, not one store.
const help = {
  en: (contact) =>
    `PreStockIt: restock and preorder texts from stores you signed up with.${contact ? " Help: " + contact + "." : ""} Msg & data rates may apply. Reply STOP to opt out.`,
  fr: (contact) =>
    `PreStockIt : SMS de retour en stock et de précommande des boutiques auxquelles vous vous êtes inscrit.${contact ? " Aide : " + contact + "." : ""} Des frais peuvent s’appliquer. Répondez STOP pour vous désabonner.`,
  es: (contact) =>
    `PreStockIt: mensajes de reposición y pedidos anticipados de las tiendas en las que te registraste.${contact ? " Ayuda: " + contact + "." : ""} Pueden aplicarse tarifas. Responde STOP para darte de baja.`,
};
export const helpText = (locale, contact) =>
  gsmSafe(help[language(locale)](clip(contact, 60)));

// Keywords carriers require us to honour, plus the French and Spanish
// equivalents buyers type.
const stop = new Set([
  "stop",
  "stopall",
  "unsubscribe",
  "cancel",
  "end",
  "quit",
  "revoke",
  "optout",
  "arret",
  "arreter",
  "desabonner",
  "baja",
  "alto",
  "cancelar",
  "parar",
]);
const start = new Set(["start", "unstop", "yes", "subscribe", "optin"]);
const helpWords = new Set(["help", "info", "aide", "ayuda"]);
export function keyword(body) {
  const word = gsmSafe(String(body ?? ""))
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  if (stop.has(word)) return "stop";
  if (start.has(word)) return "start";
  if (helpWords.has(word)) return "help";
  return null;
}
