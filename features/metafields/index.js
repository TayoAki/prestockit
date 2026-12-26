// App-owned product and variant metafields that mirror PreStockIt state, so
// the merchant's theme can read it in Liquid without calling us. The
// reserved namespace keeps the values writable by PreStockIt only, and for
// the same reason Shopify does not let another app read them. See
// docs/metafields.md, which cites the Shopify documentation each request
// below was checked against (Admin GraphQL 2026-10). Every Shopify write
// records its intent first, is confirmed by reading Shopify, and is never
// repeated while unconfirmed.
import { z } from "zod";
import { publicPlans } from "../../campaigns.js";
import { planGate } from "../plans/meter.js";

// "$app:prestockit" is resolved by Shopify to "app--<app id>--prestockit".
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
// metafieldsSet accepts at most 25 metafields per call and applies them
// atomically. Eight owners with three keys each is 24.
export const setLimit = 25;
const batchOwners = Math.floor(setLimit / keys.length);
const batchesPerPass = 5;
const scanProducts = 100;
const recheckDefinitions = 86400000;
const backoff = 600000;
const missing = 3600000;
// Values that were confirmed are read again once a day, a few per pass, so
// a value Shopify lost or changed behind us is noticed and written again.
const auditAge = 86400000;
const auditOwners = 25;
// The panel calls the values stale when no pass completed for this long.
export const staleAfter = 900000;

// After a failed pass the shop rests: two minutes after a lost answer or
// an outage, an hour after Shopify refused a definition (which a retry
// does not change). The owner saving the setting ends the rest.
export const failurePause = 120000;
export const refusalPause = 3600000;
class Refusal extends Error {}

const saveBody = z.strictObject({
  action: z.literal("metafieldsSave"),
  enabled: z.boolean(),
});

