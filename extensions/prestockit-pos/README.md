# PreStockIt POS extension

Staff-facing POS UI extension. Backend: `features/channels/pos.js`
(`/f/channels/pos/*`, flag `FEATURE_CHANNELS`). What Shopify allows on POS
and why this extension hands a preorder off instead of charging it:
`docs/channels.md`.

| Target                                        | File               | What it does                          |
| --------------------------------------------- | ------------------ | ------------------------------------- |
| `pos.home.tile.render`                        | `src/Tile.jsx`     | Smart grid tile                       |
| `pos.home.modal.render`                       | `src/Modal.jsx`    | Search a product, then the flow below |
| `pos.product-details.action.menu-item.render` | `src/MenuItem.jsx` | Menu item on a product                |
| `pos.product-details.action.render`           | `src/Action.jsx`   | The flow below for that variant       |

The flow (`src/Flow.jsx`) asks the server what applies to the variant:

- **Live preorder**: staff choose the quantity, then email the customer a
  link or show it on screen as a QR code. The link opens a page that puts
  that variant and quantity, with the preorder purchase option, into the
  shop's own cart. The online order is attributed to this POS location and
  the pinned staff member. POS does not charge anything.
- **Sold out**: register the customer for the ordinary one-time restock alert.

The home tile's search shows ten products per page; "More results" asks for
the next page with the cursor of the Product Search API.

Every request carries the POS session token as a bearer token. The server
verifies it (signature with the app secret, audience, validity, exact issuer
and destination) and takes the shop from it. Nothing is stored on the device,
and no source file touches the POS cart: Shopify POS supports subscription
selling plans only, so a preorder is never added to a cart here.

The QR code is an image. In API version 2026-10 Shopify lists no QR code
component for the home modal or the product-details action modal (the
installed types have one for receipt targets only), so the app server draws
the code as a PNG and the extension shows it with `s-image`.

## Package for a development store

Copy the POS extension into the isolated app package. From the package root,
run the following with the Shopify configuration used for this build.

```sh
node extensions/prestockit-pos/prepare.mjs shopify.app.staging.toml
shopify app build --config staging --skip-dependencies-installation --no-input
```

The helper reads the public HTTPS `application_url` and updates only the
packaged `src/config.js`. It refuses mixed environments. Keep the source
placeholder in version control. Check the [POS setting](https://shopify.dev/docs/apps/build/cli-for-apps/app-configuration#pos)
in the app config and enable `FEATURE_CHANNELS=1` on the matching server.
The first Shopify CLI dev or deploy can assign a UID. Preserve it for
subsequent releases.

From the source checkout, exercise all four packaged targets with local
fixtures using
`node tools/verify-pos-bundle.mjs <bundle-root>/extensions/prestockit-pos`.
This checks search pagination, consent, duplicate taps and confirmation
messages without contacting Shopify or a mail provider.

The [device verification guide](../../docs/verification/channels.md)
covers app access, session tokens, both POS entry points and delivery. A
double opt-in signup requires the customer to confirm by email before the
alert becomes active.

Run the device checks in steps 1, 7 and 14 before enabling the hand-off.
