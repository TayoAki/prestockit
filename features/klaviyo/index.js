// Klaviyo (parity rows 44, 77, 98, 100).
//
//  - List sync: consenting restock signups are subscribed to the list the
//    owner chose.
//  - Events for flows: Restock Signup, Back In Stock, Preorder Placed,
//    Preorder Delayed, Preorder Cancelled, with product properties.
//  - Delivery mode: per shop, buyer messages are handed to Klaviyo instead
//    of our mailer (events.js: klaviyoChannel, klaviyoSend).
//  - SMS marketing consent: collected at the text signup, subscribed at
//    Klaviyo, opt-outs mirrored both ways, restock events for SMS flows
//    (sms.js).
//
// The engine (outbox, retry, error state, privacy hooks) is shared with
// omnisend and mailchimp: see ../_marketing/README.md.
import { z } from "zod";
import { marketingFeature } from "../_marketing/core.js";
import { provider } from "./api.js";
import {
  defaults,
  releaseRestock,
  settingsFor,
  signupEvents,
} from "./events.js";
import {
  events,
  expireOrders,
  migrateOrders,
  processOrders,
  webhooks,
} from "./orders.js";
import {
  eraseSmsCustomer,
  expireSms,
  forgetSmsShop,
  migrateSms,
  smsProxy,
  smsTick,
  smsView,
} from "./sms.js";

const feature = marketingFeature({
  name: "klaviyo",
  flag: "FEATURE_KLAVIYO",
  provider,
  extra: {
    settings: {
      // Send flow-trigger events at all.
      events: z.boolean().optional(),
      // "consented": only buyers with a marketing consent record become
      // Klaviyo profiles. "all": every buyer, for transactional flows.
      scope: z.enum(["consented", "all"]).optional(),
      // "app": our mailer sends buyer messages. "klaviyo": Klaviyo does.
      delivery: z.enum(["app", "klaviyo"]).optional(),
      // Show the SMS marketing consent box on the text signup form.
      smsMarketing: z.boolean().optional(),
    },
    defaults,
    // Klaviyo delivery is refused until the built-in mailer is wired to
    // klaviyoChannel(). Otherwise both would send and buyers get two emails.
    validate: (ctx, settings) =>
      settings.delivery === "klaviyo" && ctx.env.KLAVIYO_DELIVERY !== "1"
        ? "delivery_unavailable"
        : undefined,
    view: (ctx) => ({
      deliveryAvailable: ctx.env.KLAVIYO_DELIVERY === "1",
      sms: smsView(ctx.d, ctx.shop),
    }),
    migrate(db) {
      migrateOrders(db);
      migrateSms(db);
    },
    webhooks,
    events,
    signup: signupEvents,
    // Under "consented", an event is only sent while the buyer still has a
    // consent record. Unknown settings count as "consented".
    consentKinds: (ctx) =>
      settingsFor(ctx.d, ctx.shop)?.scope === "all" ? [] : ["event"],
    async tick(ctx) {
      releaseRestock(ctx.d, ctx.shop);
      await processOrders(ctx);
      await smsTick(ctx);
    },
    expire(ctx) {
      const orders = expireOrders(ctx.d, ctx.shop, ctx.now) === true;
      return expireSms(ctx.d, ctx.shop, ctx.now) || orders;
    },
    eraseCustomer: eraseSmsCustomer,
    disconnect(ctx) {
      forgetSmsShop(ctx.d, ctx.shop);
      ctx.d.run("DELETE FROM klaviyo_inbox WHERE shop=?", ctx.shop);
      ctx.d.run("DELETE FROM klaviyo_schedule WHERE shop=?", ctx.shop);
    },
    eraseOrder(ctx, orderId) {
      ctx.d.run(
        "DELETE FROM klaviyo_inbox WHERE shop=? AND order_id=?",
        ctx.shop,
        orderId,
      );
      ctx.d.run(
        "DELETE FROM klaviyo_schedule WHERE shop=? AND order_id=?",
        ctx.shop,
        orderId,
      );
    },
  },
});

// Storefront routes for the SMS marketing consent box.
export default { ...feature, proxy: smsProxy };
