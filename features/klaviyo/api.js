// Klaviyo API adapter. Private API key authentication, JSON:API bodies.
// Scopes the key needs: accounts:read, lists:read, lists:write,
// profiles:write, subscriptions:write, events:write. SMS marketing consent
// (sms.js) also needs profiles:read, to read a profile's consent back.
import { z } from "zod";
import { request } from "../_marketing/http.js";

const base = "https://a.klaviyo.com/api";
const headers = ({ apiKey }, env) => ({
  Authorization: "Klaviyo-API-Key " + apiKey,
  revision: /^\d{4}-\d{2}-\d{2}$/.test(env.KLAVIYO_REVISION ?? "")
    ? env.KLAVIYO_REVISION
    : "2026-10-15",
  Accept: "application/vnd.api+json",
  "Content-Type": "application/vnd.api+json",
});
const listId = z.string().regex(/^[A-Za-z0-9]{4,32}$/);

// One event. unique_id makes Klaviyo keep only the first copy for the same
// profile and metric, so a repeat after a lost answer cannot double-trigger
// a flow.
export function sendEvent(c, env, event, at) {
  return request({
    method: "POST",
    url: base + "/events",
    headers: headers(c, env),
    body: {
      data: {
        type: "event",
        attributes: {
          properties: event.properties ?? {},
          time: new Date(at).toISOString(),
          unique_id: event.uniqueId,
          ...(Number.isFinite(event.value)
            ? {
                value: event.value,
                ...(event.currency ? { value_currency: event.currency } : {}),
              }
            : {}),
          metric: {
            data: { type: "metric", attributes: { name: event.metric } },
          },
          profile: {
            data: {
              type: "profile",
              attributes: {
                ...(event.email ? { email: event.email } : {}),
                ...(event.phone ? { phone_number: event.phone } : {}),
              },
            },
          },
        },
      },
    },
  });
}

// ---- SMS marketing consent (sms.js) ----
//
// Bodies follow Klaviyo's "Bulk Subscribe Profiles", "Bulk Unsubscribe
// Profiles" and "Get Profiles" reference pages for this revision. A profile
// is identified by its phone number alone: the text signup collects no
// email address.
const smsProfile = (phone, consent) => ({
  type: "profile",
  attributes: {
    phone_number: phone,
    subscriptions: { sms: { marketing: { consent } } },
  },
});

// Subscribe one number to SMS marketing. The job is accepted with 202 and
// runs later at Klaviyo, so the caller confirms with smsConsentState(). With
// a list, that list's opt-in setting applies. Without one, the account's.
// A double opt-in setting makes Klaviyo text the buyer for confirmation.
// consented_at is not sent: Klaviyo accepts it only for a historical
// import, which would skip that confirmation.
export function smsSubscribe(c, env, { phone, list }) {
  return request({
    method: "POST",
    url: base + "/profile-subscription-bulk-create-jobs",
    headers: headers(c, env),
    body: {
      data: {
        type: "profile-subscription-bulk-create-job",
        attributes: {
          custom_source: "PreStockIt restock text signup",
          profiles: { data: [smsProfile(phone, "SUBSCRIBED")] },
        },
        ...(list
          ? {
              relationships: { list: { data: { type: "list", id: list } } },
            }
          : {}),
      },
    },
  });
}

// Withdraw SMS marketing consent for one number. No list is named, so the
// number is unsubscribed from SMS marketing in the whole account. Email
// consent is not touched. Unsubscribing twice changes nothing more.
export function smsUnsubscribe(c, env, { phone }) {
  return request({
    method: "POST",
    url: base + "/profile-subscription-bulk-delete-jobs",
    headers: headers(c, env),
    body: {
      data: {
        type: "profile-subscription-bulk-delete-job",
        attributes: {
          profiles: { data: [smsProfile(phone, "UNSUBSCRIBED")] },
        },
      },
    },
  });
}

