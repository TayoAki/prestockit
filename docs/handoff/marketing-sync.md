# Open items reported by team marketing-sync

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Delivery mode is not live end to end. The handoff functions, setting and UI are built and tested, but the built-in mailers still send until the alerts.js and delays.js edits in sharedEdits are made. It is deliberately impossible to select the mode before then.
- SMS via Klaviyo is only the klaviyoSend() entry point. Nothing calls it, the app stores no phone numbers yet, and our event cannot grant Klaviyo SMS consent.
- Nothing was verified against a real Klaviyo, Omnisend or Mailchimp account. API shapes come from the public reference pages read during this session, fetched through a summarising tool, so details may be off.
- Unverified Klaviyo details: that revision 2026-10-15 accepts the bodies I send; the subscriptions.email.marketing.consent body shape, which I wrote from memory because the doc example showed an empty subscriptions object; whether an event profile carrying both email and phone_number can be rejected as a conflict (it would show as a failed row).
- Klaviyo's subscribe call lifts an existing unsubscribe or suppression. I limit this by sending it once per consent record, but a buyer who unsubscribed in Klaviyo and later gives new consent on our form is re-subscribed. I believe that is correct but it is a product call.
- Unverified Omnisend details: that GET /api/contacts?limit=1 is a valid way to check a key; the Authorization: Omnisend-API-Key header (from the reference page); whether POST /contacts re-subscribes a contact who unsubscribed in Omnisend. Omnisend has no lists, so the list choice is a tag.
- Unverified Mailchimp details: that tags are accepted on the PUT member call; that status_if_new leaves an existing unsubscribed member untouched (the docs imply it but do not state it).
- OAuth is not implemented for any provider; all three use API keys.
- Consent withdrawal is not propagated. If a buyer later withdraws marketing consent in our app, the feature does not unsubscribe them at the provider; it only stops future syncs. Deleting a profile at the provider on customers/redact is also not done.
- List sync covers restock-alert signups only (the alerts table), from the last 30 days. Preorder buyers are not synced to lists, and signups older than 30 days at connect time are skipped.
- Preorder Delayed is my own heuristic, independent of delays.js: a reschedule counts as a delay when the new date is later than the last one this feature saw, or than items.eta on first sight. With no baseline, the first reschedule is treated as a delay. It can disagree with the built-in delay notice.
- Order events read only the first 50 line items of an order.
- Partial cancellations (order edits) produce no Preorder Cancelled event.
- A rescheduled-shipment webhook row cannot be matched by erase.order until it has been read, because it stores the fulfillment-order ID, not the order ID. It is deleted after processing or within 2 days.
- Throughput is 40 provider requests per shop per 30-second pass, one buyer per request. Klaviyo's bulk endpoint (1,000 profiles per call) is not used, so a very large waitlist takes a while to sync.
- The admin card picks its language from the browser (navigator.language), because the admin shell has no locale setting. Klaviyo metric and property names are English identifiers and are not translated.
- The full suite showed two failures besides the expected one, in campaigns.test.mjs and mail-product-preview.test.mjs. Both pass in isolation and I did not touch those areas, but I did not prove the cause.
