import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { JSDOM } from "jsdom";
import { database, vault } from "./db.js";
import { notifications } from "./alerts.js";
import { mailView, mailAdmin } from "./mail.js";

const shop = "limit.myshopify.com",
  other = "other.myshopify.com";
const env = {
  NODE_ENV: "production",
  MAIL_FROM: "qa@example.test",
  DATA_KEY: Buffer.alloc(32, 10).toString("base64"),
  APP_URL: "https://example.test",
};
function setup(t, { disk = false } = {}) {
  const path = disk ? mkdtempSync(join(tmpdir(), "psi-slots-")) : null;
  if (path) t.after(() => rmSync(path, { force: true, recursive: true }));
  const file = disk ? join(path, "fixture.db") : ":memory:";
  const d = database(file),
    v = vault(Buffer.alloc(32, 10));
  const api = (db = d) =>
    notifications(db, v, env, () => assert.fail("unplanned provider access"));
  const n = api();
  for (const tenant of [shop, other]) {
    d.run("insert into stores(shop,dirty) values(?,0)", tenant);
    for (const id of ["11", "12"])
      d.run(
        "insert into items(shop,id,title,url,stock) values(?,?,?,'https://example.test/p',0)",
        tenant,
        id,
        "Demo " + id,
      );
  }
  const stock = (count, id = "11", tenant = shop) =>
    d.run("update items set stock=? where shop=? and id=?", count, tenant, id);
  const settings = (overrides = {}, tenant = shop) =>
    mailAdmin(
      d,
      tenant,
      {
        action: "enroll",
        enabled: true,
        id: "11",
        revision: 0,
        limitToStock: true,
        ...overrides,
      },
      env,
      true,
      v,
    );
  const state = (id = "11", tenant = shop) =>
    mailView(d, tenant).variants.find((x) => x.id === id);
  let position = Date.now() - 60000;
  const signup = (who, id = "11", tenant = shop) => {
    assert.equal(n.subscribe(tenant, id, who + "@example.test").changes, 1);
    d.run(
      "update alerts set created=? where created>? and shop=? and id=?",
      ++position,
      position,
      tenant,
      id,
    );
  };
  const sent = [];
  const deliver = async (_, opts) => {
    sent.push(JSON.parse(opts.body).to[0].split("@")[0]);
    return { ok: true, json: async () => ({ id: "id-" + sent.length }) };
  };
  const check =
    (qty = 1) =>
    async (_, { ids }) => ({
      nodes: ids.map((id) => ({
        id,
        inventoryItem: { tracked: true },
        sellableOnlineQuantity: qty,
        product: {
          status: "ACTIVE",
          requiresSellingPlan: false,
          onlineStoreUrl: "https://example.test/p",
        },
      })),
    });
  const run = (qty = 1, worker = n, provider = deliver) =>
    worker.send(shop, provider, check(qty));
  return {
    shop,
    d,
    file,
    v,
    n,
    api,
    state,
    settings,
    stock,
    signup,
    deliver,
    check,
    run,
    sent,
  };
}

test("PS-11-22/23 one recipient per unit persists across repeated checks, top-ups and reconnect", async (t) => {
  const { stock, signup, settings, run, state, sent, api, file } = setup(t, {
    disk: true,
  });
  await settings();
  for (const name of ["first", "next", "third", "fourth"]) signup(name);
  stock(2);
  await run(2);
  await run(2);
  await run(2);
  assert.deepEqual(sent, ["first", "next"]);
  assert.equal(state().stockUsed, 2);
  assert.equal(state().stockRemaining, 0);
  const worker = api(database(file));
  stock(1);
  await run(1, worker);
  stock(2);
  await run(2, worker);
  await run(2, worker);
  assert.equal(sent.length, 2);
  stock(3);
  await run(3, worker);
  await run(3, worker);
  assert.deepEqual(sent, ["first", "next", "third"]);
  stock(0);
  stock(1);
  await run(1, worker);
  await run(1, worker);
  assert.deepEqual(sent, ["first", "next", "third", "fourth"]);
  assert.equal(state().stockUsed, 1);
});

