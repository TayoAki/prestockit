# Signup: what still needs a real store or the owner

Area: `features/signup/`, `extensions/storefront-source/signup.js`. Flag: `FEATURE_SIGNUP`.
Everything below was faked in tests. Most important first.

## Owner actions before the flag goes on

1. **Scopes, protected data and webhooks for the customer sync.**
   - Add `write_customers` to the `scopes` line of the app configuration (`read_customers` is already there) and its paragraph to `review-notes.md` section 2. Until it is granted the sync does nothing: no customer is read or written, queued signups wait, and the signup panel says the permission is missing. The app asks Shopify for its scopes at most every 10 minutes, so the sync starts within 10 minutes of the grant.
   - Request **protected customer data access** for email, name and phone (Partner Dashboard, "API access requests"): `Customer.defaultEmailAddress` and `Customer.defaultPhoneNumber` are refused without it.
   - Uncomment `customers_email_marketing_consent/update` and `customers_marketing_consent/update` in `shopify.app.example.toml` and deploy the configuration. Without them an unsubscribe made in Shopify is only noticed the next time that buyer signs up.
2. **Decide the retention periods.** 365 days for a consent record and 3 days for an unconfirmed request are the building team's choices (`consentRetention`, `pendingRetention` in `core.js`).
3. **Native review of the French and Spanish strings** in `core.js` (`words`) and `panel.html`.

## Tester steps on a development store

1. **Double opt-in end to end.** Set confirmation to "Everyone". Sign up on a sold-out product page with a real inbox.
   - Expect the form to say "check your inbox", one confirmation email within about 30 seconds, and no row in the merchant's subscriber list.
   - Restock the variant before opening the link: no restock email may arrive.
   - Open the link, press the button: the request appears in the subscriber list. Restock: one alert arrives.
   - Open the same link again: "This link is no longer valid".
2. **Country rule.** Set confirmation to "EU buyers". With the storefront country set to US, a plain signup is active at once; with DE it waits for confirmation; with US **and** the marketing box ticked it waits for confirmation.
3. **Customer sync: none of this has run against a store.** The documents are in `features/signup/customers.js`, written from the 2026-10 reference. Enable "marketing consent" and "save as customers". Run each step and note the result; the worker passes every 30 seconds.
   1. **Permission missing.** Before granting `write_customers`, sign up with the box ticked. Expect no customer in Shopify, the panel line "Customer sync is paused…", and "Waiting to be saved: 1". Grant the scope: within about 10 minutes the customer appears and the panel shows "Saved to Shopify: 1".
   2. **Scope read.** In GraphiQL run `query { currentAppInstallation { accessScopes { handle } } }` with the offline token and confirm `write_customers` is listed after the grant.
   3. **Create.** Sign up with an address that is not a customer. Expect one new customer with the first name, the tag `PreStockIt`, email marketing `SUBSCRIBED`, level `SINGLE_OPT_IN` (`CONFIRMED_OPT_IN` after double opt-in) and a consent time equal to the signup time.
   4. **Read shape.** Run the `findCustomer` query with `{ emailAddress }`, with `{ phoneNumber }` and with `{ id }`. Confirm that `tags`, `defaultEmailAddress { marketingState marketingUpdatedAt }` and `defaultPhoneNumber { marketingState marketingUpdatedAt }` answer without an access error, and that an unknown address, an unknown number and the ID of a deleted customer each answer `null` rather than an error (the code treats an error as "try again", up to 10 times). The two phone fields are marked deprecated in 2026-10 in favour of `smsMarketingConsent { state updatedAt }`: record whether they still answer.
   5. **What `marketingUpdatedAt` holds after the app's write.** The code assumes only that it does not change unless consent changes. Record whether it equals the `consentUpdatedAt` that was sent or the time of the call.
   6. **Read right after write.** The app reads the customer back immediately after each mutation, and up to two more times on later passes, before giving up as "not confirmed". Confirm that step 3 ends as "Saved" in one pass and never as "Failed or not confirmed" (which would mean `customerByIdentifier` lags behind writes).
   7. **Existing customer.** Repeat step 3 for a customer in each state and check Shopify admin: not subscribed → subscribed and tagged; already subscribed → tag only; unsubscribed **after** the signup time, or with no date → unchanged, not tagged, and the consent record leaves the panel's consent list when the date is known; unsubscribed before the signup time → subscribed; pending (Shopify's own double opt-in) with a single opt-in signup → unchanged, with a confirmed signup → subscribed.
   8. **Duplicate error.** In GraphiQL send `customerCreate` twice with the same email and record the exact `userErrors` (the reference does not document them). The code does not depend on the wording: after any refusal of a create it looks the customer up again and updates it, and only fails when nobody has that address or number.
   9. **Withdrawal in the app is mirrored.** After step 3, withdraw through the link in a restock email. Expect the customer to become `UNSUBSCRIBED` with the withdrawal time within a minute, and the panel to show "Unsubscribed: 1". Record whether Shopify accepts `customerEmailMarketingConsentUpdate` with `marketingState: UNSUBSCRIBED` and no `marketingOptInLevel` (the code sends none).
   10. **Withdrawal is not applied over a newer opt-in.** Repeat step 9, but before the worker passes (stop it, or act within 30 seconds) subscribe the customer again in Shopify admin: the customer must stay subscribed.
   11. **A subscription the app did not make is left alone.** Subscribe a customer in Shopify admin first, then sign up with that address and withdraw: the customer must stay subscribed.
   12. **Unsubscribe in Shopify is mirrored.** After step 3, unsubscribe the customer in Shopify admin (and, separately, through the unsubscribe link of a Shopify Email). Expect the webhook `customers_email_marketing_consent/update` to arrive (server log "Verified webhook"), the consent record to leave the panel's consent list, the alert to stay, and no write back to Shopify. Record the real payload: the code reads `customer_id`, `email_address`, `email_marketing_consent.state` (`"unsubscribed"`) and `.consent_updated_at`.
   13. **Deleted product.** Delete a product that has a consenting signup: the customer must stay subscribed in Shopify.
   14. **SMS consent (no form collects it yet).** `queueSmsCustomer` and `endSmsCustomer` in `customers.js` are the entry points for a feature that collects SMS marketing consent; nothing calls them today, because the SMS form's tick box covers one restock text and is not marketing consent. When a caller exists: a new number creates a customer with `phone`, SMS marketing `SUBSCRIBED`, level and time; a number that belongs to an existing customer is matched by phone and only its SMS consent is written (`customerSmsMarketingConsentUpdate`); record the `customers_marketing_consent/update` payload (the code reads `id` and `sms_marketing_consent.state`); and confirm that `customerCreate` accepts `phone` with `smsMarketingConsent` in one call.
   15. **Erasure.** Send `customers/redact` for a synced customer: the app's row goes, and nothing is written to Shopify.
