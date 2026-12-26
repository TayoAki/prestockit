# Verification on a development store: order status block

Nothing in `extensions/prestockit-account/` has run inside Shopify. The view is built
from the installed `@shopify/ui-extensions` 2026.10 types and the customer account
documentation. Most important first.

Setup: set the app URL in `src/config.js`, enable network access (Dev Dashboard, the
app, Settings, Access requests, Network access), `shopify app deploy`, commit the `uid`
the CLI adds, set `FEATURE_CANCELLATION=1`, and place "PreStockIt manage preorder" on
the Order status page (Settings, Checkout, Customize). The store uses customer
accounts.

1. **It builds and renders.** `shopify app dev` builds the extension without errors
   and under the 64 KB limit. Signed in as the buying customer, open a pre-order order
   in the account: the "Manage preorder" section shows the item, "Expected to ship
   <date>", the cancel button and the link **Manage or cancel your preorder**.
2. **Cancel.** Press **Cancel preorder**, then **Yes, cancel preorder**. Expect
   "Preorder cancelled" with the refund amount, and the order cancelled and refunded in
   admin. Reload: "This preorder is already cancelled". Pressing the confirm button
   several times quickly produces one cancellation.
3. **Someone else's order.** Signed in as another customer, call the status endpoint
   for the first customer's order ID (browser devtools, copy the request, change
   `orderId`). Expect 404 `not_found`, the same as for an order that does not exist.
4. **Session token.** In devtools decode the bearer token: `aud` is the app's client
   ID, `dest` the shop domain, `sub` is `gid://shopify/Customer/<id>`. If `sub` is
   missing while signed in, the app lacks `read_customers` or protected customer data
   level 1: the block then stays hidden.
5. **From an email link, not signed in.** Open the order status link from Shopify's
   order confirmation email in a private window. Expected: a "Sign in" prompt in the
   block when the order has a pre-order line, and after signing in the full block. If
   **nothing** is shown, `shopify.lines` does not report `merchandise.sellingPlan` on
   this page (the documentation does not list it): report it. The emailed manage link
   still works for these buyers, but reviewers may open the page this way.
6. **Orders without a pre-order.** Open an ordinary order: no block, no flash of an
   empty section. Open an order whose selling plan belongs to another app: no block.
7. **Mixed and fulfilled.** Mixed order: only the pre-order item is listed and
   cancelled. Fulfilled pre-order: the block says part of it already shipped and
   offers no button.
8. **Nothing charged.** With manual capture, cancel an order that is only authorized:
   the texts say nothing has been charged, never "refund of 0.00".
9. **Languages.** Switch the account to French and Spanish: every string is
   translated, dates and money are formatted for the locale.
10. **Feature off.** Set `FEATURE_CANCELLATION=0`: the block disappears without an
    error banner on any order.
11. **Thank you page.** Confirm the block is not expected there: order status targets
    belong to customer accounts. The buyer's first route is the confirmation email.
12. **Accessibility.** With a screen reader and keyboard only, reach the cancel
    button, the confirm step and the result. The `s-*` components exist only inside
    Shopify, so this was never tested.

Decision to confirm with the owner: only the block target is registered, so the
section appears after a merchant places it. If review expects it without placement,
add the static target `customer-account.order-status.unfulfilled-items.render-after`
to `shopify.extension.toml` (each target needs its own module file) and check that a
store that also placed the block does not show it twice.
