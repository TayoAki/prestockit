# Verification: AI-assisted setup (`FEATURE_ASSIST`)

What could not be proven without an Anthropic API key. Most important first.

Checked on 2026-12-26 against the Claude API reference: `POST
https://api.anthropic.com/v1/messages` with `x-api-key`,
`anthropic-version: 2026-10-21`, `output_config.effort` and
`output_config.format` (`json_schema`), no sampling parameters (they are
rejected on this version), `fallbacks: "default"` with the beta header
`server-side-fallback-2026-07-01`, and the stop reasons `end_turn`,
`refusal`, `max_tokens` and `schema_enforcement_failed`. The request the
code builds matches it and nothing was changed there. Added: a description
or a model reply that contains something shaped like a phone number is
refused, as an email address already was.

## Setup

Staging with `FEATURE_ASSIST=1` and `ANTHROPIC_API_KEY`. The key's
organization must have access to `claude-sonnet-5-6` (or set
`ASSIST_MODEL`). If the organization uses zero data retention and the
fallback header is refused, set `ASSIST_FALLBACKS=0`.

## Steps

1. **One real draft.** As staff who can edit, describe an offer ("Preorder
   for our winter coat, ships mid March, warm and short") and pick all
   three languages. A draft must appear within about 25 seconds with an
   offer name, notes and email lines in en, fr and es. If the card says
   "not available", the key or the model was rejected: read the status
   code in the log line `assist draft failed <reason> <status>` (it never
   contains the description).
2. **Nothing is published.** After step 1 and after pressing Confirm, check
   that no mail template, offer, selling plan or theme setting changed.
   Only the "create offer draft" and "save as email template draft"
   buttons do anything outside the card, and each needs its own click.
   The second needs `MAIL_TEMPLATES=1` and the store owner, and that click
   path has no automated test: press it once and confirm an unpublished
   template draft appears in the mail editor with the confirmed wording.
3. **Limits hold with real output.** Run ten different descriptions,
   including a very long one and one that asks for emoji. Count how many
   end as "the draft was not usable" (`invalid_output`). The model is told
   140/110/40 characters and the app enforces 160/120/48; a high failure
   rate means the prompt limits need lowering. Report the count.
4. **Languages read natively.** Have a French and a Spanish speaker read
   three drafts each at the default effort (`low`). If the copy reads as
   translated, try `ASSIST_EFFORT=medium` and compare latency.
5. **Buyer data is refused.** Put an email address, then a phone number,
   in the description: both are refused before any request, with the "remove
   customer details" message. Names cannot be detected: the card's hint is
   the only guard, by design.
6. **Rate limits.** Press Draft more than ten times in an hour: the
   eleventh is refused with a wait time, and no request is made.
7. **Admin shell.** Do steps 1 and 2 inside the real embedded admin page in
   a browser (the panel is tested in JSDOM only).

## Owner decisions, not tester steps

- There is no plan gating: any shop with the flag on can use it within the
  rate limits (10 an hour, 30 a day by default).
- The shop's languages are picked by checkbox. Reading them from Shopify
  needs the `read_locales` scope.
- Storefront notes, button labels and block settings are copy and paste:
  the app cannot write theme settings.
