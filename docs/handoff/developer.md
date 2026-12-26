# Open items reported by team developer

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Shopify Admin API shapes for metafields are written from memory for version 2026-10 and tested only against an in-memory fake: metafieldDefinitions(ownerType, namespace), metafieldDefinitionCreate with access {admin: MERCHANT_READ, storefront: PUBLIC_READ}, metafieldDefinitionDelete(id, deleteAllAssociatedMetafields), metafieldsSet, metafieldsDelete, and metafield(namespace: "$app:prestockit") resolving the $app prefix in queries. All need one dev-store run.
- The Liquid and Storefront API examples in docs/metafields.md (product.metafields['app--APP_ID--prestockit']) are my understanding of how an app-reserved namespace is addressed; not verified.
- Metafields go stale if the whole-app flag is turned off, or while a shop has not accepted the current terms, because tick does not run then. Cleanup only happens when the owner switches the shop off in the panel while the flag is on. Documented, not solved.
- Metafields value writes are confirmed by a separate read after each batch; definition creation is confirmed by the read on the following pass, so first values appear on the second pass after enabling.
- Advanced theme mode is tested in JSDOM against the real block markup and built stock.js only. Not checked in a real browser or the theme editor: the :has() based Unstyled rules, the CSS specificity against the merchant's button rules, and whether a body-target embed accepts a 'paragraph' setting and 't:' schema keys alongside blocks with inline labels.
- The developer embed derives signup and message events by observing the block's DOM (stock.js could not be edited within its size limit). A future change to the block's markup ([data-receipt], [role=status], data-mounted, the public state/update/submit/withdraw members) would need the embed updated.
- Developer mode covers the Preorder block fully. The badge, collection card and featured blocks get custom properties and an active attribute or event only. The cart review block (prestockit-cart) gets nothing.
- Public API: no webhooks or push; clients poll. The optional requestedUnits signup field is not exposed. Product IDs in the path are decimal only, not GIDs.
- Public API agreement and permitted-shop gates are tested by mounting the feature's router with a stubbed context, not through the full staging configuration.
- The panels pick en/fr/es from navigator.language because the admin shell has no language setting. Not checked inside the embedded Shopify admin.
- Full suite was run once only; the two extra failures under load were confirmed passing only by rerunning their two files, not by a second full run.
