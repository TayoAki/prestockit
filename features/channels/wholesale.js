// Wholesale preorders. Shopify allows no pre-order selling plan in B2B
// checkout or on a draft order (docs/channels.md), so a wholesale preorder
// is a draft order, and after the buyer completes it an order, without a
// plan. Everything a selling plan would have given the buyer is done here:
// the app tracks each one in channels_wholesale, reports it, tells the
// buyer when the ship date moves, sends the confirmation with the
// "Manage or cancel your preorder" link once the draft became an order, and
// counts its units against the variant's cap (features/channels/units.js).
//
// Privacy: a row holds the company and location names sealed with the
// vault, and a keyed digest of the contact's customer ID for erasure. The
// buyer's address is read from Shopify when a message is composed and is
// kept, sealed in the message, only until that message is resolved.
import { createHmac, randomUUID } from "node:crypto";
import { z } from "zod";
import { retryWindow } from "../../mail.js";
import { confirmation, localeOf } from "../order-mail/copy.js";
import { manageLink } from "../order-mail/manage.js";
import { left, sold } from "../quantity-caps/engine.js";
import { fill, language, strings } from "./strings.js";

const day = 86400000;
const minute = 60000;
const variantGid = "gid://shopify/ProductVariant/";
const denied = (error) => error?.name === "ShopifyScopeDenied";
const money = "{presentmentMoney{amount currencyCode}}";

// https://shopify.dev/docs/api/admin-graphql/2026-10/objects/DraftOrder
// (status, order, lineItems, email) and .../objects/Order.
export const queries = Object.freeze({
  draft: `query ChannelsWholesaleDraft($id:ID!){draftOrder(id:$id){id name status lineItems(first:50){nodes{quantity variant{id}}} order{id}}}`,
  order: `query ChannelsWholesaleOrder($id:ID!){order(id:$id){id name test cancelledAt customer{id} lineItems(first:100){nodes{id currentQuantity unfulfilledQuantity variant{id}}}}}`,
  // draftOrderDelete(input:{id}) answers deletedId and userErrors. A draft
  // whose checkout is in progress is refused, an unknown one is "not found".
  remove: `mutation ChannelsWholesaleDelete($input:DraftOrderDeleteInput!){draftOrderDelete(input:$input){deletedId userErrors{field message}}}`,
  orderMail: `query ChannelsWholesaleOrderMail($id:ID!){shop{name} order(id:$id){id name email test cancelledAt customerLocale totalReceivedSet${money} totalOutstandingSet${money}}}`,
  draftMail: `query ChannelsWholesaleDraftMail($id:ID!){shop{name} draftOrder(id:$id){id name email status}}`,
});

export function migrateWholesale(db) {
  db.exec(`
    -- One wholesale preorder: the draft order of one channels_drafts intent
    -- and, once completed, its order. buyer is sealed.
    CREATE TABLE IF NOT EXISTS channels_wholesale(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      key TEXT NOT NULL,id TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity>=0),
      eta TEXT,locale TEXT NOT NULL DEFAULT 'en',tag TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('pending','draft','ordered','fulfilled','cancelled','deleted')),
      draft TEXT,name TEXT,order_id TEXT,lines TEXT,
      buyer TEXT,customer_tag TEXT,
      test INTEGER NOT NULL DEFAULT 0 CHECK(test IN(0,1)),
      remove TEXT CHECK(remove IS NULL OR remove IN('sending','uncertain')),
      remove_at INTEGER,
      recheck INTEGER NOT NULL DEFAULT 1 CHECK(recheck IN(0,1)),
      checked INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,key));
    CREATE INDEX IF NOT EXISTS channels_wholesale_work ON channels_wholesale(shop,state,checked);
    CREATE INDEX IF NOT EXISTS channels_wholesale_order ON channels_wholesale(shop,order_id);
    CREATE INDEX IF NOT EXISTS channels_wholesale_variant ON channels_wholesale(shop,id);
    -- One buyer message about a wholesale preorder. message is the sealed
    -- mail and exists only while it can still be sent.
    CREATE TABLE IF NOT EXISTS channels_wholesale_mail(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      key TEXT NOT NULL,ref TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN('placed','delayed')),
      was TEXT,next TEXT,message TEXT,
      state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN
        ('pending','sent','failed','uncertain','blocked','no_contact','inactive','expired')),
      attempts INTEGER NOT NULL DEFAULT 0,retry INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,key));
    CREATE INDEX IF NOT EXISTS channels_wholesale_mail_due ON channels_wholesale_mail(shop,state,retry);
    CREATE INDEX IF NOT EXISTS channels_wholesale_mail_ref ON channels_wholesale_mail(shop,ref);
  `);
}

