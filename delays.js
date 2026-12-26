import { resolveSender } from "./features/sender/resolve.js";
import { createHash } from "node:crypto";
import {
  applyMailDesign,
  startDelivery,
  finishDelivery,
  submissionError,
  closedDelay,
  retryWindow,
  providerTag,
  delayOrderTag,
  trimErasures,
  cancellationCopy,
} from "./mail.js";
import { manageLink } from "./features/order-mail/manage.js";
import { enabled as wideLanguages } from "./features/i18n/t.js";
import { noticeLanguage } from "./features/i18n/buyer.js";
import { z } from "zod";
const query = `query DelaySchedule($id:ID!, $after:String){
 fulfillmentOrder(id:$id){
   status fulfillAt order{id name test cancelledAt}
   lineItems(first:50,after:$after){
     nodes{remainingQuantity lineItem{name sellingPlan{name sellingPlanId}}}
     pageInfo{hasNextPage endCursor}
   }
 }
}`;
const recipient = `query DelayRecipient($id:ID!){order(id:$id){email cancelledAt}}`;
// With FEATURE_I18N the notice is written in the buyer's language, which
// starts from the language the order was placed in.
const localizedRecipient = `query DelayRecipient($id:ID!){order(id:$id){email cancelledAt customerLocale}}`;

