// For privacy-export.mjs (customers/data_request). Everything this feature
// holds about one address, opened for the export. No link, token, digest or
// internal reference is included.
import { recipientDigest } from "../../alerts.js";
import { vault } from "../../db.js";

export function signupExport(db, key, shop, email) {
  const has = (table) =>
    db
      .prepare("select 1 from sqlite_master where type='table' and name=?")
      .get(table);
  if (!email || !has("signup_profiles")) return [];
  // key is DATA_KEY as configured (base64), as in privacy-export.mjs.
  const v = vault(Buffer.from(key, "base64"));
  const recipient = recipientDigest(key, shop, email);
  const records = [];
  for (const row of db
    .prepare(
      "select id,details,created,mail from signup_pending where shop=? and recipient=? order by created,ref",
    )
    .all(shop, recipient)) {
    const d = v.open(shop, row.details);
    records.push({
      kind: "unconfirmed_signup",
      variantId: row.id,
      requestedAtMs: row.created,
      language: d.locale,
      ...(d.name ? { firstName: d.name } : {}),
      ...(d.units === undefined ? {} : { requestedUnits: d.units }),
      ...(d.consent ? { marketingConsent: d.consent } : {}),
      confirmationEmail: row.mail ?? "not_sent",
    });
  }
  for (const row of db
    .prepare(
      "select id,name,consent,created,ended from signup_profiles where shop=? and recipient=? order by created,code",
    )
    .all(shop, recipient)) {
    const { email: _, ...consent } = row.consent
      ? v.open(shop, row.consent)
      : {};
    records.push({
      kind: "signup_profile",
      variantId: row.id,
      requestedAtMs: row.created,
      ...(row.ended ? { alertEndedAtMs: row.ended } : {}),
      ...(row.name ? { firstName: v.open(shop, row.name) } : {}),
      ...(row.consent ? { marketingConsent: consent } : {}),
    });
  }
  for (const row of db
    .prepare(
      "select state,kind,customer,created,updated from signup_customers where shop=? and recipient=?",
    )
    .all(shop, recipient))
    records.push({
      kind: "shopify_customer_sync",
      status: row.state,
      ...(row.kind ? { operation: row.kind } : {}),
      ...(row.customer ? { shopifyCustomerId: row.customer } : {}),
      requestedAtMs: row.created,
      updatedAtMs: row.updated,
    });
  return records;
}
