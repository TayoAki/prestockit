# Verification: channels, wholesale (B2B), POS and bundles

Flag `FEATURE_CHANNELS`. Code: `features/channels/`,
`extensions/prestockit-pos/`. What Shopify documents, with sources:
[`../channels.md`](../channels.md) and
[`../compatibility.md`](../compatibility.md).

Automated tests (`node --test features/channels/`) cover everything that
does not need Shopify. The steps below need a real store, a POS device or
the owner. They are ordered by what breaks worst if the assumption is
wrong. **Keep the flag off in production until steps 1 to 4 pass**, and do
not offer wholesale draft orders to merchants before steps 10 to 13, or the
POS hand-off link before step 14.

Prerequisites for all steps:

- a development store with the app installed from a deployment where
  `FEATURE_CHANNELS=1`, and the scopes `read_publications`,
  `read_draft_orders`, `write_draft_orders` added to the app configuration
  and approved on the store (`read_customers`, already requested, covers
  companies);
- product **A**, sold out, with a saved PreStockIt draft that is not live;
  product **B** with a live PreStockIt preorder;
- for steps 2 to 4: a store with B2B (Shopify Plus or a Plus development
  store), one company "Atelier Nord" with one location "Lyon" and a main
  contact;
- for steps 10 to 13 also: `FEATURE_CANCELLATION=1` and, for step 12,
  `FEATURE_QUANTITY_CAPS=1`; the app's `orders/create`, `orders/cancelled`
  and `orders/edited` subscriptions active; mail configured, with the QA
  inbox as the email address of the company's main contact (outside
  production no other address receives mail);
- GraphiQL (Shopify GraphiQL app or `shopify app dev` → `g`) on API version
  2026-10.

Record each result in this file under the step (date, store, "as expected"
or what differed).

## 1. POS session token: does the server accept a real one?

Why first: if a real POS token has other claims than Shopify's ID token page
lists, every POS route answers 401 and the extension is useless. The check
cannot be loosened safely without seeing a real token.

1. In `extensions/prestockit-pos/src/config.js` set `backend` to the
   deployed app URL (https, no trailing slash). Run `shopify app deploy`.
   Expected: the CLI writes a `uid = "…"` line into
   `extensions/prestockit-pos/shopify.extension.toml`. Commit that line.
2. In the Shopify admin: Point of Sale → Settings → POS apps → PreStockIt →
   add the tile "Preorders and alerts" to the smart grid.
3. On a device with the Shopify POS app (10.6.0 or later), signed in as the
   store owner, tap the tile, search for product B, tap its variant.
4. Expected: the product title, "Preorder. Ships on or after `<date>`", an
   email field, and the product link as text.
5. If instead "Your account does not have permission to use this app."
   appears: the server answered 401, or POS returned no token.
   - Sign in to POS as a staff member whose role includes the PreStockIt
     app and retry. If it works then, the first account lacked app
     permission (expected behaviour, done).
   - If it still fails, capture one token: in `src/client.js` temporarily
     show `token.split(".")[1]` in the UI, run `shopify app dev`, decode it
     with `atob`. Compare its claims with `verifySession` in
     `features/channels/pos.js`: `iss` must equal `dest + "/admin"`, `dest`
     must be `https://<shop>.myshopify.com`, `aud` must equal the app's
     client ID, `exp` and `nbf` numbers in seconds. Report the differing
     claim (names and formats only, never the token) and do not enable the
     flag.
6. If "No connection to the app" appears: open the device's browser at
   `<backend>/f/channels/pos/offer`. Expected `405`. Anything else means the
   URL in `config.js` is wrong or the flag is off.
7. Pin in as a staff member without the app permission and repeat step 3.
   Record whether it still works. Shopify says the token is "based on the
   authenticated user, not the pinned staff member", so it should.

## 2. B2B catalogs: does the check see them?

