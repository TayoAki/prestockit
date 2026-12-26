// Shopify Markets rules: per-market preorder availability, ship date and
// wording, per-market restock signup and language, per-market alert rules.
//
// What is enforced and what is presentation (also in README.md):
// - The storefront passes the buyer's country in the proxy path. The server
//   resolves the market and decides what the widget may show. The country is
//   a claim by the browser, so this layer is presentation.
// - The shop metafield holds the published country rules. Shopify does not
//   support the validation Function for preorder checkouts, so a confirmed
//   write cannot establish a purchase restriction.
import { z } from "zod";
import { recipientDigest } from "../../alerts.js";
import {
  countriesOf,
  countryCode,
  decide,
  languages,
  marketFor,
  marketLink,
  notes,
  shipDate,
  validDate,
} from "./rules.js";
import { guardRow, syncGuard } from "./guard.js";
import { signupGate } from "./gate.js";
import { publicPlans } from "../../campaigns.js";

const keyPattern = /^[a-z0-9][a-z0-9-]{0,39}$/;
const maxMarkets = 50;
const signupLifetime = 400 * 86400000;

const defaults = {
  guard: 0,
  unknown_preorder: 1,
  unknown_signup: 1,
  unknown_alerts: 1,
  pos_country: null,
};
export function settingsFor(d, shop) {
  return (
    d.one(
      "select guard,unknown_preorder,unknown_signup,unknown_alerts,pos_country from markets_settings where shop=?",
      shop,
    ) ?? defaults
  );
}
function marketsOf(d, shop) {
  return d.all("select * from markets_markets where shop=? order by key", shop);
}
function offerRule(d, shop, market, id) {
  if (!market || !/^\d+$/.test(String(id ?? ""))) return null;
  return d.one(
    "select preorder,eta from markets_offers where shop=? and market=? and id=?",
    shop,
    market.key,
    String(id),
  );
}

// The server-side decision for one buyer country and, optionally, one
// variant. Exported for the integration points listed in README.md.
export function marketDecision(d, shop, country, id) {
  const settings = settingsFor(d, shop);
  const market = marketFor(marketsOf(d, shop), country);
  const offer = offerRule(d, shop, market, id);
  return { market, offer, rule: decide(settings, market, offer) };
}

// The same decision for many variants of one request (a collection page, a
// cart): the market and its exceptions are read once.
export function marketView(d, shop, country) {
  const settings = settingsFor(d, shop);
  const market = marketFor(marketsOf(d, shop), country);
  const offers = new Map(
    market
      ? d
          .all(
            "select id,preorder,eta from markets_offers where shop=? and market=?",
            shop,
            market.key,
          )
          .map((row) => [row.id, row])
      : [],
  );
  const offer = (id) => offers.get(String(id)) ?? null;
  return {
    market,
    offer,
    rule: (id) => decide(settings, market, id == null ? null : offer(id)),
    eta: (id, base) => shipDate(base, market, offer(id)),
  };
}

// Whether alerts.js consults alertPlan before it sends. It does: an alert
// whose market has alerts switched off is held back, and every other alert
// links to its market's storefront and currency. markets.test.mjs fails if
// this and the call in alerts.js ever disagree.
export const alertRulesApplied = true;

// Alert rule for one stored alert: whether its market still receives
// alerts, and the link and language for that market. The link carries the
// market's storefront address (or the buyer's country) and its currency. A
// signup with no recorded market follows the "other countries" default and
// keeps the shop's own link.
export function alertPlan(d, shop, code) {
  const settings = settingsFor(d, shop);
  const signup = d.one(
    "select market,country from markets_signups where shop=? and code=?",
    shop,
    code,
  );
  const markets = marketsOf(d, shop);
  const market = signup
    ? (markets.find((m) => m.key === signup.market) ??
      marketFor(markets, signup.country))
    : null;
  const rule = decide(settings, market, null);
  const item = d.one(
    "select i.id,i.url from alerts a join items i using(shop,id) where a.shop=? and a.code=?",
    shop,
    code,
  );
  return {
    send: rule.alerts,
    market: market?.key ?? null,
    currency: market?.currency ?? null,
    language: rule.language,
    url: item?.url
      ? marketLink(item.url, item.id, market, signup?.country)
      : null,
  };
}