const slots = owners.flatMap((owner) => keys.map((key) => ({ owner, key })));
// One lookup per definition by owner type, namespace and key: the form the
// documentation shows resolving the reserved "$app" prefix.
const readDefinitions = `query PreStockItDefinitions($namespace: String!) {
  ${slots
    .map(
      ({ owner, key }, n) =>
        `d${n}: metafieldDefinition(identifier: { ownerType: ${owner}, namespace: $namespace, key: "${key}" }) { id namespace }`,
    )
    .join("\n  ")}
}`;
const createDefinition = `mutation PreStockItDefine($definition: MetafieldDefinitionInput!) {
  metafieldDefinitionCreate(definition: $definition) {
    createdDefinition { id namespace }
    userErrors { field message code }
  }
}`;
// deleteAllAssociatedMetafields must be true in a reserved namespace.
const deleteDefinition = `mutation PreStockItUndefine($ownerType: MetafieldOwnerType!, $namespace: String!, $key: String!) {
  metafieldDefinitionDelete(identifier: { ownerType: $ownerType, namespace: $namespace, key: $key }, deleteAllAssociatedMetafields: true) {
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
    userErrors { field message code elementIndex }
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
  const columns = (table) =>
    db
      .prepare("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map((row) => row.name);
  const add = (table, column, definition) => {
    if (!columns(table).includes(column))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  };
  // synced: when a pass last compared the catalog with Shopify.
  // swept: when a read last showed that a switched-off shop holds none of
  // our definitions. resolved: the namespace as Shopify stores it.
  add("metafields_settings", "synced", "INTEGER NOT NULL DEFAULT 0");
  add("metafields_settings", "swept", "INTEGER NOT NULL DEFAULT 0");
  add("metafields_settings", "resolved", "TEXT");
  // paused: no Shopify request for this shop before this time.
  add("metafields_settings", "paused", "INTEGER NOT NULL DEFAULT 0");
  // The old worker initialized every store as disabled and could mark
  // definitions "removing" without enrollment. Neither is consent. Recover
  // unfinished opt-outs only from evidence produced by an enabled pass.
  if (!columns("metafields_settings").includes("cleanup_pending")) {
    db.exec(`
      ALTER TABLE metafields_settings ADD COLUMN cleanup_pending INTEGER NOT NULL DEFAULT 0;
      UPDATE metafields_settings AS s SET cleanup_pending=1
       WHERE enabled=0 AND swept=0 AND (
         checked>0 OR synced>0 OR
         EXISTS(SELECT 1 FROM metafields_state v WHERE v.shop=s.shop) OR
         EXISTS(SELECT 1 FROM metafields_definitions m WHERE m.shop=s.shop AND m.state IN ('creating','ready'))
       );
    `);
  }
  // verified: when Shopify was last read for this owner.
  add("metafields_state", "verified", "INTEGER NOT NULL DEFAULT 0");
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
// The plan limit gate of the storefront proxy (withinPlan in server.js): at
// a limit no new preorder or signup is offered, so none is advertised.
function withinPlan(d, env, shop, kind) {
  try {
    return planGate(d, env, shop, kind).allowed;
  } catch {
    // A build without the plans feature has no limits.
    return true;
  }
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
const codes = (payload) => (payload?.userErrors ?? []).map((e) => e.code);
function refused(payload, tolerated = []) {
  return (
    !payload ||
    (payload.userErrors ?? []).some((e) => !tolerated.includes(e.code))
  );
}

// Which of our six definitions Shopify holds now. Also remembers the
// namespace as Shopify resolved it, for the panel.
async function definitionsNow(ctx) {
  const data = await ctx.g(readDefinitions, { namespace });
  const found = slots.map((slot, n) => ({ ...slot, node: data["d" + n] }));
  // Shopify returns an explicit null for a missing definition. An
  // incomplete read is never proof we should create or forget one.
  if (
    found.some(
      ({ node }) =>
        node !== null &&
        (typeof node?.id !== "string" ||
          !node.id ||
          typeof node.namespace !== "string" ||
          !/^app--\d+--prestockit$/.test(node.namespace)),
    )
  )
    throw Error("Incomplete metafield definitions");
  const resolved = found.find(({ node }) => node?.namespace)?.node.namespace;
  if (typeof resolved === "string" && /^app--\d+--prestockit$/.test(resolved))
    ctx.d.run(
      "UPDATE metafields_settings SET resolved=? WHERE shop=?",
      resolved,
      ctx.shop,
    );
  return found;
}
function saveDefinition(ctx, { owner, key }, state, definition) {
  ctx.d.run(
    `INSERT INTO metafields_definitions(shop,owner,key,state,definition,updated)
     VALUES(?,?,?,?,?,?) ON CONFLICT(shop,owner,key) DO UPDATE SET
     state=excluded.state,definition=excluded.definition,updated=excluded.updated`,
    ctx.shop,
    owner,
    key,
    state,
    definition,
    ctx.now,
  );
}

// Step 1. Definitions exist before any value is written: they give the
// values their type and keep them read-only for the merchant.
async function ensureDefinitions(ctx) {
  const { d, shop, now, g } = ctx;
  const rows = d.all("SELECT * FROM metafields_definitions WHERE shop=?", shop);
  if (
    rows.length === slots.length &&
    rows.every((row) => row.state === "ready") &&
    settings(d, shop).checked > now - recheckDefinitions
  )
    return true;
  // Always read first. A create whose answer was lost shows up here, and
  // only a definition this read shows as absent is created.
  let found = await definitionsNow(ctx);
  const absent = found.filter(({ node }) => !node);
  for (const slot of found)
    if (slot.node) saveDefinition(ctx, slot, "ready", slot.node.id);
  if (absent.length) {
    for (const slot of absent) {
      // Intent, then one request.
      saveDefinition(ctx, slot, "creating", null);
      const { metafieldDefinitionCreate: result } = await g(createDefinition, {
        definition: {
          name: titles[slot.key],
          description: descriptions[slot.key],
          namespace,
          key: slot.key,
          type: types[slot.key],
          ownerType: slot.owner,
          access: { admin: "MERCHANT_READ", storefront: "PUBLIC_READ" },
        },
      });
      // TAKEN: it exists after all. The read below decides either way.
      if (refused(result, ["TAKEN"]))
        throw new Refusal("Metafield definition refused");
    }
    // Confirm by reading. Nothing is marked ready on a mutation's answer.
    found = await definitionsNow(ctx);
    for (const slot of found)
      if (slot.node) saveDefinition(ctx, slot, "ready", slot.node.id);
  }
  const ready = found.every(({ node }) => node);
  if (ready)
    d.run(
      "UPDATE metafields_settings SET checked=?,swept=0 WHERE shop=?",
      now,
      shop,
    );
  return ready;
}

// Only after an enrolled shop explicitly disables the feature. Remove
// its six app-owned definitions and values, then forget local state.
async function removeDefinitions(ctx) {
  const { d, shop, now, g } = ctx;
  const live = async () => (await definitionsNow(ctx)).filter((s) => s.node);
  const record = (list) => {
    d.atomic(() => {
      // Whatever Shopify no longer lists is confirmed gone.
      d.run("DELETE FROM metafields_definitions WHERE shop=?", shop);
      for (const slot of list)
        saveDefinition(ctx, slot, "removing", slot.node.id);
    });
  };
  let left = await live();
  record(left);
  if (left.length) {
    for (const { owner, key } of left) {
      const { metafieldDefinitionDelete: result } = await g(deleteDefinition, {
        ownerType: owner,
        namespace,
        key,
      });
      // NOT_FOUND: already gone. The read below decides either way.
      if (refused(result, ["NOT_FOUND"]))
        throw new Refusal("Metafield definition removal refused");
    }
    left = await live();
    record(left);
  }
  // Rows marked removing stay until a pass reads them as absent.
  if (left.length) return;
  d.atomic(() => {
    d.run("DELETE FROM metafields_state WHERE shop=?", shop);
    d.run(
      "UPDATE metafields_settings SET checked=0,position='',synced=0,swept=?,cleanup_pending=0 WHERE shop=?",
      now,
      shop,
    );
  });
}

async function read(ctx, ids) {
  const { nodes } = await ctx.g(readValues, { ids, namespace });
  if (!Array.isArray(nodes) || nodes.length !== ids.length)
    throw Error("Incomplete metafield owners");
  return new Map(
    ids.map((id, n) => {
      const node = nodes[n];
      if (node === null) return [id, null];
      if (
        node?.id !== id ||
        keys.some(
          (key) => node[key] !== null && typeof node[key]?.value !== "string",
        )
      )
        throw Error("Incomplete metafield values");
      return [id, observed(node)];
    }),
  );
}
// Settle owners against what Shopify actually holds. `blamed` are owners a
// refusal named: only those wait, the rest of a refused batch goes again on
// the next pass, now that a read has shown it did not land.
function settle(ctx, rows, seen, blamed) {
  const { d, shop, now } = ctx;
  let confirmed = 0;
  d.atomic(() => {
    for (const row of rows) {
      const actual = seen.get(row.owner);
      if (actual === row.pending) confirmed++;
      d.run(
        `UPDATE metafields_state SET written=?,pending=NULL,pending_at=NULL,
         retry_after=?,verified=? WHERE shop=? AND owner=?`,
        actual,
        // A write that did not land waits before the scan tries it again.
        // An owner Shopify no longer knows waits longer, until the catalog
        // sync drops it and expire removes this row.
        actual === row.pending
          ? 0
          : actual === null
            ? now + missing
            : blamed && !blamed.has(row.owner)
              ? 0
              : now + backoff,
        now,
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
    withinPlan(d, env, shop, "orders")
      ? publicPlans(
          d,
          shop,
          products.map((gid) => gid.split("/").pop()),
          now,
        ).map((line) => [line.id, line])
      : [],
  );
  const mail = mailReady(env, shop) && withinPlan(d, env, shop, "alerts");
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

// The owners a metafieldsSet refusal names: MetafieldsSetUserError carries
// elementIndex, "the index of the array element that's causing the error".
// Null when a refusal cannot be traced to an input.
function blame(payload, sets) {
  const errors = payload?.userErrors;
  if (!errors?.length) return null;
  const named = new Set();
  for (const { elementIndex } of errors) {
    if (!Number.isInteger(elementIndex) || !sets[elementIndex]) return null;
    named.add(sets[elementIndex].ownerId);
  }
  return named;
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
  if (sets.length > setLimit) throw Error("Metafield batch too large");
  let ok = true;
  let blamed = null;
  if (sets.length) {
    const { metafieldsSet: result } = await g(setValues, { metafields: sets });
    ok = !refused(result);
    // The call is atomic: one refused input means none was stored.
    if (!ok) blamed = blame(result, sets);
  }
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
    blamed,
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
    return null;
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
    "UPDATE metafields_settings SET position=?,synced=? WHERE shop=?",
    position,
    now,
    shop,
  );
  return changed.length;
}

// Step 4, on a pass that wrote nothing. Read again what was confirmed more
// than a day ago. A difference only corrects our record: the next pass
// then writes through the normal path.
async function audit(ctx) {
  const { d, shop, now } = ctx;
  const rows = d.all(
    `SELECT owner,written FROM metafields_state
     WHERE shop=? AND pending IS NULL AND written IS NOT NULL AND verified<=?
     ORDER BY verified,owner LIMIT ?`,
    shop,
    now - auditAge,
    auditOwners,
  );
  if (!rows.length) return;
  const seen = await read(
    ctx,
    rows.map((row) => row.owner),
  );
  d.atomic(() => {
    for (const row of rows) {
      const actual = seen.get(row.owner);
      d.run(
        `UPDATE metafields_state SET written=?,verified=?,retry_after=?
         WHERE shop=? AND owner=? AND pending IS NULL`,
        actual,
        now,
        actual === null ? now + missing : 0,
        shop,
        row.owner,
      );
    }
  });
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
        if (enabled)
          ctx.d.run(
            `INSERT INTO metafields_settings(shop,enabled) VALUES(?,1)
             ON CONFLICT(shop) DO UPDATE SET enabled=1,checked=0,swept=0,paused=0,cleanup_pending=0`,
            ctx.shop,
          );
        else
          ctx.d.run(
            `UPDATE metafields_settings SET enabled=0,checked=0,swept=0,paused=0,cleanup_pending=1
             WHERE shop=? AND enabled=1`,
            ctx.shop,
          );
        return { ok: true, enabled };
      },
    },
  },

  load(ctx) {
    const { d, shop, env } = ctx;
    const count = (sql) => d.one(sql, shop).n;
    const row = settings(d, shop);
    const enabled = Boolean(row?.enabled);
    return {
      owner: Boolean(ctx.staff.owner),
      enabled,
      namespace,
      // The form a theme uses in Liquid for an app namespace: as Shopify
      // reported it, otherwise built from the configured app ID.
      resolved:
        row?.resolved ??
        (/^\d+$/.test(env.APP_ID ?? "")
          ? "app--" + env.APP_ID + "--prestockit"
          : null),
      keys,
      definitions: count(
        "SELECT count(*) AS n FROM metafields_definitions WHERE shop=? AND state='ready'",
      ),
      definitionsWanted: slots.length,
      synced: count(
        "SELECT count(*) AS n FROM metafields_state WHERE shop=? AND written IS NOT NULL",
      ),
      pending: count(
        "SELECT count(*) AS n FROM metafields_state WHERE shop=? AND pending IS NOT NULL",
      ),
      // Epoch ms of the last pass that compared the catalog with Shopify.
      lastSync: enabled && row.synced ? row.synced : null,
      // No pass completed lately: the values in the store may be out of date.
      stale: enabled && (row.synced || 0) < ctx.now - staleAfter,
      removing: !enabled && row?.cleanup_pending === 1,
    };
  },

  async tick(ctx) {
    const { d, shop, now } = ctx;
    const row = settings(d, shop);
    if (!row || row.paused > now) return;
    if (!row.enabled && (!row.cleanup_pending || row.swept)) return;
    try {
      if (!row.enabled) return await removeDefinitions(ctx);
      if (!(await ensureDefinitions(ctx))) return;
      await reconcile(ctx);
      // Read back old confirmations only on a pass that wrote nothing.
      if ((await sync(ctx)) === 0) await audit(ctx);
    } catch (error) {
      d.run(
        "UPDATE metafields_settings SET paused=? WHERE shop=?",
        now + (error instanceof Refusal ? refusalPause : failurePause),
        shop,
      );
      throw error;
    }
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
    // Local rows only. Shopify cannot be called once the shop is gone: see
    // "After an uninstall" in docs/metafields.md.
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
