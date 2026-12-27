# PreStockIt contributor guide

Use [the release board](tools/release-board.md) for the closed beta. Keep real tickets and HTML snapshots local. Record cleanup, untested conditions and service-specific proof. Reopen a resolved ticket when its scope changes. Do not record private links, customer data, authentication material or raw provider payloads.

For staging, match the private extension identities before releasing. Compare the deployed runtime against the candidate before replacing a concurrent build. Record verification and cleanup in [the activation record](docs/verification/blue-activation.md). Keep the email rehearsal fixtures out of deployments.

Use Node 24 and locked dependencies. Run the complete suite with Liquid rendering and the storefront asset check in TESTING.md. Validate changed Admin API operations against 2026-10. Edit readable storefront sources and regenerate assets. Never commit private fixture files, live configuration, buyer links, credentials or payment information.

Restrict QA work to ThemeLizard, test payments and the designated QA inbox. Use an isolated runtime-only bundle when deploying to the prestockit service in staging. Check the target before a write. Keep public access and live billing disabled. Store test evidence separately from fixture coverage. Follow the agreement rollover runbook for document revisions.
