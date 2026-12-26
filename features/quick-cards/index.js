// Storefront hints for the "Quick preorder and restock" theme blocks
// (collection cards, featured product, quick view). Parity rows 46, 87, 88.
//
// Two read-only app-proxy routes. They return public catalog facts only:
// which products on a page have something to preorder or a sold-out variant
// with alerts, and the variant list of one product. They store nothing and
// never see a buyer. Eligibility at purchase time stays with the built-in
// /proxy/cart, /proxy/status and /proxy/subscribe routes, which the block
// calls before it sells or signs anyone up.
import { z } from "zod";
import { rateLimit } from "express-rate-limit";
import { publicPlans } from "../../campaigns.js";

// The same test the built-in storefront routes use before offering alerts.
function mailReady(env, shop) {
  return Boolean(
    (env.localInbox && shop === "themelizard.myshopify.com") ||
    (env.RESEND_API_KEY &&
      env.MAIL_FROM &&
      (env.NODE_ENV === "production" ||
        z.email().safeParse(env.QA_INBOX).success)),
  );
}

const stateInput = z.strictObject({
  version: z.literal(1),
  handles: z
    .array(
      z
        .string()
        .min(1)
        .max(255)
        .regex(/^[^\s/?#]+$/u),
    )
    .min(1)
    .max(25)
    .refine((xs) => new Set(xs).size === xs.length),
});
const optionsInput = z.strictObject({
  version: z.literal(1),
  product: z.string().regex(/^[1-9][0-9]{0,23}$/),
});
const variantLimit = 50; // The built-in /proxy/cart accepts 50 variants.

// The catalog must be as fresh as the built-in cart route demands.
function ready(d, shop, now) {
  return Boolean(
    d.one(
      `SELECT 1 FROM catalog_health h JOIN stores s USING(shop)
       WHERE shop=? AND h.state='ready' AND h.completed BETWEEN ? AND ?
       AND s.dirty=0`,
      shop,
      now - 600000,
      now,
    ),
  );
}

export function cardState(d, env, shop, body, now = Date.now()) {
  const { handles } = stateInput.parse(body);
  if (!ready(d, shop, now)) return null;
  const rows = d.all(
    `SELECT c.handle,i.product_gid,i.plan,i.planonly,i.stock,
       r.id IS NOT NULL AS owned,p.id IS NOT NULL AS pending,
       coalesce(a.enabled,1) AS enabled
     FROM catalog_meta c JOIN items i ON i.shop=c.shop AND i.id=c.id
     LEFT JOIN protections r ON r.shop=i.shop AND r.id=i.id
     LEFT JOIN pending_plans p ON p.shop=i.shop AND p.id=i.id
     LEFT JOIN alert_preferences a ON a.shop=i.shop AND a.id=i.id
     WHERE c.shop=? AND i.url IS NOT NULL AND i.product_gid IS NOT NULL
       AND c.handle IN (${handles.map(() => "?").join(",")})`,
    shop,
    ...handles,
  );
  const mail = mailReady(env, shop);
  const products = new Map();
  for (const row of rows) {
    const product = row.product_gid.split("/").pop();
    const entry = products.get(row.handle) ?? {
      handle: row.handle,
      product,
      preorder: false,
      alert: false,
    };
    // A handle that maps to two products is ambiguous: say nothing about it.
    if (entry.product !== product) entry.conflict = true;
    // The same rule as mode "alert" in /proxy/cart.
    if (
      mail &&
      !row.pending &&
      !row.plan &&
      !row.owned &&
      !row.planonly &&
      row.stock != null &&
      row.stock <= 0 &&
      row.enabled
    )
      entry.alert = true;
    products.set(row.handle, entry);
  }
  const live = new Set(
    publicPlans(
      d,
      shop,
      [...products.values()].map((entry) => entry.product),
      now,
    ).map((row) => row.product_gid.split("/").pop()),
  );
  return {
    serverNow: now,
    products: handles
      .map((handle) => products.get(handle))
      .filter((entry) => entry && !entry.conflict)
      .map(({ handle, product, alert }) => ({
        handle,
        product,
        preorder: live.has(product),
        alert,
      }))
      .filter((entry) => entry.preorder || entry.alert),
  };
}

export function productOptions(d, shop, body) {
  const { product } = optionsInput.parse(body);
  const rows = d.all(
    `SELECT i.id,c.options,c.handle FROM items i
     JOIN catalog_meta c ON c.shop=i.shop AND c.id=i.id
     WHERE i.shop=? AND i.product_gid=? AND i.url IS NOT NULL
     ORDER BY length(i.id),i.id LIMIT ?`,
    shop,
    "gid://shopify/Product/" + product,
    variantLimit + 1,
  );
  if (!rows.length) return null;
  return {
    product,
    handle: rows[0].handle,
    // More variants than one dialog can verify: the block sends the buyer to
    // the product page instead of offering a partial list.
    more: rows.length > variantLimit,
    variants: rows.slice(0, variantLimit).map((row) => {
      let options = [];
      try {
        options = JSON.parse(row.options || "[]");
      } catch {
        options = [];
      }
      const values = (Array.isArray(options) ? options : [])
        .map((option) => option?.value)
        .filter((value) => typeof value === "string" && value);
      return {
        id: row.id,
        title:
          values.length === 1 && values[0] === "Default Title"
            ? ""
            : values.join(" / ").slice(0, 200),
      };
    }),
  };
}

export default {
  name: "quick-cards",
  flag: "FEATURE_QUICK_CARDS",
  proxy(router, ctx) {
    const limit = (max) =>
      rateLimit({
        windowMs: 60000,
        limit: max,
        keyGenerator: (req) => req.query.shop,
      });
    router.post("/state", limit(1200), (req, res) => {
      res.set("Cache-Control", "no-store");
      const result = cardState(ctx.d, ctx.env, req.query.shop, req.body);
      if (!result) return res.sendStatus(503);
      res.json(result);
    });
    router.post("/options", limit(600), (req, res) => {
      res.set("Cache-Control", "no-store");
      const result = productOptions(ctx.d, req.query.shop, req.body);
      if (!result) return res.sendStatus(404);
      res.json(result);
    });
  },
};
