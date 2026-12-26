# PreStockIt: notes for Shopify App Review

Written 2026-12-26 from the code in this repository. Requirement numbers and titles are
those on Shopify's "App Store requirements" page as read on the same day.

How to read the **State** column:

- **Code**: implemented in this repository and covered by tests.
- **Code, flag**: implemented by a feature module that is off until its environment
  flag is set. It must be on in the reviewed deployment.
- **Open**: the repository does not behave like this yet. The row describes the target,
  and the named blocker in section 6 must close before the row is true.
- **Owner**: needs a person (Partner Dashboard, recording, listing).
- **n/a**: the requirement is about subscriptions and the app has none.

Nothing in this file has been exercised on a development store by the author. Before
submitting, the owner runs section 4 once end to end and fixes any row that does not
behave as described. Release gates, submission blockers and open items are in section 6.

**At this commit the buyer cancellation link does not exist.** The cancellation engine,
buyer portal, pre-order confirmation email and customer account extension are separate
feature modules that are not part of this branch. The rows for 5.4.8, 5.4.9 and 5.4.17
and steps 6 to 10 of section 4 describe the release in which they ship together
(section 6.1). Do not submit, and do not deploy the storefront or agreement text, before
that.

PreStockIt is a pre-order and back-in-stock alert app. Its only purchase option is a
**pay-in-full pre-order selling plan** per variant. It creates no subscription
contracts, stores no payment methods and never charges a buyer itself. Shopify Checkout
takes the payment.

## 1. Requirement table

### 1.2 Billing

| Req   | Requirement                                        | How the app meets it                                                                                                                                                                                                                                                                                                                   | Where to see it                                                                                                                                                                          | State                                                                 |
| ----- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| 1.2.1 | Use Shopify App Pricing or the Shopify Billing API | Plans are sold only through Shopify App Pricing (managed pricing). The app has no card form and no off-platform payment link. `billing.js` only reads the shop's active app subscription                                                                                                                                               | App listing pricing section. Dashboard, billing line, the plan link (**Select free plan** or **Manage plan**) opens `admin.shopify.com/store/<store>/charges/<app handle>/pricing_plans` | Code. Plans themselves: Owner                                         |
| 1.2.2 | Implement App Pricing correctly                    | Shopify hosts plan selection, approval and decline. The app checks the active subscription on every dashboard load and fails closed: without an active plan the dashboard shows the plan picker link and offer changes are refused. After a reinstall there is no active subscription, so the merchant is sent to plan selection again | Install, decline the plan: the dashboard stays on the plan prompt. Approve: features unlock. Uninstall, reinstall: prompt again                                                          | Code. Tiered plans are being built by the billing team; see section 6 |
| 1.2.3 | Allow pricing plan changes                         | The same Shopify-hosted plan page lets the merchant move up or down at any time without contacting support or reinstalling. The app never changes a merchant's plan on its own, including at a usage limit                                                                                                                             | Dashboard, **Manage plan**. Charges appear in Settings, Billing, charge history                                                                                                          | Code for the link. Owner: define more than one plan                   |

### 5.1 Online store

