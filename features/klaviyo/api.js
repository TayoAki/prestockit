// Klaviyo API adapter. Private API key authentication, JSON:API bodies.
// Scopes the key needs: accounts:read, lists:read, lists:write,
// profiles:write, subscriptions:write, events:write.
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
