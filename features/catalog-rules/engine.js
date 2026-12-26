// Catalog-scale draft jobs. A job reads a source (tag, vendor, product type,
// collection, whole catalog or an uploaded CSV) in bounded steps, records a
// reason for every exclusion, waits for one explicit review and then writes
// drafts in bounded steps. Each step commits its own progress, so a job
// resumes from its stored cursor after a restart, a failed read or a closed
// browser tab.
//
// A draft is a local record only. This engine never sends a Shopify write:
// every request below is a query. The per-variant checks are the ones the
// small-store review uses (targetVerdict in targeting.js and batchFact in
// campaigns.js), so both paths accept and refuse the same variants.
//
// Shopify shapes and limits were read in the 2026-10 documentation. See
// docs/verification/catalog-rules.md for the URLs and for what still needs
// a real store.
import { createHash, createHmac, randomUUID } from "node:crypto";
import { batchFact, writeBatchDraft } from "../../campaigns.js";
import {
  familyReason,
  localFamily,
  productFields,
  targetProduct,
  targetReasons,
  targetStructure,
  targetVariants,
  targetVerdict,
} from "../../targeting.js";

// Both scans sort by ID: a cursor is a position in the sort order, and only
// a key that an update cannot change gives every node exactly once
// (https://shopify.dev/docs/api/usage/pagination-graphql, "Read every node
// in a list"). `products` sorts by ID by default. `Collection.products`
// defaults to COLLECTION_DEFAULT (best selling, manual order, ...), which
// moves while a job pages, so the key is named in both.
export const scanProducts = `query CatalogRulesScan($first:Int!,$after:String,$query:String){
  shop{currencyCode}
  products(first:$first,sortKey:ID,after:$after,query:$query){pageInfo{hasNextPage endCursor} nodes{${productFields} tags vendor productType}}
}`;
export const scanCollection = `query CatalogRulesCollection($id:ID!,$first:Int!,$after:String){
  shop{currencyCode}
  collection(id:$id){id title products(first:$first,sortKey:ID,after:$after){pageInfo{hasNextPage endCursor} nodes{${productFields}}}}
}`;
export const recheckProducts = `query CatalogRulesRecheck($ids:[ID!]!){
  shop{currencyCode}
  nodes(ids:$ids){... on Product{${productFields} tags vendor productType}}
}`;
export const recheckMembers = `query CatalogRulesMembers($ids:[ID!]!,$collection:ID!){
  shop{currencyCode}
  nodes(ids:$ids){... on Product{${productFields} inCollection(id:$collection)}}
}`;
export { targetVariants as readVariants };

export const limits = {
  products: 100_000, // matched products in one job
  csvRows: 50_000,
  // One page of a scan. 250 is the documented maximum of `first`. The
  // requested cost of every query at these sizes is derived and asserted in
  // catalog-rules.test.mjs ("every query stays under the single-query cost
  // limit"): the largest is about 700 of the 1,000 points one query may ask.
  page: 250,
  // After a failed read the next attempt asks for half as much, down to
  // these floors: Shopify documents that a large page can fail during
  // execution although its requested cost is within the limit, and says to
  // request fewer objects per page.
  pageFloor: 25,
  variantsFloor: 25,
  // Shopify pages a list of objects up to 25,000 objects deep
  // (https://shopify.dev/docs/api/usage/pagination-graphql, "Pagination
  // limits"). A scan starts a new list behind the last product it read
  // before a cursor gets that deep.
  pageDepth: 25_000,
  variantsPerRead: 100, // one nodes() request
  // Nodes of an interrupted multi-request step are reused for this long,
  // the age the small-store path allows between its preview and its save.
  liveAge: 300_000,
  variantsPerStep: 100, // soft target, a product is never split
  productsPerStep: 50,
  csvPerStep: 250,
  // The local check of one variant compares it with every sibling, so a
  // product with n variants costs n x n. One step does about this many
  // comparisons (a quarter of a second) and a larger product is checked
  // and saved over several steps, so the process never stalls on it.
  factWork: 50_000,
  failures: 6, // consecutive failed steps before a job stops
  reviewAge: 86_400_000, // a review older than this must be rebuilt
  keepDone: 7 * 86_400_000,
  keepIdle: 2 * 86_400_000,
};
const working = new Set(["collecting", "checking", "applying"]);
const open = new Set([...working, "uploading", "review"]);
const allFamily = 1_000_000;

