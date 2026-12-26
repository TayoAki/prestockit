// Which plan tier each feature needs: the one central map.
//
// Source: the "Tier" column of docs/parity-matrix.md. A row STOQ includes on
// Free is free here. A Lite or Pro row needs that tier. Every feature
// directory has an entry (gates.test.mjs checks that), so a new feature
// cannot ship without a decision.
//
// Enforcement (registry.js runAction, wired in server.js):
//   - only with FEATURE_PLANS=1. With the flag off nothing is gated;
//   - only on the admin action where a merchant switches a capability ON.
//     Reading, switching off, disconnecting, the worker, webhooks, storefront
//     routes and buyer flows are never gated, so a downgrade cannot break
//     something that is already running: collection of balances buyers owe,
//     queued alerts, a connected integration, a published template and the
//     buyer's cancellation all keep working;
//   - fail-closed like every other billing check: an unverified plan cannot
//     switch a paid capability on.
// A refused action answers 409 { error: "plan_required", tier, capability }.
import { TIER_ORDER, capabilityTier, tierAllows } from "./tiers.js";

const on = (value) => value === true;
// A gate is a tier name, or a function of the request body that returns the
// tier this particular request needs (null or "free" for none).
const when = (test, capability) => (body) => (test(body) ? capability : null);
// A marketing integration's Save action (features/_marketing/core.js) both
// switches things on and switches them off. A request that only switches
// off (stop syncing to a list, stop sending events, hand delivery back to
// the built-in mailer, narrow the audience to consented buyers) is never
// gated, so a merchant who moved to a lower plan can always turn it off
// without disconnecting. Everything else needs the integration's tier.
const OFF = Object.freeze({
  listId: null,
  events: false,
  delivery: "app",
  scope: "consented",
  smsMarketing: false,
});
const offOnly = (body) =>
  Boolean(body) &&
  typeof body === "object" &&
  Object.keys(body).every(
    (key) => key === "action" || (key in OFF && body[key] === OFF[key]),
  );
const marketingSave = (body) => (offOnly(body) ? null : "integrations");

