import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import request from "supertest";
import { build } from "./server.js";

const shop = "cart.myshopify.com",
  other = "another.myshopify.com";
const version = 2;
const eta = "2099-01-01";
const env = {
  APP_URL: "https://example.test",
  SHOPIFY_API_KEY: "client",
  SHOPIFY_API_SECRET: "fixture",
  DB_PATH: ":memory:",
  DATA_KEY: Buffer.alloc(32, 1).toString("base64"),
  RESEND_API_KEY: "fixture",
  MAIL_FROM: "alerts@example.test",
  QA_INBOX: "test@example.test",
};
function fixture() {
  const { app, d } = build(env);
  const now = Date.now();
  for (const s of [shop, other]) {
    d.run("insert into stores(shop,dirty) values(?,0)", s);
    d.run("insert into catalog_health values(?,?,?,'ready')", s, now, now);
  }
  for (const id of ["1", "2", "3", "4", "5", "6"]) {
    const s = id === "6" ? other : shop;
    const product = id === "2" ? "1" : id;
    d.run(
      `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group)
       values(?,?,'https://example.test/product',?,'CONTINUE',?,?,?,0)`,
      s,
      id,
      id === "3" ? 1 : 0,
      Number(product === "1" || id === "5"),
      product === "1" ? 2 : 1,
      "gid://shopify/Product/" + product,
    );
    d.run(
      "insert into catalog_meta(shop,id,template,group_ref) values(?,?,'product','g')",
      s,
      id,
    );
  }
  d.run(
    "insert into protections select shop,id from items where shop=? and id in ('1','2')",
    shop,
  );
  d.run(
    "update items set plan='81',eta=?,groupid='g',has_group=1 where shop=? and id='1'",
    eta,
    shop,
  );
  const count = () => d.all("select plan from items where shop=?", shop);
  function post(body, store = shop, path = "/proxy/cart") {
    const params = {
      path_prefix: "/apps/stock-options",
      shop: store,
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const signature = createHmac("sha256", env.SHOPIFY_API_SECRET)
      .update(
        Object.entries(params)
          .map((p) => p.join("="))
          .join(""),
      )
      .digest("hex");
    return request(app)
      .post(path)
      .query({ ...params, signature })
      .send(body);
  }
  return { app, d, post, count };
}
test("PS-07 cart review requires the correct signed shop and only a bounded set of public IDs", async () => {
  const { app, post } = fixture();
  const payload = { version, variants: ["1"] };
  await request(app).post("/proxy/cart").send(payload).expect(401);
  for (const variants of [
    [],
    [""],
    ["0"],
    ["001"],
    ["1", "1"],
    [1],
    ["2?"],
    ["9".repeat(25)],
    Array.from({ length: 51 }, (_, i) => String(i + 1)),
  ])
    await post({ version, variants }).expect(400);
  for (const extra of [
    { shop: other },
    { version: 1 },
    { email: "buyer@example.test" },
    { cartToken: "secret" },
  ])
    await post({ ...payload, ...extra }).expect(400);
  const response = await post({ version, variants: ["1", "6"] }, other).expect(
    200,
  );
  assert.deepEqual(response.body.variants, [
    { id: "1", mode: "unmanaged" },
    { id: "6", mode: "alert" },
  ]);
});
test("PS-07 review preserves order and matches product-page public dates and modes without recipient information", async () => {
  const { d, post, count } = fixture();
  const before = count(),
    ends = Date.now() + 300000;
  d.run("insert into end_schedule values(?,'1','81',?)", shop, ends);
  const variants = ["6", "4", "2", "1", "3", "5"];
  const response = await post({ version, variants }).expect(200);
  assert.equal(response.headers["cache-control"], "no-store");
  assert.ok(Number.isSafeInteger(response.body.serverNow));
  assert.deepEqual(response.body, {
    serverNow: response.body.serverNow,
    variants: [
      { id: "6", mode: "unmanaged" },
      { id: "4", mode: "alert" },
      { id: "2", mode: "blocked" },
      { id: "1", mode: "preorder", plan: "81", eta, ends },
      { id: "3", mode: "native" },
      { id: "5", mode: "unmanaged" },
    ],
  });
  for (const { id, ...row } of response.body.variants) {
    const {
      body: { mail, serverNow, ...product },
    } = await post({ id, version }, shop, "/proxy/status").expect(200);
    assert.deepEqual(product, row);
  }
  d.run(
    "insert into alert_preferences(shop,id,enabled,revision,minimum) values(?,'4',0,1,1)",
    shop,
  );
  assert.equal(
    (await post({ version, variants: ["4"] })).body.variants[0].mode,
    "native",
  );
  assert.deepEqual(count(), before);
});
test("PS-07 review rejects dirty, stale, incomplete, future and unavailable snapshots", async () => {
  for (const query of [
    "update stores set dirty=2",
    "update catalog_health set completed=0",
    "update catalog_health set state='failed'",
    "update catalog_health set state='syncing'",
    "update catalog_health set completed=completed+120000",
    "delete from catalog_health",
  ]) {
    const { d, post } = fixture();
    d.run(query);
    await post({ version, variants: ["1"] }).expect(503);
  }
});
test("PS-07 stale line stays blocked during sibling changes, missing ownership, unavailable rows and cutoffs", async () => {
  for (const query of [
    "update items set stock=1 where id='2'",
    "delete from protections where id='1'",
    "update items set url=null where id='1'",
    "update items set planonly=0 where id='2'",
    "update items set eta='2000-01-01' where id='1'",
    "insert into pending_plans(shop,id) select shop,id from items where id='2'",
    "insert into end_schedule select shop,id,plan,0 from items where id='1'",
  ]) {
    const { d, post } = fixture();
    d.run(query);
    const { body } = await post({ version, variants: ["1"] }).expect(200);
    assert.deepEqual(body.variants, [{ id: "1", mode: "blocked" }], query);
  }
});
