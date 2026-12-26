# Support, review prompt and switch guide: verification

Covers `features/support/` (`FEATURE_SUPPORT`), `features/milestones/`
(`FEATURE_MILESTONES`) and `features/switch/` (`FEATURE_SWITCH`). Written by
hardening session 6 on 2026-12-26 from the support team's hand-over notes.

Part 1 says what happened to each reported item. Part 2 is what a tester
must do on a real store. Part 3 is what only the owner can decide.

## 1. The reported items

| #   | Reported                                                         | Now                                                                                                                                                                                                                                                                                                                                                    |
| --- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | First recovered sale is not detected automatically               | Closed by integration. `features/attribution/index.js:147` emits `sale.recovered`, and `features/milestones/index.js` records it. It needs `FEATURE_ATTRIBUTION=1`; without it the goal is hidden, not shown as open. Tester step T7                                                                                                                   |
| 2   | First preorder order is found by an hourly poll                  | Unchanged, by design. No webhook topic is needed. Up to one hour late; the recorded time is the order's own. A shop installed more than 60 days before tracking starts is recorded as not exact. Tester step T6                                                                                                                                        |
| 3   | Review prompt not exercised against real App Bridge              | API checked against the current reviews page (below): correct. Still needs a real admin. Tester steps T8 to T10                                                                                                                                                                                                                                        |
| 4   | Prompt fires on the second dashboard render in a visit           | Unchanged. It matches Shopify's guidance (below). Owner decision O1                                                                                                                                                                                                                                                                                    |
| 5   | No operator view of time to first success                        | Unchanged. `summary(d)` and one log line per milestone exist. Command in part 3, O2                                                                                                                                                                                                                                                                    |
| 6   | Tickets are plain text, no attachment, no Reply-To               | Partly closed: the shared mail helper now accepts `replyTo`, but the ticket does not pass it yet (`open-shared-edits.md`, S6-S1). Plain inline text is kept on purpose, because the owner must read exactly what is sent                                                                                                                                                     |
| 7   | Reading the Developer diagnostics report was not tested for real | Closed. `support.test.mjs` now loads the real `diagnostics-admin.html` beside the support panel and proves the report it produces passes the server's strict schema. A browser check remains: T3                                                                                                                                                       |
| 8   | Wrong proxy path is detected only as "disconnected"              | Unchanged. No Admin API field exposes a customised proxy subpath. Tester step T4                                                                                                                                                                                                                                                                       |
| 9   | Ticket resolution is not tracked                                 | Unchanged. "Open problem" stays: a blocking repair finding, or any ticket in the last 14 days, whatever its state. Owner decision O3                                                                                                                                                                                                                   |
| 10  | The buyer-data guard blocks email addresses only                 | Closed as far as text can be screened. A message is now refused for a phone number, an order number, or anything shaped like a password, token or API key, and the finished email is checked for the value of every configured credential. A buyer's **name** cannot be detected; the on-screen instruction and the owner's reading remain the control |
| 11  | No competitor prices ship                                        | Unchanged. Owner task O4                                                                                                                                                                                                                                                                                                                               |
| 12  | The switch checklist imports nothing                             | Unchanged, by design. It points to the import tools (`FEATURE_WAITLIST_IMPORT`, Migration tools)                                                                                                                                                                                                                                                       |
| 13  | Sources are STOQ plus two generic categories                     | Unchanged, by design. Nothing reads another app's data                                                                                                                                                                                                                                                                                                 |
| 14  | Chat is a script loader only                                     | Unchanged. Leave `SUPPORT_CHAT_SCRIPT_URL` unset until a provider is chosen. Owner decision O5                                                                                                                                                                                                                                                         |
| 15  | Nothing verified in a real store or browser                      | Part 2                                                                                                                                                                                                                                                                                                                                                 |

### What was added in this session

- `features/support/index.js`: `screen()` refuses buyer details and
  credentials in the owner's message; `carriesSecret()` checks the whole
  email; the consent digest now covers recipient, subject and text.
- `features/support/panel.html`: the preview shows the subject line.
- `features/support/copy.js`: the refusal wording in three languages. The
  French and Spanish sentences were written here and need a native read.
- `features/tasklist/panel.html`: see `tasklist.md`.
- Tests: 4 new in `support.test.mjs`, 3 new in `milestones.test.mjs`.

### The four rules, and where each is enforced and tested