export function migrate(db) {
  // Product titles and SKUs only. No buyer or order data is stored here.
  // The editor column is a keyed hash, never a raw staff ID.
  db.exec(`
    CREATE TABLE IF NOT EXISTS catalog_rules_jobs(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      id TEXT NOT NULL, editor TEXT NOT NULL, kind TEXT NOT NULL,
      value TEXT NOT NULL, label TEXT NOT NULL, name TEXT NOT NULL, date TEXT,
      generation TEXT NOT NULL, state TEXT NOT NULL, resume TEXT, fault TEXT,
      cursor TEXT, currency TEXT, scanned INTEGER NOT NULL DEFAULT 0,
      duplicates INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0, stamp INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL, updated INTEGER NOT NULL, reviewed INTEGER,
      PRIMARY KEY(shop,id));
    CREATE INDEX IF NOT EXISTS catalog_rules_job_state ON catalog_rules_jobs(shop,state);
    CREATE TABLE IF NOT EXISTS catalog_rules_products(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      job TEXT NOT NULL, product TEXT NOT NULL, title TEXT NOT NULL,
      facts TEXT NOT NULL CHECK(json_valid(facts)), variants INTEGER NOT NULL,
      reason TEXT, state TEXT NOT NULL, sig TEXT,
      excluded INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(shop,job,product),
      FOREIGN KEY(shop,job) REFERENCES catalog_rules_jobs(shop,id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS catalog_rules_product_queue ON catalog_rules_products(shop,job,state,product);
    CREATE TABLE IF NOT EXISTS catalog_rules_rows(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      job TEXT NOT NULL, id TEXT NOT NULL, product TEXT, title TEXT,
      sku TEXT NOT NULL, date TEXT NOT NULL, line INTEGER, reason TEXT,
      state TEXT NOT NULL, revision INTEGER, fingerprint TEXT,
      PRIMARY KEY(shop,job,id),
      FOREIGN KEY(shop,job) REFERENCES catalog_rules_jobs(shop,id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS catalog_rules_row_queue ON catalog_rules_rows(shop,job,state,line,id);
    CREATE INDEX IF NOT EXISTS catalog_rules_row_product ON catalog_rules_rows(shop,job,product);
  `);
  // Added after the first release: where the current list of a scan starts
  // (a product number) and how many objects were paged in that list.
  const columns = new Set(
    db
      .prepare("PRAGMA table_info(catalog_rules_jobs)")
      .all()
      .map((column) => column.name),
  );
  if (!columns.has("anchor"))
    db.exec("ALTER TABLE catalog_rules_jobs ADD COLUMN anchor TEXT");
  // The panel sends chunks serially. Retain a receipt for its last upload
  // even if one of its rows was a duplicate and had no row of its own.
  if (!columns.has("csv_receipt"))
    db.exec("ALTER TABLE catalog_rules_jobs ADD COLUMN csv_receipt TEXT");
  if (!columns.has("paged"))
    db.exec(
      "ALTER TABLE catalog_rules_jobs ADD COLUMN paged INTEGER NOT NULL DEFAULT 0",
    );
  // Variant nodes of a step that needs several requests (a product with
  // hundreds of variants), as a JSON object by variant GID, with the time
  // of its oldest answer. Kept until the product's step commits, so an
  // interrupted step continues instead of starting over. Catalog data only.
  const product = new Set(
    db
      .prepare("PRAGMA table_info(catalog_rules_products)")
      .all()
      .map((column) => column.name),
  );
  if (!product.has("live"))
    db.exec("ALTER TABLE catalog_rules_products ADD COLUMN live TEXT");
  if (!product.has("live_read"))
    db.exec("ALTER TABLE catalog_rules_products ADD COLUMN live_read INTEGER");
}

// The review strings of the small-store path, as stable codes. The panel
// translates the codes.
const codes = new Map(
  Object.entries(targetReasons).map(([code, text]) => [text, code]),
);
codes.set("Review sibling eligibility", "siblings");
const code = (text) => (text ? (codes.get(text) ?? "facts") : null);
const number = (gid) => gid.split("/").at(-1);
const variantGid = (id) => "gid://shopify/ProductVariant/" + id;
const future = (date, now) => Date.parse(date + "T12:00Z") > now;
function malformed() {
  return Object.assign(Error("Unexpected catalog response"), {
    name: "CatalogRulesRead",
  });
}

export function editorKey(key, shop, subject) {
  return createHmac("sha256", key)
    .update(JSON.stringify(["catalog-rules-1", shop, String(subject)]))
    .digest("hex");
}
function catalogState(d, shop) {
  return d.one(
    `SELECT i.generation,h.state FROM installations i LEFT JOIN catalog_health h USING(shop)
     WHERE i.shop=?`,
    shop,
  );
}
export function findJob(d, shop, id) {
  return d.one(
    "SELECT * FROM catalog_rules_jobs WHERE shop=? AND id=?",
    shop,
    id,
  );
}
// The single unfinished job of a shop, else its most recent one.
export function latestJob(d, shop) {
  return d.one(
    `SELECT * FROM catalog_rules_jobs WHERE shop=?
     ORDER BY state IN ('collecting','checking','applying','uploading','review') DESC,
       created DESC,rowid DESC LIMIT 1`,
    shop,
  );
}
function openJob(d, shop) {
  return d.one(
    `SELECT * FROM catalog_rules_jobs WHERE shop=?
     AND state IN ('collecting','checking','applying','uploading','review') LIMIT 1`,
    shop,
  );
}
function touch(d, job, fields = {}, now = Date.now()) {
  const entries = Object.entries({ ...fields, updated: now });
  d.run(
    `UPDATE catalog_rules_jobs SET ${entries.map(([k]) => k + "=?").join(",")}
     WHERE shop=? AND id=?`,
    ...entries.map(([, v]) => v),
    job.shop,
    job.id,
  );
}
function stop(d, job, fault, resume = null) {
  touch(d, job, { state: "failed", fault, resume });
  return false;
}

// ---------------------------------------------------------------- start

