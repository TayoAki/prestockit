// Publishes the checkout rules to one app-owned shop metafield, which the
// checkout function (extensions/prestockit-market-guard) reads.
//
// The write follows the pending_plans pattern in shop.js: the intent is
// stored before the request, the request is sent once, and the result is
// confirmed by reading Shopify. An unconfirmed write is never sent again by
// the worker: after five minutes without confirmation it is parked as
// "unconfirmed" until the merchant deliberately publishes again or the
// rules themselves change.
import { guardDoc, sameDoc } from "./rules.js";

export const namespace = "$app:markets";
export const key = "guard";
export const readGuard = `query MarketsGuard{shop{id metafield(namespace:"${namespace}",key:"${key}"){value}}}`;
export const writeGuard = `mutation MarketsGuardSet($metafields:[MetafieldsSetInput!]!){metafieldsSet(metafields:$metafields){metafields{id} userErrors{field message}}}`;

const settle = 300000;
const recheck = 6 * 3600000;

export function wantedDoc(d, shop, settings) {
  const markets = d.all(
    "select * from markets_markets where shop=? order by key",
    shop,
  );
  const offers = d.all(
    "select market,id,preorder,eta from markets_offers where shop=?",
    shop,
  );
  const rows = d.all(
    "select id,plan from items where shop=? and plan is not null order by id",
    shop,
  );
  const doc = guardDoc(settings, markets, offers, rows);
  return doc && JSON.stringify(doc);
}

export function guardRow(d, shop) {
  return d.one("select * from markets_guard where shop=?", shop);
}

// One step per worker pass. At most one Shopify write per pass.
export async function syncGuard(ctx, settings) {
  const { d, shop, now, g } = ctx;
  let row = guardRow(d, shop);
  // Nothing was ever published and the guard is off: never touch Shopify.
  if (!row && settings.guard !== 1) return "idle";
  const wanted = wantedDoc(d, shop, settings);
  if (wanted === null) {
    // The document would pass the size a checkout function can read
    // (rules.js, guardBytes). Publishing it would switch enforcement off
    // silently, so keep what is published and say so.
    d.run(
      `insert into markets_guard(shop,wanted,state,changed) values(?,?,?,?)
       on conflict(shop) do update set state=excluded.state,changed=excluded.changed
       where markets_guard.state not in ('sending','oversize')`,
      shop,
      "",
      "oversize",
      now,
    );
    return "oversize";
  }
  if (!row) {
    d.run(
      "insert into markets_guard(shop,wanted,state,changed) values(?,?,'pending',?)",
      shop,
      wanted,
      now,
    );
    row = guardRow(d, shop);
  } else if (row.wanted !== wanted) {
    d.run(
      "update markets_guard set wanted=?,changed=? where shop=?",
      wanted,
      now,
      shop,
    );
    row = guardRow(d, shop);
  }

  if (row.state === "sending") {
    // The outcome of the last request is unknown. Read, never resend.
    const stored = (await g(readGuard)).shop?.metafield?.value;
    if (stored != null && sameDoc(stored, row.sent_doc)) {
      d.run(
        "update markets_guard set state='confirmed',checked=? where shop=? and state='sending'",
        now,
        shop,
      );
      row = guardRow(d, shop);
    } else if (now - row.sent < settle) return "sending";
    else {
      d.run(
        "update markets_guard set state='unconfirmed',checked=? where shop=? and state='sending'",
        now,
        shop,
      );
      row = guardRow(d, shop);
    }
  }

  if (row.state === "oversize") {
    // The document fits again.
    const next = row.sent_doc === row.wanted ? "confirmed" : "pending";
    d.run(
      "update markets_guard set state=?,checked=0 where shop=?",
      next,
      shop,
    );
    row = guardRow(d, shop);
  }
  const stale = row.sent_doc !== row.wanted;
  if (row.state === "confirmed" && !stale) {
    if (now - (row.checked ?? 0) < recheck) return "confirmed";
    // Someone else may have changed or removed the metafield.
    const stored = (await g(readGuard)).shop?.metafield?.value;
    const ok = stored != null && sameDoc(stored, row.wanted);
    d.run(
      "update markets_guard set state=?,checked=? where shop=?",
      ok ? "confirmed" : "unconfirmed",
      now,
      shop,
    );
    return ok ? "confirmed" : "unconfirmed";
  }
  // A parked or refused write is only sent again when it would carry
  // different rules, or after marketsGuardPublish set it to pending.
  if (row.state !== "pending" && !stale) return row.state;

  const { shop: owner } = await g(readGuard);
  if (!owner?.id) throw Error("Shop lookup failed");
  if (
    owner.metafield?.value != null &&
    sameDoc(owner.metafield.value, wanted)
  ) {
    d.run(
      "update markets_guard set state='confirmed',sent_doc=?,checked=? where shop=?",
      wanted,
      now,
      shop,
    );
    return "confirmed";
  }
  // Intent first. If the process stops after this line the next pass reads
  // Shopify instead of sending again.
  d.run(
    "update markets_guard set state='sending',sent_doc=?,sent=? where shop=?",
    wanted,
    now,
    shop,
  );
  const result = await g(writeGuard, {
    metafields: [
      { ownerId: owner.id, namespace, key, type: "json", value: wanted },
    ],
  });
  if (result.metafieldsSet?.userErrors?.length) {
    // A definite refusal: nothing was written.
    d.run(
      "update markets_guard set state='failed',checked=? where shop=? and state='sending'",
      now,
      shop,
    );
    return "failed";
  }
  const stored = (await g(readGuard)).shop?.metafield?.value;
  if (stored != null && sameDoc(stored, wanted)) {
    d.run(
      "update markets_guard set state='confirmed',checked=? where shop=? and state='sending'",
      now,
      shop,
    );
    return "confirmed";
  }
  return "sending";
}
