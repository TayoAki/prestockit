// Twilio Programmable Messaging over plain HTTPS. The transport is
// injectable: tests pass a fake and nothing reaches the network.
//
// API shapes used (https://www.twilio.com/docs/messaging/api/message-resource
// and https://www.twilio.com/docs/usage/webhooks/webhooks-security):
//   POST /2010-04-01/Accounts/{sid}/Messages.json  form: To,
//     MessagingServiceSid, Body, StatusCallback  ->  201 { sid, status }
//   GET  /2010-04-01/Accounts/{sid}/Messages.json?To=&DateSent>=&PageSize=
//     -> 200 { messages: [{ sid, body, date_created, num_segments }] }
//   X-Twilio-Signature = base64(HMAC-SHA1(authToken, url + sorted(key+value)))
import { createHmac, timingSafeEqual } from "node:crypto";

const host = "https://api.twilio.com";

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
      if (response.status === 429) return { throttled: true };
      if (response.status === 401 || response.status === 403)
        return { refused: "auth" };
      if (response.status >= 400 && response.status < 500) {
        const code = Number(data?.code);
        return {
          refused:
            code === 21610
              ? "opted_out"
              : [21211, 21214, 21217, 21614].includes(code)
                ? "invalid_number"
                : code === 21408 || code === 21612
                  ? "unreachable"
                  : "rejected",
        };
      }
      return { uncertain: true };
    },

    // Confirm an uncertain send by reading. Resolves to
    //   { sid, segments }  the message exists at the provider
    //   { absent: true }   it does not
    //   { unknown: true }  the read itself failed
    async find({ to, body, since }) {
      const url =
        base +
        "?" +
        new URLSearchParams({
          To: to,
          "DateSent>=": new Date(since - 86400000).toISOString().slice(0, 10),
          PageSize: "50",
        });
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
      // More results than one page cannot prove absence.
      const match = data.messages.find(
        (message) =>
          message?.body === body &&
          Date.parse(message.date_created) >= since - 120000,
      );
      if (match && /^(SM|MM)[0-9a-f]{32}$/i.test(match.sid ?? "")) {
        const segments = Number.parseInt(match.num_segments, 10);
        return { sid: match.sid, segments: segments > 0 ? segments : null };
      }
      if (data.next_page_uri) return { unknown: true };
      // With message redaction on, the provider returns no body. A recent
      // text that cannot be compared cannot prove absence either.
      if (
        data.messages.some(
          (message) =>
            !message?.body &&
            !(Date.parse(message?.date_created) < since - 120000),
        )
      )
        return { unknown: true };
      return { absent: true };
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
