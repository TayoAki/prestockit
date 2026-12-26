// The one-step publish with deposit terms: what server.js needs to let the
// built-in "publish" action carry the terms of features/deposits.
//
// The request is the ordinary publish request plus `terms` (termsInput in
// features/deposits/plan.js). server.js accepts the key only while the
// deposits feature is switched on; otherwise it is refused as an unsupported
// term, exactly as before the feature existed.
//
// A lost response must be recoverable by the worker, which has no request to
// read the terms from. So the terms are stored before the write
// (deposits_publish) and removed once the outcome is recorded:
//   - publish() verified the plan: recordPublished() marks the terms active;
//   - the worker recovered the plan later: the terms are handed to the
//     deposits feature as an intended change, and its own reconciliation
//     confirms them by reading Shopify (never by trusting this row);
//   - Shopify refused the plan, or the pending write was released after a
//     negative lookup: the stored terms are dropped.
import {
  publishTerms,
  recordPublished,
  storefrontReady,
} from "../deposits/index.js";
import { refusal } from "../deposits/plan.js";
import { requiredTier } from "../plans/gates.js";
import { tierAllows } from "../plans/tiers.js";

// Splits a publish request into the deposit terms and the offer request the
// built-in checks know. Throws a ZodError (400) for malformed terms.
export function requestedTerms(body) {
  const { terms, ...offer } = body;
  return { terms: publishTerms(terms), offer };
}

// Why these terms cannot be published now, or null. Local reads only.
//   tiered   the plan tier gate is active (FEATURE_PLANS=1 with the feature)
//   billing  the verified entitlement of this request
export function termsRefusal(d, env, shop, item, terms, date, gate) {
  if (terms.deposit.type !== "full" && !storefrontReady(env))
    return { error: "storefront_unsupported" };
  const price = d.one(
    "SELECT price FROM catalog_meta WHERE shop=? AND id=?",
    shop,
    item.id,
  )?.price;
  const why = refusal(terms, { price, eta: date });
  if (why) return { error: why };
  // The same tier rule as depositsApply: a deposit needs the paid capability.
  if (gate.tiered) {
    const needed = requiredTier("deposits", {
      action: "depositsApply",
      terms,
    });
    if (needed && !tierAllows(gate.billing, needed.tier))
      return { error: "plan_required", ...needed };
  }
  return null;
}

export function rememberTerms(d, shop, id, terms) {
  d.run(
    `INSERT INTO deposits_publish(shop,id,terms,created) VALUES(?,?,?,?)
     ON CONFLICT(shop,id) DO UPDATE SET terms=excluded.terms,created=excluded.created`,
    shop,
    id,
    JSON.stringify(terms),
    Date.now(),
  );
}

// The stored terms of a pending publish, in the shape shop.js accepts, or
// null. Never throws: without the table (feature not loaded) or with an
// unreadable row the caller keeps its strict pay-in-full check.
export function pendingTerms(d, shop, id) {
  try {
    const row = d.one(
      "SELECT terms FROM deposits_publish WHERE shop=? AND id=?",
      shop,
      id,
    );
    return row ? publishTerms(JSON.parse(row.terms)) : null;
  } catch {
    return null;
  }
}

export function forgetTerms(d, shop, id) {
  try {
    d.run("DELETE FROM deposits_publish WHERE shop=? AND id=?", shop, id);
  } catch {
    // No such table: nothing was stored.
  }
}

// publish() returned: Shopify's plan was read back and carries these terms.
export function publishedWithTerms(d, shop, id, terms) {
  d.atomic(() => {
    recordPublished({ d }, shop, id, terms);
    forgetTerms(d, shop, id);
  });
}

// recoverPlan() recorded a plan whose publish response was lost. The terms
// become an intended change of the deposits feature, which confirms them
// against Shopify on its next pass (reconcilePlans) or marks a mismatch.
export function recoveredWithTerms(d, shop, id, terms) {
  d.atomic(() => {
    const item = d.one(
      "SELECT plan,groupid,eta FROM items WHERE shop=? AND id=?",
      shop,
      id,
    );
    const now = Date.now();
    if (item?.plan && item.groupid)
      d.run(
        `INSERT INTO deposits_plans(shop,plan,id,groupid,state,wanted,eta,created,updated)
         VALUES(?,?,?,?,'intended',?,?,?,?) ON CONFLICT(shop,plan) DO NOTHING`,
        shop,
        item.plan,
        id,
        item.groupid,
        JSON.stringify(terms),
        item.eta,
        now,
        now,
      );
    forgetTerms(d, shop, id);
  });
}
