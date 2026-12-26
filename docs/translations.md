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

Three sentence templates were added during hardening (`mail.stock_line`,
`mail.delay_line`, `mail.item_line`, see "Sentences with a value" below).
They were composed from the existing strings of each language, not written
by a translator, and are unreviewed in all 24 languages, including Spanish
and French. Nothing sends them until `mail.js` adopts them.

Nine theme strings were added with deposits on the storefront
(2026-12-26), in all 24 theme locale files: `preorder.deposit_date`,
`preorder.deposit_ship`, `preorder.choice_buy_terms`,
`preorder.acknowledge_terms`, `preorder.line_terms`,
`cart_review.terms_part`, and the full-sentence keys `preorder.terms_date`,
`preorder.each_price` and `preorder.countdown_time`. All nine are **machine
translated and unreviewed in every language except English, including
Spanish and French**. The two deposit sentences state what a buyer is
charged and when, so they come first in any review: each must say that the
amount `[today]` is charged now as a deposit, that `[later]` is charged to
the payment method used at checkout on `[date]` (or when the order ships,
no later than `[date]`), and must end with the same "expected ship date"
words as `preorder.terms`, because the script appends the ship date. The
three full-sentence keys are not used by any script yet.

The editor labels of the Waitlist signup block, the "Show the app's signup
fields" setting and the Restock text alerts block were added to
`fr.schema.json` and `es.schema.json` on the same day, machine translated
and unreviewed. So were the shortened French and Spanish extension names
(`extensions/prestockit-*/locales`).

Four more surfaces were brought to the same 24 languages on 2026-12-26.
Until then they were English, French and Spanish only. **All of it is
machine translated and unreviewed in the 21 languages** (German to
Romanian in the table above); English, French and Spanish are the copy
that was already there, unchanged.

| Surface                                        | New files (one per language, 21 each)               | Strings |
| ---------------------------------------------- | --------------------------------------------------- | ------- |
| Cancellation page (`/f/cancellation/m/…`)      | `features/cancellation/locales/<code>.json`         | 34      |
| Signup confirm and rejoin pages, their mail    | `features/signup/locales/<code>.json`               | 22      |
| Order status block (customer accounts)         | `extensions/prestockit-account/locales/<code>.json` | 40      |
| POS extension (read by shop staff at the till) | `extensions/prestockit-pos/locales/<code>.json`     | 34      |

What a reviewer and an owner need to know about them:

- The two server surfaces are offered only with `FEATURE_I18N=1`. With the
  flag off the cancellation page and the signup pages answer in English,
  French or Spanish exactly as before, and a German buyer gets English.
  The two extensions ship their files either way, because Shopify picks
  the language of an extension, not the app.
- The cancel link has one name per language. The order status block's
  `heading` and `portal` are the `mail.manage` string of
  `features/i18n/strings/<code>.json`, character for character, and the
  cancellation page reuses `portal.cancel`, `portal.confirm_button`,
  `portal.keep`, `portal.title` and `portal.done_title` from the same file.
  A review that changes one must change the other; the test fails if they
  drift.
- The cancellation strings are disclosures about money: what is cancelled,
  how much is refunded, that the refund goes to the original payment
  method, that it cannot be undone. Review `confirmText`, `doneRefunded`,
  `donePending`, `doneNothing`, `doneReview`, `partOrder` and the block's
  `confirm.*` and `cancelled.*` first.