function view(market) {
  return {
    key: market.key,
    name: market.name,
    countries: countriesOf(market),
    currency: market.currency,
    url: market.url,
    preorder: market.preorder === 1,
    delayDays: market.delay_days,
    signup: market.signup === 1,
    alerts: market.alerts === 1,
    language: market.language,
    notes: {
      en: market.note_en,
      fr: market.note_fr,
      es: market.note_es,
    },
    source: market.source,
  };
}

const note = z
  .string()
  .max(160)
  .transform((text) => text.replace(/\s+/g, " ").trim());
const saveInput = z.strictObject({
  action: z.literal("marketsSave"),
  key: z.string().regex(keyPattern).optional(),
  name: z.string().trim().min(1).max(60),
  countries: z
    .array(z.string().regex(/^[A-Z]{2}$/))
    .max(250)
    .refine((list) => new Set(list).size === list.length),
  currency: z
    .string()
    .regex(/^[A-Z]{3}$/)
    .nullable()
    .default(null),
  url: z
    .url({ protocol: /^https$/ })
    .max(200)
    .refine((value) => {
      const url = new URL(value);
      return !url.username && !url.password && !url.search && !url.hash;
    })
    .nullable()
    .default(null),
  preorder: z.boolean(),
  delayDays: z.number().int().min(0).max(365),
  signup: z.boolean(),
  alerts: z.boolean(),
  language: z.enum(languages).nullable(),
  notes: z.strictObject({ en: note, fr: note, es: note }),
});
const deleteInput = z.strictObject({
  action: z.literal("marketsDelete"),
  key: z.string().regex(keyPattern),
});
const settingsInput = z.strictObject({
  action: z.literal("marketsSettings"),
  guard: z.boolean(),
  unknown: z.strictObject({
    preorder: z.boolean(),
    signup: z.boolean(),
    alerts: z.boolean(),
  }),
  // The country of in-person signups (Shopify POS). Absent keeps the saved
  // one, null clears it.
  posCountry: z
    .string()
    .regex(/^[A-Z]{2}$/)
    .nullable()
    .optional(),
});
const offerInput = z.strictObject({
  action: z.literal("marketsOffer"),
  market: z.string().regex(keyPattern),
  id: z.string().regex(/^[1-9]\d{0,23}$/),
  preorder: z.boolean().nullable(),
  eta: z.string().refine(validDate).nullable(),
});
const bare = (action) => z.strictObject({ action: z.literal(action) });

function slug(d, shop, name) {
  const base =
    name
      .normalize("NFKD")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "market";
  for (let n = 0; n < 100; n++) {
    const key = n ? base + "-" + n : base;
    if (
      !d.one("select 1 from markets_markets where shop=? and key=?", shop, key)
    )
      return key;
  }
  throw Error("No free market key");
}
function taken(d, shop, countries, except) {
  for (const market of marketsOf(d, shop)) {
    if (market.key === except) continue;
    const clash = countriesOf(market).find((code) => countries.includes(code));
    if (clash) return clash;
  }
}

// Region markets with their countries, base currency and storefront root.
// Needs the read_markets scope. See README.md: the field names follow the
// 2026-10 Admin API reference and were not exercised against a live shop.
//
// Shopify refuses any single query whose requested cost is above 1,000
// points, and that cost is sized by the `first` arguments before anything
// runs. Markets are therefore listed in pages without their regions (about
// 180 points a page), and the regions of each market are read on their own
// (about 260 points a page). markets.test.mjs estimates both.
export const importQuery = `query MarketsImport($after:String){markets(first:25,after:$after){pageInfo{hasNextPage endCursor} nodes{id handle name status currencySettings{baseCurrency{currencyCode}} webPresences(first:1){nodes{rootUrls{locale url}}}}}}`;
export const importRegionsQuery = `query MarketsImportRegions($id:ID!,$after:String){market(id:$id){conditions{regionsCondition{regions(first:250,after:$after){pageInfo{hasNextPage endCursor} nodes{... on MarketRegionCountry{code}}}}}}}`;
const importPages = 4; // 100 markets listed, 1,000 regions per market.

