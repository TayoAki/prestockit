// Order texts (parity row 39, text part): what FEATURE_SMS adds when
// FEATURE_ORDER_MAIL is on as well and the merchant has "confirm" switched on.
//
// - The preorder confirmation carries the ship date of the order's selling
//   plans and a short link to the buyer's "Manage or cancel your preorder"
//   page, and is also sent for an order that is not paid at checkout
//   (orders/create), as the confirmation email is.
// - A buyer whose ship date moved gets one text per delay notice, after the
//   built-in delay email for that notice was accepted.
//
// Nothing here decides who may be texted or sends anything by itself. The
// consent rule (Shopify SMS consent for the order's customer), the opt-out
// list, the destination allow-list, quiet hours, the monthly budget, the
// intent row, the provider request and the ledger are the ones in index.js,
// handed in as "kit". With FEATURE_ORDER_MAIL off every function is inert and
// the feature behaves as it did without this file.
import { randomBytes } from "node:crypto";
import { manageLink } from "../order-mail/manage.js";
import { parsePhone, priceTable } from "./phone.js";
import { countSegments } from "./segments.js";
import { delayText, orderConfirmText } from "./order-messages.js";

const day = 86400000;
// orders/create arrives while the payment may still be settling, and
// orders/paid usually follows within seconds. The same wait as the
// confirmation email (features/order-mail).
export const settle = 120000;
const proxyPath = "/apps/stock-options/f/sms";
// 16 letters from a 62 letter alphabet (95 bits). Unlike a restock link this
// one is per order and opens the buyer's own page, so it must not be
// guessable.
const codePattern = /^[A-Za-z0-9]{16}$/;
const orderGid = /^gid:\/\/shopify\/Order\/([1-9]\d{0,22})$/;
const shipDate = /^Preorder · ships (\d{4}-\d{2}-\d{2})$/;

export function migrateOrderTexts(db) {
  db.exec(`
    -- One short link per order to its "manage or cancel" page. The target is
    -- resolved at each visit and never stored.
    CREATE TABLE IF NOT EXISTS sms_order_links(
      code TEXT PRIMARY KEY,
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,created INTEGER NOT NULL,
      UNIQUE(shop,order_id));
    -- One row per delay notice (the key of the built-in "delays" row) that
    -- was considered for a text, so a notice is texted at most once.
    CREATE TABLE IF NOT EXISTS sms_delay_texts(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      key TEXT NOT NULL,order_id TEXT,
      state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN('queued','done')),
      queued INTEGER NOT NULL,retry INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,key));
    CREATE INDEX IF NOT EXISTS sms_delay_texts_order ON sms_delay_texts(shop,order_id);
  `);
}