| Rule                                                    | Enforced in                                                                                                                                                                    | Test                                                                                                                                                                                                |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A ticket never includes buyer data or secrets           | `diagnostics.js` returns only allowlisted codes, counts, dates and variant IDs. The browser report is validated field by field. `screen()` and `carriesSecret()` in `index.js` | "the owner reviews the exact ticket text", "a message with buyer details or anything shaped like a credential is refused", "no configured credential and no stored buyer record can reach a ticket" |
| The owner sees exactly what will be sent before sending | `supportPreview` returns address, subject and text. `supportSend` rebuilds all three and refuses with `changed` unless their hash equals the one the owner consented to        | "consent covers the recipient and subject, and the mail is exactly what was shown", "a ticket is mailed once with the reviewed text"                                                                |
| No review request to a merchant with an open problem    | `blocked()` in `milestones/index.js`, checked again on the server at the moment of asking                                                                                      | "the review ask is recorded before the prompt and never repeated", "an open problem or a missing success always wins"                                                                               |
| Never more often than Shopify allows                    | `decide()` in `milestones/review.js`. The ask is stored before the prompt opens. An unreported outcome counts as shown                                                         | "no sequence of outcomes can ask more often than Shopify allows"                                                                                                                                    |
| No incentive, ever                                      | There is no review wording of ours at all. The only request is `shopify.reviews.request()` with no arguments                                                                   | "no merchant-facing text asks for a review or offers anything for one"                                                                                                                              |

### The reviews API, checked against Shopify's documentation

Page: `shopify.dev/docs/api/app-bridge-library/apis/reviews`, read
2026-12-26.

| Point                | Documentation                                                                                                                                                                        | Code                                                                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| Call                 | `shopify.reviews.request()`, no arguments, returns a promise                                                                                                                         | `panel.html`: `await window.shopify.reviews.request()`. Matches                                                                        |
| Result               | `{ success, code, message }`                                                                                                                                                         | Reads `code` only. Matches                                                                                                             |
| Codes                | `success`, `already-open`, `already-reviewed`, `annual-limit-reached`, `cancelled`, `cooldown-period`, `merchant-ineligible`, `mobile-app`, `open-in-progress`, `recently-installed` | `resultCodes` in `review.js` is exactly this list. A test pins it                                                                      |
| Shopify's own limits | Once in any 60 days. Three times in any 365 days. Not within 24 hours of install. Not on mobile. Not if already reviewed or ineligible                                               | Ours are stricter: 90 days by default (never below 60), two a year, not within 2 days of install, never again after `already-reviewed` |
| When to ask          | At the end of a successful workflow, not when the app first opens and not in a way that interrupts a task                                                                            | Never on the first render of a visit, only after a success reached in the last 30 days                                                 |
| What not to do       | Do not tie the request to a merchant action such as a button, because rate limiting can make the app look broken                                                                     | No button. A test asserts the panel has none                                                                                           |
| Development stores   | Limits and restrictions are bypassed. Reviews from them are not published                                                                                                            | So a dev store cannot prove Shopify's limits, only ours. See T9                                                                        |

The page says nothing about incentives. The rule against them is in
Shopify's App Store requirements; the app complies by having no review
wording of its own.

## 2. Tester steps on a development store

Set on the staging service: `FEATURE_SUPPORT=1`, `FEATURE_MILESTONES=1`,
`FEATURE_SWITCH=1`, `SUPPORT_EMAIL=<the QA inbox>`, `QA_INBOX=<the same
address>`. Outside production only `QA_INBOX` receives mail, so the two must
be equal or every ticket is refused as "blocked". Redeploy. Open the app as
the **store owner** on a desktop browser.

Record pass or fail for each step.

### Support panel

- **T1. The panel appears.** "Help and repair" is on the dashboard, in the
  dashboard language. With a healthy store it says no problems were found.
- **T2. A missing block is found and fixed.** Remove the Preorder block from
  the product template of a product with a live offer. Run the storefront
  check for that product. Expected: "The preorder button is missing from a
  product page" with three steps and an "Open the theme editor" link. The
  link opens the editor on the product template with the block ready to add.
  Add it, save, return, choose "Check again". Expected: the problem moves to
  "Fixed:".
- **T3. The diagnostics report is attached.** With `DASHBOARD_TOOLS=1`, open
  "Get help from a person", write a message, choose "Review what will be sent". Expected: the
  "Developer diagnostics" panel flickers open and shut at most once, and the
  preview contains a block headed "Developer diagnostics from the dashboard"
  with status codes, not "not attached". Repeat as a staff member who is not
  the owner: the form is not offered.
- **T4. Wrong proxy path.** In the theme editor set the Preorder block's
  "App proxy path" to `/apps/wrong`. Save. Run the storefront check.
  Expected: "The block cannot reach PreStockIt (wrong app proxy path)" naming
  `/apps/stock-options`. Set it back, "Check again", fixed. If the app's
  proxy subpath was customised in the Partner Dashboard, the named path will
  be wrong: record that.
