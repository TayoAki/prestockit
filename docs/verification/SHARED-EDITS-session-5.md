# Shared-file edits requested by hardening session 5

> **Status after the backend shared-file pass (2026-12-26).** Applied: 1 (`server.js` gate and the English dashboard string; the French and Spanish strings wait for a translation table in `admin.html`), 2 (`TRUST_PROXY_HOPS`), 3 (413 on feature routes), 5 (`withdrawalPage` takes `env` and states `dir`; the `:lang` style rule was not needed), 9 (comments and owner documents). Not applied: 4 and 7 (they change the wording of buyer emails that go out with every flag off, with machine-composed strings nobody reviewed, and 7 needs a source for the buyer's language that `delays.js` does not read today: owner decision); 6 and 11 (extensions and admin pages); 8 (optional); 10 (needs Admin API 2027-01 and a store test); 12 (a decision, not an edit); 13 (only if the store test finds a null).
>
> **Status after the extension and storefront pass (2026-12-26).** Applied in part: 6 (the full-sentence keys `preorder.terms_date`, `preorder.each_price`, `preorder.countdown_time` exist in all 24 locale files with `[date]`, `[price]`, `[time]` markers, machine translated; the scripts still join the old fragments, because switching them does not fit the script budgets as they are). Also from the backend pass: the admin action extension now explains `channels_check_required`. Not applied: 11 and the French and Spanish strings of 1 (admin pages, dashboard pass).

Session 5 (catalog rules, channels, developer surface, languages) may not edit
the shared files. Each entry below is a change it needs someone else to make.
Nothing here has been applied. Most important first.

## 1. `server.js`: block go-live on an unconfirmed channel check

Today the channel warning does not stop a merchant from publishing.

- Import: `import { clearanceState } from "./features/channels/index.js";`
- In the `POST /admin` handler, immediately before
  `const activation = action === "protect" || action === "publish";`
  (after `item` is loaded and the 404/409 returns), add:

```js
if (
  action === "publish" &&
  !item.plan &&
  env.FEATURE_CHANNELS === "1" &&
  !clearanceState(d, shop, item.id).ok
)
  throw new CampaignError("channels_check_required", 409);
```

Reads the database only, runs before `guardOffer` and any Shopify write, and
is inert with the flag off. `!item.plan` is needed because a check made while
the offer is live never clears. 409, not 403, so the session view is not
ended.

`admin.html`, publish error table next to `structure_conflict`: add

- en: `channels_check_required:"Check this product in “Channels, wholesale and bundles” below, and confirm its warnings, before publishing. The check is valid for 24 hours."`
- fr: `"Vérifiez ce produit dans « Canaux, vente en gros et lots » ci-dessous et confirmez ses avertissements avant de publier. La vérification est valable 24 heures."`
- es: `"Revise este producto en «Canales, venta mayorista y packs» más abajo y confirme sus avisos antes de publicar. La revisión es válida durante 24 horas."`

## 2. `server.js`: trust the hosting proxy

Right after `const app = express()`: `app.set("trust proxy", <hops>)`, from a
new environment variable (for example `TRUST_PROXY_HOPS`, `1` for a single
hosting proxy; unset by default). This is an owner action (new variable) and
needs a row in `docs/flags.md`.

Why: without it `req.ip` is the proxy's address for every caller. The public
API's limit on failed keys per caller address is then one shared bucket: it
slows guessing but cannot block the guessing address. The feature switches to
strict blocking by itself when the setting is present (tested in both modes).
`features/cancellation/README.md` asks for the same setting. First confirm
which address the app sees: `docs/verification/public-api.md`, step 1.

## 3. `server.js`: answer 413 for an oversize body

Final error handler, before the generic 502:

```js
if (e.status === 413 || e.type === "entity.too.large")
  return res.sendStatus(413);
```

Why: a body over the 4 kB `express.json` limit currently answers 502 with a
log line on every route. `docs/api.md` documents the 502 and says it may
become 413; the public API test accepts both.

## 4. `mail.js`, `compose()`: full-sentence templates and direction

Import `tText`, `tHtml`, `pageAttributes` from `./features/i18n/t.js`.

Plain text:

- `"[stock]": tText(locale, "mail.stock_line", { title: context.title })`
  replacing `context.title + " " + l.stock`;
- `"[delay]": tText(locale, "mail.delay_line", { order: context.order })`
  replacing `l.delay + " " + context.order`. English becomes "Your preorder
  has been delayed. Order #1001": a test matching the old line needs updating;
- each `[items]` line:
  `tText(locale, "mail.item_line", { count: x.count, title: x.title, date: fmt(x.original) })`.

HTML: make the container
`'<div ' + pageAttributes(locale) + ' style="…;overflow-wrap:anywhere">'` and
build the `[stock]`, `[delay]` and `[items]` paragraphs with `tHtml(...)`
instead of `htmlSafe(token(line))`.

Why: word order and agreement differ per language (notably Polish, Czech,
Romanian, Japanese); `dir`, long words, and `<bdi>` isolation of title, order
number and date. English, French and Spanish restock text is unchanged. The
72 new template strings are machine-composed and unreviewed
(`docs/verification/i18n.md`, part C).

## 5. `alert-link.js` and `server.js`: withdrawal page

- `withdrawalPage(req, res, done)`: add a fourth parameter `env` and call
  `pageLocales(env)`. `server.js`: pass `env` at both call sites
  (`GET /forget/:code` and the POST). Removes the per-process "latest build
  wins" state.
- Print `<html ${pageAttributes(lang)}>` instead of `<html lang="${lang}">`.
  No right-to-left language ships today. The i18n tests require `dir="rtl"`
  for any right-to-left locale, so adding one fails the suite until this is
  done.
- Only if `docs/verification/i18n.md` step A.6.2 shows colliding marks:
  append to `withdrawalStyle`
  `:lang(hi) h1,:lang(th) h1,:lang(ja) h1,:lang(ko) h1,:lang(zh-CN) h1,:lang(zh-TW) h1{letter-spacing:0;line-height:1.35}`.

## 6. `extensions/preorder`: fragment joins in the storefront

`preorder.terms` + date, price + `preorder.each`, and `preorder.countdown` +
time are joined by the storefront script (`blocks/preorder.liquid`
`data-msg-terms`, `data-msg-each`; `blocks/cart-review.liquid` `data-terms`).
Add full-sentence keys with a marker the script replaces, in all locale
files, and keep the old keys until the script switches:

- `preorder.terms_date`: "Pay in full today. Expected ship date: [date]"
- `preorder.each_price`: "[price] per item before discounts."
- `preorder.countdown_time`: "Preorders close in [time]"

The current locale files have no missing keys or broken placeholders.

## 7. `delays.js` and `mail-admin.html`: languages

- `delays.js` passes no locale to `applyMailDesign`, so delay emails ignore
  the buyer's language and the merchant's translations.
- The `mail-admin.html` language picker offers three languages only.

## 8. `alerts.js`, `subscribe` (optional)

The suppressed-address path returns before the insert and seal work, a small
timing difference between a suppressed and a new address. The public API
hides it with a 50 ms floor; the built-in `/proxy/subscribe` has none.

## 9. Comments and owner documents

- `shopify.app.example.toml`, the comment "company read scope, name
  unconfirmed: read_companies or read_customers": Shopify documents
  `read_customers` (already requested) or `read_companies` on `Company` and
  `CompanyLocation`. No new scope is needed for companies.
- `docs/flags.md`, channels row: "a company read scope" is `read_customers`,
  already requested.
- `docs/flags.md`, `FEATURE_METAFIELDS` row: with the flag on, each store gets
  one cleanup read even if it never enabled the feature; the flag must not be
  turned off before stores switch the feature off (values would go stale with
  no cleanup).
- Scopes the owner must add before the flags go on: `read_publications`,
  `read_draft_orders`, `write_draft_orders` (channels); `read_translations`,
  `read_locales` (languages).

## 10. `shop.js`: bundles with selling plans (unchanged from the hand-over)

`SellingPlanGroupInput.preservesTransformations` exists from Admin API
2027-01, not 2026-10. Using it needs the API version raised in `shop.js`
(`version` and `publish`) and a store test.

## 11. `targeting-admin.html` and `campaign-admin.html`: pointer sentences

Both sentences are English only, against the three-language rule. Neither
file has a translation table, so each needs a language choice there (the
catalog panel uses the first two letters of the `locale` URL parameter, else
`navigator.language`).

`targeting-admin.html`, `" For a larger source, use Catalog-scale drafts on the dashboard."`:

- fr: ` Pour une source plus importante, utilisez « Brouillons à l’échelle du catalogue » dans le tableau de bord.`
- es: ` Para un origen más grande, usa «Borradores a escala de catálogo» en el panel.`

`campaign-admin.html`, `" For a larger file, use Catalog-scale drafts on the dashboard."`:

- fr: ` Pour un fichier plus volumineux, utilisez « Brouillons à l’échelle du catalogue » dans le tableau de bord.`
- es: ` Para un archivo más grande, usa «Borradores a escala de catálogo» en el panel.`

The quoted names equal the catalog panel's French and Spanish titles.

## 12. `campaigns.js`, `batchFact` and `snapshot`

- Decision needed: a variant whose sibling has a `pending_plans` row or a
  draft saved elsewhere is still accepted by the batch check, while the rule
  path refuses the whole product for a pending offer. This is also the
  behaviour of the existing 25-row CSV. A catalog-rules test pins the current
  behaviour; decide whether the batch check should refuse the family.
- Performance (optional): each call reloads and hashes the whole family
  (`familyFingerprint`), so a product costs variants squared: about 37 s for a
  2,000-variant product. An optional per-batch cache of the `snapshot` result
  keyed by `product_gid` would make it linear. The catalog engine now spreads
  the cost over short steps, so this does not block.

## 13. `targeting.js`, `targetProduct`

`Product.variantsCount` is documented as nullable. A `null` makes the whole
page "unavailable", so a catalog job would stop with a read fault. Change
only if `docs/verification/catalog-rules.md` step 9 finds a null.
