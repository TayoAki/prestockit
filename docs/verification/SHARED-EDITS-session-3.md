# Shared edits requested by hardening session 3 (alerts and messaging)

> **Status after the backend shared-file pass (2026-12-26).** Applied: 3 (the refund patch, with the template comment and the privacy coverage; the patch and its test note are deleted), 3b (`awaitingConfirmation` in the export), 5 (`features/README.md`). Answered without an edit: 2 (`privateAlertLink(env, shop, code)` from `alert-link.js` is the supported removal link, the same one the restock email carries; the confirmation page may use it). Not applied: 1 and 6 (`extensions/preorder`, left for the extension pass); 4 (needs the plans owner's decision on what an import row gets at the limit).
>
> **Status after the extension and storefront pass (2026-12-26).** Applied: 1 (the waitlist block shows the server's confirmation text and sends `data-country`; `features/alert-triggers/waitlist-block.test.mjs`), 6 (French and Spanish editor labels for the waitlist block, the signup setting and the text alert block in `locales/*.schema.json`, machine translated).

None of these were made: the files belong to other owners. Most important first.

## 1. `extensions/preorder/blocks/waitlist.liquid`: tell the buyer about the confirmation email

The waitlist join route (`POST /apps/stock-options/f/alert-triggers/join`) now holds a request for email confirmation when the shop's double opt-in rule applies. It answers `{ accepted: true, receipt, confirm: true, check: "<localised text>" }` in that case. The block ignores both fields and still shows "Noted. We will email you once."

Change the submit handler in the inline script:

```js
const response = await post("join", {
  kind: form.dataset.kind,
  product: form.dataset.product,
  email: input.value.trim(),
  locale: form.dataset.locale,
  country: form.dataset.country || undefined,
});
if (!response.ok) throw Error();
const answer = await response.json();
receipt = answer.receipt;
input.value = "";
// textContent only: nothing from the response becomes markup.
status.textContent =
  answer.confirm === true && typeof answer.check === "string" && answer.check
    ? answer.check
    : form.dataset.done;
leave.hidden = !receipt;
```

and add `data-country="{{ localization.country.iso_code | escape }}"` to the `<form>` tag. The server accepts `country` as an optional string of at most 8 characters. Without it every buyer is asked to confirm under the "EU buyers" rule, which is safe but stricter than needed.

## 2. `mail.js`: a withdrawal code after double opt-in

After a buyer confirms through the link (`features/signup`), the storefront holds no withdrawal code, because `makeReceipt`'s hash is private to `mail.js`. Withdrawal works only through the link in the restock email. Wanted: the confirmation page (`POST /f/signup/confirm/:token`) should be able to show the same removal link the restock email carries, for example by exporting a function `removalLink(env, shop, code)` from `mail.js` or `alert-link.js` (the triggers feature already uses `privateAlertLink(env, shop, code)` from `alert-link.js`; if that link is the supported one, say so and the signup page can use it without a shared edit).

## 3. Refunds in attribution: two shared edits, then apply a ready patch

A partially or fully refunded order that is not cancelled still counts in full as recovered revenue. The fix is written and tested: `docs/verification/attribution-refunds.patch` (apply with `git apply`) adds a `refunds/create` handler and a table `attribution_refunds` (keyed tags only), and `docs/verification/attribution-refunds-test.md` holds its test. It is not merged because two contract tests then fail, and both are fixed only in shared files:

1. `shopify.app.example.toml`: the comment above `"refunds/create"` must name `attribution`, for example `# cancellation (the refund arrived). Also: quantity-caps, deposits, attribution (refunded units leave recovered revenue).` (test: `features/_wiring/app-config.test.mjs`). The topic itself is already subscribed.
2. `features/_privacy/export.js`: add `attribution_refunds: "none",` to the table map beside `attribution_totals` (test: `features/_privacy/privacy.test.mjs`). The table holds an HMAC of the refund ID and a time; nothing to export.

Then: `git apply docs/verification/attribution-refunds.patch`, add the test, run `node --test`.

## 3b. `features/_privacy/export.js`: one new column

`alert_triggers_waitlist` gained `pending` (1 while the request awaits the buyer's email confirmation), `confirm_message` (sealed) and `confirm_state`. The export selects `kind,product,locale,created,sent,variant`. Add `pending` so the buyer sees whether the request was confirmed. Do not export `confirm_message`: it is a sealed copy of the confirmation mail and holds nothing the row's address does not.

## 4. `features/plans/` or `server.js`: plan limit and the waiting list import

Storefront signups stop at a plan's alert limit on the built-in route, on `features/signup` and on the waitlist join. `waitlistImportRows` does not consult `planGate`. If an import should also stop at the limit, the plans owner should say which outcome the rows get (a new reject reason needs three panel strings in `features/waitlist-import/panel.html`, which this session can add).

## 5. `features/README.md`: document the double opt-in helpers

- `features/signup/core.js` exports `holdSignupRow` for callers that are already inside a transaction, and `confirmationNeeded`/`signupPolicy` are now also used by `alert-triggers` and `waitlist-import`. A new feature that accepts an email address for alerts must call them, so that the shop's double opt-in rule covers it.

## 6. Theme-editor labels

The schema labels of `extensions/preorder/blocks/waitlist.liquid` and of the signup settings are English only. Shopify supports `locales/*.schema.json` for these; adding French and Spanish needs edits under `extensions/preorder/`.