test("PS-11-16/22 cap requires a fresh quantity and follows the lower of Shopify and synced stock", async (t) => {
  const { n, settings, signup, stock, run, sent, deliver, check, state } =
    setup(t);
  await settings();
  for (const name of ["one", "two", "three"]) signup(name);
  stock(2);
  await n.send(shop, deliver);
  assert.deepEqual(sent, []);
  await run(3);
  let reads = 0;
  await n.send(shop, deliver, async (q, v) =>
    check(++reads === 1 ? 3 : 1)(q, v),
  );
  assert.deepEqual(sent, ["one"]);
  await run(1);
  await run(1);
  assert.deepEqual(sent, ["one"]);
  await run(5);
  await run(5);
  assert.deepEqual(sent, ["one", "two"]);
  assert.equal(state().stockRemaining, 0);
});

test("PS-11-22/23 retries reuse the same slot and cannot add recipients when the stock limit is reached", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { d, settings, signup, stock, run, state, sent } = setup(t);
  await settings();
  signup("first");
  signup("later");
  stock(1);
  await run();
  let calls = 0;
  await run(1, undefined, async () => {
    calls++;
    return { ok: false, status: 429 };
  });
  assert.equal(calls, 1);
  assert.equal(state().stockUsed, 1);
  assert.equal(d.one("select count(*) n from alerts where attempt=0").n, 1);
  t.mock.timers.tick(60001);
  await run();
  await run();
  assert.deepEqual(sent, ["first"]);
  assert.equal(state().stockUsed, 1);
  assert.equal(state().waiting, 1);
});

test("PS-11-22 rejected and uncertain deliveries do not release capacity, starve a sibling or reserve buyer stock", async (t) => {
  const { d, settings, signup, stock, run, sent, deliver, state } = setup(t);
  await settings();
  for (let i = 0; i < 26; i++) signup("person" + i);
  signup("other", "12");
  stock(1);
  stock(1, "12");
  await run();
  let calls = 0;
  await run(1, undefined, async () => {
    calls++;
    throw Error("unknown");
  });
  assert.equal(calls, 1);
  await run();
  await run();
  assert.deepEqual(sent, ["other"]);
  assert.equal(state().stockUsed, 1);
  assert.equal(state("12").limitToStock, 0);
  assert.equal(state("11", other).stockUsed, 0);
  assert.equal(
    d.one("select stock from items where shop=? and id='11'", shop).stock,
    1,
  );
  d.run("delete from alerts where shop=? and attempt>0", shop);
  await run();
  await run();
  assert.deepEqual(sent, ["other"]);
});

test("PS-11-22 two workers cannot claim different requests for a single unit while a provider is in flight", async (t) => {
  const { settings, signup, stock, run, api, deliver, state, sent } = setup(t);
  await settings();
  signup("first");
  signup("second");
  stock(1);
  const second = api();
  await run();
  await run(1, second);
  let nested = false;
  await run(1, undefined, async (...args) => {
    nested = true;
    await run(1, second);
    return deliver(...args);
  });
  assert.ok(nested);
  assert.deepEqual(sent, ["first"]);
  assert.equal(state().stockUsed, 1);
});

test("PS-11-10 holds, minimums and old dashboards preserve the stock switch and counters with revision checks", async (t) => {
  const { d, settings, signup, stock, run, state, sent } = setup(t);
  await assert.rejects(settings({ limitToStock: "true" }));
  await settings({ minimum: 2 });
  signup("a");
  signup("b");
  stock(1);
  await run();
  await run();
  assert.deepEqual(sent, []);
  await settings({ revision: 1, limitToStock: undefined, emailEnabled: false });
  await settings({ revision: 1, limitToStock: false });
  assert.equal(state().limitToStock, 1);
  stock(2);
  await run(2);
  await run(2);
  assert.deepEqual(sent, []);
  await settings({ revision: 2, limitToStock: undefined, emailEnabled: true });
  await run(2);
  await run(2);
  assert.deepEqual(sent, ["a", "b"]);
  const result = await settings({ revision: 3, limitToStock: false });
  assert.equal(state().limitToStock, 0);
  await settings({ revision: 4 });
  assert.equal(state().limitToStock, 0);
  assert.equal(state().revision, 4);
  stock(0);
  await settings({ revision: 4 });
  assert.equal(state().stockUsed, 0);
  d.run("delete from stores where shop=?", shop);
  assert.equal(
    d.one("select count(*) n from alert_pacing where shop=?", shop).n,
    0,
  );
});