export function customerTag(env, shop, customer) {
  if (!env.DATA_KEY) throw Error("Missing data key");
  const id = /(\d{1,24})$/.exec(String(customer ?? ""))?.[1];
  return id
    ? createHmac("sha256", env.DATA_KEY)
        .update(JSON.stringify(["channels-wholesale-v1", shop, id]))
        .digest("hex")
    : null;
}

// Units still for sale under the variant's cap, or null when nothing limits
// it (features/quantity-caps off, no rule, or a rule without a cap). The
// count already includes the wholesale units recorded here.
export function capLeft(d, env, shop, variant) {
  if (env.FEATURE_QUANTITY_CAPS !== "1") return null;
  const rule = d.one(
    "SELECT * FROM quantity_caps_rules WHERE shop=? AND id=?",
    shop,
    variant,
  );
  if (!rule || rule.cap == null) return null;
  return left(rule, sold(d, shop, rule));
}

// Who may buy what. The draft is created for a contact that has a role at
// this company location, and only when an active catalog of the location
// sells the product: a catalog without a publication sells what the sales
// channel sells (CompanyLocationCatalog), any other catalog only what is
// published to it. Returns { contact, customer } or { reason }.
export function eligibility(place, product) {
  if (!place?.company?.id) return { reason: "company" };
  const assigned = (place.roleAssignments?.nodes ?? [])
    .map((node) => node?.companyContact)
    .filter((contact) => contact?.id);
  const main = place.company.mainContact;
  const contact = assigned.length
    ? (assigned.find(({ id }) => id === main?.id) ?? assigned[0])
    : main;
  if (!contact?.id) return { reason: "contact" };
  const catalogs = place.catalogs;
  const listed = product?.resourcePublicationsV2;
  // Unknown is never good news.
  if (!Array.isArray(catalogs?.nodes) || !Array.isArray(listed?.nodes))
    return { reason: "eligibility" };
  const published = new Set(
    listed.nodes
      .filter((node) => node?.isPublished && node.publication?.id)
      .map((node) => node.publication.id),
  );
  const sells = catalogs.nodes.some(
    (catalog) =>
      catalog?.status === "ACTIVE" &&
      (!catalog.publication || published.has(catalog.publication.id)),
  );
  if (!sells)
    return {
      reason:
        catalogs.pageInfo?.hasNextPage || listed.pageInfo?.hasNextPage
          ? "eligibility"
          : "catalog",
    };
  return { contact: contact.id, customer: contact.customer?.id ?? null };
}

// The intent of one wholesale preorder, written in the same step as the
// draft order intent (channels_drafts) and before anything is sent.
export function recordIntent(d, v, env, shop, entry) {
  const now = Date.now();
  d.run(
    `INSERT INTO channels_wholesale(shop,key,id,quantity,eta,locale,tag,state,buyer,customer_tag,created,updated)
     VALUES(?,?,?,?,?,?,?,'pending',?,?,?,?)`,
    shop,
    entry.key,
    entry.id,
    entry.quantity,
    entry.eta,
    entry.locale,
    entry.tag,
    v.seal(shop, {
      company: String(entry.company ?? "").slice(0, 200),
      location: String(entry.location ?? "").slice(0, 200),
    }),
    customerTag(env, shop, entry.customer),
    now,
    now,
  );
}