4. **Withdrawal and erasure.** Withdraw through the link in a restock email: the consent record disappears from the panel's consent list at once. Send a `customers/redact` for a buyer with a pending confirmation: the confirmation link then shows "no longer valid".
5. **Rejoin.** Enable "one-click rejoin", receive a restock email, use the rejoin link: one new request, and the link cannot be used twice.
6. **Storefront in a real theme.** The rebuilt minified asset is not committed. Build it, then check the alert form in a real theme and browser: the two optional fields appear only when enabled, the consent text is the one saved in the panel, and with the flag off the product page adds no `signup.js` script tag and makes no `/f/signup/config` request (the `/status` answer carries `signup: true` only with the flag on; check the network panel).
7. **Keyboard and screen reader pass** (finish-plan 5.2) on the two form fields and on the confirm and rejoin pages.
8. **Old storefront asset.** A theme still running the old asset shows the old "you'll receive one restock email" text although a confirmation is required. The confirmation is still enforced. Rebuild and redeploy the extension before switching the flag on.
9. **Admin shell.** Open the panel in the embedded admin in English, French and Spanish browsers.

## Known limits (decided, not defects)

- The country comes from the storefront and can be changed by the buyer; it can only weaken the buyer's own confirmation step, never one with marketing consent.
- A newly confirmed or renewed alert now includes a private removal link. Verify that a replay never reveals another link, the prior link cannot remove a replacement, and disabling rejoin leaves removal available.
- A deleted product deletes the consent records tied to its alerts.
- `signup_customers.customer` holds the Shopify customer GID in the clear so that a `customers/redact` or a consent webhook that carries only an ID can find the row. A synced row is kept while the consent it carries is on record (at most 365 days), because a later withdrawal must be mirrored; every other row goes after 30 days.
- Only consenting signups are saved as customers. A buyer who did not tick the marketing box is never sent to Shopify.
- A customer matched by phone keeps its own email consent: the app writes only the SMS consent there. The app never adds a phone number to an existing customer, so SMS consent for a customer matched by email who has no number is skipped.
- An opt-in made in Shopify is not consent given to this app: it creates no consent record here.
- A withdrawal in the app unsubscribes only a subscription the app itself made, and only if Shopify shows no change since.
- A write whose outcome Shopify never shows ends as "not confirmed" and is not sent again. The next signup by that buyer queues a fresh one.
- The marketing integrations (Klaviyo, Omnisend, Mailchimp) read the same consent record, so an unsubscribe mirrored from Shopify also ends consent for them from their next pass.
