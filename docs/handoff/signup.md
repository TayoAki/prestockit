# Open items reported by team signup

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Shopify API shapes were checked against shopify.dev but not against a live store. Unverified: the fields of CustomerEmailAddress (defaultEmailAddress.marketingState and marketingUpdatedAt; the docs page did not list them), and the exact userErrors for a duplicate email on customerCreate. A duplicate is treated as a definite refusal ('failed') and a later consent queues a fresh read.
- The rebuilt minified storefront asset is not committed, by instruction. The source stock.js is tested in JSDOM against the liquid block, but not in a real theme or browser.
- No keyboard or screen-reader pass was done on the two new form fields or on the confirm and rejoin pages (finish-plan 5.2). They reuse the existing withdrawal page markup and styles.
- With the flag off, the new stock.js makes one extra request per product page that shows the alert form (the options request returns 404, cached for the page). Through the Shopify app proxy that 404 may be a full theme page; not measured.
- A storefront still running the old asset with the flag on gets the old 'you'll receive one restock email' text and a neutral withdrawal code even when a confirmation email is required. The confirmation is still enforced and mailed within about 30 seconds from the worker.
- After double opt-in the buyer has no storefront withdrawal code. Withdrawal is through the link in the restock email only (makeReceipt's hash is private to mail.js).
- First names of subscribers who did not give marketing consent are stored and used in mail, but not shown to the merchant: the built-in subscriber list (alertRecords) is not mine to edit.
- The rejoin link is appended after the designed HTML template as a plain paragraph (mail.js compose is not mine), and the restock email itself is not personalised with the first name.
- Buyer and merchant strings ship in EN/FR/ES, written by me without native review. The panel picks its language from navigator.language because the admin shell has no language setting. The new theme-editor setting label is English only, like the existing schema.
- A deleted product also deletes the consent records tied to its alerts (the trigger cannot tell that from a withdrawal). I chose the conservative side.
- The 365-day consent retention and the 3-day unconfirmed retention are my choices, not a decided product rule.
- Country comes from the storefront (Liquid localization) and is buyer-controllable; a buyer can only weaken their own confirmation step. No server-side geolocation exists.
- The dashboard `load` path and the panel renderer were not exercised through the real admin shell: load is tested by calling the hook directly, and the panel has no JSDOM test.
