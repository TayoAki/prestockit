# Shared-file findings from hardening session 6 (platform and builds)

> **Status after the backend shared-file pass (2026-12-26).** Applied: P4 (`.dockerignore`, also `fake-*.mjs`), E1 (a per-shop server switch for requested units, set by the owner in the dashboard), E2 (the suggested test, in `enable.test.mjs`), S1 (`replyTo` in `sendMail`; `features/support` does not pass it yet). Documented, not changed: P1 (`docs/owner-tasks.md`, section 10 "Production image": the production image is built from a private bundle, so the Dockerfile was left as it is). Not applied: P2, P3, P5 (extension configuration, left for the extension pass).
>
> **Status after the extension and storefront pass (2026-12-26).** Applied: P2 (nine names shortened; the French and Spanish cap-guard names keep the brand, and the quantity-caps panel names the rule the same way; `features/_wiring/extensions.test.mjs`), P3 (no `command`, `path = "dist/index.wasm"`, a `package.json` declaring `@shopify/shopify_function`, never installed or built; the same for the market guard example). Not applied: P5 (nothing to commit before the first deploy writes the `uid` lines).

Problems in files this session was told not to edit, each with the exact
fix. Nothing here has been applied. Evidence for P1 to P5 is in `builds.md`.

Order: what blocks a production build or deploy first.

## Build and packaging

### P1. `production/Dockerfile` cannot build from this repository

`production/Dockerfile` line 5 copies `gate.mjs` from the context root. The
file is `production/gate.mjs`, and the root `.dockerignore` excludes
everything under `production/`. No context in the repository has both
`gate.mjs` and the root sources, and no script assembles one. If the owner
builds from a private bundle that puts `gate.mjs` at the root, that step is
not in the repository and should be.

Fix, two lines, so that `docker build -f production/Dockerfile .` works from
the repository root:

