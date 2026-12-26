// Plan tiers, their included monthly usage and the capabilities each unlocks.
// Pure data and pure functions: billing.js and every other feature may import
// this file. Nothing here reads the database or the network.
import { z } from "zod";

export const TIER_ORDER = Object.freeze(["free", "lite", "pro", "unlimited"]);

// price: USD per 30 days. orders / alerts: units included per period, null
// for no limit. overage: USD per unit above the included amount, null when
// the tier offers no overage. handle: the plan handle in Shopify App Pricing.
// The free tier's handle is always env.BETA_PLAN, so it stays null here.
export const TIERS = Object.freeze({
  free: Object.freeze({
    handle: null,
    price: 0,
    orders: 25,
    alerts: 100,
    overage: null,
    trialDays: 0,
  }),
  lite: Object.freeze({
    handle: "lite",
    price: 10,
    orders: 100,
    alerts: 1000,
    overage: Object.freeze({ orders: 0.2, alerts: 0.01 }),
    trialDays: 14,
  }),
  pro: Object.freeze({
    handle: "pro",
    price: 29,
    orders: 400,
    alerts: 3000,
    overage: Object.freeze({ orders: 0.1, alerts: 0.008 }),
    trialDays: 14,
  }),
  unlimited: Object.freeze({
    handle: "unlimited",
    price: 69,
    orders: null,
    alerts: null,
    overage: null,
    trialDays: 14,
  }),
});

// Usage meter handles in Shopify App Pricing. An App Events API event whose
// event_handle equals one of these is billed by Shopify.
export const METERS = Object.freeze({
  orders: "preorder_order_overage",
  alerts: "restock_alert_overage",
  // One text message segment (features/sms). Not an overage: every segment
  // is billed, at the meter's flat price, on any tier that carries it.
  sms: "sms_segment",
});

const handle = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/);
const meterHandle = z.string().regex(/^[A-Za-z0-9_./-]{1,128}$/);
const money = z.number().min(0).max(100000);
const count = z.number().int().min(0).max(100000000).nullable();
const tierPatch = z.strictObject({
  handle: handle.optional(),
  price: money.optional(),
  orders: count.optional(),
  alerts: count.optional(),
  overage: z
    .strictObject({ orders: money, alerts: money })
    .nullable()
    .optional(),
  trialDays: z.number().int().min(0).max(1000).optional(),
});
const patch = z.strictObject({
  free: tierPatch.omit({ handle: true, price: true }).optional(),
  lite: tierPatch.optional(),
  pro: tierPatch.optional(),
  unlimited: tierPatch.optional(),
  meters: z
    .strictObject({
      orders: meterHandle.optional(),
      alerts: meterHandle.optional(),
      sms: meterHandle.optional(),
    })
    .optional(),
});

const parsed = new Map();
// The effective configuration: TIERS merged with the optional PLAN_TIERS
// JSON override. A malformed override throws, so billing stays fail-closed.
export function tiersFor(env = {}) {
  const raw = env.PLAN_TIERS;
  if (!raw) return { tiers: TIERS, meters: METERS };
  if (parsed.has(raw)) return parsed.get(raw);
  let override;
  try {
    override = patch.parse(JSON.parse(raw));
  } catch {
    throw Error("Billing configuration");
  }
  const tiers = {};
  for (const name of TIER_ORDER)
    tiers[name] = Object.freeze({ ...TIERS[name], ...override[name] });
  const handles = ["lite", "pro", "unlimited"].map(
    (name) => tiers[name].handle,
  );
  if (new Set(handles).size !== handles.length)
    throw Error("Billing configuration");
  const result = {
    tiers: Object.freeze(tiers),
    meters: Object.freeze({ ...METERS, ...override.meters }),
  };
  if (new Set(Object.values(result.meters)).size !== 3)
    throw Error("Billing configuration");
  if (parsed.size > 20) parsed.clear();
  parsed.set(raw, result);
  return result;
}

export function tierRank(tier) {
  return TIER_ORDER.indexOf(tier);
}

// True when a verified entitlement (from entitlement() in billing.js) is on
// minTier or a higher tier. Fail-closed: anything unverified is refused.
//   if (!tierAllows(await ctx.entitlement(), "lite")) ctx.fail("plan", 409);
export function tierAllows(entitlement, minTier) {
  const needed = tierRank(minTier);
  if (needed < 0) throw TypeError("Unknown plan tier");
  return entitlement?.allowed === true && tierRank(entitlement.tier) >= needed;
}

