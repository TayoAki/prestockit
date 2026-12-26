# Open items reported by team flow

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Nothing was run against a real Shopify store or the Shopify CLI. The TOML shapes follow shopify.dev pages read during this task, but were not validated by `shopify app deploy`.
- Unverified TOML detail: whether a `flow_trigger_lifecycle_callback` extension needs `name` and `handle` (I included both alongside `url`).
- Unverified TOML detail: whether action field keys may contain underscores (`variant_id`). The docs example uses hyphens.
- Unverified payload detail: I send number_decimal trigger fields as JSON numbers and product_id / order_id as JSON numbers.
- Preorder cap reached is not wired: no cap exists in this worktree. The extension, schema and emit topic are ready.
- Preorder cancelled by buyer is wired only for whole-order cancellations that Shopify records with reason CUSTOMER, and needs the orders/cancelled subscription. Partial cancellation of a mixed order needs the cancellation team to call emit.
- flowTriggerReceive has no documented idempotency key and no way to read a receipt back, so 'confirm by reading' is not possible for triggers. I chose at-most-once: an unanswered send becomes 'uncertain' and only a merchant can resend it. In Flow delivery mode this means a lost answer can leave a buyer un-alerted until the merchant presses 'Send again'.
- Raw-body HMAC verification depends on the server.js change in sharedEdits; until then verification runs over the re-serialized JSON and may refuse some genuine requests.
- Flow delivery does not apply email pacing intervals or stock-limited sending; it does honour per-variant alerts on/off, the per-variant email switch and the minimum stock threshold. The panel says so.
- Flow delivery closes the alert when the event is queued, not when Flow accepts it.
- 'Send restock alerts now' does not bypass availability: it clears the variant's pacing interval and forces a fresh catalog sync, and alerts go out on the next worker pass only if Shopify confirms the variant can be bought. If the intended meaning is 'alert regardless of stock', that is not built.
- Extension names and descriptions in the TOML files are English only; I found no localization mechanism for Flow extensions. The panel and action refusal messages are in English, French and Spanish.
- Client-secret rotation (checking a previous secret as well) is not implemented.
- Orders with more than 100 line items are only read for their first 100 lines when counting preorder units.
- The legacy action request format without `handle` is refused, as the app never published under it.
- The full suite was run once and showed one unexpected failure in campaigns.test.mjs that passes in isolation; I did not rerun the whole suite to confirm it is a flake.
