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
//
// To add a capability: keep stock.js lean, put optional code in its own
// asset that loads only when its block or setting is used, give it a budget
// here, and update the totals below. Raising a number needs the same
// justification in this comment.
//
//                 raw    gzip   (built 2026-12-26: raw / gzip)
export const budget = {
  stock: { raw: 10000, gzip: 3950 }, //   9,941 / 3,932
  cards: { raw: 10000, gzip: 2400 }, //   5,161 / 2,368
  review: { raw: 10000, gzip: 3850 }, //   8,522 / 3,848
  signup: { raw: 1500, gzip: 750 }, //    1,393 /   708
  quick: { raw: 10000, gzip: 4850 }, //   9,901 / 3,920
  sms: { raw: 2400, gzip: 1130 }, //    2,286 / 1,091
};
// Theme Check enforces 10,000 raw bytes per script named in a block
// schema. The quick dialog markup and fallback copy live in a shared
// Liquid template. The stock and quick scripts use a local block reference
// in long methods so the minifier can shorten repeated element references.
// The three original block scripts cost 10,148 gzip bytes in total.
// A collection page with both badges and quick cards loads 6,288 gzip bytes.
export const eager = ["stock", "cards", "review", "quick"];
export const eagerTotal = 15050;
// Everything in the assets directory, including on-demand scripts. It grew
// by exactly the budget of sms.js (1,130): 15,800 to 16,930.
export const total = 16930;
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