- **T5. The ticket.** Write a message of at least 10 characters. "Review
  what will be sent". Expected: a box titled "This is exactly what will be sent to
  <QA inbox>", the subject line, and the full text. Check by eye that it
  holds no product title, no buyer email, no order number and no key. The
  Send button is disabled until the consent box is ticked. Send. Expected:
  "sent" with the ticket number, and one email in the QA inbox whose subject
  and body are character for character what the box showed.
  Then try each of these messages. Each must be refused before any preview:
  one containing `jane@example.org`; one containing `+44 20 7946 0958`; one
  containing `order #10482`; one containing `password: something-secret`.
  The limit is five tickets per store in 24 hours: keep sending until one is
  refused with the "several requests today" message, and count that five
  were delivered.

### First results and the review prompt

- **T6. First preorder order.** With a published offer, place a real (not
  test) order for it. Within about an hour "First preorder order" shows
  "reached on the first day" (or the day count). Test orders must not count.
- **T7. First recovered sale.** With `FEATURE_ATTRIBUTION=1`: sign up for an
  alert, restock, receive the alert, buy through its link. Expected: "First
  sale recovered by an alert" is reached. With the flag off the row is absent.
- **T8. The prompt appears at the right moment.** The store must be installed
  for more than two days, have at least one result reached in the last 30
  days, no problem in the support panel and no ticket in the last 14 days
  (wait, or delete the T5 rows from `support_tickets`). Open the app:
  **no** prompt on first load. Complete any action that redraws the
  dashboard (save a draft). Expected: Shopify's review modal opens once. It
  is Shopify's own modal: no PreStockIt text, no offer of anything.
- **T9. It does not repeat.** Dismiss the modal. Reload, repeat the action,
  open a second tab: no second prompt. In the database
  `milestones_reviews` has one row for the shop with a `code`. Because a dev
  store bypasses Shopify's limits, this proves our limit, which is the
  stricter one.
- **T10. It is held back by a problem.** Clear the row from T9. Break the
  block as in T2. Repeat T8: no prompt. Fix it, and send a ticket (T5):
  still no prompt for 14 days.
- **T11. Mobile.** Open the app in the Shopify mobile app with the T8
  conditions met. Expected: no modal, no error, the dashboard works.
  `milestones_reviews.code` is `mobile-app`.

### Switch guide

- **T12.** Open "Switch from another app". Choose each source: the step
  list changes. Steps the app can see (block verified, offer published, test
  email sent) are ticked and marked as detected. Tick a manual step, reload:
  it is still ticked. As staff without product access the boxes are disabled.
- **T13.** With `SWITCH_PLANS` set to the real plans, enter monthly orders
  and alerts and a current bill. Expected: our cheapest fitting plan, the
  entered bill and the difference. When we would cost more it says so. With
  no `SWITCH_COMPETITOR_PLANS` and no bill entered, no competitor price is
  shown.

### All three

- **T14. Languages.** Set the setup language to French, then Spanish. Every
  string in the three panels changes. A native speaker should read the
  refusal messages in T5.
- **T15. Off means off.** Unset the three flags and redeploy: the panels are
  gone and `supportPreview`, `milestonesReviewBegin` and `switchSave` are
  refused as unknown actions.

## 3. Owner decisions and tasks

- **O1. When the prompt fires.** Now: on the first redraw after a result
  reached in the last 30 days. If a specific moment is wanted (for example
  right after the first alert batch goes out), say which.
- **O2. Time to first success.** To read the medians today, on the server:
  `summary(d)` in `features/milestones/record.js` returns, per kind, the
  number of shops, how many were measured exactly and the median hours. It
  takes the app's database wrapper (`build(env).d` in `server.js`). There is
  no command or screen for it yet; say if one is wanted. Each milestone also logs one
  JSON line: `{"event":"milestone","kind":...,"hours":...,"exact":...}`.
- **O3. What counts as an open problem.** A ticket holds the review prompt
  back for 14 days whether or not it was answered. Shorter, longer, or a way
  to mark a ticket resolved: owner's call.
- **O4. Prices.** Set `SWITCH_PLANS` to the plans in Shopify managed
  pricing. Set `SWITCH_COMPETITOR_PLANS` only from a price list the owner
  has read, with the date it was read.
- **O5. Chat.** Choose a provider or leave it off. The script would run
  inside the embedded admin page with the merchant's session in scope, so it
  needs a security review and a line in the privacy policy before
  `SUPPORT_CHAT_SCRIPT_URL` is set.
- **O6. `SUPPORT_EMAIL` in production.** In production the ticket goes to
  this address for real. Confirm who reads it.
