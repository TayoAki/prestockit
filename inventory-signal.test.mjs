import { test } from "node:test";
import assert from "node:assert/strict";
import { database } from "./db.js";
import { inventorySignal } from "./inventory.js";

test("PS-14-01 last processed is paired with its receipt and cannot hide an older unprocessed event", () => {
  const now = Date.UTC(2027, 1, 28);
  const d = database(":memory:");
  d.run("INSERT INTO stores(shop) VALUES ('one'),('two')");
  function record(shop, name, received, processed = null) {
    d.run(
      "insert into inventory_events values(?,?,?,'private',?)",
      shop,
      name,
      received,
      processed,
    );
  }
  record("two", "elsewhere", now - 3);
  record("one", "expired", now - 7 * 86400000, now - 7 * 86400000 + 30);
  const empty = {
    asOf: now,
    latest: null,
    processed: null,
    pendingSince: null,
  };
  assert.deepEqual(inventorySignal(d, "one", now), empty);
  record("one", "waiting", now - 300000);
  record("one", "later", now - 2000, now - 1000);
  assert.deepEqual(inventorySignal(d, "one", now), {
    asOf: now,
    latest: now - 2000,
    processed: now - 1000,
    pendingSince: now - 300000,
  });
  record("one", "same-ms", now - 2000);
  const signal = inventorySignal(d, "one", now);
  assert.equal(signal.processed, null);
  assert.equal(signal.pendingSince, now - 300000);
  assert.doesNotMatch(
    JSON.stringify(signal),
    /private|later|one|same-ms|elsewhere/,
  );
  d.run("delete from stores where shop='one'");
  assert.deepEqual(inventorySignal(d, "one", now), empty);
  assert.equal(inventorySignal(d, "two", now).pendingSince, now - 3);
});
