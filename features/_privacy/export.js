// What the feature modules hold about one buyer, for privacy-export.mjs
// (customers/data_request). features/README.md: the registry has no hook for
// this topic, so every feature that stores buyer or order data is listed
// here. features/_privacy/privacy.test.mjs fails when a feature gains a
// table that this file neither exports nor names as holding no buyer data.
//
// Rules, as in privacy-export.mjs:
//   - read only, from the raw database handle, and only this shop;
//   - matched by the buyer's address, their number (text messages), their
//     customer ID and the orders Shopify named in the request, never wider;
//   - no link, token, digest, internal reference, sealed blob, retry body or
//     provider identifier leaves. Stored message bodies are not exported:
//     the buyer already received them;
//   - a table that is missing (an older snapshot) is skipped. A section that
//     cannot be read is named in `incomplete` for a manual review instead of
//     being dropped silently.
import { createHmac } from "node:crypto";
import { recipientDigest } from "../../alerts.js";
import { vault } from "../../db.js";
import { signLink } from "../../feature-kit.js";
import { customerTag } from "../channels/wholesale.js";
import { signupExport } from "../signup/export.js";
import { orderTag as capOrderTag } from "../quantity-caps/engine.js";
import { parsePhone } from "../sms/phone.js";

// Every table a feature creates and what the export does with it. "none"
// means the table holds nothing about a buyer or an order (settings, the
// merchant's own data, catalog data, anonymous totals).
export const coverage = Object.freeze({
  // Created by alerts.js for features/alert-triggers: a lease that withholds
  // a variant's alerts for a while. A variant ID and a time.
  alert_holds: "none",
  alert_triggers_followups: "alertTriggers",
  alert_triggers_waitlist: "alertTriggers",
  alert_triggers_shop: "none",
  alert_triggers_variants: "none",
  alert_triggers_source: "none",
  alert_triggers_groups: "none",
  alert_triggers_released: "none",
  alert_triggers_products: "none",
  assist_drafts: "none",
  // Merchant storefront wording and the undo record of an offer draft.
  assist_applied: "none",
  assist_wording: "none",
  assist_usage: "none",
  assist_jobs: "none",
  attribution_matches: "attribution",
  attribution_settings: "none",
  attribution_totals: "none",
  // Refunds already applied: a keyed digest of the refund ID and a time.
  attribution_refunds: "none",
  cancellation_requests: "cancellation",
  cancellation_links: "cancellation",
  cancellation_refunds: "cancellation",
  cancellation_authority: "cancellation",
  catalog_rules_jobs: "none",
  catalog_rules_products: "none",
  catalog_rules_rows: "none",
  channels_handoffs: "channels",
  // A digest of an online order that came from a POS hand-off link, with
  // units, location and staff IDs. No buyer field.
  channels_pos_orders: "none",
  channels_wholesale: "channels",
  // One row per wholesale notice; the sealed message is reached only
  // through its channels_wholesale row and is erased with it.
  channels_wholesale_mail: "channels",
  channels_checks: "none",
  channels_b2b: "none",
  // A draft order intent: variant, quantity and Shopify's draft ID. The
  // company and contact are never stored.
  channels_drafts: "none",
  deposits_orders: "deposits",
  deposits_events: "deposits",
  deposits_plans: "none",
  deposits_publish: "none",
  digests_settings: "none",
  digests_days: "none",
  digests_runs: "none",
  flow_outbox: "flow",
  flow_orders: "flow",
  flow_settings: "none",
  flow_triggers: "none",
  flow_offers: "none",
  flow_cursors: "none",
  // Runs of merchant workflow actions, keyed by Flow's run ID.
  flow_runs: "none",
  fulfillment_targets: "fulfillment",
  fulfillment_writes: "fulfillment",
  fulfillment_jobs: "none",
  html_templates: "none",
  i18n_adapt: "none",
  i18n_adapt_fetch: "none",
  // The shop's primary language, and the language code chosen for one
  // notification under a keyed tag of that notification's own record key.
  // The tag cannot be traced back to a buyer or an order.
  i18n_shop_language: "none",
  i18n_notice_language: "none",
  klaviyo_account: "none",
  klaviyo_outbox: "marketing",
  klaviyo_inbox: "marketing",
  // Keyed by a digest of the fulfillment order, with the order ID and a
  // ship time. Listed under marketing for the requested orders.
  klaviyo_schedule: "marketing",
  // SMS marketing consent collected at the text signup, by number.
  klaviyo_sms_consent: "marketing",
  klaviyo_sms_watch: "marketing",
  mailchimp_account: "none",
  mailchimp_outbox: "marketing",
  // Merchant configuration: market rules, per-variant exceptions and the
  // checkout rule document.
  markets_settings: "none",
  markets_markets: "none",
  markets_offers: "none",
  markets_guard: "none",
  // The market and two-letter country recorded with a restock alert signup.
  markets_signups: "markets",
  metafields_settings: "none",
  metafields_definitions: "none",
  metafields_state: "none",
  milestones_events: "none",
  milestones_state: "none",
  milestones_reviews: "none",
  omnisend_account: "none",
  omnisend_outbox: "marketing",
  order_mail_jobs: "orderConfirmations",
  plans_usage: "planUsage",
  plans_charges: "planUsage",
  plans_events: "planUsage",
  plans_state: "none",
  public_api_keys: "none",
  quantity_caps_orders: "quantityCaps",
  quantity_caps_lines: "quantityCaps",
  quantity_caps_rules: "none",
  quantity_caps_pauses: "none",
  quantity_caps_sweeps: "none",
  sender_identities: "none",
  sender_history: "none",
  sender_domains: "none",
  signup_pending: "signup",
  // Whether the app holds write_customers, per shop.
  signup_access: "none",
  signup_profiles: "signup",
  signup_customers: "signup",
  signup_settings: "none",
  sms_subs: "textMessages",
  sms_messages: "textMessages",
  sms_orders: "textMessages",
  sms_delay_texts: "textMessages",
  sms_order_links: "textMessages",
  sms_optouts: "textMessages",
  sms_settings: "none",
  sms_links: "none",
  sms_clicks: "none",
  sms_ledger: "none",
  // Whether the Preorder block was found for a variant on the published
  // theme, the scheduler's state and webhook event IDs. No buyer, no order.
  storefront_check_results: "none",
  storefront_check_state: "none",
  storefront_check_events: "none",
  // A merchant's support ticket. The text is the merchant's own.
  support_tickets: "none",
  switch_progress: "none",
  waitlist_import_provenance: "waitlistImport",
  waitlist_import_seen: "waitlistImport",
  waitlist_import_batches: "none",
  // One row: whether the feature is switched on in this process.
  waitlist_import_active: "none",
  waitlist_import_rows: "none",
});

