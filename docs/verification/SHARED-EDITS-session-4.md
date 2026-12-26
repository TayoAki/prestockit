# Shared-file changes requested by hardening session 4 (integrations)

> **Status after the backend shared-file pass (2026-12-26).** Applied: 2 (`docs/flags.md`), 3 (a note in `shopify.app.example.toml`). Nothing to do: 1, 5. Not applied: 4 (`admin.html`), 6 (theme extension), left for the extension and dashboard pass.
>
> **Status after the extension and storefront pass (2026-12-26).** Applied: 6 (the block is `extensions/preorder/blocks/sms-signup.liquid`, with a budget for `sms.js`; the script is requested only when the store has text messages on; `features/sms/sms.test.mjs`, `ui.test.mjs`, `storefront-budget.test.mjs`). Not applied: 4 (`admin.html`, dashboard pass).

None of these were made by this session. Each is small and independent.

1. **`features/_privacy/export.js`: nothing to add.** No new table was
   created. The SMS feature now also keeps rows in the existing
   `sms_optouts` table whose `tag` starts with `start:` (a keyed digest of
   an inbound message ID, used to refuse a replayed START). The export
   reads `sms_optouts` by a number's exact digest, so these rows are never
   exported and hold nothing about a buyer. If a separate table is
   preferred later, move them to `sms_inbound(tag TEXT PRIMARY KEY, at
INTEGER NOT NULL)` and declare it `"none"` in `coverage`.

2. **`docs/flags.md`, row `FEATURE_FLOW`, column for other settings:** add
   "Optional `SHOPIFY_API_SECRET_PREVIOUS` during a client-secret rotation".
   The variable is read only by `features/flow/index.js` (`signedByApp`).
   The deployment needs it only while a rotated secret is rolling out.

3. **`shopify.app.example.toml`, comment near line 180:** the three Flow
   action extensions now declare the field key `variant` (was
   `variant_id`). No change to the file is required unless it repeats the
   key. After the first `shopify app deploy`, the CLI adds a `uid` line to
   every `extensions/flow-*/shopify.extension.toml`: commit them.

4. **`admin.html` (home attention list):** show
   `features.flow.undelivered` when it is above zero ("restock alerts are
   waiting for your decision"), linking to the Flow card. Today only the
   Flow card itself shows it. Strings are needed in en, fr and es.

5. **`features/README.md`, events table:** no change. Listed here only to
   confirm that this session added no event topic and no registry field.

6. **`features/sms/storefront/` to the theme extension:** unchanged from
   the SMS team's request in `features/sms/README.md` ("Storefront
   block"): move the block, style sheet and script, give `sms` a budget in
   `extensions/storefront-source/budget.mjs`, build, and point the three
   paths in `features/sms/sms.test.mjs` and `ui.test.mjs` at the new
   locations.