// Follow the draft order intent. The preorder exists once Shopify confirmed
// the draft, and never existed when Shopify refused or never created it.
export function follow(d, shop, key) {
  const intent = d.one(
    "SELECT state,draft,name FROM channels_drafts WHERE shop=? AND key=?",
    shop,
    key,
  );
  if (!intent || intent.state === "rejected" || intent.state === "absent") {
    d.run(
      "DELETE FROM channels_wholesale WHERE shop=? AND key=? AND state='pending'",
      shop,
      key,
    );
    return;
  }
  if (intent.state === "created")
    d.run(
      `UPDATE channels_wholesale SET state='draft',draft=?,name=?,recheck=1,updated=?
       WHERE shop=? AND key=? AND state='pending'`,
      intent.draft,
      intent.name,
      Date.now(),
      shop,
      key,
    );
}

const find = (d, shop, key) =>
  d.one("SELECT * FROM channels_wholesale WHERE shop=? AND key=?", shop, key);
function set(d, row, fields, now = Date.now()) {
  const names = Object.keys(fields);
  d.run(
    `UPDATE channels_wholesale SET ${names.map((name) => name + "=?,").join("")}updated=? WHERE shop=? AND key=?`,
    ...names.map((name) => fields[name]),
    now,
    row.shop,
    row.key,
  );
  return find(d, row.shop, row.key);
}

function queueMail(d, shop, ref, kind, was = null, next = null) {
  const now = Date.now();
  if (kind === "placed") {
    // One confirmation per preorder, however often the draft is read.
    if (
      d.one(
        "SELECT 1 FROM channels_wholesale_mail WHERE shop=? AND ref=? AND kind='placed'",
        shop,
        ref,
      )
    )
      return;
  } else if (
    // A date that moves again before the notice was composed changes that
    // notice instead of adding a second one.
    d.run(
      `UPDATE channels_wholesale_mail SET next=?,updated=? WHERE shop=? AND ref=?
         AND kind='delayed' AND state='pending' AND message IS NULL AND attempts=0`,
      next,
      now,
      shop,
      ref,
    ).changes
  )
    return;
  d.run(
    "INSERT INTO channels_wholesale_mail(shop,key,ref,kind,was,next,created,updated) VALUES(?,?,?,?,?,?,?,?)",
    shop,
    randomUUID(),
    ref,
    kind,
    was,
    next,
    now,
    now,
  );
}

function applyOrder(ctx, row, order) {
  const { d, env, shop } = ctx;
  if (!order) return set(d, row, { state: "deleted", recheck: 0 });
  if (order.cancelledAt) return set(d, row, { state: "cancelled", recheck: 0 });
  const known = row.lines ? new Set(JSON.parse(row.lines)) : null;
  const ours = order.lineItems.nodes.filter((line) =>
    known ? known.has(line.id) : line.variant?.id === variantGid + row.id,
  );
  const live = ours.filter((line) => line.currentQuantity > 0);
  const units = live.reduce((sum, line) => sum + line.currentQuantity, 0);
  const fields = {
    lines: JSON.stringify((known ? ours : live).map((line) => line.id)),
    quantity: units,
    test: order.test ? 1 : 0,
    customer_tag:
      customerTag(env, shop, order.customer?.id) ?? row.customer_tag,
    recheck: 0,
  };
  if (!units) return set(d, row, { ...fields, state: "cancelled" });
  const open = live.some((line) => line.unfulfilledQuantity > 0);
  return set(d, row, { ...fields, state: open ? "ordered" : "fulfilled" });
}
const readOrder = async (g, id) =>
  (await g(queries.order, { id: "gid://shopify/Order/" + id }))?.order;