test("PS-11-22 owner form opts in only while sold out and shows used and remaining allowance", async (t) => {
  const { d, settings, signup, stock, run, state, v } = setup(t);
  const { window: w } = new JSDOM(
    readFileSync(new URL("./mail-admin.html", import.meta.url), "utf8"),
    { runScripts: "dangerously" },
  );
  t.after(() => w.close());
  w.mailAction = (body) => mailAdmin(d, shop, body, env, true, v);
  const render = () =>
    w.renderMail({
      mail: true,
      canViewAlerts: true,
      notifications: mailView(d, shop),
    });
  render();
  const form = w.document.querySelector("#mailVariants form");
  const choice = form.querySelector(
    '[aria-label="Limit emails to online units for variant 11"]',
  );
  assert.ok(choice);
  assert.equal(choice.checked, false);
  choice.click();
  form.querySelector("button").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(state().limitToStock, 1);
  signup("sample");
  stock(2);
  await run(2);
  await run(2);
  render();
  assert.match(
    w.document.querySelector("#mailVariants").textContent,
    /1 used · 1 remaining/,
  );
});

test("PS-11-22 a stale high catalog count cannot block another variant behind twenty unserved requests", async (t) => {
  const { settings, signup, stock, run, sent } = setup(t);
  await settings();
  for (let k = 0; k < 30; k++) signup("a" + k);
  signup("sibling", "12");
  stock(50);
  stock(1, "12");
  for (let pass = 0; pass < 6; pass++) await run(1);
  assert.deepEqual(sent, ["a0", "sibling"]);
  await run(2);
  await run(2);
  assert.deepEqual(sent, ["a0", "sibling", "a1"]);
});

test("PS-11-23 no refill for missing, untracked or unpublished inventory and a sold-out reset needs a fresh read", async (t) => {
  const { d, settings, signup, stock, run, sent, state, deliver, n, check } =
    setup(t);
  await settings();
  signup("oldest");
  signup("newer");
  stock(2);
  await run(1);
  await run(1);
  d.run("update items set url=null,stock=0 where shop=? and id='11'", shop);
  d.run(
    "update items set url='https://example.test/p',stock=null where shop=? and id='11'",
    shop,
  );
  assert.equal(state().stockUsed, 1);
  stock(2);
  await run(1);
  await run(1);
  assert.deepEqual(sent, ["oldest"]);
  await n.send(shop, deliver, async (q, args) => {
    stock(0);
    stock(1);
    return check(2)(q, args);
  });
  assert.deepEqual(sent, ["oldest"]);
  assert.equal(state().stockUsed, 0);
  await run(1);
  await run(1);
  assert.deepEqual(sent, ["oldest", "newer"]);
});

test("PS-11-23 a policy change or new event while rechecking cannot spend the last unit", async (t) => {
  const { d, settings, signup, stock, run, sent, state, deliver, n, check } =
    setup(t);
  await settings();
  signup("first");
  stock(1);
  await run();
  await n.send(shop, deliver, async (q, args) => {
    await settings({ revision: 1, emailEnabled: false });
    return check()(q, args);
  });
  assert.equal(state().stockUsed, 0);
  await settings({ revision: 2, emailEnabled: true });
  await n.send(shop, deliver, async (q, args) => {
    d.run(
      "insert into inventory_events(shop,event,received) values(?, 'changed',?)",
      shop,
      Date.now(),
    );
    return check()(q, args);
  });
  assert.equal(state().stockUsed, 0);
  assert.equal(state().waiting, 1);
  assert.deepEqual(sent, []);
});

