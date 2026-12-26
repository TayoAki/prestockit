// App-owned product and variant metafields that mirror PreStockIt state, so
// the merchant's theme can read it in Liquid without calling us. The
// reserved namespace keeps the values writable by PreStockIt only, and for
// the same reason Shopify does not let another app read them (public access
// to app-owned metafields was removed in 2025). See docs/metafields.md. Every Shopify write records its intent first, is
// confirmed by reading Shopify, and is never repeated while unconfirmed.
import { z } from "zod";
import { publicPlans } from "../../campaigns.js";

export const namespace = "$app:prestockit";
const keys = ["preorder_active", "ship_date", "waitlist_enabled"];
const types = {
  preorder_active: "boolean",
  ship_date: "date",
  waitlist_enabled: "boolean",
};
const owners = ["PRODUCT", "PRODUCTVARIANT"];
const titles = {
  preorder_active: "PreStockIt preorder active",
  ship_date: "PreStockIt expected ship date",
  waitlist_enabled: "PreStockIt waitlist enabled",
};
const descriptions = {
  preorder_active:
    "True while a PreStockIt preorder offer is live. Display hint only.",
  ship_date:
    "Estimated ship date of the live preorder offer. Absent when no offer is live.",
  waitlist_enabled:
    "True when shoppers can ask for a restock email once this is sold out.",
};
// Per worker pass and shop. A metafieldsSet call accepts 25 metafields.
const batchOwners = 8;
const batchesPerPass = 5;
const scanProducts = 100;
const recheckDefinitions = 86400000;
const backoff = 600000;
const missing = 3600000;

const saveBody = z.strictObject({
  action: z.literal("metafieldsSave"),
  enabled: z.boolean(),
});

const readDefinitions = `query PreStockItDefinitions($namespace: String!) {
  product: metafieldDefinitions(first: 20, ownerType: PRODUCT, namespace: $namespace) { nodes { id key } }
  variant: metafieldDefinitions(first: 20, ownerType: PRODUCTVARIANT, namespace: $namespace) { nodes { id key } }
}`;
const createDefinition = `mutation PreStockItDefine($definition: MetafieldDefinitionInput!) {
  metafieldDefinitionCreate(definition: $definition) {
    createdDefinition { id key }
    userErrors { field message code }
  }
}`;
const deleteDefinition = `mutation PreStockItUndefine($id: ID!) {
  metafieldDefinitionDelete(id: $id, deleteAllAssociatedMetafields: true) {
    deletedDefinitionId
    userErrors { field message code }
  }
}`;
const fields = keys
  .map(
    (key) =>
      `${key}: metafield(namespace: $namespace, key: "${key}") { value }`,
  )
  .join(" ");
