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
// in its dialog. cards.js fits its budget. review.js had 2 bytes left, so
// its limit rose by 30: 3,850 to 3,880.
//
// Theme Check enforces 10,000 raw bytes per script named in a block
// schema. The quick dialog markup and fallback copy live in a shared
// Liquid template (snippets/quick-dialog.liquid), which took quick.js from
// 12,455 raw bytes to under that limit; with the market rules it is built at
// 9,973. The stock and quick scripts use a local block reference in long
// methods so the minifier can shorten repeated element references.
//
// Each limit is the smallest round number that fits the built size: tens
// for gzip, hundreds for raw. Both totals below are the sums of the
// per-asset gzip budgets.
//
//                 raw    gzip   (built 2026-12-26: raw / gzip)
export const budget = {
  stock: { raw: 10000, gzip: 3940 }, //   9,941 / 3,932
  cards: { raw: 5200, gzip: 2400 }, //    5,189 / 2,393
  review: { raw: 8600, gzip: 3880 }, //   8,550 / 3,875
  signup: { raw: 1400, gzip: 710 }, //    1,393 /   708
  quick: { raw: 10000, gzip: 3990 }, //   9,973 / 3,988
  sms: { raw: 3000, gzip: 1240 }, //    2,907 / 1,232
  terms: { raw: 6000, gzip: 2930 }, //    5,997 / 2,921
};
// Scripts a block's schema loads on its own page type: 14,188 gzip bytes
// built. The three original block scripts (stock, cards, review) cost
// 10,200. quick.js loads only where a merchant adds a quick block: a
// collection page with both badges and quick cards loads 6,381.
export const eager = ["stock", "cards", "review", "quick"];
export const eagerTotal = 14210;
// Everything in the assets directory, including the on-demand scripts
// signup.js, sms.js and terms.js: 19,049 gzip bytes built.
export const total = 19090;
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
