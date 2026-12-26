// Languages. See docs/translations.md.
//
// - t.js: t(locale, key, vars) and the 24 string tables for buyer-facing
//   server copy (emails, withdrawal page, preorder portal).
// - adapt.js: Shopify Translate & Adapt integration for merchant-written
//   mail copy.
// - buyer.js: which language a buyer notification is written in (signup,
//   order, customer, shop, in that order), and the two tables that hold a
//   language code.
// - notify.js: the wording of the feature mailers in the 21 languages beyond
//   English, French and Spanish.
// - With FEATURE_I18N=1 the withdrawal page, the remembered buyer language
//   and the mail design languages widen from three languages to all of them,
//   and every buyer notification is written in the buyer's language.
import { z } from "zod";
import {
  fetchTranslations,
  migrateAdapt,
  reconcile,
  status,
  sync,
} from "./adapt.js";
import {
  eraseBuyerLanguages,
  expireNotices,
  migrateBuyer,
  refreshShopLanguage,
} from "./buyer.js";
import {
  activate,
  legacyLocales,
  locales,
  machineTranslated,
  reset,
} from "./t.js";

export {
  dir,
  escapeHtml,
  keys,
  legacyLocales,
  locales,
  machineTranslated,
  negotiate,
  pageAttributes,
  resolveLocale,
  t,
  tHtml,
  tText,
} from "./t.js";

const syncInput = z.strictObject({ action: z.literal("i18nAdaptSync") });

export default {
  name: "i18n",
  flag: "FEATURE_I18N",
  migrate(db) {
    // Runs for every built application, before routes(). An application
    // built with the flag off therefore resets the page languages.
    reset();
    migrateAdapt(db);
    migrateBuyer(db);
  },
  // No public route. This hook runs once per built application, only with
  // the flag on, which is what turns the wider language list on.
  routes(router, ctx) {
    activate(ctx.d);
  },
  actions: {
    // Publishes merchant-written mail copy to Shopify. Owner only, like the
    // template editor it mirrors.
    i18nAdaptSync: {
      owner: true,
      async handler(ctx) {
        syncInput.parse(ctx.body);
        return sync(ctx.d, ctx.shop, ctx.env, ctx.g, ctx.now);
      },
    },
  },
  load(ctx) {
    return {
      languages: locales.length,
      // The codes, for any panel that offers a language choice.
      locales,
      reviewed: legacyLocales,
      machine: machineTranslated,
      owner: !!ctx.staff.owner,
      adapt: ctx.staff.owner ? status(ctx.d, ctx.shop, ctx.env) : null,
    };
  },
  async tick(ctx) {
    // The shop's primary language, the last fallback of every buyer
    // notification. Read at most once an hour. It never fails the pass.
    try {
      await refreshShopLanguage(ctx.d, ctx.shop, ctx.g, ctx.now);
    } catch {
      // Tried again on the next pass.
    }
    try {
      await reconcile(ctx.d, ctx.shop, ctx.g, ctx.now);
    } catch {
      // A read failed. The rows stay pending and the next pass reads again.
      return;
    }
    await fetchTranslations(ctx.d, ctx.shop, ctx.env, ctx.g, ctx.now);
  },
  erase: {
    // These tables hold merchant-written copy and language codes, never an
    // address, a name or an order, and cascade from stores. The explicit delete covers a database restored
    // without foreign keys.
    shop(ctx) {
      for (const table of ["i18n_adapt", "i18n_adapt_fetch"])
        ctx.d.run("delete from " + table + " where shop=?", ctx.shop);
      ctx.d.run("delete from mail_translations where shop=?", ctx.shop);
      eraseBuyerLanguages(ctx.d, ctx.shop);
    },
  },
  // Translated copy that Shopify has not confirmed again for 30 days is
  // dropped, flag on or off, so mail never uses copy the merchant can no
  // longer see or correct once the feature is switched off.
  expire(ctx) {
    // A language code remembered for one notification, 30 days.
    const more = expireNotices(ctx.d, ctx.shop, ctx.now);
    return (
      ctx.d.run(
        `delete from mail_translations where shop=? and rowid in (
           select rowid from mail_translations where shop=? and fetched<=? limit 500)`,
        ctx.shop,
        ctx.shop,
        ctx.now - 30 * 86400000,
      ).changes === 500 || more
    );
  },
  panel: "panel.html",
};