- `{amount}` is a formatted sum of money ("40,00 €"). Several languages
  wrap it in a noun ("suma de {amount}", "kwota {amount}", "{amount}
  tutarını") so that no case ending or plural verb has to agree with it.
  German, Italian and Portuguese instead use a plural verb after the
  amount ("{amount} werden … erstattet"), which should be checked.
- The signup mail greeting is still a fragment: the mail prints `hello`,
  then the buyer's first name if there is one, then a comma. That order is
  wrong for Japanese and Korean and should become a sentence template.
- The merchant notice of the cancellation feature (`mail*` in
  `features/cancellation/page.js`) stays in English, French and Spanish.
  It is read by the merchant, not the buyer.
- The email marketing consent wording of the signup form (`consent`) stays
  in English, French and Spanish, like the text-message consent wording
  (`features/sms`). It is the text the server records as consented to, and
  a merchant can replace it per language in those three only. A German
  buyer sees German field labels and the English consent sentence.
- Extension names are 5 to 30 characters in every language (Shopify's
  limit). Several are close to 30: Norwegian, Brazilian Portuguese,
  Romanian and Vietnamese. A reviewer who lengthens a `name` breaks the
  deploy; the test catches it.
- POS strings are staff-facing. The word for the till ("Kasse", "cassa",
  "caixa", "レジ", "收银台") and for a product variant should match what
  Shopify POS itself says in that language.

The per-language review steps, with the highest-risk strings first, are in
`docs/verification/i18n.md`.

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
  `mail.stock`). The server strings now have full-sentence replacements
  (next section); the storefront ones do not yet.
- **Formal or informal address.** German, Dutch, Italian and the
  Scandinavian files use the informal form. French uses the formal form.
- **Hindi `preorder.acknowledge`** writes both grammatical genders.

To apply a review, edit the JSON files below. The tests keep every file
complete, so a reviewer cannot drop a key by accident.

## Where the text lives

| Text                                                      | Files                                                                                                       | Test                              |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------- |
| Storefront blocks (offer, signup, cart review, badges)    | `extensions/preorder/locales/<code>.json`, source `en.default.json`                                         | `features/i18n/i18n.test.mjs`     |
| Emails, withdrawal page, preorder portal (server-side)    | `features/i18n/strings/<code>.json`, source `en.json`                                                       | `features/i18n/i18n.test.mjs`     |
| Cancellation page                                         | `features/cancellation/locales/<code>.json`; English, French and Spanish in `features/cancellation/page.js` | `features/i18n/surfaces.test.mjs` |
| Signup pages, confirmation mail, rejoin line, form labels | `features/signup/locales/<code>.json`; English, French and Spanish in `features/signup/core.js`             | `features/i18n/surfaces.test.mjs` |
| Order status block                                        | `extensions/prestockit-account/locales/<code>.json`, source `en.default.json`                               | `features/i18n/surfaces.test.mjs` |
| POS extension                                             | `extensions/prestockit-pos/locales/<code>.json`, source `en.default.json`                                   | `features/i18n/surfaces.test.mjs` |

The first two sets must stay key-for-key identical to English. Server strings may
contain variables such as `{amount}`; every language must use the same ones,
the same number of times. `{name}` (lower-case letters and `_`) is the only
placeholder syntax: there is no `%s`, no `{{ }}`, no ICU plural form, and no
HTML in any string. The storefront files contain no placeholders at all.
`features/i18n/strings.test.mjs` checks every language for all of this, and
reads the storefront files (which belong to the storefront team) without
changing them.

The four newer surfaces follow the same rule, checked by
`features/i18n/surfaces.test.mjs`: every language has exactly the English
keys, and every string carries exactly the markers of the English one.
The server files use `{name}`; the two extensions use Shopify's
`{{name}}`. No file contains markup. The signup strings also contain no
`&`, `"` or `'`, because the signup pages print them unescaped (use the
typographic apostrophe `’`).

### Sentences with a value

A fragment glued to a value fixes the English word order. These templates
carry the value inside the sentence instead:

| Template          | Variables                    | Replaces in `mail.js` `compose`                             |
| ----------------- | ---------------------------- | ----------------------------------------------------------- |
| `mail.stock_line` | `{title}`                    | `title + " " + mail.stock`                                  |
| `mail.delay_line` | `{order}`                    | `mail.delay + " " + order` (now "… Order #1001")            |
| `mail.item_line`  | `{count}` `{title}` `{date}` | `count + " × " + title + " (" + mail.original + " " + date` |

