// Omnisend contact sync (parity row 98). Consenting restock signups become
// subscribed Omnisend contacts. See ../_marketing/README.md.
//
// Omnisend has no lists. Its audiences are segments built on tags, so the
// "list" the owner chooses here is a tag that every synced contact receives.
//
// API: https://api.omnisend.com/api with a dated Omnisend-Version header.
import { z } from "zod";
import { marketingFeature } from "../_marketing/core.js";
import { request } from "../_marketing/http.js";

const base = "https://api.omnisend.com/api";
const headers = ({ apiKey }, env) => ({
  Authorization: "Omnisend-API-Key " + apiKey,
  "Omnisend-Version": /^\d{4}-\d{2}-\d{2}$/.test(env.OMNISEND_VERSION ?? "")
    ? env.OMNISEND_VERSION
    : "2026-03-15",
  "Content-Type": "application/json",
  Accept: "application/json",
});
const tag = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 _:.-]{0,62}$/);

export const provider = {
  credentials: { apiKey: z.string().regex(/^[A-Za-z0-9_-]{16,200}$/) },
  listId: tag,
  async verify(c, env) {
    const r = await request({
      url: base + "/contacts?limit=1",
      headers: headers(c, env),
    });
    return r.kind === "ok"
      ? { ok: true, label: "" }
      : { ok: false, kind: r.kind };
  },
  // Nothing to fetch: the owner types the tag.
  async lists() {
    return { ok: true, lists: [], freeText: true };
  },
  async list(c, env, id) {
    return { ok: true, list: { id, name: id } };
  },
  // POST /contacts creates the contact or updates the one with this address.
  // It is sent once per consent record, because an update can re-subscribe.
  deliver(c, env, { payload }) {
    const when = new Date(payload.consentedAt).toISOString();
    return request({
      method: "POST",
      url: base + "/contacts",
      headers: headers(c, env),
      body: {
        tags: [payload.list],
        identifiers: [
          {
            type: "email",
            id: payload.email.trim(),
            channels: {
              email: { status: "subscribed", statusChangedAt: when },
            },
            consent: {
              createdAt: when,
              source: "prestockit-" + payload.source,
            },
          },
        ],
      },
    });
  },
};

export default marketingFeature({
  name: "omnisend",
  flag: "FEATURE_OMNISEND",
  provider,
});