// One fresh read of a preorder's draft or order. Reading only.
export async function syncWholesale(ctx, row, g, now = Date.now()) {
  const { d, shop } = ctx;
  d.run(
    "UPDATE channels_wholesale SET checked=? WHERE shop=? AND key=?",
    now,
    shop,
    row.key,
  );
  if (row.state === "ordered" || row.state === "fulfilled")
    return applyOrder(ctx, row, await readOrder(g, row.order_id));
  if (row.state !== "draft" || !row.draft) return row;
  const draft = (await g(queries.draft, { id: row.draft }))?.draftOrder;
  // Gone: our own delete took effect, or staff deleted it in Shopify.
  if (!draft)
    return set(d, row, { state: "deleted", remove: null, recheck: 0 });
  if (draft.status === "COMPLETED" && draft.order?.id) {
    const id = /(\d{1,24})$/.exec(draft.order.id)?.[1];
    if (!id) return row;
    const order = await readOrder(g, id);
    // A just-created order can be briefly unreadable. Look again later.
    if (!order) return row;
    row = set(d, row, { order_id: id, lines: null, remove: null });
    row = applyOrder(ctx, row, order);
    // The confirmation, with the cancellation link, is owed from now on.
    if (row.state === "ordered" || row.state === "fulfilled")
      queueMail(d, shop, row.key, "placed");
    return row;
  }
  const units = draft.lineItems.nodes
    .filter((line) => line.variant?.id === variantGid + row.id)
    .reduce((sum, line) => sum + line.quantity, 0);
  // Staff removed the preorder line from the draft.
  if (!units)
    return set(d, row, { state: "cancelled", quantity: 0, recheck: 0 });
  return set(d, row, {
    quantity: units,
    recheck: 0,
    // A delete whose answer was lost did not happen when the draft is
    // still there ten minutes later. The merchant may then ask again.
    ...(row.remove && now - (row.remove_at ?? 0) > 10 * minute
      ? { remove: null }
      : {}),
  });
}

// Merchant cancellation before the buyer completed the draft: the draft is
// deleted. Intent first, one mutation, confirmed by reading; an unanswered
// delete is only ever followed by reads.
export async function cancelDraft(ctx, key, g) {
  const { d, shop } = ctx;
  let row = find(d, shop, key);
  if (!row) return { ok: false, reason: "unknown" };
  const answer = (entry) =>
    entry.state === "deleted" || entry.state === "cancelled"
      ? { ok: true, state: entry.state }
      : { ok: false, reason: entry.remove ? "pending" : entry.state };
  if (row.state !== "draft") return answer(row);
  if (row.remove) {
    try {
      row = await syncWholesale(ctx, row, g);
    } catch (error) {
      if (!denied(error)) throw error;
    }
    if (row.state !== "draft" || row.remove) return answer(row);
  }
  row = set(d, row, { remove: "sending", remove_at: Date.now() });
  let result;
  try {
    result = (await g(queries.remove, { input: { id: row.draft } }))
      ?.draftOrderDelete;
  } catch (error) {
    if (denied(error)) {
      // Shopify refused before running anything.
      set(d, row, { remove: null });
      return { ok: false, reason: "scope" };
    }
    set(d, row, { remove: "uncertain" });
    return { ok: false, reason: "pending" };
  }
  try {
    const draft = (await g(queries.draft, { id: row.draft }))?.draftOrder;
    if (!draft)
      return answer(
        set(d, row, { state: "deleted", remove: null, recheck: 0 }),
      );
    if (result?.deletedId) {
      // Shopify says deleted, the read still shows it. Read again later.
      set(d, row, { remove: "uncertain", recheck: 1 });
      return { ok: false, reason: "pending" };
    }
    // Refused. The buyer may have completed it in the meantime, or a
    // checkout is in progress. Nothing was deleted.
    row = set(d, row, { remove: null, recheck: 1 });
    return {
      ok: false,
      reason: draft.status === "COMPLETED" ? "ordered" : "refused",
    };
  } catch {
    set(d, row, { remove: "uncertain", recheck: 1 });
    return { ok: false, reason: "pending" };
  }
}