| Req   | Requirement                                   | How the app meets it                                                                                                                                                                                                                                                                                                                                  | Where to see it                                                                            | State                                                 |
| ----- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| 5.1.1 | Use theme app extensions                      | Everything on the storefront is a block of the theme app extension `extensions/preorder` ("Preorder and stock alerts"): Preorder, Offer, Cart review, Collection badge, Featured badge. The app never requests theme scopes and never writes theme files. Removing the blocks removes every trace                                                     | Theme editor, Apps. Access scopes in section 2 contain no `write_themes`                   | Code                                                  |
| 5.1.2 | Show the extension properly in the storefront | Blocks render in the theme editor with a design-mode preview and on the storefront. With no active offer and no sold-out variant the Preorder block renders nothing. Missing translations fall back to English                                                                                                                                        | Theme editor on Dawn, product template, then the live product page                         | Code. Verify on a fresh theme: Owner                  |
| 5.1.3 | Detailed onboarding instructions              | The dashboard guide **Set up preorders and stock alerts in your theme** lists each step and opens the theme editor on the product template with the Preorder block preselected (`/themes/current/editor?template=product&addAppBlockId=…`). A placement check then confirms the block is on the published theme. The in-app help drawer is searchable | Dashboard, **Set up preorders and stock alerts in your theme**, **Add the Preorder block** | Code                                                  |
| 5.1.4 | App name branding                             | No block shows the app's name or logo to buyers. Buyer-visible text is the merchant's offer: button, ship date, payment terms                                                                                                                                                                                                                         | Any storefront block                                                                       | Code                                                  |
| 5.1.5 | Send collected data back to the merchant      | The storefront collects one thing: an email address for a back-in-stock alert (optionally a wanted quantity). The merchant sees every signup in the dashboard: **Restock requests** to look up or delete a signup, **Waitlist demand by product and variant**, and **Export waitlist registrations**                                                  | Dashboard, **Restock requests** and the waitlist reports                                   | Code for the store owner. Staff access: see section 6 |

### 5.4 Purchase options