// kit: { clock, gate, record, attempt, shopTag, orderQuery } from index.js.
// link replaces the cancellation link lookup in tests.
export function orderTexts(kit, link = manageLink) {
  const { clock, gate, record, attempt, shopTag, orderQuery } = kit;
  const on = (env) => env.FEATURE_ORDER_MAIL === "1";

  function code() {
    const letters =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let out = "";
    while (out.length < 16) {
      const byte = randomBytes(1)[0];
      if (byte < 248) out += letters[byte % 62];
    }
    return out;
  }
  // The short link for one order, or null when the buyer has no manage page
  // (the cancellation feature is absent or off). Asking again returns the
  // same link.
  async function cancelLink(ctx, settings, orderId) {
    const target = await link(
      { d: ctx.d, v: ctx.v, env: ctx.env },
      ctx.shop,
      orderId,
    );
    if (!target) return null;
    ctx.d.run(
      "INSERT OR IGNORE INTO sms_order_links(code,shop,order_id,created) VALUES(?,?,?,?)",
      code(),
      ctx.shop,
      orderId,
      clock(),
    );
    const row = ctx.d.one(
      "SELECT code FROM sms_order_links WHERE shop=? AND order_id=?",
      ctx.shop,
      orderId,
    );
    if (!row) return null;
    if (settings.link_mode === "custom" && settings.link_host)
      return "https://" + settings.link_host + "/f/sms/c/" + row.code;
    if (settings.link_mode === "storefront" && settings.link_host)
      return "https://" + settings.link_host + proxyPath + "/c/" + row.code;
    return ctx.env.APP_URL + "/f/sms/c/" + row.code;
  }

  // The confirmation text for an order the caller has already found to be a
  // preorder of this shop. lines are its preorder lines.
  async function confirmBody(ctx, settings, order, lines, orderId) {
    const dates = lines
      .map(
        (line) =>
          shipDate.exec(line.sellingPlan?.name ?? "")?.[1] ??
          ctx.d.one(
            "SELECT eta FROM items WHERE shop=? AND id=?",
            ctx.shop,
            /(\d+)$/.exec(line.variant?.id ?? "")?.[1] ?? "",
          )?.eta,
      )
      .filter(Boolean);
    return orderConfirmText(order.customerLocale, {
      brand: settings.brand,
      name: order.name,
      dates,
      cancel: await cancelLink(ctx, settings, orderId),
    });
  }

  // orders/create: an order whose payment is only authorized, pending or a
  // deposit gets no orders/paid at checkout. Record the ID and return.
  function created(ctx, payload) {
    if (!on(ctx.env)) return;
    const id = orderGid.exec(payload?.admin_graphql_api_id ?? "")?.[1];
    if (!id) return;
    const s = ctx.d.one(
      "SELECT enabled,confirm FROM sms_settings WHERE shop=?",
      ctx.shop,
    );
    if (!s?.enabled || !s.confirm) return;
    const now = clock();
    ctx.d.run(
      "INSERT OR IGNORE INTO sms_orders(shop,order_id,queued,retry) VALUES(?,?,?,?)",
      ctx.shop,
      id,
      now,
      now + settle,
    );
  }
  // orders/paid: an order that is only waiting for its payment to settle is
  // due now. An order the worker already deferred keeps its own wait.
  function paid(ctx, id) {
    if (!on(ctx.env)) return;
    const now = clock();
    ctx.d.run(
      `UPDATE sms_orders SET retry=? WHERE shop=? AND order_id=? AND state='queued'
         AND retry>? AND retry<=queued+?`,
      now,
      ctx.shop,
      id,
      now,
      settle,
    );
  }

  // Delay notices. The built-in path (delays.js) decides that a ship date
  // moved, which lines are affected and whether the buyer is told, and
  // emails the notice. A notice it marked accepted is offered here once.
  async function delayNotices(ctx, api, settings) {
    if (!on(ctx.env) || !settings.enabled || !settings.confirm) return;
    const { d, shop } = ctx;
    const now = clock();
    // Only notices raised since the settings were last saved: switching
    // order texts on never texts about an older delay.
    d.run(
      `INSERT OR IGNORE INTO sms_delay_texts(shop,key,queued)
       SELECT n.shop,n.key,? FROM delays n
       JOIN delay_context c ON c.shop=n.shop AND c.key=n.key
       WHERE n.shop=? AND n.state='accepted' AND c.order_ref IS NOT NULL
         AND n.created>=? AND n.created>?`,
      now,
      shop,
      settings.updated,
      now - 2 * day,
    );
    const done = (key) =>
      d.run(
        "UPDATE sms_delay_texts SET state='done' WHERE shop=? AND key=?",
        shop,
        key,
      );
    let audited = false;
    for (const row of d.all(
      `SELECT t.key,t.queued,c.order_ref,c.revision_ms,
         EXISTS(SELECT 1 FROM delay_context c2 JOIN delays n2
                ON n2.shop=c2.shop AND n2.key=c2.key
                WHERE c2.shop=c.shop AND c2.group_tag=c.group_tag
                  AND n2.rowid>n.rowid AND n2.state IN('pending','accepted')) newer
       FROM sms_delay_texts t
       LEFT JOIN delays n ON n.shop=t.shop AND n.key=t.key
       LEFT JOIN delay_context c ON c.shop=t.shop AND c.key=t.key
       WHERE t.shop=? AND t.state='queued' AND t.retry<=?
       ORDER BY t.queued LIMIT 5`,
      shop,
      now,
    )) {
      // Erased, replaced by a newer date, already past, or too late to be
      // news: no text.
      if (
        !row.order_ref ||
        row.newer ||
        !(row.revision_ms > now) ||
        now - row.queued > day
      ) {
        done(row.key);
        continue;
      }
      if (!audited) {
        ctx.v.audit(shop, "sms_delay_send");
        audited = true;
      }
      const gid = ctx.v.open(shop, row.order_ref);
      const id = orderGid.exec(gid ?? "")?.[1];
      if (!id) {
        done(row.key);
        continue;
      }
      // Kept so that an order erasure can find this row and its text.
      d.run(
        "UPDATE sms_delay_texts SET order_id=? WHERE shop=? AND key=?",
        id,
        shop,
        row.key,
      );
      const { order } = await ctx.g(orderQuery, { id: gid });
      // The same consent rule as the confirmation: Shopify SMS consent for
      // this number.
      const contact = order?.customer?.defaultPhoneNumber;
      const parsed =
        contact?.marketingState === "SUBSCRIBED"
          ? parsePhone(contact.phoneNumber)
          : null;
      const body =
        order && !order.cancelledAt && parsed
          ? delayText(order.customerLocale, {
              brand: settings.brand,
              name: order.name,
              when: new Date(row.revision_ms).toISOString().slice(0, 10),
              cancel: await cancelLink(ctx, settings, id),
            })
          : null;
      if (!body) {
        done(row.key);
        continue;
      }
      const cost =
        countSegments(body) * (priceTable(ctx.env)[parsed.country] ?? 0);
      const verdict = gate(
        ctx,
        settings,
        { e164: parsed.e164, country: parsed.country, area: parsed.area, cost },
        now,
      );
      if (verdict.no) {
        done(row.key);
        continue;
      }
      if (verdict.wait) {
        d.run(
          "UPDATE sms_delay_texts SET retry=? WHERE shop=? AND key=?",
          verdict.wait,
          shop,
          row.key,
        );
        continue;
      }
      // The end of the notice and the intent row commit together, and the
      // one-confirmation index covers the reference: one notice, one text.
      let message;
      d.atomic(() => {
        if (!done(row.key).changes) return;
        message = record(
          ctx,
          {
            kind: "confirm",
            ref: "delay:" + row.key,
            tag: shopTag(ctx.env, shop, parsed.e164),
            phone: parsed.e164,
            body,
            country: parsed.country,
            area: parsed.area,
          },
          now,
        );
      });
      if (message) await attempt(ctx, api, message);
    }
  }

  // GET /c/<code> on the app proxy and on the public router. Sends the
  // buyer to the cancellation feature's own signed page. Nothing about the
  // visit is counted or stored: the link belongs to one buyer.
  function mount(router, ctx, limit, shopOf) {
    router.get("/c/:code", limit, async (req, res) => {
      res.set({
        "Cache-Control": "no-store",
        "X-Robots-Tag": "noindex, nofollow",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
      });
      const row =
        on(ctx.env) && codePattern.test(req.params.code)
          ? ctx.d.one(
              "SELECT shop,order_id FROM sms_order_links WHERE code=?",
              req.params.code,
            )
          : null;
      const shop = shopOf(req);
      if (
        !row ||
        (shop && row.shop !== shop) ||
        !ctx.permitted(row.shop) ||
        !ctx.accepted(row.shop)
      )
        return res.sendStatus(404);
      // Only a destination the cancellation feature signed, never one from
      // the request.
      const target = await link(
        { d: ctx.d, v: ctx.v, env: ctx.env },
        row.shop,
        row.order_id,
      );
      if (!target) return res.sendStatus(404);
      res.redirect(302, target);
    });
  }

  // orders_to_redact: the link, the notice rows and their texts.
  function eraseOrder(ctx, orderId) {
    const id = String(orderId);
    ctx.d.run(
      `DELETE FROM sms_messages WHERE shop=? AND kind='confirm' AND ref IN (
         SELECT 'delay:'||key FROM sms_delay_texts WHERE shop=? AND order_id=?)`,
      ctx.shop,
      ctx.shop,
      id,
    );
    ctx.d.run(
      "DELETE FROM sms_delay_texts WHERE shop=? AND order_id=?",
      ctx.shop,
      id,
    );
    ctx.d.run(
      "DELETE FROM sms_order_links WHERE shop=? AND order_id=?",
      ctx.shop,
      id,
    );
  }

  return {
    on,
    confirmBody,
    created,
    paid,
    delayNotices,
    mount,
    eraseOrder,
    // [table, column, age] for index.js: erase.shop and expire. A link lives
    // as long as the cancellation feature keeps its own (400 days).
    tables: [
      ["sms_delay_texts", "queued", 30 * day],
      ["sms_order_links", "created", 400 * day],
    ],
  };
}