// Every plan-gated capability and the lowest tier that includes it. The
// dashboard shows this table, with each tier's total monthly cost, before a
// merchant configures anything. A feature that gates on a tier adds its row
// here and checks tierAllows(entitlement, capabilityTier("key")).
export const CAPABILITIES = Object.freeze(
  [
    [
      "preorders",
      "free",
      "Pay-in-full preorders",
      "Précommandes payées en totalité",
      "Pedidos anticipados con pago completo",
    ],
    [
      "restock_alerts",
      "free",
      "Restock alerts by email",
      "Alertes de réapprovisionnement par e-mail",
      "Alertas de reposición por correo",
    ],
    [
      "buyer_cancellation",
      "free",
      "Buyer self-cancellation with automatic refund",
      "Annulation par l’acheteur avec remboursement automatique",
      "Cancelación por el comprador con reembolso automático",
    ],
    [
      "delay_notices",
      "free",
      "Shipping delay notices",
      "Avis de retard d’expédition",
      "Avisos de retraso de envío",
    ],
    [
      "translations",
      "free",
      "Translated widget and messages",
      "Widget et messages traduits",
      "Widget y mensajes traducidos",
    ],
    [
      "sender_identity",
      "free",
      "Your own reply-to and sender name",
      "Votre adresse de réponse et nom d’expéditeur",
      "Su dirección de respuesta y nombre de remitente",
    ],
    [
      "message_editing",
      "free",
      "Edit restock message content",
      "Modifier le contenu des alertes",
      "Editar el contenido de las alertas",
    ],
    [
      "reports",
      "free",
      "Order and waitlist reports",
      "Rapports de commandes et de listes d’attente",
      "Informes de pedidos y listas de espera",
    ],
    [
      "double_opt_in",
      "free",
      "Two-step signup confirmation",
      "Confirmation d’inscription en deux étapes",
      "Confirmación de registro en dos pasos",
    ],
    [
      "quantity_cap",
      "free",
      "Preorder quantity cap",
      "Plafond de quantité en précommande",
      "Límite de cantidad en pedido anticipado",
    ],
    [
      "scheduling",
      "lite",
      "Scheduled selling windows",
      "Fenêtres de vente planifiées",
      "Ventanas de venta programadas",
    ],
    [
      "deposits",
      "lite",
      "Deposits and balance collection",
      "Acomptes et encaissement du solde",
      "Depósitos y cobro del saldo",
    ],
    [
      "catalog_rules",
      "lite",
      "Collection and whole-catalog rules",
      "Règles par collection et pour tout le catalogue",
      "Reglas por colección y para todo el catálogo",
    ],
    [
      "markets",
      "lite",
      "Market-specific offers and alerts",
      "Offres et alertes par marché",
      "Ofertas y alertas por mercado",
    ],
    [
      "fulfillment_holds",
      "lite",
      "Hold, split and bulk-release shipments",
      "Retenir, scinder et libérer les expéditions en lot",
      "Retener, dividir y liberar envíos en bloque",
    ],
    ["exports", "lite", "CSV exports", "Exports CSV", "Exportaciones CSV"],
    [
      "sender_domain",
      "lite",
      "Send from your own domain",
      "Envoi depuis votre propre domaine",
      "Envío desde su propio dominio",
    ],
    [
      "sms",
      "lite",
      "Text message alerts (carrier fees extra)",
      "Alertes par SMS (frais d’opérateur en sus)",
      "Alertas por SMS (tarifas del operador aparte)",
    ],
    [
      "integrations",
      "lite",
      "Klaviyo, Omnisend, Mailchimp and Flow",
      "Klaviyo, Omnisend, Mailchimp et Flow",
      "Klaviyo, Omnisend, Mailchimp y Flow",
    ],
    [
      "marketing_consent",
      "lite",
      "Marketing consent and subscriber names",
      "Consentement marketing et noms des abonnés",
      "Consentimiento de marketing y nombres de suscriptores",
    ],
    [
      "location_alerts",
      "lite",
      "Restock alerts limited to chosen inventory locations",
      "Alertes de réapprovisionnement limitées à certains emplacements de stock",
      "Alertas de reposición limitadas a ubicaciones de inventario elegidas",
    ],
    [
      "ai_assist",
      "lite",
      "AI-assisted drafts of offer wording",
      "Brouillons de textes d’offre assistés par IA",
      "Borradores de textos de oferta asistidos por IA",
    ],
    [
      "translate_adapt",
      "lite",
      "Email wording in Shopify Translate & Adapt",
      "Textes des e-mails dans Shopify Translate & Adapt",
      "Textos de correo en Shopify Translate & Adapt",
    ],
    [
      "overage",
      "lite",
      "Optional pay-per-use above the included amounts",
      "Paiement à l’usage facultatif au-delà des quantités incluses",
      "Pago por uso opcional por encima de lo incluido",
    ],
    [
      "html_templates",
      "pro",
      "HTML email templates",
      "Modèles d’e-mail HTML",
      "Plantillas de correo HTML",
    ],
    [
      "advanced_triggers",
      "pro",
      "Advanced alert triggers and timed groups",
      "Déclencheurs d’alerte avancés et envois par groupes",
      "Activadores de alerta avanzados y envíos por grupos",
    ],
    [
      "klaviyo_delivery",
      "pro",
      "Klaviyo as the sending channel",
      "Klaviyo comme canal d’envoi",
      "Klaviyo como canal de envío",
    ],
    [
      "branded_links",
      "pro",
      "Your own domain in text message links",
      "Votre domaine dans les liens SMS",
      "Su dominio en los enlaces de SMS",
    ],
    [
      "priority_support",
      "unlimited",
      "Shared Slack channel with support",
      "Canal Slack partagé avec le support",
      "Canal de Slack compartido con soporte",
    ],
  ].map(([key, tier, en, fr, es]) => Object.freeze({ key, tier, en, fr, es })),
);

export function capabilityTier(key) {
  const row = CAPABILITIES.find((entry) => entry.key === key);
  if (!row) throw TypeError("Unknown capability");
  return row.tier;
}

// Exact money arithmetic in ten-thousandths of a dollar.
export const toUnits = (amount) => Math.round(Number(amount) * 10000);
export const fromUnits = (units) => Math.round(units) / 10000;

// What one period costs on a tier for the given usage. overage is null when
// the usage does not fit and the tier offers no overage.
export function estimate(tier, usage, config = TIERS) {
  const plan = config[tier];
  let extra = 0;
  for (const kind of ["orders", "alerts"]) {
    const over =
      plan[kind] === null ? 0 : Math.max(0, (usage[kind] ?? 0) - plan[kind]);
    if (!over) continue;
    if (!plan.overage) return { price: plan.price, overage: null, total: null };
    extra += over * toUnits(plan.overage[kind]);
  }
  return {
    price: plan.price,
    overage: fromUnits(extra),
    total: fromUnits(toUnits(plan.price) + extra),
  };
}