// Webhooks and events only mark. The worker reads.
export function markOrder(d, shop, orderId) {
  const id = /^(?:gid:\/\/shopify\/Order\/)?(\d{1,24})$/.exec(
    String(orderId ?? ""),
  )?.[1];
  if (!id) return;
  d.run(
    "UPDATE channels_wholesale SET recheck=1 WHERE shop=? AND order_id=? AND state IN('ordered','fulfilled')",
    shop,
    id,
  );
}
// orders/create: an order made from a draft keeps the draft's tags, so the
// preorder's own tag tells which draft was just completed. This only makes
// the next read sooner; the periodic read finds it without the webhook.
export function markTags(d, shop, tags) {
  const list = Array.isArray(tags) ? tags : String(tags ?? "").split(",");
  for (const tag of list.slice(0, 250)) {
    const value = String(tag).trim();
    if (/^psk-[a-f0-9]{24}$/.test(value))
      d.run(
        "UPDATE channels_wholesale SET recheck=1 WHERE shop=? AND tag=? AND state IN('pending','draft')",
        shop,
        value,
      );
  }
}

// A ship date that moved on the live offer is told to every wholesale buyer
// whose preorder is still open, once per change.
export function noticeDelays(d, shop) {
  for (const row of d.all(
    `SELECT w.key,w.eta,i.eta AS next FROM channels_wholesale w
     JOIN items i ON i.shop=w.shop AND i.id=w.id
     WHERE w.shop=? AND w.state IN('draft','ordered') AND w.eta IS NOT NULL
       AND i.plan IS NOT NULL AND i.eta IS NOT NULL AND i.eta<>w.eta
     ORDER BY w.created LIMIT 25`,
    shop,
  ))
    d.atomic(() => {
      if (
        d.run(
          "UPDATE channels_wholesale SET eta=?,updated=? WHERE shop=? AND key=? AND eta=?",
          row.next,
          Date.now(),
          shop,
          row.key,
          row.eta,
        ).changes
      )
        queueMail(d, shop, row.key, "delayed", row.eta, row.next);
    });
}

const address = z.email().max(254);
const flat = (value, size) =>
  String(value ?? "")
    .replace(/[\x00-\x1f\x7f]+/g, " ")
    .trim()
    .slice(0, size);
const safe = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