| Req    | Requirement                                                            | How the app meets it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Where to see it                                                             | State                                                                                                                                                                                                                                                                           |
| ------ | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5.4.1  | Screencasts for all supported browsers                                 | Shot list in section 5. Recorded on the review store after the buyer cancellation features are on                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Links pasted into the submission form                                       | Owner                                                                                                                                                                                                                                                                           |
| 5.4.2  | Correct subscription API scopes                                        | The app requests no subscription-contract, payment-mandate or customer-payment-method scope, because it has no subscriptions                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Section 2                                                                   | Code                                                                                                                                                                                                                                                                            |
| 5.4.3  | No incorrect scopes for purchase option apps                           | The app uses the selling plan API only to create, update and remove its own pay-in-full pre-order plan groups (`read_purchase_options`, `write_purchase_options`). Ownership of a group is verified before every change (`verifyOwnedGroup` in `shop.js`). Every scope and its use is listed in section 2                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Section 2                                                                   | Code. Scopes in the Partner Dashboard: Owner                                                                                                                                                                                                                                    |
| 5.4.4  | Support all browser versions on desktop and mobile                     | Storefront blocks are plain custom elements with no framework and no build-time polyfill requirement. The cart review is tested for keyboard and screen-reader use. Screencasts per section 5                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Section 5                                                                   | Code, plus Owner for the recordings                                                                                                                                                                                                                                             |
| 5.4.5  | Buyers can change subscription payment methods                         | No subscriptions and no stored payment method. A pre-order is paid in full at checkout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | n/a                                                                         | n/a                                                                                                                                                                                                                                                                             |
| 5.4.6  | Create and manage selling plans from the product page, choose products | Two admin action extensions: `prestockit-plans` on the product details page (`admin.product-details.action.render`) and `prestockit-purchase` on the product and variant purchase-option cards (`admin.product-purchase-option.action.render`, `admin.product-variant-purchase-option.action.render`). The merchant creates, changes, pauses and removes a variant's pre-order from there, or from the app dashboard                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Admin, Products, a product, **More actions**, and the Purchase options card | Code. Verify on a clean install: Owner                                                                                                                                                                                                                                          |
| 5.4.7  | Subscription portal through Shopify's customer portal                  | No subscription portal exists because there are no subscriptions. The pre-order management page is reached from the order status page in customer accounts, see 5.4.9                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | n/a                                                                         | n/a                                                                                                                                                                                                                                                                             |
| 5.4.8  | Buyers can cancel their purchase option                                | **Buyers cancel themselves, with no merchant step.** Every pre-order confirmation email and the order status page carry a **Manage or cancel your preorder** link. It opens an app page that shows the pre-order lines, the ship date and the refund amount, with a confirm step. Confirming cancels the pre-order items in Shopify and refunds the original payment method. It works until any pre-order unit on that line is fulfilled, and afterwards the page says why it is no longer possible. In a mixed order only the pre-order lines are removed. The product page states these conditions before purchase ("How to cancel a preorder" in the Preorder block), and the merchant terms forbid routing cancellations through the store. Target: no text from the app sends buyers to Shopify's cancellation request or to a contact form to cancel. Not true yet: the shipping-delay email and the dashboard section **Set up buyer cancellation requests** still do (section 6.2) | Section 4, steps 6 to 9. Product page, under the Preorder button            | Open: the delay email still falls back to the old wording while the cancellation feature is off (section 6.2). The link itself: Code, flag in the feature modules (cancellation engine, buyer portal, order mail, customer account extension), not on this branch (section 6.1) |
| 5.4.9  | Navigate buyers to the customer portal                                 | Target: the **Manage or cancel your preorder** link is on the order status page (customer account UI extension) and in two post-purchase emails: the pre-order confirmation and every shipping-delay email. Not true yet: the delay email carries no link and tells the buyer to select Cancel items or contact the store                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Section 4, steps 6 and 8                                                    | Open: the delay email still falls back to the old wording while the cancellation feature is off (section 6.2). Order status page and confirmation email: Code, flag, not on this branch (section 6.1)                                                                           |
| 5.4.10 | Display purchase options and charge timing clearly                     | The Preorder block shows, next to the button, the price per item, "Pay in full today" and the expected ship date, and repeats them when the variant changes. An optional checkbox makes the buyer confirm them. The cart review block repeats the terms per line before checkout                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Product page and cart on the review store                                   | Code                                                                                                                                                                                                                                                                            |
| 5.4.11 | No prohibited use of selling plan and subscription APIs                | One charge, at checkout, for the amount shown. No vaulting, no later charge, no contract. The app only edits plan groups it created                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Section 2                                                                   | Code                                                                                                                                                                                                                                                                            |
| 5.4.12 | Link purchase options to Customers in Shopify admin                    | The app keeps no customer profile and no subscription record, so there is nothing to link to a customer. Pre-order orders in the order report link to the Shopify order, which shows the customer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Dashboard, Orders and outstanding units, order link                         | n/a for subscriptions. Order link: Code                                                                                                                                                                                                                                         |
| 5.4.13 | Show buyers all purchased subscriptions                                | No subscriptions. The manage page shows every pre-order line of the order with product, quantity, ship date and amount                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Section 4, step 7                                                           | n/a for subscriptions                                                                                                                                                                                                                                                           |
| 5.4.14 | Multi-currency pricing and discount codes on the product page          | Prices come from Liquid (`selling_plan_allocation.price` with `money_with_currency`), so they follow the buyer's market and currency. Plan names contain no price ("Preorder · ships 2027-02-01"). The plan applies no price adjustment, so discount codes behave as on any other product, and the cart review shows item and cart discounts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Product page in a second market currency. Cart with a discount code         | Code                                                                                                                                                                                                                                                                            |
| 5.4.15 | Link purchase options to Orders in Shopify admin                       | Each row of the order report opens the order in Shopify admin (`admin.shopify.com/store/<store>/orders/<id>`). Shopify shows the selling plan name on the order line                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Dashboard, Orders and outstanding units                                     | Code                                                                                                                                                                                                                                                                            |
| 5.4.16 | Selling plan name in the cart                                          | Lines added through the block carry the selling plan, so themes that print `selling_plan_allocation.selling_plan.name` show "Preorder · ships <date>". For themes that do not, the Cart review block lists each pre-order line with its plan terms, and an optional line property repeats the terms in cart, checkout and order details                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Cart page and cart drawer on Dawn                                           | Code                                                                                                                                                                                                                                                                            |
| 5.4.17 | Communicate pre-order delays                                           | When a merchant reschedules a pre-order fulfillment to a later date (`fulfillment_orders/rescheduled`), the app emails the buyer the order number, the affected items, the original date and the new date. Target: the email carries the **Manage or cancel your preorder** link so the buyer can take a refund instead of waiting. Not true yet: it tells the buyer to select Cancel items or contact the store                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Section 4, step 10                                                          | Code for the email. Cancel link: Open: the delay email still falls back to the old wording while the cancellation feature is off (section 6.2)                                                                                                                                  |
| 5.4.18 | Prepaid item details                                                   | No prepaid multi-delivery plans. A pre-order is one item, one payment, one delivery, and the unit price is shown                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | n/a                                                                         | n/a                                                                                                                                                                                                                                                                             |
| 5.4.19 | Variant-level product selection                                        | Offers are per variant. The admin actions and the dashboard let the merchant enable a pre-order for individual variants, and the storefront block follows the selected variant                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | Admin product page, variant purchase-option card                            | Code                                                                                                                                                                                                                                                                            |

