# Translations

PreStockIt ships in 24 languages. This page says where each kind of text
lives, which languages a person has reviewed, and how merchants translate
their own wording.

## Review status

| Code    | Language              | Status                                |
| ------- | --------------------- | ------------------------------------- |
| `en`    | English               | Source. Reviewed                      |
| `es`    | Spanish               | Reviewed (original copy)              |
| `fr`    | French                | Reviewed (original copy)              |
| `de`    | German                | **Machine translated. Not reviewed.** |
| `it`    | Italian               | **Machine translated. Not reviewed.** |
| `pt-BR` | Portuguese (Brazil)   | **Machine translated. Not reviewed.** |
| `pt-PT` | Portuguese (Portugal) | **Machine translated. Not reviewed.** |
| `nl`    | Dutch                 | **Machine translated. Not reviewed.** |
| `da`    | Danish                | **Machine translated. Not reviewed.** |
| `sv`    | Swedish               | **Machine translated. Not reviewed.** |
| `nb`    | Norwegian Bokmål      | **Machine translated. Not reviewed.** |
| `fi`    | Finnish               | **Machine translated. Not reviewed.** |
| `pl`    | Polish                | **Machine translated. Not reviewed.** |
| `cs`    | Czech                 | **Machine translated. Not reviewed.** |
| `tr`    | Turkish               | **Machine translated. Not reviewed.** |
| `ja`    | Japanese              | **Machine translated. Not reviewed.** |
| `ko`    | Korean                | **Machine translated. Not reviewed.** |
| `zh-CN` | Chinese (Simplified)  | **Machine translated. Not reviewed.** |
| `zh-TW` | Chinese (Traditional) | **Machine translated. Not reviewed.** |
| `th`    | Thai                  | **Machine translated. Not reviewed.** |
| `vi`    | Vietnamese            | **Machine translated. Not reviewed.** |
| `hi`    | Hindi                 | **Machine translated. Not reviewed.** |
| `id`    | Indonesian            | **Machine translated. Not reviewed.** |
| `ro`    | Romanian              | **Machine translated. Not reviewed.** |

The 21 machine-translated languages were produced by an AI model from the
English source, with the Spanish and French files as a style reference. No
native speaker has read them. The same list is exported as
`machineTranslated` from `features/i18n/t.js`, and the dashboard panel tells
merchants which languages are reviewed.

In the Spanish and French server tables, the 15 withdrawal-page and email
strings are the original reviewed copy, moved unchanged. The 21 newer
strings (`mail.manage`, `mail.confirm*`, `mail.cancelled*`, `portal.*`) are
machine translated in those two languages as well.

### What a native review should look at first

Commission review for the top markets first: German, Italian, Dutch,
Brazilian Portuguese and Japanese are the usual largest non-English Shopify
markets. Ask the reviewer to check these in particular:

- **The word for "preorder".** Each file uses one term throughout
  (`Vorbestellung`, `preordine`, `pré-venda`, `pré-encomenda`, `pre-order`,
  `予約注文`, `사전 주문`, `预购`, `預購`, `przedsprzedaż`, and so on). A
  market may prefer another.
- **Legal meaning of the payment and cancellation lines**
  (`preorder.acknowledge`, `preorder.terms`, `preorder.line_payment`,
  `preorder.cancel`, `preorder.review`, `mail.help`, `portal.*`). These are
  disclosures. They must say: full payment today, the ship date is an
  estimate, a stock alert reserves nothing, the refund goes to the original
  payment method.
- **Fragments that are joined to a value.** `preorder.countdown` is followed
  by a time, `preorder.terms` by a date, `preorder.each` follows a price,
  `mail.stock` follows the product title, `mail.delay` is followed by the
  order name, `mail.original` precedes a date inside brackets. Word order
  and grammatical gender can be wrong here (for example Polish and Czech
  `mail.stock`).
- **Formal or informal address.** German, Dutch, Italian and the
  Scandinavian files use the informal form. French uses the formal form.
- **Hindi `preorder.acknowledge`** writes both grammatical genders.

To apply a review, edit the JSON files below. The tests keep every file
complete, so a reviewer cannot drop a key by accident.

## Where the text lives

| Text                                                   | Files                                                               | Test                          |
| ------------------------------------------------------ | ------------------------------------------------------------------- | ----------------------------- |
| Storefront blocks (offer, signup, cart review, badges) | `extensions/preorder/locales/<code>.json`, source `en.default.json` | `features/i18n/i18n.test.mjs` |
| Emails, withdrawal page, preorder portal (server-side) | `features/i18n/strings/<code>.json`, source `en.json`               | `features/i18n/i18n.test.mjs` |

Both sets must stay key-for-key identical to English. Server strings may
contain variables such as `{amount}`; every language must use the same ones.

Server code reads them with:

```js
import { t, negotiate, resolveLocale } from "./features/i18n/index.js";

t("de", "portal.refund", { amount: "20,00 €" });
```

- An unknown language falls back to English.
- An unknown key or a missing variable throws, so a test fails before a buyer
  sees a raw key.