// Compose one message from a fresh read. Returns a closing state or the
// message. Read-only towards Shopify.
async function compose(ctx, job, g) {
  const { d, v, env, shop } = ctx;
  const row = find(d, shop, job.ref);
  if (!row || !["draft", "ordered"].includes(row.state)) return "inactive";
  if (job.kind === "placed" && row.state !== "ordered") return "inactive";
  v.audit(shop, "wholesale_message");
  const title = flat(
    d.one("SELECT title FROM items WHERE shop=? AND id=?", shop, row.id)?.title,
    300,
  );
  let store, name, email, locale, manage, order;
  if (row.state === "ordered") {
    const data = await g(queries.orderMail, {
      id: "gid://shopify/Order/" + row.order_id,
    });
    order = data?.order;
    if (!order?.id || order.cancelledAt) return "inactive";
    // Outside production only test orders may produce buyer mail.
    if (env.NODE_ENV !== "production" && !order.test) return "blocked";
    store = data.shop?.name;
    name = order.name;
    email = order.email;
    locale = order.customerLocale ?? row.locale;
    manage = await manageLink({ d, v, env }, shop, row.order_id);
  } else {
    const data = await g(queries.draftMail, { id: row.draft });
    const draft = data?.draftOrder;
    if (!draft?.id || draft.status === "COMPLETED") return "inactive";
    store = data.shop?.name;
    name = draft.name;
    email = draft.email;
    locale = row.locale;
  }
  if (!address.safeParse(email).success) return "no_contact";
  store = flat(store || shop.split(".")[0], 120);
  if (job.kind === "placed")
    return {
      to: email,
      ...confirmation(localeOf(locale), {
        store,
        order: name,
        lines: [{ title, count: row.quantity, ships: row.eta }],
        others: false,
        charged: order.totalReceivedSet?.presentmentMoney ?? null,
        outstanding: order.totalOutstandingSet?.presentmentMoney ?? null,
        manage,
      }),
    };
  const text = strings[language(locale)].delay;
  const values = {
    store,
    title,
    order: flat(name, 60),
    was: job.was,
    date: job.next,
    count: row.quantity,
  };
  const lines = [
    fill(text.intro, values),
    fill(text.item, values),
    fill(text.was, values),
    fill(text.now, values),
    text.estimate,
  ];
  const link =
    typeof manage === "string" && /^https:\/\/[^\s<>"']{1,2000}$/.test(manage)
      ? manage
      : null;
  return {
    to: email,
    subject: flat(fill(text.subject, values), 200),
    text: [
      ...lines,
      ...(link ? ["", text.cancel, text.manage + ": " + link] : []),
    ].join("\n"),
    html:
      '<div style="background:white;color:#252525;max-width:560px;font:16px/1.6 system-ui,sans-serif;padding:24px">' +
      lines.map((line) => "<p>" + safe(line) + "</p>").join("") +
      (link
        ? "<p>" +
          safe(text.cancel) +
          '</p><p><a href="' +
          safe(link) +
          '">' +
          safe(text.manage) +
          "</a></p>"
        : "") +
      "</div>",
  };
}

// Send what is due. A message is composed once and sealed, so a retry
// carries the identical payload.
export async function deliverMail(ctx, g, now = Date.now()) {
  const { d, v, shop } = ctx;
  for (const job of d.all(
    "SELECT * FROM channels_wholesale_mail WHERE shop=? AND state='pending' AND retry<=? ORDER BY created LIMIT 5",
    shop,
    now,
  )) {
    const close = (state) =>
      d.run(
        "UPDATE channels_wholesale_mail SET state=?,message=NULL,updated=? WHERE shop=? AND key=? AND state='pending'",
        state,
        Date.now(),
        shop,
        job.key,
      );
    if (now - job.created >= retryWindow) {
      // If a request ever left, its outcome stays unknown for good.
      close(job.attempts ? "uncertain" : "expired");
      continue;
    }
    let message;
    try {
      message = job.message
        ? v.open(shop, job.message)
        : await compose(ctx, job, g);
    } catch (error) {
      if (denied(error)) return;
      message = null;
    }
    if (typeof message === "string") {
      close(message);
      continue;
    }
    let result = "retry";
    if (message) {
      if (!job.message)
        d.run(
          "UPDATE channels_wholesale_mail SET message=?,updated=? WHERE shop=? AND key=? AND state='pending'",
          v.seal(shop, message),
          Date.now(),
          shop,
          job.key,
        );
      result = await ctx.mail.send(
        shop,
        { key: "wholesale-" + job.key, ...message },
        // A shop on Klaviyo delivery hands buyer messages to Klaviyo.
        { kind: job.kind },
      );
    }
    const state = {
      accepted: "sent",
      failed: "failed",
      changed: "failed",
      blocked: "blocked",
    }[result];
    if (state) close(state);
    else
      d.run(
        "UPDATE channels_wholesale_mail SET attempts=attempts+?,retry=?,updated=? WHERE shop=? AND key=? AND state='pending'",
        message ? 1 : 0,
        Date.now() +
          Math.min(minute * 2 ** Math.min(job.attempts, 10), 30 * minute),
        Date.now(),
        shop,
        job.key,
      );
  }
}

// One bounded worker pass: read what is due, notice moved dates, send.
export async function wholesaleTick(ctx) {
  const { d, shop, g, now } = ctx;
  const rows = d.all(
    `SELECT * FROM channels_wholesale WHERE shop=?
       AND state IN('draft','ordered','fulfilled')
       AND (recheck=1 OR (state<>'fulfilled' AND checked<=?-CASE
         WHEN state='ordered' THEN ${6 * 60 * minute}
         WHEN created>?-${7 * day} THEN ${10 * minute}
         ELSE ${60 * minute} END))
     ORDER BY recheck DESC,checked LIMIT 5`,
    shop,
    now,
    now,
  );
  for (const row of rows)
    try {
      await syncWholesale(ctx, row, g, now);
    } catch (error) {
      // Without the scope nothing can be read. Try again on a later pass.
      if (!denied(error)) throw error;
      break;
    }
  noticeDelays(d, shop);
  await deliverMail(ctx, g, now);
}

// The merchant's report. Totals carry no buyer value. Rows name the company
// and are only built for staff who may see orders.
export function wholesaleReport(ctx) {
  const { d, v, shop } = ctx;
  const totals = d.one(
    `SELECT
       coalesce(sum(state IN('pending','draft')),0) drafts,
       coalesce(sum(CASE WHEN state IN('pending','draft') THEN quantity END),0) draftUnits,
       coalesce(sum(state IN('ordered','fulfilled') AND test=0),0) orders,
       coalesce(sum(CASE WHEN state IN('ordered','fulfilled') AND test=0 THEN quantity END),0) units,
       coalesce(sum(state IN('ordered','fulfilled') AND test=1),0) tests
     FROM channels_wholesale WHERE shop=?`,
    shop,
  );
  if (!ctx.staff?.canReport) return { canView: false, totals, rows: [] };
  const rows = d.all(
    `SELECT w.*,i.title FROM channels_wholesale w
     LEFT JOIN items i ON i.shop=w.shop AND i.id=w.id
     WHERE w.shop=? ORDER BY w.created DESC LIMIT 50`,
    shop,
  );
  if (rows.length) v.audit(shop, "wholesale_report", ctx.subject);
  return {
    canView: true,
    totals,
    rows: rows.map((row) => {
      let buyer = {};
      try {
        buyer = row.buyer ? v.open(shop, row.buyer) : {};
      } catch {
        // An unreadable label is shown as missing.
      }
      return {
        key: row.key,
        id: row.id,
        title: row.title ?? null,
        // The marker every report row of this kind carries.
        channel: "wholesale",
        company: [buyer.company, buyer.location].filter(Boolean).join(" · "),
        quantity: row.quantity,
        eta: row.eta,
        state: row.state,
        name: row.name ?? null,
        ordered: Boolean(row.order_id),
        test: Boolean(row.test),
        removing: Boolean(row.remove),
        created: row.created,
      };
    }),
  };
}

export function eraseCustomer(ctx, customer) {
  const tag = customerTag(ctx.env, ctx.shop, customer);
  if (!tag) return;
  const { d, shop } = ctx;
  d.run(
    `DELETE FROM channels_wholesale_mail WHERE shop=? AND ref IN(
       SELECT key FROM channels_wholesale WHERE shop=? AND customer_tag=?)`,
    shop,
    shop,
    tag,
  );
  d.run(
    "DELETE FROM channels_wholesale WHERE shop=? AND customer_tag=?",
    shop,
    tag,
  );
}
export function eraseOrder(ctx, orderId) {
  const { d, shop } = ctx;
  const id = String(orderId);
  d.run(
    `DELETE FROM channels_wholesale_mail WHERE shop=? AND ref IN(
       SELECT key FROM channels_wholesale WHERE shop=? AND order_id=?)`,
    shop,
    shop,
    id,
  );
  d.run("DELETE FROM channels_wholesale WHERE shop=? AND order_id=?", shop, id);
}

// Retention. Local deletes only.
export function expireWholesale(ctx) {
  const { d, shop, now } = ctx;
  d.run(
    `UPDATE channels_wholesale_mail SET state='expired',message=NULL,updated=?
     WHERE shop=? AND state='pending' AND created<=?`,
    now,
    shop,
    now - 2 * retryWindow,
  );
  const mail = d.run(
    `DELETE FROM channels_wholesale_mail WHERE shop=? AND rowid IN(
       SELECT rowid FROM channels_wholesale_mail WHERE shop=? AND created<=? LIMIT 500)`,
    shop,
    shop,
    now - 30 * day,
  ).changes;
  // A preorder that ended is kept 180 days for the report. Nothing
  // outlives 400 days, like the cancellation feature's records.
  const rows = d.run(
    `DELETE FROM channels_wholesale WHERE shop=? AND rowid IN(
       SELECT rowid FROM channels_wholesale WHERE shop=? AND (
         (state IN('cancelled','deleted','fulfilled') AND updated<=?) OR created<=?)
       LIMIT 500)`,
    shop,
    shop,
    now - 180 * day,
    now - 400 * day,
  ).changes;
  return mail === 500 || rows === 500;
}