## 2. Access scopes

Requested scopes, from `shopify.app.example.toml`:

```
read_products, write_products, read_inventory,
read_purchase_options, write_purchase_options,
read_orders, write_orders, write_order_edits, read_all_orders,
read_merchant_managed_fulfillment_orders, read_customers
```

The app uses token exchange with expiring offline and online tokens. It requests no
theme, discount, payment or subscription-contract scope, and no customer write scope.
Feature modules that are switched off need further scopes when they are switched on.
`shopify.app.example.toml` lists each of them with its feature. None is requested until
then, and each needs its own paragraph here first.

**read_products.** The app lists the store's products and variants so the merchant can
choose which variants take pre-orders or stock alerts, and keeps a small catalog copy
(title, storefront URL, stock, inventory policy) to show availability on the storefront
block without calling Shopify for every page view. It is also needed for the
`products/create`, `products/update` and `products/delete` webhooks that keep the copy
current.

**write_products.** Starting a pre-order on a sold-out variant requires setting that
variant's inventory policy to continue selling, and making the product require a selling
plan so it cannot be bought without the pre-order terms. Ending the offer restores both.
The app writes nothing else on a product: no titles, prices, descriptions, tags or media.

**read_inventory.** Stock alerts are sent when a variant is back in stock, and pre-orders
are only offered while it is sold out. The app reads inventory quantities and whether the
item is tracked, and subscribes to `inventory_levels/update` to react when stock returns.
It never changes inventory.

**read_purchase_options.** The app reads selling plan groups to show the merchant which
variants already have a pre-order plan, to verify that a plan group was created by this
app before touching it, and to recognise this app's plans on order lines.

**write_purchase_options.** The core function. The app creates one pay-in-full pre-order
selling plan group per offer, updates its ship date, adds or removes variants, and deletes
it when the offer ends. It only edits groups it created. It does not create subscription
or deferred-payment plans.

**read_orders.** Three uses, all limited to order lines that carry this app's selling
plan: the merchant's pre-order report (units sold and still to ship per variant), the
shipping-delay email required by 5.4.17 (the app reads the order's email address at send
time to address that one message), and the eligibility check before a buyer cancels (is
the order open, is the pre-order line unfulfilled).

**write_orders.** Required by 5.4.8. When a buyer confirms a cancellation on an order
that contains only pre-order items, the app calls `orderCancel` with the reason
"customer", restocking, a refund to the original payment methods and the buyer
notification. Without this scope the buyer could only ask the merchant, which the
requirement does not accept. The same scope lets a merchant who opts in tag paid
pre-order orders so they are easy to find in the order list. The app does not create
orders, change addresses or edit ordinary orders.

**write_order_edits.** Required by 5.4.8 for mixed orders. When an order holds pre-order
items and ordinary items, cancelling the whole order would cancel things the buyer did
not ask to cancel. The app opens an order edit, sets only the pre-order lines to zero
with restock, commits it and refunds the removed amount to the original payment method.
The other lines are untouched. The app uses order editing for nothing else.

**read_all_orders.** Required by 5.4.8. Without it an app can only read orders from the
last 60 days. Pre-orders are routinely placed more than 60 days before they ship, and
those are exactly the buyers most likely to cancel. The scope lets the manage page load
such an order and lets the cancellation and the delay email work for it. The app does not
use it to import or analyse order history: reads are by order ID, from a signed link or
the buyer's own customer-account session, and reports keep their rolling window.

