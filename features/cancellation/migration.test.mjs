// The requests table reaches this code from two release lines. The staging
// database was created by the buyer-and-payment-safety line: its table has
// authority_checked and a source CHECK without 'merchant'. migrateRequests
// copies such a table into the current definition and must keep every row
// and every column.
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { migrateRequests } from "./engine.js";

const shop = "demo.myshopify.com";

// Exactly what that line's migrateRequests runs on an empty database: its
// CREATE TABLE, its index, then the two columns it adds with ALTER TABLE.
function safetyLineTable(db) {
  db.exec(`pragma foreign_keys=ON;
    CREATE TABLE stores(shop TEXT PRIMARY KEY);
    INSERT INTO stores VALUES('${shop}');
    CREATE TABLE IF NOT EXISTS cancellation_requests(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      order_id TEXT NOT NULL,
      id TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL CHECK(source IN('link','account')),
      mode TEXT NOT NULL CHECK(mode IN('full','partial')),
      state TEXT NOT NULL CHECK(state IN('pending','done','failed','review')),
      step TEXT NOT NULL CHECK(step IN('cancel_sent','cancel_job','edit','commit_sent','committed','refund_sent','complete')),
      reason TEXT,
      targets TEXT NOT NULL CHECK(json_valid(targets)),
      job TEXT,
      owed_before TEXT NOT NULL,
      refunded_before TEXT NOT NULL DEFAULT '0',
      total_before TEXT,
      removed TEXT,
      refund_amount TEXT NOT NULL,
      currency TEXT NOT NULL,
      refund_state TEXT NOT NULL DEFAULT 'none' CHECK(refund_state IN('none','pending','verified')),
      refund_key TEXT,
      refund_plan TEXT,
      refund_attempts INTEGER NOT NULL DEFAULT 0,
      refund_started INTEGER,
      label TEXT NOT NULL,
      notice TEXT NOT NULL DEFAULT 'pending' CHECK(notice IN('pending','sent','skipped')),
      recheck INTEGER NOT NULL DEFAULT 0,
      created INTEGER NOT NULL,
      sent INTEGER NOT NULL,
      checked INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY(shop,order_id));
    CREATE INDEX IF NOT EXISTS cancellation_requests_work ON cancellation_requests(shop,state,updated);
    ALTER TABLE cancellation_requests ADD COLUMN announced INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE cancellation_requests ADD COLUMN authority_checked INTEGER NOT NULL DEFAULT 0;`);
}
const insert = (db, order, source, extra = "", values = "") =>
  db.exec(
    `INSERT INTO cancellation_requests(shop,order_id,id,source,mode,state,step,targets,owed_before,refunded_before,total_before,removed,refund_amount,currency,refund_state,label,created,sent,checked,updated,announced,authority_checked${extra})
     VALUES('${shop}','${order}','request-${order}','${source}','partial','done','complete','[{"id":"gid://shopify/LineItem/1","quantity":1}]','0.00','3.00','52.50','40.00','40.00','EUR','pending','sealed',1,2,3,4,1,1766743200000${values})`,
  );
const rows = (db) =>
  db
    .prepare("select * from cancellation_requests order by order_id")
    .all()
    .map((row) => ({ ...row }));

test("a requests table created by the safety line keeps its rows and accepts the merchant source", () => {
  const db = new DatabaseSync(":memory:");
  safetyLineTable(db);
  insert(db, "1", "link");
  const [before] = rows(db);
  assert.equal(before.authority_checked, 1766743200000);

  migrateRequests(db);
  // Running it again changes nothing.
  migrateRequests(db);

  // The same row, column for column.
  assert.deepEqual(rows(db), [before]);
  // The widened CHECK, and the old one still in force for anything else.
  insert(db, "2", "merchant");
  assert.equal(rows(db)[1].source, "merchant");
  assert.throws(() => insert(db, "3", "other"));
  // The index is back and the working copy is gone.
  const named = (pattern) =>
    db
      .prepare("select count(*) n from sqlite_master where name like ?")
      .get(pattern).n;
  assert.equal(named("cancellation_requests_work"), 1);
  assert.equal(named("%_copy"), 0);
  db.close();
});

test("a column the current definition does not know survives the copy with its values", () => {
  const db = new DatabaseSync(":memory:");
  safetyLineTable(db);
  db.exec(
    `ALTER TABLE cancellation_requests ADD COLUMN later_flag INTEGER NOT NULL DEFAULT 7;
     ALTER TABLE cancellation_requests ADD COLUMN later_note TEXT;`,
  );
  insert(db, "1", "account", ",later_flag,later_note", ",9,'kept'");
  insert(db, "2", "link");
  const before = rows(db);

  migrateRequests(db);

  assert.deepEqual(rows(db), before);
  assert.deepEqual(
    rows(db).map((row) => [row.later_flag, row.later_note]),
    [
      [9, "kept"],
      [7, null],
    ],
  );
  // Its default came with it.
  insert(db, "3", "merchant");
  assert.equal(rows(db)[2].later_flag, 7);
  db.close();
});

test("a table created by this code is left alone", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE stores(shop TEXT PRIMARY KEY);
    INSERT INTO stores VALUES('${shop}');`);
  migrateRequests(db);
  const sql = () =>
    db
      .prepare(
        "select sql from sqlite_master where name='cancellation_requests'",
      )
      .get().sql;
  const first = sql();
  assert.match(first, /authority_checked/);
  insert(db, "1", "merchant");
  migrateRequests(db);
  assert.equal(sql(), first);
  assert.equal(rows(db).length, 1);
  db.close();
});
