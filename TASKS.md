# Remaining release checks

- Complete Shopify's security-key check and verify network access. Release staging version 28, then check effective permissions on ThemeLizard and 13 webhook bindings. Preserve the IP allowlist.
- Place only the two approved development checkouts, one fully prepaid preorder and one mixed basket. Check test confirmation delivery, buyer cancellation, successful transactions, mixed line preservation, no duplicate refund on retry and cleanup. Leave existing orders unchanged.
- Verify the storefront changes on the unpublished test theme. Keep outstanding device, account block placement, provider, deposit, billing and App Store checks explicit in the [verification plan](docs/verification.md).
- Confirm continuing refund authority and revision cutoffs before rolling over any binding merchant terms. Keep merchant access closed.
