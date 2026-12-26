// Mailchimp audience sync (parity row 98). Consenting restock signups are
// added to the audience the owner chose. See ../_marketing/README.md.
//
// API: Mailchimp Marketing API 3.0. The data centre is the suffix of the API
// key ("...-us21"), which also pins the only host this feature can call.
import { createHash } from "node:crypto";
import { z } from "zod";
import { marketingFeature } from "../_marketing/core.js";
import { request } from "../_marketing/http.js";

const keyPattern = /^[0-9a-f]{32}-([a-z]{2,4}[0-9]{1,3})$/;
const base = ({ apiKey }) =>
  "https://" + keyPattern.exec(apiKey)[1] + ".api.mailchimp.com/3.0";
const headers = ({ apiKey }) => ({
  Authorization:
    "Basic " + Buffer.from("prestockit:" + apiKey).toString("base64"),
  "Content-Type": "application/json",
  Accept: "application/json",
});
const listId = z.string().regex(/^[A-Za-z0-9]{4,32}$/);

export const provider = {
  credentials: { apiKey: z.string().regex(keyPattern) },
  listId,
  async verify(c) {
    const r = await request({
      url: base(c) + "/?fields=account_name",
      headers: headers(c),
    });
    if (r.kind !== "ok") return { ok: false, kind: r.kind };
    return {
      ok: true,
      label:
        typeof r.data?.account_name === "string" ? r.data.account_name : "",
    };
  },
  async lists(c) {
    const r = await request({
      url: base(c) + "/lists?count=200&fields=lists.id,lists.name",
      headers: headers(c),
    });
    if (r.kind !== "ok" || !Array.isArray(r.data?.lists))
      return { ok: false, kind: r.kind };
    return {
      ok: true,
      lists: r.data.lists
        .filter(
          (l) => listId.safeParse(l?.id).success && typeof l.name === "string",
        )
        .map((l) => ({ id: l.id, name: l.name.slice(0, 200) })),
    };
  },
  async list(c, env, id) {
    const r = await request({
      url: base(c) + "/lists/" + id + "?fields=id,name",
      headers: headers(c),
    });
    if (r.kind === "failed") return { ok: false, reason: "list_missing" };
    if (r.kind !== "ok" || r.data?.id !== id || typeof r.data.name !== "string")
      return { ok: false, kind: r.kind };
    return { ok: true, list: { id, name: r.data.name } };
  },
  // PUT is an upsert keyed by the address, so a repeat is harmless.
  // status_if_new only applies to an address that is new to the audience:
  // somebody who unsubscribed in Mailchimp stays unsubscribed.
  deliver(c, env, { payload }) {
    const email = payload.email.trim();
    return request({
      method: "PUT",
      url:
        base(c) +
        "/lists/" +
        payload.list +
        "/members/" +
        createHash("md5").update(email.toLowerCase()).digest("hex"),
      headers: headers(c),
      body: {
        email_address: email,
        // 'pending' makes Mailchimp send its own confirmation email.
        status_if_new: payload.settings?.doubleOptIn ? "pending" : "subscribed",
        ...(payload.settings?.doubleOptIn
          ? {}
          : { timestamp_opt: new Date(payload.consentedAt).toISOString() }),
        tags: ["PreStockIt"],
      },
    });
  },
};

export default marketingFeature({
  name: "mailchimp",
  flag: "FEATURE_MAILCHIMP",
  provider,
  extra: {
    settings: { doubleOptIn: z.boolean().optional() },
    defaults: { doubleOptIn: false },
  },
});
