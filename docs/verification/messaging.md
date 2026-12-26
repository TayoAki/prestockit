# Messaging: what still needs a real account or the owner

Area: `features/sender/`, `features/html-templates/`. Flags: `FEATURE_SENDER`, `FEATURE_HTML_TEMPLATES`.
[Resend delivered a French HTML preview](blue-activation.md) using the approved default sender. Merchant-specific domain administration and independent sanitizer review remain open.

## Owner actions

1. **A Resend key that may manage domains.** `RESEND_DOMAINS_KEY` (or `RESEND_API_KEY`) must be a full-access key: a sending-only key answers 401 `restricted_api_key`, which the panel reports as a key problem.
2. **Independent security review of `sanitize.js`.** It is hand-written (no dependency could be added). The test matrix in `html-templates.test.mjs` covers script, remote content and hidden-link attempts, but it is not a substitute for a review.
3. **Help article and merchant-terms text** for both features, and a decision on plan gating.

## Tester steps with a real Resend account and a domain you control

1. **Verification gates the sender.** Save a sending domain and reply-to.
   - Before any DNS record exists: send a test. It must leave from the global sender with the merchant's reply-to.
   - Add only Resend's SPF and DKIM records: still the global sender (the shop's ownership TXT record is missing).
   - Add only the ownership record on a second domain: still the global sender.
   - Add all records, press "Check DNS records again": the test now leaves from the merchant's address. Check SPF, DKIM and DMARC alignment in the received headers.
2. **Record names.** Compare the DNS table in the panel with the Resend dashboard for the same domain. Resend returns record names relative to the registered domain (`send`, `resend._domainkey`); the panel shows them as returned. Confirm a merchant who registers a subdomain (for example `mail.shop.example`) can tell where each record goes, and note what Resend returns for a domain created after August 2026 (CNAME records instead of MX/TXT are possible; the panel does not assume a type).
3. **Status values.** Note the `status` Resend returns at each stage and compare with the documented list: `not_started`, `pending`, `verified`, `partially_verified`, `partially_failed`, `failed`, `temporary_failure`. Only `verified`, or `partially_verified` with every SPF and DKIM record verified, switches the sender.
4. **A domain that breaks later.** Remove the DKIM record after verification. Within about an hour of Resend noticing, new mail must leave from the global sender again. A message first attempted while the domain was verified keeps the merchant From on retry; Resend then refuses it (403 `validation_error`, "domain is not verified") and it is marked failed, not resent from the global sender. Decide whether that is acceptable.
5. **A name another team registered.** Save a domain that is already in another Resend team: the panel must say the domain is unavailable (Resend answers 403 `validation_error`, "has been registered already"), and nothing of that domain is adopted or deleted.
6. **Delivery callbacks.** With `FEATURE_SENDER=1`, send a restock alert from a merchant domain to an address that bounces: the mail log must show the bounce (the webhook sender check accepts verified merchant addresses).
7. **Built-in paths end to end with `FEATURE_SENDER=1`:** a restock alert, a delay notice and a digest, each from the merchant address, each retried once (block the provider briefly) with the same From.
8. **HTML templates in real clients.** Publish a restock template and a delay template. Send to Gmail, Outlook (desktop and web) and Apple Mail.
   - The unsubscribe or manage link is visible and works in each.
   - Images load only from the shop's own Shopify files.
   - Try white text on a white background around the unsubscribe link: this is **not** detected (see below). Confirm the plain-text part still carries the link.
9. **Panels in the embedded admin**, in English, French and Spanish.

## Known limits

- Text hidden by colour (the same colour as its background) is not detected. The plain-text part always keeps the required notices.
- Only inline styles are supported; style blocks and class attributes are removed.
- DMARC is advised in the panel (a `p=none` record) but never checked.
- The reply-to address is not confirmed by a verification message. In production the test mail goes to the saved reply-to; elsewhere only to `QA_INBOX`.
- The merchant's domain and reply-to address are stored unsealed, as merchant business settings.
- The "confirmation" template kind is rendered with sample data only: no order-confirmation mail exists on this branch.
