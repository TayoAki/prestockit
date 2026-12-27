# PreStockIt

## Closed beta

Shopify staging version 35 is restricted to ThemeLizard. [Current verification](docs/verification/beta-ticket-review.md) separates the five checks finished within their approved scope from the two live tests awaiting access. Use the [local ticket board](tools/release-board.md) to record evidence, dependencies and follow-ups. No board action opens merchant access.

## Combined staging release

The release branch combines the staging safety fixes with the parallel feature changes. [Release verification](docs/verification/combined-staging.md) records the tests for this candidate. The older release records describe their own builds. Keep merchant access closed.

## Development-store status

The [MVP decision](docs/verification/mvp-decision.md) describes the target merchant and launch criteria. The [version 32 feature inventory](docs/verification/blue-activation.md) records earlier test boundaries. Keep merchant access, paid billing, deposits and checkout validation rules off. Treat market filters and inventory caps as advisory for preorders.

Shopify preorder management and restock notifications. Public source snapshot for review and development. Use Node 24 and npm ci. Supply all credentials outside Git. The Shopify extension sources and standalone SDK are separate from the Railway server. Local operating materials, private QA documents and evidence are excluded. The restricted delivery rehearsal requires its original private fixture.

The public source uses support and local client placeholders. The Docker build requires PUBLIC_SUPPORT_EMAIL and APPROVED_QA_CLIENT as non-secret build arguments to restore the approved identifiers. Do not enable merchant access by deploying a staging image to production. The production image has its own closed entry point. Never run a worker against a copied live database.

New features are added as one directory under `features/` and are discovered at startup. The contract, shared helpers and rules are in `features/README.md`. `shopify.app.example.toml` is a template of the Shopify app configuration the code expects. It is not the live configuration.

## Cancellation and payment safeguards

See [test evidence](TESTING.md), [remaining release work](TASKS.md), and [agreement rollover](docs/verification/cancellation-rollover.md). Use the lockfile and Node 24. The reviewed branch is separate from the earlier local pilot. Use restricted staging and synthetic test payments. Both emailed cancellation paths were verified on version 28 using the development store. Keep merchant access closed pending the remaining store checks and approval.
