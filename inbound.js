import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { CampaignError } from "./campaigns.js";

// A shop's private receiving log. It cannot be used for stock eligibility,
// checkout, sales caps, alert delivery or available inventory calculations.
export function migrateInbound(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS inbound_lines(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      line TEXT NOT NULL, variant TEXT NOT NULL, reference TEXT NOT NULL,
      due TEXT NOT NULL, expected INTEGER NOT NULL CHECK(expected BETWEEN 1 AND 999999),
      received INTEGER NOT NULL CHECK(received BETWEEN 0 AND expected),
      state TEXT NOT NULL CHECK(state IN ('open','received','cancelled')),
      revision INTEGER NOT NULL CHECK(revision>0), changed INTEGER NOT NULL,
      PRIMARY KEY(shop,line), UNIQUE(shop,variant,reference),
      CHECK((state='received')=(expected=received)));
    CREATE INDEX IF NOT EXISTS inbound_status ON inbound_lines(shop,state,due,line);
    CREATE TABLE IF NOT EXISTS inbound_events(
      shop TEXT NOT NULL, line TEXT NOT NULL, revision INTEGER NOT NULL,
      request TEXT NOT NULL, digest TEXT NOT NULL,
      mode TEXT NOT NULL CHECK(mode IN ('create','edit','receive','cancel')),
      reference TEXT NOT NULL, due TEXT NOT NULL, expected INTEGER NOT NULL,
      received INTEGER NOT NULL, changed INTEGER NOT NULL,
      PRIMARY KEY(shop,line,revision), UNIQUE(shop,request),
      FOREIGN KEY(shop,line) REFERENCES inbound_lines(shop,line) ON DELETE CASCADE);
  `);
}

const variant = z.string().regex(/^[1-9]\d{0,23}$/);
const units = z.int().min(1).max(999999);
const action = z.literal("inbound");
const base = {
  action,
  variant,
  proof: z.string().regex(/^[0-9a-f]{64}$/),
  requestId: z.uuid(),
};
const existing = {
  ...base,
  line: z.uuid(),
  revision: z
    .int()
    .positive()
    .max(Number.MAX_SAFE_INTEGER - 1),
};
const expected = {
  reference: z.string().regex(/^PO-[1-9]\d{0,5}$/),
  due: z.iso.date(),
  expected: units,
};
const exportLine = z
  .object({
    variant,
    ...expected,
    received: z.int().min(0),
    state: z.enum(["open", "received", "cancelled"]),
    revision: z.int().positive(),
  })
  .refine(
    (row) =>
      row.received <= row.expected &&
      (row.state === "received") === (row.received === row.expected),
  );
const schema = z.discriminatedUnion("mode", [
  z.strictObject({
    action,
    mode: z.literal("export"),
    variant: variant.optional(),
    closed: z.boolean(),
    proof: base.proof,
    expires: z.int().positive(),
  }),
  z.strictObject({
    action,
    mode: z.literal("list"),
    variant: variant.optional(),
    closed: z.boolean().default(false),
    page: z.int().min(0).max(1000000).default(0),
    schedulePage: z.int().min(0).max(1000000).default(0),
  }),
  z.strictObject({
    ...base,
    mode: z.literal("create"),
    revision: z.literal(0),
    ...expected,
  }),
  z.strictObject({ ...existing, mode: z.literal("edit"), ...expected }),
  z.strictObject({ ...existing, mode: z.literal("receive"), quantity: units }),
  z.strictObject({
    ...existing,
    mode: z.literal("cancel"),
    confirmed: z.literal(true),
  }),
]);
function reject(code = "inbound_conflict") {
  throw new CampaignError(code, 409);
}
const future = (now) => new Date(now).toISOString().slice(0, 10);
const pageSize = 25;
const schedulePageSize = 14;
const exportLimit = 1000;
const exportLifetime = 300000;
const fields =
  "line,variant,reference,due,expected,received,state,revision,changed";

// The log has one current row per receipt. Reading the event history would
// count corrections and retries as new arrivals. Never join Shopify stock.
function readSchedule(d, cmd, where, args, checked) {
  const open = where + " AND state='open'";
  const { total, nextSeven, invalid } = d.one(
    `SELECT COUNT(DISTINCT due) total,
       COALESCE(SUM(CASE WHEN due>=? AND due<? THEN expected-received ELSE 0 END),0) nextSeven,
       COUNT(CASE WHEN length(due)<>10 OR date(due,'+0 days') IS NOT due
         OR typeof(expected)<>'integer' OR typeof(received)<>'integer'
         OR length(variant) NOT BETWEEN 1 AND 24 OR variant GLOB '*[^0-9]*'
         OR substr(variant,1,1)='0' THEN 1 END) invalid
     FROM inbound_lines WHERE ${open}`,
    future(checked),
    future(checked + 7 * 86400000),
    ...args,
  );
  if (invalid) return { complete: false };
  const page = Math.min(
    cmd.schedulePage,
    Math.max(0, Math.ceil(total / schedulePageSize) - 1),
  );
  const days = d.all(
    `SELECT due,COUNT(*) AS lines,SUM(expected-received) units
       FROM inbound_lines WHERE ${open}
       GROUP BY due ORDER BY due LIMIT ? OFFSET ?`,
    ...args,
    schedulePageSize,
    page * schedulePageSize,
  );
  return {
    complete: true,
    variant: cmd.variant ?? null,
    checked,
    nextSeven,
    total,
    page,
    days,
  };
}

// A read of the completed catalog, never the webhook payload or a derived
// location total. Nothing from this comparison authorizes a stock update.
function stockCheck(d, shop, id, health, installed, checked, received) {
  const validTime = (n) => Number.isSafeInteger(n) && n > 0 && n <= checked;
  const synced = validTime(health?.completed) ? health.completed : null;
  const result = { variant: id, checked, synced, received };
  const unknown = { ...result, state: "unknown" };
  if (!synced || !validTime(health.attempted)) return unknown;
  const attempted = health.attempted;
  if (health.state !== "ready" || checked - attempted >= 300000)
    return { ...result, state: "stale" };
  if (
    attempted > synced ||
    (installed !== null && (!validTime(installed) || installed > attempted))
  )
    return unknown;
  if (
    !d.one(
      `SELECT 1 FROM catalog_binding JOIN installations USING(shop,generation)
      WHERE shop=? AND attempted=? AND completed=?`,
      shop,
      attempted,
      synced,
    )
  )
    return unknown;
  const row = d.one(
    `SELECT s.dirty,
       EXISTS(SELECT 1 FROM inventory_events e WHERE e.shop=s.shop
         AND (e.processed IS NULL OR e.received>?)) pending,
       i.product_gid product, m.id listed,
       CASE WHEN typeof(i.stock)='integer' AND i.stock BETWEEN -2147483648 AND 2147483647 THEN i.stock END online
     FROM stores s LEFT JOIN items i ON i.shop=s.shop AND i.id=? AND length(trim(i.url))>0
     LEFT JOIN catalog_meta m ON m.shop=i.shop AND m.id=i.id
     WHERE s.shop=?`,
    attempted,
    id,
    shop,
  );
  if (row?.dirty !== 0 || row.pending) return { ...result, state: "pending" };
  if (
    row.listed !== id ||
    !/^gid:\/\/shopify\/Product\/[1-9]\d{0,23}$/.test(row.product)
  )
    return { ...result, state: "missing" };
  if (!Number.isSafeInteger(row.online)) return unknown;
  // A closed or cancelled line can still have a receipt since the last
  // catalog scan. Check only this variant and never treat an edit as receipt.
  if (
    d.one(
      `SELECT 1 FROM inbound_lines l JOIN inbound_events e USING(shop,line)
      WHERE l.shop=? AND l.variant=? AND e.mode='receive' AND e.changed>=? LIMIT 1`,
      shop,
      id,
      attempted,
    )
  )
    return { ...result, state: "receipt" };
  return {
    ...result,
    state: "ready",
    attempted,
    product: row.product,
    online: row.online,
  };
}

// Called only after the server has verified online owner + editor access.
// Proofs never carry a Shopify identity, supplier details, or an email address.
export function inbound(d, shop, subject, key, body) {
  const cmd = schema.parse(body);
  if (
    !variant.safeParse(subject).success &&
    !(Number.isSafeInteger(subject) && subject > 0)
  )
    throw new CampaignError("staff_access", 403);
  let response;
  d.atomic(() => {
    const installed = d.one(
      "SELECT generation,installed FROM installations WHERE shop=?",
      shop,
    );
    if (!installed) throw new CampaignError("staff_access", 403);
    const tag = (...parts) =>
      createHmac("sha256", key)
        .update(
          JSON.stringify([
            "incoming-v1",
            shop,
            installed.generation,
            String(subject),
            ...parts,
          ]),
        )
        .digest("hex");
    const now = Date.now(),
      today = future(now);
    const health = d.one("SELECT * FROM catalog_health WHERE shop=?", shop);
    const enabled =
      health?.state === "ready" &&
      health.completed > 0 &&
      health.attempted <= health.completed;
    const context = (id) => {
      const item =
        enabled &&
        d.one(
          `SELECT i.product_gid,i.title,m.sku FROM items i
        LEFT JOIN catalog_meta m USING(shop,id) WHERE i.shop=? AND i.id=?`,
          shop,
          id,
        );
      return item
        ? [health.completed, item.product_gid, item.title, item.sku]
        : null;
    };
    const rowProof = (row, item) =>
      tag("line", row.variant, row.line, row.revision, item);
    const createProof = (id, item) => {
      if (!item) return null;
      const { version } = d.one(
        "SELECT COALESCE(SUM(revision),0) version FROM inbound_lines WHERE shop=? AND variant=?",
        shop,
        id,
      );
      return tag("new", id, version, item);
    };
    if (cmd.mode === "list" || cmd.mode === "export") {
      const where = cmd.variant ? "shop=? AND variant=?" : "shop=?";
      const args = cmd.variant ? [shop, cmd.variant] : [shop];
      const totals = d.one(
        `SELECT
        COALESCE(SUM(CASE WHEN state='open' THEN expected-received ELSE 0 END),0) outstanding,
        COALESCE(SUM(CASE WHEN state='open' THEN received ELSE 0 END),0) received,
        COALESCE(SUM(CASE WHEN state='open' AND due<? THEN expected-received ELSE 0 END),0) overdue,
        COUNT(CASE WHEN state='open' THEN 1 END) pending,COUNT(*) count
        FROM inbound_lines WHERE ${where}`,
        today,
        ...args,
      );
      const total = cmd.closed ? totals.count - totals.pending : totals.pending;
      const filter = cmd.closed
        ? "state!='open' ORDER BY changed DESC,line"
        : "state='open' ORDER BY due,line";
      const selectRows = (limit, offset) =>
        d.all(
          `SELECT ${fields} FROM inbound_lines WHERE ${where} AND ${filter} LIMIT ? OFFSET ?`,
          ...args,
          limit,
          offset,
        );
      // Sign the complete filtered snapshot, including off-page changes. No
      // download URL or server-side report is retained. The admin route checks
      // current owner and editor authorization again on every export.
      const all =
        total > 0 && total <= exportLimit ? selectRows(total, 0) : null;
      const expires =
        cmd.mode === "export" ? cmd.expires : now + exportLifetime;
      const proof =
        all && tag("export", cmd.variant ?? null, cmd.closed, expires, all);
      if (cmd.mode === "export") {
        if (
          !proof ||
          expires <= now ||
          expires > now + exportLifetime ||
          !timingSafeEqual(Buffer.from(cmd.proof), Buffer.from(proof))
        )
          reject();
        const result = z.array(exportLine).safeParse(all);
        if (!result.success) reject();
        response = {
          variant: cmd.variant ?? null,
          closed: cmd.closed,
          expires,
          rows: result.data,
        };
        return;
      }
      const page = Math.min(
        cmd.page,
        Math.max(0, Math.ceil(total / pageSize) - 1),
      );
      const start = page * pageSize;
      const rows = all
        ? all.slice(start, start + pageSize)
        : selectRows(pageSize, start);
      response = {
        exportProof: proof ? { proof, expires } : null,
        variant: cmd.variant ?? null,
        closed: cmd.closed,
        today,
        page,
        total,
        outstanding: totals.outstanding,
        overdue: totals.overdue,
        ...(cmd.closed
          ? {}
          : { schedule: readSchedule(d, cmd, where, args, now) }),
        createProof:
          cmd.variant && !cmd.closed
            ? createProof(cmd.variant, context(cmd.variant))
            : null,
        rows: rows.map((row) => {
          const open = row.state === "open";
          const item = open && context(row.variant);
          return {
            ...row,
            editable: !!item,
            outstanding: open ? row.expected - row.received : 0,
            proof: open ? rowProof(row, item) : null,
          };
        }),
      };
      if (cmd.variant && response.schedule?.complete) {
        response.reconciliation = stockCheck(
          d,
          shop,
          cmd.variant,
          health,
          installed.installed,
          now,
          totals.received,
        );
      }
      return;
    }

    const request = tag("intent", cmd.requestId);
    const digest = tag("command", cmd);
    const prior = d.one(
      "SELECT line,revision,digest FROM inbound_events WHERE shop=? AND request=?",
      shop,
      request,
    );
    const receipt = (line, revision) => ({
      line,
      revision,
      mode: cmd.mode,
      requestId: cmd.requestId,
    });
    if (prior) {
      if (prior.digest !== digest) reject();
      response = receipt(prior.line, prior.revision);
      return;
    }
    const creating = cmd.mode === "create";
    const item = context(cmd.variant);
    if (!item && cmd.mode !== "cancel") reject("inbound_catalog");
    const current = creating
      ? null
      : d.one(
          `SELECT ${fields} FROM inbound_lines WHERE shop=? AND line=? AND variant=?`,
          shop,
          cmd.line,
          cmd.variant,
        );
    if (
      !creating &&
      (current?.state !== "open" || current.revision !== cmd.revision)
    )
      reject();
    const proof = creating
      ? createProof(cmd.variant, item)
      : rowProof(current, item);
    if (!timingSafeEqual(Buffer.from(cmd.proof), Buffer.from(proof))) reject();

    const line = current?.line ?? randomUUID();
    const revision = cmd.revision + 1;
    const received = (current?.received || 0) + (cmd.quantity || 0);
    const { due, expected, reference } =
      creating || cmd.mode === "edit" ? cmd : current;
    if (creating || cmd.mode === "edit") {
      if (due < today) reject("inbound_day");
      if (expected <= received) reject("inbound_quantity");
      if (
        d.one(
          "SELECT 1 FROM inbound_lines WHERE shop=? AND variant=? AND reference=? AND line<>?",
          shop,
          cmd.variant,
          reference,
          line,
        )
      )
        reject("inbound_reference");
    }
    if (received > expected) reject("inbound_quantity");
    const state =
      cmd.mode === "cancel"
        ? "cancelled"
        : received === expected
          ? "received"
          : "open";
    if (creating) {
      d.run(
        `INSERT INTO inbound_lines(shop,line,variant,reference,due,expected,received,state,revision,changed)
        VALUES(?,?,?,?,?,?,?,?,?,?)`,
        shop,
        line,
        cmd.variant,
        reference,
        due,
        expected,
        received,
        state,
        revision,
        now,
      );
    } else {
      const result = d.run(
        `UPDATE inbound_lines SET reference=?,due=?,expected=?,received=?,state=?,revision=?,changed=?
        WHERE shop=? AND line=? AND variant=? AND revision=? AND state='open'`,
        reference,
        due,
        expected,
        received,
        state,
        revision,
        now,
        shop,
        line,
        cmd.variant,
        cmd.revision,
      );
      if (result.changes !== 1) reject();
    }
    d.run(
      `INSERT INTO inbound_events(shop,line,revision,request,digest,mode,reference,due,expected,received,changed)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
      shop,
      line,
      revision,
      request,
      digest,
      cmd.mode,
      reference,
      due,
      expected,
      received,
      now,
    );
    response = receipt(line, revision);
  });
  return response;
}