async function readMarkets(g) {
  const nodes = [];
  let after = null;
  for (let page = 0; page < importPages; page++) {
    const { markets } = await g(importQuery, { after });
    nodes.push(...(markets?.nodes ?? []));
    after = markets?.pageInfo?.hasNextPage ? markets.pageInfo.endCursor : null;
    if (!after) break;
  }
  const out = [];
  for (const node of nodes) {
    const codes = [];
    if (typeof node?.id === "string") {
      let cursor = null;
      for (let page = 0; page < importPages; page++) {
        const regions = (
          await g(importRegionsQuery, { id: node.id, after: cursor })
        ).market?.conditions?.regionsCondition?.regions;
        codes.push(...(regions?.nodes ?? []).map((region) => region?.code));
        cursor = regions?.pageInfo?.hasNextPage
          ? regions.pageInfo.endCursor
          : null;
        if (!cursor) break;
      }
    }
    out.push({ node, codes });
  }
  return out;
}

async function importMarkets(ctx) {
  let found;
  try {
    // Everything is read before anything is stored.
    found = await readMarkets(ctx.g);
  } catch (error) {
    // "scope": Shopify refused access (read_markets is not granted).
    // "unavailable": any other failure, worth trying again.
    return {
      ok: false,
      reason: error?.name === "ShopifyScopeDenied" ? "scope" : "unavailable",
    };
  }
  const { d, shop, now } = ctx;
  let imported = 0;
  let skipped = 0;
  for (const { node, codes } of found) {
    const countries = [
      ...new Set(codes.map(countryCode).filter(Boolean)),
    ].sort();
    const name = String(node?.name ?? "")
      .trim()
      .slice(0, 60);
    if (!countries.length || !name || typeof node?.id !== "string") {
      skipped++;
      continue;
    }
    const existing = d.one(
      "select key from markets_markets where shop=? and gid=?",
      shop,
      node.id,
    );
    if (taken(d, shop, countries, existing?.key)) {
      skipped++;
      continue;
    }
    const code = node.currencySettings?.baseCurrency?.currencyCode;
    const currency = /^[A-Z]{3}$/.test(code ?? "") ? code : null;
    let url = node.webPresences?.nodes?.[0]?.rootUrls?.[0]?.url ?? null;
    if (typeof url !== "string" || !/^https:\/\/[^\s?#@]{1,190}$/.test(url))
      url = null;
    if (existing)
      d.run(
        "update markets_markets set name=?,countries=?,currency=?,url=?,updated=? where shop=? and key=?",
        name,
        JSON.stringify(countries),
        currency,
        url,
        now,
        shop,
        existing.key,
      );
    else {
      if (marketsOf(d, shop).length >= maxMarkets) {
        skipped++;
        continue;
      }
      d.run(
        `insert into markets_markets(shop,key,name,countries,currency,url,source,gid,updated)
         values(?,?,?,?,?,?,'shopify',?,?)`,
        shop,
        slug(d, shop, String(node.handle || name)),
        name,
        JSON.stringify(countries),
        currency,
        url,
        node.id,
        now,
      );
    }
    imported++;
  }
  return { ok: true, imported, skipped };
}

// Remember the market of the alert that a signup just created: the active
// alert for this variant and address that is no older than `since`. Called
// by the market path below and, for a request that waited for the buyer's
// confirmation, by features/signup when the buyer confirms. Does nothing
// with the flag off or without the tables.
export function recordSignupMarket(d, env, shop, signup) {
  const { id, email, market, country, since } = signup;
  if (
    env.FEATURE_MARKETS !== "1" ||
    typeof email !== "string" ||
    !/^\d+$/.test(String(id ?? "")) ||
    !d.one(
      "select 1 from sqlite_master where type='table' and name='markets_signups'",
    )
  )
    return false;
  const alert = d.one(
    "select code from alerts where shop=? and id=? and recipient=? and sent is null and created>=?",
    shop,
    String(id),
    recipientDigest(env.DATA_KEY, shop, email),
    since,
  );
  if (!alert) return false;
  d.run(
    `insert into markets_signups(shop,code,market,country,created) values(?,?,?,?,?)
     on conflict(shop,code) do update set market=excluded.market,country=excluded.country`,
    shop,
    alert.code,
    typeof market === "string" ? market : "",
    typeof country === "string" ? country : "",
    since,
  );
  return true;
}

// Built-in storefront routes a market path may stand in front of.
const forwarded = new Set([
  "status",
  "cart",
  "badges",
  "subscribe",
  "withdraw",
]);

function closeStatus(body, market, rule, offer) {
  // The version 1 contract answers {} for anything it does not manage.
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  const out = { ...body };
  const closed = [];
  if (typeof out.plan === "string") {
    if (!rule.preorder) {
      closed.push("preorder");
      delete out.plan;
      delete out.eta;
      delete out.ends;
      delete out.serverNow;
      if (out.mode) out.mode = "blocked";
    } else out.eta = shipDate(out.eta, market, offer);
  }
  if (out.mail === true && !rule.signup) {
    closed.push("signup");
    out.mail = false;
    delete out.signup;
    delete out.requestedUnits;
    if (out.mode === "alert") out.mode = "native";
  }
  if ("mode" in out || "mail" in out) {
    const wording = notes(market);
    out.market = {
      key: rule.key,
      closed,
      ...(wording ? { notes: wording } : {}),
    };
  }
  return out;
}

export default {
  name: "markets",
  flag: "FEATURE_MARKETS",

  migrate(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS markets_settings(
        shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
        guard INTEGER NOT NULL DEFAULT 0,
        unknown_preorder INTEGER NOT NULL DEFAULT 1,
        unknown_signup INTEGER NOT NULL DEFAULT 1,
        unknown_alerts INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS markets_markets(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        key TEXT NOT NULL,
        name TEXT NOT NULL,
        countries TEXT NOT NULL DEFAULT '[]',
        currency TEXT,
        url TEXT,
        preorder INTEGER NOT NULL DEFAULT 1,
        delay_days INTEGER NOT NULL DEFAULT 0,
        signup INTEGER NOT NULL DEFAULT 1,
        alerts INTEGER NOT NULL DEFAULT 1,
        language TEXT,
        note_en TEXT NOT NULL DEFAULT '',
        note_fr TEXT NOT NULL DEFAULT '',
        note_es TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'manual',
        gid TEXT,
        updated INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(shop,key));
      CREATE TABLE IF NOT EXISTS markets_offers(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        market TEXT NOT NULL,
        id TEXT NOT NULL,
        preorder INTEGER,
        eta TEXT,
        PRIMARY KEY(shop,market,id),
        FOREIGN KEY(shop,market) REFERENCES markets_markets(shop,key) ON DELETE CASCADE);
      CREATE TABLE IF NOT EXISTS markets_signups(
        shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        code TEXT NOT NULL,
        market TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        created INTEGER NOT NULL,
        PRIMARY KEY(shop,code));
      CREATE TABLE IF NOT EXISTS markets_guard(
        shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
        wanted TEXT NOT NULL,
        sent_doc TEXT,
        state TEXT NOT NULL,
        changed INTEGER NOT NULL DEFAULT 0,
        sent INTEGER,
        checked INTEGER);
    `);
    if (
      !db
        .prepare("pragma table_info(markets_settings)")
        .all()
        .some((column) => column.name === "pos_country")
    )
      db.exec("ALTER TABLE markets_settings ADD COLUMN pos_country TEXT");
  },

  actions: {
    marketsSave: {
      handler(ctx) {
        const input = saveInput.parse(ctx.body);
        const { d, shop, now } = ctx;
        const existing =
          input.key &&
          d.one(
            "select key from markets_markets where shop=? and key=?",
            shop,
            input.key,
          );
        if (input.key && !existing) return { ok: false, reason: "missing" };
        if (!existing && marketsOf(d, shop).length >= maxMarkets)
          return { ok: false, reason: "limit" };
        const clash = taken(d, shop, input.countries, input.key);
        if (clash)
          return { ok: false, reason: "country_taken", country: clash };
        const key = input.key ?? slug(d, shop, input.name);
        d.run(
          `insert into markets_markets(shop,key,name,countries,currency,url,preorder,
             delay_days,signup,alerts,language,note_en,note_fr,note_es,updated)
           values(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           on conflict(shop,key) do update set name=excluded.name,
             countries=excluded.countries,currency=excluded.currency,url=excluded.url,
             preorder=excluded.preorder,delay_days=excluded.delay_days,
             signup=excluded.signup,alerts=excluded.alerts,language=excluded.language,
             note_en=excluded.note_en,note_fr=excluded.note_fr,note_es=excluded.note_es,
             updated=excluded.updated`,
          shop,
          key,
          input.name,
          JSON.stringify([...input.countries].sort()),
          input.currency,
          input.url,
          input.preorder ? 1 : 0,
          input.delayDays,
          input.signup ? 1 : 0,
          input.alerts ? 1 : 0,
          input.language,
          input.notes.en,
          input.notes.fr,
          input.notes.es,
          now,
        );
        return { ok: true, key };
      },
    },
    marketsDelete: {
      handler(ctx) {
        const { key } = deleteInput.parse(ctx.body);
        ctx.d.run(
          "delete from markets_markets where shop=? and key=?",
          ctx.shop,
          key,
        );
        return { ok: true };
      },
    },
    marketsSettings: {
      handler(ctx) {
        const { guard, unknown, posCountry } = settingsInput.parse(ctx.body);
        ctx.d.run(
          `insert into markets_settings(shop,guard,unknown_preorder,unknown_signup,unknown_alerts,pos_country)
           values(?,?,?,?,?,?) on conflict(shop) do update set guard=excluded.guard,
             unknown_preorder=excluded.unknown_preorder,
             unknown_signup=excluded.unknown_signup,
             unknown_alerts=excluded.unknown_alerts,
             pos_country=excluded.pos_country`,
          ctx.shop,
          guard ? 1 : 0,
          unknown.preorder ? 1 : 0,
          unknown.signup ? 1 : 0,
          unknown.alerts ? 1 : 0,
          posCountry === undefined
            ? settingsFor(ctx.d, ctx.shop).pos_country
            : posCountry,
        );
        return { ok: true };
      },
    },
    // A per-variant exception inside one market: open or close the offer
    // there, or give it its own (later) ship date.
    marketsOffer: {
      handler(ctx) {
        const input = offerInput.parse(ctx.body);
        const { d, shop } = ctx;
        if (
          !d.one(
            "select 1 from markets_markets where shop=? and key=?",
            shop,
            input.market,
          )
        )
          return { ok: false, reason: "missing" };
        if (input.preorder === null && input.eta === null) {
          d.run(
            "delete from markets_offers where shop=? and market=? and id=?",
            shop,
            input.market,
            input.id,
          );
          return { ok: true };
        }
        const item = d.one(
          "select eta from items where shop=? and id=?",
          shop,
          input.id,
        );
        if (!item) return { ok: false, reason: "unknown_variant" };
        if (input.eta && validDate(item.eta) && input.eta <= item.eta)
          return { ok: false, reason: "date_not_later" };
        if (
          !d.one(
            "select 1 from markets_offers where shop=? and market=? and id=?",
            shop,
            input.market,
            input.id,
          ) &&
          d.one("select count(*) n from markets_offers where shop=?", shop).n >=
            2000
        )
          return { ok: false, reason: "limit" };
        d.run(
          `insert into markets_offers(shop,market,id,preorder,eta) values(?,?,?,?,?)
           on conflict(shop,market,id) do update set preorder=excluded.preorder,eta=excluded.eta`,
          shop,
          input.market,
          input.id,
          input.preorder === null ? null : input.preorder ? 1 : 0,
          input.eta,
        );
        return { ok: true };
      },
    },
    // Reads Shopify Markets. Nothing is written to Shopify.
    marketsImport: {
      handler(ctx) {
        bare("marketsImport").parse(ctx.body);
        return importMarkets(ctx);
      },
    },
    // A deliberate new publication after a write could not be confirmed.
    marketsGuardPublish: {
      owner: true,
      handler(ctx) {
        bare("marketsGuardPublish").parse(ctx.body);
        const changed = ctx.d.run(
          `update markets_guard set state='pending',changed=? where shop=?
           and state in ('unconfirmed','failed')`,
          ctx.now,
          ctx.shop,
        ).changes;
        return { ok: true, queued: changed > 0 };
      },
    },
  },

  load(ctx) {
    const { d, shop } = ctx;
    const settings = settingsFor(d, shop);
    const guard = guardRow(d, shop);
    return {
      markets: marketsOf(d, shop).map(view),
      settings: {
        guard: settings.guard === 1,
        unknown: {
          preorder: settings.unknown_preorder === 1,
          signup: settings.unknown_signup === 1,
          alerts: settings.unknown_alerts === 1,
        },
        posCountry: settings.pos_country ?? null,
      },
      // A confirmed metafield write is not a checkout capability.
      preorderValidationSupported: false,
      guard: guard
        ? { state: guard.state, changed: guard.changed }
        : { state: "off" },
      offers: d
        .all(
          `select o.market,o.id,o.preorder,o.eta,i.title from markets_offers o
           left join items i on i.shop=o.shop and i.id=o.id
           where o.shop=? order by o.market,o.id limit 200`,
          shop,
        )
        .map((row) => ({
          market: row.market,
          id: row.id,
          title: row.title ?? null,
          preorder: row.preorder === null ? null : row.preorder === 1,
          eta: row.eta,
        })),
      alertRulesApplied,
      canEdit: ctx.staff.canEdit === true,
      owner: Boolean(ctx.staff.owner),
    };
  },

  // A block with "Apply market rules" on calls
  // <proxy>/f/markets/c/<country>/<route> in place of <proxy>/<route>. The
  // country comes from Liquid (localization.country.iso_code). The route it
  // stands in front of still does its own work: this layer narrows its
  // answer, it never widens it. Every block uses the same path, so the
  // product page, collection and featured badges, quick cards, the cart
  // review, the waitlist block and the text alert block get one answer.
  proxy(router, ctx) {
    // Hand the request to the route it stands in front of, which keeps its
    // own validation and rate limits. The proxy signature covers the query
    // string, which is unchanged.
    const handOn = (req, res, path) => {
      const query = req.url.includes("?")
        ? req.url.slice(req.url.indexOf("?"))
        : "";
      req.url = "/proxy/" + path + query;
      req.baseUrl = "";
      req.app.handle(req, res, (error) => {
        if (!res.headersSent) res.sendStatus(error ? 502 : 404);
      });
    };
    // Change a JSON answer on its way out.
    const narrow = (res, change) => {
      const json = res.json.bind(res);
      res.json = (answer) => {
        let out = answer;
        try {
          out = change(answer);
        } catch {
          // Never widen on a failure: answer what the version 1 contract
          // answers for anything it does not manage.
          console.error("Feature proxy failed", "markets", "narrow");
          out = {};
        }
        return json(out);
      };
    };
    // The buyer's storefront country, for every route behind this path.
    // Set here and nowhere else (gate.js reads it): a request that did not
    // come through the market path has none.
    router.use("/c/:country", (req, res, next) => {
      if (!req.marketContext)
        req.marketContext = { country: countryCode(req.params.country) };
      next();
    });
    // A signup through the market path. False when the market takes none.
    // Otherwise the market's language is applied and its key and country
    // are remembered for the alert: at once when the route creates one, and
    // through req.marketSignup when the request waits for the buyer's
    // confirmation (features/signup keeps it with the held request).
    const marketSignup = (req, res, country, body) => {
      const { d } = ctx;
      const shop = req.query.shop;
      if (!signupGate(d, ctx.env, shop, [country]).ok) return false;
      const { market, rule } = marketDecision(d, shop, country, body.id);
      // The market's language decides the language of the alert.
      if (rule.language) body.locale = rule.language;
      const started = Date.now();
      req.marketSignup = { key: market?.key ?? "", country: country ?? "" };
      const record = () => {
        if (res.statusCode !== 202) return;
        try {
          recordSignupMarket(d, ctx.env, shop, {
            id: body.id,
            email: body.email,
            market: market?.key ?? "",
            country: country ?? "",
            since: started,
          });
        } catch {
          // The signup itself already succeeded. Fixed text only.
          console.error("Feature proxy failed", "markets", "signup record");
        }
      };
      const json = res.json.bind(res);
      res.json = (answer) => {
        record();
        return json(answer);
      };
      const sendStatus = res.sendStatus.bind(res);
      res.sendStatus = (code) => {
        res.statusCode = code;
        record();
        return sendStatus(code);
      };
      return true;
    };
    // The signup form's own two routes (features/signup), which the
    // storefront reaches through the block's market path as well. Without
    // that feature the hand-on answers 404, as the plain path does.
    router.post("/c/:country/f/signup/:route", (req, res, next) => {
      const { route } = req.params;
      if (!["config", "subscribe"].includes(route) || req.marketsForwarded)
        return next();
      req.marketsForwarded = true;
      const country = countryCode(req.params.country);
      const body = req.body && typeof req.body === "object" ? req.body : {};
      if (route === "subscribe") {
        if (!marketSignup(req, res, country, body)) return res.sendStatus(409);
      } else {
        // The form's texts in the market's language, as the alert will be.
        const { rule } = marketDecision(ctx.d, req.query.shop, country);
        if (rule.language) body.locale = rule.language;
      }
      handOn(req, res, "f/signup/" + route);
    });
    // Any other feature's storefront route (quick cards, the waitlist
    // block, text alerts). The route itself asks gate.js before it stores a
    // signup. The quick card hints are narrowed here, because that feature
    // knows nothing about markets.
    router.all("/c/:country/f/:feature/*rest", (req, res, next) => {
      const { feature } = req.params;
      const rest = [].concat(req.params.rest ?? []).join("/");
      if (
        req.marketsForwarded ||
        feature === "markets" ||
        !/^[a-z][a-z0-9-]{0,39}$/.test(feature) ||
        !/^[\w.~-]+(\/[\w.~-]+)*$/.test(rest)
      )
        return next();
      req.marketsForwarded = true;
      const shop = req.query.shop;
      const country = countryCode(req.params.country);
      if (feature === "quick-cards" && rest === "state")
        narrow(res, (answer) => {
          if (!Array.isArray(answer?.products)) return answer;
          const view = marketView(ctx.d, shop, country);
          const signup = signupGate(ctx.d, ctx.env, shop, [country]).ok;
          const open = new Set(
            publicPlans(
              ctx.d,
              shop,
              answer.products
                .filter((entry) => entry?.preorder === true)
                .map((entry) => String(entry.product))
                .filter((id) => /^[1-9]\d{0,23}$/.test(id)),
              answer.serverNow,
            )
              .filter((row) => view.rule(row.id).preorder)
              .map((row) => row.product_gid.split("/").pop()),
          );
          return {
            ...answer,
            products: answer.products
              .map((entry) => ({
                ...entry,
                preorder: entry.preorder === true && open.has(entry.product),
                alert: entry.alert === true && signup,
              }))
              .filter((entry) => entry.preorder || entry.alert),
          };
        });
      handOn(req, res, "f/" + feature + "/" + rest);
    });
    router.post("/c/:country/:route", (req, res, next) => {
      const { route } = req.params;
      if (!forwarded.has(route) || req.marketsForwarded) return next();
      req.marketsForwarded = true;
      const shop = req.query.shop;
      const country = countryCode(req.params.country);
      const { d } = ctx;
      const body = req.body && typeof req.body === "object" ? req.body : {};

      if (route === "status") {
        const { market, offer, rule } = marketDecision(
          d,
          shop,
          country,
          body.id,
        );
        // The signup rule is the gate's: the form is hidden exactly when
        // the signup routes would refuse.
        rule.signup = signupGate(d, ctx.env, shop, [country]).ok;
        narrow(res, (answer) => closeStatus(answer, market, rule, offer));
      } else if (route === "cart") {
        narrow(res, (answer) => {
          if (!Array.isArray(answer?.variants)) return answer;
          const view = marketView(d, shop, country);
          const signup = signupGate(d, ctx.env, shop, [country]).ok;
          const wording = notes(view.market);
          return {
            ...answer,
            // The market wording, for a dialog that sells from this answer
            // (quick cards).
            market: {
              key: view.market?.key ?? null,
              ...(wording ? { notes: wording } : {}),
            },
            variants: answer.variants.map((line) => {
              // A market that takes no signups offers no alert form.
              if (line?.mode === "alert" && !signup)
                return { ...line, mode: "native" };
              if (line?.mode !== "preorder") return line;
              return view.rule(line.id).preorder
                ? { ...line, eta: view.eta(line.id, line.eta) }
                : { id: line.id, mode: "blocked" };
            }),
          };
        });
      } else if (route === "badges") {
        // The built-in answer is rebuilt from the same rows with the
        // market's decision per variant: a product whose every preorder
        // variant is closed here has no badge, one with some closed is
        // "partial", and the badge lasts until the market's ship date.
        narrow(res, (answer) => {
          if (
            !Array.isArray(answer?.badges) ||
            !Number.isSafeInteger(answer.serverNow)
          )
            return answer;
          const view = marketView(d, shop, country);
          const groups = new Map();
          for (const row of publicPlans(
            d,
            shop,
            answer.badges
              .map((badge) => String(badge?.product))
              .filter((id) => /^[1-9]\d{0,23}$/.test(id)),
            answer.serverNow,
          )) {
            if (!view.rule(row.id).preorder) continue;
            const product = row.product_gid.split("/").pop();
            const entry = groups.get(product) ?? {
              remaining: row.variant_count,
              ends: Infinity,
            };
            entry.remaining--;
            entry.ends = Math.min(
              entry.ends,
              Date.parse(view.eta(row.id, row.eta) + "T12:00Z"),
              row.ends ?? Infinity,
            );
            groups.set(product, entry);
          }
          const wording = notes(view.market);
          return {
            ...answer,
            badges: answer.badges
              .filter((badge) => groups.has(badge?.product))
              .map(({ product }) => {
                const { remaining, ends } = groups.get(product);
                return { product, partial: remaining > 0, ends };
              }),
            market: {
              key: view.market?.key ?? null,
              ...(wording ? { notes: wording } : {}),
            },
          };
        });
      } else if (route === "subscribe") {
        if (!marketSignup(req, res, country, body)) return res.sendStatus(409);
      }
      handOn(req, res, route);
    });
  },

  async tick(ctx) {
    await syncGuard(ctx, settingsFor(ctx.d, ctx.shop));
  },

  erase: {
    // The stores row is gone, so every table has already cascaded. These
    // deletes only matter if a cascade was ever skipped.
    shop(ctx) {
      for (const table of [
        "markets_signups",
        "markets_offers",
        "markets_markets",
        "markets_guard",
        "markets_settings",
      ])
        ctx.d.run("delete from " + table + " where shop=?", ctx.shop);
    },
    // The built-in erasure removes the buyer's alerts. Their market records
    // are keyed by the alert code, so removing orphans erases them too.
    customer(ctx) {
      ctx.d.run(
        `delete from markets_signups where shop=? and code not in
         (select code from alerts where shop=?)`,
        ctx.shop,
        ctx.shop,
      );
    },
  },

  // A market record lives exactly as long as its alert, and never longer
  // than 400 days.
  expire(ctx) {
    const { d, shop, now } = ctx;
    const removed = d.run(
      `delete from markets_signups where rowid in (
         select s.rowid from markets_signups s where s.shop=? and (s.created<? or
           not exists(select 1 from alerts a where a.shop=s.shop and a.code=s.code))
         limit 500)`,
      shop,
      now - signupLifetime,
    ).changes;
    return removed >= 500;
  },

  panel: "panel.html",
};