// link resolves the buyer's "Manage or cancel your preorder" URL from the
// cancellation feature, or null when that feature is absent or switched off.
// hooks.channel(shop, "delayed") may return another transport for one shop
// (Klaviyo delivery), called like fetch and answering like Resend.
export function delays(d, v, env, send = fetch, link = manageLink, hooks = {}) {
  // Use keyed tags for matching only. The order ID for authorized drilldown
  // remains encrypted and is purged with the original event.
  const tag = (kind, value) =>
    env.DATA_KEY
      ? providerTag(env, kind, value)
      : createHash("sha256")
          .update(JSON.stringify([kind, value]))
          .digest("hex");
  const acceptedSchedule = (shop, id) =>
    d.one(
      `select d.rowid as seq,c.key,c.revision_ms from delay_context c join delays d using(shop,key)
     where c.shop=? and c.group_tag=? and d.state='accepted' order by d.created desc,d.rowid desc limit 1`,
      shop,
      tag("group", id),
    );
  function enqueue(shop, body, event) {
    const { id, fulfill_at } = body.fulfillment_order || {};
    const time = Date.parse(fulfill_at);
    if (
      !/^gid:\/\/shopify\/FulfillmentOrder\/\d+$/.test(id) ||
      !Number.isFinite(time)
    )
      throw Object.assign(Error("Invalid schedule"), { status: 400 });
    // Shopify retries the same action and may fan it out to multiple
    // subscriptions. A fresh action can legitimately restore an earlier date.
    // Never store the raw header or use it to decide which schedule is live.
    d.atomic(() => {
      let key;
      if (typeof event === "string" && event.length > 0 && event.length <= 256)
        key = tag("delay-event", [shop, id, time, event]);
      else {
        // Retain compatibility with the original pre-header queue. A new
        // transition is distinct only after a different date was acknowledged.
        const previous = acceptedSchedule(shop, id);
        if (previous?.revision_ms === time) return;
        key = previous
          ? tag("delay-transition", [shop, id, time, previous.key])
          : createHash("sha256")
              .update(JSON.stringify([shop, id, time]))
              .digest("hex");
      }
      const { changes } = d.run(
        "insert or ignore into delays(shop,key,payload,created) select ?,?,?,? where exists(select 1 from stores where shop=?)",
        shop,
        key,
        v.seal(shop, { id, time }),
        Date.now(),
        shop,
      );
      if (changes)
        d.run(
          "insert into delay_context(shop,key,group_tag,revision_ms) values(?,?,?,?)",
          shop,
          key,
          tag("group", id),
          time,
        );
    });
  }
  function reason(shop, key, value) {
    d.run(
      "update delay_context set reason=? where shop=? and key=?",
      value,
      shop,
      key,
    );
  }
  async function notify(shop, g, row, job) {
    const active = () =>
      Date.now() - row.created < retryWindow &&
      d.one(
        "select 1 from delays where shop=? and key=? and state='pending'",
        shop,
        row.key,
      );
    v.audit(shop, "shipment_check");
    const { id, time } = v.open(shop, row.payload);
    const when = new Date(time).toISOString().slice(0, 10);
    let after = null,
      order;
    const localized = [],
      lines = [],
      origins = new Set();
    d.run(
      "insert or ignore into delay_context(shop,key,group_tag,revision_ms) values(?,?,?,?)",
      shop,
      row.key,
      tag("group", id),
      time,
    );
    reason(shop, row.key, null);
    const generation = () =>
      d.one(
        "select max(rowid) seq from delay_context where shop=? and group_tag=?",
        shop,
        tag("group", id),
      ).seq;
    const observed = generation();
    do {
      const { fulfillmentOrder: f } = await g(query, { id, after });
      if (!active()) return "expired";
      if (!f) {
        reason(shop, row.key, "history_unavailable");
        return "inactive";
      }
      if (!f.order?.id) {
        reason(shop, row.key, "history_unavailable");
        return "inactive";
      }
      const tagForOrder = env.DATA_KEY
        ? delayOrderTag(env.DATA_KEY, shop, f.order.id)
        : tag("order", f.order.id);
      if (
        d.one(
          "select 1 from delay_erasures where shop=? and order_tag=? and until_ms>=?",
          shop,
          tagForOrder,
          row.created + retryWindow,
        )
      ) {
        d.run("delete from delays where shop=? and key=?", shop, row.key);
        return "inactive";
      }
      if (
        !d.one(
          "select 1 from delay_context where shop=? and key=?",
          shop,
          row.key,
        )
      )
        return "inactive";
      if (f.status !== "SCHEDULED" || f.order.cancelledAt || time <= Date.now())
        return "inactive";
      if (Date.parse(f.fulfillAt) !== time) {
        if (Date.now() - row.created < 60000)
          throw Error("Await schedule consistency");
        return "superseded";
      }
      order = f.order;
      if (env.NODE_ENV !== "production" && !order.test) return "blocked";
      for (const { lineItem: l, remainingQuantity: q } of f.lineItems.nodes) {
        const p = l?.sellingPlan;
        const plan = /^gid:\/\/shopify\/SellingPlan\/(\d+)$/.exec(
          p?.sellingPlanId,
        )?.[1];
        const original = /^Preorder · ships (\d{4}-\d{2}-\d{2})$/.exec(
          p?.name,
        )?.[1];
        if (
          q > 0 &&
          plan &&
          original &&
          original < when &&
          d.one("select 1 from plans where shop=? and plan=?", shop, plan)
        ) {
          origins.add(original);
          localized.push({ title: l.name, count: q, original });
          lines.push(q + " × " + l.name + " (originally " + original + ")");
        }
      }
      after = f.lineItems.pageInfo.hasNextPage
        ? f.lineItems.pageInfo.endCursor
        : null;
    } while (after);
    if (generation() !== observed)
      throw Error("Schedule changed during lookup");
    if (!lines.length) return "unaffected";
    const orderTag = env.DATA_KEY
      ? delayOrderTag(env.DATA_KEY, shop, order.id)
      : tag("order", order.id);
    const previous = acceptedSchedule(shop, id);
    // A distinct event, including a replay of a migrated notice, can still
    // describe the last accepted schedule. A lost provider receipt must only
    // be retried under the original job key. Do not request the email again.
    const unresolved = () =>
      d.one(
        `select 1 from delay_context c join delays d using(shop,key)
        where c.shop=? and c.group_tag=? and c.key<>? and c.revision_ms=?
        and d.rowid>? and d.state in ('pending','uncertain') and c.body_tag is not null limit 1`,
        shop,
        tag("group", id),
        row.key,
        time,
        previous?.seq ?? 0,
      );
    if (previous?.revision_ms === time || unresolved()) {
      d.run(
        "update delay_context set order_tag=? where shop=? and key=?",
        orderTag,
        shop,
        row.key,
      );
      return "superseded";
    }
    const original = [...origins].sort().join(", ");
    d.run(
      `update delay_context set order_tag=?,order_ref=?,original=?,prior=? where shop=? and key=?`,
      orderTag,
      v.seal(shop, order.id),
      original,
      previous
        ? new Date(previous.revision_ms).toISOString().slice(0, 10)
        : null,
      shop,
      row.key,
    );
    v.audit(shop, "shipment_recipient");
    const wide = wideLanguages(env);
    const { order: buyer } = await g(wide ? localizedRecipient : recipient, {
      id: order.id,
    });
    if (!active()) return "expired";
    if (!buyer) reason(shop, row.key, "history_unavailable");
    if (!buyer || buyer.cancelledAt) return "inactive";
    if (generation() !== observed)
      throw Error("Schedule changed during lookup");
    if (unresolved() || acceptedSchedule(shop, id)?.revision_ms === time)
      return "superseded";
    if (!z.email().safeParse(buyer.email).success) {
      reason(shop, row.key, "contact_missing");
      throw Error("Missing recipient");
    }
    if (
      env.NODE_ENV !== "production" &&
      (shop !== "themelizard.myshopify.com" ||
        !z.email().safeParse(env.QA_INBOX).success ||
        (buyer.email !== env.QA_INBOX && buyer.email !== env.DELAY_QA_ALIAS))
    )
      return "blocked";
    const manage = (await link({ d, v, env }, shop, order.id)) ?? undefined;
    if (!active()) return "expired";
    // Decided once per notice and kept as a language code only, so a retry
    // composes the identical message (features/i18n/buyer.js).
    const locale = wide
      ? await noticeLanguage(d, env, shop, {
          scope: "delay",
          ref: row.key,
          orderLocale: buyer.customerLocale ?? null,
          g,
          orderId: order.id,
        })
      : undefined;
    if (!active()) return "expired";
    // More than 30 days past the earliest original date of an affected line:
    // the notice must offer cancellation with a refund. The offer is made
    // only together with the buyer's own link: without the cancellation
    // feature nothing in the app carries out that refund.
    const late =
      manage !== undefined &&
      Date.parse(when) - Date.parse([...origins].sort()[0]) > 30 * 86400000;
    const envelope = {
      ...resolveSender(d, env, shop, row.created),
      to: [env.NODE_ENV === "production" ? buyer.email : env.QA_INBOX],
    };
    const message = JSON.stringify(
      applyMailDesign(
        d,
        shop,
        env,
        "delay",
        {
          when,
          lines: localized,
          order: order.name,
          manage,
          late,
          ...(locale ? { locale } : {}),
        },
        {
          ...envelope,
          subject: "Updated preorder shipping date for " + order.name,
          text: [
            "Your preorder from " + shop + " has been delayed.",
            "New expected ship date: " + when + " (UTC).",
            "",
            ...lines,
            "",
            cancellationCopy("en", { manage, late }).text,
          ].join("\n"),
        },
      ),
    );
    const digest = tag("delay-body", message);
    const prior = d.one(
      "select body_tag from delay_context where shop=? and key=?",
      shop,
      row.key,
    );
    if (!prior) return "inactive";
    if (prior.body_tag && prior.body_tag !== digest) {
      reason(shop, row.key, "payload_changed");
      return "uncertain";
    }
    d.run(
      "update delay_context set body_tag=? where shop=? and key=?",
      digest,
      shop,
      row.key,
    );
    let result;
    try {
      const transport = hooks.channel?.(shop, "delayed") ?? send;
      result = await transport("https://api.resend.com/emails", {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        body: message,
        headers: {
          Authorization: "Bearer " + env.RESEND_API_KEY,
          "Content-Type": "application/json",
          "Idempotency-Key": "delay-" + row.key,
        },
      });
      if (result.ok) {
        const provider = (await result.json()).id;
        if (
          typeof provider !== "string" ||
          !provider.trim() ||
          provider.length > 256
        )
          throw Error("Missing receipt");
        finishDelivery(
          d,
          shop,
          job,
          env,
          "accepted",
          provider,
          false,
          envelope,
        );
        return "accepted";
      }
    } catch {
      reason(shop, row.key, "provider_unknown");
      throw Error("Provider confirmation unavailable");
    }
    const failure = submissionError(result.status);
    if (failure === "failed") return "failed";
    reason(
      shop,
      row.key,
      failure === "uncertain" ? "provider_unknown" : "provider_retry",
    );
    throw Error("Retryable provider status");
  }
  async function tick(shop, g) {
    for (const row of d.all(
      "select * from delays where shop=? and state='pending' and retry<=? order by created limit 5",
      shop,
      Date.now(),
    )) {
      if (
        !d.run(
          "update delays set retry=? where shop=? and key=? and attempt=? and state='pending' and retry<=?",
          Date.now() + 600000,
          shop,
          row.key,
          row.attempt,
          Date.now(),
        ).changes
      )
        continue;
      // A worker that stopped after preparing a provider submission cannot
      // safely issue it again without a definitive response. Interrupted
      // Shopify lookups are read-only and may proceed after the lease.
      const prior = d.one(
        `select j.job,j.state,j.provider_tag,c.body_tag from mail_jobs j
         left join delay_context c on c.shop=j.shop and c.key=j.delay_key
         where j.shop=? and j.delay_key=?`,
        shop,
        row.key,
      );
      const closed = closedDelay(prior);
      if (closed) {
        d.atomic(() => {
          if (closed === "uncertain" && prior.state === "processing") {
            reason(shop, row.key, "provider_unknown");
            finishDelivery(d, shop, prior.job, env, "uncertain");
          }
          d.run(
            "update delays set state=?,payload=null where shop=? and key=? and state='pending'",
            closed,
            shop,
            row.key,
          );
        });
        continue;
      }
      const job = startDelivery(
        d,
        shop,
        "delay",
        row.key,
        row.created,
        row.attempt + 1,
      );
      let state;
      try {
        state =
          Date.now() - row.created >= retryWindow
            ? "expired"
            : await notify(shop, g, row, job);
      } catch {
        const why = d.one(
          "select reason from delay_context where shop=? and key=?",
          shop,
          row.key,
        )?.reason;
        if (!why) reason(shop, row.key, "lookup_failed");
        state =
          why === "provider_unknown"
            ? "uncertain"
            : row.attempt >= 6
              ? "failed"
              : "pending";
      }
      const why = d.one(
        "select reason from delay_context where shop=? and key=?",
        shop,
        row.key,
      )?.reason;
      d.atomic(() => {
        const updated = d.run(
          "update delays set state=?,attempt=attempt+1,retry=?,payload=? where shop=? and key=? and state='pending'",
          state,
          Date.now() + 60000 * 2 ** row.attempt,
          state === "pending" ? row.payload : null,
          shop,
          row.key,
        ).changes;
        if (updated && state !== "accepted")
          finishDelivery(
            d,
            shop,
            job,
            env,
            state === "pending" ? "retry" : state,
            undefined,
            state === "pending" && why === "provider_retry",
          );
      });
      if (["expired", "failed", "pending"].includes(state))
        console.error("Shipment delay notice", state);
    }
    trimErasures(d, shop);
  }
  return { enqueue, tick };
}
