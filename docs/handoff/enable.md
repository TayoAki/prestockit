# Open items reported by team enable

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Channel review gate not lifted. In production, publishing an offer and scheduling a timed launch fail with channel_review_required unless the operator has recorded a review for that product in PILOT_CHANNEL_REVIEWS. This is a deliberate buyer-safety control in campaigns.js, outside the files I was allowed to edit, so row 9's timed launch is not self-serve for a production shop yet. The launch tests here cover reach, cancel and worker behaviour, not a full schedule-and-publish in production.
- The brief expected LAUNCH_SCHEDULER and ORDER_TAGS to be blocked by the SignuDoc gate in production. They were not: under ACCEPTANCE_MODE=live they already worked for any shop. What I changed is the no-gate case, which production cannot reach today because the server refuses to start in production without a gate.
- Finish-plan 4.1 says "make them default on". The brief says not to change defaults, so every flag is still off unless set.
- Requested units has no server-side per-shop switch. The per-shop control is the theme block setting; the server accepts the field for every shop once REQUESTED_UNITS=1.
- The order CSV export, waitlist CSV export and demand planner are not driven through the orders action in a production configuration; I relied on code reading (no restriction found), the existing reports tests, and the dashboard switch test.
- INBOUND_PLANNING, DASHBOARD_TOOLS, batch drafts, draft history and draft targeting are tested in production only for reachability (flag on reaches the tool's validation, flag off is 404), not for a full successful operation.
- Task list: the "Show me" buttons scroll to and focus existing dashboard elements by id (billing, sync, alertPanel, list); they do not open the specific product or filter the catalog, because the shell exposes no hook for that.
- Task list: the mail-history and order-report tasks have no button.
- Task list language follows the setup-tools language saved by DASHBOARD_TOOLS, then the page or browser language; the rest of the admin shell is English only.
- French and Spanish task-list strings were written by me and have not had native review.
- Nothing was verified on a real store or deployment; all checks are local tests with Shopify, the Partner API and mail replaced by stand-ins.
- Minified theme assets were not rebuilt, as instructed.
