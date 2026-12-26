// Local synthetic tabletop only. There is intentionally no provider client,
// configured database path or route in the app for running this exercise.
import { database, vault } from "./db.js";
import { notifications } from "./alerts.js";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { strict as assert } from "node:assert";
import { closedServer } from "./production/gate.mjs";
import { once } from "node:events";

export async function drill(environment = "local") {
  if (environment !== "local") throw Error("environment_denied");
  const run = randomUUID(),
    key = randomBytes(32),
    v = vault(key),
    d = database(":memory:");
  const shop = "qa-one.myshopify.com",
    other = "qa-two.myshopify.com";
  for (const tenant of [shop, other]) {
    d.run("insert into stores(shop) values(?)", tenant);
    d.run(
      "insert into items(shop,id,stock,url) values(?,'1',0,'local')",
      tenant,
    );
  }
  let sends = 0;
  const mail = notifications(d, v, { DATA_KEY: key }, async () => {
    sends++;
    throw Error("delivery forbidden");
  });
  mail.subscribe(shop, "1", "synthetic@example.test");
  mail.subscribe(other, "1", "synthetic@example.test");
  const before = d.one("select email from alerts where shop=?", shop);
  assert.throws(() => v.open(other, before.email));
  const evidence = createHash("sha256")
    .update(JSON.stringify([run, "tenant binding refused", Date.now()]))
    .digest("hex");
  const gate = closedServer(":memory:");
  gate.listen(0, "127.0.0.1");
  await once(gate, "listening");
  try {
    const origin = "http://127.0.0.1:" + gate.address().port;
    for (const path of [
      "/admin",
      "/admin/plans",
      "/proxy/status",
      "/proxy/subscribe",
      "/hooks",
    ]) {
      const r = await fetch(origin + path, { method: "POST" });
      assert.equal(r.status, 503);
      await r.text();
    }
    assert.equal(
      (await (await fetch(origin + "/health")).json()).merchantAccess,
      false,
    );
    assert.equal(sends, 0);
    assert.equal(d.one("select count(*) as n from alerts").n, 2);
  } finally {
    gate.close();
    await once(gate, "close");
  }
  // Reconcile deletion requests before even considering access restoration.
  mail.hook(shop, "customers/redact", {
    shop_domain: shop,
    customer: { email: "synthetic@example.test" },
    orders_to_redact: [],
  });
  assert.equal(d.one("select count(*) n from alerts where shop=?", shop).n, 0);
  assert.equal(d.one("select count(*) n from alerts where shop=?", other).n, 1);
  assert.equal(sends, 0);
  return {
    run,
    environment,
    check: "incident",
    state: "local_drill_passed",
    evidence,
    containment: "verified",
    notification: "exercise_only_unsent",
    restoration: "operator_approval_required",
  };
}
if (import.meta.main) {
  const env = process.argv[2];
  if (env !== "local") {
    console.error("Explicit local exercise required.");
    process.exitCode = 1;
  } else {
    console.log(
      "Environment local · synthetic data · no external notifications",
    );
    try {
      console.log(JSON.stringify(await drill(env)));
    } catch {
      console.error("Incident drill failed. Keep access closed.");
      process.exitCode = 1;
    }
  }
}
