# Open items reported by team plans

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Pausing is not enforced on the storefront. planGate and a signed /proxy/f/plans/gate endpoint exist and are tested, but the two server.js calls in sharedEdits are not made, so at a limit today nothing pauses; usage is only counted, warned about and, if chosen, billed.
- Nothing was verified against live Shopify. The Partner API activeSubscription fields I added (trialEndsAt, pendingUpdate, price __typename, TieredPrice tiers, usage) come from the 2026-07 reference page, while billing.js calls version 2026-10. The extended query is only sent with FEATURE_PLANS=1.
- I do not know how usage meters appear in activeSubscription.items. I assumed separate items whose handle equals the meter handle, with a TieredPrice and usage. If Shopify shapes them differently, a metered subscription is refused (allowed:false) until billing.js is adjusted.
- price.active is not defined in Shopify's docs; I kept the existing requirement that it be true.
- The App Events version is uncertain: the API reference uses /app/2026-10/events and the setup guide uses /app/unstable/events. I default to 2026-10, overridable with APP_EVENTS_VERSION.
- The next charge is plan price plus this cycle's committed overage. It ignores subscription discounts, shows the current plan's price when a plan change is scheduled (with a note), and assumes Shopify bills the plan in advance and usage at cycle end. Shopify's own reported usage cost is shown beside it when available.
- A 202 from App Events is treated as accepted. The app does not reconcile each charge against Shopify's reported usage; it only displays Shopify's figure.
- The 14-day trial is not created by code. It is a Partner Dashboard setting; the app only reads and displays it.
- Only restock alert emails are metered as alerts. Delay notices are not counted, and SMS or other channels must call recordUsage themselves.
- Orders with more than 100 line items are judged on the first 100 lines only, so a preorder line beyond that is not counted.
- If an alert's mail row is deleted within about 30 seconds of the provider accepting it, before the next worker pass, that alert is not counted.
- The warning email's app link is the generic https://<shop>/admin/apps page, not a deep link to the app.
- No theme extension changes were made. A paused storefront relies on the server.js edit, and there is no buyer-facing "preorders paused" text.
- The four extra full-suite failures passed in isolation, but I did not confirm a clean full-suite run on a quiet machine.
