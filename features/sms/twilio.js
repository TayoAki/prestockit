// Twilio Programmable Messaging over plain HTTPS. The transport is
// injectable: tests pass a fake and nothing reaches the network.
//
// API shapes used (https://www.twilio.com/docs/messaging/api/message-resource
// and https://www.twilio.com/docs/usage/webhooks/webhooks-security):
//   POST /2010-04-01/Accounts/{sid}/Messages.json  form: To,
//     MessagingServiceSid, Body, StatusCallback  ->  201 { sid, status }
//   GET  /2010-04-01/Accounts/{sid}/Messages.json?To=&PageSize=
//     -> 200 { messages: [{ sid, body, date_created, num_segments }],
//              next_page_uri }
//   GET  /2010-04-01/Accounts/{sid}/Messages/{MessageSid}.json
//     -> 200 { sid, status, num_segments }
//   X-Twilio-Signature = base64(HMAC-SHA1(authToken, url + sorted(key+value)))
import { createHmac, timingSafeEqual } from "node:crypto";

const host = "https://api.twilio.com";
// find() reads at most this much of one number's history.
export const findPageSize = 200;
export const findPages = 5;

export function twilio(env, transport = fetch) {
  const account = env.TWILIO_ACCOUNT_SID;
  const secret = env.TWILIO_AUTH_TOKEN;
  const service = env.TWILIO_MESSAGING_SERVICE_SID;
  const configured =
    /^AC[0-9a-f]{32}$/i.test(account ?? "") &&
    typeof secret === "string" &&
    secret.length >= 16 &&
    /^MG[0-9a-f]{32}$/i.test(service ?? "");
  const base = host + "/2010-04-01/Accounts/" + account + "/Messages.json";
  const headers = () => ({
    Authorization:
      "Basic " + Buffer.from(account + ":" + secret).toString("base64"),
    Accept: "application/json",
  });
  return {
    configured,

    // Exactly one request. The caller records intent first and never calls
    // this again for the same message until find() has ruled out delivery.
    //   { sid, segments }   accepted
    //   { throttled: true } definitely not sent, try later
    //   { refused, code }   definitely not sent, permanent ("auth" = our
    //                       credentials, which is not the buyer's fault)
    //   { uncertain: true } no proof either way
    async send({ to, body, callback }) {
      let response;
      try {
        response = await transport(base, {
          method: "POST",
          headers: {
            ...headers(),
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({
            To: to,
            MessagingServiceSid: service,
            Body: body,
            StatusCallback: callback,
          }).toString(),
          signal: AbortSignal.timeout(10000),
        });
      } catch {
        return { uncertain: true };
      }
      let data;
      try {
        data = await response.json();
      } catch {
        data = null;
      }
      if (response.status === 201 || response.status === 200) {
        if (
          typeof data?.sid !== "string" ||
          !/^(SM|MM)[0-9a-f]{32}$/i.test(data.sid)
        )
          return { uncertain: true };
        const segments = Number.parseInt(data.num_segments, 10);
        return { sid: data.sid, segments: segments > 0 ? segments : null };
      }
      const code = Number(data?.code);
      // 20429 is Twilio's "too many requests" code.
      if (response.status === 429 || code === 20429) return { throttled: true };
      // A 403 can also be about this one message (for example 21408, the
      // destination region is not enabled). Only an answer without a
      // message-level code (21xxx, 30xxx, 63xxx) is about our credentials.
      const aboutMessage = code >= 21000 && code < 70000;
      if (response.status === 401 || (response.status === 403 && !aboutMessage))
        return { refused: "auth" };
      if (response.status >= 400 && response.status < 500) {
        return {
          refused:
            code === 21610
              ? "opted_out"
              : [21211, 21214, 21217, 21614].includes(code)
                ? "invalid_number"
                : [21408, 21612].includes(code)
                  ? "unreachable"
                  : "rejected",
        };
      }
      return { uncertain: true };
    },

    // Confirm an uncertain send by reading. Resolves to
    //   { sid, segments }  the message exists at the provider
    //   { absent: true }   it does not
    //   { unknown: true }  the read itself failed, or the number's history
    //                      is longer than the pages read here
    // The list is filtered by recipient only. A DateSent filter (Twilio
    // spells the key "DateSent>") would shorten the read, but a text still
    // queued has no date_sent, and whether the filter keeps such a text is
    // not documented. Missing it would report "absent" and send the text a
    // second time, so every page is read instead and nothing is assumed
    // about the order of the list.
    async find({ to, body, since }) {
      const path = "/2010-04-01/Accounts/" + account + "/Messages.json?";
      let url =
        base +
        "?" +
        new URLSearchParams({ To: to, PageSize: String(findPageSize) });
      let redacted = false;
      for (let page = 0; page < findPages; page++) {
        let data;
        try {
          const response = await transport(url, {
            method: "GET",
            headers: headers(),
            signal: AbortSignal.timeout(10000),
          });
          if (response.status !== 200) return { unknown: true };
          data = await response.json();
        } catch {
          return { unknown: true };
        }
        if (!Array.isArray(data?.messages)) return { unknown: true };
        const match = data.messages.find(
          (message) =>
            message?.body === body &&
            Date.parse(message.date_created) >= since - 120000,
        );
        if (match && /^(SM|MM)[0-9a-f]{32}$/i.test(match.sid ?? "")) {
          const segments = Number.parseInt(match.num_segments, 10);
          return { sid: match.sid, segments: segments > 0 ? segments : null };
        }
        // With message redaction on, the provider returns no body. A recent
        // text that cannot be compared cannot prove absence either.
        redacted ||= data.messages.some(
          (message) =>
            !message?.body &&
            !(Date.parse(message?.date_created) < since - 120000),
        );
        const next = data.next_page_uri;
        if (!next) return redacted ? { unknown: true } : { absent: true };
        // Only this account's own list is followed, on the provider's host.
        if (typeof next !== "string" || !next.startsWith(path))
          return { unknown: true };
        url = host + next;
      }
      // More history than was read cannot prove absence.
      return { unknown: true };
    },

    // The provider's own record of one text, read once the carrier has it.
    // The segment count in the create response is 0 for a Messaging Service
    // and status callbacks do not carry one, so this is the only source of
    // the billed count. Resolves to
    //   { status, segments }  segments is null until the provider knows
    //   { unknown: true }     the read failed
    async fetch(sid) {
      if (!/^(SM|MM)[0-9a-f]{32}$/i.test(sid ?? "")) return { unknown: true };
      let data;
      try {
        const response = await transport(
          host +
            "/2010-04-01/Accounts/" +
            account +
            "/Messages/" +
            sid +
            ".json",
          {
            method: "GET",
            headers: headers(),
            signal: AbortSignal.timeout(10000),
          },
        );
        if (response.status !== 200) return { unknown: true };
        data = await response.json();
      } catch {
        return { unknown: true };
      }
      if (data?.sid !== sid || typeof data.status !== "string")
        return { unknown: true };
      const segments = Number.parseInt(data.num_segments, 10);
      return {
        status: data.status.toLowerCase(),
        segments: segments > 0 ? segments : null,
      };
    },

    // Twilio signs the exact URL it called plus the sorted form fields.
    valid(url, params, signature) {
      if (!configured || typeof signature !== "string" || !signature)
        return false;
      let data = url;
      for (const key of Object.keys(params ?? {}).sort()) {
        const value = params[key];
        if (typeof value !== "string") return false;
        data += key + value;
      }
      const expected = createHmac("sha1", secret).update(data).digest();
      const given = Buffer.from(signature, "base64");
      return (
        given.length === expected.length && timingSafeEqual(given, expected)
      );
    },
  };
}

// For tests and for the owner's first check of a webhook URL.
export function sign(secret, url, params) {
  let data = url;
  for (const key of Object.keys(params).sort()) data += key + params[key];
  return createHmac("sha1", secret).update(data).digest("base64");
}
