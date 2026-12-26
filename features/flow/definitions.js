// Shopify Flow trigger and action definitions. The handles, names and field
// keys here must equal the extension files under extensions/flow-*/, which
// extensions.test.mjs checks. Shopify identifies a trigger by its handle in
// flowTriggerReceive and by its name in the lifecycle callback.
import { z } from "zod";

// Shopify numeric (legacy) resource IDs, kept as exact decimal strings.
const id = z
  .string()
  .regex(/^[1-9]\d{0,15}$/)
  .refine((value) => Number.isSafeInteger(Number(value)));
const text = z.string().trim().min(1).max(255);
const count = z.int().min(0).max(1_000_000_000);
const day = z.iso.date();
const link = z
  .url()
  .max(2000)
  .refine((value) => value.startsWith("https://"));

const variant = { productId: id, variantId: id, variantTitle: text };
const variantFields = (p) => ({
  product_id: Number(p.productId),
  "Variant ID": p.variantId,
  "Variant title": p.variantTitle,
});

// topic -> definition. `schema` is what emit() accepts. `fields` maps it to
// the payload keys declared in the trigger's shopify.extension.toml: custom
// fields by their key, references by product_id / order_id. Every declared
// field is required by Shopify, so none may be omitted.
// `personal` marks a payload that contains buyer contact data.
export const triggers = Object.freeze({
  restock_signup_created: {
    handle: "restock-signup-created",
    name: "Restock signup created",
    schema: z.strictObject({ ...variant, waiting: count }),
    fields: (p) => ({ ...variantFields(p), "Waiting count": p.waiting }),
  },
  restock_alert_sent: {
    handle: "restock-alert-sent",
    name: "Restock alert sent",
    schema: z.strictObject(variant),
    fields: variantFields,
  },
  // The delivery trigger for "Use Flow for delivery". It is the only
  // trigger that carries a buyer address, because its purpose is to send the
  // one message the buyer asked for.
  restock_alert_delivery: {
    handle: "restock-alert-delivery",
    name: "Restock alert ready to deliver",
    personal: true,
    schema: z.strictObject({
      ...variant,
      email: z.email().max(254),
      productUrl: link,
      removeUrl: link,
      language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/),
    }),
    fields: (p) => ({
      ...variantFields(p),
      "Customer email": p.email,
      "Product URL": p.productUrl,
      "Removal URL": p.removeUrl,
      Language: p.language,
    }),
  },
  preorder_placed: {
    handle: "preorder-placed",
    name: "Preorder placed",
    schema: z.strictObject({ orderId: id, units: count.min(1) }),
    fields: (p) => ({
      order_id: Number(p.orderId),
      "Preorder units": p.units,
    }),
  },
  preorder_cancelled_by_buyer: {
    handle: "preorder-cancelled-by-buyer",
    name: "Preorder cancelled by buyer",
    schema: z.strictObject({
      orderId: id,
      units: count.min(1),
      wholeOrder: z.boolean(),
    }),
    fields: (p) => ({
      order_id: Number(p.orderId),
      "Preorder units cancelled": p.units,
      "Whole order cancelled": p.wholeOrder,
    }),
  },
  preorder_ship_date_changed: {
    handle: "preorder-ship-date-changed",
    name: "Preorder ship date changed",
    schema: z.strictObject({ ...variant, previousDate: day, newDate: day }),
    fields: (p) => ({
      ...variantFields(p),
      "Previous ship date": p.previousDate,
      "New ship date": p.newDate,
    }),
  },
  preorder_cap_reached: {
    handle: "preorder-cap-reached",
    name: "Preorder cap reached",
    schema: z.strictObject({ ...variant, cap: count.min(1), units: count }),
    fields: (p) => ({
      ...variantFields(p),
      "Preorder cap": p.cap,
      "Units preordered": p.units,
    }),
  },
});
export const topics = Object.freeze(Object.keys(triggers));
export const topicByName = new Map(
  topics.map((topic) => [triggers[topic].name, topic]),
);

