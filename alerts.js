import { resolveSender } from "./features/sender/resolve.js";
import { eraseOrderTags } from "./order-tags.js";
import { forgetPaidOrder } from "./tag-inbox.js";
import { randomUUID, createHmac } from "node:crypto";
import {
  applyMailDesign,
  rememberLocale,
  makeReceipt,
  waitlistEnabled,
  startDelivery,
  finishDelivery,
  submissionError,
  retryWindow,
  delayOrderTag,
  trimErasures,
} from "./mail.js";
import { privateAlertLink } from "./alert-link.js";
import { sync } from "./shop.js";
import { z } from "zod";
import {
  confirmationNeeded,
  holdSignup,
  recordSignup,
  signupExtras,
  signupPolicy,
  withRejoin,
} from "./features/signup/core.js";
import { alertPlan } from "./features/markets/index.js";
const pendingLifetime = 90 * 86400000;
export const confirmAvailability = `query ConfirmAvailability($ids:[ID!]!){nodes(ids:$ids){... on ProductVariant{id sellableOnlineQuantity inventoryItem{tracked} product{status requiresSellingPlan onlineStoreUrl publishedAt}}}}`;
// EXTENSION POINT (features/alert-triggers). A feature may withhold a
// built-in restock email by leasing a row here: code '' holds every request
// for the variant, any other value holds that one request. A hold only
// applies while until_ms is in the future, so a feature that is switched off
// or stops running can never block alerts for good. Nothing else in this
// file reads or writes the table.
export const alertHolds = `CREATE TABLE IF NOT EXISTS alert_holds(
  shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
  id TEXT NOT NULL,code TEXT NOT NULL DEFAULT '',until_ms INTEGER NOT NULL,
  PRIMARY KEY(shop,id,code))`;
// Market rules apply only with the markets feature switched on and its
// tables present. Otherwise the sender is exactly what it was without it.
const marketRules = (d, env) =>
  env.FEATURE_MARKETS === "1" &&
  Boolean(
    d.one(
      "select 1 from sqlite_master where type='table' and name='markets_signups'",
    ),
  );
