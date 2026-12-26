import { checkExport } from "./privacy-check.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  statSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { database, vault } from "./db.js";
import { notifications } from "./alerts.js";
import { privacyExport } from "./privacy-export.mjs";

test("privacy export is scoped, excludes secrets, and fails after erasure", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "privacy-test-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const file = join(dir, "store.db"),
    out = join(dir, "result.json"),
    key = Buffer.alloc(32, 4).toString("base64");
  const d = database(file),
    v = vault(Buffer.from(key, "base64")),
    n = notifications(d, v, { DATA_KEY: key });
  const customer = { id: 12, phone: "unused", token: "internal", email: "Test@EXAMPLE.org" },
    shop = "a.myshopify.com";
  for (const s of [shop, "b.myshopify.com"]) {
    d.run("insert into stores(shop) values(?)", s);
    d.run(
      "insert into items(shop,id,title,url,stock) values(?,'2',?,'https://example.org',0)",
      s,
      s === shop ? "Cedar" : "Other store",
    );
    n.subscribe(s, "2", "test@example.org");
    n.subscribe(s, "2", "other@example.org");
    d.run("insert into orders(shop,id,units) values(?,'5',?)", s, s === shop ? 2 : 99);
    d.run("insert into orders(shop,id,units) values(?,'6',4)", s);
    n.hook(s, "customers/data_request", {
      shop_domain: s,
      customer,
      data_request: { id: 7 },
      orders_requested: [5, 5],
    });
  }
  const record = d.one("select payload from requests where shop=?", shop);
  assert.deepEqual(v.open(shop, record.payload), {
    shop_domain: shop,
    _reference: "7",
    customer: { id: 12, email: customer.email },
    orders_requested: ["5"],
  });
  const run = (path) => privacyExport(file, key, shop, "7", path);
  run(out);
  assert.deepEqual(checkExport(file, key, shop, "7"), {
    verified: true,
    orders: 1,
    alerts: 1,
  });
  assert.throws(() => checkExport(file, key, shop, "900"), /not found/);
  assert.equal(statSync(out).mode & 0o777, 0o600);
  const raw = readFileSync(out, "utf8"),
    report = JSON.parse(raw);
  assert.equal(report.alerts.length, 1);
  assert.equal(report.alerts[0].title, "Cedar");
  assert.deepEqual(report.orders, [{ orderId: "5", units: 2 }]);
  assert.doesNotMatch(
    raw,
    /other@example|Other store|recipient|delivery|payload|code|token|phone|unused/,
  );
  assert.throws(() => run(out), /EEXIST/);
  const second = join(dir, "second.json");
  n.hook(shop, "customers/redact", { customer, orders_to_redact: [5] });
  assert.throws(() => run(second), /not found/);
  assert.ok(!existsSync(second));
  privacyExport(file, key, "b.myshopify.com", "7", second);
  assert.equal(JSON.parse(readFileSync(second)).alerts[0].title, "Other store");
});

import { build } from "./server.js";
import { createHmac, randomUUID } from "node:crypto";

test("signed compliance intake, private review, replay and shop cleanup", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "privacy-http-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "test.db"),
    key = Buffer.alloc(32, 9).toString("base64"),
    secret = randomUUID();
  const { app, d } = build({
    DB_PATH: file,
    DATA_KEY: key,
    APP_URL: "https://example.org",
    SHOPIFY_API_KEY: "test",
    SHOPIFY_API_SECRET: secret,
  });
  const shop = "demo.myshopify.com",
    customer = { id: 71, email: "synthetic@example.org" };
  d.run("insert into stores(shop) values(?)", shop);
  d.run("insert into orders(shop,id,units) values(?,'123',2)", shop);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const send = (topic, data, valid = true) => {
    const body = JSON.stringify({ shop_domain: shop, ...data });
    return {
      async expect(status) {
        const response = await fetch(
          "http://127.0.0.1:" + server.address().port + "/hooks",
          {
            method: "POST",
            body,
            headers: {
              "Content-Type": "application/json",
              "X-Shopify-Topic": topic,
              "X-Shopify-Shop-Domain": shop,
              "X-Shopify-API-Version": "2026-10",
              "X-Shopify-Webhook-Id": randomUUID(),
              "X-Shopify-Hmac-Sha256": createHmac(
                "sha256",
                valid ? secret : "wrong",
              )
                .update(body)
                .digest("base64"),
            },
          },
        );
        await response.text();
        assert.equal(response.status, status);
      },
    };
  };
  const data = { customer, data_request: { id: 18 }, orders_requested: [123] };
  for (const topic of [
    "customers/data_request",
    "customers/redact",
    "shop/redact",
  ])
    await send(topic, data, false).expect(401);
  assert.equal(d.one("select count(*) n from requests").n, 0);
  for (let i = 0; i < 2; i++)
    await send("customers/data_request", data).expect(200);
  assert.equal(d.one("select count(*) n from requests").n, 1);
  const output = join(dir, "private.json");
  privacyExport(file, key, shop, "18", output);
  assert.deepEqual(JSON.parse(readFileSync(output)).orders, [
    { orderId: "123", units: 2 },
  ]);
  rmSync(output);
  for (let i = 0; i < 2; i++)
    await send("customers/redact", {
      customer,
      orders_to_redact: [123],
    }).expect(200);
  assert.throws(
    () => privacyExport(file, key, shop, "18", output),
    /not found/,
  );
  assert.equal(d.one("select count(*) n from orders").n, 0);
  for (let i = 0; i < 2; i++) await send("shop/redact", {}).expect(200);
  assert.equal(d.one("select count(*) n from stores").n, 0);
});

test("privacy intake without a nested request ID retains an isolated event reference", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "event-check-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "test.db"),
    shop = "sample.myshopify.com",
    key = Buffer.alloc(32, 2).toString("base64"),
    d = database(file);
  d.run("insert into stores(shop) values(?)", shop);
  const n = notifications(d, vault(Buffer.from(key, "base64")), {
    DATA_KEY: key,
  });
  const data = { shop_domain: shop, customer: { email: "sample@example.org" } };
  for (let i = 0; i < 2; i++)
    n.hook(shop, "customers/data_request", data, "repeat-id");
  assert.equal(d.one("select count(*) n from requests").n, 1);
  assert.deepEqual(checkExport(file, key, shop, "event-repeat-id"), {
    verified: true,
    orders: 0,
    alerts: 0,
  });
  assert.throws(() => n.hook(shop, "customers/data_request", data));
  assert.throws(() =>
    n.hook(
      shop,
      "customers/data_request",
      { ...data, shop_domain: "other.myshopify.com" },
      "abc",
    ),
  );
});
