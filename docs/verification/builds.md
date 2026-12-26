# Build and packaging verification

Run on 2026-12-26 by hardening session 6, on commit `bb97313` (branch
`claude/practical-johnson-x5dxie`), Linux, Node v22.24.0, TypeScript 5.9.3,
terser 5.44.1. No Docker daemon and no Shopify CLI were available, so nothing
here was built or deployed by Shopify's own tooling. What that leaves open is
listed at the end.

Shopify documentation was read on the same day from shopify.dev. Where a rule
below comes from a page, the page is named.

> **After this run (extension and storefront pass, 2026-12-26).** P2 and P3
> are fixed and P4 was fixed by the backend pass; P5 waits for the first
> deploy. The storefront assets changed after the table in section 4:
>
> | Asset       | Raw bytes | Raw budget | Gzip bytes | Gzip budget |
> | ----------- | --------- | ---------- | ---------- | ----------- |
> | `stock.js`  | 9,941     | 10,000     | 3,932      | 3,950       |
> | `cards.js`  | 5,161     | 10,000     | 2,368      | 2,400       |
> | `review.js` | 8,522     | 10,000     | 3,848      | 3,850       |
> | `signup.js` | 1,393     | 1,500      | 708        | 750         |
> | `quick.js`  | 9,901     | 10,000     | 3,920      | 4,850       |
> | `sms.js`    | 2,286     | 2,400      | 1,091      | 1,130       |
>
> After the merge with the market rules, the cart drawer terms embed and the
> SMS consent box, the sizes and budgets are the ones in
> `extensions/storefront-source/README.md` (quick.js 9,973 raw and 3,988
> gzip, seven scripts, 19,049 of 19,090 gzip bytes). The table above is the
> safety line's own build:
> scripts a block's schema loads: 14,068 of 15,050. All scripts: 15,867 of
> 16,930. `sms.js` is new and is requested only on a store with text messages
> on. `review.js` has 2 gzip bytes left. The theme extension now has 13
> blocks and the largest locale file is `th.json`, 14,088 bytes of the 15,000
> the tests allow. The TypeScript check of the five projects was run again
> after the change to `extensions/shared-admin/Plans.jsx`: 0 errors. Nothing
> was built or deployed by Shopify's tooling in this pass either.

## Summary

| Check                                           | Result                                                                         |
| ----------------------------------------------- | ------------------------------------------------------------------------------ |
| TypeScript, 5 extension projects                | Pass, 0 errors                                                                 |
| `shopify.extension.toml`, 17 extensions         | 4 problems to fix before deploy (P2, P3, P4, P5), the rest match the docs      |
| Liquid block schemas, setting ids, locale files | Pass, 0 problems                                                               |
| Storefront assets rebuilt from source           | Byte-identical. Inside every budget in `budget.mjs`                            |
| `Dockerfile` (staging), simulated               | Pass                                                                           |
| `production/Dockerfile`, simulated              | **Cannot build from this repository as it stands (P1).** Passes once assembled |
| Start with every `FEATURE_*` flag unset         | Boots, `/health` 200                                                           |
| Start with every flag set to `1` (30 flags)     | Boots, `/health` 200, all 28 feature panels in the shell                       |

## Problems found

Each was in a file this session could not edit. P2, P3 and P4 have since been fixed.
P1 is the owner's question in `../owner-tasks.md` section 7, and P5 waits for the first
deploy (`open-shared-edits.md`).

- **P1. `production/Dockerfile` line 5: `COPY gate.mjs ...` fails.** `gate.mjs`
  is at `production/gate.mjs`. With the repository root as build context the
  file is not at the root and `.dockerignore` excludes `production/`. With
  `production/` as context the other 43 sources are missing. No script in the
  repository assembles a context that has both.
- **P2. Extension names longer than 30 characters.** Shopify's extension
  configuration page gives `name` as 5 to 30 characters.
  `extensions/prestockit-pos/locales/en.default.json` (31), `fr.json` (34),
  `es.json` (32); `extensions/prestockit-account/locales/fr.json` (31),
  `es.json` (41); `extensions/prestockit-plans/locales/fr.json` (33);
  `extensions/prestockit-purchase/locales/fr.json` (33);
  `extensions/prestockit-cap-guard/locales/fr.json` (32), `es.json` (31).