// What Klaviyo holds for a number now. Resolves to a request() failure, or
//   { kind: "ok", state }   "subscribed", "unsubscribed", "never" (a
//                           profile without SMS marketing consent) or
//                           "absent" (no profile has this number)
// Only the one consent value is read. The rest of the profile is dropped.
export async function smsConsentState(c, env, phone) {
  if (!/^\+[1-9]\d{6,14}$/.test(phone))
    return { kind: "failed", code: "phone" };
  const r = await request({
    url:
      base +
      "/profiles?filter=" +
      encodeURIComponent('equals(phone_number,"' + phone + '")') +
      "&additional-fields[profile]=subscriptions&page[size]=1",
    headers: headers(c, env),
  });
  if (r.kind !== "ok") return r;
  if (!Array.isArray(r.data?.data)) return { kind: "failed", code: "shape" };
  if (!r.data.data.length) return { kind: "ok", state: "absent" };
  const consent =
    r.data.data[0]?.attributes?.subscriptions?.sms?.marketing?.consent;
  return {
    kind: "ok",
    state:
      consent === "SUBSCRIBED"
        ? "subscribed"
        : consent === "UNSUBSCRIBED"
          ? "unsubscribed"
          : "never",
  };
}

export const provider = {
  credentials: { apiKey: z.string().regex(/^pk_[A-Za-z0-9_-]{10,120}$/) },
  listId,
  async verify(c, env) {
    const r = await request({
      url: base + "/accounts",
      headers: headers(c, env),
    });
    if (r.kind !== "ok") return { ok: false, kind: r.kind };
    const name =
      r.data?.data?.[0]?.attributes?.contact_information?.organization_name;
    return { ok: true, label: typeof name === "string" ? name : "" };
  },
  async lists(c, env) {
    const lists = [];
    let url = base + "/lists?fields[list]=name";
    // Klaviyo returns 10 lists per page. 30 pages is the bound.
    for (let page = 0; page < 30 && url; page++) {
      const r = await request({ url, headers: headers(c, env) });
      if (r.kind !== "ok" || !Array.isArray(r.data?.data))
        return { ok: false, kind: r.kind };
      for (const l of r.data.data)
        if (
          listId.safeParse(l?.id).success &&
          typeof l.attributes?.name === "string"
        )
          lists.push({ id: l.id, name: l.attributes.name.slice(0, 200) });
      const next = r.data.links?.next;
      // Follow a cursor only on Klaviyo's own host: the key goes with it.
      url =
        typeof next === "string" && next.startsWith(base + "/lists?")
          ? next
          : null;
    }
    return { ok: true, lists };
  },
  async list(c, env, id) {
    const r = await request({
      url: base + "/lists/" + id + "?fields[list]=name",
      headers: headers(c, env),
    });
    if (r.kind === "failed") return { ok: false, reason: "list_missing" };
    const name = r.data?.data?.attributes?.name;
    if (r.kind !== "ok" || r.data?.data?.id !== id || typeof name !== "string")
      return { ok: false, kind: r.kind };
    return { ok: true, list: { id, name } };
  },
  deliver(c, env, { kind, at, payload }) {
    if (kind === "event") return sendEvent(c, env, payload, at);
    // Subscribe one consenting buyer to the chosen list. The list's own
    // opt-in setting applies: a double opt-in list sends its confirmation.
    // Sent once per consent record, because this call lifts a suppression.
    return request({
      method: "POST",
      url: base + "/profile-subscription-bulk-create-jobs",
      headers: headers(c, env),
      body: {
        data: {
          type: "profile-subscription-bulk-create-job",
          attributes: {
            custom_source: "PreStockIt restock signup",
            profiles: {
              data: [
                {
                  type: "profile",
                  attributes: {
                    email: payload.email.trim(),
                    subscriptions: {
                      email: { marketing: { consent: "SUBSCRIBED" } },
                    },
                  },
                },
              ],
            },
          },
          relationships: {
            list: { data: { type: "list", id: payload.list } },
          },
        },
      },
    });
  },
};
