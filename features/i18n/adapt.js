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

const readQuery = `query I18nAdaptRead($namespace: String!) {
  shop { id metafields(first: 20, namespace: $namespace) { nodes { id key value type translatable } } }
}`;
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
  for (const node of nodes)
    if (typeof node?.key === "string" && typeof node.id === "string")
      d.run(
        "update i18n_adapt set translatable=? where shop=? and key=? and state='confirmed' and metafield=? and value=?",
        node.translatable === true ? 1 : 0,
        shop,
        node.key,
        node.id,
        String(node.value),
      );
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
  const data = await g(readQuery, { namespace });
  const nodes = data?.shop?.metafields?.nodes;
  if (!Array.isArray(nodes)) throw Error("Unexpected metafield response");
  let open = 0;
  for (const row of pending) {
    const found = nodes.find((n) => n.key === row.key);
    if (found && found.value === row.value && typeof found.id === "string")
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
  const rows = new Map(
    d
      .all("select key,value,source,state from i18n_adapt where shop=?", shop)
      .map((r) => [r.key, r]),
  );
  const changed = want.filter((w) => {
    const row = rows.get(w.key);
    return (
      !row ||
      row.state !== "confirmed" ||
      row.value !== w.value ||
      row.source !== w.source
    );
  });
  let owner;
  try {
    const current = (await g(readQuery, { namespace }))?.shop;
    owner = current?.id;
    // Translatability can change in Shopify (a definition added or removed),
    // so every deliberate sync refreshes it.
    if (Array.isArray(current?.metafields?.nodes))
      record(d, shop, current.metafields.nodes);
  } catch {
    // With nothing to write, the last stored answer still stands.
    if (!changed.length) return verdict(d, shop, want, 0);
    return { ok: false, reason: "unavailable" };
  }
  if (!changed.length) return verdict(d, shop, want, 0);
  if (typeof owner !== "string" || !owner.startsWith("gid://shopify/Shop/"))
    return { ok: false, reason: "unavailable" };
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
              ") { key value outdated }",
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
          ?.["l" + i]?.find((x) => x.key === "value" && !x.outdated);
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
