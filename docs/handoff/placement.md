# Open items reported by team placement

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Nothing was verified on a real storefront, theme editor or Shopify store. All storefront behaviour was tested in JSDOM against the source file quick.js, not the minified asset.
- Unverified Shopify detail: that "t:" keys with locales/*.schema.json translate app-block names and setting labels. The Shopify page says schema locale files translate theme-editor settings but does not show the t: syntax for app blocks. If it does not work, the editor labels need to be inlined in English.
- Unverified Shopify detail: whether the featured block's variant.selling_plan_allocations loop renders correctly outside a product template. It is limited to 50 variants.
- Card detection is a heuristic: a CSS selector setting plus the exactly-one-product-link rule. I did not test it against real Dawn or Horizon markup, and the Horizon case of an app block nested inside the product card was not built; the block is added once per page instead.
- Quick view is covered only by replacing it. The opt-in setting opens the app's own dialog instead of the theme's quick add or quick view for live-preorder products. The existing Preorder block rendered inside a theme's own quick-view modal is not handled.
- Selling from a card depends on the Preorder block being on the product template, because the price is read from it. The first open fetches the full product page HTML, later variants use section rendering. If the block is absent, the dialog refuses to sell and links to the product page.
- Products with more than 50 variants are not offered in the dialog; buyers are told to open the product page.
- The dialog shows the same disclosure as the product page (amount, pay in full today, ship date) and not the selling plan's name. If review requirement 5.4.16 needs the plan name on this surface too, it must be added.
- A failed card-hint request is not retried until the page is shown again, so a transient error hides the buttons for that page view.
- The storefront check covers product templates only. It does not verify that the new card or featured blocks render.
- Each inspection runs inside the per-shop worker lock for up to 20 seconds. With the default of one inspection per shop per 30-second pass, a full round over a large catalog can take hours; the panel shows how many are still waiting.
- When the inspector is configured but failing, verifyPlacement retires that variant's previous live placement evidence before asking, so the built-in placement status for that variant is cleared until the next successful check. Back-off limits how often this happens.
- Rate limits on the hint routes are fixed constants per shop (1200 per minute for /state, 600 for /options). They were not load-tested, and a very busy store would see buttons disappear rather than errors.
- The storefront-check panel is English, French and Spanish, chosen from the page or browser language. The rest of the admin shell is English only, so the page language is normally "en".
- docs/parity-matrix.md was not updated, as instructed.
