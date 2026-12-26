# Open items reported by team account-ext

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Not run inside Shopify. There was no `shopify app dev`, no bundle build by the Shopify CLI and no real order status page.
- I could not read the current Shopify web docs for customer account extensions: the configuration page I fetched only showed a checkout example and the session-token page returned 404. The target name, the API fields used (order, lines, sessionToken.get, i18n, authenticationState, requireLogin) and the s-* components come from the installed @shopify/ui-extensions 2026.10 type definitions. The `[extensions.capabilities] network_access = true` shape is taken from the checkout example and is unverified for customer account extensions, as is the exact Partner Dashboard wording for the network access request.
- The app URL is a hand-edited constant in src/config.js. I do not know whether the Shopify CLI can inject it at build time, so I did not rely on that.
- No end-to-end test against the real backend, which another team is building. The reason codes and the HTTP status conventions are my assumptions (listed in sharedEdits).
- Buyers who open the page from an email link without signing in: I assumed the session token carries no customer `sub` and the backend answers 401/403. The sign-in prompt then appears only if a line on the page reports a selling plan (`merchandise.sellingPlan`). If Shopify does not populate that field on the order status page, those buyers see nothing until they sign in. The same hint decides whether a load failure shows a retry message or stays hidden.
- Every order status view makes one status request, including orders with no preorder. I did not pre-filter on the client because I could not confirm the selling-plan field is reliable.
- The French and Spanish copy is mine and has not been reviewed by a native speaker or by the team that owns final cancellation copy.
- The view (OrderStatusBlock.jsx) has no committed render test, since the repo has no JSX transform in its test setup; only the one-off jsdom render mentioned in the summary. No accessibility test was run, because the s-* components only exist inside Shopify's host.
- Only the block target is registered. A static target that needs no placement in the editor (for example customer-account.order-status.unfulfilled-items.render-after) was not added, to avoid double rendering; consider it if review requires the action to be visible without merchant placement.
