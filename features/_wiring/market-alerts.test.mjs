// The built-in restock sender (alerts.js) and the per-market alert rules of
// features/markets: an alert whose market has alerts switched off is held
// back without being consumed, and every other alert links to its market's
// storefront. With the flag off the sender is what it was.
import test from "node:test";
import assert from "node:assert/strict";
import { database, vault } from "../../db.js";
import { featureMigrations, loadFeatures } from "../../registry.js";
import { notifications } from "../../alerts.js";

const shop = "market-alerts.myshopify.com";
const all = await loadFeatures(new URL("..", import.meta.url));
const markets = all.filter(({ name }) => name === "markets");

function setup(flag, loaded = markets) {
  const env = {
    NODE_ENV: "production",
    MAIL_FROM: "qa@example.test",
    DATA_KEY: Buffer.alloc(32, 10).toString("base64"),
    APP_URL: "https://example.test",
    ...(flag === undefined ? {} : { FEATURE_MARKETS: flag }),
  };
  const d = database(":memory:", featureMigrations(loaded, env));
  const v = vault(Buffer.alloc(32, 10));
  const n = notifications(d, v, env, () =>
    assert.fail("unplanned provider access"),
  );
  d.run("insert into stores(shop,dirty) values(?,0)", shop);
  d.run(
    "insert into items(shop,id,title,url,stock) values(?,'11','Mug','https://example.test/products/mug',0)",
    shop,
  );
  const signup = (who, market, country) => {
    assert.equal(n.subscribe(shop, "11", who + "@example.test").changes, 1);
    const { code } = d.one(
      "select code from alerts where shop=? order by rowid desc limit 1",
      shop,
    );
    if (market !== undefined)
      d.run(
        "insert into markets_signups(shop,code,market,country,created) values(?,?,?,?,?)",
        shop,
        code,
        market,
        country,
        Date.now(),
      );
    return code;
  };
  const sent = [];
  const deliver = async (_, options) => {
    const body = JSON.parse(options.body);
    sent.push({ to: body.to[0].split("@")[0], text: body.text });
    return { ok: true, json: async () => ({ id: "id-" + sent.length }) };
  };
  const check = async (_, { ids }) => ({
    nodes: ids.map((id) => ({
      id,
      inventoryItem: { tracked: true },
      sellableOnlineQuantity: 5,
      product: {
        status: "ACTIVE",
        requiresSellingPlan: false,
        onlineStoreUrl: "https://example.test/products/mug",
      },
    })),
  });
  // The sender reads availability on one pass and sends on the next.
  const run = async () => {
    await n.send(shop, deliver, check);
    await n.send(shop, deliver, check);
  };
  const restock = () =>
    d.run("update items set stock=5 where shop=? and id='11'", shop);
  const alert = (code) =>
    d.one("select attempt,sent from alerts where code=?", code);
  return { d, signup, sent, run, restock, alert };
}
const market = (d, key, countries, extra = {}) =>
  d.run(
    `insert into markets_markets(shop,key,name,countries,currency,url,alerts)
     values(?,?,?,?,?,?,?)`,
    shop,
    key,
    key,
    JSON.stringify(countries),
    extra.currency ?? null,
    extra.url ?? null,
    extra.alerts ?? 1,
  );

test("an alert whose market has alerts off is held back and not consumed; the others carry their market's link", async () => {
  const f = setup("1");
  market(f.d, "france", ["FR"], {
    currency: "EUR",
    url: "https://example.test/fr",
  });
  market(f.d, "canada", ["CA"], { alerts: 0 });
  const fr = f.signup("fr", "france", "FR");
  const ca = f.signup("ca", "canada", "CA");
  const plain = f.signup("plain");
  f.restock();
  await f.run();
  assert.deepEqual(f.sent.map(({ to }) => to).sort(), ["fr", "plain"]);
  const text = (who) => f.sent.find(({ to }) => to === who).text;
  // The market's storefront and currency, and the variant.
  assert.match(
    text("fr"),
    /https:\/\/example\.test\/fr\/products\/mug\?variant=11&currency=EUR/,
  );
  // No recorded market: the shop's own link, as without the feature.
  assert.match(
    text("plain"),
    /https:\/\/example\.test\/products\/mug\?variant=11/,
  );
  assert.doesNotMatch(text("plain"), /currency=|country=/);
  // The Canadian request was not sent, spent no attempt and still waits.
  assert.deepEqual({ ...f.alert(ca) }, { attempt: 0, sent: null });
  assert.notEqual(f.alert(fr).sent, null);
  assert.notEqual(f.alert(plain).sent, null);
  // Passes while the market is off change nothing, however many.
  for (let pass = 0; pass < 5; pass++) await f.run();
  assert.equal(f.sent.length, 2);
  assert.deepEqual({ ...f.alert(ca) }, { attempt: 0, sent: null });
  // Switched on again, the same request is sent once.
  f.d.run("update markets_markets set alerts=1 where key='canada'");
  await f.run();
  await f.run();
  assert.equal(f.sent.length, 3);
  assert.equal(f.sent.filter(({ to }) => to === "ca").length, 1);
  assert.notEqual(f.alert(ca).sent, null);
});

test("held-back alerts never starve the recipients behind them", async () => {
  const f = setup("1");
  market(f.d, "canada", ["CA"], { alerts: 0 });
  // More held requests than one pass looks at, all older than the open one.
  const held = [];
  for (let n = 0; n < 25; n++) held.push(f.signup("ca" + n, "canada", "CA"));
  f.d.run("update alerts set created=created-60000 where shop=?", shop);
  const open = f.signup("open");
  f.restock();
  for (let pass = 0; pass < 4; pass++) await f.run();
  assert.deepEqual(
    f.sent.map(({ to }) => to),
    ["open"],
  );
  assert.notEqual(f.alert(open).sent, null);
  for (const code of held)
    assert.deepEqual({ ...f.alert(code) }, { attempt: 0, sent: null });
});

test("with the flag off, or without the feature's tables, market rules change no alert", async () => {
  for (const [flag, loaded] of [
    ["0", markets],
    [undefined, markets],
    ["1", []],
  ]) {
    const f = setup(flag, loaded);
    const withTables = loaded.length > 0;
    if (withTables) {
      market(f.d, "canada", ["CA"], {
        alerts: 0,
        currency: "CAD",
        url: "https://example.test/ca",
      });
    }
    f.signup("ca", withTables ? "canada" : undefined, "CA");
    f.restock();
    await f.run();
    assert.equal(f.sent.length, 1, String(flag));
    assert.match(
      f.sent[0].text,
      /https:\/\/example\.test\/products\/mug\?variant=11/,
    );
    assert.doesNotMatch(f.sent[0].text, /currency=|\/ca\//);
  }
});
