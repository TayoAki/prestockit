# Verification: text messaging (`FEATURE_SMS`)

What could not be proven without a Twilio account and a development store.
Most important first. Everything else the SMS team reported is covered by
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

## Billing through Shopify (`FEATURE_PLANS=1` as well)

Checked against shopify.dev on 2026-12-26: the App Events API reference
(2026-10: `attributes.value` "specifies the quantity to apply to the meter",
one event per request, billing idempotency is permanent, 202 is not a billing
confirmation) and the Shopify App Pricing page (the Billing API cannot create
charges for an app on App Pricing, usage is reported with the App Events API,
"Usage caps aren't currently supported"). So there is no usage record
mutation and no capped amount to read: the cap is the owner's own budget and
their usage cap in the plan card, both enforced by the app. Nothing below was
ever run against Shopify.

Setup: the plans of `verification/plans.md` exist, and the test store's plan
carries a usage meter `sms_segment`, Fixed, 0 included units, $0.025 per unit.
The store is past its trial (Shopify bills no usage during one).

11. **The meter is recognised.** Open the dashboard as the owner. The SMS
    card says the plan bills texts at 0.025 USD per segment and asks to save.
    If it says nothing about billing, the Partner API returned the meter in a
    shape `billing.js` does not accept (see plans.md section 2): send the
    developer the `activeSubscription` items. Save the SMS settings: the
    card now says texts are billed on the Shopify bill.
12. **One batch, one event, the right quantity.** Cause three restock texts
    (one with an emoji in the product title, two segments). Within about
    fifteen minutes the card shows 4 segments waiting, then billed. In the
    Dev Dashboard logs for the app, find the usage event with handle
    `sms_segment`: its value must be 4 and its billing result OK. A
    `NO_MATCHING_METER` or `PERIOD_CLOSED` result means the app shows
    "billed" for something Shopify did not bill: tell the developer.
13. **Does Shopify multiply the quantity?** After step 12 open the plan card
    and the Partner Dashboard charge overview. Usage on the meter must read 4
    units and $0.10. The SMS card's "Shopify reports" line shows the same
    figures after the next plan refresh. If Shopify reports 1 unit for the
    event, a quantity above 1 is not honoured and batches must become one
    event per segment: tell the developer before any merchant is billed.
14. **No double billing.** Restart the app between the text and the batch,
    and again while the batch is waiting. The Dev Dashboard must show one
    event per batch key (`ps_...`), and the meter total must not grow.
15. **The budget stops sending within the cycle.** Set the SMS budget to
    0.12 USD. With 0.10 USD already billed in this cycle, a new restock text
    is held and the card says the budget is used up for this billing cycle.
    Raise the budget: the text goes out within the hour.
16. **The usage cap stops sending.** In the plan card choose overage with a
    cap of 0.12 USD. A new text is held and the SMS card names the spending
    limit. Raise the cap: the text goes out.
17. **A trial is free.** On a store inside its trial, send a text: the card
    says texts are not billed during the trial and no event is sent.

## Order texts (`FEATURE_SMS=1` with `FEATURE_ORDER_MAIL=1`)

Never run against a store or a Twilio account. Tested with stand-ins in
`features/sms/order-texts.test.mjs`. Extra setup: `FEATURE_ORDER_MAIL=1`,
`FEATURE_CANCELLATION=1`, `orders/paid` and `orders/create` subscribed
(`shopify.app.example.toml`), "Text a preorder confirmation..." ticked in the
dashboard, and a test customer whose phone is the QA phone and who accepted
SMS at checkout. Outside production only test orders of
`themelizard.myshopify.com` produce a delay email, and so a delay text.

11. **Confirmation with ship date and cancel link.** Buy a preorder with the
    Bogus Gateway as that customer. One text arrives within about a minute:
    store name, order name, "Estimated shipping: <date of the selling plan>",
    "Manage or cancel: <link>" and "Reply STOP to opt out". Tap the link: it
    lands on that order's manage page (the same page as the link in the
    confirmation email). Resend the `orders/paid` delivery from the Partner
    tools: no second text. In the Twilio console note `num_segments` (two is
    expected with a long app host) and compare it with the dashboard usage
    after about six minutes.
12. **Language.** Repeat with the checkout in French, then Spanish: the text
    is in that language (`Order.customerLocale`).
13. **Order not paid at checkout.** With manual payment capture on, buy a
    preorder: the text arrives about two minutes after checkout, and no
    second one at capture. This needs the `orders/create` subscription.
14. **Delay notice.** Move the fulfillment date of that order's scheduled
    fulfillment order later (the step that produces the delay email in
    `verification/messaging.md`). After the delay email arrives, one text
    follows within a worker pass or two: "is delayed. New estimated
    shipping: <new date>" with the same link. Move the date again: one more
    text. Check `Customer.defaultPhoneNumber` and `LineItem.sellingPlan
{ name sellingPlanId }` are answered on the deployed API version: a
    wrong field shows as a failing worker pass (`/health`).
15. **Who is not texted.** Repeat step 11 with a customer who did not accept
    SMS at checkout, then text `STOP` from the QA phone and repeat steps 11
    and 14: no text in any of these. Text `START` afterwards.
16. **Link domains and the app proxy.** With "store domain" chosen for
    links, the cancel link is
    `https://<store>/apps/stock-options/f/sms/c/<code>`: tap it and confirm
    the app proxy passes the 302 on to the manage page on the app domain.
17. **Erasure.** Send `customers/redact` with the order in
    `orders_to_redact`: the rows for it in `sms_order_links` and
    `sms_delay_texts` are gone and the old link answers 404.

Known limits: a delay text follows the delay email, so a buyer whose delay
email could not be sent gets no text either. The consent that is read is
Shopify's SMS marketing consent for the customer's default phone number, as
for the confirmation text. Order texts are counted in the segment ledger
and the monthly SMS budget; they are not counted as restock alerts in the
plan's alert allowance (the order itself is metered as a preorder order).

## Owner decisions, not tester steps

- Texts are billed per segment only on a plan that carries the `sms_segment`
  meter, after the owner saved the SMS settings at that price. Texts sent
  before that, during a trial, on a plan that could not be verified for a
  day, or at a table price that differs from the meter's price are sent and
  never billed.
- A text that the carrier reports as failed after it was billed stays billed:
  no negative usage event is ever sent (the plans feature has the same rule).
  Twilio's record said "sent" when it was billed.
- A segment both counts toward the plan's alert allowance (and its overage,
  if chosen) and carries the segment charge. Decide whether that is wanted.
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
