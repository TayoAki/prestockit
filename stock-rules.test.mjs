import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import http from "supertest";
import { database, vault } from "./db.js";
import { build } from "./server.js";
import { observeStock, stockRules } from "./stock-rules.js";
const shop = "sample.myshopify.com",
  other = "other.myshopify.com";
const key = Buffer.alloc(32, 3),
  now = Date.now() - 1000;
const cmd = (mode, values = {}) => ({ action: "stockRules", mode, ...values });
const preview = cmd("preview", { revision: 0, threshold: 2 });
const day = 86400000;
function variant(d, tenant, id, qty, product = id, count = 1) {
  d.run(
    "insert into items(shop,id,title,url,stock,policy,product_gid,variant_count,has_group) values(?,?,?,?,?,'DENY',?,?,0)",
    tenant,
    String(id),
    "Product " + id,
    "/product/" + product,
    qty,
    "gid://shopify/Product/" + product,
    count,
  );
  d.run(
    "insert into catalog_meta(shop,id,price,currency,template,handle) values(?,?,'11','USD','product','item')",
    tenant,
    String(id),
  );
}
function seed(d, tenant) {
  d.run("insert into stores(shop,dirty) values(?,0)", tenant);
  d.run(
    "insert into catalog_health values(?,?,?,'ready')",
    tenant,
    now - 2,
    now,
  );
  variant(d, tenant, 1, 6);
  variant(d, tenant, 2, 1);
}
function fixtures() {
  const d = database(":memory:");
  for (const tenant of [shop, other]) seed(d, tenant);
  const send = (body, actor = "1", tenant = shop, options = {}) =>
    stockRules(d, tenant, actor, key, body, { now, ...options });
  const change = (value, t, tenant = shop) => {
    d.run("update items set stock=? where id='1' and shop=?", value, tenant);
    d.run("update catalog_health set completed=? where shop=?", t, tenant);
    return observeStock(d, tenant, t);
  };
  const enable = () => {
    const { proof } = send(preview);
    return send({ ...preview, mode: "enable", proof });
  };
  const load = (t = now, owner = false) =>
    send(cmd("load"), "1", shop, { now: t, owner });
  return { d, send, change, enable, load };
}
test("PS-14-09 fresh dry runs are read only, actor and installation bound and reject concurrent changes", () => {
  const { d, send, load } = fixtures();
  const result = send(preview);
  assert.equal(result.total, 2);
  assert.equal(result.matched, 1);
  assert.equal(result.examples[0].id, "2");
  assert.equal(load().enabled, false);
  assert.equal(d.all("select * from stock_baseline").length, 0);
  const enable = { ...preview, mode: "enable", proof: result.proof };
  for (const op of [
    () => send(enable, "2"),
    () => send(enable, "1", other),
    () => send({ ...enable, threshold: 4 }),
    () => send(enable, "1", shop, { now: result.expires }),
  ])
    assert.throws(op, /dry_run_stale/);
  d.run("update items set stock=8 where shop=? and id='1'", shop);
  assert.throws(() => send(enable), /dry_run_stale/);
  d.run("delete from stores where shop=?", shop);
  seed(d, shop);
  assert.throws(() => send(enable), /dry_run_stale/);
  const current = { ...enable, proof: send(preview).proof };
  assert.equal(send(current).enabled, true);
  assert.throws(() => send(current), /dry_run_stale/);
  assert.equal(send(cmd("load"), "1", other).enabled, false);
  assert.throws(() => send({ ...preview, owner: true }));
  assert.throws(() => send({ ...preview, threshold: 0.9 }));
});
test("PS-14-14 each downward transition warns once and a verified recovery rearms it", () => {
  const { d, change, enable, load } = fixtures();
  enable();
  assert.equal(load().events.length, 0);
  assert.equal(change(2, now + 1), 1);
  assert.equal(change(1, now + 1), 0);
  assert.equal(change(0, now + 2), 0);
  assert.equal(change(-2, now + 3), 0);
  assert.equal(change(3, now + 4), 1);
  assert.equal(change(2, now + 5), 1);
  assert.deepEqual(
    load(now + 5).events.map((e) => [e.prior, e.quantity]),
    [
      [3, 2],
      [-2, 3],
      [6, 2],
    ],
  );
  assert.equal(change(0, now + 6, other), 0);
  assert.equal(
    d.all("select * from stock_crossings where shop=?", other).length,
    0,
  );
  d.run("delete from stores where shop=?", shop);
  for (const table of ["stock_crossings", "stock_rules", "stock_baseline"])
    assert.equal(d.all("select * from " + table).length, 0);
});
test("PS-14-09 stale, dirty, unknown, removed and out of order observations cannot create a crossing", () => {
  const { d, enable, send, change, load } = fixtures();
  enable();
  d.run("update stores set dirty=1 where shop=?", shop);
  assert.equal(change(1, now + 1), 0);
  assert.equal(load(now + 1).fresh, false);
  assert.throws(
    () => send({ ...preview, revision: 1 }, "1", shop, { now: now + 1 }),
    /dry_run_stale/,
  );
  d.run("update stores set dirty=0 where shop=?", shop);
  assert.equal(observeStock(d, shop, now + 301000), 0);
  assert.equal(observeStock(d, shop, now), 0);
  d.run("update catalog_health set state='failed' where shop=?", shop);
  assert.equal(change(0, now + 2), 0);
  d.run("update catalog_health set state='ready' where shop=?", shop);
  assert.equal(change(null, now + 3), 0);
  assert.equal(change(0, now + 4), 0);
  assert.equal(change(4, now + 3), 0);
  d.run("update items set url=null where shop=? and id='1'", shop);
  assert.equal(change(4, now + 5), 0);
  d.run("update items set url='/item' where shop=? and id='1'", shop);
  assert.equal(change(4, now + 6), 0);
  assert.equal(load(now + 6).events.length, 0);
});
test("PS-14-14 reset and disable preserve history and invalidate prior proofs during a dirty sync", () => {
  const { d, enable, send, change, load } = fixtures();
  enable();
  change(1, now + 1);
  const prior = load(now + 1);
  const p = { ...preview, revision: 1, threshold: 0 };
  const next = send(p, "1", shop, { now: now + 1 });
  assert.equal(next.matched, 0);
  send({ ...p, mode: "enable", proof: next.proof }, "1", shop, {
    now: now + 1,
  });
  const stale = cmd("disable", { revision: 1, proof: prior.proof });
  assert.throws(() => send(stale), /dry_run_stale/);
  assert.equal(change(0, now + 2), 1);
  d.run("update stores set dirty=1 where shop=?", shop);
  const fresh = load(now + 2);
  const off = cmd("disable", { revision: 2, proof: fresh.proof });
  assert.throws(() => send(off, "2"), /dry_run_stale/);
  assert.equal(send(off).enabled, false);
  assert.throws(() => send(off), /dry_run_stale/);
  d.run("update stores set dirty=0 where shop=?", shop);
  assert.equal(change(5, now + 3), 0);
  assert.equal(load(now + 3).events.length, 2);
  assert.equal(
    d.all("select * from stock_baseline where shop=?", shop).length,
    0,
  );
});
test("PS-14-08 restocked sibling flags a plan for review without releasing any protection", () => {
  const { d, load } = fixtures();
  d.run(
    "update items set product_gid='gid://shopify/Product/99',variant_count=2,planonly=1 where shop=?",
    shop,
  );
  d.run(
    "update items set plan='3',groupid='group',stock=0,has_group=1 where id='2' and shop=?",
    shop,
  );
  d.run(
    "update catalog_meta set group_ref='other' where id='2' and shop=?",
    shop,
  );
  d.run("insert into protections values(?,'2')", shop);
  const before = d.all("select * from items");
  assert.equal(load().restocks[0].recognized, 0);
  d.run(
    "update catalog_meta set group_ref='group' where id='2' and shop=?",
    shop,
  );
  assert.equal(load().restocks[0].recognized, 1);
  assert.deepEqual(d.all("select * from items"), before);
  assert.equal(d.all("select * from protections").length, 1);
  assert.deepEqual(load(now + 310000).restocks, []);
});
function waitlist(d, tenant, id, n) {
  for (let i = 0; i < n; i++)
    d.run(
      "insert into alerts(shop,id,recipient,email,created) values(?,?,?,'never show this',?)",
      tenant,
      String(id),
      "recipient-" + i,
      now - i,
    );
}
test("PS-14-16 owner rankings ignore unknown siblings, disabled or expired interest and other shops", () => {
  const { d, load, send } = fixtures();
  for (const [id, stock, product, count, n] of [
    [3, 0, 3, 2, 5],
    [4, 0, 3, 2, 3],
    [5, 0, 5, 1, 4],
    [6, 0, 6, 2, 30],
    [7, 1, 7, 1, 33],
    [8, 0, 8, 1, 6],
    [9, 0, 9, 1, 13],
    [10, 0, 10, 1, 50],
    [11, 0, 11, 1, 9],
  ]) {
    variant(d, shop, id, stock, product, count);
    waitlist(d, shop, id, n);
  }
  waitlist(d, other, 1, 40);
  d.run(
    "insert into alert_preferences(shop,id,enabled,revision) values(?,'8',0,1)",
    shop,
  );
  d.run("update alerts set attempt=7 where id='9'");
  d.run("update alerts set created=? where id='10'", now - 90 * day);
  d.run(
    "insert into pending_plans values(?,'11','check','2099-04-01',?)",
    shop,
    now,
  );
  assert.equal(load().suggestions, undefined);
  assert.equal(load(now + 310000, true).suggestions, undefined);
  const ranked = load(now, true);
  assert.deepEqual(
    ranked.suggestions.map((s) => [s.id, s.requests, s.variants]),
    [
      ["3", 8, 2],
      ["5", 4, 1],
    ],
  );
  assert.doesNotMatch(JSON.stringify(ranked), /recipient-|never show this/);
  assert.throws(() => send({ ...cmd("load"), owner: true }));
  d.run("update items set has_group=1 where shop=? and id='4'", shop);
  assert.equal(load(now, true).suggestions.length, 1);
});
test("PS-14-09 dashboard requires opt-in, signed preview and deliberate reset or disable", async (t) => {
  const { send, load } = fixtures();
  const ui = readFileSync(
    new URL("./stock-admin.html", import.meta.url),
    "utf8",
  );
  const { window: w } = new JSDOM('<section id="progress"></section>' + ui, {
    runScripts: "dangerously",
  });
  t.after(() => w.close());
  const wrap = w.document.querySelector("#progress");
  const show = (flags) => w.renderStockRules(wrap, flags, send);
  show({ stockRules: false, canEdit: true });
  show({ stockRules: true, canEdit: false });
  assert.equal(wrap.childElementCount, 0);
  show({ stockRules: true, canEdit: true });
  const button = (label) =>
    Array.from(wrap.querySelectorAll("button")).find(
      (e) => e.textContent === label,
    );
  await button("Load inventory rules").onclick();
  assert.equal(button("Enable rule"), undefined);
  await button("Preview low stock").onclick();
  const save = button("Enable rule");
  assert.equal(save.disabled, true);
  const field = wrap.querySelector("input[type=number]");
  field.value = "2";
  field.oninput();
  await save.onclick();
  assert.equal(load().enabled, false);
  await button("Preview low stock").onclick();
  wrap.querySelector("input[type=checkbox]").click();
  await button("Enable rule").onclick();
  assert.equal(load().enabled, true);
  await button("Reload inventory rules").onclick();
  assert.equal(button("Disable rule").disabled, true);
  wrap.querySelector("input[type=checkbox]").click();
  await button("Disable rule").onclick();
  assert.equal(load().enabled, false);
});
test("PS-14-09 private endpoint denies disabled or restricted sessions and unknown commands", async () => {
  const env = {
    APP_URL: "https://example.test",
    SHOPIFY_API_KEY: "client",
    SHOPIFY_API_SECRET: "qa",
    DB_PATH: ":memory:",
    DATA_KEY: key.toString("base64"),
  };
  const staff = {
    associated_user: { id: 1 },
    associated_user_scope:
      "write_products,read_inventory,write_purchase_options",
  };
  const dest = "https://" + shop;
  function endpoint(extra) {
    const { app, d } = build({ ...env, ...extra }, () => ({
      session: {
        decodeSessionToken: async () => ({
          dest,
          iss: dest + "/admin",
          sub: "1",
          exp: Math.floor(Date.now() / 1000) + 300,
          aud: "client",
        }),
      },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop,
            isOnline: true,
            accessToken: "test",
            onlineAccessInfo: staff,
          },
        }),
      },
    }));
    seed(d, shop);
    d.run(
      "update stores set token=? where shop=?",
      vault(key).seal(shop, {
        accessToken: "offline",
        expires: Date.now() + 999999,
      }),
      shop,
    );
    return (body) =>
      http(app).post("/admin").set("Authorization", "Bearer QA").send(body);
  }
  await endpoint({})(cmd("load")).expect(404);
  const post = endpoint({ INVENTORY_RULES: "1" });
  const out = await post(cmd("load")).expect(200);
  assert.equal(out.body.suggestions, undefined);
  await post({ ...preview, mode: "publish" }).expect(400);
  const list = { action: "inbound", mode: "list" };
  await post(list).expect(404);
  const incoming = endpoint({ INBOUND_PLANNING: "1" });
  await incoming(list).expect(403);
  Object.assign(staff.associated_user, {
    account_owner: true,
    email_verified: true,
    email: "owner@example.test",
  });
  const view = await incoming(list).expect(200);
  assert.deepEqual(view.body.rows, []);
  assert.match(view.headers["cache-control"], /no-store/);
  await incoming({ ...list, shop: "other.myshopify.com" }).expect(400);
  await incoming({ ...list, mode: "adjustShopify" }).expect(400);
  staff.associated_user_scope =
    "read_products,read_inventory,read_purchase_options";
  await incoming(list).expect(403);
  staff.associated_user_scope = "read_products,read_inventory";
  await post(cmd("load")).expect(403);
});