**read_merchant_managed_fulfillment_orders.** The app subscribes to
`fulfillment_orders/rescheduled` and reads the fulfillment order's new date and line
items to detect that a pre-order shipment moved later, which triggers the delay email
(5.4.17). It also reads scheduled fulfillment dates for the merchant's shipping
commitment report. The app does not create, move, hold or release fulfillments.

**read_customers.** Required by 5.4.9 for the "Manage preorder" block on the order status
page. That block sends the buyer's customer-account session token to the app. The app
reads the customer ID in the token and the customer of the order (`Order.customer { id }`)
to confirm that the order belongs to the signed-in buyer before it shows or cancels
anything. Without the scope the block answers "sign in" for every buyer and only the
email link works. The app reads no other customer field with it and writes nothing to a
customer.

**Protected customer data.** The app needs protected customer data access including the
**email** field (level 2): the order email for the delay and confirmation emails, and the email in
privacy webhooks. It requests no name, address or phone field. `docs/data-processing.md`
describes storage, retention and erasure.

## 3. What a reviewer needs

Provided by the owner in the submission form:

- Review store URL and storefront password.
- A staff account on the review store, or collaborator access.
- An inbox the reviewer can read (or the buyer cancellation can be tested entirely from
  the order status page, which needs no email).
- The store uses Shopify's Bogus Gateway in test mode. Card number `1` approves a
  payment.

The review store is prepared with: the app installed and a plan approved, the Preorder
and Cart review blocks placed on the published Dawn theme, one sold-out variant with an
active pre-order ("Review Hat / Blue"), one sold-out variant with stock alerts only
("Review Hat / Green"), and one ordinary in-stock product ("Review Socks").

## 4. Testing instructions

Each step says what to do and what should happen.

1. **Install and billing.** Install from the listing. Approve the plan on Shopify's page.
   The dashboard opens inside Shopify admin. Declining instead leaves the dashboard on
   the plan prompt.
2. **Onboarding.** In the dashboard open **Set up preorders and stock alerts in your theme** and choose **Add the Preorder block**.
   The theme editor opens on the product template with the block selected. Save. Back in
   the dashboard the placement check reports the block as found.
3. **Create a pre-order from the product page.** In Shopify admin open Products, "Review
   Hat", **More actions**, PreStockIt. Choose the Blue variant, set a ship date and
   start the pre-order. The Purchase options card on the product now lists "Preorder ·
   ships <date>". The same action edits the date or pauses the offer.
4. **Storefront.** Open "Review Hat" on the storefront and select Blue. The block shows
   **Preorder now**, the price per item, "Pay in full today" and the expected ship date.
   Open **How to cancel a preorder** under the button: it explains the self-service
   link. Select Green: the block offers a one-time restock email instead.
5. **Cart and checkout.** Add Blue through **Preorder now**, and add "Review Socks". The
   cart shows the plan name on the hat line and the cart review lists its terms. Check
   out with the Bogus Gateway. The full amount is charged once.
6. **Confirmation email.** The inbox receives the pre-order confirmation with the ship
   date and a **Manage or cancel your preorder** link.
7. **Cancel from the email (mixed order).** Open the link. No login is asked. The page
   lists the hat line, its ship date and the refund amount. Confirm. The page reports
   "cancelled and refunded". In Shopify admin the order still contains the socks, the
   hat line is removed, and a refund for the hat is recorded against the original
   payment. Nobody approved anything. Opening the link again shows "already cancelled".
8. **Cancel from the order status page (pre-order only order).** Place a second order
   with only the hat. Open the order status page (thank-you page link or customer
   account, Orders). The **Manage or cancel your preorder** action is shown on the
   order. Cancel there. The whole order is cancelled in Shopify with reason "Customer",
   restocked and refunded.
9. **After fulfillment.** Place a third hat order and fulfill it in Shopify admin. Open
   its manage link: cancelling is no longer offered, and the page says the item has
   shipped.