const requestNumber = (value) => {
  const number =
    typeof value === "string" ? value.replace(/[\s().-]/g, "") : "";
  return /^\+[1-9]\d{6,14}$/.test(number) ? number : null;
};
// Text message records exist only through features/sms. The request keeps
// the number when that feature is on, or when rows it wrote for this shop
// are still stored (written while it was on, exportable after it is off).
function hasTextRecords(d, env, shop) {
  if (env.FEATURE_SMS === "1") return true;
  const stored = (table, where, ...values) =>
    d.one("select 1 from sqlite_master where type='table' and name=?", table) &&
    d.one("select 1 from " + table + where + " limit 1", ...values);
  return Boolean(
    ["sms_subs", "sms_messages", "sms_orders"].some((table) =>
      stored(table, " where shop=?", shop),
    ) ||
    // Opt-outs are kept by number for every shop, not per shop.
    stored("sms_optouts", ""),
  );
}
export function recipientDigest(key, shop, email) {
  return createHmac("sha256", key)
    .update(shop + "|" + email.trim().toLowerCase())
    .digest("hex");
}
// hooks.channel(shop, "restock") may return another transport for one shop
// (Klaviyo delivery, features/klaviyo/events.js). It is called like fetch
// and answers like Resend, or returns null for the normal transport.
export function notifications(d, v, env, deliver = fetch, hooks = {}) {
  const waitingForCheck = new Map();
  d.run(alertHolds);
  const digest = (shop, email) => recipientDigest(env.DATA_KEY, shop, email);
  function suppressed(shop, recipient) {
    // Do not send another stored request to an address that just hard-bounced.
    // Scope to retained alerts for this merchant. Never make a marketing list.
    return !!d.one(
      `SELECT 1 FROM alerts a JOIN mail_jobs j ON j.shop=a.shop AND j.alert_code=a.code
      WHERE a.shop=? AND a.recipient=? AND a.sent>? AND j.state IN ('bounced','complained','suppressed') LIMIT 1`,
      shop,
      recipient,
      Date.now() - 30 * 86400000,
    );
  }
  function shopAtLimit(shop) {
    return d.one(
      "select 1 from alerts where shop=? and created>? limit 1 offset 499",
      shop,
      Date.now() - 3600000,
    );
  }
  function subscribe(
    shop,
    id,
    address,
    withReceipt = false,
    locale,
    publicRequest = false,
    previousReceipt,
    requestedUnits,
    // Prepared by signupExtras or by a signed link: { name, consent,
    // confirmed }. Ignored while FEATURE_SIGNUP is off.
    extras,
  ) {
    if (!waitlistEnabled(d, shop, id)) return false;
    const policy = signupPolicy(d, env, shop);
    const email = z.email().max(254).parse(address.trim());
    // A shop-wide limit must affect all recipients equally, including anyone
    // already registered or suppressed by an earlier provider event.
    const atLimit = shopAtLimit(shop);
    if (publicRequest && atLimit) return false;
    const recipient = digest(shop, email);
    const neutral = () => ({
      changes: 0,
      ...(withReceipt ? { receipt: makeReceipt(d, null, false) } : {}),
    });
    if (suppressed(shop, recipient)) return neutral();
    const recent = d.one(
      "select count(*) n, max(case when id=? and sent is null and attempt<7 then 1 else 0 end) duplicate from alerts where shop=? and recipient=? and created>?",
      id,
      shop,
      recipient,
      Date.now() - 86400000,
    );
    if (atLimit && !recent.duplicate) return false;
    if (recent.n >= 5 && !recent.duplicate)
      return publicRequest ? neutral() : false;
    const code = "v2-" + randomUUID();
    let result;
    d.atomic(() => {
      result = d.run(
        `insert into alerts(shop,id,recipient,email,code,created)
 select shop,id,?,?,?,? from items where shop=? and id=? and url is not null and stock<=0
 on conflict(shop,id,recipient) do update set email=excluded.email,code=excluded.code,created=excluded.created,sent=null,failed_at=null,attempt=0,retry=0,delivery=null,stock_ticket=null where alerts.sent is not null or alerts.attempt>=7 or alerts.created<=excluded.created-?`,
        recipient,
        v.seal(shop, email),
        code,
        Date.now(),
        shop,
        id,
        pendingLifetime,
      );
      // Renewals receive a new position even when the original row survived.
      // A duplicate signup has no effect on previously reviewed notices.
      if (result.changes)
        d.run(
          "INSERT OR REPLACE INTO signup_notices(shop,code,cursor) VALUES(?,?,?)",
          shop,
          code,
          randomUUID(),
        );
      // Only the newly created generation may record a preference. Never
      // change an existing request on the basis of an unverified email.
      if (result.changes && requestedUnits !== undefined)
        d.run(
          "INSERT INTO alert_quantities(code,units) VALUES(?,?)",
          code,
          requestedUnits,
        );
      // The language is recorded for the email designs, and with
      // FEATURE_I18N for the built-in messages too.
      if (
        result.changes &&
        (env.MAIL_TEMPLATES === "1" || env.FEATURE_I18N === "1")
      )
        rememberLocale(d, shop, code, locale);
      // Name, consent record and the Shopify customer intent belong to this
      // generation of the alert only. See features/signup.
      if (result.changes && policy)
        recordSignup(d, v, policy, shop, {
          id,
          recipient,
          code,
          email,
          extras,
        });
      if (withReceipt)
        result.receipt = makeReceipt(d, code, result.changes, {
          shop,
          id,
          recipient,
          previousReceipt,
        });
    });
    return result;
  }
  function hold(shop, id, address, locale, units, extras, market) {
    if (!waitlistEnabled(d, shop, id)) return false;
    const email = z.email().max(254).parse(address.trim());
    if (shopAtLimit(shop)) return false;
    const recipient = digest(shop, email);
    if (suppressed(shop, recipient)) return null;
    return holdSignup(d, v, shop, {
      id,
      recipient,
      email,
      locale,
      units,
      extras,
      market,
    });
  }
  // For a caller that adds an address on someone else's word (the Flow
  // action). The answers are those of subscribe. With double opt-in on
  // (features/signup) nothing becomes an alert: the request is held like a
  // storefront one from an unknown country, and the buyer is mailed the
  // link by that feature's worker.
  // market: { key, country } from the market gate (features/markets), kept
  // with a held request. Set by the server only.
  function subscribeOnBehalf(shop, id, address, market) {
    const policy = signupPolicy(d, env, shop);
    if (!policy || !confirmationNeeded(policy))
      return subscribe(shop, id, address);
    const held = hold(
      shop,
      id,
      address,
      undefined,
      undefined,
      signupExtras(policy),
      market,
    );
    return held === false ? false : { changes: 0, confirm: true };
  }
  function subscribePublic(
    shop,
    id,
    address,
    withReceipt = false,
    locale,
    previousReceipt,
    requestedUnits,
    // Unverified storefront input: { name, consent, country }. The built-in
    // /proxy/subscribe route sends none, which counts as an unknown country.
    // The country can only skip confirmation for a plain alert: a signup
    // with marketing consent is always held unless confirmation is off.
    // signup.market is set by the server only (features/markets): { key,
    // country } of a request that came through a market path.
    signup,
  ) {
    const policy = signupPolicy(d, env, shop);
    const extras = policy ? signupExtras(policy, signup, locale) : undefined;
    if (
      policy &&
      confirmationNeeded(policy, signup?.country, Boolean(extras.consent))
    ) {
      // Double opt-in. Nothing becomes an alert until the buyer opens the
      // signed link. The answer never depends on the address.
      const held = hold(
        shop,
        id,
        address,
        locale,
        requestedUnits,
        extras,
        signup?.market,
      );
      if (held === false) return false;
      return {
        accepted: true,
        confirm: true,
        ...(withReceipt ? { receipt: makeReceipt(d, null, false) } : {}),
        // For the caller that mails the link. Never send it to the buyer.
        ...(held ? { confirmation: held } : {}),
      };
    }
    const result = subscribe(
      shop,
      id,
      address,
      withReceipt,
      locale,
      true,
      previousReceipt,
      requestedUnits,
      extras,
    );
    if (result === false) return false;
    // Never reveal an address-specific quota, bounce, or previous request.
    return {
      accepted: true,
      ...(withReceipt ? { receipt: result.receipt } : {}),
    };
  }
  async function send(shop, fetcher = deliver, graphql) {
    // Shopify can report a change while either availability lookup is in
    // flight. The webhook only increments dirty until the next full sync.
    // Bind the claim to the observed revision even between two batch sends.
    const revision = d.one(
      "select dirty from stores where shop=?",
      shop,
    )?.dirty;
    if (revision == null) return;
    // The feature worker runs after the main sender. Refresh the holds first
    // so a restart, expired lease or new signup cannot bypass a shop's rules.
    const triggers =
      env.FEATURE_ALERT_TRIGGERS === "1"
        ? await import("./features/alert-triggers/index.js")
        : null;
    if (triggers) {
      triggers.applyLocationHolds({ d, shop });
      triggers.applyGroups({ d, shop });
    }
    // A process may have disappeared after crossing the provider boundary.
    // After the request timeout, quarantine the lease instead of resubmitting.
    d.run(
      `update mail_jobs set state='uncertain',retryable=0,updated=?
       where shop=? and kind in ('restock','test') and provider_tag is null
         and state='processing' and updated<=?`,
      Date.now(),
      shop,
      Date.now() - 120000,
    );
    let rows = d.all(
      `select * from alerts join items using(shop,id) left join alert_preferences using(shop,id)
      left join alert_pacing using(shop,id)
      left join alert_stock_limits using(shop,id) where shop=? and coalesce(enabled,1)=1
      and (coalesce(limited,0)=0 or stock_ticket=cycle or used<stock)
      and coalesce(email_enabled,1)=1 and (last_claim is null or last_claim+gap_minutes*60000<=?)
      and stock>=coalesce(minimum,1) and planonly=0 and url is not null and not exists(select 1 from pending_plans p where p.shop=alerts.shop and p.id=alerts.id) and sent is null and retry<=? and attempt<7 and created>?
      and not exists(select 1 from alert_holds h where h.shop=alerts.shop and h.id=alerts.id
       and h.code in ('',alerts.code) and h.until_ms>?)
      and not exists(select 1 from mail_jobs j where j.shop=alerts.shop and j.alert_code=alerts.code
       and (j.state not in ('retry','queued') or j.provider_tag is not null or j.started<=?))
      order by max(retry,created,case when limited=1 and stock_ticket is not cycle
                 then last_full_check else 0 end),created,code limit 20`,
      shop,
      Date.now(),
      Date.now(),
      Date.now() - pendingLifetime,
      Date.now(),
      Date.now() - retryWindow,
    );
    // Per-market alert rules (features/markets, FEATURE_MARKETS=1). An alert
    // whose market no longer receives alerts is not sent and not consumed: it
    // only moves behind the waiting recipients, without spending an attempt,
    // so it is sent if the merchant switches that market on again. Every
    // other alert links to its market's storefront and currency.
    if (marketRules(d, env))
      rows = rows.filter((row) => {
        const plan = alertPlan(d, shop, row.code);
        if (plan.send) {
          if (plan.url) row.url = plan.url;
          return true;
        }
        d.run(
          "update alerts set retry=? where shop=? and code=? and sent is null and attempt=?",
          Date.now(),
          shop,
          row.code,
          row.attempt,
        );
        return false;
      });
    // Online quantity can lag an inventory webhook. Wait one worker cycle and
    // read only the candidate variants again before claiming any delivery.
    let freshStock;
    if (graphql) {
      const previous = waitingForCheck.get(shop);
      if (!rows.length) {
        waitingForCheck.delete(shop);
        return;
      }
      waitingForCheck.set(shop, new Set(rows.map((r) => r.code)));
      const ids = [
        ...new Set(
          rows
            .filter((r) => previous?.has(r.code))
            .map((r) => "gid://shopify/ProductVariant/" + r.id),
        ),
      ];
      if (!ids.length) return;
      const { nodes } = await graphql(confirmAvailability, { ids });
      freshStock = new Map(
        nodes
          .filter(
            (n) =>
              n?.inventoryItem?.tracked &&
              Number.isSafeInteger(n.sellableOnlineQuantity) &&
              n.sellableOnlineQuantity > 0 &&
              n.product?.status === "ACTIVE" &&
              n.product.requiresSellingPlan === false &&
              (n.product.onlineStoreUrl || n.product.publishedAt),
          )
          .map((n) => [n.id, n.sellableOnlineQuantity]),
      );
      // Rotate stale candidates behind waiting recipients without charging an attempt.
      for (const row of rows) {
        if (
          previous.has(row.code) &&
          !(
            freshStock.get("gid://shopify/ProductVariant/" + row.id) >=
            (row.minimum || 1)
          )
        )
          d.run(
            "update alerts set retry=? where shop=? and code=? and sent is null and attempt=?",
            Date.now(),
            shop,
            row.code,
            row.attempt,
          );
      }
      rows = rows.filter(
        (r) =>
          previous.has(r.code) &&
          freshStock.get("gid://shopify/ProductVariant/" + r.id) >=
            (r.minimum || 1),
      );
    }
    const full = new Set();
    let dispatched = false;
    for (const row of rows) {
      const { code, attempt, title, url, id } = row;
      const gid = "gid://shopify/ProductVariant/" + id;
      if (
        row.limited &&
        (!graphql || (full.has(id) && row.stock_ticket !== row.cycle))
      )
        continue;
      // The next recipient may wait on a provider round trip. Re-read that variant
      // after each send rather than relying on the earlier batch snapshot.
      if (graphql && dispatched) {
        const { nodes } = await graphql(confirmAvailability, { ids: [gid] });
        const n = nodes?.[0];
        if (
          !n ||
          n.id !== gid ||
          !n.inventoryItem?.tracked ||
          !Number.isSafeInteger(n.sellableOnlineQuantity) ||
          !(n.sellableOnlineQuantity >= (row.minimum || 1)) ||
          n.product?.status !== "ACTIVE" ||
          n.product.requiresSellingPlan !== false ||
          !(n.product.onlineStoreUrl || n.product.publishedAt)
        )
          continue;
        freshStock.set(gid, n.sellableOnlineQuantity);
      }
      // Another worker or the previous row in this batch can already own
      // the slot. Commit the retry claim and per-variant clock together.
      let claimed = false;
      d.atomic(() => {
        const now = Date.now();
        // BEGIN IMMEDIATE serializes the allowance with the retry lease.
        // A retry owns its original slot until a complete sold-out observation.
        let debit = false;
        if (row.limited) {
          const limit = d.one(
            `SELECT b.used,b.cycle,a.stock_ticket,i.stock FROM alert_stock_limits b
             JOIN items i USING(shop,id) JOIN alerts a USING(shop,id)
             WHERE b.shop=? AND b.id=? AND b.limited=1 AND a.code=?`,
            shop,
            id,
            code,
          );
          if (
            !limit ||
            limit.cycle !== row.cycle ||
            !Number.isSafeInteger(limit.stock) ||
            !Number.isSafeInteger(freshStock.get(gid))
          )
            return;
          debit = limit.stock_ticket !== limit.cycle;
          if (
            debit &&
            limit.used >= Math.min(limit.stock, freshStock.get(gid))
          ) {
            // An older high sync can otherwise keep returning the same first
            // 20 requests forever. Rotate the whole variant, preserving the
            // signup order within it. Never spend another delivery attempt.
            if (limit.stock > limit.used)
              d.run(
                "update alert_stock_limits set last_full_check=? where shop=? and id=?",
                now,
                shop,
                id,
              );
            full.add(id);
            return;
          }
        }
        claimed = !!d.run(
          `update alerts set attempt=attempt+1,retry=? where shop=? and code=? and sent is null and attempt=? and retry<=?
          and not exists(select 1 from mail_jobs j where j.shop=alerts.shop and j.alert_code=alerts.code
            and (j.state not in ('retry','queued') or j.provider_tag is not null or j.started<=?))
          and not exists(select 1 from alert_holds h where h.shop=alerts.shop and h.id=alerts.id
            and h.code in ('',alerts.code) and h.until_ms>?)
          and not exists(select 1 from alert_pacing h where h.shop=alerts.shop and h.id=alerts.id
            and (h.email_enabled=0 or h.last_claim+h.gap_minutes*60000>?))
          and exists(select 1 from stores s where s.shop=alerts.shop and s.dirty=?)
          and not exists(select 1 from inventory_events e where e.shop=alerts.shop and e.processed is null)
          and created>? and not exists(select 1 from pending_plans pp where pp.shop=alerts.shop and pp.id=alerts.id) and exists(select 1 from items i left join alert_preferences p using(shop,id)
          where i.shop=alerts.shop and i.id=alerts.id and i.planonly=0 and i.url is not null and
          coalesce(p.enabled,1)=1 and coalesce(p.revision,0)=?
          and i.stock>=coalesce(p.minimum,1))`,
          Date.now() + 60000 * 2 ** attempt,
          shop,
          code,
          attempt,
          Date.now(),
          Date.now() - retryWindow,
          now,
          now,
          revision,
          Date.now() - pendingLifetime,
          row.revision ?? 0,
        ).changes;
        if (claimed && debit) {
          d.run(
            "update alert_stock_limits set used=used+1 where shop=? and id=?",
            shop,
            id,
          );
          d.run(
            "update alerts set stock_ticket=? where shop=? and id=? and code=?",
            row.cycle,
            shop,
            id,
            code,
          );
        }
        if (claimed)
          d.run(
            "update alert_pacing set last_claim=? where shop=? and id=?",
            now,
            shop,
            id,
          );
      });
      if (!claimed) continue;
      const legacySubmission =
        row.delivery &&
        !d.one(
          "select 1 from mail_jobs where shop=? and alert_code=?",
          shop,
          code,
        );
      const job = startDelivery(
        d,
        shop,
        "restock",
        code,
        Date.now(),
        legacySubmission ? attempt : attempt + 1,
      );
      if (suppressed(shop, row.recipient)) {
        d.atomic(() => {
          d.run(
            "update alerts set attempt=7,email='',delivery=null where shop=? and code=? and sent is null",
            shop,
            code,
          );
          finishDelivery(d, shop, job, env, "suppressed");
        });
        continue;
      }
      let uncertain = false,
        permanent = false,
        providerId;
      try {
        v.audit(shop, "restock_delivery");
        const prior = row.delivery ? v.open(shop, row.delivery) : null;
        if (
          legacySubmission ||
          (prior && Date.now() - prior.started >= retryWindow)
        ) {
          d.atomic(() => {
            finishDelivery(d, shop, job, env, "uncertain");
            d.run(
              "update alerts set attempt=7,email='',delivery=null where shop=? and code=? and sent is null",
              shop,
              code,
            );
          });
          continue;
        }
        const variantLink = new URL(url);
        if (
          variantLink.protocol !== "https:" ||
          variantLink.username ||
          variantLink.password
        ) {
          permanent = true;
          throw Error("Unsupported storefront destination");
        }
        variantLink.searchParams.set("variant", id);
        const address = prior ? null : v.open(shop, row.email);
        // The rejoin link (features/signup) is added once, before the body
        // is stored, so a retry repeats the identical message.
        const message =
          prior?.message ??
          withRejoin(
            d,
            v,
            env,
            shop,
            row,
            address,
            applyMailDesign(
              d,
              shop,
              env,
              "restock",
              {
                code,
                title,
                variantLink: variantLink.href,
                forget: privateAlertLink(env, shop, code),
              },
              {
                ...resolveSender(d, env, shop),
                to: [address],
                subject: "Back in stock at " + shop,
                text:
                  title +
                  " is available again. Stock may change.\n" +
                  variantLink.href +
                  "\n\nThis is your one-time stock alert. Remove your details at " +
                  privateAlertLink(env, shop, code),
              },
            ),
          );
        if (triggers && !prior)
          triggers.offerReminders({ d, shop, env }, row, message);
        if (env.localInbox) {
          if (
            shop !== "themelizard.myshopify.com" ||
            message.to[0] !== "restock@example.test"
          )
            throw Error("Only QA delivery allowed");
          const { default: mailer } = await import("nodemailer");
          if (
            !d.one(
              "select 1 from alerts where shop=? and code=? and sent is null",
              shop,
              code,
            )
          )
            continue;
          dispatched = true;
          await mailer
            .createTransport({
              host: "127.0.0.1",
              port: 25260,
              ignoreTLS: true,
              socketTimeout: 10000,
            })
            .sendMail({ ...message, from: "alerts@example.test" });
        } else {
          if (env.NODE_ENV !== "production" && message.to[0] !== env.QA_INBOX)
            throw Error("Only QA delivery allowed");
          // A throttled retry must reuse the exact original body.
          if (!prior)
            d.run(
              "update alerts set delivery=? where shop=? and code=? and sent is null",
              v.seal(shop, { started: Date.now(), message }),
              shop,
              code,
            );
          dispatched = true;
          uncertain = true;
          const r = await fetcher("https://api.resend.com/emails", {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(10000),
            headers: {
              Authorization: "Bearer " + env.RESEND_API_KEY,
              "Content-Type": "application/json",
              "Idempotency-Key": code,
            },
            body: JSON.stringify(message),
          });
          if (!r.ok) {
            const failure = submissionError(r.status);
            uncertain = failure === "uncertain";
            permanent = failure === "failed";
            throw Error("Delivery failed");
          }
          providerId = (await r.json()).id;
          if (
            typeof providerId !== "string" ||
            !providerId.trim() ||
            providerId.length > 256
          )
            throw Error("Missing receipt");
        }
        d.atomic(() => {
          finishDelivery(
            d,
            shop,
            job,
            env,
            "accepted",
            providerId,
            false,
            message,
          );
          d.run(
            "update alerts set sent=?,email='',delivery=null where shop=? and code=?",
            Date.now(),
            shop,
            code,
          );
        });
      } catch {
        const terminal = attempt >= 6 || permanent;
        d.atomic(() => {
          finishDelivery(
            d,
            shop,
            job,
            env,
            uncertain ? "uncertain" : terminal ? "failed" : "retry",
            undefined,
            !terminal && !uncertain,
          );
          if (terminal)
            d.run(
              "update alerts set attempt=7,email='',delivery=null where shop=? and code=? and sent is null",
              shop,
              code,
            );
        });
        console.warn("Email attempt failed", shop, attempt + 1);
      }
    }
  }
  function hook(shop, topic, p, event, source) {
    if (topic === "inventory_levels/update" && event) {
      d.atomic(() => {
        d.run(
          "delete from inventory_events where shop=? and received<?",
          shop,
          Date.now() - 604800000,
        );
        const { changes } = d.run(
          "insert or ignore into inventory_events(shop,event,received,source) select shop,?,?,? from stores where shop=?",
          event,
          Date.now(),
          source,
          shop,
        );
        if (changes)
          d.run("update stores set dirty=dirty+1 where shop=?", shop);
      });
      return;
    }
    if (topic === "app/uninstalled" || topic === "shop/redact") {
      waitingForCheck.delete(shop);
      d.run("delete from stores where shop=?", shop);
    } else if (topic === "customers/redact") {
      if (
        !p ||
        (p.shop_domain && p.shop_domain !== shop) ||
        !Array.isArray(p.orders_to_redact ?? [])
      )
        throw Error("Privacy erasure identity mismatch");
      v.audit(shop, "customer_redaction", "shopify");
      d.atomic(() => {
        const hashes = new Set();
        if (p.customer?.email) hashes.add(digest(shop, p.customer.email));
        for (const request of d.all(
          "select id,payload from requests where shop=?",
          shop,
        )) {
          const { customer } = v.open(shop, request.payload);
          if (
            (p.customer?.id &&
              String(customer?.id) === String(p.customer.id)) ||
            (p.customer?.email &&
              customer?.email &&
              digest(shop, p.customer.email) === digest(shop, customer.email))
          ) {
            if (customer?.email) hashes.add(digest(shop, customer.email));
            d.run(
              "delete from requests where shop=? and id=?",
              shop,
              request.id,
            );
          }
        }
        for (const recipient of hashes)
          d.run(
            "delete from alerts where shop=? and recipient=?",
            shop,
            recipient,
          );
        for (const id of new Set((p.orders_to_redact ?? []).map(String))) {
          if (!/^\d+$/.test(id)) throw Error("Invalid order reference");
          d.run("delete from orders where shop=? and id=?", shop, id);
          const tag = delayOrderTag(
            env.DATA_KEY,
            shop,
            "gid://shopify/Order/" + id,
          );
          forgetPaidOrder(d, shop, tag);
          eraseOrderTags(d, shop, env, id);
          d.run(
            `delete from delays where shop=? and key in(
              select key from delay_context where shop=? and order_tag=?)`,
            shop,
            shop,
            tag,
          );
          d.run(
            `insert into delay_erasures(shop,order_tag,until_ms)
              select ?,?,max(d.created)+? from delays d left join delay_context c using(shop,key)
              where d.shop=? and d.state='pending' and c.order_tag is null and d.created>?
              having count(*)>0 on conflict(shop,order_tag) do update set until_ms=max(delay_erasures.until_ms,excluded.until_ms)`,
            shop,
            tag,
            retryWindow,
            shop,
            Date.now() - retryWindow,
          );
        }
        trimErasures(d, shop);
      });
    } else if (topic === "customers/data_request") {
      v.audit(shop, "customer_request", "shopify");
      // Some signed deliveries omit data_request. Keep the event reference
      // separate from Shopify's numeric request IDs and stable across retries.
      if (!p || (p.shop_domain && p.shop_domain !== shop))
        throw Error("Privacy request identity mismatch");
      const external = p.data_request?.id ?? p.data_request_id;
      const id =
        external != null && /^\d+$/.test(String(external))
          ? String(external)
          : event && /^[a-zA-Z0-9_-]{1,128}$/.test(event)
            ? "event-" + event
            : null;
      if (!id) throw Error("Missing privacy request reference");
      d.run(
        "insert or ignore into requests(shop,id,payload) select shop,?,? from stores where shop=?",
        id,
        v.seal(shop, {
          _reference: id,
          shop_domain: shop,
          customer: {
            id: p.customer?.id,
            email: p.customer?.email,
            // Text message records are keyed by the number (features/sms).
            // Kept only when it is a full international number and such
            // records can exist for this shop. Otherwise the number would
            // be personal data stored for no purpose.
            ...(requestNumber(p.customer?.phone) && hasTextRecords(d, env, shop)
              ? { phone: requestNumber(p.customer.phone) }
              : {}),
          },
          orders_requested: [
            ...new Set((p.orders_requested ?? []).map(String)),
          ],
        }),
        shop,
      );
    } else d.run("update stores set dirty=dirty+1 where shop=?", shop);
  }
  async function tick(shop, g) {
    const row = d.one("select dirty from stores where shop=?", shop);
    if (!row) return;
    if (row.dirty) {
      const cutoff = d.one(
        "select max(rowid) as last from inventory_events where shop=? and processed is null",
        shop,
      ).last;
      await sync(d, shop, g);
      if (cutoff)
        d.run(
          "update inventory_events set processed=? where shop=? and rowid<=? and processed is null",
          Date.now(),
          shop,
          cutoff,
        );
      d.run("update stores set dirty=dirty-? where shop=?", row.dirty, shop);
      // A second webhook during pagination invalidates this snapshot.
      if (d.one("select dirty from stores where shop=?", shop)?.dirty) {
        waitingForCheck.delete(shop);
        return;
      }
    }
    if (env.localInbox || (env.RESEND_API_KEY && env.MAIL_FROM))
      await send(shop, hooks.channel?.(shop, "restock") ?? deliver, g);
  }
  return { subscribe, subscribePublic, subscribeOnBehalf, hook, tick, send };
}