// feature -> { rows, tier, gates }.
//   rows   parity-matrix rows the feature delivers
//   tier   the lowest tier on which the feature does anything at all
//   gates  action -> capability key in tiers.js CAPABILITIES (its tier
//          applies), or a function of the body returning one
export const FEATURE_TIERS = Object.freeze({
  // Free rows 70 (reminders). Lite row 74 (locations). Pro rows 80 to 82.
  "alert-triggers": {
    rows: [70, 74, 80, 81, 82],
    tier: "free",
    gates: {
      alertTriggersSave: (body) =>
        body?.groupSize > 0 || on(body?.anyOption)
          ? "advanced_triggers"
          : Array.isArray(body?.locations)
            ? "location_alerts"
            : null,
      alertTriggersVariant: when(
        (body) => Array.isArray(body?.locations) && body.locations.length > 0,
        "location_alerts",
      ),
      alertTriggersLaunch: when(
        (body) => on(body?.enabled),
        "advanced_triggers",
      ),
    },
  },
  assist: { rows: [11], tier: "lite", gates: { assistDraft: "ai_assist" } },
  attribution: { rows: [93], tier: "free", gates: {} },
  // Requirement 5.4.8. Never gated.
  cancellation: { rows: [], tier: "free", gates: {} },
  // Rows 30 and 31 (vendor, type, tag, CSV) are Free. 32 and 33 are Lite.
  "catalog-rules": {
    rows: [30, 31, 32, 33],
    tier: "free",
    gates: {
      catalogRulesStart: when(
        (body) => ["collection", "catalog"].includes(body?.kind),
        "catalog_rules",
      ),
    },
  },
  channels: { rows: [25, 26, 84], tier: "free", gates: {} },
  // Row 13 (a promotion on a pay-in-full plan) is Free. A deposit needs the
  // app to collect the balance (row 16) and row 15 moves that date: Lite.
  // depositsCollect and the worker are never gated: buyers already owe it.
  deposits: {
    rows: [12, 13, 14, 15, 16],
    tier: "free",
    gates: {
      depositsApply: when(
        (body) => body?.terms?.deposit?.type !== "full",
        "deposits",
      ),
      depositsBalanceDate: "deposits",
    },
  },
  digests: { rows: [36, 90], tier: "free", gates: {} },
  // Row 96 (triggers and actions) is Free. Row 76 (Flow delivers) is Lite.
  flow: {
    rows: [76, 96],
    tier: "free",
    gates: {
      flowSave: when((body) => body?.delivery === "flow", "integrations"),
      flowDecide: when((body) => body?.choice === "flow", "integrations"),
    },
  },
  // Rows 21 and 22. Starting a job is the switch. fulfillmentRun continues
  // a job that was started while the plan allowed it. Row 34 (cancel,
  // refund, mark as fulfilled) is Free, so a "fulfill" job is not gated.
  fulfillment: {
    rows: [21, 22, 34],
    tier: "lite",
    gates: {
      fulfillmentStart: when(
        (body) => body?.kind !== "fulfill",
        "fulfillment_holds",
      ),
    },
  },
  "html-templates": {
    rows: [78],
    tier: "pro",
    gates: { htmlTemplatesPublish: "html_templates" },
  },
  // Row 106 (24 languages) is Free. Row 99 (Translate & Adapt) is Lite.
  i18n: {
    rows: [10, 43, 58, 73, 99, 106],
    tier: "free",
    gates: { i18nAdaptSync: "translate_adapt" },
  },
  // Rows 44, 98 and 100 are Lite. Row 77 (Klaviyo sends) is Pro.
  klaviyo: {
    rows: [44, 77, 98, 100],
    tier: "lite",
    gates: {
      klaviyoConnect: "integrations",
      klaviyoSave: (body) =>
        // Row 77: Klaviyo sends, by email or (SMS marketing consent) by text.
        body?.delivery === "klaviyo" || body?.smsMarketing === true
          ? "klaviyo_delivery"
          : marketingSave(body),
    },
  },
  mailchimp: {
    rows: [98],
    tier: "lite",
    gates: { mailchimpConnect: "integrations", mailchimpSave: marketingSave },
  },
  // Rows 23, 47, 62 and 75 are all Lite. Adding a market (by hand or from
  // Shopify Markets) is the switch. Editing, deleting, the settings, the
  // per-variant exceptions and republishing the checkout rule are never
  // gated, so a downgraded shop can still change or remove what is running.
  markets: {
    rows: [23, 47, 62, 75],
    tier: "lite",
    gates: {
      marketsSave: when((body) => body?.key === undefined, "markets"),
      marketsImport: "markets",
    },
  },
  metafields: { rows: [102], tier: "free", gates: {} },
  milestones: { rows: [], tier: "free", gates: {} },
  omnisend: {
    rows: [98],
    tier: "lite",
    gates: { omnisendConnect: "integrations", omnisendSave: marketingSave },
  },
  // Row 39 is Lite at STOQ. Here the confirmation carries the cancellation
  // link that requirement 5.4.9 needs on every plan, and it has no merchant
  // switch, so it is not gated.
  "order-mail": { rows: [39], tier: "free", gates: {} },
  plans: { rows: [1, 2, 63], tier: "free", gates: {} },
  "public-api": { rows: [85, 101], tier: "free", gates: {} },
  "quantity-caps": { rows: [18, 29], tier: "free", gates: {} },
  // Row 87 (collection and home page placement) is Free. Rows 46 and 88
  // (quick purchase) are Lite at STOQ. The feature has no admin action: the
  // merchant switches it on in the theme editor, so nothing can be gated.
  "quick-cards": { rows: [46, 87, 88], tier: "free", gates: {} },
  // A reply-to address and sender name are Free (finish-plan 3.4). Sending
  // from the merchant's own domain is rows 41 and 71: Lite.
  sender: {
    rows: [41, 71],
    tier: "free",
    gates: {
      senderSave: when(
        (body) => typeof body?.domain === "string" && body.domain !== "",
        "sender_domain",
      ),
    },
  },
  // Row 54 (two-step confirmation) is Free. Rows 57, 59, 60 and 97 are Lite.
  signup: {
    rows: [54, 57, 59, 60, 97],
    tier: "free",
    gates: {
      signupSave: when(
        (body) =>
          on(body?.consent) ||
          on(body?.askName) ||
          on(body?.rejoin) ||
          on(body?.saveCustomers),
        "marketing_consent",
      ),
    },
  },
  // Rows 39, 65 and 66 are Lite. Row 79 (own domain in links) is Pro.
  sms: {
    rows: [39, 65, 66, 79],
    tier: "lite",
    gates: {
      smsSave: (body) =>
        !on(body?.enabled)
          ? null
          : body?.linkMode === "custom"
            ? "branded_links"
            : "sms",
    },
  },
  // The scheduled re-check of the Preorder block. Part of selling safely.
  "storefront-check": { rows: [], tier: "free", gates: {} },
  subscribers: { rows: [92], tier: "free", gates: {} },
  support: { rows: [104], tier: "free", gates: {} },
  switch: { rows: [], tier: "free", gates: {} },
  tasklist: { rows: [], tier: "free", gates: {} },
  "waitlist-import": { rows: [94], tier: "free", gates: {} },
});

// The capability and tier one request needs, or null.
export function requiredTier(feature, body) {
  const gate = FEATURE_TIERS[feature]?.gates?.[body?.action];
  if (!gate) return null;
  const capability = typeof gate === "function" ? gate(body) : gate;
  if (!capability) return null;
  const tier = capabilityTier(capability);
  return TIER_ORDER.indexOf(tier) > 0 ? { capability, tier } : null;
}

// Called by the registry before a feature action runs. Resolves to null
// when the action may run, otherwise to { capability, tier }.
export async function tierGate(feature, body, ctx) {
  const needed = requiredTier(feature, body);
  if (!needed) return null;
  let billing = null;
  try {
    billing = await ctx.entitlement();
  } catch {
    // Unverified. A paid capability is not switched on without proof.
  }
  return tierAllows(billing, needed.tier) ? null : needed;
}