export function startJob(d, shop, editor, input, now = Date.now()) {
  const info = catalogState(d, shop);
  if (!info?.generation || info.state !== "ready")
    return { ok: false, reason: "sync" };
  const active = openJob(d, shop);
  if (active) return { ok: false, reason: "active" };
  const csv = input.kind === "csv";
  if (!csv && !future(input.date, now)) return { ok: false, reason: "date" };
  const id = randomUUID();
  d.run(
    `INSERT INTO catalog_rules_jobs(shop,id,editor,kind,value,label,name,date,generation,state,created,updated)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
    shop,
    id,
    editor,
    input.kind,
    input.value,
    input.kind === "collection" || input.kind === "catalog" || csv
      ? ""
      : input.value,
    input.name,
    csv ? null : input.date,
    info.generation,
    csv ? "uploading" : "collecting",
    now,
    now,
  );
  return { ok: true, id };
}

// Rows arrive in small chunks because an admin request carries 4 kB at most.
// A repeated chunk (same variant on the same line) is accepted once.
export function uploadRows(d, shop, editor, input, now = Date.now()) {
  const job = findJob(d, shop, input.job);
  if (!job || job.kind !== "csv" || job.editor !== editor)
    return { ok: false, reason: "missing" };
  const receipt = job.csv_receipt ? JSON.parse(job.csv_receipt) : null;
  const digest = createHash("sha256")
    .update(JSON.stringify([input.offset, input.rows]))
    .digest("hex");
  if (
    job.state !== "uploading" ||
    (receipt && input.offset <= receipt.through)
  ) {
    const latest = receipt?.digest === digest;
    // Older uploads and jobs created before the receipt migration must
    // match the stored facts, not just the variant ID.
    if (
      !latest &&
      (!input.rows.length ||
        !input.rows.every(([id, sku, date], index) =>
          d.one(
            "SELECT 1 FROM catalog_rules_rows WHERE shop=? AND job=? AND id=? AND line=? AND sku=? AND date=?",
            shop,
            job.id,
            id,
            input.offset + index,
            sku,
            date,
          ),
        ))
    )
      return { ok: false, reason: "state" };
    if (latest && job.state === "uploading" && input.last)
      touch(d, job, { state: "checking" }, now);
    return { ok: true, rows: countRows(d, job) };
  }
  let result;
  try {
    d.atomic(() => {
      let duplicates = 0;
      input.rows.forEach(([id, sku, date], index) => {
        const line = input.offset + index;
        const known = d.one(
          "SELECT line FROM catalog_rules_rows WHERE shop=? AND job=? AND id=?",
          shop,
          job.id,
          id,
        );
        if (known) {
          if (known.line !== line) duplicates++;
          return;
        }
        d.run(
          `INSERT INTO catalog_rules_rows(shop,job,id,sku,date,line,state)
         VALUES(?,?,?,?,?,?,'pending')`,
          shop,
          job.id,
          id,
          sku,
          date,
          line,
        );
      });
      const rows = countRows(d, job);
      if (rows > limits.csvRows) {
        result = { ok: false, reason: "too_many_rows" };
        throw rollback;
      }
      if (input.last && !rows) {
        result = { ok: false, reason: "empty" };
        throw rollback;
      }
      touch(
        d,
        job,
        {
          csv_receipt: JSON.stringify({
            through: input.offset + input.rows.length - 1,
            digest,
          }),
          duplicates: job.duplicates + duplicates,
          scanned: rows,
          ...(input.last ? { state: "checking" } : {}),
        },
        now,
      );
      result = { ok: true, rows };
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return result;
}
const rollback = Symbol("rollback");
function countRows(d, job) {
  return d.one(
    "SELECT count(*) n FROM catalog_rules_rows WHERE shop=? AND job=?",
    job.shop,
    job.id,
  ).n;
}

// ---------------------------------------------------------------- steps

// A smaller request after each failed step, never below the floor.
const shrink = (size, floor, failures) =>
  Math.max(Math.min(size, floor), size >> Math.min(failures, 8));
function pause() {
  return Object.assign(Error("Step paused"), { name: "CatalogRulesPause" });
}
// Read the live variant nodes of one step. `groups` lists the variant GIDs
// of each product. A step that fits one request keeps nothing. A larger one
// (a product with hundreds of variants) stores each answered request with
// its product, so a failed read, a throttled one, a restart or the end of
// the time budget continues behind the last answered request.
async function variants(d, job, g, groups, until) {
  const live = new Map();
  const size = shrink(
    limits.variantsPerRead,
    limits.variantsFloor,
    job.failures,
  );
  const owner = new Map();
  for (const { product, ids } of groups)
    for (const id of ids) owner.set(id, product);
  const ids = [...owner.keys()];
  const keep = ids.length > size;
  // product -> { nodes, read }: what is stored for it and since when.
  const held = new Map();
  if (keep) {
    const fresh = Date.now() - limits.liveAge;
    for (const { product } of groups) {
      const row = d.one(
        `SELECT live,live_read FROM catalog_rules_products
         WHERE shop=? AND job=? AND product=? AND live IS NOT NULL AND live_read>?`,
        job.shop,
        job.id,
        product,
        fresh,
      );
      if (!row) continue;
      const nodes = JSON.parse(row.live);
      held.set(product, { nodes, read: row.live_read });
      for (const [id, node] of Object.entries(nodes))
        if (owner.get(id) === product) live.set(id, node);
    }
  }
  const missing = ids.filter((id) => !live.has(id));
  for (let at = 0; at < missing.length; at += size) {
    const part = missing.slice(at, at + size);
    const nodes = (await g(targetVariants, { ids: part }))?.nodes;
    if (
      !Array.isArray(nodes) ||
      nodes.length !== part.length ||
      nodes.some((n, i) => n && n.id !== part[i])
    )
      throw malformed();
    nodes.forEach((node, i) => live.set(part[i], node));
    if (!keep) continue;
    const read = Date.now();
    const touched = new Set();
    nodes.forEach((node, i) => {
      const product = owner.get(part[i]);
      if (!held.has(product)) held.set(product, { nodes: {}, read });
      held.get(product).nodes[part[i]] = node;
      touched.add(product);
    });
    d.atomic(() => {
      for (const product of touched)
        d.run(
          `UPDATE catalog_rules_products SET live=?,live_read=?
           WHERE shop=? AND job=? AND product=?`,
          JSON.stringify(held.get(product).nodes),
          held.get(product).read,
          job.shop,
          job.id,
          product,
        );
    });
    // The shop lock is held during a step: hand it back between requests
    // once the caller's time is used up.
    if (at + size < missing.length && read >= until) throw pause();
  }
  return live;
}
const forget = (d, job, product) =>
  d.run(
    `UPDATE catalog_rules_products SET live=NULL,live_read=NULL
     WHERE shop=? AND job=? AND product=? AND live IS NOT NULL`,
    job.shop,
    job.id,
    product,
  );
// Whole products only, up to about one variant read per step.
function take(rows) {
  const batch = [];
  let total = 0;
  for (const row of rows) {
    if (batch.length && total + row.variants > limits.variantsPerStep) break;
    batch.push(row);
    total += row.variants;
  }
  return batch;
}
function signature(product, verdict) {
  return createHash("sha256")
    .update(JSON.stringify([product, verdict.rows]))
    .digest("hex");
}
const slice = (family) =>
  Math.max(1, Math.floor(limits.factWork / Math.max(family, 1)));
// CSV rows of one step: as many as fit the same amount of comparisons.
function within(rows) {
  let work = 0;
  const part = [];
  for (const row of rows) {
    work += row.family ?? 1;
    if (part.length && work > limits.factWork) break;
    part.push(row);
  }
  return part;
}
// batchFact refuses a structurally broken family by throwing.
function fact(d, shop, row, now) {
  try {
    const result = batchFact(d, shop, row, now);
    return { ...result, code: code(result.reason) };
  } catch {
    return { ...row, code: "facts" };
  }
}

// Read one page of the source. Products that already fail a check that needs
// only the synced catalog are excluded here, so a whole-catalog job reads
// live variants only for products that can still qualify.
async function collect(d, job, g) {
  const scan = job.kind !== "collection";
  const first = shrink(limits.page, limits.pageFloor, job.failures);
  const data = scan
    ? await g(scanProducts, {
        first,
        after: job.cursor,
        // Only after a restart behind the documented paging depth. `id` is
        // a documented range filter of `products` and equals the sort key.
        query: job.anchor ? "id:>" + job.anchor : null,
      })
    : await g(scanCollection, { id: job.value, first, after: job.cursor });
  const currency = data?.shop?.currencyCode;
  if (typeof currency !== "string" || !currency) throw malformed();
  if (!scan && data.collection === null) return stop(d, job, "source");
  if (
    !scan &&
    (data.collection?.id !== job.value ||
      typeof data.collection.title !== "string")
  )
    throw malformed();
  const source = scan ? data.products : data.collection.products;
  const more = source?.pageInfo?.hasNextPage,
    end = source?.pageInfo?.endCursor;
  if (
    !Array.isArray(source?.nodes) ||
    source.nodes.length > first ||
    typeof more !== "boolean" ||
    (more &&
      (typeof end !== "string" ||
        !end ||
        end === job.cursor ||
        !source.nodes.length))
  )
    throw malformed();
  if (job.currency && job.currency !== currency)
    return stop(d, job, "currency");
  // targetProduct validates every node, member or not.
  const members = source.nodes
    .map((p) => targetProduct(p, job.kind, job.value))
    .filter(Boolean);
  // A scan must arrive in ascending ID order, behind everything read so
  // far. Anything else would make the restart below skip products.
  let last = job.anchor ? BigInt(job.anchor) : 0n;
  if (scan)
    for (const node of source.nodes) {
      const id = BigInt(number(node.id));
      if (id <= last) throw malformed();
      last = id;
    }
  const paged = job.paged + source.nodes.length;
  // The next page would pass the paging depth: a scan continues in a new
  // list that starts behind the last product. A collection has no such
  // filter, so a larger collection is refused instead of read in part.
  const deep = more && paged + limits.page > limits.pageDepth;
  if (deep && !scan) return stop(d, job, "collection_limit");
  let within = true;
  d.atomic(() => {
    for (const p of members) {
      const items = localFamily(d, job.shop, p.id, allFamily);
      const reason = targetStructure(p, items)
        ? code(familyReason(items))
        : "unpublished";
      d.run(
        `INSERT OR IGNORE INTO catalog_rules_products(shop,job,product,title,facts,variants,reason,state)
         VALUES(?,?,?,?,?,?,?,?)`,
        job.shop,
        job.id,
        number(p.id),
        p.title,
        JSON.stringify(p),
        items.length || p.count,
        reason,
        reason ? "excluded" : "pending",
      );
    }
    const matched = d.one(
      "SELECT count(*) n FROM catalog_rules_products WHERE shop=? AND job=?",
      job.shop,
      job.id,
    ).n;
    within = matched <= limits.products;
    touch(d, job, {
      cursor: more && !deep ? end : null,
      anchor: deep ? String(last) : job.anchor,
      paged: deep ? 0 : paged,
      currency,
      scanned: job.scanned + source.nodes.length,
      label: scan ? job.label : data.collection.title.slice(0, 255),
      state: more ? "collecting" : "checking",
      failures: 0,
    });
  });
  return within || stop(d, job, "too_large");
}

function review(d, job) {
  touch(d, job, {
    state: "review",
    stamp: job.stamp + 1,
    reviewed: Date.now(),
    failures: 0,
  });
  return false;
}

async function check(d, job, g, until) {
  const now = Date.now();
  if (job.kind === "csv") {
    const rows = within(
      d.all(
        `SELECT r.id,r.sku,r.date,
          (SELECT i.variant_count FROM items i WHERE i.shop=r.shop AND i.id=r.id) family
         FROM catalog_rules_rows r WHERE r.shop=? AND r.job=? AND r.state='pending'
         ORDER BY r.line,r.id LIMIT ?`,
        job.shop,
        job.id,
        limits.csvPerStep,
      ),
    );
    if (!rows.length) return review(d, job);
    d.atomic(() => {
      for (const row of rows) {
        const result = fact(d, job.shop, row, now);
        d.run(
          `UPDATE catalog_rules_rows SET state=?,reason=?,revision=?,fingerprint=?
           WHERE shop=? AND job=? AND id=?`,
          result.code ? "excluded" : "checked",
          result.code,
          result.revision ?? null,
          result.fingerprint ?? null,
          job.shop,
          job.id,
          row.id,
        );
      }
      touch(d, job, { failures: 0 }, now);
    });
    return true;
  }
  const batch = take(
    d.all(
      `SELECT product,facts,variants FROM catalog_rules_products
       WHERE shop=? AND job=? AND state='pending' ORDER BY product LIMIT ?`,
      job.shop,
      job.id,
      limits.productsPerStep,
    ),
  ).map((row) => ({ ...row, p: JSON.parse(row.facts) }));
  if (!batch.length) return review(d, job);
  const live = await variants(
    d,
    job,
    g,
    batch.map(({ product, p }) => ({
      product,
      ids: localFamily(d, job.shop, p.id, allFamily).map((i) =>
        variantGid(i.id),
      ),
    })),
    until,
  );
  d.atomic(() => {
    for (const { product, p } of batch) {
      // Read the family again: the synced catalog may have moved during
      // the request. A variant without a live node counts as changed.
      const items = localFamily(d, job.shop, p.id, allFamily);
      const verdict = targetVerdict(p, items, job.currency, live);
      const reason = code(verdict.reason);
      const stored = `FROM catalog_rules_rows INDEXED BY catalog_rules_row_product
        WHERE shop=? AND job=? AND product=?`;
      if (reason)
        // Rows of an earlier part of a large product no longer apply.
        d.run("DELETE " + stored, job.shop, job.id, product);
      else {
        // A large product is checked in parts. Its rows so far are kept.
        const known = new Set(
          d
            .all("SELECT id " + stored, job.shop, job.id, product)
            .map((row) => row.id),
        );
        const todo = verdict.rows.filter((row) => !known.has(row.id));
        for (const row of todo.slice(0, slice(items.length))) {
          const input = { id: row.id, sku: row.sku, date: job.date };
          const result = row.reason
            ? { code: code(row.reason) }
            : fact(d, job.shop, input, now);
          d.run(
            `INSERT OR REPLACE INTO catalog_rules_rows(shop,job,id,product,title,sku,date,reason,state,revision,fingerprint)
             VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
            job.shop,
            job.id,
            row.id,
            product,
            row.title,
            row.sku,
            job.date,
            result.code,
            result.code ? "excluded" : "checked",
            result.revision ?? null,
            result.fingerprint ?? null,
          );
        }
        if (todo.length > slice(items.length)) {
          // The product stays in the queue for its next part.
          continue;
        }
      }
      d.run(
        `UPDATE catalog_rules_products SET state=?,reason=?,sig=?
         WHERE shop=? AND job=? AND product=?`,
        reason ? "excluded" : "checked",
        reason,
        signature(p, verdict),
        job.shop,
        job.id,
        product,
      );
      forget(d, job, product);
    }
    touch(d, job, { failures: 0 }, now);
  });
  return true;
}