- **P3. `extensions/prestockit-cap-guard/shopify.extension.toml`
  `[extensions.build]`.** `command = ""` is set. The Functions configuration
  page says the command is required except for JavaScript, where it is left
  out and the CLI builds from `src/index.js`. `path = "dist/function.wasm"`
  differs from the documented default `dist/index.wasm`; an explicit path is
  allowed, but it must be the file the build really writes. The extension
  also has no `package.json` with `@shopify/shopify_function`, which its own
  README already lists as an owner task.
- **P4. `.dockerignore` ships six test helpers in both images.**
  `features/{_wiring,_reporting,_marketing,deposits,support,cancellation}/fixture.mjs`
  match neither `features/**/*.test.*` nor `features/**/fixtures`. They import
  `supertest`, a dev dependency that `npm ci --omit=dev` does not install.
  Nothing imports them at runtime, so the app starts, but they are dead files
  in the image that would throw if loaded.
- **P5. `extensions/flow-lifecycle/shopify.extension.toml` and the customer
  account, POS and Function extensions have no `uid`.** The docs describe
  `uid` as generated by the CLI on the first `shopify app dev` or `deploy`.
  Not an error, but the generated lines must be committed after the first
  deploy, or the next deploy from a clean checkout creates new extensions.

Not problems, but worth knowing:

- The admin shell is 680,019 bytes (172,245 gzip) with no flag set and
  1,172,490 bytes (293,321 gzip) with every flag set. Every enabled feature's
  panel is inlined into the one cached page.
- The three block scripts together are 10,106 gzip bytes, 106 over Shopify's
  suggested 10 KB of compressed JavaScript for a theme app extension. This is
  already stated in `budget.mjs`. No single page loads all three.
- Both Dockerfiles use `node:24-bookworm-slim`. Everything here ran on Node
  22.24, the only version on this machine.

## 1. TypeScript

Command, run in each directory that has a `tsconfig.json`:

```
npx --no-install tsc --noEmit -p tsconfig.json
```

| Project                          | Own files checked | Errors | Exit |
| -------------------------------- | ----------------- | ------ | ---- |
| `extensions/prestockit-account`  | 4                 | 0      | 0    |
| `extensions/prestockit-plans`    | 3                 | 0      | 0    |
| `extensions/prestockit-purchase` | 3                 | 0      | 0    |
| `extensions/prestockit-pos`      | 8                 | 0      | 0    |
| `extensions/shared-admin`        | 2                 | 0      | 0    |

File counts are from `tsc --listFilesOnly`, without `node_modules`. Only
`prestockit-account` sets `"strict": true`. `extensions/prestockit-cap-guard`
has no `tsconfig.json`; its logic is plain JavaScript tested by
`features/quantity-caps/guard.test.mjs`.

## 2. `shopify.extension.toml` against the documentation

`api_version = "2026-10"` is the latest stable version on the API versioning
page (supported until October 2027) and is the version the Admin, POS,
customer account and Functions references are written for.

| Extension              | Type                              | Checked against                                       | Result                                                                                                                                                                                                                                                                |
| ---------------------- | --------------------------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `preorder`             | `theme`                           | Theme app extension configuration                     | OK. `name` and `type` present. 9 blocks (limit 30), 27 locale files (limit 100), largest locale file 8,572 bytes (limit 15 KB), Liquid 57,607 bytes (limit 100 KB)                                                                                                    |
| `prestockit-plans`     | `ui_extension`, admin action      | Admin extension targets                               | OK. `admin.product-details.action.render` is a current target. French name too long (P2)                                                                                                                                                                              |
| `prestockit-purchase`  | `ui_extension`, admin action      | Admin extension targets                               | OK. `admin.product-purchase-option.action.render` and `admin.product-variant-purchase-option.action.render` are current. The docs show several targets in one extension. French name too long (P2)                                                                    |
| `prestockit-account`   | `ui_extension`, customer account  | Customer account targets, app extension configuration | OK. `customer-account.order-status.block.render` is the Order status block target. `network_access = true` is the documented capability. No `uid` (P5). Names too long in fr, es (P2)                                                                                 |
| `prestockit-pos`       | `ui_extension`, POS               | POS UI extension targets and configuration            | OK. All four targets are listed for 2026-10. `description` is present (the POS page marks it required). No network capability exists for POS: requests to the app's own domain are authorised automatically. No `uid` (P5). Name too long in all three languages (P2) |
| `prestockit-cap-guard` | `function`                        | Functions configuration, cart and checkout validation | Target `cart.validations.generate.run`, `input_query` and `export = "cart-validations-generate-run"` match. Build section needs work (P3). `description = "t:description"` is not documented for Functions (only `t:name` is shown); confirm on the first deploy      |
| 7 × `flow-trigger-*`   | `flow_trigger`                    | Flow trigger reference                                | OK. `name`, `type`, `handle`, `description` present. Every custom field key uses letters and spaces only, as required. Reference fields carry no key. Field types are all in the trigger list                                                                         |
| 3 × `flow-action-*`    | `flow_action`                     | Flow action reference                                 | OK. `runtime_url = "/f/flow/action"` is a relative path starting with one `/`, which the docs allow and resolve against `application_url`. Fields have `key`, `name`, `type`                                                                                          |
| `flow-lifecycle`       | `flow_trigger_lifecycle_callback` | Flow lifecycle events                                 | OK. This is a separate extension type with a `url` key; a relative path is allowed. No `uid` (P5). The callback sends `flow_trigger_definition_id`, which is the trigger's **name**, and `features/flow/index.js:990` looks it up by name                             |