const readValues = `query PreStockItValues($ids: [ID!]!, $namespace: String!) {
  nodes(ids: $ids) {
    id
    ... on Product { ${fields} }
    ... on ProductVariant { ${fields} }
  }
}`;
const setValues = `mutation PreStockItSet($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) {
    metafields { key }
    userErrors { field message code }
  }
}`;
const deleteValues = `mutation PreStockItUnset($metafields: [MetafieldIdentifierInput!]!) {
  metafieldsDelete(metafields: $metafields) {
    deletedMetafields { key }
    userErrors { field message }
  }
}`;

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS metafields_settings(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      enabled INTEGER NOT NULL,
      checked INTEGER NOT NULL DEFAULT 0,
      position TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS metafields_definitions(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      key TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('creating','ready','removing')),
      definition TEXT,
      updated INTEGER NOT NULL,
      PRIMARY KEY(shop,owner,key));
    CREATE TABLE IF NOT EXISTS metafields_state(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      written TEXT,
      pending TEXT,
      pending_at INTEGER,
      retry_after INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,owner));
    CREATE INDEX IF NOT EXISTS metafields_state_pending
      ON metafields_state(shop,pending_at) WHERE pending IS NOT NULL;
  `);
}

// The mail gate used by the storefront proxy (mailFor in server.js).
function mailReady(env, shop) {
  return Boolean(
    (env.localInbox && shop === "themelizard.myshopify.com") ||
    (env.RESEND_API_KEY &&
      env.MAIL_FROM &&
      (env.NODE_ENV === "production" ||
        z.email().safeParse(env.QA_INBOX).success)),
  );
}
const settings = (d, shop) =>
  d.one("SELECT * FROM metafields_settings WHERE shop=?", shop);
const encode = (value) => JSON.stringify(keys.map((key) => value[key] ?? null));
const decode = (text) =>
  text
    ? Object.fromEntries(keys.map((key, n) => [key, JSON.parse(text)[n]]))
    : null;
// What Shopify holds for one owner, in the shape we compare and store.
function observed(node) {
  const flag = (key) =>
    node[key]?.value === "true"
      ? true
      : node[key]?.value === "false"
        ? false
        : null;
  return encode({
    preorder_active: flag("preorder_active"),
    ship_date: node.ship_date?.value ?? null,
    waitlist_enabled: flag("waitlist_enabled"),
  });
}
function refused(payload) {
  return !payload || payload.userErrors?.length > 0;
}

// Step 1. Definitions exist before any value is written, because the
// definition carries the storefront read access that Liquid needs.
async function ensureDefinitions(ctx) {
  const { d, shop, now, g } = ctx;
  const rows = d.all("SELECT * FROM metafields_definitions WHERE shop=?", shop);
  if (
    rows.length === owners.length * keys.length &&
    rows.every((row) => row.state === "ready") &&
    settings(d, shop).checked > now - recheckDefinitions
  )
    return true;
  const data = await g(readDefinitions, { namespace });
  const found = {
    PRODUCT: data.product.nodes,
    PRODUCTVARIANT: data.variant.nodes,
  };
  let ready = true;
  for (const owner of owners)
    for (const key of keys) {
      const existing = found[owner].find((node) => node.key === key);
      const save = (state, definition) =>
        d.run(
          `INSERT INTO metafields_definitions(shop,owner,key,state,definition,updated)
           VALUES(?,?,?,?,?,?) ON CONFLICT(shop,owner,key) DO UPDATE SET
           state=excluded.state,definition=excluded.definition,updated=excluded.updated`,
          shop,
          owner,
          key,
          state,
          definition,
          now,
        );
      if (existing) {
        save("ready", existing.id);
        continue;
      }
      // The read above shows it is absent, so an earlier attempt whose
      // answer was lost did not apply. Record intent, then send once.
      ready = false;
      save("creating", null);
      const { metafieldDefinitionCreate: result } = await g(createDefinition, {
        definition: {
          name: titles[key],
          description: descriptions[key],
          namespace,
          key,
          type: types[key],
          ownerType: owner,
          access: { admin: "MERCHANT_READ", storefront: "PUBLIC_READ" },
        },
      });
      // Not marked ready here. The next pass confirms it by reading.
      if (
        refused(result) &&
        !result?.userErrors?.some((e) => e.code === "TAKEN")
      )
        throw Error("Metafield definition refused");
    }
  if (ready)
    d.run("UPDATE metafields_settings SET checked=? WHERE shop=?", now, shop);
  return ready;
}

// When the owner switches the feature off for the shop: delete our
// definitions together with every value, then forget local state.
async function removeDefinitions(ctx) {
  const { d, shop, now, g } = ctx;
  const clear = () => {
    d.run("DELETE FROM metafields_state WHERE shop=?", shop);
    d.run(
      "UPDATE metafields_settings SET checked=0,position='' WHERE shop=?",
      shop,
    );
  };
  if (
    !d.one("SELECT 1 FROM metafields_definitions WHERE shop=? LIMIT 1", shop)
  ) {
    if (d.one("SELECT 1 FROM metafields_state WHERE shop=? LIMIT 1", shop))
      clear();
    return;
  }
  const data = await g(readDefinitions, { namespace });
  const live = [
    ...data.product.nodes.map((node) => ({ ...node, owner: "PRODUCT" })),
    ...data.variant.nodes.map((node) => ({ ...node, owner: "PRODUCTVARIANT" })),
  ].filter((node) => keys.includes(node.key));
  // Whatever Shopify no longer lists is confirmed gone.
  d.run("DELETE FROM metafields_definitions WHERE shop=?", shop);
  for (const node of live)
    d.run(
      "INSERT INTO metafields_definitions(shop,owner,key,state,definition,updated) VALUES(?,?,?,'removing',?,?)",
      shop,
      node.owner,
      node.key,
      node.id,
      now,
    );
  for (const node of live) {
    const { metafieldDefinitionDelete: result } = await g(deleteDefinition, {
      id: node.id,
    });
    if (refused(result)) throw Error("Metafield definition removal refused");
  }
  // Rows marked removing stay until the next pass reads them as absent.
  if (!live.length) clear();
}

async function read(ctx, ids) {
  const { nodes } = await ctx.g(readValues, { ids, namespace });
  return new Map(
    ids.map((id, n) => [id, nodes[n] ? observed(nodes[n]) : null]),
  );
}
// Settle owners against what Shopify actually holds.
function settle(ctx, rows, seen) {
  const { d, shop, now } = ctx;
  let confirmed = 0;
  d.atomic(() => {
    for (const row of rows) {
      const actual = seen.get(row.owner);
      if (actual === row.pending) confirmed++;
      d.run(
        `UPDATE metafields_state SET written=?,pending=NULL,pending_at=NULL,
         retry_after=? WHERE shop=? AND owner=?`,
        actual,
        // A write that did not land waits before the scan tries it again.
        // An owner Shopify no longer knows waits longer, until the catalog
        // sync drops it and expire removes this row.
        actual === row.pending
          ? 0
          : now + (actual === null ? missing : backoff),
        shop,
        row.owner,
      );
    }
  });
  return confirmed;
}

// Step 2. A write whose answer was lost. Read, never resend.
async function reconcile(ctx) {
  const rows = ctx.d.all(
    `SELECT owner,pending FROM metafields_state
     WHERE shop=? AND pending IS NOT NULL ORDER BY pending_at LIMIT 50`,
    ctx.shop,
  );
  if (rows.length)
    settle(
      ctx,
      rows,
      await read(
        ctx,
        rows.map((row) => row.owner),
      ),
    );
}

function desiredFor(ctx, products) {
  const { d, shop, env, now } = ctx;
  const marks = products.map(() => "?").join(",");
  const rows = d.all(
    `SELECT i.id,i.product_gid,i.url,coalesce(a.enabled,1) AS enabled
     FROM items i LEFT JOIN alert_preferences a USING(shop,id)
     WHERE i.shop=? AND i.product_gid IN (${marks}) ORDER BY i.product_gid,i.id`,
    shop,
    ...products,
  );
  const live = new Map(
    publicPlans(
      d,
      shop,
      products.map((gid) => gid.split("/").pop()),
      now,
    ).map((line) => [line.id, line]),
  );
  const mail = mailReady(env, shop);
  const wanted = [];
  for (const product of products) {
    const variants = rows
      .filter((row) => row.product_gid === product)
      .map((row) => ({
        owner: "gid://shopify/ProductVariant/" + row.id,
        value: {
          preorder_active: live.has(row.id),
          ship_date: live.get(row.id)?.eta ?? null,
          waitlist_enabled: Boolean(mail && row.enabled && row.url),
        },
      }));
    const dates = variants
      .map((v) => v.value.ship_date)
      .filter(Boolean)
      .sort();
    wanted.push({
      product,
      owners: [
        {
          owner: product,
          value: {
            preorder_active: dates.length > 0,
            ship_date: dates[0] ?? null,
            waitlist_enabled: variants.some((v) => v.value.waitlist_enabled),
          },
        },
        ...variants,
      ],
    });
  }
  return wanted;
}

async function writeBatch(ctx, batch) {
  const { d, shop, now, g } = ctx;
  // Intent first. From here the owner is skipped until a read settles it.
  d.atomic(() => {
    for (const { owner, text } of batch)
      d.run(
        `INSERT INTO metafields_state(shop,owner,pending,pending_at) VALUES(?,?,?,?)
         ON CONFLICT(shop,owner) DO UPDATE SET pending=excluded.pending,pending_at=excluded.pending_at`,
        shop,
        owner,
        text,
        now,
      );
  });
  const sets = [];
  const unsets = [];
  for (const { owner, value, before } of batch)
    for (const key of keys)
      if (value[key] !== null)
        sets.push({
          ownerId: owner,
          namespace,
          key,
          type: types[key],
          value: String(value[key]),
        });
      else if (before?.[key] != null)
        unsets.push({ ownerId: owner, namespace, key });
  let ok = true;
  if (sets.length)
    ok = !refused((await g(setValues, { metafields: sets })).metafieldsSet);
  if (ok && unsets.length)
    ok = !refused(
      (await g(deleteValues, { metafields: unsets })).metafieldsDelete,
    );
  // Confirm by reading, also after a refusal: it shows what Shopify holds.
  const seen = await read(
    ctx,
    batch.map(({ owner }) => owner),
  );
  return settle(
    ctx,
    batch.map(({ owner, text }) => ({ owner, pending: text })),
    seen,
  );
}

// Step 3. Walk the catalog from a stored position and write what differs.
async function sync(ctx) {
  const { d, shop, now } = ctx;
  // Without a fresh catalog every offer would look inactive.
  if (
    !d.one(
      `SELECT 1 FROM catalog_health h JOIN stores s USING(shop)
       WHERE shop=? AND h.state='ready' AND h.completed BETWEEN ? AND ? AND s.dirty=0`,
      shop,
      now - 600000,
      now,
    )
  )
    return;
  const products = d
    .all(
      `SELECT DISTINCT product_gid FROM items
       WHERE shop=? AND product_gid IS NOT NULL AND product_gid>?
       ORDER BY product_gid LIMIT ?`,
      shop,
      settings(d, shop).position,
      scanProducts,
    )
    .map((row) => row.product_gid);
  let position = products.length < scanProducts ? "" : products.at(-1);
  let budget = batchOwners * batchesPerPass;
  const changed = [];
  scan: for (const { product, owners: list } of products.length
    ? desiredFor(ctx, products)
    : []) {
    const known = new Map(
      d
        .all(
          `SELECT owner,written,pending,retry_after FROM metafields_state
           WHERE shop=? AND owner IN (${list.map(() => "?").join(",")})`,
          shop,
          ...list.map(({ owner }) => owner),
        )
        .map((row) => [row.owner, row]),
    );
    for (const { owner, value } of list) {
      const state = known.get(owner);
      const text = encode(value);
      if (state?.pending || state?.written === text || state?.retry_after > now)
        continue;
      if (!budget) {
        // Come back to this product on the next pass.
        position =
          products[products.indexOf(product) - 1] ?? settings(d, shop).position;
        break scan;
      }
      budget--;
      changed.push({ owner, value, text, before: decode(state?.written) });
    }
  }
  for (let at = 0; at < changed.length; at += batchOwners)
    await writeBatch(ctx, changed.slice(at, at + batchOwners));
  d.run(
    "UPDATE metafields_settings SET position=? WHERE shop=?",
    position,
    shop,
  );
}

export default {
  name: "metafields",
  flag: "FEATURE_METAFIELDS",
  migrate,

  actions: {
    metafieldsSave: {
      owner: true,
      handler(ctx) {
        const { enabled } = saveBody.parse(ctx.body);
        ctx.d.run(
          `INSERT INTO metafields_settings(shop,enabled) VALUES(?,?)
           ON CONFLICT(shop) DO UPDATE SET enabled=excluded.enabled,checked=0`,
          ctx.shop,
          enabled ? 1 : 0,
        );
        return { ok: true, enabled };
      },
    },
  },

  load(ctx) {
    const { d, shop, env } = ctx;
    const count = (sql) => d.one(sql, shop).n;
    return {
      owner: Boolean(ctx.staff.owner),
      enabled: Boolean(settings(d, shop)?.enabled),
      namespace,
      // The form a theme uses in Liquid for an app namespace.
      resolved: /^\d+$/.test(env.APP_ID ?? "")
        ? "app--" + env.APP_ID + "--prestockit"
        : null,
      keys,
      definitions: count(
        "SELECT count(*) AS n FROM metafields_definitions WHERE shop=? AND state='ready'",
      ),
      definitionsWanted: owners.length * keys.length,
      synced: count(
        "SELECT count(*) AS n FROM metafields_state WHERE shop=? AND written IS NOT NULL",
      ),
      pending: count(
        "SELECT count(*) AS n FROM metafields_state WHERE shop=? AND pending IS NOT NULL",
      ),
    };
  },

  async tick(ctx) {
    const row = settings(ctx.d, ctx.shop);
    if (!row) return;
    if (!row.enabled) return removeDefinitions(ctx);
    if (!(await ensureDefinitions(ctx))) return;
    await reconcile(ctx);
    await sync(ctx);
  },

  // Rows for products and variants that left the catalog. No buyer or
  // order data is stored by this feature, so there is nothing else to purge.
  expire(ctx) {
    return (
      ctx.d.run(
        `DELETE FROM metafields_state WHERE rowid IN (
           SELECT rowid FROM metafields_state
           WHERE shop=?1 AND pending IS NULL
           AND owner NOT IN (SELECT product_gid FROM items
             WHERE shop=?1 AND product_gid IS NOT NULL)
           AND owner NOT IN (SELECT 'gid://shopify/ProductVariant/'||id
             FROM items WHERE shop=?1)
           LIMIT 500)`,
        ctx.shop,
      ).changes >= 500
    );
  },
  erase: {
    shop(ctx) {
      for (const table of ["state", "definitions", "settings"])
        ctx.d.run(
          "DELETE FROM metafields_" + table + " WHERE shop=?",
          ctx.shop,
        );
    },
  },
  panel: "panel.html",
};
