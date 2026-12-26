# Open items reported by team triggers

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Nothing was verified against a real Shopify store or Resend. All Shopify and mail calls are faked in tests.
- First-publication detection treats a product as published when status is ACTIVE and it has an onlineStoreUrl, or a publishedAt in the past (the same test the built-in sync uses). I am not certain how publishedAt behaves for scheduled publication or password-protected stores; this needs a dev-store check.
- Location names use locations(first:50){nodes{id name}}. I believe this needs read_locations; the code falls back to IDs on any error, but the scope requirement is unconfirmed.
- A variant with more than 200 inventory locations (4 pages of 50) reads as 'unknown' and stays held.
- Purchase detection only matches the order's email against the subscriber's address for the same variant (reminders) or the same product (waitlists). A buyer who orders with a different email still gets reminders.
- Customer erasure by customer ID alone (no email in the payload) cannot match a waitlist row directly. Reminder rows are still removed because they follow the built-in alerts row.
- The any-option opt-in is a separate block and proxy route (/apps/stock-options/f/alert-triggers/join), not an option inside the existing signup form, because another team owns the subscribe functions and stock.js.
- The waitlist block's theme-editor setting labels are English only, like the existing blocks. Buyer-visible text is en/fr/es.
- Coming-soon products and per-variant rules are entered by numeric ID in the panel; there is no product picker.
- While the merchant agreement is not accepted, the proxy 'leave' route is refused like every other proxy route except the built-in withdraw. The signed removal link in each email still works.
- Timed groups rely on the built-in path's one-pass wait before sending (waitingForCheck) so that a brand-new signup is held before it can be sent. That holds for the worker tick, which always passes a GraphQL reader, but not for a direct send() call without one.
- No plan gating or usage metering was added for these features (rows are Free, Lite and Pro tiers); that belongs to the billing workstream.
