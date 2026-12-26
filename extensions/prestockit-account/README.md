# PreStockIt manage preorder (customer account)

A Customer Account UI extension for the **Order status** page. When the order
holds a PreStockIt preorder line it shows a "Manage or cancel your preorder" section with each
preorder item and its ship date, a **Cancel preorder** action with a confirm
step, and a link to the buyer's preorder page. It covers App Store requirements
5.4.8 (buyer self-cancellation entry point) and 5.4.9 (portal link on the order
status page). English, French and Spanish.

Target: `customer-account.order-status.block.render`.

| File                       | Purpose                                                   |
| -------------------------- | --------------------------------------------------------- |
| `src/config.js`            | The app URL. The only value to set.                       |
| `src/client.js`            | Requests, response checks and the screen's state machine. |
| `src/OrderStatusBlock.jsx` | The Preact view. No logic of its own.                     |
| `src/client.test.mjs`      | `node --test`, fake fetch, no network.                    |
| `locales/*.json`           | `en.default`, `fr`, `es`. Tests keep them in step.        |

The extension builds nothing on the server. It calls the cancellation feature
that another module provides:

```
POST {app URL}/f/cancellation/account/status
POST {app URL}/f/cancellation/account/cancel
Authorization: Bearer <customer account session token>
Content-Type: application/json
{"orderId":"gid://shopify/Order/<n>"}
```

`status` answers `{eligible, reason?, lines:[{title,quantity,shipDate}],
refund:{amount,currencyCode}, manageUrl}`. `cancel` answers
`{state:"cancelled"|"already_cancelled"|"ineligible"|"pending", reason?}`.

## What the owner must do

1. **Set the app URL.** Edit `src/config.js` and replace
   `https://REPLACE_ME_APP_HOST` with the server's public origin: the same
   value as the server's `APP_URL` and `application_url` in `shopify.app.toml`
   (https, no trailing slash, no path). It is public, not a secret. Customer
   account extensions run on Shopify's domain and cannot use a relative path,
   so the origin is compiled into the bundle. Until it is set the block sends
   nothing and renders nothing. A staging app needs its own value before
   `shopify app deploy`.
2. **Request network access.** `shopify.extension.toml` declares
   `network_access = true`. Shopify only honours it after the app is approved:
   Partner Dashboard, the app, **API access**, "Allow network access in
   checkout and account UI extensions", then request access. Without approval
   the request is blocked, which the block sees as a network failure on its
   first read, and it shows nothing.
3. **Deploy.** `shopify app deploy` (or `shopify app dev`) adds a `uid` line to
   `shopify.extension.toml`. Commit it.
4. **Switch the server feature on.** The block is useless until the
   cancellation feature flag is set to `1` on the server. While the flag is
   off the server answers 404 and the block stays hidden, so the extension can
   ship first. In a browser that 404 carries no CORS headers, so the preflight
   fails and the block sees a network failure, not a 404; both are hidden on
   the first read.
5. **Place the block.** A block target is not shown until someone adds it. In
   Shopify admin: Settings, Checkout, Customize, open the **Order status**
   page, add the "PreStockIt manage preorder" app block and save. Merchant
   onboarding should link to this step. For the App Store review, record the
   screencast with the block placed.

## What the server must accept

These are requirements on the cancellation feature, listed here because the
extension depends on them:

- **CORS.** The extension runs in a web worker on Shopify's origin. Both routes
  must answer the `OPTIONS` preflight and send
  `Access-Control-Allow-Origin: *` with `Authorization` and `Content-Type` in
  `Access-Control-Allow-Headers`. Requests carry no cookies.
- **Session token.** Verify the JWT with the app's client secret (HS256),
  check `aud` is the client id and `exp`/`nbf`, take the shop from `dest` and
  the customer from `sub`, and confirm that customer owns the order. Nothing in
  the body is trusted beyond naming the order.
- **Signed-out buyers.** A buyer who opens the Order status page from an email
  link is "pre-authenticated" and the token may carry no `sub`. The block
  expects 401 or 403 then, and shows a "Sign in" button (Shopify's
  `requireLogin`) when the order has a selling-plan line.
- **Status codes.** 401/403 not allowed, 404 feature off. A refusal may be 200,
  409 or 422 as long as the body has the contract shape. Anything else is
  treated as a failure.
- **Reason codes.** The block has sentences for `fulfilled`, `refunded` and
  `window_closed`, treats `cancelled`, `already_cancelled` and
  `order_cancelled` on `status` as "already cancelled", and shows a general
  message for any other code. Add codes in `REASONS` (`src/client.js`) and in
  all three locale files.

## Behaviour

- The server decides whether an order has a preorder. Every order status view
  makes one `status` request; an order with no preorder lines (`lines: []`)
  shows nothing, and nothing is drawn while that first answer is loading.
- Cancel is sent only from the confirm step and only once, however often the
  button is pressed.
- A cancel whose answer is lost (network error, timeout, 5xx, unreadable body)
  is **never retried automatically**. The buyer sees "We could not confirm your
  cancellation" and the only action is reading the status again.
- `pending` keeps its message until the server stops reporting the order as
  eligible.
- If the first `status` read fails for any reason (network error, blocked
  request, failed CORS preflight, timeout, 5xx, unreadable body) the block
  stays hidden. A selling-plan line on the order does not change that: it may
  belong to another app, and a server with the feature off looks the same from
  the browser as a network error. The cost is that a buyer whose first read
  hits a real outage sees no block until the page is reloaded.
- An error with "Try again" appears only when a later read fails after the
  preorder was already on screen. A failed re-read from the "Sign in" prompt
  keeps the prompt.
- Privacy: the request body is the order id only. The session token goes in
  the `Authorization` header, is requested fresh for every call and is never
  stored or logged. The extension reads no buyer identity, address or email
  and stores nothing, so it has nothing to erase or expire.

## Checks

```
node --test extensions/prestockit-account/src/client.test.mjs
npx tsc -p extensions/prestockit-account
```