Why: the check was rewritten from the documentation (`catalogType:
COMPANY_LOCATION`, plus catalogs without a publication) and has never met a
real answer.

1. In the admin create two B2B catalogs for the location "Lyon": catalog
   "W-all" with "All products" and catalog "W-some" with specific products
   that include product A.
2. In GraphiQL run, with product A's ID:

   ```graphql
   query ($id: ID!) {
     product(id: $id) {
       resourcePublicationsV2(
         first: 100
         onlyPublished: false
         catalogType: COMPANY_LOCATION
       ) {
         nodes {
           isPublished
           publication {
             id
             catalog {
               __typename
               id
               title
             }
           }
         }
       }
     }
     catalogs(first: 50, type: COMPANY_LOCATION) {
       nodes {
         id
         title
         status
         publication {
           id
         }
       }
     }
   }
   ```

   Expected: no error; "W-some" appears under `resourcePublicationsV2` with
   `__typename: "CompanyLocationCatalog"`; both catalogs appear under
   `catalogs` with `status: "ACTIVE"`; "W-all" has `publication: null` **or**
   also appears under `resourcePublicationsV2`.

3. In the PreStockIt dashboard, panel "Channels, wholesale and bundles",
   press "Check channels" on product A. Expected: one warning "This product
   is in 2 B2B catalog(s): W-some, W-all" (order may differ).
4. If the query errors: copy the error `message` and `extensions.code`. The
   panel will then show "The app could not read this store's B2B catalogs"
   (`b2b_unknown`); that is the safe fallback, but the query in
   `b2bQuery` (`features/channels/shopify.js`) must be corrected.
5. If "W-all" is missing from the panel although it sells product A: the
   rule "an active catalog without a publication sells everything" is wrong
   for this store. Report the `catalogs` node of "W-all".
6. Repeat step 3 signed in as a staff member **without** the "Companies"
   permission. Expected: `b2b_unknown`, not a clean result.
7. On a store **without** B2B, press "Check channels" on any product.
   Expected: no B2B warning and no `b2b_unknown`. If `b2b_unknown` appears
   on every product there, report it: the query is refused on non-B2B shops
   and the worker must skip it.

## 3. B2B draft order for a plan-only product

Why: Shopify does not document whether a draft order line is accepted for a
variant whose product has `requiresSellingPlan: true`.

1. Product B (live preorder): in the panel choose "Wholesale preorders are
   taken as draft orders" and Save.
2. Search companies "Atelier", choose "Atelier Nord · Lyon", quantity 3,
   press "Create draft order".
3. Expected: "Draft order #D… created." In Shopify → Orders → Drafts the
   draft exists for Atelier Nord / Lyon with one line, quantity 3, the line
   property "Preorder: Ships on or after `<date>`", tags
   `prestockit-preorder` and `psk-…`, and the note. The draft shows **no**
   purchase option on the line.
4. If the panel says "Shopify rejected the draft order": Shopify refuses the
   line. Run the mutation in GraphiQL to read the reason:

   ```graphql
   mutation ($input: DraftOrderInput!) {
     draftOrderCreate(input: $input) {
       draftOrder {
         id
       }
       userErrors {
         field
         message
       }
     }
   }
   ```

   with `{"input":{"purchasingEntity":{"purchasingCompany":{"companyId":"…","companyContactId":"…","companyLocationId":"…"}},"lineItems":[{"variantId":"…","quantity":1}]}}`.
   Report `userErrors`. The "draft orders" mode must then be withdrawn from
   the panel for plan-only products; do not enable it for merchants.

5. Send the invoice from Shopify and pay it as the company contact.
   Expected: an order without a selling plan. Record whether Shopify allowed
   the checkout at all for a plan-only product.
6. Press "Create draft order" twice quickly, and once more after reloading
   the page while the first is "Waiting for Shopify to confirm". Expected:
   exactly one draft in Shopify.