export function alertStats(d, shop) {
  return d.one(
    "select count(sent) sent,count(case when sent is null and attempt<7 and created>? then 1 end) waiting,count(case when attempt>=7 and sent is null then 1 end) failed from alerts where shop=?",
    Date.now() - pendingLifetime,
    shop,
  );
}

// The owner can stop a new request, never recall a submitted email. A grant
// covers only this row generation and owner. Never expose the buyer's code.
const untouched = `a.code is not null and a.sent is null and a.attempt=0
 and a.delivery is null and a.email is not null and a.email<>''
 and not exists(select 1 from mail_jobs x where x.shop=a.shop and x.alert_code=a.code)`;
function stopProof(key, shop, actor, row, until) {
  return createHmac("sha256", key)
    .update(
      JSON.stringify([
        "owner-stop-v1",
        shop,
        actor,
        row.sequence,
        row.id,
        row.recipient,
        row.code,
        row.created,
        until,
      ]),
    )
    .digest("base64url");
}
export function stopAlert(d, key, shop, actor, body) {
  const { sequence, proof, until } = z
    .object({
      sequence: z.int().positive(),
      proof: z.string().regex(/^[\w-]{43}$/),
      until: z.int().positive(),
      confirm: z.literal(true),
    })
    .parse(body);
  let removed = false;
  d.atomic(() => {
    const now = Date.now();
    if (until <= now || until > now + 300000) return;
    const row = d.one(
      `select a.rowid sequence,a.id,a.created,a.recipient,a.code from alerts a
    where a.shop=? and a.rowid=? and a.created>? and ${untouched}`,
      shop,
      sequence,
      now - pendingLifetime,
    );
    if (!row || stopProof(key, shop, actor, row, until) !== proof) return;
    removed =
      d.run(
        "delete from alerts where shop=? and rowid=? and code=?",
        shop,
        sequence,
        row.code,
      ).changes === 1;
  });
  return removed;
}
export function alertRecords(d, v, key, shop, actor, body) {
  const { before, email, variant, state } = z
    .object({
      before: z.int().positive().optional(),
      email: z.string().trim().max(254).pipe(z.email()).optional(),
      variant: z
        .string()
        .regex(/^[1-9]\d{0,23}$/)
        .optional(),
      state: z.enum(["pending", "accepted", "failed", "attention"]).optional(),
    })
    .parse(body);
  const now = Date.now(),
    closedAfter = now - 30 * 86400000;
  const match = [],
    values = [];
  if (email) {
    match.push(
      "a.recipient=? and a.email<>'' and a.sent is null and a.attempt<7",
    );
    values.push(recipientDigest(key, shop, email));
  }
  if (variant) {
    match.push("a.id=?");
    values.push(variant);
  }
  if (state) {
    match.push("outcome=?");
    values.push(state);
  }
  const rows = d.all(
    `select a.rowid sequence,a.id,i.title,a.email,a.recipient,a.created,a.code,
    case when j.state in ('bounced','suppressed','complained','failed') then 'failed'
         when j.state in ('uncertain','processing') then 'attention'
         when a.sent is not null then 'accepted' when a.attempt>=7 then 'failed'
         else 'pending' end outcome,
    j.state job_state,coalesce(p.enabled,1) enabled,coalesce(h.email_enabled,1) email_enabled,
    (b.limited=1 and a.stock_ticket is not b.cycle and b.used>=i.stock and i.stock>0) withheld,
    (${untouched}) removable
    from alerts a join items i using(shop,id)
    left join mail_jobs j on j.shop=a.shop and j.alert_code=a.code
    left join alert_preferences p on p.shop=a.shop and p.id=a.id
    left join alert_pacing h on h.shop=a.shop and h.id=a.id
    left join alert_stock_limits b on b.shop=a.shop and b.id=a.id
    where a.shop=? and a.rowid<? and a.created<=?
    and ((a.sent is null and a.attempt<7 and a.created>?)
      or a.sent>? or (a.sent is null and a.attempt>=7 and a.failed_at>?))
    ${match.length ? "and " + match.join(" and ") : ""}
    order by a.rowid desc limit 26`,
    shop,
    before ?? Number.MAX_SAFE_INTEGER,
    now,
    now - pendingLifetime,
    closedAfter,
    closedAfter,
    ...values,
  );
  const until = now + 300000;
  const records = rows.slice(0, 25).map((row) => {
    const status = {
      pending: !row.enabled
        ? "Paused"
        : !row.email_enabled
          ? "Emails held"
          : row.withheld
            ? "Waiting for more units"
            : row.job_state === "retry"
              ? "Retry scheduled"
              : "Waiting",
      accepted: row.job_state === "delivered" ? "Delivered" : "Email accepted",
      attention:
        row.job_state === "processing" ? "Sending" : "Delivery unconfirmed",
      failed:
        {
          bounced: "Bounced",
          suppressed: "Suppressed",
          complained: "Complaint",
        }[row.job_state] || "Failed",
    }[row.outcome];
    return {
      id: row.id,
      title: row.title,
      created: row.created,
      status,
      email:
        row.outcome === "pending" && row.email ? v.open(shop, row.email) : null,
      removal: row.removable
        ? {
            sequence: row.sequence,
            until,
            proof: stopProof(key, shop, actor, row, until),
          }
        : undefined,
    };
  });
  return { records, next: rows.length > 25 ? rows[24].sequence : null };
}
