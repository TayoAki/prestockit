# Open items reported by team reporting

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Nothing was run against a real Shopify store or Resend. The orders/paid payload fields used (id, email, contact_email, customer.email, currency, created_at, test, line_items[].variant_id, quantity, price, total_discount) follow the REST order webhook shape from memory; I did not check them against current documentation or a dev store.
- Attribution does not handle refunds: a partially or fully refunded order that is not cancelled still counts in full. Only orders/cancelled removes a match, and only within 90 days, before the match is folded into anonymous totals.
- Attribution amounts are line price times quantity minus line discount in shop currency. Order-level discounts, taxes and shipping are not allocated.
- Attribution credits one alert with only the first paid order, and the window cannot exceed 30 days because sent alerts are deleted after 30 days. A changed window applies only to orders paid afterwards.
- Digests use UTC days, weeks and months, not the shop's timezone; the email says so.
- Digest signup counts come from retained alert rows rolled up once per day, so a request that was withdrawn or renewed before the daily rollup is not counted as a new request. The rollup back-fills at most 28 days, so the first monthly summary after switching the flag on can be partial.
- Digest preorder counting stops after 20 Shopify requests (about 700 orders) and then reports 'at least N'.
- Digests go only to the verified store owner's own address. There are no extra recipients, no send-a-test button, and the panel preview is weekly only (the action also accepts monthly).
- Waitlist import cannot see a withdrawal of a request that was created natively and never imported, because the built-in withdrawal keeps no record of who withdrew. A CSV row for that buyer with a valid opt-in inside 90 days would be enrolled.
- After a customers/redact the import's keyed memory of that buyer is deleted as required, so a later re-import of the same file could enrol them again if the opt-in is still inside 90 days.
- The import panel accepts only a standard CSV with fixed column names. It does not reuse the Klaviyo column mapping in migration-admin.html; the server actions accept origin 'klaviyo' and 'other_app', but only the standard path has a UI.
- Imported rows do not appear in the built-in signup notices queue. A row's language is stored only when MAIL_TEMPLATES=1, matching the built-in signup.
- Subscribers: the owner cannot change a subscriber's email address (the brief asked for variant, quantity and locale). Paging is by offset, so rows can shift between pages if the list changes while paging.
- The admin shell has no language setting, so the four panels pick en/fr/es from the browser language. The digest email uses the language saved in its settings.
- Panels were tested in JSDOM with a fake request function, not inside the real embedded admin, and are unstyled beyond plain HTML.
- The scratch log I used for the full run was overwritten by other agents writing the same filename, so the full-suite figures come from my own process output, and the two extra failures were confirmed only by rerunning those two files.
