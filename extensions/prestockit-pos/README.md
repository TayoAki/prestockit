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

- **Live preorder**: email the customer the link to preorder online, or show
  the link on screen. POS does not charge anything.
- **Sold out**: register the customer for the ordinary one-time restock alert.

Every request carries the POS session token as a bearer token. The server
verifies it and takes the shop from it. Nothing is stored on the device.

Before deploying, set `backend` in `src/config.js` to the app URL. The
extension has not been run on a POS device yet (see `docs/channels.md`,
"Not verified").