10. **Delay email.** Place a fourth hat order. In Shopify admin open the order's
    fulfillment and change the scheduled fulfillment date to a later date. Within a few
    minutes the buyer inbox receives the delay email with the old and new date and the
    same manage link. (Until the delay-email blocker in section 6.2 is closed the email
    instead says to select Cancel items or contact the store. Do not submit in that
    state.)
11. **Stock alert and merchant access to collected data.** On the storefront request an
    alert for Green with a test address. In the dashboard the signup appears under
    **Restock requests** and in the waitlist report. Set Green's inventory above zero: the
    alert email arrives once, with a link to delete the subscription.
12. **Plan change.** In the dashboard choose **Manage plan**. Shopify's plan page opens
    and a different plan can be approved without reinstalling.
13. **Uninstall.** Uninstall the app. Its blocks disappear from the storefront, and the
    store's data is deleted from the app (see `docs/data-processing.md`).

## 5. Screencast shot list (5.4.1 and 5.4.4)

Record the **buyer's view**. One continuous take per browser, no cuts inside the
purchase or the cancellation, with the address bar and the device frame visible. Name
each file `<device>-<browser>.mp4` and say the browser and version at the start or show
its About page.

Browsers and devices to record:

| #   | Device                    | Browser           |
| --- | ------------------------- | ----------------- |
| A   | Desktop, macOS or Windows | Chrome (current)  |
| B   | Desktop, macOS            | Safari (current)  |
| C   | Desktop, Windows or macOS | Firefox (current) |
| D   | Desktop, Windows          | Edge (current)    |
| E   | iPhone                    | Safari            |
| F   | Android phone             | Chrome            |

Full script, recorded on A (desktop) and E (mobile):

1. Product page of "Review Hat". Switch between Green and Blue: the block changes from
   restock email to **Preorder now**, and the price, "Pay in full today" and ship date
   update. Hold for two seconds.
2. Open **How to cancel a preorder** and scroll through it.
3. Tick the terms checkbox if the store uses it. Choose **Preorder now**.
4. Cart: show the selling plan name on the line and the cart review with its terms.
   Add "Review Socks" so the order is mixed.
5. Checkout with the Bogus Gateway. Show the total charged today.
6. Thank-you and order status page: show the **Manage or cancel your preorder** action.
7. Inbox: open the pre-order confirmation email and show the same link.
8. Open the link from the email. Show the pre-order line, ship date and refund amount.
   Confirm the cancellation. Show the "cancelled and refunded" state.
9. Reload the order status page: the hat line is gone, the socks remain, the refund is
   listed.
10. Second order with only the hat. Cancel it from the order status page instead of the
    email. Show the cancelled order.
11. Open the manage link of an order that was already fulfilled. Show that cancelling is
    not offered and the reason given.
12. Request a restock email for Green, then open the alert email on the same device and
    show its delete link.

Short script, recorded on B, C, D and F: steps 1, 3, 4, 5, 6, 8 and 9.

Also record once, on desktop Chrome, for the reviewer's reference (merchant view, not
part of 5.4.1): step 3 of section 4 (create the plan from the product page) and step 7's
result in Shopify admin (the order after the buyer cancelled, with the refund and no
merchant action in the timeline).

## 6. Release gates, submission blockers and open items

### 6.1 Release gates

These are conditions on the order of a release, not tasks to tick off afterwards. The
buyer-facing text in the theme app extension (Preorder block, its English, French and
Spanish locales and the cart line property stored on orders), the merchant help article
and the Terms, Privacy Policy and Data Processing Agreement in `agreement.js` state as
fact that every confirmation email and the order status page carry the **Manage or
cancel your preorder** link. Liquid and `agreement.js` cannot read feature flags, so
this text cannot be switched off. Deployed alone it tells buyers to use a link they
never receive, after the previous route was removed from the product page, and has
merchants accept terms that forbid handling cancellations themselves. That is a worse
5.4.8 position than before.