const numeric = /^[1-9]\d{0,23}$/;
const json = (value) => {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
};
// Drop empty values so that a record says only what is known.
const tidy = (record) =>
  Object.fromEntries(
    Object.entries(record).filter(
      ([, value]) => value !== null && value !== undefined && value !== "",
    ),
  );

// subject: { email, phone, customerId, orders }. Returns { records,
// incomplete }: records is keyed by section and holds only sections with
// something in them.
export function featureRecords(db, key, shop, subject) {
  const env = { DATA_KEY: key };
  const v = vault(Buffer.from(key, "base64"));
  const tables = new Set(
    db
      .prepare("select name from sqlite_master where type='table'")
      .all()
      .map(({ name }) => name),
  );
  const has = (...names) => names.every((name) => tables.has(name));
  const all = (sql, ...args) => db.prepare(sql).all(...args);
  // Whether a table has a column, for columns added after a table shipped.
  const column = (table, name) =>
    db
      .prepare("select 1 from pragma_table_info(?) where name=?")
      .all(table, name).length > 0;
  const orders = [
    ...new Set(
      (subject.orders ?? []).map(String).filter((id) => numeric.test(id)),
    ),
  ];
  const email =
    typeof subject.email === "string" && subject.email.trim()
      ? subject.email
      : null;
  const recipient = email ? recipientDigest(key, shop, email) : null;
  const number = parsePhone(String(subject.phone ?? ""))?.e164 ?? null;
  const gid = (id) => "gid://shopify/Order/" + id;
  const hmac = (parts, length) =>
    createHmac("sha256", key)
      .update(JSON.stringify(parts))
      .digest("hex")
      .slice(0, length);

  const sections = {
    signup: () => signupExport(db, key, shop, email),

    cancellation() {
      const found = [];
      for (const id of orders) {
        if (has("cancellation_requests"))
          for (const row of all(
            "select * from cancellation_requests where shop=? and order_id=?",
            shop,
            id,
          ))
            found.push(
              tidy({
                kind: "cancellation",
                orderId: id,
                orderName: v.open(shop, row.label)?.name,
                requestedFrom: row.source,
                scope: row.mode === "full" ? "whole_order" : "preorder_lines",
                status: row.state,
                refundAmount: row.refund_amount,
                currency: row.currency,
                refundStatus: row.refund_state,
                requestedAtMs: row.created,
                updatedAtMs: row.updated,
              }),
            );
        if (has("cancellation_refunds"))
          for (const row of all(
            "select * from cancellation_refunds where shop=? and order_id=?",
            shop,
            id,
          ))
            found.push(
              tidy({
                kind: "line_refund",
                orderId: id,
                requestedFrom: row.source,
                status: row.state,
                refundAmount: row.amount,
                currency: row.currency,
                refundStatus: row.refund_state,
                requestedAtMs: row.created,
                updatedAtMs: row.updated,
              }),
            );
        if (has("cancellation_authority"))
          for (const row of all(
            "select proof,created from cancellation_authority where shop=? and order_id=?",
            shop,
            id,
          )) {
            const proof = v.open(shop, row.proof);
            if (proof.order !== id || proof.shop !== shop)
              throw Error("Inconsistent order binding");
            found.push({
              kind: "preorder_cancellation_coverage",
              orderId: id,
              orderedAtMs: proof.placed,
              recordedAtMs: row.created,
            });
          }
        if (has("cancellation_links"))
          for (const row of all(
            "select created,touched from cancellation_links where shop=? and order_id=?",
            shop,
            id,
          ))
            found.push({
              kind: "manage_link_issued",
              orderId: id,
              issuedAtMs: row.created,
              lastIssuedAtMs: row.touched,
            });
      }
      return found;
    },

    // An erased row is only a keyed tombstone that stops a redelivered
    // webhook from queueing the order again. It is not listed.
    orderConfirmations() {
      if (!has("order_mail_jobs")) return [];
      const tag = (kind, value) =>
        createHmac("sha256", key)
          .update(JSON.stringify(["order-mail-v1", kind, shop, String(value)]))
          .digest("hex");
      const seen = new Set();
      const found = [];
      const add = (row, orderId) => {
        if (seen.has(row.key)) return;
        seen.add(row.key);
        found.push(
          tidy({
            kind: "order_confirmation_email",
            orderId,
            status: row.state,
            queuedAtMs: row.created,
            updatedAtMs: row.updated,
          }),
        );
      };
      for (const id of orders)
        for (const row of all(
          "select key,state,created,updated from order_mail_jobs where shop=? and order_tag=? and state<>'erased'",
          shop,
          tag("order", gid(id)),
        ))
          add(row, id);
      if (
        subject.customerId != null &&
        numeric.test(String(subject.customerId))
      )
        for (const row of all(
          "select key,state,created,updated from order_mail_jobs where shop=? and customer_tag=? and state<>'erased'",
          shop,
          tag("customer", subject.customerId),
        ))
          add(row);
      return found;
    },

    deposits() {
      if (!has("deposits_orders")) return [];
      const found = [];
      for (const id of orders)
        for (const row of all(
          "select * from deposits_orders where shop=? and order_id=?",
          shop,
          id,
        ))
          found.push(
            tidy({
              kind: "deposit_order",
              orderId: id,
              status: row.state,
              reason: row.reason,
              currency: row.currency,
              total: row.total,
              paid: row.paid,
              refunded: row.refunded,
              owed: row.owed,
              balanceAgreedForMs: row.agreed,
              balanceDueAtMs: row.due,
              chargeAttempts: row.attempts,
              recordedAtMs: row.created,
              updatedAtMs: row.updated,
              closedAtMs: row.closed,
              timeline: has("deposits_events")
                ? all(
                    "select at,kind,detail from deposits_events where shop=? and order_id=? order by n",
                    shop,
                    id,
                  ).map((event) => ({
                    atMs: event.at,
                    event: event.kind,
                    detail: json(event.detail) ?? {},
                  }))
                : [],
            }),
          );
      return found;
    },

    quantityCaps() {
      if (!has("quantity_caps_orders", "quantity_caps_lines")) return [];
      const found = [];
      for (const id of orders) {
        const tag = capOrderTag(env, shop, id);
        for (const row of all(
          "select created,updated from quantity_caps_orders where shop=? and order_tag=? and erased=0",
          shop,
          tag,
        ))
          found.push({
            kind: "capped_order",
            orderId: id,
            recordedAtMs: row.created,
            updatedAtMs: row.updated,
            units: all(
              "select id,units from quantity_caps_lines where shop=? and order_tag=? order by id",
              shop,
              tag,
            ).map((line) => ({ variantId: line.id, units: line.units })),
          });
      }
      return found;
    },

    planUsage() {
      const found = [];
      for (const id of orders) {
        if (has("plans_usage"))
          for (const row of all(
            "select at,recorded from plans_usage where shop=? and kind='orders' and key=?",
            shop,
            id,
          ))
            found.push({
              kind: "metered_preorder_order",
              orderId: id,
              orderedAtMs: row.at,
              countedAtMs: row.recorded,
            });
        if (has("plans_charges"))
          for (const row of all(
            "select state,at,created,updated from plans_charges where shop=? and kind='orders' and key=?",
            shop,
            id,
          ))
            found.push({
              kind: "merchant_usage_charge",
              orderId: id,
              status: row.state,
              orderedAtMs: row.at,
              recordedAtMs: row.created,
              updatedAtMs: row.updated,
            });
        if (has("plans_events"))
          for (const row of all(
            "select received from plans_events where shop=? and order_id=?",
            shop,
            id,
          ))
            found.push({
              kind: "order_waiting_to_be_counted",
              orderId: id,
              receivedAtMs: row.received,
            });
      }
      return found;
    },

    textMessages() {
      const found = [];
      if (number) {
        const tag = hmac(["sms-phone-v1", shop, number], 40);
        if (has("sms_subs"))
          for (const row of all(
            "select id,locale,country,consent,created from sms_subs where shop=? and tag=? order by created",
            shop,
            tag,
          ))
            found.push({
              kind: "text_alert_signup",
              variantId: row.id,
              language: row.locale,
              country: row.country,
              consentWording: row.consent,
              requestedAtMs: row.created,
            });
        if (has("sms_messages"))
          for (const row of all(
            "select kind,ref like 'delay:%' delay,state,reason,country,segments,started,updated from sms_messages where shop=? and tag=? order by started",
            shop,
            tag,
          ))
            found.push(
              tidy({
                kind:
                  row.kind === "restock"
                    ? "text_alert"
                    : row.delay
                      ? "text_delay_notice"
                      : "text_confirmation",
                status: row.state,
                reason: row.reason,
                country: row.country,
                segments: row.segments,
                startedAtMs: row.started,
                updatedAtMs: row.updated,
              }),
            );
        // Replies of STOP are remembered for every shop, by number only.
        if (has("sms_optouts"))
          for (const row of all(
            "select at from sms_optouts where tag=?",
            hmac(["sms-optout-v1", number], 40),
          ))
            found.push({ kind: "text_opt_out", atMs: row.at });
      }
      if (has("sms_orders"))
        for (const id of orders)
          for (const row of all(
            "select state,queued from sms_orders where shop=? and order_id=?",
            shop,
            id,
          ))
            found.push({
              kind: "text_confirmation_check",
              orderId: id,
              status: row.state,
              queuedAtMs: row.queued,
            });
      // Order texts (features/sms/order-texts.js): a delay notice that was
      // considered for a text, and the short link to the buyer's manage
      // page. The link's code is a key to that page and is not exported.
      if (has("sms_delay_texts"))
        for (const id of orders)
          for (const row of all(
            "select state,queued from sms_delay_texts where shop=? and order_id=?",
            shop,
            id,
          ))
            found.push({
              kind: "text_delay_notice_check",
              orderId: id,
              status: row.state,
              queuedAtMs: row.queued,
            });
      if (has("sms_order_links"))
        for (const id of orders)
          for (const row of all(
            "select created from sms_order_links where shop=? and order_id=?",
            shop,
            id,
          ))
            found.push({
              kind: "text_manage_link",
              orderId: id,
              createdAtMs: row.created,
            });
      return found;
    },

    fulfillment() {
      if (!has("fulfillment_targets", "fulfillment_jobs")) return [];
      const found = [];
      for (const id of orders) {
        const tag = signLink(env, "fulfillment", ["order", shop, id]);
        for (const row of all(
          `select j.kind,j.fulfill_at,t.state,t.reason,t.updated from fulfillment_targets t
           join fulfillment_jobs j on j.shop=t.shop and j.id=t.job
           where t.shop=? and t.order_tag=? order by t.updated`,
          shop,
          tag,
        ))
          found.push(
            tidy({
              kind: "fulfillment_action",
              orderId: id,
              action: row.kind,
              newShipTimeMs: row.fulfill_at,
              status: row.state,
              reason: row.reason,
              updatedAtMs: row.updated,
            }),
          );
        if (has("fulfillment_writes"))
          for (const row of all(
            "select op,state,created,updated from fulfillment_writes where shop=? and order_tag=? order by created",
            shop,
            tag,
          ))
            found.push({
              kind: "fulfillment_change_sent",
              orderId: id,
              operation: row.op,
              status: row.state,
              sentAtMs: row.created,
              updatedAtMs: row.updated,
            });
      }
      return found;
    },

    alertTriggers() {
      if (!recipient) return [];
      const found = [];
      if (has("alert_triggers_followups")) {
        // Older snapshots do not distinguish an offer from explicit opt-in.
        // Keep their historical state; never infer permission from a send.
        const fields = ["id", "created", "count", "last", "state"];
        for (const name of ["opted_at", "opted_max", "opted_hours"])
          if (column("alert_triggers_followups", name)) fields.push(name);
        for (const row of all(
          `select ${fields.join(",")} from alert_triggers_followups
             where shop=? and recipient=? order by created`,
          shop,
          recipient,
        ))
          found.push(
            tidy({
              kind: "restock_reminders",
              variantId: row.id,
              status:
                row.state === "waiting" && row.opted_at === null
                  ? "offered"
                  : row.state,
              remindersSent: row.count,
              lastReminderAtMs: row.last,
              startedAtMs: row.created,
              optedInAtMs: row.opted_at,
              maximumReminders:
                row.opted_at != null ? row.opted_max : undefined,
              minimumHoursBetweenReminders:
                row.opted_at != null ? row.opted_hours : undefined,
            }),
          );
      }
      if (has("alert_triggers_waitlist"))
        for (const row of all(
          // `pending` is absent in a snapshot older than double opt-in.
          `select kind,product,locale,created,sent,variant,${
            column("alert_triggers_waitlist", "pending") ? "pending" : "0"
          } pending from alert_triggers_waitlist where shop=? and recipient=? order by created`,
          shop,
          recipient,
        ))
          found.push(
            tidy({
              kind:
                row.kind === "launch"
                  ? "launch_waitlist_signup"
                  : "any_option_waitlist_signup",
              productId: row.product,
              language: row.locale,
              requestedAtMs: row.created,
              // Waiting for the buyer to confirm by email (double opt-in).
              awaitingConfirmation: row.pending === 1 ? true : undefined,
              sentAtMs: row.sent,
              sentForVariantId: row.variant,
            }),
          );
      return found;
    },

    waitlistImport() {
      if (!recipient) return [];
      const found = [];
      if (has("waitlist_import_provenance", "alerts"))
        for (const row of all(
          `select a.id,p.source,p.opted_in_at,p.imported_at from waitlist_import_provenance p
           join alerts a on a.shop=p.shop and a.code=p.code
           where p.shop=? and a.recipient=? order by p.imported_at`,
          shop,
          recipient,
        ))
          found.push({
            kind: "imported_waitlist_request",
            variantId: row.id,
            source: row.source,
            optedInAtMs: row.opted_in_at,
            importedAtMs: row.imported_at,
          });
      if (has("waitlist_import_seen"))
        for (const row of all(
          "select id,opted_in_at,imported_at,gone_at from waitlist_import_seen where shop=? and recipient=? order by imported_at",
          shop,
          recipient,
        ))
          found.push(
            tidy({
              kind: "import_memory",
              variantId: row.id,
              optedInAtMs: row.opted_in_at,
              importedAtMs: row.imported_at,
              removedAtMs: row.gone_at,
            }),
          );
      return found;
    },

    attribution() {
      if (!recipient || !has("attribution_matches")) return [];
      return all(
        "select id,units,amount,currency,alert_sent,ordered from attribution_matches where shop=? and recipient=? order by ordered",
        shop,
        recipient,
      ).map((row) => ({
        kind: "order_after_restock_alert",
        variantId: row.id,
        units: row.units,
        // Thousandths of the shop currency unit, as stored.
        amountThousandths: row.amount,
        currency: row.currency,
        alertSentAtMs: row.alert_sent,
        orderedAtMs: row.ordered,
      }));
    },

    marketing() {
      const found = [];
      for (const provider of ["klaviyo", "omnisend", "mailchimp"]) {
        const table = provider + "_outbox";
        if (!has(table)) continue;
        const rows = new Map();
        const collect = (list) => {
          for (const row of list) rows.set(row.seq, row);
        };
        if (recipient)
          collect(
            all(
              `select seq,kind,order_id,state,at,created,updated from ${table} where shop=? and recipient=?`,
              shop,
              recipient,
            ),
          );
        for (const id of orders)
          collect(
            all(
              `select seq,kind,order_id,state,at,created,updated from ${table} where shop=? and order_id=?`,
              shop,
              id,
            ),
          );
        for (const row of [...rows.values()].sort((a, b) => a.seq - b.seq))
          found.push(
            tidy({
              kind:
                row.kind === "subscribe"
                  ? "marketing_list_subscription"
                  : "marketing_event",
              sentTo: provider,
              orderId: row.order_id,
              status: row.state,
              eventAtMs: row.at,
              queuedAtMs: row.created,
              updatedAtMs: row.updated,
            }),
          );
      }
      // SMS marketing consent for the customer's number (features/klaviyo/sms.js).
      if (number && has("klaviyo_sms_consent")) {
        const tag = hmac(["klaviyo-sms-v1", shop, number], 40);
        for (const row of all(
          "select version,wording,locale,source,at,state,reason,updated from klaviyo_sms_consent where shop=? and tag=?",
          shop,
          tag,
        ))
          found.push(
            tidy({
              kind: "sms_marketing_consent",
              sentTo: "klaviyo",
              consentWording: row.version,
              wordingLanguage: row.wording,
              language: row.locale,
              source: row.source,
              consentedAtMs: row.at,
              status: row.state,
              reason: row.reason,
              updatedAtMs: row.updated,
            }),
          );
        if (has("klaviyo_sms_watch"))
          for (const row of all(
            "select id,state,created from klaviyo_sms_watch where shop=? and tag=? order by created",
            shop,
            tag,
          ))
            found.push({
              kind: "sms_restock_request",
              sentTo: "klaviyo",
              variantId: row.id,
              status: row.state,
              requestedAtMs: row.created,
            });
      }
      for (const id of orders) {
        if (has("klaviyo_inbox"))
          for (const row of all(
            "select topic,received from klaviyo_inbox where shop=? and order_id=?",
            shop,
            id,
          ))
            found.push({
              kind: "marketing_event_waiting",
              sentTo: "klaviyo",
              orderId: id,
              about: row.topic,
              receivedAtMs: row.received,
            });
        if (has("klaviyo_schedule"))
          for (const row of all(
            "select fulfill_ms,seen from klaviyo_schedule where shop=? and order_id=?",
            shop,
            id,
          ))
            found.push({
              kind: "shipment_date_seen",
              sentTo: "klaviyo",
              orderId: id,
              shipTimeMs: row.fulfill_ms,
              seenAtMs: row.seen,
            });
      }
      return found;
    },

    flow() {
      const found = [];
      if (has("flow_outbox")) {
        const rows = new Map();
        const collect = (list) => {
          for (const row of list) rows.set(row.id, row);
        };
        if (recipient)
          collect(
            all(
              "select id,topic,state,order_ref,created,updated from flow_outbox where shop=? and recipient=?",
              shop,
              recipient,
            ),
          );
        for (const id of orders)
          collect(
            all(
              "select id,topic,state,order_ref,created,updated from flow_outbox where shop=? and order_ref=?",
              shop,
              id,
            ),
          );
        for (const row of [...rows.values()].sort((a, b) => a.id - b.id))
          found.push(
            tidy({
              kind: "shopify_flow_event",
              event: row.topic,
              orderId: row.order_ref,
              status: row.state,
              queuedAtMs: row.created,
              updatedAtMs: row.updated,
            }),
          );
      }
      if (has("flow_orders"))
        for (const id of orders)
          for (const row of all(
            "select kind,queued,done from flow_orders where shop=? and order_id=?",
            shop,
            id,
          ))
            found.push(
              tidy({
                kind: "shopify_flow_order_check",
                orderId: id,
                about: row.kind,
                queuedAtMs: row.queued,
                doneAtMs: row.done,
              }),
            );
      return found;
    },

    // Keyed by the alert code, which never leaves: the variant names the
    // signup instead.
    markets() {
      if (!recipient || !has("markets_signups", "alerts")) return [];
      return all(
        `select a.id,m.market,m.country,m.created from markets_signups m
         join alerts a on a.shop=m.shop and a.code=m.code
         where m.shop=? and a.recipient=? order by m.created,a.id`,
        shop,
        recipient,
      ).map((row) =>
        tidy({
          kind: "restock_alert_market",
          variantId: row.id,
          market: row.market,
          country: row.country,
          requestedAtMs: row.created,
        }),
      );
    },

    channels() {
      const found = [];
      if (recipient && has("channels_handoffs"))
        for (const row of all(
          "select id,state,created,updated from channels_handoffs where shop=? and recipient=? order by created",
          shop,
          recipient,
        ))
          found.push({
            kind: "preorder_link_sent_from_point_of_sale",
            variantId: row.id,
            status: row.state,
            requestedAtMs: row.created,
            updatedAtMs: row.updated,
          });
      // Wholesale preorders of this customer (features/channels/wholesale.js).
      const buyer = customerTag(env, shop, subject.customerId);
      if (buyer && has("channels_wholesale"))
        for (const row of all(
          "select id,quantity,eta,state,name,created,updated from channels_wholesale where shop=? and customer_tag=? order by created",
          shop,
          buyer,
        ))
          found.push(
            tidy({
              kind: "wholesale_preorder",
              variantId: row.id,
              quantity: row.quantity,
              shipDate: row.eta,
              status: row.state,
              orderName: row.name,
              requestedAtMs: row.created,
              updatedAtMs: row.updated,
            }),
          );
      return found;
    },
  };

  const records = {};
  const incomplete = [];
  for (const [name, read] of Object.entries(sections)) {
    try {
      const found = read();
      if (found.length) records[name] = found;
    } catch {
      incomplete.push(name);
    }
  }
  return { records, incomplete };
}