7. Sign in as a staff member with product permissions but without "Draft
   orders" permission and repeat step 2. Expected: "The app is not allowed
   to create draft orders…" and no draft.

## 4. Does a plan-only product stay in B2B catalogs?

Why: Shopify says a plan-only product is "unpublished from all channels,
except the online store" and does not say whether B2B catalogs count.

1. Product A in catalog "W-some" (step 2). Publish its PreStockIt offer.
2. Re-run the GraphiQL query of step 2.2. Record whether "W-some" is still
   listed for the product.
3. Sign in to the storefront as the company contact and open the product.
   Record: is the product visible, can it be added to the cart, what does
   checkout say.
4. If the B2B buyer can buy it as an ordinary purchase: this is a
   `sold_without_terms` case that the check only reports when
   `requiresSellingPlan` is false. Report it; the rule in `assess.js` must
   then warn for B2B catalogs on live plan-only products too.

## 5. Handles of Shopify's own sales channels

Why: `assess.js` recognises Online Store, POS and Shop by the app handle
(`online_store`, `pos`, `shop`) or title. A wrong guess produces an extra
warning, never a missing one, but the names in the warnings should be right.

1. In GraphiQL:

   ```graphql
   query ($id: ID!) {
     product(id: $id) {
       resourcePublicationsV2(first: 50, onlyPublished: false) {
         nodes {
           isPublished
           publication {
             id
             catalog {
               __typename
               id
               title
               ... on AppCatalog {
                 apps(first: 2) {
                   nodes {
                     handle
                     title
                   }
                 }
               }
             }
           }
         }
       }
     }
   }
   ```

   for a product published to Online Store, Point of Sale and Shop.

2. Record `handle` and `title` for each. If they differ from the `known`
   table in `features/channels/assess.js`, correct the table.
3. Check on product A (not live, on Online Store only). Expected: "No
   channel, wholesale or bundle conflict was detected". If a warning names
   "Online Store", the handle and title both differ: fix as in step 2.
4. If any node has `catalog: null`, record it. Such a publication is
   reported as "Sales channel" without a name.
5. Remove the app's `read_publications` scope (or use a store where it was
   not approved) and check again. Expected: "The app cannot read this
   product's sales channels", with the "I have read these warnings" button.

## 6. Shop channel

Why: not documented.

1. Product B (live, plan-only): open Sales channels → Shop → Products (or
   the Shop app) and search for it. Record whether it is listed.
2. In Shopify lift "only show this product with these purchase options" on
   product B, wait for the next worker pass (up to six hours, or press
   "Check channels"). Expected: the critical warning "can be bought right
   now on Shop …". Record whether Shop then shows the product, and whether
   it offers the pre-order purchase option or a plain purchase.
3. Put the result into `docs/channels.md`, section "Shop".

## 7. POS extension end to end

After step 1 works.

1. Product B on the tile: enter the QA inbox address, switch on "The
   customer asked to receive this link by email", tap "Email preorder
   link". Expected: "Preorder link sent." and one email with the product
   link. Tap again with the same address. Expected: the same message and no
   second email.
2. Outside production, any other address. Expected: "This test store can
   only send to its test inbox."
3. A sold-out product without an offer and with the waitlist enabled:
   register the QA inbox. Expected: "Restock alert registered." and the
   address in the app's subscriber list.
4. Search with a word that matches more than ten products. Expected: a
   "More results" button that appends the next ten.
5. From a product's detail screen in POS: the action "Preorder link or
   restock alert" opens the same flow for that variant.
6. Confirm that at no point a line is added to the POS cart.
7. Turn the device offline and tap the tile. Expected: "No connection to
   the app."

## 8. Native bundles

1. Create a fixed bundle product with Shopify Bundles from two components.
   Press "Check channels" on the bundle's variant. Expected: "This product
   is a bundle…". On a component's variant. Expected: "This variant is a
   component of 1 bundle(s)…".
2. Try to publish a PreStockIt offer on the bundle. Expected: refused by
   the built-in publish path (`structure_conflict`).