// Flow sends a custom field as the merchant configured it: a variant may
// arrive as a number, a numeric string or a ProductVariant GID.
const variantInput = z
  .union([z.string().max(100), z.number()])
  .transform((value) =>
    String(value)
      .trim()
      .replace(/^gid:\/\/shopify\/ProductVariant\//, ""),
  )
  .pipe(id);

// Field keys are single lower-case words. Shopify documents trigger keys as
// "alphabetic values or spaces" and shows action keys as one word or with
// hyphens. It does not say that an underscore is accepted, so none is used.
// handle -> the properties each action accepts. Unknown properties are
// stripped, not rejected: Shopify owns this envelope and may add to it.
export const actions = Object.freeze({
  "send-restock-alert": z.object({ variant: variantInput }),
  "pause-preorder-offer": z.object({ variant: variantInput }),
  "add-restock-subscriber": z.object({
    variant: variantInput,
    email: z.string().trim().pipe(z.email().max(254)),
    // Optional. The subscriber's country (ISO 3166-1 alpha-2), as the
    // merchant's workflow knows it. Only the store's market signup rule
    // reads it (features/markets). Flow sends "" for a field left empty.
    country: z
      .string()
      .trim()
      .toUpperCase()
      .pipe(z.union([z.literal(""), z.string().regex(/^[A-Z]{2}$/)]))
      .optional(),
  }),
});

// Shown to the merchant in Flow's run history when an action is refused.
// Fixed text only: never interpolate a buyer value.
export const messages = Object.freeze({
  en: {
    invalid_input: "A field is missing or invalid.",
    unknown_variant: "PreStockIt does not know this variant.",
    no_offer: "This variant has no active preorder offer.",
    offer_busy:
      "This preorder offer is still being verified. Try again in a minute.",
    offer_mismatch:
      "The purchase option in Shopify no longer matches this offer. Review it in PreStockIt.",
    pause_unconfirmed:
      "Shopify did not confirm the pause. The offer is unchanged. Nothing was sent twice.",
    not_sold_out:
      "This variant is not sold out, so nobody can join its waiting list.",
    not_accepted:
      "The signup was not accepted: the waiting list is off for this variant or a signup limit was reached.",
    market_closed:
      "The signup was not accepted: this store limits restock signups by market, and the country is missing or its market takes no signups. Fill in the action's Country code field.",
    unavailable: "PreStockIt cannot act for this store right now.",
  },
  fr: {
    invalid_input: "Un champ est manquant ou invalide.",
    unknown_variant: "PreStockIt ne connaît pas cette variante.",
    no_offer: "Cette variante n’a pas d’offre de précommande active.",
    offer_busy:
      "Cette offre de précommande est en cours de vérification. Réessayez dans une minute.",
    offer_mismatch:
      "L’option d’achat dans Shopify ne correspond plus à cette offre. Vérifiez-la dans PreStockIt.",
    pause_unconfirmed:
      "Shopify n’a pas confirmé la mise en pause. L’offre est inchangée. Rien n’a été envoyé deux fois.",
    not_sold_out:
      "Cette variante n’est pas épuisée : personne ne peut rejoindre sa liste d’attente.",
    not_accepted:
      "L’inscription n’a pas été acceptée : la liste d’attente est désactivée pour cette variante ou une limite d’inscriptions est atteinte.",
    market_closed:
      "L’inscription n’a pas été acceptée : cette boutique limite les inscriptions par marché, et le pays est manquant ou son marché n’accepte pas d’inscriptions. Renseignez le champ Code pays de l’action.",
    unavailable:
      "PreStockIt ne peut pas agir pour cette boutique pour le moment.",
  },
  es: {
    invalid_input: "Falta un campo o no es válido.",
    unknown_variant: "PreStockIt no conoce esta variante.",
    no_offer: "Esta variante no tiene una oferta de preventa activa.",
    offer_busy:
      "Esta oferta de preventa aún se está verificando. Inténtalo de nuevo en un minuto.",
    offer_mismatch:
      "La opción de compra en Shopify ya no coincide con esta oferta. Revísala en PreStockIt.",
    pause_unconfirmed:
      "Shopify no confirmó la pausa. La oferta no ha cambiado. No se envió nada dos veces.",
    not_sold_out:
      "Esta variante no está agotada, así que nadie puede unirse a su lista de espera.",
    not_accepted:
      "No se aceptó el registro: la lista de espera está desactivada para esta variante o se alcanzó un límite de registros.",
    market_closed:
      "No se aceptó el registro: esta tienda limita los registros por mercado, y falta el país o su mercado no acepta registros. Rellena el campo Código de país de la acción.",
    unavailable: "PreStockIt no puede actuar para esta tienda en este momento.",
  },
});