Things the documentation requires that no file can show:

- Flow actions and the lifecycle callback need an HTTPS `application_url` in
  the app configuration before deploy, because their URLs are relative.
- The lifecycle endpoint must answer 2xx within five seconds or the merchant
  cannot turn the workflow on.
- Customer account network access must also be requested for the app in the
  Partner Dashboard.
- Admin UI extensions fetch the app with an automatic `Authorization` header;
  the server must allow CORS for `https://extensions.shopifycdn.com`.
  `server.js:540` answers `/admin/plans` with `Access-Control-Allow-Origin: *`.

## 3. Liquid schemas, setting ids and locale files

A script parsed every block's `{% schema %}`, compared every
`block.settings.<id>` in the Liquid (and in snippets the block renders) with
the schema, resolved every `t:` schema key in `en.default.schema.json` and
every storefront `| t` key in `en.default.json`, checked that each referenced
asset and snippet exists, and compared every locale file with the English
one: same keys, no empty value, same `{{ placeholders }}`.

Result: **no problems**.

| Block                     | Name (length)                  | Target  | Settings | Script      | Templates  |
| ------------------------- | ------------------------------ | ------- | -------- | ----------- | ---------- |
| `preorder.liquid`         | Preorder (8)                   | section | 28       | `stock.js`  | any        |
| `waitlist.liquid`         | Waitlist signup (15)           | section | 3        | none        | any        |
| `offer.liquid`            | Preorder badge and timer (24)  | section | 2        | `review.js` | product    |
| `collection-badge.liquid` | Collection badges (17)         | section | 3        | `cards.js`  | collection |
| `featured-badge.liquid`   | Featured preorder badge (23)   | section | 3        | `cards.js`  | index      |
| `cart-review.liquid`      | Cart review (11)               | body    | 2        | `review.js` | any        |
| `cart-terms.liquid`       | Cart payment terms (18)        | section | 1        | none        | cart       |
| `wholesale-notice.liquid` | Wholesale preorder notice (25) | section | 1        | none        | product    |
| `developer.liquid`        | PreStockIt developer mode (25) | body    | 2        | none        | any        |

All names are within the 25 characters Shopify recommends for the theme
editor sidebar; two are exactly 25. Nine settings of `preorder.liquid`
(`preorder_note`, `alert_note`, `signup_note` and their `_fr` and `_es`
forms) are read through a computed key, `block.settings[psi_preorder_key]`
(line 47), which is why a plain search does not find them.

Locale files: 24 storefront languages plus `en.default.schema.json`,
`fr.schema.json`, `es.schema.json`. All valid JSON with identical key sets.

UI extension and Function locale files (`extensions/prestockit-*/locales`):
all valid JSON, every translation has exactly the keys of `en.default.json`.

## 4. Storefront assets

```
node extensions/storefront-source/build.mjs --check    # exit 0
node extensions/storefront-source/build.mjs            # exit 0
diff -r extensions/preorder/assets <copy taken before the build>   # no difference
git status --short                                     # clean
```

The committed files are byte-identical to a fresh build.

| Asset       | Raw bytes | Raw budget | Gzip bytes | Gzip budget |
| ----------- | --------- | ---------- | ---------- | ----------- |
| `stock.js`  | 10,311    | 10,400     | 3,910      | 3,950       |
| `cards.js`  | 5,161     | 10,000     | 2,368      | 2,400       |
| `review.js` | 8,479     | 10,000     | 3,828      | 3,850       |
| `signup.js` | 1,372     | 1,500      | 703        | 750         |