In English, Spanish and French `mail.stock_line` gives exactly the sentence
that is sent today. Polish, Czech and Romanian name the noun ("Produkt
{title} jest znowu dostępny") so the adjective no longer has to agree with
an unknown product title; Japanese drops the space before the particle.
The old fragments stay in every file, because `mail.js` (a shared file)
still joins them. The change it needs is listed in
`docs/verification/i18n.md`.

Still joined to a value and left as they are, because a label followed by a
value reads correctly in every language: `mail.ship` + date, `mail.product`

- link, `mail.one` + link.

Server code reads them with:

```js
import { t, negotiate, resolveLocale } from "./features/i18n/index.js";

t("de", "portal.refund", { amount: "20,00 €" });
```

- An unknown or malformed language falls back to English. So does a key
  that a language file lacks.
- A key that English lacks, or a missing variable, throws, so a test fails
  before a buyer sees a raw key. A variable must be a string, a number or a
  bigint, and must be an own property of the object passed.
- `__proto__`, `constructor` and the like are never a language or a key (the
  tables have no prototype). A value is inserted once and never expanded
  again.
- `t` returns plain text. For HTML use `tHtml(locale, key, vars)`: it
  escapes the copy and every value and wraps each value in `<bdi>`, so an
  order number, a date, an email address or a product title keeps its own
  direction inside the sentence. Do not escape its result again.
- For a plain-text mail body use `tText(locale, key, vars)`: it removes
  bidirectional control characters from values and wraps a value of the
  other direction (a Hebrew product title in an English mail; every value in
  a right-to-left language) in FSI/PDI isolates. In the common case its
  result is identical to `t`.
- `resolveLocale` returns one of the 24 codes or `undefined`, never a piece
  of its input. `zh-Hant-HK` gives `zh-TW`, `zh-Hans-HK` gives `zh-CN`,
  `pt` and `pt_br` give `pt-BR`, `no` and `nn` give `nb`, and the legacy
  code `in` gives `id`. Hebrew is not shipped: `he` and its legacy code `iw`
  both give `undefined` (English).
- `dir(locale)` gives `"rtl"` or `"ltr"`, and `pageAttributes(locale)` gives
  `lang="…" dir="…"` for an `<html>` element or a mail container.

### Right-to-left languages

None of the 24 languages is right-to-left. `dir()` already knows Arabic,
Hebrew, Persian, Urdu and the other right-to-left languages, and the tests
that render the withdrawal page and the designed mail in every language
require `dir="rtl"` on the root for any right-to-left language in the list.
Adding one therefore fails the suite until `alert-link.js` and `mail.js`
print `pageAttributes(locale)` (see `docs/verification/i18n.md`). The
withdrawal page style uses no physical side (`left`, `right`), no fixed
width and no `nowrap`, and wraps long words, which the tests also assert.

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
- the cancellation page and the signup confirm and rejoin pages answer in
  English, Spanish or French only, and the signup confirmation mail, the
  rejoin line and the form labels use those three;
- the email design editor accepts those three languages only, and a buyer's
  language is remembered only if it is one of them;
- the Translate & Adapt action and panel are absent, and stored merchant
  translations are not used;
- no buyer language is read from an order, a customer or the shop, the
  built-in emails are English, and the feature mailers answer in English,
  French or Spanish only.

## The language of a buyer notification

With `FEATURE_I18N=1` every notification the app sends to a buyer is
written in one language, chosen in this order
(`features/i18n/buyer.js`):

1. the language recorded with the signup or the consent (`mail_languages`
   for a restock alert and its reminders, the waitlist row, the held signup
   request, the text-message signup);
2. the order's `customerLocale`;
3. the customer's `locale`, read only when the first two gave nothing;
4. the shop's primary language (`shopLocales`, read hourly);
5. English.

A language the app has no wording for (Greek, for example) is skipped and
the next source decides. A regional tag falls back by language family
first: `de-AT` is German, `pt` and `pt-AO` are Brazilian Portuguese,
`pt-PT` is European Portuguese, `zh-HK` and `zh-Hant` are Traditional
Chinese, `no` and `nn` are Bokmål (`resolveLocale` in `t.js`).

| Notification                                    | Sources used    | Wording                                                                                                                               |
| ----------------------------------------------- | --------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Restock alert                                   | 1, 4, 5         | The merchant's design in that language, else its Translate & Adapt translation, else the default design. Without a design: `strings/` |
| Reminder, any-variant, launch, waitlist confirm | 1, 4, 5         | `notify/` (`triggers.*`)                                                                                                              |
| Signup confirmation and the rejoin line         | 1, then English | `notify/` (`signup.*`)                                                                                                                |
| Delay notice                                    | 2, 3, 4, 5      | As for the restock alert                                                                                                              |
| Order confirmation                              | 2, 3, 4, 5      | `notify/` (`order.*`). A merchant HTML template applies only in English, French and Spanish                                           |
| Balance reminder                                | 2, 3, 4, 5      | `notify/` (`deposit.*`)                                                                                                               |
| Text messages (restock, order confirmation)     | as above        | English, French and Spanish only: other languages go on to the next source                                                            |
| Cancellation confirmation                       | Shopify         | Sent by Shopify (`notifyCustomer`) from the shop's own notification templates, in the customer's language                             |

What is stored: a language code, nothing else. `mail_languages` (per
alert, deleted with the alert), `i18n_shop_language` (per shop), and
`i18n_notice_language`: the code chosen for one delay notice or balance
reminder under a keyed hash of that notification's own record key, so that
a retry sends the identical message. It holds no order, address or name,
is deleted after 30 days and with the shop.

The tables in `features/i18n/notify/` are machine translated and unreviewed
in all 21 languages. English, French and Spanish stay in each feature's own
file.

The database accepts all 24 language codes for `mail_designs` either way.
An existing database is widened once at startup by `widenDesignLocales` in
`mail.js` (copy into a new table inside one transaction, only when the
stored definition differs).

## Merchants: translating your own wording

Merchants translate in Shopify **Translate & Adapt**. The app does not have
its own translation screen.

| Merchant-written text                                       | How it becomes translatable                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Notes and labels typed into the theme editor block settings | Expected to be translatable as theme content: the translatable resource types include `ONLINE_STORE_THEME_JSON_TEMPLATE`, `ONLINE_STORE_THEME_SECTION_GROUP` and `ONLINE_STORE_THEME_APP_EMBED` with "dynamic keys based on theme data". The documentation does not name app block settings explicitly. Not confirmed on a store (verification step 3).                                                                                                                                                    |
| The app's built-in storefront text                          | **Not editable by the merchant.** Shopify's documentation says: "Merchants can't edit the strings in theme app extension storefront locale files." A merchant cannot override one of the 24 shipped translations or add a 25th language in Translate & Adapt. A language the app does not ship is expected to use the default file (`en.default.json`); the pages read only say that one default file is required, so this is verification step 4. (An earlier version of this page claimed the opposite.) |
| Restock email design subject and body                       | The owner presses **Send email wording to Translate & Adapt** in the Languages panel. If Shopify reports the metafields as translatable, the wording appears in Translate & Adapt under **Store metadata** (namespace `prestockit`). If it does not, the panel says so instead of reporting success.                                                                                                                                                                                                       |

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
An unconfirmed write is never repeated automatically. When the owner
presses the button again after a write was given up on, the app first reads
Shopify: if the intended wording is there after all, the row is confirmed
and nothing is sent.

A translation that Shopify marks with a market (a market adaptation) is not
used: mail does not know a buyer's market, so only the all-markets
translation of a language counts.

### What was checked against Shopify's documentation

Read in December 2026, Admin GraphQL API 2026-10 (`shopify.dev` serves the
same pages under `latest`).

| Used by the app                                                                                                                | Documentation says                                                                                                                                                                                                                                                                                                                | Source                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Metafield.translatable`                                                                                                       | Boolean, "true when the metafield's type is translatable and its owner allows metafield translations". Available from 2026-10                                                                                                                                                                                                     | https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Metafield                                                                                                      |
| Reading metafield translations by metafield ID                                                                                 | `TranslatableResourceType.METAFIELD` is **deprecated**. The replacement is to query the owner's metafields with `translatable`, then `translatableResourcesByIds` with the metafield IDs. "A metafield exposes one translatable key, `value`." This is what `adapt.js` does; it never uses `translatableResources(resourceType:)` | https://shopify.dev/docs/apps/build/markets/migrate-translatable-metafields and https://shopify.dev/docs/api/admin-graphql/2026-10/enums/TranslatableResourceType         |
| Other enum values                                                                                                              | `SHOP` exists (fields `meta_title`, `meta_description` only, so it cannot carry mail copy). `EMAIL_TEMPLATE` exists (`title`, `body_html`) and means Shopify's own notification templates, not this app's mail                                                                                                                    | same enum page                                                                                                                                                            |
| `translatableResourcesByIds(first:, resourceIds:)`, `TranslatableResource.translations(locale: String!, marketId:, outdated:)` | Scope `read_translations`. `translations` "includes unpublished locales"                                                                                                                                                                                                                                                          | https://shopify.dev/docs/api/admin-graphql/2026-10/queries/translatableResourcesByIds and https://shopify.dev/docs/api/admin-graphql/2026-10/objects/TranslatableResource |
| `Translation { key value outdated market }`                                                                                    | `market` null "means the translation is available in all markets". `outdated` is non-null                                                                                                                                                                                                                                         | https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Translation                                                                                                    |
| `TranslatableContent`                                                                                                          | `key`, `value`, `digest`, `locale`, `type`. Not read by the app: the digest is only needed to write a translation                                                                                                                                                                                                                 | https://shopify.dev/docs/api/admin-graphql/2026-10/objects/TranslatableContent                                                                                            |
| `translationsRegister`, `translationsRemove`                                                                                   | Scope `write_translations`. `TranslationInput`: `key`, `locale`, `value`, `translatableContentDigest` (all required), `marketId` (optional). **Not used**: the merchant writes translations in Translate & Adapt, the app only reads them, so it needs no write scope                                                             | https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/translationsRegister and https://shopify.dev/docs/api/admin-graphql/2026-10/input-objects/TranslationInput   |
| `shopLocales(published: true) { locale primary }`                                                                              | Scope "`read_locales` access scope or `read_markets_home` access scope"                                                                                                                                                                                                                                                           | https://shopify.dev/docs/api/admin-graphql/2026-10/queries/shopLocales                                                                                                    |
| `metafieldsSet`                                                                                                                | At most 25 metafields. Atomic. `userErrors { field message code }`. "Requires the same access level needed to mutate the owner resource"                                                                                                                                                                                          | https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/metafieldsSet                                                                                                |
| `single_line_text_field`, `multi_line_text_field`                                                                              | Both translatable types                                                                                                                                                                                                                                                                                                           | https://shopify.dev/docs/apps/build/metafields/list-of-data-types                                                                                                         |
| Which metafields can be translated                                                                                             | "You can translate metafields only if they are publicly accessible."                                                                                                                                                                                                                                                              | https://shopify.dev/docs/apps/build/markets/manage-translated-content                                                                                                     |
| Theme app extension locale files                                                                                               | At most 100 locale files per extension and 15 KB per locale file, both enforced at deploy. `locales/` may hold storefront files and `*.schema.json` files. Merchants cannot edit the storefront strings                                                                                                                           | https://shopify.dev/docs/apps/build/online-store/theme-app-extensions/configuration (the `/localization` page named in older notes does not exist)                        |
| Theme locale files in general                                                                                                  | At most 3400 translations per file, 1000 characters per value                                                                                                                                                                                                                                                                     | https://shopify.dev/docs/storefronts/themes/architecture/locales                                                                                                          |

The app ships 27 locale files (24 storefront, 3 schema); the largest is
about 8.6 kB. The tests enforce all four limits.

**The documentation is silent on these, so they are store checks in
`docs/verification/i18n.md`:**

- which access scope allows `metafieldsSet` on the Shop (the page only says
  "the same access level needed to mutate the owner resource");
- whether a shop metafield in a plain namespace with no definition is
  "publicly accessible", that is, whether `translatable` comes back `true`;
- where such a metafield appears in the Translate & Adapt screen ("Store
  metadata" in the panel copy comes from a community report);
- whether Shopify changes a stored text value (line endings, surrounding
  whitespace). The app treats a value that differs only in those as
  confirmed;
- whether Translate & Adapt lists the text settings of an app block.

### Limits

- Delay emails use the language of the order (`features/i18n/buyer.js`),
  and their wording is published to Translate & Adapt with the restock
  wording. A design that exists neither in the buyer's language nor as a
  translation is sent in the shop's default design language, as for restock
  mail.
- The built-in email text used when email designs are off
  (`MAIL_TEMPLATES` not `1`) or no design is published is written in the
  buyer's language with `FEATURE_I18N=1` (`builtIn` in `mail.js`), plain
  text only. With the flag off it is English only. English buyers always
  get the original English text from `alerts.js` and `delays.js`.
- The feature mailers (reminders, waitlist and launch mails, signup
  confirmation, order confirmation, balance reminders) keep their own
  English, French and Spanish tables. The other 21 languages are in
  `features/i18n/notify/` and apply only with `FEATURE_I18N=1`. Text
  messages, the POS preorder link mail and merchant mail (digests,
  cancellation notice) are not widened.
- The design editor's language picker (`mail-admin.html`) offers all 24
  languages when `FEATURE_I18N=1` (it reads `features.i18n.locales`), and
  three with the flag off.
- Only the subject and body of the restock design are published for
  translation. The brand name is not (it is a name), nor is any other
  merchant-entered text of the app.
- `portal.*`, `mail.confirm*` and `mail.cancelled*` are complete in all 24
  languages but nothing reads them yet.
- Theme editor labels (the block's settings sidebar) ship in English,
  Spanish and French (`locales/*.schema.json`). The other languages are expected to use the default file (not stated in the pages read; verification step 4).
- The withdrawal page takes its language list from the application that
  serves the request (`withdrawalPage` receives `env`).
- Still English, French and Spanish only, for a buyer in any language:
  the preorder confirmation mail (`features/order-mail/copy.js`) and the
  mandatory lines of the HTML templates built on it
  (`features/html-templates/render.js`), the balance mails
  (`features/deposits/strings.js`), the mail a till sends
  (`features/channels/strings.js`), the follow-up alert mails
  (`features/alert-triggers/text.js`), the inline sentences of the
  `cart-terms`, `waitlist`, `sms-signup` and `wholesale-notice` blocks,
  and the two consent wordings (by design, see above). Parity row 106
  stays Partial for these.
- An extension has no language-family fallback of its own. Shopify looks
  for the buyer's locale, then its language without the region, then the
  shop's locale, then the default file. The app ships `zh-CN` and `zh-TW`
  but no plain `zh`, and `pt-BR` and `pt-PT` but no plain `pt`, so a buyer
  whose locale is `zh-HK` or `pt-AO` is expected to get the shop's
  language or English in the two extensions (the server pages map those
  to `zh-TW` and `pt-BR`). Verification step A.7.

## Owner checklist

- Add the `read_translations` and `read_locales` access scopes (both
  documented, see the table above). Without them the hourly read fails and
  the panel says so. Nothing else breaks. No write scope is needed for
  translations.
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
- Work through part E of `docs/verification/i18n.md` (the language reads
  from an order, a customer and the shop) on the test store.
- Set `FEATURE_I18N=1` after those checks.
- Commission native review, top markets first, and update the table above.
- Work through `docs/verification/i18n.md`: the store checks, the shared
  edits this feature could not make itself, and the per-language review.