// Write the drafts of rows whose facts still equal the reviewed ones.
function save(d, job, rows, now) {
  const facts = rows.map((row) => ({
    row,
    result: fact(
      d,
      job.shop,
      { id: row.id, sku: row.sku, date: row.date },
      now,
    ),
  }));
  for (const { row, result } of facts) {
    const same =
      !result.code &&
      result.revision === row.revision &&
      result.fingerprint === row.fingerprint;
    if (same) writeBatchDraft(d, job.shop, result, job.name, now);
    d.run(
      `UPDATE catalog_rules_rows SET state=?,reason=? WHERE shop=? AND job=? AND id=?`,
      same ? "saved" : "skipped",
      same ? null : "moved",
      job.shop,
      job.id,
      row.id,
    );
  }
}
function finish(d, job) {
  touch(d, job, { state: "done", failures: 0 });
  return false;
}

async function apply(d, job, g, until) {
  const now = Date.now();
  if (job.kind === "csv") {
    const rows = within(
      d.all(
        `SELECT r.id,r.sku,r.date,r.revision,r.fingerprint,
          (SELECT i.variant_count FROM items i WHERE i.shop=r.shop AND i.id=r.id) family
         FROM catalog_rules_rows r WHERE r.shop=? AND r.job=? AND r.state='checked'
         ORDER BY r.line,r.id LIMIT ?`,
        job.shop,
        job.id,
        limits.csvPerStep,
      ),
    );
    if (!rows.length) return finish(d, job);
    d.atomic(() => {
      save(d, job, rows, now);
      touch(d, job, { failures: 0 }, now);
    });
    return true;
  }
  const ready = (product) =>
    d.all(
      `SELECT id,sku,date,revision,fingerprint FROM catalog_rules_rows INDEXED BY catalog_rules_row_product
       WHERE shop=? AND job=? AND product=? AND state='checked' ORDER BY id`,
      job.shop,
      job.id,
      product,
    );
  const queue = take(
    d.all(
      `SELECT product,facts,sig,variants,excluded FROM catalog_rules_products
       WHERE shop=? AND job=? AND state='checked' ORDER BY product LIMIT ?`,
      job.shop,
      job.id,
      limits.productsPerStep,
    ),
  );
  if (!queue.length) return finish(d, job);
  const applied = (product) =>
    d.run(
      "UPDATE catalog_rules_products SET state='applied',live=NULL,live_read=NULL WHERE shop=? AND job=? AND product=?",
      job.shop,
      job.id,
      product,
    );
  // Products excluded in the review, or without an eligible variant, need
  // no read. They leave the queue untouched.
  const batch = queue.filter(
    (row) => !row.excluded && ready(row.product).length,
  );
  if (!batch.length) {
    d.atomic(() => {
      for (const row of queue) applied(row.product);
      touch(d, job, { failures: 0 }, now);
    });
    return true;
  }
  // Every product is read again: membership, publication and structure.
  const ids = batch.map((row) => JSON.parse(row.facts).id);
  const inCollection = job.kind === "collection";
  const data = inCollection
    ? await g(recheckMembers, { ids, collection: job.value })
    : await g(recheckProducts, { ids });
  const currency = data?.shop?.currencyCode;
  if (
    typeof currency !== "string" ||
    !Array.isArray(data.nodes) ||
    data.nodes.length !== ids.length ||
    data.nodes.some(
      (n, i) =>
        n &&
        (n.id !== ids[i] ||
          (inCollection && typeof n.inCollection !== "boolean")),
    )
  )
    throw malformed();
  const members = data.nodes.map((node) =>
    node && (!inCollection || node.inCollection)
      ? targetProduct(node, job.kind, job.value)
      : null,
  );
  const live = await variants(
    d,
    job,
    g,
    batch.flatMap(({ product }, index) =>
      members[index]
        ? [
            {
              product,
              ids: localFamily(d, job.shop, members[index].id, allFamily).map(
                (i) => variantGid(i.id),
              ),
            },
          ]
        : [],
    ),
    until,
  );
  d.atomic(() => {
    // A large product is saved in parts and stays in the queue meanwhile.
    const unfinished = new Set();
    batch.forEach(({ product, sig }, index) => {
      const p = members[index];
      const rows = ready(product);
      // Drafts this job saved for an earlier part of a large product are
      // not a change of the product: without this, saving the first part
      // would turn the rest into "existing draft kept".
      const saved = new Set(
        d
          .all(
            `SELECT id FROM catalog_rules_rows INDEXED BY catalog_rules_row_product
             WHERE shop=? AND job=? AND product=? AND state='saved'`,
            job.shop,
            job.id,
            product,
          )
          .map((row) => row.id),
      );
      const items = p
        ? localFamily(d, job.shop, p.id, allFamily).map((item) =>
            saved.has(item.id) ? { ...item, drafted: 0 } : item,
          )
        : [];
      const unchanged =
        p && sig === signature(p, targetVerdict(p, items, currency, live));
      if (unchanged) {
        const part = rows.slice(0, slice(items.length));
        save(d, job, part, now);
        if (part.length < rows.length) unfinished.add(product);
      } else
        d.run(
          `UPDATE catalog_rules_rows INDEXED BY catalog_rules_row_product SET state='skipped',reason='moved'
           WHERE shop=? AND job=? AND product=? AND state='checked'`,
          job.shop,
          job.id,
          product,
        );
    });
    for (const row of queue)
      if (!unfinished.has(row.product)) applied(row.product);
    touch(d, job, { failures: 0 }, now);
  });
  return true;
}

