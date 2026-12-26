// The order texts a buyer receives when both FEATURE_SMS and
// FEATURE_ORDER_MAIL are on: the preorder confirmation with the ship date and
// the cancel link, and the notice that a ship date moved. English, French and
// Spanish. Fixed strings: only the shop's display name, the order name, dates
// and our own link are inserted.
import { gsmSafe } from "./segments.js";
import { language } from "./messages.js";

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
const iso = /^\d{4}-\d{2}-\d{2}$/;
function day(lang, value) {
  if (!iso.test(value ?? "")) return "";
  const date = new Date(value + "T12:00:00Z");
  return Number.isNaN(+date)
    ? ""
    : new Intl.DateTimeFormat(lang, {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      }).format(date);
}
// Our own link, or nothing. A value that is not a plain https URL is never
// put in a text.
const url = (value) =>
  typeof value === "string" && /^https:\/\/[^\s<>"']{1,300}$/.test(value)
    ? value
    : "";

const confirm = {
  en: (brand, name, when, link) =>
    `${brand}: your preorder ${name} is confirmed.` +
    (when ? ` Estimated shipping: ${when}.` : "") +
    (link ? ` Manage or cancel: ${link}` : "") +
    " Reply STOP to opt out.",
  fr: (brand, name, when, link) =>
    `${brand} : votre précommande ${name} est confirmée.` +
    (when ? ` Expédition estimée : ${when}.` : "") +
    (link ? ` Gérer ou annuler : ${link}` : "") +
    " Répondez STOP pour vous désabonner.",
  es: (brand, name, when, link) =>
    `${brand}: tu pedido anticipado ${name} está confirmado.` +
    (when ? ` Envío estimado: ${when}.` : "") +
    (link ? ` Gestionar o cancelar: ${link}` : "") +
    " Responde STOP para darte de baja.",
};
// dates: the ship date of each preorder line (YYYY-MM-DD). One date is shown
// as such, several as "earliest - latest". cancel is the short link to the
// buyer's "Manage or cancel your preorder" page, or null.
export function orderConfirmText(locale, { brand, name, dates, cancel }) {
  const lang = language(locale);
  const sorted = [...new Set((dates ?? []).filter((d) => iso.test(d)))].sort();
  const first = day(lang, sorted[0]);
  const last = day(lang, sorted.at(-1));
  const when = first && last && first !== last ? first + " - " + last : first;
  return gsmSafe(
    confirm[lang](clip(brand, 30), clip(name, 20), when, url(cancel)),
  );
}

const delay = {
  en: (brand, name, when, link) =>
    `${brand}: your preorder ${name} is delayed. New estimated shipping: ${when}.` +
    (link ? ` Manage or cancel: ${link}` : "") +
    " Reply STOP to opt out.",
  fr: (brand, name, when, link) =>
    `${brand} : votre précommande ${name} est retardée. Nouvelle expédition estimée : ${when}.` +
    (link ? ` Gérer ou annuler : ${link}` : "") +
    " Répondez STOP pour vous désabonner.",
  es: (brand, name, when, link) =>
    `${brand}: tu pedido anticipado ${name} se retrasa. Nuevo envío estimado: ${when}.` +
    (link ? ` Gestionar o cancelar: ${link}` : "") +
    " Responde STOP para darte de baja.",
};
// when: the new ship date (YYYY-MM-DD). Null when it is not a date: a delay
// text without its date says nothing, so the caller sends none.
export function delayText(locale, { brand, name, when, cancel }) {
  const lang = language(locale);
  const date = day(lang, when);
  if (!date) return null;
  return gsmSafe(
    delay[lang](clip(brand, 30), clip(name, 20), date, url(cancel)),
  );
}
