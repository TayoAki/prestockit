# Open items reported by team messaging

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- HTML templates are not used for real mail yet: the hook into applyMailDesign is a shared edit I was not allowed to make (see sharedEdits).
- The confirmation mail does not exist on this branch. The confirmation template kind is built and tested with sample data only, against a context shape I defined.
- Delivery callbacks (delivered, bounced, complained) are not recorded for mail sent from a merchant address until the webhook sender check in mail.js is widened.
- If a verified domain later breaks, new mail falls back to the global sender, but a message first attempted while it was verified keeps the merchant From on retry. Resend will refuse it and it is marked failed, not resent from the global sender.
- Resend API details I could not confirm from the docs and did not test live: the full list of domain status values (only `verified` switches the sender; `failed` and `temporary_failure` are from memory), whether record names are relative to the registered domain or its root (shown as Resend returns them), and the exact meaning of the 403 on creating an existing domain (treated as 'registered under another account').
- DMARC is not checked or advised; only Resend's SPF/DKIM records and the ownership record are.
- The reply-to address is not confirmed by a verification message. In production the test mail goes to the saved reply-to address; outside production only to QA_INBOX.
- The merchant's domain and reply-to address are stored unsealed. I treated them as merchant business settings, not buyer data.
- The built-in restock and delay paths were not exercised end to end with FEATURE_SENDER on. Coverage is the resolver, sendMail retry stability, and the unchanged full suite with the flag off.
- tick and expire are tested by calling the hooks directly, not through the worker's work().
- The sanitiser is hand-written because no dependency could be added; it has not had an independent security review.
- Sanitiser limits: only inline styles are supported (style blocks and class attributes are removed). Text hidden by colour (for example white on white) is not detected; the plain-text part always keeps the required notices.
- The admin shell exposes no language setting, so both panels pick their language from data.language, then the document lang, then the browser language. Check this in the real shell.
- Neither feature is plan-gated.
- No help article or merchant-terms text was added for either feature.