// Run bounded steps of the shop's unfinished job. Never throws: a failed
// step keeps its cursor and is repeated by the next call. Only queries are
// sent, so repeating a step cannot repeat a Shopify write.
export async function advance(d, shop, g, { budget = 2500, steps = 1000 }) {
  const until = Date.now() + budget;
  for (let done = 0; done < steps; done++) {
    const job = openJob(d, shop);
    if (!job || !working.has(job.state)) return;
    const info = catalogState(d, shop);
    // A reinstall starts a new catalog generation. Old reviews end here.
    if (info?.generation !== job.generation) return stop(d, job, "reinstalled");
    if (info.state !== "ready") return; // wait for the product sync
    try {
      const step =
        job.state === "collecting"
          ? collect
          : job.state === "checking"
            ? check
            : apply;
      if (!(await step(d, job, g, until))) return;
    } catch (error) {
      // Throttling is not a fault: keep the cursor and continue later. The
      // same holds for a long step that handed the shop lock back.
      if (
        error?.name === "ShopifyThrottled" ||
        error?.name === "CatalogRulesPause"
      )
        return;
      const failures = job.failures + 1;
      if (failures >= limits.failures) stop(d, job, "read", job.state);
      else touch(d, job, { failures });
      return;
    }
    if (Date.now() >= until) return;
  }
}

