# Task list and the production-capable flags: verification

Covers `features/tasklist/` (`TASK_LIST`) and the flags the enable team made
production-capable (`docs/flags.md` section 1). Written by hardening session
6 on 2026-12-26 from the enable team's hand-over notes (since folded into this file).

## 1. The reported items

| #   | Reported                                                                                            | Now                                                                                                                                                                                                                                           |
| --- | --------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Channel review gate not lifted: publishing and timed launch need an operator review                 | Lifted for the timed launch when `FEATURE_CHANNELS` is on: the merchant's channel check replaces the review and is made again at the start (`docs/flags.md` section 1, `channels.md` step 10). Unchanged for an immediate publication, and for the timed launch with `FEATURE_CHANNELS` off. Tester step T7 confirms that refusal is clean                                                      |
| 2   | `LAUNCH_SCHEDULER` and `ORDER_TAGS` were never blocked in production under `ACCEPTANCE_MODE=live`   | Confirmed by reading `server.js`. The change only affects a deployment with no gate, which production cannot be. Reviewed by hardening session 6: safe, and `enable.test.mjs` now pins that production cannot start without a gate                                                                       |
| 3   | No default was changed                                                                              | Confirmed. Every flag is off unless set to exactly `1`. The app was started with all flags unset and with all set (`builds.md` section 5)                                                                                                     |
| 4   | Requested units has no per-shop switch on the server                                                | Closed since. The server now has a per-shop switch, set by the owner in the dashboard (`docs/flags.md` section 1)                                                                                                                                  |
| 5   | Order export, waitlist export and demand planner not driven in a production configuration           | Unchanged. `enable.test.mjs` is outside this session's files. Tester steps T3 and T4                                                                                                                                                          |
| 6   | Inbound planning, dashboard tools, batch drafts, history and targeting tested for reachability only | Unchanged, same reason. Tester step T5                                                                                                                                                                                                        |
| 7   | "Show me" scrolls to a dashboard section; it cannot open one product or filter the catalog          | Unchanged. The shell exposes no hook for it, and `admin.html` is a shared file. Request: a `window.psShow(kind, id)` function in the shell that selects a product in the catalog list. Until then the button moves focus to the right section |
| 8   | The mail-history and order-report tasks have no button                                              | Closed. Both now have "Show me" when their section (`#mailCenter`, `#ps-orders`) is on the page and not hidden for this staff member. A collapsed report is opened first. No button is drawn for a section the shell hides, for any task      |
| 9   | Task list language follows the setup language, the rest of the shell is English                     | Unchanged. The admin shell is a shared file                                                                                                                                                                                                   |
| 10  | French and Spanish strings not reviewed by a native speaker                                         | Unchanged. Tester step T2                                                                                                                                                                                                                     |
| 11  | Nothing verified on a real store                                                                    | Part 2                                                                                                                                                                                                                                        |
| 12  | Minified theme assets were not rebuilt                                                              | Closed. Rebuilt from source: byte-identical to the committed files (`builds.md` section 4). The one-line change the team made to `preorder.liquid` validates with the rest of the block (`builds.md` section 3)                               |

## 2. Tester steps on a development store

Staging service, flags from `docs/flags.md` section 6 except
`MERCHANT_ACCESS`. Open the app as the store owner.

- **T1. Task list.** With `TASK_LIST=1` the list is the first card. On a
  healthy store it says "Nothing needs attention right now." and has no rows. Then cause each of these and
  reload: let the plan lapse (or use a store without one) for "plan"; never
  sync for "sync"; give an offer a ship date in the past for "ship date";
  leave a draft unpublished for "drafts". Expected: at most five rows, most
  urgent first, each with an urgency word, not colour alone. "Show me" moves
  the page and keyboard focus to the section named. As staff without product
  access, tasks that need it are absent.
- **T2. Languages.** With `DASHBOARD_TOOLS=1`, set the setup language to
  French, then Spanish. The list changes language. A native speaker reads
  every row once.
- **T3. Exports.** With `ENABLE_ORDER_EXPORTS=1` and at least one preorder
  order and one signup: download the order CSV and the waitlist CSV as the
  owner. Both open in a spreadsheet, the columns match the screen, and no
  formula runs from a product title that starts with `=`. As staff without
  order access the downloads are not offered.
- **T4. Demand planner.** With `ENABLE_DEMAND_PLANNER=1` the order report
  shows the planner, and its numbers match the orders placed in T3.
- **T5. One full operation per tool.** With `CAMPAIGN_TOOLS=1`: upload a
  two-row batch file, see two drafts, restore an earlier version from
  history, duplicate a draft, set draft targeting. With `INBOUND_PLANNING=1`:
  add an expected delivery, receive it, export. With `DASHBOARD_TOOLS=1`:
  move a card, reload, the layout is kept. With `INVENTORY_RULES=1`: add a
  low-stock rule and see it apply.
- **T6. Order tags.** With `ORDER_TAGS=1`, `write_orders` granted and
  `orders/paid` subscribed: turn tagging on, place a **test** order for a
  preorder (staging tags test orders only). The tag appears on the order in
  Shopify within a minute. Turn it off: the next order is not tagged.
- **T7. Timed launch stays closed without the channels feature.** With
  `LAUNCH_SCHEDULER=1`, `FEATURE_CHANNELS` unset and no entry
  for the product in `PILOT_CHANNEL_REVIEWS`: open the scheduler, try to
  preview a launch. Expected: a clear refusal that a channel review is
  needed, nothing scheduled, nothing published. Then unset the flag.
- **T8. Requested units.** With `REQUESTED_UNITS=1` and the block setting
  "Ask how many units shoppers want" on: sign up asking for 3 units. The
  demand list shows 3. Turn the block setting off: the field disappears from
  the storefront. (A hand-made request is still accepted by the server; see
  item 4.)
- **T9. Off means off.** Unset each flag in turn and redeploy: its tool is
  gone from the dashboard and its action answers 404.

## 3. Owner decisions

- **Channel reviews (item 1).** Until `PILOT_CHANNEL_REVIEWS` is replaced by
  a check a merchant can complete, a production shop cannot publish its
  first preorder for a product without the operator. This is the largest
  remaining gap to self-serve use and belongs to the channels workstream.
- **Defaults (item 3).** Finish-plan 4.1 says "make them default on". The
  flags are still opt-in. Setting them in the production environment
  (`docs/flags.md` section 6) has the same effect and can be undone without
  a code change.
- **Requested units (item 4).** Closed: the per-shop switch exists. A shop
  that showed the field loses it until its owner ticks the switch
  (`docs/owner-tasks.md` section 13).
