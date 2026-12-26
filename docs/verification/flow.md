# Verification: Shopify Flow (`FEATURE_FLOW`)

[Staging version 32](blue-activation.md) includes all eleven definitions. The Restock signup created trigger and lifecycle callbacks passed a temporary Shopify Flow test. The delivery and app actions still need verification.

Checked against shopify.dev on 2026-12-26 (Flow triggers: create and
reference; actions: create, reference and endpoints; "Track lifecycle
events"; `flowTriggerReceive`, Admin API 2026-10). Corrected from that
reading:

- Action field keys no longer contain an underscore (`variant_id` is now
  `variant`). Trigger keys were already words and spaces, as documented.
- A request signed with the previous client secret is accepted during a
  rotation (`SHOPIFY_API_SECRET_PREVIOUS`), current secret first.

Confirmed unchanged: `flowTriggerReceive(handle, payload)`, reference
fields sent as `product_id` / `order_id` numbers, custom fields keyed by
their key, the lifecycle body (`flow_trigger_definition_id` is the trigger's
`name`), relative `runtime_url` and `url`, and the response codes Flow acts
on (200 done, 202 and 5xx retried for up to 36 hours, other 4xx final with
`message` shown to the merchant, answer within 10 seconds; lifecycle within
5 seconds).

## Steps

1. **Deploy.** `shopify app deploy` with the eleven `extensions/flow-*`
   directories. It must accept every file. The CLI writes a `uid` into each
   `shopify.extension.toml` on first deploy (the lifecycle callback
   documents it as required and CLI-generated). Preserve those identities in the private staging bundle outside the public repository. If the
   CLI refuses a file, send the exact message to the developer. The rules
   the files follow are tested in `features/flow/extensions.test.mjs`.
2. **Lifecycle callback.** In the dev store create a workflow starting from
   "Restock signup created" and turn it on. It must turn on (Shopify blocks
   it when the callback does not answer 2xx within five seconds). The
   dashboard card then lists the trigger as active. Turn the workflow off:
   the card shows it inactive.
3. **A trigger arrives.** With that workflow on and a "Log output" action,
   sign up for a restock alert on a sold-out variant. Within a minute the
   workflow runs once with the product, "Variant ID", "Variant title" and
   "Waiting count". Repeat for "Preorder placed" (place a preorder: runs
   once although both `orders/create` and `orders/paid` arrive) and
   "Preorder ship date changed" (change an offer's date).
4. **An action runs, signed.** Workflow: any trigger, then the action "Send
   restock alerts now" with a real variant ID. Run it: the Flow run shows
   success. With an unknown variant ID it shows the message "PreStockIt
   does not know this variant." Then "Add restock subscriber" with a sold
   out variant and a test address: the address is on the waiting list once,
   also when the same run is retried. With `FEATURE_SIGNUP` on and
   confirmation required for the store, the address is **not** added: the
   run succeeds, a confirmation email arrives within about a minute, and
   the address joins the list only after the buyer confirms.
5. **Pause an offer.** Action "Pause preorder offer" on a variant with a
   live offer: the selling plan is removed in Shopify once and the catalog
   shows the offer paused.
6. **Flow delivery.** In the dashboard choose Flow for restock delivery,
   enable a workflow on "Restock alert ready to deliver" that sends an
   email to "Customer email". Restock a variant with a waiting signup:
   exactly one message, from the workflow, none from the app's mailer.
   Disable the workflow and restock another: the app's own email goes out
   within ten minutes.
7. **Numbers.** In step 3 check that "Waiting count" and "Preorder units"
   show as numbers in Flow's condition editor (they are sent as JSON
   numbers for `number_decimal` fields).

## Cannot be verified from outside

- `flowTriggerReceive` has no idempotency key and no receipt to read. A
  send whose answer was lost stays "uncertain" and only the merchant
  resends it ("Send again", or "Send all to Flow again" / "Email them
  instead" for restock deliveries). This is by design: see
  `features/flow/README.md`.

## Owner decisions, not tester steps

- Flow extension names and descriptions are English only. The
  documentation offers no localization for them.
- Subscribe `orders/create` so "Preorder placed" fires at checkout.
- "Send restock alerts now" releases pacing and forces a fresh stock
  reading. It does not alert when Shopify says the variant cannot be
  bought. Confirm that meaning.
