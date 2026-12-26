// Shopify Translate & Adapt integration.
//
// Mechanism: the merchant-written copy of the fallback mail design (subject
// and body, per message kind) is published as text metafields on the Shop
// resource. A metafield that Shopify reports as translatable appears in
// Translate & Adapt under "Store metadata", where the merchant translates it
// like any other store content. The worker reads the translations back
// through translatableResourcesByIds and stores the valid ones in
// mail_translations, which mail.js uses for buyers in that language.
//
// Shopify decides translatability per metafield, from its type and from
// whether the owner resource allows metafield translations. The app does not
// assume it: every read selects Metafield.translatable (Admin API 2026-10 and
// later), the answer is stored with the row, and anything but true makes
// sync answer not_translatable instead of success and keeps the worker from
// reading translations for it.
//
// Storefront strings need nothing from this file: theme app extension locale
// files and theme editor block settings are already translatable in
// Translate & Adapt.
//
// Writes follow pending_plans / recoverPlan in shop.js: the intent row is
// written first, the mutation is sent once, the result is confirmed by
// reading, and an unconfirmed write is never repeated blindly.
//
// Checked against the Admin GraphQL 2026-10 reference (December 2026):
//   Metafield.translatable, Metafield.translations
//     https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Metafield
//   the METAFIELD translatable resource type is deprecated; the documented
//   replacement is exactly this: read the owner's metafields, select
//   `translatable`, then translatableResourcesByIds with the metafield IDs.
//   A metafield has one translatable key, "value".
//     https://shopify.dev/docs/apps/build/markets/migrate-translatable-metafields
//   translatableResourcesByIds(first, resourceIds) -> nodes { resourceId
//   translations(locale: String!, marketId, outdated) { key value outdated
//   market { id } } }, scope read_translations
//     https://shopify.dev/docs/api/admin-graphql/2026-10/queries/translatableResourcesByIds
//     https://shopify.dev/docs/api/admin-graphql/2026-10/objects/TranslatableResource
//     https://shopify.dev/docs/api/admin-graphql/2026-10/objects/Translation
//   shopLocales(published) -> [{ locale primary published }], scope
//   read_locales or read_markets_home
//     https://shopify.dev/docs/api/admin-graphql/2026-10/queries/shopLocales
//   metafieldsSet: at most 25 metafields, atomic, userErrors { field message
//   code }, "requires the same access level needed to mutate the owner
//   resource"
//     https://shopify.dev/docs/api/admin-graphql/2026-10/mutations/metafieldsSet
// The documentation does not say which scope lets an app set a metafield on
// the Shop, whether a shop metafield without a definition counts as
// "publicly accessible" (the stated condition for translating a metafield),
// nor whether Shopify normalises stored text. docs/verification/i18n.md has
// the store checks for each.
import { copyTag, fallbackDesign, translatedCopyValid } from "../../mail.js";
import { locales, resolveLocale } from "./t.js";

export const namespace = "prestockit";
// Restock only. A delay message does not know the buyer's language yet
// (delays.js passes none to applyMailDesign), so publishing its wording
// would invite translations that no message ever uses. Add "delay" here once
// applyMailDesign can resolve a language for it.
export const kinds = ["restock"];
const fields = {
  subject: "single_line_text_field",
  body: "multi_line_text_field",
};
const hour = 3600000;
const settle = 300000;
const keyOf = (kind, field) => "mail_" + kind + "_" + field;
// Shopify does not document whether it normalises stored text (line endings,
// surrounding whitespace). A write counts as confirmed when the stored value
// is the same text apart from those.
const plain = (value) =>
  typeof value === "string" ? value.replace(/\r\n?/g, "\n").trim() : null;
const sameText = (a, b) => plain(a) !== null && plain(a) === plain(b);

