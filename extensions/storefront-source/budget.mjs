import { gzipSync } from "node:zlib";
// Size budgets for the storefront scripts, shared by build.mjs and the tests.
//
// Shopify suggests at most 10 KB of compressed JavaScript for a theme app
// extension. Until the signup options arrived, the rule here was one total:
// every script together under 10,000 gzip bytes, and each file under 10,000
// bytes before compression. That total was full (9,941 bytes), so any new
// storefront capability broke it.
//
// The rule is now one budget per asset, set just above its current size.
// A block's schema loads exactly one script, so the cost of a page is the
// cost of the blocks on it, not of the whole extension:
//
//   stock.js   Preorder block, on product pages.
//   cards.js   Collection and featured badges.
//   review.js  Offer and cart review blocks.
//   signup.js  Optional. stock.js requests it only when a restock alert
//              form is shown. Never loaded by a block's schema.
//   quick.js   Optional. Only the two opt-in quick blocks (quick-cards and
//              quick-featured) load it, on the pages a merchant adds them
//              to. Never loaded with stock.js or review.js. Its own asset
//              and budget: no existing per-asset limit changed for it.
//
//   sms.js     Optional. The "Restock text alerts" block (features/sms). No
//              block schema loads it: the block's own loader requests it
//              only after the app has answered that the store has text
//              messages switched on, and only on a product with a sold-out
//              variant. Its own asset and budget: no existing per-asset
//              limit changed for it, and the eager total is unchanged.
//              Raised from 2,400 / 1,130 for the separate SMS marketing
//              consent box (features/klaviyo): one question to the app
//              whether the store collects it, and one request that records
//              a ticked box. 621 bytes, 141 compressed, still on demand.
//
//   terms.js   Optional. The "Cart drawer terms" app embed (cart payment
//              breakdown in cart drawers and ajax carts). No block schema
//              loads it: the embed's own script tag does, only on a store
//              whose merchant switched the embed on. Its own asset and
//              budget: no existing per-asset limit changed for it, and the
//              eager total is unchanged.
//
// To add a capability: keep stock.js lean, put optional code in its own
// asset that loads only when its block or setting is used, give it a budget
// here, and update the totals below. Raising a number needs the same
// justification in this comment.
//
// Market rules on every block (features/markets): cards.js, review.js and
// quick.js each accept the market path as their proxy path (one longer
// pattern, 25 to 27 gzip bytes each), and quick.js prints the market wording
// in its dialog (41 bytes). cards.js fits its budget. review.js had 2 bytes
// left and quick.js 39, so those two limits rose by 30 each: review 3,850 to
// 3,880 and quick 4,850 to 4,880. Both totals below are the sums of the
// per-asset budgets, so they rose by the same 60. The scripts as built grew
// by 119 gzip bytes in all (16,733 to 16,852).
//
//                 raw    gzip   (built 2026-12-26: raw / gzip)
export const budget = {
  stock: { raw: 10400, gzip: 3950 }, //  10,334 / 3,907
  cards: { raw: 10000, gzip: 2400 }, //   5,189 / 2,393
  review: { raw: 10000, gzip: 3880 }, //   8,550 / 3,875
  signup: { raw: 1500, gzip: 750 }, //    1,393 /   708
  quick: { raw: 12600, gzip: 4880 }, //  12,590 / 4,878
  sms: { raw: 3000, gzip: 1280 }, //    2,907 / 1,232
  terms: { raw: 6100, gzip: 2970 }, //    5,997 / 2,921
};
// Scripts a block's schema loads on its own page type. Together they sit at
// 10,123 gzip bytes, 123 over Shopify's suggested 10 KB: stock.js grew by
// 165 bytes for the hooks signup.js needs (load on demand, extra request
// fields, the confirmation notice). Deposit plans (features/deposits) cost
// no budget: Liquid prints the deposit sentence and stock.js only chooses
// between it and the pay-in-full words (8 bytes smaller than before), and
// review.js gained 20 bytes for the cart review's deposit wording.
//
// quick.js is loaded by its blocks' schema, so it is listed here, and both
// totals grew by exactly its budget (4,850): 10,200 to 15,050 and 10,950 to
// 15,800. Without the quick blocks a store loads what it loaded before. A
// collection page with badges and quick cards loads cards.js and quick.js:
// 7,179 gzip bytes built, under the suggested 10 KB.
export const eager = ["stock", "cards", "review", "quick"];
// Market rules (above): 15,050 to 15,110.
export const eagerTotal = 15110;
// Everything in the assets directory, including on-demand scripts. It grew
// by exactly the budget of sms.js (1,130): 15,800 to 16,930, by the 150 that
// budget was raised for the marketing consent box: 17,080, by exactly the
// budget of terms.js (2,970): 20,050, and by 60 for market rules: 20,110.
export const total = 20110;
export function sizes(code) {
  return { raw: Buffer.byteLength(code), gzip: gzipSync(code).length };
}
// Throws with the first broken limit. files maps asset name to built code.
export function checkBudget(files) {
  let all = 0,
    first = 0;
  for (const [name, code] of Object.entries(files)) {
    const limit = budget[name];
    if (!limit) throw Error(name + ".js has no storefront size budget");
    const size = sizes(code);
    if (size.raw > limit.raw)
      throw Error(name + ".js exceeds its size budget before compression");
    if (size.gzip > limit.gzip)
      throw Error(name + ".js exceeds its compressed size budget");
    all += size.gzip;
    if (eager.includes(name)) first += size.gzip;
  }
  if (first > eagerTotal)
    throw Error("Block scripts exceed their combined compressed budget");
  if (all > total)
    throw Error("Storefront scripts exceed the total compressed budget");
  return { eager: first, total: all };
}