// ---------------------------------------------------------------- review

function mine(d, shop, editor, id, state) {
  const job = findJob(d, shop, id);
  return job && job.editor === editor && (!state || job.state === state)
    ? job
    : null;
}

export function excludeProduct(d, shop, editor, input) {
  const job = mine(d, shop, editor, input.job, "review");
  if (!job || job.kind === "csv") return { ok: false, reason: "state" };
  const changed = d.run(
    `UPDATE catalog_rules_products SET excluded=? WHERE shop=? AND job=? AND product=?
     AND reason IS NULL AND excluded<>?`,
    Number(input.excluded),
    shop,
    job.id,
    input.product,
    Number(input.excluded),
  );
  if (changed.changes) touch(d, job, { stamp: job.stamp + 1 });
  return { ok: true, changed: changed.changes > 0 };
}

// The confirmation names the review it saw. Any later exclusion change
// moves the stamp, so an outdated tab cannot confirm a different selection.
export function confirmJob(d, shop, editor, input, now = Date.now()) {
  const job = mine(d, shop, editor, input.job);
  if (!job) return { ok: false, reason: "missing" };
  if (
    (job.state === "applying" || job.state === "done") &&
    job.stamp === input.stamp
  )
    return { ok: true }; // a repeated confirmation
  if (job.state !== "review" || job.stamp !== input.stamp)
    return { ok: false, reason: "changed" };
  // A reinstall replaced the synced catalog the review was built on.
  if (catalogState(d, shop)?.generation !== job.generation) {
    stop(d, job, "reinstalled");
    return { ok: false, reason: "reinstalled" };
  }
  if (job.reviewed <= now - limits.reviewAge)
    return { ok: false, reason: "stale" };
  if (job.date && !future(job.date, now)) return { ok: false, reason: "date" };
  if (!included(d, job).variants) return { ok: false, reason: "empty" };
  touch(d, job, { state: "applying", failures: 0 }, now);
  return { ok: true };
}

