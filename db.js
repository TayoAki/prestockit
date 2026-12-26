import { migrateOrderTags, cleanOrderTags } from "./order-tags.js";
import { migrateTagInbox } from "./tag-inbox.js";
import { migrateLaunches } from "./launches.js";
import { migrateRules } from "./stock-rules.js";
import { migrateTargeting } from "./targeting.js";
import { migrateWorkspace } from "./workspace-tools.js";
import { migrateMail, cleanMail } from "./mail.js";
import { migrateInbound } from "./inbound.js";
import { migrateCampaigns } from "./campaigns.js";
import { DatabaseSync } from "node:sqlite";
import {
  createHmac,
  randomBytes,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
export function vault(key) {
  if (key.length !== 32) throw Error("Expected 32-byte encryption key");
  return {
    audit(shop, purpose, actor = "worker", allowed = true) {
      const tag = (value) =>
        createHmac("sha256", key)
          .update(JSON.stringify(["access-v1", shop, value]))
          .digest("hex")
          .slice(0, 32);
      console.info(
        JSON.stringify({
          event: "personal_data_access",
          at: Date.now(),
          purpose,
          tenant: tag("tenant"),
          actor: tag("actor:" + actor),
          allowed,
        }),
      );
    },
    seal(shop, data) {
      const iv = randomBytes(12),
        c = createCipheriv("aes-256-gcm", key, iv);
      c.setAAD(Buffer.from(shop));
      return Buffer.concat([
        iv,
        c.update(JSON.stringify(data)),
        c.final(),
        c.getAuthTag(),
      ]).toString("base64");
    },
    open(shop, value) {
      const b = Buffer.from(value, "base64"),
        d = createDecipheriv("aes-256-gcm", key, b.subarray(0, 12));
      d.setAAD(Buffer.from(shop));
      d.setAuthTag(b.subarray(-16));
      return JSON.parse(
        Buffer.concat([d.update(b.subarray(12, -16)), d.final()]).toString(),
      );
    },
  };
}
// extensions are the feature registry's migrations. Each receives the raw
// handle after every built-in migration has completed.
export function database(file, extensions = []) {
  const db = new DatabaseSync(file);
  db.exec(`pragma journal_mode=WAL; pragma foreign_keys=ON; pragma busy_timeout=5000;
 create table if not exists stores(shop text primary key, token text, dirty integer default 1);
 create table if not exists delays(shop text references stores on delete cascade,key text,payload text,created integer,state text default 'pending',attempt integer default 0,retry integer default 0,primary key(shop,key));
 create table if not exists inventory_events(shop text references stores on delete cascade,event text,received integer,source text,processed integer,primary key(shop,event));
 create index if not exists inventory_receipt_clock on inventory_events(shop,received);
 create table if not exists items(shop text references stores on delete cascade,id text,title text,url text,stock integer,policy text,plan text,groupid text,eta text,primary key(shop,id));
 create table if not exists protections(shop text,id text,primary key(shop,id),foreign key(shop,id) references items on delete cascade);
 create table if not exists alerts(shop text,id text,recipient text,email text,code text unique,created integer,sent integer,attempt integer default 0,retry integer default 0,primary key(shop,id,recipient),foreign key(shop,id) references items on delete cascade);
 create index if not exists alert_window on alerts(shop,created);
 create table if not exists requests(shop text references stores on delete cascade,id text,payload text,primary key(shop,id));
 create table if not exists pending_plans(shop text,id text,code text unique,eta text,created integer,primary key(shop,id),foreign key(shop,id) references items on delete cascade);
 create table if not exists plans(shop text references stores on delete cascade,plan text,primary key(shop,plan));
 insert or ignore into plans select shop,plan from items where plan is not null;
 create table if not exists orders(shop text references stores on delete cascade,id text,units integer,primary key(shop,id));`);
  if (
    !db
      .prepare("pragma table_info(items)")
      .all()
      .some((c) => c.name === "planonly")
  )
    db.exec("alter table items add column planonly integer not null default 0");
  if (
    !db
      .prepare("pragma table_info(items)")
      .all()
      .some((c) => c.name === "variant_count")
  )
    db.exec("alter table items add column variant_count integer");
  if (
    !db
      .prepare("pragma table_info(items)")
      .all()
      .some((c) => c.name === "has_group")
  )
    db.exec("alter table items add column has_group integer");
  if (
    !db
      .prepare("pragma table_info(items)")
      .all()
      .some((c) => c.name === "product_gid")
  )
    db.exec("alter table items add column product_gid text");
  if (
    !db
      .prepare("pragma table_info(alerts)")
      .all()
      .some((c) => c.name === "delivery")
  )
    db.exec("alter table alerts add column delivery text");
  migrateCampaigns(db);
  migrateInbound(db);
  migrateWorkspace(db);
  migrateTargeting(db);
  migrateRules(db);
  migrateLaunches(db);
  migrateMail(db);
  // Start legacy clocks once. Open privacy cases never acquire a deadline
  // merely because an export was generated or a backup was restored.
  db.exec("BEGIN IMMEDIATE");
  try {
    migrateOrderTags(db);
    migrateTagInbox(db);
    for (const [table, column] of [
      ["alerts", "failed_at"],
      ["orders", "cached_at"],
      ["requests", "handed_at"],
    ]) {
      if (
        !db
          .prepare("PRAGMA table_info(" + table + ")")
          .all()
          .some((c) => c.name === column)
      )
        db.exec("ALTER TABLE " + table + " ADD COLUMN " + column + " INTEGER");
    }
    db.exec(`
      UPDATE orders SET cached_at=unixepoch()*1000 WHERE cached_at IS NULL;
      UPDATE alerts SET failed_at=unixepoch()*1000
        WHERE attempt>=7 AND sent IS NULL AND failed_at IS NULL;
      CREATE TRIGGER IF NOT EXISTS stamp_order AFTER INSERT ON orders
        WHEN NEW.cached_at IS NULL BEGIN
        UPDATE orders SET cached_at=unixepoch()*1000 WHERE shop=NEW.shop AND id=NEW.id;
      END;
      CREATE TRIGGER IF NOT EXISTS stamp_failure AFTER UPDATE OF attempt ON alerts
        WHEN NEW.attempt>=7 AND OLD.attempt<7 BEGIN
        UPDATE alerts SET failed_at=unixepoch()*1000
          WHERE shop=NEW.shop AND id=NEW.id AND recipient=NEW.recipient;
      END;
      CREATE INDEX IF NOT EXISTS order_expiry ON orders(shop,cached_at);
      CREATE INDEX IF NOT EXISTS request_expiry ON requests(shop,handed_at);
      CREATE TABLE IF NOT EXISTS alert_quantities(
        code TEXT PRIMARY KEY NOT NULL REFERENCES alerts(code) ON DELETE CASCADE,
        units INTEGER NOT NULL CHECK(typeof(units)='integer' AND units BETWEEN 1 AND 10));
      CREATE TRIGGER IF NOT EXISTS close_requested_units BEFORE UPDATE OF code,sent,attempt ON alerts
        WHEN NEW.code IS NOT OLD.code OR NEW.sent IS NOT NULL OR NEW.attempt>=7 BEGIN
        DELETE FROM alert_quantities WHERE code=OLD.code;
      END;
      -- The merchant's own choice to collect requested units (REQUESTED_UNITS=1).
      -- A row means on. Without one the server accepts no quantity for the shop.
      CREATE TABLE IF NOT EXISTS requested_units_shops(
        shop TEXT PRIMARY KEY NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
        changed INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS alert_sent ON alerts(shop,sent);
      CREATE INDEX IF NOT EXISTS alert_failed ON alerts(shop,failed_at);
      COMMIT;`);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  for (const migrate of extensions) migrate(db);
  // Catalog sync repeats one bound upsert per variant. Reuse just the
  // preceding write inside its transaction, then drop the reference.
  let batchWrite;
  return {
    run(q, ...a) {
      if (!batchWrite) return db.prepare(q).run(...a);
      if (batchWrite.sql !== q)
        batchWrite = { sql: q, statement: db.prepare(q) };
      return batchWrite.statement.run(...a);
    },
    one: (q, ...a) => db.prepare(q).get(...a),
    all: (q, ...a) => db.prepare(q).all(...a),
    atomic(fn) {
      db.exec("begin immediate");
      batchWrite = {};
      try {
        fn();
        db.exec("commit");
      } catch (e) {
        db.exec("rollback");
        throw e;
      } finally {
        batchWrite = undefined;
      }
    },
  };
}

// Each worker pass bounds the write lock. Drain large queues on subsequent ticks.
export function expireRecords(d, shop, now = Date.now()) {
  const day = 86400000;
  let more = cleanMail(d, shop, now);
  if (cleanOrderTags(d, shop, now)) more = true;
  d.atomic(() => {
    for (const [table, condition, days] of [
      ["alerts", "sent IS NULL AND attempt<7 AND created", 90],
      ["alerts", "sent", 30],
      ["alerts", "sent IS NULL AND attempt>=7 AND failed_at", 30],
      ["orders", "cached_at", 30],
      ["order_tag_inbox", "queued", 1],
      ["lifecycle", "at", 30],
      ["draft_targets", "checked", 1],
      ["draft_reviews", "staged", 5 / 1440],
      ["delays", "created", 30],
      ["requests", "handed_at", 30],
    ]) {
      const result = d.run(
        "DELETE FROM " +
          table +
          " WHERE shop=? AND rowid IN (SELECT rowid FROM " +
          table +
          " WHERE shop=? AND " +
          condition +
          "<=? LIMIT 500)",
        shop,
        shop,
        now - days * day,
      );
      if (result.changes === 500) more = true;
    }
  });
  return more;
}

export function confirmHandoff(d, shop, id) {
  if (
    d.run(
      "UPDATE requests SET handed_at=? WHERE shop=? AND id=? AND handed_at IS NULL",
      Date.now(),
      shop,
      id,
    ).changes !== 1
  )
    throw Error("No open request matched");
}