export function migrateAdapt(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS i18n_adapt(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      key TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN('restock','delay')),
      field TEXT NOT NULL CHECK(field IN('subject','body')),
      value TEXT NOT NULL,source TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN('pending','confirmed','unconfirmed','refused')),
      metafield TEXT,started INTEGER NOT NULL,updated INTEGER NOT NULL,
      PRIMARY KEY(shop,key));
    CREATE TABLE IF NOT EXISTS i18n_adapt_fetch(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      fetched INTEGER NOT NULL,
      state TEXT NOT NULL CHECK(state IN('running','done','failed')),
      translated INTEGER NOT NULL DEFAULT 0,invalid INTEGER NOT NULL DEFAULT 0);
  `);
  // 1 only when Shopify answered Metafield.translatable = true for the
  // confirmed metafield. NULL means not known yet.
  if (
    !db
      .prepare("pragma table_info(i18n_adapt)")
      .all()
      .some((column) => column.name === "translatable")
  )
    db.exec("ALTER TABLE i18n_adapt ADD COLUMN translatable INTEGER");
}

// The shop namespace is shared. Fetch only the exact keys we manage, even
// when unrelated fields outnumber the first page of shop metadata.
const sourceKeys = kinds.flatMap((kind) =>
  Object.keys(fields).map((field) => namespace + "." + keyOf(kind, field)),
);
const readQuery = `query I18nAdaptRead($keys: [String!]!) {
  shop { id metafields(first: ${sourceKeys.length}, keys: $keys) { nodes { id key value type translatable compareDigest } } }
}`;
async function readSource(g) {
  const current = (await g(readQuery, { keys: sourceKeys }))?.shop;
  const nodes = current?.metafields?.nodes;
  if (
    typeof current?.id !== "string" ||
    !current.id.startsWith("gid://shopify/Shop/") ||
    !Array.isArray(nodes) ||
    nodes.some(
      (n) =>
        typeof n?.id !== "string" ||
        !sourceKeys.includes(n.key) ||
        typeof n.compareDigest !== "string" ||
        !n.compareDigest ||
        typeof n.value !== "string",
    ) ||
    new Set(nodes.map((n) => n.key)).size !== nodes.length
  )
    throw Error("Unexpected source metafield response");
  // Shop.metafields(keys:) returns qualified keys in the same format as
  // the input. The local journal and metafieldsSet use bare keys.
  return {
    owner: current.id,
    nodes: nodes.map((node) => ({
      ...node,
      key: node.key.slice(namespace.length + 1),
    })),
  };
}

const writeMutation = `mutation I18nAdaptWrite($metafields: [MetafieldsSetInput!]!) {
  metafieldsSet(metafields: $metafields) { metafields { id key } userErrors { field message code } }
}`;
const localesQuery = `query I18nAdaptLocales { shopLocales(published: true) { locale primary } }`;

// What Translate & Adapt should hold: the copy a buyer gets when their
// language has no design of its own.
function desired(d, shop, env) {
  const out = [];
  for (const kind of kinds) {
    const current = fallbackDesign(d, shop, env, kind);
    if (!current) continue;
    const source = copyTag(current.design);
    for (const field of Object.keys(fields))
      out.push({
        key: keyOf(kind, field),
        kind,
        field,
        value: current.design[field],
        source,
        locale: current.locale,
        design: current.design,
      });
  }
  return out;
}

// Store what Shopify says about each confirmed metafield. Only a literal
// true counts: a missing or null answer must not look like success.
function record(d, shop, nodes) {
  for (const node of nodes) {
    if (typeof node?.key !== "string" || typeof node.id !== "string") continue;
    const row = d.one(
      "select value from i18n_adapt where shop=? and key=? and state='confirmed' and metafield=?",
      shop,
      node.key,
      node.id,
    );
    if (row && sameText(row.value, node.value))
      d.run(
        "update i18n_adapt set translatable=? where shop=? and key=? and state='confirmed' and metafield=?",
        node.translatable === true ? 1 : 0,
        shop,
        node.key,
        node.id,
      );
  }
}
// A write that was given up on (unconfirmed) may still have landed later.
// When a read shows exactly the intended value, the row is confirmed, so a
// deliberate sync does not send the same mutation a second time.
function adopt(d, shop, nodes, now) {
  for (const row of d.all(
    "select key,value from i18n_adapt where shop=? and state='unconfirmed'",
    shop,
  )) {
    const found = nodes.find((n) => n?.key === row.key);
    if (
      found &&
      typeof found.id === "string" &&
      sameText(found.value, row.value)
    )
      d.run(
        "update i18n_adapt set state='confirmed',metafield=?,updated=? where shop=? and key=? and state='unconfirmed'",
        found.id,
        now,
        shop,
        row.key,
      );
  }
}
// The answer for a sync whose wording is in Shopify.
function verdict(d, shop, want, written) {
  const flags = new Map(
    d
      .all(
        "select key,translatable from i18n_adapt where shop=? and state='confirmed'",
        shop,
      )
      .map((r) => [r.key, r.translatable]),
  );
  return want.every((w) => flags.get(w.key) === 1)
    ? { ok: true, written }
    : { ok: false, reason: "not_translatable" };
}

// Confirm pending writes by reading Shopify. A matching value confirms the
// write. A value that still differs after the settling time marks the row
// unconfirmed, and only a new deliberate sync may write it again.
export async function reconcile(d, shop, g, now = Date.now()) {
  const pending = d.all(
    "select key,value,started from i18n_adapt where shop=? and state='pending'",
    shop,
  );
  if (!pending.length) return { open: 0 };
  const { nodes } = await readSource(g);
  let open = 0;
  for (const row of pending) {
    const found = nodes.find((n) => n?.key === row.key);
    if (
      found &&
      sameText(found.value, row.value) &&
      typeof found.id === "string"
    )
      d.run(
        "update i18n_adapt set state='confirmed',metafield=?,updated=? where shop=? and key=? and state='pending'",
        found.id,
        now,
        shop,
        row.key,
      );
    else if (now - row.started > settle)
      d.run(
        "update i18n_adapt set state='unconfirmed',updated=? where shop=? and key=? and state='pending'",
        now,
        shop,
        row.key,
      );
    else open++;
  }
  record(d, shop, nodes);
  return { open };
}

// The owner's "Send to Translate & Adapt" action. Returns a 200 object in
// every ordinary case so the panel can explain the outcome.
export async function sync(d, shop, env, g, now = Date.now()) {
  if (env.MAIL_TEMPLATES !== "1") return { ok: false, reason: "templates_off" };
  const want = desired(d, shop, env);
  if (!want.length) return { ok: false, reason: "no_design" };
  try {
    if ((await reconcile(d, shop, g, now)).open)
      return { ok: false, reason: "awaiting_confirmation" };
  } catch {
    return { ok: false, reason: "awaiting_confirmation" };
  }
  // Read Shopify before deciding what to write. Translatability can change
  // there (a definition added or removed), so every deliberate sync
  // refreshes it, and a write that landed after it was given up on is
  // recognised instead of being sent again.
  let owner, nodes;
  try {
    ({ owner, nodes } = await readSource(g));
    adopt(d, shop, nodes, now);
    record(d, shop, nodes);
  } catch {
    return { ok: false, reason: "unavailable" };
  }
  const observed = new Map(nodes.map((n) => [n.key, n]));
  const rows = new Map(
    d
      .all(
        "select key,value,source,state,metafield from i18n_adapt where shop=?",
        shop,
      )
      .map((r) => [r.key, r]),
  );
  const changed = want.filter((w) => {
    const row = rows.get(w.key);
    return (
      !row ||
      row.state !== "confirmed" ||
      row.metafield !== observed.get(w.key)?.id ||
      !sameText(observed.get(w.key)?.value, w.value) ||
      row.value !== w.value ||
      row.source !== w.source
    );
  });
  // Refresh the cache after an invalid source even if Shopify later
  // refuses the mutation. Until then use the published fallback wording.
  const invalidate = new Set(
    want
      .filter(
        (w) =>
          changed.includes(w) || observed.get(w.key)?.translatable !== true,
      )
      .map((w) => w.kind),
  );
  if (invalidate.size)
    d.atomic(() => {
      for (const kind of invalidate)
        d.run(
          "delete from mail_translations where shop=? and kind=?",
          shop,
          kind,
        );
      d.run("delete from i18n_adapt_fetch where shop=?", shop);
    });
  if (!changed.length) return verdict(d, shop, want, 0);
  // metafieldsSet takes at most 25 entries. There are two per kind.
  if (changed.length > 25) return { ok: false, reason: "unavailable" };
  // Intent first. From here on the rows stay pending until a read confirms
  // or disproves the write.
  d.atomic(() => {
    for (const w of changed)
      d.run(
        `insert into i18n_adapt(shop,key,kind,field,value,source,state,started,updated)
         values(?,?,?,?,?,?,'pending',?,?)
         on conflict(shop,key) do update set value=excluded.value,source=excluded.source,
           state='pending',metafield=null,translatable=null,started=excluded.started,updated=excluded.updated`,
        shop,
        w.key,
        w.kind,
        w.field,
        w.value,
        w.source,
        now,
        now,
      );
  });
  let result;
  try {
    result = await g(writeMutation, {
      metafields: changed.map((w) => ({
        ownerId: owner,
        namespace,
        key: w.key,
        type: fields[w.field],
        value: w.value,
        // Null only creates an absent value. A concurrent edit is refused.
        compareDigest: observed.get(w.key)?.compareDigest ?? null,
      })),
    });
  } catch {
    // Unknown outcome. Never send it again from here: tick reads Shopify.
    return { ok: false, reason: "awaiting_confirmation" };
  }
  const errors = result?.metafieldsSet?.userErrors;
  if (!Array.isArray(errors))
    return { ok: false, reason: "awaiting_confirmation" };
  if (errors.length) {
    // metafieldsSet is all-or-nothing, so a user error is a definite refusal.
    d.run(
      "update i18n_adapt set state='refused',updated=? where shop=? and state='pending'",
      now,
      shop,
    );
    return { ok: false, reason: "refused" };
  }
  try {
    if ((await reconcile(d, shop, g, now)).open)
      return { ok: false, reason: "awaiting_confirmation" };
  } catch {
    return { ok: false, reason: "awaiting_confirmation" };
  }
  // Fetch translations on the next worker pass instead of waiting an hour.
  d.run("delete from i18n_adapt_fetch where shop=?", shop);
  return verdict(d, shop, want, changed.length);
}

// Read merchant translations back. Bounded: at most two metafields and 23
// languages, at most once an hour per shop.
export async function fetchTranslations(d, shop, env, g, now = Date.now()) {
  const last = d.one("select fetched from i18n_adapt_fetch where shop=?", shop);
  if (last && now - last.fetched < hour) return "waiting";
  const want = desired(d, shop, env);
  const confirmed = new Map(
    d
      .all(
        "select key,value,source,metafield from i18n_adapt where shop=? and state='confirmed' and metafield is not null and translatable=1",
        shop,
      )
      .map((r) => [r.key, r]),
  );
  // A kind takes part only while both published fields still match the
  // fallback design. Everything else is stale and must not reach a buyer.
  const live = kinds.flatMap((kind) => {
    const parts = want.filter((w) => w.kind === kind);
    if (
      parts.length !== 2 ||
      !parts.every((w) => {
        const row = confirmed.get(w.key);
        return row && row.value === w.value && row.source === w.source;
      })
    )
      return [];
    const [subject, body] = ["subject", "body"].map((field) =>
      parts.find((w) => w.field === field),
    );
    return [{ kind, subject, body, source: subject.source }];
  });
  for (const kind of kinds) {
    const current = live.find((x) => x.kind === kind);
    d.run(
      "delete from mail_translations where shop=? and kind=? and source<>?",
      shop,
      kind,
      current?.source ?? "",
    );
  }
  // Copy for a kind that is not translated (see kinds) is never kept.
  for (const { kind } of d.all(
    "select distinct kind from mail_translations where shop=?",
    shop,
  ))
    if (!kinds.includes(kind))
      d.run(
        "delete from mail_translations where shop=? and kind=?",
        shop,
        kind,
      );
  if (!live.length) return "idle";
  // The attempt is recorded before the request, so a failing read is not
  // repeated on every 30-second pass.
  d.run(
    `insert into i18n_adapt_fetch(shop,fetched,state) values(?,?,'running')
     on conflict(shop) do update set fetched=excluded.fetched,state='running'`,
    shop,
    now,
  );
  try {
    // An external edit may have changed, replaced or removed the source.
    // Never apply translations of different text to the local design.
    const { nodes: sources } = await readSource(g);
    const invalidSources = want.filter((w) => {
      const row = confirmed.get(w.key);
      const node = sources.find((n) => n.key === w.key);
      return (
        row &&
        (!node ||
          node.id !== row.metafield ||
          !sameText(node.value, w.value) ||
          node.translatable !== true)
      );
    });
    if (invalidSources.length) {
      d.atomic(() => {
        for (const w of invalidSources) {
          d.run(
            "update i18n_adapt set state='unconfirmed',translatable=null,updated=? where shop=? and key=? and state='confirmed'",
            now,
            shop,
            w.key,
          );
          d.run(
            "delete from mail_translations where shop=? and kind=?",
            shop,
            w.kind,
          );
        }
        d.run("delete from i18n_adapt_fetch where shop=?", shop);
      });
      return "idle";
    }
    const published = (await g(localesQuery))?.shopLocales;
    if (!Array.isArray(published)) throw Error("Unexpected locale response");
    const tags = new Map();
    for (const entry of published) {
      if (entry.primary || typeof entry.locale !== "string") continue;
      if (!/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(entry.locale))
        continue;
      const ours = resolveLocale(entry.locale);
      if (ours && !tags.has(ours)) tags.set(ours, entry.locale);
    }
    const wanted = [...tags].slice(0, locales.length - 1);
    let translated = 0,
      invalid = 0;
    if (wanted.length) {
      const ids = live.flatMap((x) => [
        confirmed.get(x.subject.key).metafield,
        confirmed.get(x.body.key).metafield,
      ]);
      const query =
        "query I18nAdaptTranslations($ids: [ID!]!" +
        wanted.map((_, i) => ", $l" + i + ": String!").join("") +
        ") { translatableResourcesByIds(first: 10, resourceIds: $ids) { nodes { resourceId" +
        wanted
          .map(
            (_, i) =>
              " l" +
              i +
              ": translations(locale: $l" +
              i +
              ") { key value outdated market { id } }",
          )
          .join("") +
        " } } }";
      const nodes = (
        await g(query, {
          ids,
          ...Object.fromEntries(wanted.map(([, tag], i) => ["l" + i, tag])),
        })
      )?.translatableResourcesByIds?.nodes;
      if (!Array.isArray(nodes)) throw Error("Unexpected translation response");
      const read = (metafield, i) => {
        const hit = nodes
          .find((n) => n.resourceId === metafield)
          ?.["l" + i]?.find(
            // A translation with a market is that market's adaptation, not
            // the language's translation. Mail does not know a buyer's
            // market, so only the all-markets entry is used.
            (x) =>
              x?.key === "value" && x.outdated === false && x.market == null,
          );
        return typeof hit?.value === "string" && hit.value.trim()
          ? hit.value
          : undefined;
      };
      for (const x of live)
        wanted.forEach(([locale], i) => {
          const subject = read(confirmed.get(x.subject.key).metafield, i);
          const body = read(confirmed.get(x.body.key).metafield, i);
          const usable =
            (subject !== undefined || body !== undefined) &&
            locale !== x.subject.locale &&
            translatedCopyValid(
              shop,
              x.kind,
              x.subject.design,
              subject ?? x.subject.value,
              body ?? x.body.value,
            );
          if (usable) {
            translated++;
            d.run(
              `insert into mail_translations(shop,kind,locale,source,subject,body,fetched)
               values(?,?,?,?,?,?,?)
               on conflict(shop,kind,locale) do update set source=excluded.source,
                 subject=excluded.subject,body=excluded.body,fetched=excluded.fetched`,
              shop,
              x.kind,
              locale,
              x.source,
              subject ?? x.subject.value,
              body ?? x.body.value,
              now,
            );
          } else {
            if (subject !== undefined || body !== undefined) invalid++;
            d.run(
              "delete from mail_translations where shop=? and kind=? and locale=?",
              shop,
              x.kind,
              locale,
            );
          }
        });
    }
    // A language that is no longer published in Shopify loses its copy.
    const keep = wanted.map(([locale]) => locale);
    for (const row of d.all(
      "select kind,locale from mail_translations where shop=?",
      shop,
    ))
      if (!keep.includes(row.locale))
        d.run(
          "delete from mail_translations where shop=? and kind=? and locale=?",
          shop,
          row.kind,
          row.locale,
        );
    d.run(
      "update i18n_adapt_fetch set state='done',translated=?,invalid=? where shop=?",
      translated,
      invalid,
      shop,
    );
    return "done";
  } catch {
    // Usually a missing read_translations or read_locales scope. Reported
    // in the panel, retried in an hour, never a worker failure.
    d.run("update i18n_adapt_fetch set state='failed' where shop=?", shop);
    return "failed";
  }
}

export function status(d, shop, env) {
  const fetch = d.one(
    "select fetched,state,translated,invalid from i18n_adapt_fetch where shop=?",
    shop,
  );
  return {
    templates: env.MAIL_TEMPLATES === "1",
    entries: d
      .all(
        "select kind,field,state,translatable from i18n_adapt where shop=? order by key",
        shop,
      )
      .filter(({ kind }) => kinds.includes(kind))
      .map(({ kind, field, state, translatable }) => ({
        kind,
        field,
        state,
        // true or false once Shopify has answered, null before that.
        translatable:
          state === "confirmed" && translatable !== null
            ? translatable === 1
            : null,
      })),
    fetch: fetch
      ? {
          state: fetch.state,
          translated: fetch.translated,
          invalid: fetch.invalid,
        }
      : null,
    translations: d
      .all(
        "select kind,locale from mail_translations where shop=? order by kind,locale",
        shop,
      )
      .filter(({ kind }) => kinds.includes(kind))
      .map(({ kind, locale }) => ({ kind, locale })),
  };
}
