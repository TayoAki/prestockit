import {
  mkdtempSync,
  readFileSync,
  statSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { vault } from "./db.js";
import { privacyExport, tagActivity } from "./privacy-export.mjs";
import { delayOrderTag } from "./mail.js";
import { recipientDigest } from "./alerts.js";

function verifyNotifications(db, key, shop, allowed, email, records) {
  if (!Array.isArray(records)) return false;
  if (
    !db
      .prepare(
        "select 1 from sqlite_master where type='table' and name='mail_jobs'",
      )
      .get()
  )
    return !records.length;
  const attempts = db
    .prepare("pragma table_info(mail_jobs)")
    .all()
    .some((c) => c.name === "attempts")
    ? "attempts"
    : "NULL AS attempts";
  const found = [];
  for (const alert of db
    .prepare(
      `select id,code,created,attempt,sent from alerts where shop=? and recipient=? order by created,id`,
    )
    .all(shop, recipientDigest(key, shop, email))) {
    const job = db
      .prepare(
        `select job,state,updated,${attempts} from mail_jobs where shop=? and alert_code=?`,
      )
      .get(shop, alert.code);
    const locale = db
      .prepare("select locale from mail_languages where shop=? and code=?")
      .get(shop, alert.code);
    if (job || locale)
      found.push({
        kind: "restock",
        variantId: alert.id,
        requestedAtMs: alert.created,
        attempts:
          job?.attempts ??
          (alert.sent === null && alert.attempt >= 7 ? null : alert.attempt),
        language: locale?.locale ?? null,
        job,
      });
  }
  for (const orderId of allowed) {
    const tag = delayOrderTag(key, shop, "gid://shopify/Order/" + orderId);
    const contexts = db
      .prepare(
        "select c.key,c.revision_ms,c.original,c.prior,d.created,d.attempt,d.state from delays d join delay_context c using(shop,key) where d.shop=? and c.order_tag=? order by d.created,d.rowid",
      )
      .all(shop, tag);
    for (const context of contexts) {
      const job = db
        .prepare(
          `select job,state,updated,${attempts} from mail_jobs where shop=? and delay_key=?`,
        )
        .get(shop, context.key);
      found.push({
        kind: "shipment",
        orderId,
        requestedAtMs: context.created,
        attempts: job?.attempts ?? context.attempt,
        originalDispatch: context.original,
        previousDispatch: context.prior,
        revisedDispatchAtMs: context.revision_ms,
        job: job ?? { state: context.state },
      });
    }
  }
  return (
    records.length === found.length &&
    found.every(({ job, ...expected }, index) => {
      const record = records[index];
      const events = job?.job
        ? db
            .prepare(
              "select outcome,observed from mail_events where shop=? and job=? order by observed,rowid",
            )
            .all(shop, job.job)
        : [];
      return (
        record &&
        Object.keys(record).length === Object.keys(expected).length + 3 &&
        Object.entries(expected).every(([k, v]) => record[k] === v) &&
        record.status === (job?.state ?? null) &&
        record.updatedAtMs === (job?.updated ?? null) &&
        record.events?.length === events.length &&
        events.every(
          (e, i) =>
            record.events[i].observedAtMs === e.observed &&
            record.events[i].status === e.outcome &&
            Object.keys(record.events[i]).length === 2,
        )
      );
    })
  );
}

export function checkExport(file, key, shop, id) {
  const dir = mkdtempSync(join(tmpdir(), "private-check-"));
  const output = join(dir, "records.json");
  try {
    privacyExport(file, key, shop, id, output);
    const doc = JSON.parse(readFileSync(output, "utf8"));
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      db.exec("BEGIN");
      const row = db
        .prepare("select payload from requests where shop=? and id=?")
        .get(shop, id);
      if (!row) throw Error("Request unavailable");
      const request = vault(Buffer.from(key, "base64")).open(shop, row.payload);
      const customer = request.customer;
      const allowed = new Set((request.orders_requested || []).map(String));
      const orders = db
        .prepare("select id,units from orders where shop=?")
        .all(shop)
        .filter((x) => allowed.has(x.id));
      const alerts = db
        .prepare(
          "select id,created from alerts where shop=? and recipient=? order by created,id",
        )
        .all(shop, recipientDigest(key, shop, customer.email));
      if (
        (statSync(output).mode & 0o777) !== 0o600 ||
        doc.shop !== shop ||
        doc.requestId !== id ||
        !["id", "email"].every((k) => doc.customer[k] === customer[k]) ||
        !verifyNotifications(
          db,
          key,
          shop,
          allowed,
          customer.email,
          doc.notifications,
        ) ||
        JSON.stringify(doc.orderTagging ?? []) !==
          JSON.stringify(tagActivity(db, key, shop, allowed)) ||
        orders.length !== doc.orders.length ||
        !orders.every((x) =>
          doc.orders.some((y) => x.id === y.orderId && x.units === y.units),
        ) ||
        alerts.length !== doc.alerts.length ||
        !alerts.every(
          (x, i) =>
            x.id === doc.alerts[i].variantId &&
            x.created === doc.alerts[i].requestedAtMs,
        )
      )
        throw Error("Review mismatch");
      return { verified: true, orders: orders.length, alerts: alerts.length };
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    if (existsSync(dir)) throw Error("Cleanup incomplete");
  }
}
if (import.meta.main) {
  try {
    const [shop, id] = process.argv.slice(2);
    console.log(
      checkExport(process.env.DB_PATH, process.env.DATA_KEY, shop, id),
    );
  } catch {
    console.error(
      "Private review failed. Check the request and temporary storage.",
    );
    process.exitCode = 1;
  }
}