export function cancelJob(d, shop, input) {
  const job = findJob(d, shop, input.job);
  if (!job) return { ok: false, reason: "missing" };
  if (open.has(job.state)) touch(d, job, { state: "cancelled" });
  return { ok: true };
}

// Continue a job that stopped after repeated failed reads.
export function retryJob(d, shop, editor, input, now = Date.now()) {
  const job = mine(d, shop, editor, input.job, "failed");
  if (!job || !working.has(job.resume)) return { ok: false, reason: "state" };
  if (openJob(d, shop)) return { ok: false, reason: "active" };
  // Saving continues only under a review that could still be confirmed.
  if (job.resume === "applying" && job.reviewed <= now - limits.reviewAge)
    return { ok: false, reason: "stale" };
  touch(d, job, { state: job.resume, resume: null, fault: null, failures: 0 });
  return { ok: true };
}

// ---------------------------------------------------------------- views

function included(d, job) {
  const row = d.one(
    `SELECT count(*) variants,count(DISTINCT r.product) products FROM catalog_rules_rows r
     LEFT JOIN catalog_rules_products p ON p.shop=r.shop AND p.job=r.job AND p.product=r.product
     WHERE r.shop=? AND r.job=? AND r.reason IS NULL AND r.state='checked'
     AND coalesce(p.excluded,0)=0`,
    job.shop,
    job.id,
  );
  return row;
}

export function summary(d, job, editor) {
  const { shop, id } = job;
  const reasons = {};
  const add = (reason, products, rows) => {
    const entry = (reasons[reason] ??= { products: 0, variants: 0 });
    entry.products += products;
    entry.variants += rows;
  };
  const products = { matched: 0, checked: 0, applied: 0 };
  for (const row of d.all(
    `SELECT state,reason,count(*) n,sum(variants) v FROM catalog_rules_products
     WHERE shop=? AND job=? GROUP BY state,reason`,
    shop,
    id,
  )) {
    products.matched += row.n;
    if (row.state !== "pending") products.checked += row.n;
    if (row.state === "applied") products.applied += row.n;
    if (row.reason) add(row.reason, row.n, row.v);
  }
  const rows = { total: 0, pending: 0, saved: 0, skipped: 0 };
  for (const row of d.all(
    `SELECT state,reason,count(*) n FROM catalog_rules_rows
     WHERE shop=? AND job=? GROUP BY state,reason`,
    shop,
    id,
  )) {
    rows.total += row.n;
    if (row.state === "pending") rows.pending += row.n;
    if (row.state === "saved") rows.saved += row.n;
    if (row.state === "skipped") rows.skipped += row.n;
    if (row.reason) add(row.reason, 0, row.n);
  }
  const removed = d.one(
    `SELECT count(DISTINCT p.product) products,count(r.id) variants FROM catalog_rules_products p
     LEFT JOIN catalog_rules_rows r ON r.shop=p.shop AND r.job=p.job AND r.product=p.product
       AND r.reason IS NULL AND r.state='checked'
     WHERE p.shop=? AND p.job=? AND p.excluded=1`,
    shop,
    id,
  );
  if (removed.products) add("excluded", removed.products, removed.variants);
  const ready = included(d, job);
  const scan = job.kind !== "collection" && job.kind !== "csv";
  return {
    id,
    kind: job.kind,
    label: job.label,
    name: job.name,
    date: job.date,
    state: job.state,
    fault: job.fault,
    retryable: job.state === "failed" && working.has(job.resume),
    mine: job.editor === editor,
    stamp: job.stamp,
    created: job.created,
    updated: job.updated,
    waiting: working.has(job.state) && catalogState(d, shop)?.state !== "ready",
    retrying: job.failures,
    scanned: job.scanned,
    // The synced catalog gives a scan its expected size.
    estimate:
      scan && job.state === "collecting"
        ? d.one(
            "SELECT count(DISTINCT product_gid) n FROM items WHERE shop=? AND url IS NOT NULL",
            shop,
          ).n
        : null,
    duplicates: job.duplicates,
    products,
    rows,
    included: ready,
    saved: rows.saved,
    skipped: rows.skipped,
    reasons,
  };
}