| Gate | Condition                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Who               |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| G1   | **Do not deploy this branch on its own.** It merges in the same release as the cancellation engine, buyer portal, order mail and customer account extension                                                                                                                                                                                                                                                                                                                                                                                                                 | Integrator        |
| G2   | **One version bump of `agreement.js` per release.** Every team's change to the merchant documents (cancellation, order mail, plans, compliance) is collected at integration into a single version, so merchants re-accept once                                                                                                                                                                                                                                                                                                                                              | Integrator        |
| G3   | **Before anything buyer-facing is released:** the feature flags of the cancellation engine, portal, order mail and customer account extension are on in production, and one cancellation has been proven end to end on a development store (section 4, steps 6 to 9, including the refund)                                                                                                                                                                                                                                                                                  | Owner, integrator |
| G4   | **Only after G3:** release the theme app extension version (`shopify app deploy` and release) and deploy the new `agreement.js` text                                                                                                                                                                                                                                                                                                                                                                                                                                        | Owner             |
| G5   | **The server does not start without the new hash.** In production `agreement.js` throws "Review merchant documents before activation" unless `APPROVED_AGREEMENT_SHA256` equals the revision of the deployed text. Set the new value in the same deployment as the code. Compute it from the release commit with `node -e "import('./agreement.js').then(m=>console.log(m.acceptanceReview().revision))"`                                                                                                                                                                   | Owner             |
| G6   | **The storefront is gated until re-acceptance.** Acceptance is recorded per revision, so after G5 every installed shop counts as not accepted. Until the store owner opens the app and accepts the new documents, every app-proxy request except `/withdraw` is refused (403, and an empty answer for `/status`): the Preorder block and the stock-alert signup switch off on the storefront and the worker skips the shop's alert and delay emails. The pilot store's owner must be ready to re-accept immediately after the deploy, and the deploy is scheduled with them | Owner             |

### 6.2 Submission blockers in files other teams own

The requirement table marks 5.4.8, 5.4.9 and 5.4.17 as **Open** until both rows below
are closed. The dashboard row is closed. The delay-email row is not. When they are, change those three State cells back to "Code, flag" and
remove the "Not true yet" sentences and the note in section 4, step 10.

| Blocker                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Who                                  |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| **Delay email. Open.** With `FEATURE_CANCELLATION=1` the shipping-delay email built by `mail.js` and `delays.js` ends with the **Manage or cancel your preorder** link, the same link as the confirmation (proved in `features/_wiring/order-mail-cancellation.test.mjs`). With that feature off there is no link to offer, and the email still falls back to "open your order confirmation and select Cancel items if available, or contact the store with your order number" (`labels.help` in `mail.js`, English, French and Spanish). Decide what that fallback says, or remove it once the feature can no longer be off in production | Owner decision, then Order-mail team |
| **Dashboard section. Closed.** `admin.html`, `<details id="buyerHelp">`, now "How buyers cancel a preorder", describes the self-service link and no longer tells merchants to enable Shopify's cancellation request or to choose a contact page for cancellations. The assertions in `buyer-help.test.mjs` and `cancellation-review.test.mjs` that pinned the old `admin.html` text were updated with it                                                                                                                                                                                                                                   | Integrator                           |

### 6.3 Open items before submission

| Item                                                                                                                                                                     | Who                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------ |
| Prove on a development store that committing an order edit that removes a paid line refunds it, or that the engine's explicit refund step does (finish-plan section 3.1) | Cancellation team, owner |
| Request `write_orders`, `write_order_edits`, `read_all_orders` and protected customer data (email) in the Partner Dashboard, pasting the paragraphs from section 2       | Owner                    |
| Subscribe the app to `orders/paid`, `orders/cancelled`, `orders/edited` and `refunds/create` as the cancellation and order-mail features require                         | Owner                    |
| Define the plans in Shopify App Pricing. 1.2.3 needs at least two plans to demonstrate a change                                                                          | Owner                    |
| 5.1.5: today only the store owner can open Restock requests (`canViewAlerts` in `server.js`). Confirm that is acceptable or let permitted staff see signups              | Owner, integrator        |
| Record the screencasts in section 5 and fill in section 3                                                                                                                | Owner                    |
| Run section 4 end to end on the review store on a clean install                                                                                                          | Owner                    |