3. Publish an offer on a component and try to buy the bundle on the
   storefront. Record what happens and put it into
   `docs/compatibility.md`, first table row, replacing "not tested".

## 9. Bundle apps (heuristic)

For each app in `bundleSignatures` (`features/channels/assess.js`) that a
merchant actually uses: install it on a development store, create one
bundle, and run on the bundle product and on a component:

```graphql
query ($id: ID!) {
  product(id: $id) {
    tags
    productType
    metafields(first: 50) {
      nodes {
        namespace
      }
    }
  }
}
```

Record which trace, if any, the app leaves. If none matches the signature,
remove the app from `bundleSignatures` or correct the pattern, and update
its row in `docs/compatibility.md`. No vendor has confirmed a signature.

## 10. Self-serve timed launch (`LAUNCH_SCHEDULER` with `FEATURE_CHANNELS`)

Why: with both flags on, the merchant's channel check replaces the operator
channel review for a scheduled start (parity row 9, `launches.js`). The
automated tests (`node --test launches.test.mjs`, tests named "row 9", and
`features/channels/launch.test.mjs`) cover the logic against stand-ins. Not
proven anywhere: that the worker's offline token reads the same channels as
the owner's session, that the three reads fit inside the two-minute start
window on a real store, and that the hold email arrives. The code adds no new
Shopify write and no new query shape: the re-check uses the three reads of
steps 2 and 5, and the email uses `shop { name contactEmail }` and the
optional `shopLocales { locale primary }` that buyer cancellation already
uses.

After steps 2 and 5 pass. Deployment: staging, `LAUNCH_SCHEDULER=1`,
`FEATURE_CHANNELS=1`, `PLACEMENT_URL` and `PLACEMENT_TOKEN` set, mail
configured with the QA inbox, and **no** `PILOT_CHANNEL_REVIEWS` entry for the
products used (leave the variable unset or `[]`). Signed in as the store
owner. Product **A** as in the prerequisites (sold out, "Continue selling
when out of stock", checkout protection on, a saved draft that is not live,
the Preorder block on the live theme), published to the Online Store only.

1. Without a check: in "Channels, wholesale and bundles" make sure product A
   shows "Not checked yet" (or wait until its last check is more than 24
   hours old). In "Timed launches" choose its draft, a start five minutes
   ahead, press "Preview start". Expected: refused with "Check this product
   in “Channels, wholesale and bundles” below, and confirm its warnings…"
   (`channels_check_required`), nothing scheduled. It must **not** say "Ask
   support to verify sales channels" (`channel_review_required`): that would
   mean the feature flag is not seen by the scheduler.
2. Press "Check channels" on product A. Expected: no warning. Preview and
   confirm the start. Expected: "Start scheduled. No selling plan created
   yet." and the launch listed as `queued`.
3. Wait for the start time. Expected within one minute after it: the launch
   is listed as `published`, the product has the PreStockIt purchase option
   in Shopify, the storefront offers the preorder, and "Last checked" of
   product A in the channels panel shows a time at the start (the re-check).
   No operator did anything. Record the time between the start and
   `published`.
