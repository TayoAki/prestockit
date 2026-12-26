// Buyer emails about a remaining preorder balance, in English, French and
// Spanish. Merchant-facing strings live in panel.html.
import { resolveLocale } from "../i18n/t.js";
import { depositCopy } from "../i18n/notify.js";

const copy = {
  en: {
    subject: {
      failed: "We could not collect the balance for your preorder",
      final: "Action needed: the balance for your preorder is unpaid",
      method: "Action needed: pay the balance for your preorder",
    },
    hello: "Hello,",
    order: (name) => "This is about your preorder, order " + name + ".",
    owed: (amount) => "Remaining balance: " + amount + ".",
    failed:
      "We tried to charge the remaining balance to the payment method you used at checkout, and the payment did not go through. Nothing else has been charged.",
    retry: (date) =>
      "We will try the same payment method again on " +
      date +
      ". If you would rather pay now or use another payment method, open your order page:",
    final:
      "We tried several times to charge the remaining balance and could not. We will not try again automatically. To keep your preorder, please pay the balance from your order page:",
    method:
      "The remaining balance is due and we have no saved payment method we are allowed to charge for this order. Please pay the balance from your order page:",
    cancel: "To cancel your preorder and get your deposit back, use this link:",
    help: "If you have questions, reply to this email or contact the store.",
  },
  fr: {
    subject: {
      failed: "Nous n’avons pas pu encaisser le solde de votre précommande",
      final: "Action requise : le solde de votre précommande reste impayé",
      method: "Action requise : réglez le solde de votre précommande",
    },
    hello: "Bonjour,",
    order: (name) =>
      "Ce message concerne votre précommande, commande " + name + ".",
    owed: (amount) => "Solde restant : " + amount + ".",
    failed:
      "Nous avons tenté de prélever le solde restant sur le moyen de paiement utilisé lors de la commande, et le paiement n’a pas abouti. Rien d’autre n’a été prélevé.",
    retry: (date) =>
      "Nous réessaierons avec le même moyen de paiement le " +
      date +
      ". Si vous préférez payer maintenant ou utiliser un autre moyen de paiement, ouvrez la page de votre commande :",
    final:
      "Nous avons tenté plusieurs fois de prélever le solde restant, sans succès. Nous ne réessaierons plus automatiquement. Pour conserver votre précommande, réglez le solde depuis la page de votre commande :",
    method:
      "Le solde restant est dû et nous n’avons aucun moyen de paiement enregistré que nous sommes autorisés à débiter pour cette commande. Réglez le solde depuis la page de votre commande :",
    cancel:
      "Pour annuler votre précommande et récupérer votre acompte, utilisez ce lien :",
    help: "Pour toute question, répondez à cet e-mail ou contactez la boutique.",
  },
  es: {
    subject: {
      failed: "No pudimos cobrar el saldo de tu pedido anticipado",
      final:
        "Acción necesaria: el saldo de tu pedido anticipado sigue pendiente",
      method: "Acción necesaria: paga el saldo de tu pedido anticipado",
    },
    hello: "Hola:",
    order: (name) =>
      "Te escribimos sobre tu pedido anticipado, pedido " + name + ".",
    owed: (amount) => "Saldo pendiente: " + amount + ".",
    failed:
      "Intentamos cobrar el saldo pendiente en el método de pago que usaste al comprar y el pago no se completó. No se ha cobrado nada más.",
    retry: (date) =>
      "Volveremos a intentarlo con el mismo método de pago el " +
      date +
      ". Si prefieres pagar ahora o usar otro método de pago, abre la página de tu pedido:",
    final:
      "Intentamos varias veces cobrar el saldo pendiente y no fue posible. No volveremos a intentarlo automáticamente. Para conservar tu pedido anticipado, paga el saldo desde la página de tu pedido:",
    method:
      "El saldo pendiente ya vence y no tenemos ningún método de pago guardado que podamos cobrar para este pedido. Paga el saldo desde la página de tu pedido:",
    cancel:
      "Para cancelar tu pedido anticipado y recuperar tu depósito, usa este enlace:",
    help: "Si tienes preguntas, responde a este correo o contacta con la tienda.",
  },
};
export const languages = Object.keys(copy);
export function language(locale) {
  const short = String(locale ?? "")
    .slice(0, 2)
    .toLowerCase();
  return languages.includes(short) ? short : "en";
}

// kind: "failed" (will retry on retryAt), "final" (no more automatic
// attempts) or "method" (no chargeable payment method). `manage` is the
// buyer's own cancellation link (features/cancellation), when that feature
// is on. Cancelling is never routed through a reply or the store: without a
// link the message says nothing about cancelling.
export function notice(
  kind,
  { locale, name, amount, currency, retryAt, url, manage, wide = false },
) {
  if (manage != null && !/^https:\/\/[^\s<>"']{1,2000}$/.test(manage))
    throw Error("Unsupported transactional URL");
  // `wide` (FEATURE_I18N): `locale` is one of the app's 24 languages and
  // the 21 beyond the three above come from features/i18n/notify.js.
  const other = wide ? depositCopy(locale) : undefined;
  const lang = other ? resolveLocale(locale) : language(locale);
  const text = other ?? copy[lang];
  const sum = new Intl.NumberFormat(lang, {
    style: "currency",
    currency,
  }).format(Number(amount));
  const day =
    retryAt &&
    new Intl.DateTimeFormat(lang, {
      dateStyle: "long",
      timeZone: "UTC",
    }).format(retryAt);
  const lines = [
    text.hello,
    "",
    text.order(name),
    text.owed(sum),
    "",
    kind === "failed" ? text.failed + " " + text.retry(day) : text[kind],
    url,
    "",
    ...(manage ? [text.cancel, manage, ""] : []),
    text.help,
  ];
  return { subject: text.subject[kind], text: lines.join("\n") };
}