1. `production/Dockerfile` line 5: change `COPY gate.mjs admin.html ...` to
   `COPY production/gate.mjs admin.html ...` (the destination `./` flattens
   it to `/app/gate.mjs`, which is what `CMD ["node","gate.mjs"]` and
   `gate.mjs`'s `new URL('./server.js', import.meta.url)` expect).
2. `.dockerignore`: add the line `!production/gate.mjs` after `!feature-kit.js`.

With those two changes the simulated build passes every step and the app
starts (`builds.md` section 5 ran exactly this layout).

### P2. Extension names over 30 characters

Shopify's extension configuration reference gives `name` as 5 to 30
characters. The limit is stated on the Admin page; the POS, customer account
and Functions pages do not repeat it, so treat it as likely, not certain,
for those. Shorten the `name` value in each file:

| File                                                | Now                                            | Suggested (length)                 |
| --------------------------------------------------- | ---------------------------------------------- | ---------------------------------- |
| `extensions/prestockit-pos/locales/en.default.json` | PreStockIt preorders and alerts (31)           | PreStockIt preorders & alerts (29) |
| `extensions/prestockit-pos/locales/fr.json`         | Précommandes et alertes PreStockIt (34)        | Précommandes PreStockIt (23)       |
| `extensions/prestockit-pos/locales/es.json`         | Preventas y avisos de PreStockIt (32)          | Preventas y avisos PreStockIt (29) |
| `extensions/prestockit-account/locales/fr.json`     | PreStockIt gérer la précommande (31)           | Gérer la précommande (20)          |
| `extensions/prestockit-account/locales/es.json`     | PreStockIt gestionar el pedido anticipado (41) | Gestionar la preventa (21)         |
| `extensions/prestockit-plans/locales/fr.json`       | Gérer les précommandes PreStockIt (33)         | Précommandes PreStockIt (23)       |
| `extensions/prestockit-purchase/locales/fr.json`    | Gérer les précommandes PreStockIt (33)         | Précommandes PreStockIt (23)       |
| `extensions/prestockit-cap-guard/locales/fr.json`   | Limite de précommande PreStockIt (32)          | Limite de précommande (21)         |
| `extensions/prestockit-cap-guard/locales/es.json`   | Límite de reserva de PreStockIt (31)           | Límite de preventa PreStockIt (29) |

The suggested French and Spanish names were written by this session and
have not had native review. `features/_wiring/locales.test.mjs` may pin some
of these strings; update it with them.

### P3. `extensions/prestockit-cap-guard/shopify.extension.toml` build section

```toml
[extensions.build]
command = ""
path = "dist/function.wasm"
```

For a JavaScript Function the Functions configuration reference says to
leave `command` out (the CLI detects `src/index.js` and builds with Javy),
and the default output is `dist/index.wasm`. Fix: delete the `command` line,
and either delete the `path` line or set it to the file the CLI writes. Add
`extensions/prestockit-cap-guard/package.json` with
`@shopify/shopify_function` as its README says. That is a new dependency, so
it is the owner's decision. `description = "t:description"` is not shown in
the Functions reference; if the first deploy rejects it, use a plain string.

### P4. `.dockerignore` lets test helpers into the images

Add one line after `features/**/fixtures`:

```
features/**/fixture.mjs
```

It removes six files that import the dev dependency `supertest`. Nothing at
runtime imports them (`grep -rn "fixture.mjs" features --include=*.js` finds
only tests). Optional, same place: `features/**/*.md` and
`features/_marketing/build-panels.mjs`, which are documentation and a build
tool.

### P5. Commit the `uid` lines after the first deploy

`extensions/flow-lifecycle`, `prestockit-account`, `prestockit-pos`,
`prestockit-cap-guard` and the ten Flow trigger and action extensions have
no `uid`. The CLI writes one on the first `shopify app dev` or
`shopify app deploy`. Commit what it writes. No edit before that.

## Review of the enable team's change to `server.js`

Commit `9499c20`, "Make flagged features production-capable and add the home
task list". Read against the current file (after `6d33e0a`). Three
restrictions were lifted.

### E1. Requested units: the environment and single-shop limits are gone

Before: `allowUnits(shop)` was true only in `test` or `staging` and only for
the shop named in `REQUESTED_UNITS_SHOP`. Now (`server.js:288`): true for
every shop when `REQUESTED_UNITS=1`, or for the named shop, in any
environment.

Safe for any production shop: **yes, with one low-risk note.**

- The value is validated at `server.js:1415`: only on version 2 requests,
  integer, 1 to 10, otherwise 400. The table has the same `CHECK`
  (`db.js:155`). It reserves nothing, changes no price or stock, and is only
  shown in the merchant's demand list.
- The route keeps its app-proxy signature check, the per-shop rate limit of
  60 a minute, the mail check and the plan gate.
- Note: there is no per-shop switch on the server. The merchant's control is
  the theme block setting, which only decides whether the field is shown. A
  shopper who posts `requestedUnits` by hand to a store whose block hides
  the field is accepted. The effect is bounded: one signup per address and
  variant, at most 10 units each, so the demand figure of a store that never
  asked for the field can be inflated by up to 10 times its real signups.
  Nothing is sold or held because of it.
- Fix, if the owner wants the figure to be trustworthy per shop: store the
  merchant's choice (for example a `requested_units` column in
  `workspace_settings`, set from the dashboard), and change
  `server.js:288` to
  `Boolean(shop) && (env.REQUESTED_UNITS === "1" || env.REQUESTED_UNITS_SHOP === shop) && unitsOn(d, shop)`.
  Until then, `docs/flags.md` should not describe the block setting as a
  control over what the server accepts. This session corrected that wording.

### E2. Order tags no longer require an agreement gate to exist

Before: `orderTags` answered 404 unless a signing gate existed and the shop
had a revision. Now (`server.js:274` to `283`, `750`, `1121`): with no gate,
records bind to the fixed marker `"no-agreement-gate"`, and `paidTags`
receives a stand-in gate whose `accepted()` is always true.

