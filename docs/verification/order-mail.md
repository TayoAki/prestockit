# Verification on a development store: pre-order confirmation email

Setup: `FEATURE_ORDER_MAIL=1`, `FEATURE_CANCELLATION=1`, `orders/paid` subscribed,
Resend configured. Outside production only `QA_INBOX` receives mail and only test
orders produce it.

1. **Paid order.** Buy a pre-order with the Bogus Gateway. Within about a minute one
   email arrives: subject "Your preorder is confirmed · #<number>", the pre-order items
   with "expected to ship <date>", "Charged: <total>", and the sentence about
   cancelling with the link **Manage or cancel your preorder**. Open the link: it shows
   that order. Exactly one email, also after Shopify redelivers the webhook (Partner
   tools, resend the `orders/paid` delivery).
2. **Language.** Check out with the storefront in French, then Spanish. The email is in
   that language (`Order.customerLocale`) and the Spanish link text is "Gestionar o
   cancelar tu reserva", the same words as on the product page.
3. **Mixed order.** Add an ordinary product. Only pre-order items are listed and the
   email says the other items ship on the usual schedule.
4. **Fields.** The email shows the right order number, charged amount and currency for
   an order with a discount code and for one in a second currency. A wrong or missing
   amount means `totalReceivedSet` behaves differently from the documentation.
5. **Payment not captured at checkout (known gap until the shared edit lands).** With
   manual capture on, buy a pre-order. Today no confirmation arrives until the payment
   is captured, because the feature only hears `orders/paid`. After item 1 of
   `SHARED-EDITS-session-1.md` is applied and `orders/create` is subscribed, repeat:
   the email must arrive about two minutes after checkout and say "Charged: 0.00" or
   the captured amount, and no second email may arrive at capture.
6. **Ship date text.** Rename the selling plan in admin and place an order: the email
   says "ship date to be confirmed" (the date is parsed from "Preorder · ships
   YYYY-MM-DD").
7. **Resend.** In the Resend dashboard the message has the sender configured for the
   shop and one delivery. The confirmation does not appear in the app's own mail log;
   that is a known limit.
8. **Erasure.** Send a `customers/redact` for the buyer from the Partner tools and
   confirm in the database that the order's `order_mail_jobs` row has no `order_ref`
   or `message`.
