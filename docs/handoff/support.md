# Open items reported by team support

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- First recovered sale is not detected automatically. The app has no order-to-alert match yet (row 93). The milestone kind, storage, panel row and review trigger exist, but it is only recorded when another feature calls recordMilestone.
- First preorder order is found by an hourly Shopify poll, not an orders webhook, so detection can lag by up to an hour. The recorded time is the order's own createdAt. A shop installed more than 60 days before tracking starts is recorded as not exact.
- The review prompt was not exercised against real App Bridge. The API shape and result codes come from the current shopify.dev reviews page; tests use a fake shopify.reviews.request.
- The prompt fires on the second or later dashboard render in a visit (after the merchant completes something that redraws). That is my reading of Shopify's 'end of a successful workflow' guidance, not a hook tied to one specific workflow.
- No operator view of time-to-first-success. There is a summary(d) export and one structured log line per milestone; nothing displays medians.
- Tickets are plain-text email with diagnostics and configuration inline, not file attachments, and without a Reply-To header, because the shared mail helper supports neither. The owner's reply address is in the body.
- The Developer diagnostics report is attached only when the dashboard offers that panel (owner, DASHBOARD_TOOLS on). The support panel opens it briefly to read its JSON; that path is not covered by a test against the real diagnostics panel. Server-side codes are always attached.
- Wrong proxy path is detected only from the existing placement check's 'disconnected' outcome. I found no Admin API field exposing a merchant-customised proxy subpath, so the repair names the default /apps/stock-options and relies on Check again.
- Ticket resolution is not tracked, since replies happen by email. 'Open problem' for the review rule means a blocking self-repair finding or any ticket in the last 14 days.
- The buyer-data guard on ticket messages blocks email addresses only. Names and order numbers rely on the on-screen instruction and the owner's review of the text.
- No competitor prices ship. I could not fetch STOQ's listing (404), so the comparison needs SWITCH_COMPETITOR_PLANS or the merchant's own bill.
- The switch checklist points to the existing Migration tools for the waitlist CSV; it does not import anything (row 94 belongs to RPT).
- Sources are STOQ plus two generic categories. No other app is named and nothing reads another app's data.
- Chat is a script-loader hook only. No provider is integrated and none was tested.
- Nothing was verified in a real store or browser; panels were tested in JSDOM only. No theme extension change was needed or made.