Safe for any production shop: **yes. Production cannot reach the new path.**

- `signingGate` (`agreement.js:299`) returns the electronic gate when
  `ACCEPTANCE_MODE` is set, and in production otherwise throws
  `Configure approved merchant agreements` unless `SIGNUDOC_SHOPS` lists at
  least one shop. So in production `signing` is never null, `termsOf` returns
  the real revision, and behaviour is unchanged: a shop that has not accepted
  still gets 404, and a shop missing from `SIGNUDOC_SHOPS` still gets 404
  because `contract` is undefined.
- The stand-in only exists when `signing` is null, which is development,
  tests, or a staging deployment configured without any gate. Staging serves
  one QA shop and tags test orders only (`docs/flags.md`).
- The delivery rehearsal (`SIGNUDOC_MODE=delivery-test`) sets `ungated` to
  `undefined`, so order tags and launches stay off there, as before.
- Concern, documentation only: the comment at `server.js:272` says
  "Production always has a gate (signingGate throws without one)". That is
  the single fact this change depends on. Nothing tests it next to the
  change. Suggested test for `enable.test.mjs`: `build()` with
  `NODE_ENV=production`, no `ACCEPTANCE_MODE` and no `SIGNUDOC_SHOPS` must
  throw. If someone later makes the production gate optional, order tags and
  timed launches would silently run for shops that accepted nothing.
- Concern, behaviour when a gate is added later: records bound to the marker
  stop until the merchant sets them up again. That is the intended result,
  and `docs/flags.md` says so. A staging database that has run without a
  gate will therefore show order tags as off after `ACCEPTANCE_MODE=test` is
  added. Expected, not a fault.

### E3. Timed launch no longer requires an agreement gate to exist

Same mechanism (`server.js:847`, `855`, `1170`, `1581`): `termsOf` replaces
`signing && contract?.revision`.

Safe for any production shop: **yes, for the same reason as E2**, and a
second control still applies. Previewing or approving a launch in staging
and production is refused with `channel_review_required` unless the operator
recorded a review for that product in `PILOT_CHANNEL_REVIEWS`
(`campaigns.js`), and the worker checks again before publishing. So a
production merchant cannot complete a timed launch alone. That is a
product gap (the enable team reported it), not a safety problem.

- The worker call `termsOf(signing?.forShop(shop))` at `server.js:1581` runs
  after the `signing.accepted(shop)` check at `1555`, so an unaccepted shop's
  launches are still skipped.

### E4. The later shared edit, for completeness

Commit `6d33e0a` added the plan gate and the Klaviyo channel to the
storefront routes. Checked because it sits on the same lines:
`withinPlan` calls `planGate`, which returns `allowed: true` unless
`FEATURE_PLANS=1` (`features/plans/meter.js:214`). With the flag off no
storefront route is paused. No concern.

## Requests to shared helpers from the support tooling

### S1. `feature-kit.js` `sendMail`: no per-message Reply-To and no attachment

`sendMail` accepts `{ key, to, subject, text, html }` only
(`feature-kit.js:104`). A support ticket therefore carries the owner's reply
address in the body ("Reply to: ..."), and the diagnostics are inline text.
The support team has to copy the address by hand to answer.

Fix: accept an optional `replyTo` (a single validated address) in the input
schema and send it as `reply_to`, for mail whose `options.kind` is unset
(mail to the merchant or the operator, never a buyer message). It must be
part of the stored payload hash, so that a retry with a different address
returns `"changed"`. Then `features/support/index.js` can pass
`replyTo: input.contact`. Attachments are not needed: the owner must read
exactly what is sent, and inline text is the simplest way to guarantee that.

### S2. `docs/flags.md` section 1, `REQUESTED_UNITS` row

This file is in this session's area and was corrected: see E1.
