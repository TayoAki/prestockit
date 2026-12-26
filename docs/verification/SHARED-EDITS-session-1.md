# Shared-file edits requested by session 1 (review readiness)

> **Status after the backend shared-file pass (2026-12-26).** Applied: 1 (`orders/create` registered, template and review notes updated), 4 (CORS header on a refused body, with the flag on), 5 (`TRUST_PROXY_HOPS`), 6 (`docs/flags.md`). Already done at integration: 2. Not applied, left for the owners of those files: 3 (Spanish link name in `features/i18n/strings/es.json` and `features/html-templates/render.js`).
>
> **Status after the extension and storefront pass (2026-12-26).** Applied: 3 (the Spanish link is «Gestionar o cancelar tu reserva» in `features/i18n/strings/es.json` (`mail.manage`, `mail.lateManage`, `mail.late`) and `features/html-templates/render.js`; `cancellation-contact.test.mjs` checks the name in every place for three languages). The reviewed flags-off strings `mail.delay` and `mail.delaySubject` keep "pedido anticipado".

Session 1 may not edit shared files or other teams' directories. These are the edits
it needs, most important first.

## 1. Register `orders/create` for order-mail (5.4.8: the emailed cancel link)

Why: `orders/paid` is not sent at checkout for an order whose payment is authorized
but not captured, pending, or a deposit. Its buyer gets no confirmation, and so no
emailed cancellation link, until the order is paid. The handler exists and is tested
(`created` in `features/order-mail/index.js`); it waits two minutes for the payment to
settle and a later `orders/paid` never sends a second email.

- `shopify.app.example.toml`: in the commented block of topics for switched-off
  features, add `order-mail (confirmation for orders not paid at checkout)` to the
  comment above `"orders/create"`, and move `"orders/create"` into the block that is
  kept while `FEATURE_ORDER_MAIL=1`.
- `features/order-mail/index.js`, in `webhooks`: replace the comment
  `// NOT REGISTERED YET: "orders/create": created,` and the four lines under it with
  `"orders/create": created,`.
- `features/order-mail/order-mail.test.mjs`: `withCreate` can then be replaced by
  `features`.
- Owner: subscribe `orders/create` in the app configuration.
- Then remove limit (1) from the 5.4.8 row and the first row of section 6.2 in
  `docs/review-notes.md` (`compliance-copy.test.mjs` allows it once the topic is
  registered).

## 2. `admin.html`: rewrite "Set up buyer cancellation requests" (5.4.8)

`<details id="buyerHelp">` still tells merchants to enable Shopify's "Cancel" order
action and to choose a contact page for cancellations. It should say: buyers cancel
themselves from the **Manage or cancel your preorder** link in the confirmation and
delay emails and on the order status page; there is nothing to approve; place the
"PreStockIt manage preorder" block on the Order status page (Settings, Checkout,
Customize); a notice is emailed after each buyer cancellation; if a buyer cancels
while a parcel is being prepared, stopping it is the merchant's job, so keep pre-order
lines on hold until the ship date. Update `buyer-help.test.mjs` and
`cancellation-review.test.mjs`, then remove limit (3) from the 5.4.8 row and the second
row of section 6.2 in `docs/review-notes.md`.

## 3. Spanish link name in other teams' files

The storefront promises a link named «Gestionar o cancelar tu reserva». Use the same
words in:

- `features/i18n/strings/es.json`: `mail.manage` ("Gestiona o cancela tu pedido
  anticipado") and `mail.lateManage` ("... gestiona tu pedido anticipado"), and the
  other `pedido anticipado` strings in that file, which otherwise uses `reserva`.
- `features/html-templates/render.js`: `manageLink` for `es` ("Gestionar o cancelar tu
  pedido anticipado").

## 4. `server.js`: CORS on the body-parser error for the account endpoints

A malformed JSON body on `POST /f/cancellation/account/*` is answered by the global
400 handler without `Access-Control-Allow-Origin`, so the extension sees a network
error instead of a 400. The extension never sends malformed JSON, so this is cosmetic.
If wanted: in the global error handler, set `Access-Control-Allow-Origin: *` when
`req.path` starts with `/f/cancellation/account/`.

## 5. `server.js`: `trust proxy` (optional)

The cancellation routes limit per link, per customer and per shop. A per-address limit
for requests without a valid token needs `app.set("trust proxy", ...)` for the
deployment's proxy, which only `server.js` can set.

## 6. `docs/flags.md`

The row for `FEATURE_ORDER_MAIL` should name `orders/create` once item 1 is applied.
The row for `FEATURE_CANCELLATION` should say that the account extension needs network
access enabled and the block placed.