4. The hold. Product **C**, prepared like A. Check channels (clean), schedule
   a start ten minutes ahead. Then, in Shopify, publish product C to a
   second sales channel (Point of Sale or Shop) and do **not** open the
   PreStockIt dashboard. Expected at the start time:
   - the launch is listed as `held` with "Held: the channel check made right
     before the start found a warning you have not confirmed. Nothing was
     published…";
   - a notice at the top of the dashboard and in "Channels, wholesale and
     bundles": "The scheduled start of … was held and nothing was published…";
   - product C has **no** purchase option in Shopify and the storefront does
     not offer a preorder;
   - one email "Scheduled preorder start held: `<title>`" in the QA inbox
     (the shop's contact email must be the QA inbox on staging; in production
     it goes to the shop's contact email in Shopify → Settings → General).
     Wait five more minutes: no second email.
5. Still on product C: the channels panel shows the new warning ("When this
   offer goes live, Shopify removes the product from: …"). Press "I have
   read these warnings", then in "Timed launches" choose the same draft
   again (it must be offered without saving a new draft), schedule a start
   five minutes ahead. Expected: `published` at the start, and the list
   shows one row for that draft, not the held one beside it.
6. Confirmed warnings carry over. Product **D**, prepared like A but already
   on Point of Sale. Check channels, confirm the warning, schedule. Change
   nothing in Shopify. Expected: `published` at the start. If it is `held`
   instead, the offline token sees other channels or B2B catalogs than the
   owner's session did (compare the warnings shown after the hold with the
   ones confirmed before). Report both lists: the check at scheduling time
   must then be made with the offline token as well.
7. Same as 6, but the check is pressed by a staff member **without** the
   "Companies" permission on a store with B2B catalogs (the panel shows "The
   app could not read this store's B2B catalogs"), confirmed, then scheduled
   by the owner. Expected: `held` at the start, because the worker can read
   the catalogs and reports them as a new warning. That is the safe outcome.
   Record it.
8. The flag is the switch. Schedule product A's next draft with both flags
   on, then unset `FEATURE_CHANNELS` and redeploy before the start.
   Expected: the launch is `skipped` with "Ask support to verify sales
   channels and checkout paths through the launch date", nothing published.
   With `FEATURE_CHANNELS` unset, "Preview start" is refused with the same
   text (tasklist step T7).
9. Remove the app's `read_publications` scope (or use a store where it was
   not approved) and repeat step 2. Expected: the check shows "The app
   cannot read this product's sales channels"; scheduling is refused until
   that warning is confirmed; after confirming, the launch publishes (the
   same unknown is reported at the start). Decide with the owner whether a
   launch may run at all without that scope; if not, report it.

Not built, by decision of scope: an **immediate** first publication still
needs the operator review in staging and production, with or without
`FEATURE_CHANNELS` (`guardOffer` in `campaigns.js`). Only the timed launch
passes the merchant's check in its place.

## 11. Wholesale preorder: who may buy (company location and catalog)

Why: the read `ChannelsLocation` (`features/channels/shopify.js`) was
written from the reference and has never met a store with B2B.
`CompanyLocation.roleAssignments` with `companyContact { id customer { id } }`,
`CompanyLocation.catalogs` with `status` and `publication { id }`, and
`resourcePublicationsV2(catalogType: COMPANY_LOCATION)` on the product are
each unverified.

1. In GraphiQL run the query text of `locationQuery` with the ID of
   location "Lyon" and product B's variant ID. Expected: no error;
   `roleAssignments.nodes` lists the main contact; `catalogs.nodes` lists
   "W-all" and "W-some" with `status: "ACTIVE"`; "W-some" has a
   `publication.id` that also appears under the product's
   `resourcePublicationsV2.nodes` with `isPublished: true`. If a field
   errors, copy the error and correct `locationQuery`.
2. Remove product B from "W-some" and unassign "W-all" from "Lyon". In the
   panel create a draft for "Atelier Nord · Lyon". Expected: "This company
   location has no active catalog that includes this product…" and no draft
   in Shopify.
3. Put product B back into "W-some". Expected: the draft is created.
4. Create a location "Nantes" with **no** catalog at all and try a draft
   for it. Expected by the app's rule: refused, same message. Then, signed
   in as a contact of "Nantes" on the storefront, record whether Shopify
   lets that buyer see and order ordinary products. If it does, the rule
   "no catalog is not a yes" is stricter than Shopify, and
   `eligibility()` in `wholesale.js` should allow a location without any
   catalog. Report it.
5. Give "Lyon" a second contact with the role "Ordering only" and remove the
   main contact's role at "Lyon" (keep it main contact of the company).
   Create a draft. Expected: the draft in Shopify names the second contact
   as the customer. If Shopify rejects the draft, report `userErrors`.

## 12. Wholesale preorder: draft, completion, confirmation, buyer cancellation

1. Create a draft for 3 units of product B (step 3.2). Expected in the
   panel, section "Wholesale preorders": one row with the marker
   "Wholesale", "#D… · Atelier Nord · Lyon · product · Quantity: 3 · Ships
   on or after `<date>` · Draft order, not completed by the buyer yet", and
   the same totals, marked "Wholesale", after the order figures at the top
   of the dashboard.
2. In Shopify change the draft's line quantity to 5. Within ten minutes the
   row shows 5.
3. Send the invoice and pay it as the company contact with a test payment.
   Expected within about a minute (after `orders/create`; without the
   webhook within ten minutes): the row says "Order placed", and the QA
   inbox receives "Your preorder is confirmed · #…" with "5 × product ·
   expected to ship `<date>`" and the link "Manage or cancel your
   preorder".
4. If the row never leaves "Draft order": in GraphiQL run
   `{ draftOrder(id: "…") { status order { id } } }`. Expected
   `status: "COMPLETED"` and an order. Then check the order's tags:
   expected `prestockit-preorder` and the `psk-…` tag (an order made from a
   draft is assumed to keep the draft's tags; if it does not, only the
   periodic read applies, which is slower but enough).
5. Check that the order has **no** second confirmation from the app (the
   order-mail feature skips it: no selling plan).
6. Open the link. Expected: the cancellation page lists the product with
   quantity 5 and the ship date. Confirm. Expected: the order is cancelled
   in Shopify, refunded to the original payment method, the row says
   "Cancelled", and the merchant notice arrives. For an order on payment
   terms that was never paid, record what the page shows as the refund
   (expected: 0).
7. Repeat steps 1 and 3, adding a second, ordinary product to the draft
   before sending it. Cancel through the link. Expected: only the preorder
   line is removed (an order edit), the other line stays, and the buyer is
   refunded the difference.
8. Repeat steps 1 and 3 and fulfil the order. Expected: the row says
   "Fulfilled" within six hours (or at once after any order edit), and the
   link then says the order can no longer be cancelled.
9. As the company contact, open the order in the customer account.
   Expected: the PreStockIt cancellation block offers the same
   cancellation (it uses the same eligibility).

## 13. Wholesale preorder: quantity cap, delete, delay notice

1. Set a quantity cap of 10 on product B (quantity caps panel). Create a
   draft for 8. Expected: the caps panel counts 8 sold. Create another for 3. Expected: "Only 2 unit(s) are left under this product's quantity
   cap. Nothing was created." and no second draft.
2. In the wholesale list press "Cancel and delete the draft" on the open
   draft. Expected: "The draft order was deleted.", the draft is gone from
   Shopify → Drafts, the row says "Draft deleted", and the caps panel
   counts 0 again.
3. Create a draft, open its checkout link as the buyer and stay on the
   payment page; press "Cancel and delete the draft". Expected: "Shopify
   did not delete the draft order…", the draft still exists. Record the
   `userErrors` message Shopify gave (documented: "Draft order cannot be
   deleted while a checkout is in progress.").
4. As a staff member without the "Delete draft orders" permission press
   the button. Expected: the permissions message and no change.
5. With one open draft and one placed order (steps 11.1 and 11.3), change
   the ship date of product B's offer. Expected within a minute: two
   emails "New ship date for your preorder …", one naming the draft, one
   the order, each with the previous and the new date; the order's email
   also has the cancel link. Record which address Shopify returns as
   `DraftOrder.email` for a B2B draft (expected: the contact's). If it is
   empty the notice for an open draft is skipped (`no_contact`); report it.
6. Change the date back and forth twice within a few seconds. Expected: no
   more than one email per change that the worker saw, never two for the
   same change.

## 14. Wholesale preorder: privacy

1. In the Partner Dashboard send a `customers/redact` test for the company
   contact's customer. Expected: that contact's wholesale rows disappear
   from the panel.
2. `customers/data_request`: the export (`privacy-export.mjs`) does not
   include `channels_wholesale` yet. Until the integrator adds it, answer
   such a request for a B2B contact by hand from the wholesale list.

## 15. POS hand-off link: device test script

Device: a phone or tablet with the Shopify POS app 10.6.0 or later, signed
in to the test store, at a location named "Shop A". A second phone as "the
customer". Product B (live preorder, ship date D). Staff member "Sam"
pinned in. Do the steps in order and write down each result.

| #   | On the POS device                                                      | Expected                                                                                                           | If not                                                                                                                                                                                                                            |
| --- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Tap the tile "Preorders and alerts", search product B, tap its variant | Title, "Preorder. Ships on or after D.", a "Quantity" field showing 1, the button "Show QR code", the email form   | No "Show QR code": the server's `APP_URL` is not https, or the offer is not live                                                                                                                                                  |
| 2   | Set Quantity to 3, tap "Show QR code"                                  | A QR code image, the text "The customer scans this code…", and a link `https://<app>/f/channels/h/<16 characters>` | Link but no image: POS did not load the remote PNG. Open the link's `/q/<code>.png` form in the device browser; if that shows the code, `s-image` does not load remote images in this modal: report it, the text link still works |
| 3   | Change Quantity to 2                                                   | The QR code and link disappear                                                                                     | They stay: report (a stale code would carry the wrong quantity)                                                                                                                                                                   |
| 4   | Tap "Show QR code" again                                               | A different code and link                                                                                          | —                                                                                                                                                                                                                                 |
| 5   | Enter 0, then 100, tap "Show QR code"                                  | "Enter a quantity from 1 to 99." and no request                                                                    | —                                                                                                                                                                                                                                 |

| #   | On the customer's phone                     | Expected                                                                                                                                                                                     | If not                                                                                                                                                                                                                |
| --- | ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 6   | Scan the code from step 4 with the camera   | The browser opens a page: product title, "Quantity: 2", "Expected to ship on or after D", a button "Continue to preorder"                                                                    | The camera does not recognise the code: photograph the screen and report; the PNG is tested against a reference encoder, so check screen brightness and size first                                                    |
| 7   | Tap "Continue to preorder"                  | The shop's cart with product B, quantity 2, and the preorder purchase option on the line                                                                                                     | Cart without the purchase option, an error page, or an empty cart: Shopify did not accept the cross-site form post to `/cart/add`. Record what is shown. The fallback is the "View the product" link on the same page |
| 8   | Check out with a test payment               | Order placed online                                                                                                                                                                          | —                                                                                                                                                                                                                     |
| 9   | In Shopify admin open the order             | The line shows the property `_prestockit_pos` with the code; the order has the preorder purchase option                                                                                      | Property missing: the theme or Shopify dropped it. Attribution then cannot work; report                                                                                                                               |
| 10  | In the PreStockIt dashboard, channels panel | "Last 30 days: 2 preorder link(s) handed over in store, 1 opened, 1 online order(s) with 2 unit(s)." and a line "POS location `<id of Shop A>` · staff `<id of Sam>`: 2 link(s), 1 order(s)" | Location or staff "not reported": the POS Session API did not give `currentSession.locationId` or `staffMember`. Record which                                                                                         |

| #   | Email path, on the POS device                                                                               | Expected                                                                          | If not             |
| --- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------ |
| 11  | Quantity 4, enter the QA inbox, switch on the consent, tap "Email preorder link"                            | "Preorder link sent." and one email whose link is a `/f/channels/h/…` link        | —                  |
| 12  | Open the emailed link on any device                                                                         | The page says "Quantity: 4"                                                       | —                  |
| 13  | Unpin Sam (lock the POS), pin in as another staff member, repeat step 2 and place an order through the code | The panel shows a second line for the other staff member                          | —                  |
| 14  | Pause product B's offer in PreStockIt, then open any earlier link                                           | "This preorder is no longer open…" with a link to the product, and no cart button | —                  |
| 15  | Open a link 31 days old (or change the server date)                                                         | "This link is no longer valid."                                                   | —                  |
| 16  | At no point                                                                                                 | a line is added to the POS cart, or POS takes a payment                           | Report immediately |

## Owner actions

- App configuration: add `read_publications`, `read_draft_orders`,
  `write_draft_orders` (each must be justified to Shopify). No company scope
  has to be added: `Company` and `CompanyLocation` accept `read_customers`,
  which the app already requests.
- `extensions/prestockit-pos/src/config.js`: set `backend`; commit the `uid`
  the CLI writes.
- Timed launch: with `LAUNCH_SCHEDULER=1` this feature's check replaces the
  operator channel review for a scheduled start (step 10). Confirm that is
  wanted before setting both flags in production, and that the shop's
  contact email in Shopify is one the merchant reads: the hold notice goes
  there.
- `privacy-export.mjs` (integrator): include `channels_wholesale` (company
  label, quantity, ship date, state per order or draft) in the customer
  data export, keyed by the customer digest of `customerTag()` in
  `features/channels/wholesale.js`.
- `shopify.app.example.toml`: the comments of `orders/create`,
  `orders/cancelled` and `orders/edited` now name channels. With
  `FEATURE_CHANNELS=1` the offline token also needs `read_draft_orders` and
  `read_orders` for the worker's reads of wholesale drafts and orders.
- The go-live gate below is wired in: with the flag on, a first publication
  needs the product's channel check. Confirm that is wanted.

## Shared edit: wiring `clearance()` into publish

Done since: `server.js` refuses a first publication with
`channels_check_required` (409) and `admin.html` explains it in English. The
French and Spanish strings are open (`open-shared-edits.md`, S5-1). The
original request is kept below as the record of what was wired.

`server.js`:

1. Add to the imports:
   `import { clearanceState } from "./features/channels/index.js";`
2. In the `POST /admin` handler, directly **before** the line
   `const activation = action === "protect" || action === "publish";`
   (inside the block that has already loaded `item` and returned 404/409),
   add:

   ```js
   if (
     action === "publish" &&
     !item.plan &&
     env.FEATURE_CHANNELS === "1" &&
     !clearanceState(d, shop, item.id).ok
   )
     throw new CampaignError("channels_check_required", 409);
   ```

   - `!item.plan`: only a first go-live is gated. A check made while an
     offer is live has phase `live` and never clears.
   - `env.FEATURE_CHANNELS === "1"`: with the flag off nothing changes.
   - It runs before `guardOffer` and before any Shopify write, reads the
     database only, and cannot throw (an unreadable row is a refusal).
   - 409, not 403: a 403 would end the session view.

`admin.html`, in the table of publish error messages (next to
`structure_conflict`), add:

```js
channels_check_required:"Check this product in “Channels, wholesale and bundles” below, and confirm its warnings, before publishing. The check is valid for 24 hours.",
```

with the French and Spanish wording wherever that table is translated.

Effect to test after wiring: publishing product A without a check → refused
with that message; after "Check channels" on a clean product → allowed;
with warnings → refused until "I have read these warnings"; 25 hours later →
refused again. The worker already checks saved drafts every six hours, so a
merchant normally finds the check done.

`shopify.app.example.toml` (comment only): the lines

```
#   (company read scope, name unconfirmed:
#    read_companies or read_customers)         channels (FEATURE_CHANNELS)    company and company location search for that draft order
```

can become "`read_customers` (already requested) or `read_companies`":
`Company` and `CompanyLocation` are documented as requiring "`read_customers`
access scope or `read_companies` access scope".