Block scripts together (`stock`, `cards`, `review`): 10,106 of 10,200. All
scripts: 10,809 of 10,950. Stylesheets together: 3,561 gzip bytes (Shopify
suggests at most 100 KB).

Headroom is small: `stock.js` has 89 raw bytes and 40 gzip bytes left.

## 5. Docker builds, simulated

A script read each Dockerfile's `COPY` lines and resolved every source
against the build context after applying `.dockerignore` the way Docker does
(last matching rule wins, a rule matches a path or any parent). The result
was copied into a scratch directory, and the remaining steps were run there:

```
npm ci --omit=dev                                  # 0 vulnerabilities, 83 packages
PUBLIC_SUPPORT_EMAIL=help@example.test APPROVED_QA_CLIENT=<32 hex> node configure-build.cjs   # staging only, exit 0
chmod 0444 package*.json *.html *.js *.mjs
find features -type d -exec chmod 0555 {} +
find features -type f -exec chmod 0444 {} +
node --check server.js                              # as user nobody, exit 0
<the accessSync loop from the Dockerfile>           # as user nobody, exit 0
<loadFeatures('features') from the Dockerfile>      # as user nobody, 29 features, 28 with a panel
```

| Image                   | Context                                              | COPY steps            | Files from `features/` | Test files shipped |
| ----------------------- | ---------------------------------------------------- | --------------------- | ---------------------- | ------------------ |
| `Dockerfile`            | repository root                                      | all satisfied         | 160                    | 0                  |
| `production/Dockerfile` | repository root                                      | `gate.mjs` fails (P1) | not reached            | not reached        |
| `production/Dockerfile` | `production/`                                        | 43 sources fail       | not reached            | not reached        |
| `production/Dockerfile` | root, plus `gate.mjs` copied to the root and allowed | all satisfied         | 160                    | 0                  |

`configure-build.cjs` found its placeholder in all four files it rewrites
(`agreement.js`, `admin.html`, `help-admin.html`, `server.js`).

Every file read at startup is present in both images: the 13 root
`*-admin.html` fragments and `admin.html` (`server.js:329`), each feature's
panel (`registry.js:117`), `features/i18n/strings/*.json`,
`features/sms/*.json`, and `server.js` itself, which `features/plans/meter.js`
reads.

### Starting the app from the scratch copy

Environment: `SHOPIFY_API_KEY`, `SHOPIFY_API_SECRET`, `APP_URL`, `DATA_KEY`,
`DB_PATH`, `PORT`, and nothing else (`env -i`). Then the same again with
every flag found in `features/*/index.js` set to `1`: the 28 `FEATURE_*`
flags and `TASK_LIST`.

| Image      | Flags   | Start | `GET /health`  | Admin shell          | Feature panels in shell |
| ---------- | ------- | ----- | -------------- | -------------------- | ----------------------- |
| staging    | none    | ok    | 200 `{"ok":1}` | 200, 680,019 bytes   | 0 of 28                 |
| staging    | all set | ok    | 200 `{"ok":1}` | 200, 1,172,478 bytes | 28 of 28                |
| production | none    | ok    | 200 `{"ok":1}` | 200, 680,031 bytes   | 0 of 28                 |
| production | all set | ok    | 200 `{"ok":1}` | 200, 1,172,490 bytes | 28 of 28                |

The production gate's closed mode was started from the production copy:
`GET /health` answered `200 {"ok":1,"merchantAccess":false}` and `GET /`
answered 503.

Limits of this simulation:

- The start ran as root, in development mode (`NODE_ENV` unset), on Node 22.
  The image sets `NODE_ENV=production` and runs as `node` on Node 24. The
  read-permission and feature-import checks did run as an unprivileged user.
- `gate.mjs` in its open mode was not started: it requires
  `DB_PATH=/data/app.db` and the Railway variables exactly.
- `mount.sh`, `setpriv`, the volume ownership step and `HEALTHCHECK` were not
  exercised.

## Not verified here

Needs the owner, a Docker daemon or the Shopify CLI:

1. `docker build .` and `docker build -f production/Dockerfile .` on Node 24,
   after P1 is fixed, and a start of the production image with the full
   production configuration.
2. `shopify app deploy` (or `shopify app build`) for every extension. Only
   the CLI validates TOML for real, bundles the UI extensions (bundle limit
   64 KB) and compiles the Function to Wasm.
3. The theme extension in a real theme: `shopify theme check` was not
   available, and no block was rendered by Shopify.
