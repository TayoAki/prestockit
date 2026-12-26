# Open items reported by team fulfillment

Reported by the team that built this area, before integration. Some may since have been closed; check the code.

- Nothing was run against a real Shopify store. Mutation and field shapes follow the public Admin GraphQL docs (fulfillmentOrderHold, ReleaseHold, Split, Reschedule, FulfillmentHold, FulfillmentOrderAction) and were exercised only against an in-memory fake.
- fulfillmentOrderOpen was not checked against its doc page. Its argument and payload shape, and the assumption that it is the right release call for a scheduled fulfillment order, come from the FulfillmentOrderAction enum (MARK_AS_OPEN) and memory.
- Unverified API details: the status a fulfillment order returns to after a hold is released (the code handles OPEN and SCHEDULED); the Location.fulfillmentService.type field and its MANUAL / THIRD_PARTY values; whether userErrors always carries message on every payload type.
- Unknown whether Shopify lets a still-scheduled fulfillment order be held. If not, hold is refused with reason "scheduled" and "hold until release" for those items means leaving them scheduled or rescheduling.
- Shopify may merge fulfillment orders when one is rescheduled or opened. Verification matches by order line ID to tolerate that, but real merge behaviour is untested.
- Orders with more than 8 fulfillment orders, or more than 20 lines in one, are refused as too_large rather than paginated.
- The whole-batch flow depends on the built-in batch worksheet, which only lists paid, scheduled units. Held or open orders appear under "outside batches" and are selected individually.
- A job advances only while a staff member's browser drives it, because writes use the staff token. The worker only settles unconfirmed writes by reading. An interrupted job shows a Continue button on the next load.
- The delay-email trigger was not tested end to end; it depends on Shopify delivering fulfillment_orders/rescheduled after the mutation.
- The panel was tested in JSDOM only, not in the embedded admin in a browser. It picks English, French or Spanish from navigator.language because the admin shell has no locale setting.
- Row 34 is limited to the four fulfilment actions; no cancel, refund or mark-as-fulfilled from the app.
