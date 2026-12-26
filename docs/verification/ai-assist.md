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
   that no mail template, offer, selling plan, theme setting or storefront
   text changed. Only the apply buttons (steps 8 to 16) and "save as email
   template draft" do anything outside the card, and each needs its own
   click.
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

## Direct application (offer draft and storefront wording)

Built and tested against a fake store only. After a draft is confirmed, the
card has two apply steps. Each first shows a table of what would change, is
applied by one more click, and has an undo.

Checked on 2026-12-26 against shopify.dev (Admin API 2026-10): an app-data
metafield is written with `metafieldsSet` and `ownerId` =
`currentAppInstallation.id`, needs no access scope, and is readable only by
the owning app, through GraphQL or the Liquid `app` object
([ownership](https://shopify.dev/docs/apps/build/custom-data/ownership));
the `value` of a `json` metafield is an object in Liquid
([metafield](https://shopify.dev/docs/api/liquid/objects/metafield)). The
app writes one metafield, namespace `prestockit`, key `wording`, type
`json`, for example
`{"v":1,"labels":{"buy":"Reserve now"},"en":{"preorderNote":"..."},"fr":{...}}`.
The Preorder block reads it as `app.metafields.prestockit.wording.value`.

Not provable without a store, most important first:

8. **The block shows applied wording.** On a development store with the
   Preorder block on a sold-out product with a live offer: confirm a draft
   with an English preorder note and a button label, press **Compare with
   the storefront**, check the table, press **Apply these changes**. Reload
   the product page: the note and the preorder button show the applied
   text. If nothing changes, `app.metafields.prestockit.wording.value` is
   not resolving in the block: run query 9 and report whether the metafield
   exists. This is the one assumption the feature rests on.
9. **The metafield is where the code says.** As the staging app (offline
   token; the Shopify GraphiQL app is a different app and cannot see it):

   ```graphql
   query {
     currentAppInstallation {
       id
       metafield(namespace: "prestockit", key: "wording") {
         type
         value
       }
     }
   }
   ```

   Expected: `type` is `json` and `value` is the applied wording. Note
   whether Shopify changed the spacing or key order of the value (the app
   compares the parsed content, so either is fine; report anything else,
   such as escaped characters, because a value that never compares equal
   leaves the card saying "still being confirmed" for two minutes and then
   "Shopify did not save the change").

10. **Fallback and precedence.** With **Show custom messages** on and a
    block note set in the theme editor: a field the app wording leaves
    empty still shows the block's note; a field the app sets shows the
    app's. Turn **Show custom messages** off: the applied app note is still
    shown (it does not depend on that setting). With **Customize buttons**
    off the applied button label is still shown.
11. **Languages.** Apply wording with English and French notes. Storefront
    in French shows the French note; in English, or in a language other
    than French or Spanish, the English one. A French field left empty
    falls back to the block's French setting, not to the app's English.
12. **Undo.** Press **Undo: restore the previous wording**. The product
    page shows what it showed before step 8. Query 9 then returns
    `{"v":1}` (first apply) or the earlier wording.
13. **Markup stays text.** The app refuses `<`, `>`, links and addresses
    before saving. To check the block's own guard, set the metafield by
    hand (as the app, `metafieldsSet`) to a note containing `<b>x</b>` and
    confirm the page prints no bold text and no tag. Set it back with Undo
    or a new apply.
14. **Other placements.** The quick cards, collection badges, waitlist
    block and text-alert block do not read the app wording: only the
    Preorder block does. Confirm that is acceptable, or report which block
    should.
15. **Offer draft.** Pick a sold-out variant, press **Compare with the
    current draft**, then **Apply these changes**. The product list shows
    the draft with the confirmed name and date, unpublished. **Undo**
    removes it (no earlier draft) or restores the earlier name and date.
    Edit the draft in the product list and try Undo again: it is refused
    and the edit stays.
16. **Theme editor.** In the theme editor preview the applied wording
    shows the same as on the storefront, and the block's own text settings
    are still editable. There is no notice in the editor that app wording
    is overriding a setting: report whether merchants need one.
17. **Uninstall.** Uninstall and reinstall the staging app. Query 9 must
    return no metafield (Shopify deletes app-data metafields with the
    installation) and the card must show nothing applied.

Known limits, by design:

- Switching `FEATURE_ASSIST` off does not remove wording that was applied:
  the metafield stays and the block keeps using it. Undo (or apply an empty
  kit) before switching the flag off.
- One level of undo for the storefront wording, and one per variant for an
  offer draft (the 20 most recent variants, 180 days).
- The proposed block settings (cart reminder, terms box, selector, message
  style) are behaviour, not wording, and are still set in the theme editor.
- Email wording is applied as before: one click saves a template draft
  through the mail template editor, which previews and publishes it. That
  click path still has no comparison table (step 2).

## Owner decisions, not tester steps

- There is no plan gating: any shop with the flag on can use it within the
  rate limits (10 an hour, 30 a day by default).
- The shop's languages are picked by checkbox. Reading them from Shopify
  needs the `read_locales` scope.