test("PS-11-22 older databases keep pending requests, revisions and uncapped delivery on repeated migrations", async (t) => {
  const { file, d, settings, signup, stock, api, check, sent, deliver } = setup(
    t,
    { disk: true },
  );
  await settings({ minimum: 2, limitToStock: undefined });
  signup("older");
  signup("next");
  signup("another");
  const before = mailView(d, shop).variants;
  d.run("DROP TRIGGER advance_alert_stock_cycle");
  d.run("DROP TABLE alert_stock_limits");
  d.run("ALTER TABLE alerts DROP COLUMN stock_ticket");
  for (let i = 0; i < 2; i++) {
    const reopened = database(file);
    assert.deepEqual(reopened.all("PRAGMA foreign_key_check"), []);
    assert.deepEqual(mailView(reopened, shop).variants, before);
    assert.equal(
      reopened.one("select count(*) n from alerts where stock_ticket IS NULL")
        .n,
      3,
    );
  }
  stock(2);
  const reloaded = api(database(file));
  await reloaded.send(shop, deliver, check(2));
  await reloaded.send(shop, deliver, check(2));
  assert.deepEqual(sent, ["older", "next", "another"]);
});

if (process.env.PS_PLAYWRIGHT_MODULE) {
  const { createRequire } = await import("node:module");
  const { chromium, webkit } = createRequire(import.meta.url)(
    process.env.PS_PLAYWRIGHT_MODULE,
  );
  for (const engine of [chromium, webkit])
    test(
      "PS-11-22 " +
        engine.name() +
        " keyboard settings persist across re-render, mobile and desktop",
      async (t) => {
        const browser = await engine.launch(
          engine === chromium
            ? { channel: "chrome", chromiumSandbox: true }
            : {},
        );
        t.after(() => browser.close());
        for (const width of [320, 390, 1366]) {
          const { d, v, state, stock, signup, run, sent } = setup(t);
          const page = await browser.newPage({
            viewport: { width, height: 840 },
            serviceWorkers: "block",
          });
          page.setDefaultTimeout(4500);
          const errors = [];
          page.on("pageerror", (e) => errors.push(e.name));
          await page.route("**/*", (r) => r.abort());
          await page.exposeFunction("mailAction", (body) =>
            mailAdmin(d, shop, body, env, true, v),
          );
          await page.setContent(
            '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body>' +
              readFileSync(
                new URL("./mail-admin.html", import.meta.url),
                "utf8",
              ) +
              "</body></html>",
          );
          const render = () =>
            page.evaluate(
              (notifications) =>
                window.renderMail({
                  mail: true,
                  canViewAlerts: true,
                  notifications,
                }),
              mailView(d, shop),
            );
          await render();
          await page.locator("#mailSettings summary").first().press("Enter");
          const choice = page.getByLabel(
            "Limit emails to online units for variant 11",
            { exact: true },
          );
          assert.equal(await choice.isChecked(), false);
          await choice.press("Space");
          await page
            .getByRole("button", {
              name: "Save alerts for variant 11",
              exact: true,
            })
            .press("Enter");
          await page
            .locator("#mailVariants")
            .getByText(/0 used · 0 remaining/)
            .waitFor();
          assert.equal(state().limitToStock, 1);
          signup("one");
          signup("two");
          stock(1);
          stock(2, "12");
          await run();
          await run();
          await render();
          assert.deepEqual(sent, ["one"]);
          assert.ok(await choice.isChecked());
          assert.ok(
            await page
              .getByLabel("Limit emails to online units for variant 12", {
                exact: true,
              })
              .isDisabled(),
          );
          await page
            .locator("#mailVariants")
            .getByText(/1 used · 0 remaining/)
            .waitFor();
          assert.equal(
            await page.evaluate(
              () => document.documentElement.scrollWidth <= innerWidth,
            ),
            true,
            "Overflow at " + width,
          );
          assert.deepEqual(errors, []);
          await page.close();
        }
      },
    );
}