- The result is plain text. Escape it before putting it into HTML.
- `resolveLocale("zh-Hant-HK")` gives `zh-TW`, `resolveLocale("pt")` gives
  `pt-BR`, `resolveLocale("no")` gives `nb`.

### Adding or changing a string

1. Add the key to `en.json` (or `en.default.json`).
2. Add it to every other language file. The test names the file that is
   missing it.
3. Mark the new strings as machine translated here if nobody reviewed them.

## The feature flag

`FEATURE_I18N=1` turns the wider language list on. Off (the default):

- the 21 new storefront locale files still ship with the theme extension,
  because Shopify picks the storefront language, not the app;
- the withdrawal page answers in English, Spanish or French only;
- the email design editor accepts those three languages only, and a buyer's
  language is remembered only if it is one of them;
- the Translate & Adapt action and panel are absent, and stored merchant
  translations are not used.

The database accepts all 24 language codes for `mail_designs` either way.
An existing database is widened once at startup by `widenDesignLocales` in
`mail.js` (copy into a new table inside one transaction, only when the
stored definition differs).

## Merchants: translating your own wording

Merchants translate in Shopify **Translate & Adapt**. The app does not have
its own translation screen.

| Merchant-written text                                       | How it becomes translatable                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Notes and labels typed into the theme editor block settings | Already translatable. Shopify lists theme editor text settings in Translate & Adapt under the theme.                                                                                                                                                                                                 |
| The app's built-in storefront text                          | Already translatable. Shopify lists the theme app extension's locale strings in Translate & Adapt, so a merchant can override any of the 24 shipped translations or add a 25th language.                                                                                                             |
| Restock email design subject and body                       | The owner presses **Send email wording to Translate & Adapt** in the Languages panel. If Shopify reports the metafields as translatable, the wording appears in Translate & Adapt under **Store metadata** (namespace `prestockit`). If it does not, the panel says so instead of reporting success. |

How the email path works (`features/i18n/adapt.js`):

1. The subject and body of the fallback design (the one buyers get when
   their language has no design of its own) are written to two text
   metafields on the shop: `prestockit.mail_restock_subject` and
   `prestockit.mail_restock_body`. Only the restock email is published,
   because it is the only one that knows the buyer's language (see Limits).
   Every read asks Shopify for `Metafield.translatable` (Admin API 2026-10)
   and stores the answer. Unless Shopify answers `true` for both metafields
   the action returns `{ ok: false, reason: "not_translatable" }`, the panel
   explains it on every visit, and the worker does not ask for translations.
2. The merchant translates them in Translate & Adapt. The lines in square
   brackets (`[stock]`, `[variant]`, `[withdrawal]`) must stay exactly as
   they are.
3. About once an hour the app reads the translations for the store's
   published languages. A translation is used only if it is not marked
   outdated, still belongs to the current wording, and passes the same
   checks as the design editor. A translation that drops a required line is
   ignored and counted in the panel.
4. A restock email to a buyer in that language then uses the translated
   subject and body together with the app's own required lines in that
   language. If the merchant later changes the source wording, old
   translations stop being used until the wording is sent again.

Writes to Shopify are recorded first, sent once, and confirmed by reading.
An unconfirmed write is never repeated automatically.

### Limits

- Delay emails do not yet know the buyer's language (`delays.js` does not
  pass one to `applyMailDesign`), so they use the fallback design. Their
  wording is therefore not published to Translate & Adapt and the panel
  says that delay emails are not translated yet. To enable it: have
  `delays.js` pass the buyer's language, accept it in `applyMailDesign`,
  and add `"delay"` to `kinds` in `adapt.js`.
- The built-in email text used when email designs are off
  (`MAIL_TEMPLATES` not `1`) is English only. It lives in `alerts.js` and
  `delays.js`.
- **Open, for the integrator:** the design editor's language picker
  (`mail-admin.html`, a shared file this feature may not edit) still lists
  three languages and its `selectionKey` check still accepts only
  `en`, `es`, `fr`. The server accepts all 24 once `FEATURE_I18N=1`, but no
  merchant can create a design in the 21 new languages from the UI until
  the picker, that check and the preview language fallback are widened.
  The load response carries the list to drive it from:
  `features.i18n.locales` (present only with the flag on, so flag-off
  stays at three languages).
- Theme editor labels (the block's settings sidebar) are English only.

## Owner checklist

- Add the `read_translations` and `read_locales` access scopes. Without
  them the hourly read fails and the panel says so. Nothing else breaks.
- Confirm on a development store that pressing **Send email wording to
  Translate & Adapt** reports success and that the two `prestockit.*` shop
  metafields appear in Translate & Adapt under Store metadata. Shopify's
  documentation does not say whether shop-owned metafields without a
  definition are translatable. If the panel reports that Shopify does not
  offer the wording for translation, do not switch the flag on for
  merchants: the mechanism then has to change to a documented translatable
  owner (a metafield definition with storefront access, or an app-owned
  metaobject with translatable fields). Row 99 stays unproven until this
  check passes.
- Set `FEATURE_I18N=1` after that check.
- Commission native review, top markets first, and update the table above.
