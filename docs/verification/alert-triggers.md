# Alert triggers: what still needs a real store or the owner

Area: `features/alert-triggers/`. Flag: `FEATURE_ALERT_TRIGGERS`.
The [ThemeLizard rehearsal](blue-activation.md#first-publication-and-any-option-delivery) verified double opt-in, first publication, a returning variant, signed removal and four provider deliveries. Automated checks passed and staging rendered the updated buyer confirmation in English, French and Spanish without a further send. Use the steps below for edge cases, timing, location restrictions and follow-ups. Do not resend the one-time messages.

## Tester steps on a development store

1. **Waitlist double opt-in.** With `FEATURE_SIGNUP=1` and confirmation "Everyone", join an any-option waitlist and a coming-soon waitlist with a real inbox.
   - Expect exactly one confirmation email each, and nothing else until the button on the confirmation page is pressed.
   - Publish the coming-soon product before confirming: no "now available" email may arrive. Confirm afterwards: it arrives on the next worker pass.
   - Leave one request unconfirmed for three days: it is gone from the database (`alert_triggers_waitlist`).
   - The form must show the server's "check your inbox" text when a confirmation is required, and "Noted. We will email you once." otherwise.
2. **First publication.** Add an unpublished product under "Coming soon", then:
   - publish it to the Online Store: one email per confirmed signup, once;
   - unpublish and publish again: no second email;
   - schedule publication for a future time: no email before that time (the code requires `publishedAt` in the past or an `onlineStoreUrl`; the reference does not say how `publishedAt` behaves for a scheduled publication, so watch for an early email);
   - a password-protected store: check that `onlineStoreUrl` is still returned and the link in the email opens the product after the password page;
   - a product with status `UNLISTED` (new in 2025-10): it is not treated as published, by design. Confirm that is what the merchant expects.
3. **Location restriction.** Restrict alerts to one location. Put stock only at another location: no alert. Move stock to the chosen location: alerts go out within two worker passes. Open "Inventory source" for the variant: location **names** must show (the `Location` object needs `read_locations`, `read_inventory` or `read_markets_home`; the app has `read_inventory`). If only IDs show, record the GraphQL error.
4. **Timed groups.** Group size 2, 15 minutes, five subscribers: two emails at once, two after 15 minutes, one after 30. Withdraw one waiting subscriber between groups: they receive nothing.
5. **Reminders.** One reminder after 1 hour: a subscriber who has not bought gets it while stock remains; one who bought the variant (order with the same email) does not; one who used the removal link does not.
6. **Order webhooks.** `orders/create` and `orders/paid` must be subscribed (they are in `shopify.app.example.toml`). Check that a real order payload stops the reminder.
7. **Any-option alert.** A product with several options, one sold out: join, restock that option, one email with a link to that variant.

## Known limits

- A variant stocked at more than 200 locations reads as "unknown" and stays held.
- Purchase detection matches the order's email only. A buyer who orders with another address still gets reminders.
- A `customers/redact` that carries only a customer ID (no email) cannot match a waitlist row. Reminder rows still go, because they follow the built-in alert row.
- Coming-soon products and per-variant rules are entered by numeric ID (no product picker).
- No plan tier gates these features (billing workstream). New waitlist signups do stop at a plan's alert limit.
- The theme-editor labels of the waitlist block are English, French and Spanish (machine translated).
