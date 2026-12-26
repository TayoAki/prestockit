# Verification: compliance wording and review notes

1. **Run section 4 of `docs/review-notes.md`** on the review store on a clean install,
   with `FEATURE_CANCELLATION=1`, `FEATURE_ORDER_MAIL=1`, production mode and the order
   status block placed. Every row of the 5.4 table must behave as written; fix the row
   or the code where it does not.
2. **One name for the link.** On the product page ("How to cancel a preorder"), in the
   confirmation email, in a delay email and in the order status block, in English,
   French and Spanish, the link is called "Manage or cancel your preorder" / "Gérer ou
   annuler votre précommande" / "Gestionar o cancelar tu reserva". Two reviewed
   Spanish strings that are sent with every flag off (`mail.delay`, `mail.delaySubject`)
   still say "pedido anticipado"; the link itself has one name everywhere.
3. **Theme render.** Run the `PS_THEME_RENDER` tests in `cancellation-contact.test.mjs`
   and `theme-custom-cart.test.mjs` on a machine with `@shopify/theme` installed. They
   have never run.
4. **Dashboard.** Open the dashboard help section "How buyers cancel a preorder". It
   must describe the self-service link and must not tell merchants to enable Shopify's
   cancellation request. Do not submit if it does.
5. **Protected customer data.** In the Partner or Dev Dashboard request protected
   customer data with the customer ID and the email field, using section 2 of the
   review notes. Confirm the app works with exactly those fields: a pre-order
   confirmation is addressed (email) and the order status block identifies the buyer
   (customer ID).
6. **Native review.** Have a French and a Spanish speaker read
   `features/cancellation/page.js`, `features/order-mail/copy.js` and
   `extensions/prestockit-account/locales/`. No native speaker has.
7. **Agreement figures.** Check that "How long records remain" in `agreement.js`
   matches section 2.3 of `docs/data-processing.md` (180 days, at most 400; 30 days).
8. **Requirement text.** Re-read 5.4.8, 5.4.9 and 5.4.17 on Shopify's "App Store
   requirements" page on the day of submission. The titles in the review notes were
   read on 2026-12-26.