// One page of the review, by product for a rule and by row for a CSV.
export function listRows(d, shop, input) {
  const job = findJob(d, shop, input.job);
  if (!job) return { ok: false, reason: "missing" };
  const size = 50,
    after = input.after ?? "";
  let rows;
  if (input.product)
    rows = d.all(
      `SELECT id,title,sku,date,reason,state FROM catalog_rules_rows INDEXED BY catalog_rules_row_product
       WHERE shop=? AND job=? AND product=? AND id>? ORDER BY id LIMIT ?`,
      shop,
      job.id,
      input.product,
      after,
      size + 1,
    );
  else if (job.kind === "csv") {
    const filter =
      input.view === "included"
        ? "AND reason IS NULL"
        : input.view === "excluded"
          ? "AND reason IS NOT NULL"
          : "";
    rows = d.all(
      `SELECT id,line,sku,date,reason,state FROM catalog_rules_rows
       WHERE shop=? AND job=? AND id>? ${filter} ORDER BY id LIMIT ?`,
      shop,
      job.id,
      after,
      size + 1,
    );
  } else {
    const ready = `EXISTS(SELECT 1 FROM catalog_rules_rows r WHERE r.shop=p.shop AND r.job=p.job
      AND r.product=p.product AND r.reason IS NULL)`;
    const filter =
      input.view === "included"
        ? `AND p.reason IS NULL AND p.excluded=0 AND p.state<>'pending' AND ${ready}`
        : input.view === "excluded"
          ? `AND (p.reason IS NOT NULL OR p.excluded=1 OR (p.state<>'pending' AND NOT ${ready}))`
          : "";
    rows = d.all(
      `SELECT p.product id,p.title,p.variants,p.reason,p.excluded,p.state,
        (SELECT count(*) FROM catalog_rules_rows r WHERE r.shop=p.shop AND r.job=p.job
          AND r.product=p.product AND r.reason IS NULL) ready
       FROM catalog_rules_products p
       WHERE p.shop=? AND p.job=? AND p.product>? ${filter} ORDER BY p.product LIMIT ?`,
      shop,
      job.id,
      after,
      size + 1,
    );
  }
  const more = rows.length > size;
  if (more) rows.pop();
  return { ok: true, rows, next: more ? rows.at(-1).id : null };
}

// One page of the exclusion list for a file export: first the products the
// whole of which is excluded (by a check or by the editor), then the single
// variants and CSV rows with a reason. Catalog data only.
export function exportRows(d, shop, input) {
  const job = findJob(d, shop, input.job);
  if (!job) return { ok: false, reason: "missing" };
  const size = 400,
    after = input.after ?? "";
  const rows =
    input.part === "products"
      ? d.all(
          `SELECT product,title,variants,coalesce(reason,'excluded') reason
           FROM catalog_rules_products
           WHERE shop=? AND job=? AND product>? AND (reason IS NOT NULL OR excluded=1)
           ORDER BY product LIMIT ?`,
          shop,
          job.id,
          after,
          size + 1,
        )
      : d.all(
          `SELECT id,product,title,sku,date,line,reason FROM catalog_rules_rows
           WHERE shop=? AND job=? AND id>? AND reason IS NOT NULL ORDER BY id LIMIT ?`,
          shop,
          job.id,
          after,
          size + 1,
        );
  const more = rows.length > size;
  if (more) rows.pop();
  return {
    ok: true,
    rows,
    next: more ? (rows.at(-1).product ?? rows.at(-1).id) : null,
  };
}

// ---------------------------------------------------------------- retention

// Finished jobs are kept for a week as a record of what was drafted.
// Abandoned uploads and unanswered reviews go after two days.
export function expireJobs(d, shop, now) {
  const old = d.all(
    `SELECT id FROM catalog_rules_jobs WHERE shop=? AND (
       (state IN ('done','failed','cancelled') AND updated<=?) OR
       (state NOT IN ('done','failed','cancelled') AND updated<=?))
     LIMIT 6`,
    shop,
    now - limits.keepDone,
    now - limits.keepIdle,
  );
  // One job can own tens of thousands of rows, so bound each pass.
  for (const { id } of old.slice(0, 5)) {
    d.run("DELETE FROM catalog_rules_rows WHERE shop=? AND job=?", shop, id);
    d.run(
      "DELETE FROM catalog_rules_products WHERE shop=? AND job=?",
      shop,
      id,
    );
    d.run("DELETE FROM catalog_rules_jobs WHERE shop=? AND id=?", shop, id);
  }
  return old.length > 5;
}
export function eraseShop(d, shop) {
  for (const table of ["rows", "products", "jobs"])
    d.run(`DELETE FROM catalog_rules_${table} WHERE shop=?`, shop);
}
