# Signup: what still needs a real store or the owner

Area: `features/signup/`, `extensions/storefront-source/signup.js`. Flag: `FEATURE_SIGNUP`.
Everything below was faked in tests. Most important first.

## Owner actions before the flag goes on

1. **Scopes.** Saving consenting signups as customers needs `read_customers` and `write_customers`, and `Customer.defaultEmailAddress` needs **protected customer data access** (Partner Dashboard, "API access requests", email field). Without them the customer sync fails closed: each row is tried ten times and then marked `failed`; nothing else is affected.
2. **Decide the retention periods.** 365 days for a consent record and 3 days for an unconfirmed request are the building team's choices (`consentRetention`, `pendingRetention` in `core.js`).
3. **Native review of the French and Spanish strings** in `core.js` (`words`) and `panel.html`.

## Tester steps on a development store

1. **Double opt-in end to end.** Set confirmation to "Everyone". Sign up on a sold-out product page with a real inbox.
   - Expect the form to say "check your inbox", one confirmation email within about 30 seconds, and no row in the merchant's subscriber list.
   - Restock the variant before opening the link: no restock email may arrive.
   - Open the link, press the button: the request appears in the subscriber list. Restock: one alert arrives.
   - Open the same link again: "This link is no longer valid".
2. **Country rule.** Set confirmation to "EU buyers". With the storefront country set to US, a plain signup is active at once; with DE it waits for confirmation; with US **and** the marketing box ticked it waits for confirmation.
3. **Customer create (`customerCreate`).** Enable "marketing consent" and "save as customers". Sign up with an address that is not a customer and tick the box.
   - Expect one new customer with email marketing `SUBSCRIBED`, level `SINGLE_OPT_IN` (or `CONFIRMED_OPT_IN` after double opt-in) and a consent time equal to the signup time.
   - Record the exact `userErrors` Shopify returns when the same address is created twice (delete the app's `signup_customers` row and sign up again is not needed: use GraphiQL with the mutation in `index.js`). The reference does not document the duplicate-email error; the code treats any `userErrors` as a definite refusal (`failed`).
4. **Existing customer (`customerEmailMarketingConsentUpdate`).** Repeat step 3 for customers in each state and check the result in Shopify admin:
   - not subscribed → subscribed;
   - already subscribed → unchanged, no write;
   - unsubscribed **after** the signup time, or unsubscribed with no date shown → unchanged (`skipped`);
   - unsubscribed before the signup time → subscribed;
   - pending (Shopify's own double opt-in is switched on in Settings → Customer accounts/Marketing) with a single opt-in signup → unchanged; with a confirmed signup → subscribed.
5. **Read shape.** In GraphiQL run the `findCustomer` query from `index.js` and confirm `defaultEmailAddress { marketingState marketingUpdatedAt }` answers without an access error.
6. **Withdrawal and erasure.** Withdraw through the link in a restock email: the consent record disappears from the panel's consent list at once. Send a `customers/redact` for a buyer with a pending confirmation: the confirmation link then shows "no longer valid".
7. **Rejoin.** Enable "one-click rejoin", receive a restock email, use the rejoin link: one new request, and the link cannot be used twice.
8. **Storefront in a real theme.** The rebuilt minified asset is not committed. Build it, then check the alert form in a real theme and browser: the two optional fields appear only when enabled, the consent text is the one saved in the panel, and with the flag off the product page adds no `signup.js` script tag and makes no `/f/signup/config` request (the `/status` answer carries `signup: true` only with the flag on; check the network panel).
9. **Keyboard and screen reader pass** (finish-plan 5.2) on the two form fields and on the confirm and rejoin pages.
10. **Old storefront asset.** A theme still running the old asset shows the old "you'll receive one restock email" text although a confirmation is required. The confirmation is still enforced. Rebuild and redeploy the extension before switching the flag on.
11. **Admin shell.** Open the panel in the embedded admin in English, French and Spanish browsers.

## Known limits (decided, not defects)

- The country comes from the storefront and can be changed by the buyer; it can only weaken the buyer's own confirmation step, never one with marketing consent.
- A newly confirmed or renewed alert now includes a private removal link. Verify that a replay never reveals another link, the prior link cannot remove a replacement, and disabling rejoin leaves removal available.
- A deleted product deletes the consent records tied to its alerts.
- `signup_customers.customer` holds the Shopify customer GID in the clear for at most 30 days, so that a `customers/redact` that carries only an ID can find the row.
