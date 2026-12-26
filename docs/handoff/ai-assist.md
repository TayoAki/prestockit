# Open items reported by team ai-assist

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Not verified against the live Anthropic API. The request shape follows the claude-api skill reference, but no real request was sent, so model access, the fallback beta header and real latency and copy quality are unconfirmed.
- Confirmed wording is not applied automatically. Storefront notes, button labels and block settings live in theme editor settings the app cannot write, so the panel gives copy buttons. The offer name and ship date are also copy-only, because an offer draft needs a chosen variant.
- The 'save as email template draft' button calls the existing mailTemplate action from the panel (load, then save as draft; publishing stays in the existing editor). That path is not covered by an automated test; it also needs MAIL_TEMPLATES=1 and the store owner.
- 'The shop's languages' are chosen by the merchant with checkboxes, not read from Shopify. Reading published locales would need the read_locales scope.
- The model call runs inside the per-shop admin lock, so that shop's other admin actions wait for up to the 25 s timeout while a draft is generated. Fixing it needs a registry change (an action that can release the lock) or a background job with polling.
- The rule that storefront notes must not state dates, prices or stock is enforced by the prompt only. Code enforces length, no markup, no links and no control characters.
- The buyer-data guard on the description is an email-address pattern only; phone numbers and names are not detected. The panel tells merchants not to include customer details.
- Length limits cannot be expressed in the structured-output JSON schema, so the model is told lower limits (140/110/40) and an over-length reply is discarded with no automatic repair retry. How often that happens with real output is unmeasured.
- There is no plan gating: any shop with the flag on and a staff member who can edit may use it, within the rate limits.
- Effort defaults to low for speed; the skill recommends starting at medium for this model and testing. Copy quality at low effort across the three languages has not been evaluated.
- The panel was tested in JSDOM against the real actions, not inside the real admin shell page or a browser.
