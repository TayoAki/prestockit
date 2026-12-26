# PreStockIt headless restock signup

`signup.js` lets a custom storefront (Hydrogen, Next.js, any server you run) subscribe a buyer to one restock email, withdraw that request, and read the current state of a variant. It is a thin client for the [public API](../docs/api.md).

It runs **on your server only**. It needs a secret API key, so it throws `RestockApiError("server_only")` when a `document` exists. For a theme on the Online Store use the browser module `index.js` instead, which needs no key.

## Set up

1. In the PreStockIt admin, the store owner opens **Developer API keys** and creates a key with **Read and restock signup** access. Copy the key and the base URL shown above the list.
2. Store both as server secrets, for example `PRESTOCKIT_API_KEY` and `PRESTOCKIT_API_URL`. Never ship the key to the browser, never commit it, and revoke it in the admin if it leaks.

## Hydrogen example

```js
// app/routes/products.$handle.jsx
import {
  createRestockClient,
  RestockApiError,
} from "~/lib/prestockit/signup.js";

const client = (env) =>
  createRestockClient({
    apiUrl: env.PRESTOCKIT_API_URL,
    apiKey: env.PRESTOCKIT_API_KEY,
  });

export async function loader({ context, params }) {
  // ...load the product with the Storefront API, then:
  const [state] = await client(context.env)
    .variantStates([selectedVariant.id])
    .catch(() => [null]);
  return { canJoinWaitlist: state?.waitlist.open === true, state };
}

export async function action({ request, context }) {
  const form = await request.formData();
  try {
    const { receipt } = await client(context.env).requestRestock({
      variantId: String(form.get("variantId")),
      email: String(form.get("email")),
      locale: "en",
      confirmed: true,
    });
    // Show the receipt to the buyer once. It is their withdrawal code.
    return { ok: true, receipt };
  } catch (error) {
    return {
      ok: false,
      code: error instanceof RestockApiError ? error.code : "unavailable",
    };
  }
}
```

Render your own form. Say plainly what the buyer gets: one email when this variant is back, no charge, no reservation. Show the returned receipt and tell the buyer to keep it, because it is the only way to withdraw from your storefront. Every alert email also carries its own withdrawal link.

## The three calls

- `variantStates(variantIds)`: the state of 1 to 50 variants (decimal IDs or ProductVariant GIDs, no duplicates), in the order asked. Do not cache a state for more than 30 seconds.
- `requestRestock({ variantId, email, locale?, confirmed: true, previousReceipt? })`: resolves to `{ receipt, confirmationPending }`.
- `withdrawRestock({ receipt })`: withdraws the request the receipt belongs to. It resolves the same way for a live, a used and an unknown receipt, so it never confirms that a receipt exists.

Unknown input fields are refused with `invalid_input` before anything is sent.

## Behaviour to rely on

- `requestRestock` answers the same way for a new request, a duplicate and an address that cannot be enrolled. It never confirms that an address is already known. Do not tell the buyer "you were already signed up".
- A repeat of the same request is harmless: one address has at most one pending request per variant. Pass `previousReceipt` when the buyer already holds one for the same variant and address and you want it to stay valid.
- `confirmed: true` is your statement that the buyer submitted the form in this request. Do not enrol addresses from a list, an import or a pre-ticked box.
- The client never retries. On `write_unconfirmed` the answer was lost: it is safe to call again with the same input. Repeat it at most twice. If it keeps failing, or reads fail with `unavailable` every time, no answer is arriving at all: check `PRESTOCKIT_API_URL` and your server's outbound access instead of retrying.
- Redirects are never followed (`redirect: "manual"`), so the key is only ever sent to the URL you configured. A redirect answer counts as a failure. The client does not use `redirect: "error"`, because the Workers runtime behind Shopify Oxygen rejects that value on compatibility dates before 2026-12-22.
- The receipt is a non-enumerable property, so `JSON.stringify(result)` is `{}`. Read `result.receipt` explicitly and do not log it.
- `result.confirmationPending` (also non-enumerable) is `true` when the store uses double opt-in. PreStockIt then emails the buyer a confirmation link and stores nothing until it is opened, and the receipt withdraws nothing: show "check your inbox" instead of the receipt. It depends on the store's setting only, never on the address.
- Both writes answer after at least 50 ms and identically for known and unknown addresses and receipts.
- Outside production the API only enrols the configured QA inbox and answers `forbidden` for any other address.

## Error codes

| Code                    | Meaning                                                                                                                                   |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `server_only`           | Called in a browser.                                                                                                                      |
| `invalid_input`         | A value has the wrong shape. Nothing was sent, or the API answered 400.                                                                   |
| `confirmation_required` | `confirmed` was not `true`.                                                                                                               |
| `unauthorized`          | The key is wrong or revoked.                                                                                                              |
| `forbidden`             | The key is read only, the merchant has not accepted the current terms, or (outside production) the address is not the QA inbox.           |
| `alert_unavailable`     | The variant is in stock, unknown, its waitlist is off, or the store is at its plan limit for alerts.                                      |
| `rate_limited`          | Too many requests, too many failed authentications from your server's address, or the store's hourly signup quota. Try again in a minute. |
| `unavailable`           | A read could not be answered, or the API answered 503 (catalog syncing, or email delivery not configured). Nothing was stored.            |
| `write_unconfirmed`     | The answer to a write was lost or was not the expected one (a timeout, a redirect, a 5xx other than 503). Safe to repeat, at most twice.  |
