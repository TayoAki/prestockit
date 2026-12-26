# Open items reported by team inventory

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Nothing was verified against a real Shopify store. The stock-mode hard limit rests on my understanding that DENY plus reserve ON_SALE is enforced atomically for preorder plans; the stress test models that, it does not prove it.
- A backorder cap (sold-out variant) is not exact and cannot be made exact app-side. It can be exceeded by the units Shopify sold but has not yet reported: webhook delay plus one request, or up to the 10-minute sweep for a lost webhook. This is bounded, tested and disclosed, not closed. The exact mode is the stock source.
- The validation Function is source and unit tests only: not compiled, deployed or activated. Until it is, one order can take any quantity and only the automatic pause protects a backorder cap.
- The server does not detect whether the Function is active on a shop, so the panel cannot warn when it is missing.
- True mixed-stock (ship-now siblings beside a preorder variant on one product) is not built. It needs the product to stop being plan-only; the theme block (product.requires_selling_plan), the protections/planonly ownership proofs and reconciliation in campaigns.js all assume plan-only. DESIGN.md lists the gates.
- Presale from stock has no end-to-end merchant path in the built-in UI: admin.html, saveFamilyDraft, batchDrafts and launches.js still require a sold-out product. I tested protect, publish, checkOffer, finishOffer, updateShipDate and publicPlans at function level, not through POST /admin with placement checks.
- knownOffer (recovery of a publication whose acknowledgment was lost) still expects CONTINUE, so a stock-source publication in that state needs manual repair.
- No storefront change: no "N left" display and no new theme block. Buyers see the limit only as the Function's checkout error.
- No email to the merchant when an offer pauses itself; the panel shows it.
- A cap counts orders from when the limit is saved (or restarted), not from when the offer started.
- API details I am unsure of: that the orders/create payload always carries line_items[].variant_id and quantity (used only as the provisional signal; the Admin read is authoritative); the exact Function toml for API 2026-10 (target and output shape confirmed from shopify.dev, the build section and uid not); that SellingPlan.inventoryPolicy.reserve is readable with read_purchase_options; that a Function can read the $app:prestockit variant metafield.
- publicPlans binds the shop's declared variant IDs three times per query; a shop with more than about 10,000 stock-source variants would exceed SQLite's variable limit. Not handled.
- The real-concurrency stress case only asserts timing-independent properties. On this machine (load average 60-100) it oversold heavily because buyers outran webhook handling; the quantitative bound is asserted by the deterministic interleaving tests instead.
- The full suite showed one failure beyond the expected one (merchant-onboarding PS-01-15 expiry), which passes in isolation and is in code I did not touch. I believe it is load-related but did not prove it.
