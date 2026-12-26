# Verification: text messaging (`FEATURE_SMS`)

What could not be proven without a Twilio account and a development store.
Most important first. Everything else in `docs/handoff/sms.md` is covered by
tests in `features/sms/`.

Checked against Twilio's public documentation on 2026-12-26 (Message
resource, webhook security, outbound status callbacks, inbound webhook
request, Advanced Opt-Out, error pages 21211, 21408, 21610, 21612, 21614).
The requests the code builds match it. Three things the documentation does
not settle are steps 2, 4 and 5.

## Setup

1. Staging deployment with `FEATURE_SMS=1`, `TWILIO_ACCOUNT_SID`,
   `TWILIO_AUTH_TOKEN`, `TWILIO_MESSAGING_SERVICE_SID` and `SMS_QA_PHONE` set
   to a phone you hold (E.164, US or CA).
2. In the Twilio Messaging Service, set the inbound request URL to
   `<APP_URL>/f/sms/inbound`, method POST. Leave the status callback empty:
   the app sends one per message.
3. In the dashboard, as the store owner: turn text messages on, set a
   monthly budget of 5 USD, save.

## Steps

1. **Signature check on a real request.** Text `HELP` to the sender from the
   QA phone. Expect the PreStockIt help reply. In the Twilio debugger the
   webhook must show HTTP 200. A 403 means the signature did not verify:
   compare the URL Twilio called with `APP_URL` (scheme, host, no trailing
   slash, no port). The check signs `APP_URL + path`, so a proxy that
   changes the host must not change `APP_URL`.
2. **STOP is immediate, START restores.** Sign up for a sold-out variant
   (step 3 first if the block is not in the theme: post the signup with the
   documented body), text `STOP`, restock the variant, wait two worker
   passes: no text may arrive, and the dashboard shows no new sent text.
   Text `START`, sign up again, restock: one text arrives. If Advanced
   Opt-Out is enabled on the Messaging Service, repeat once: Twilio then
   sends `OptOutType` (`STOP`, `START`, `HELP`) and its own confirmation.
3. **One restock text, metered.** Sign up with the QA phone on a sold-out
   variant, restock it in Shopify. Expect exactly one text in the store's
   language with a working short link. Within about six minutes the
   dashboard usage shows 1 message and the segment count Twilio shows for
   that message (`num_segments` in the Twilio console). Use a product title
   with an emoji to see a UCS-2 text billed as 2 segments.
4. **Does a status callback carry a segment count?** In the Twilio debugger
   open one status callback for step 3. The app does not rely on
   `NumSegments` there (it reads the message resource), so this is only to
   confirm that reading is needed. If the message resource never shows
   `num_segments` above 0, the app keeps its own estimate after a day:
   tell the developer.
5. **Uncertain send, message redaction.** Only if message body redaction
   is enabled on the account: the list of messages then returns no body and
   an uncertain send can never be confirmed or repeated (it ends as failed
   after a day). Decide whether to turn redaction off for this account.
   There is no idempotency key on Twilio's message creation, so a duplicate
   text is possible only if Twilio's list lags more than 2 minutes behind a
   send whose response was lost. This cannot be forced from outside.
6. **Order confirmation needs Shopify SMS consent.** Place a paid preorder
   as a customer whose phone is the QA phone and who accepted SMS marketing
   at checkout: one confirmation text. Repeat with a customer who did not
   accept: no text. This also confirms the Admin API fields
   `Customer.defaultPhoneNumber { phoneNumber marketingState }` and
   `Order.customerLocale` on the deployed API version; a wrong field name
   shows as a failing worker pass (`/health`), with restock texts unaffected.
7. **Quiet hours.** Restock a variant with a waiting signup outside 09:00
   to 20:00 in the destination's time zones (for a US number: both New York
   and Los Angeles). No text until the window opens.
8. **Storefront-domain links.** Choose "store domain" for links, send a
   restock text, tap the link: the app proxy must pass the app's 302 on to
   the browser and land on the product. If the store uses a custom proxy
   prefix (not `/apps/stock-options`), this mode produces broken links: use
   the app domain mode there.
9. **Custom link domain.** Point a CNAME at the app host, save it as the
   custom domain, confirm the save succeeds and the link in the next text
   uses it. TLS for that host must be issued by the hosting platform.
10. **Budget.** Set the budget to 0.03 USD, cause two texts: the second is
    held and the dashboard shows the limit warning.

## Owner decisions, not tester steps

- SMS is metered but no Shopify usage charge is created. Billing for texts
  needs a decision and a billing change.
- Only US and CA have a price (`features/sms/prices.json`), so only those
  can be texted.
- The signup block ("Restock text alerts") is in the theme extension
  (`extensions/preorder/blocks/sms-signup.liquid`). Its script is requested
  only when the store has text messages on (see `features/sms/README.md`,
  "Storefront block"). It was never rendered in a real theme: add it to a
  product template on a development store and check a sold-out variant with
  text messages on and off.
- US toll-free or 10DLC registration of the sender is required by carriers
  before production traffic.
