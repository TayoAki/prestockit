import { DatabaseSync } from "node:sqlite";
import { writeFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { database, confirmHandoff, vault } from "./db.js";
import { recipientDigest } from "./alerts.js";
import { delayOrderTag } from "./mail.js";
import { domain } from "./shop.js";
import { featureRecords } from "./features/_privacy/export.js";

export function tagActivity(db, key, shop, ids) {
  const available = (name) =>
    db
      .prepare("select 1 from sqlite_master where type='table' and name=?")
      .get(name);
  const runs =
    available("order_tag_runs") &&
    db.prepare(
      "select created,state from order_tag_runs where shop=? and order_tag=?",
    );
  const inbox =
    available("order_tag_inbox") &&
    db.prepare(
      "select queued, payload is null as failed from order_tag_inbox where shop=? and order_tag=?",
    );
  const activities = [];
  for (const orderId of ids) {
    if (!/^\d+$/.test(orderId)) throw Error("Invalid order reference");
    const ref = delayOrderTag(key, shop, "gid://shopify/Order/" + orderId);
    const run = runs?.get(shop, ref);
    const job = inbox?.get(shop, ref);
    if (run) activities.push({ orderId, atMs: run.created, status: run.state });
    else if (job)
      activities.push({
        orderId,
        atMs: job.queued,
        status: job.failed ? "failed" : "queued",
      });
  }
  return activities;
}

function notificationRecords(db, key, shop, email, orders) {
  const exists = db
    .prepare(
      "select 1 from sqlite_master where type='table' and name='mail_jobs'",
    )
    .get();
  if (!exists) return [];
  // Older snapshots can be exported in read-only mode before migration.
  // Seven is also the legacy terminal flag for early, permanent failures.
  const attempts = db
    .prepare("pragma table_info(mail_jobs)")
    .all()
    .some((c) => c.name === "attempts")
    ? "j.attempts"
    : "NULL";
  // Never export a delivery capability, retry body, raw callback or internal identifier.
  const events = db.prepare(
    "select outcome as status, observed as observedAtMs from mail_events where shop=? and job=? order by observed,rowid",
  );
  const result = [];
  const add = (record) => {
    const { job, ...safe } = record;
    result.push({ ...safe, events: job ? events.all(shop, job) : [] });
  };
  for (const row of db
    .prepare(
      `select 'restock' kind, a.id variantId,a.created requestedAtMs,l.locale as language,
      j.state as status,j.updated as updatedAtMs,j.job,
      coalesce(${attempts},case when a.sent is null and a.attempt>=7 then null else a.attempt end) as attempts
      from alerts a left join mail_languages l on l.shop=a.shop and l.code=a.code
      left join mail_jobs j on j.shop=a.shop and j.alert_code=a.code
      where a.shop=? and a.recipient=? and (l.locale is not null or j.job is not null)
      order by a.created,a.id`,
    )
    .all(shop, recipientDigest(key, shop, email)))
    add(row);
  const notices =
    db.prepare(`select 'shipment' kind,c.original as originalDispatch,c.prior as previousDispatch,
    c.revision_ms as revisedDispatchAtMs,d.created as requestedAtMs,coalesce(${attempts},d.attempt) as attempts,coalesce(j.state,d.state) as status,
    j.updated as updatedAtMs,j.job from delay_context c join delays d using(shop,key)
    left join mail_jobs j on j.shop=d.shop and j.delay_key=d.key
    where c.shop=? and c.order_tag=? order by d.created,d.rowid`);
  for (const id of orders) {
    if (!/^\d+$/.test(id)) throw Error("Invalid requested order");
    for (const row of notices.all(
      shop,
      delayOrderTag(key, shop, "gid://shopify/Order/" + id),
    ))
      add({ orderId: id, ...row });
  }
  return result;
}

export function privacyExport(file, key, shop, requestId, output) {
  if (
    !domain.test(shop) ||
    !/^(?:\d+|event-[a-zA-Z0-9_-]{1,128})$/.test(requestId) ||
    !isAbsolute(output)
  )
    throw Error("Invalid export arguments");
  const v = vault(Buffer.from(key, "base64"));
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec("BEGIN");
    const row = db
      .prepare("SELECT payload FROM requests WHERE shop=? AND id=?")
      .get(shop, requestId);
    if (!row) throw Error("Request not found");
    v.audit(shop, "privacy_export", "operator");
    const request = v.open(shop, row.payload);
    if (
      String(request._reference ?? request.data_request?.id) !== requestId ||
      (request.shop_domain && request.shop_domain !== shop)
    )
      throw Error("Request identity mismatch");
    const email = request.customer?.email;
    if (typeof email !== "string" || !email.trim())
      throw Error("Email match needs manual review");
    const quantities = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='alert_quantities'",
      )
      .get();
    const alerts = db
      .prepare(
        `SELECT a.id AS variantId,i.title,a.created AS requestedAtMs,
      ${quantities ? "(SELECT units FROM alert_quantities q WHERE q.code=a.code) AS requestedUnits," : ""}
      a.sent AS acceptedAtMs,CASE WHEN a.sent IS NOT NULL THEN 'accepted'
      WHEN a.attempt >= 7 THEN 'failed' ELSE 'pending' END AS status
      FROM alerts a JOIN items i USING(shop,id)
      WHERE a.shop=? AND a.recipient=? ORDER BY a.created,a.id`,
      )
      .all(shop, recipientDigest(key, shop, email))
      .map(({ requestedUnits, ...row }) =>
        requestedUnits == null ? row : { ...row, requestedUnits },
      );
    const lookup = db.prepare(
      "SELECT id AS orderId,units FROM orders WHERE shop=? AND id=?",
    );
    const requested = [
      ...new Set((request.orders_requested ?? []).map(String)),
    ];
    const orders = requested.map((id) => lookup.get(shop, id)).filter(Boolean);
    const orderTagging = tagActivity(db, key, shop, requested);
    // What the feature modules hold (features/_privacy/export.js).
    const features = featureRecords(db, key, shop, {
      email,
      phone: request.customer?.phone,
      customerId: request.customer?.id,
      orders: requested,
    });
    const result = {
      shop,
      requestId,
      customer: {
        id: request.customer.id,
        email,
      },
      alerts,
      orders,
      notifications: notificationRecords(db, key, shop, email, requested),
      ...(orderTagging.length ? { orderTagging } : {}),
      ...(Object.keys(features.records).length
        ? { features: features.records }
        : {}),
      // Sections that could not be read. Review these by hand before the
      // export is handed over: a missing section is not "nothing held".
      ...(features.incomplete.length
        ? { incompleteFeatureSections: features.incomplete }
        : {}),
    };
    db.exec("COMMIT");
    writeFileSync(output, JSON.stringify(result, null, 2) + "\n", {
      mode: 0o600,
      flag: "wx",
    });
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    const [shop, id, output] = process.argv.slice(2);
    if (output === "--confirm-verified-handoff") {
      if (!domain.test(shop) || !process.env.DB_PATH || !id)
        throw Error("Invalid handoff");
      confirmHandoff(database(process.env.DB_PATH), shop, id);
      console.log("Verified handoff recorded. Retention clock started.");
    } else {
      privacyExport(
        process.env.DB_PATH,
        process.env.DATA_KEY,
        shop,
        id,
        output,
      );
      console.log("Export written for private review. Nothing sent.");
    }
  } catch {
    console.error(
      "Export failed. Check request identity, customer email, data key and unused output path.",
    );
    process.exitCode = 1;
  }
}
