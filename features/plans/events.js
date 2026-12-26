// Shopify App Events API: how an app on Shopify App Pricing (formerly managed
// pricing) reports billable usage. An event whose event_handle matches a
// usage meter of the merchant's plan is billed by Shopify.
// https://shopify.dev/docs/api/app-events
//
// Billing idempotency is permanent on Shopify's side, so repeating a request
// with the same idempotency_key can never bill twice. That is what makes a
// retry after a lost response safe here.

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
//   "retry"     Not received, or still processing. Send the identical event
//               again later.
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
          attributes: { value: 1 },
        }),
      },
    );
    if (response.status === 202) return "accepted";
    if (response.status === 401) tokens.delete(env);
    return [400, 403].includes(response.status) ? "failed" : "retry";
  } catch {
    return "retry";
  }
}
