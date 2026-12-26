// Shopify App Events API: how an app on Shopify App Pricing (formerly managed
// pricing) reports billable usage. An event whose event_handle matches a
// usage meter of the merchant's plan is billed by Shopify.
// https://shopify.dev/docs/api/app-events (read 2026-12-26, version 2026-10)
//
// What the reference states and this file relies on:
// - POST https://api.shopify.com/app/{version}/events, one event per request.
//   The reference documents 2026-10. The billing tutorials still show
//   /app/unstable/events, which APP_EVENTS_VERSION=unstable selects.
// - Bearer token from POST https://api.shopify.com/auth/access_token with
//   the app's client ID and secret (grant_type client_credentials). Tokens
//   last 60 minutes. A User-Agent header is required.
// - Body: shop_id (GID or numeric string), event_handle (the meter handle),
//   timestamp (ISO 8601, when the usage happened: inside the store's current
//   billing cycle and at most 5 minutes in the future), idempotency_key (at
//   most 64 characters) and attributes.value (a non-zero integer).
// - 202 means received, not billed. Billing is validated afterwards and its
//   result (OK, PERIOD_CLOSED, NO_MATCHING_METER, ...) is visible only in
//   the Dev Dashboard logs: there is no synchronous billing error and no
//   webhook. 400 invalid request. 401 bad token. 403 the app is not
//   installed on the shop. 409 the same key is still being processed.
//   429 rate limit (500 requests per second per app). 5xx Shopify error.
// - Billing idempotency is permanent on Shopify's side, so repeating a
//   request with the same idempotency_key can never bill twice. That is what
//   makes a retry after a lost response safe here.

// Replace in tests. Nothing in this file may reach the network there.
export const transport = { fetch: (...args) => globalThis.fetch(...args) };

const tokens = new WeakMap();
const headers = {
  "Content-Type": "application/json",
  "User-Agent": "PreStockIt",
};

async function accessToken(env, now) {
  const cached = tokens.get(env);
  if (cached && cached.expires > now) return cached.token;
  const response = await transport.fetch(
    "https://api.shopify.com/auth/access_token",
    {
      method: "POST",
      signal: AbortSignal.timeout(10000),
      headers,
      body: JSON.stringify({
        client_id: env.SHOPIFY_API_KEY,
        client_secret: env.SHOPIFY_API_SECRET,
        grant_type: "client_credentials",
      }),
    },
  );
  if (!response.ok) return null;
  const token = (await response.json())?.access_token;
  if (typeof token !== "string" || !token) return null;
  // Tokens last 60 minutes. Renew early.
  tokens.set(env, { token, expires: now + 45 * 60000 });
  return token;
}

// Send one usage event. Resolves to:
//   "accepted"  Shopify received it (202). Billing validation is
//               asynchronous: confirm with the usage that activeSubscription
//               reports.
//   "retry"     Not received, or still processing (401, 409, 429, 5xx, any
//               other status, a lost response, a 202 that says
//               success:false). Send the identical event again later.
//   "failed"    Refused for good (400, 403). Never billed, never resent.
// The event carries no buyer or merchant personal data.
export async function sendUsageEvent(env, event, now = Date.now()) {
  if (!env.SHOPIFY_API_KEY || !env.SHOPIFY_API_SECRET) return "retry";
  try {
    const token = await accessToken(env, now);
    if (!token) return "retry";
    const response = await transport.fetch(
      "https://api.shopify.com/app/" +
        (/^(unstable|\d{4}-\d{2})$/.test(env.APP_EVENTS_VERSION ?? "")
          ? env.APP_EVENTS_VERSION
          : "2026-10") +
        "/events",
      {
        method: "POST",
        signal: AbortSignal.timeout(10000),
        headers: { ...headers, Authorization: "Bearer " + token },
        body: JSON.stringify({
          shop_id: event.shopId,
          event_handle: event.handle,
          timestamp: new Date(event.at).toISOString(),
          idempotency_key: event.id,
          // The quantity applied to the meter: 1 for an order or an alert,
          // the number of segments for a batch of text messages.
          attributes: {
            value:
              Number.isSafeInteger(event.value) && event.value > 0
                ? event.value
                : 1,
          },
        }),
      },
    );
    if (response.status === 202) {
      // The documented body is { "success": true }. An explicit
      // success:false means Shopify did not take the event: it is sent again
      // with the same key, which cannot bill twice. Any other body (or none)
      // on a 202 is the documented "received".
      let body = null;
      try {
        body = await response.json();
      } catch {
        // No readable body.
      }
      return body?.success === false ? "retry" : "accepted";
    }
    if (response.status === 401) tokens.delete(env);
    return [400, 403].includes(response.status) ? "failed" : "retry";
  } catch {
    return "retry";
  }
}
