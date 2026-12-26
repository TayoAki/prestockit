// signup -> flow, markets: double opt-in holds every signup path, and a
// request that waits for the buyer's confirmation keeps the market it came
// through. The signup form's own routes work behind the market path.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { alertPlan, recordSignupMarket } from "../markets/index.js";
import { confirmLink } from "../signup/core.js";
import { buyer, shop, wired } from "./fixture.mjs";

function setup(t, names, env = {}) {
  const f = wired(t, names, [], { env });
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group)
     values(?,'101','Mug',?,0,'DENY',0,1,0)`,
    shop,
    "https://" + shop + "/products/mug",
  );
  const save = (overrides) =>
    f
      .admin({
        action: "signupSave",
        confirm: "all",
        consent: true,
        askName: true,
        rejoin: false,
        saveCustomers: false,
        consentText: { en: "Send me offers.", fr: "", es: "" },
        ...overrides,
      })
      .expect(200);
  const market = (key, countries, extra = {}) =>
    f.d.run(
      `insert into markets_markets(shop,key,name,countries,currency,url,alerts,signup)
       values(?,?,?,?,?,?,?,?)`,
      shop,
      key,
      key,
      JSON.stringify(countries),
      extra.currency ?? null,
      extra.url ?? null,
      extra.alerts ?? 1,
      extra.signup ?? 1,
    );
  let run = 0;
  const flow = async (email = buyer) => {
    const id = "run-" + ++run;
    const raw = JSON.stringify({
      shop_id: 1,
      shopify_domain: shop,
      action_run_id: id,
      action_definition_id: "add-restock-subscriber",
      handle: "add-restock-subscriber",
      properties: { variant: "101", email },
    });
    const res = await request(f.app)
      .post("/f/flow/action")
      .set("Content-Type", "application/json")
      .set(
        "x-shopify-hmac-sha256",
        createHmac("sha256", f.env.SHOPIFY_API_SECRET)
          .update(raw)
          .digest("base64"),
      )
      .send(raw);
    return {
      status: res.status,
      ...f.d.one(
        "select state,outcome from flow_runs where shop=? and run_id=?",
        shop,
        id,
      ),
    };
  };
  const rows = (table) => f.d.one("select count(*) n from " + table).n;
  // The buyer opens the emailed link and presses the button.
  const confirm = async () => {
    const { ref } = f.d.one(
      "select ref from signup_pending where shop=?",
      shop,
    );
    const path = new URL(confirmLink(f.env, shop, ref)).pathname;
    await request(f.app).post(path).expect(200);
  };
  const code = () => f.d.one("select code from alerts where shop=?", shop).code;
  return { ...f, save, market, flow, rows, confirm, code };
}

test("the Flow action holds the address for confirmation like every other signup path", async (t) => {
  const f = setup(t, ["flow", "signup"]);
  await f.save();
  // The storefront route, for comparison.
  const direct = await f
    .proxy("subscribe", { id: "101", email: buyer, version: 2 })
    .expect(202);
  assert.equal(direct.body.confirm, true);
  assert.deepEqual([f.rows("alerts"), f.rows("signup_pending")], [0, 1]);
  f.d.run("delete from signup_pending");

  const held = await f.flow();
  assert.deepEqual(
    { status: held.status, state: held.state },
    { status: 200, state: "done" },
  );
  // Nobody is enrolled on a merchant automation's word alone.
  assert.deepEqual([f.rows("alerts"), f.rows("signup_pending")], [0, 1]);
  // A second run for the same address neither enrols nor mails again.
  await f.flow();
  assert.deepEqual([f.rows("alerts"), f.rows("signup_pending")], [0, 1]);
  await f.confirm();
  assert.deepEqual([f.rows("alerts"), f.rows("signup_pending")], [1, 0]);

  // Confirmation switched off: the action enrols directly.
  const off = setup(t, ["flow", "signup"]);
  await off.save({ confirm: "off" });
  assert.equal((await off.flow()).state, "done");
  assert.deepEqual([off.rows("alerts"), off.rows("signup_pending")], [1, 0]);
});

test("without the signup feature the Flow action enrols the address as before", async (t) => {
  const f = setup(t, ["flow"]);
  const done = await f.flow();
  assert.deepEqual(
    { status: done.status, state: done.state },
    { status: 200, state: "done" },
  );
  assert.equal(f.rows("alerts"), 1);
});

test("a market signup that waits for confirmation keeps its market", async (t) => {
  for (const path of [
    "f/markets/c/CA/subscribe",
    "f/markets/c/CA/f/signup/subscribe",
  ]) {
    const f = setup(t, ["markets", "signup"]);
    await f.save();
    f.market("canada", ["CA"], { alerts: 0, currency: "CAD" });
    const held = await f
      .proxy(path, {
        id: "101",
        email: buyer,
        version: 2,
        // Input can not name a market. (The signup route refuses unknown
        // fields outright.)
        ...(path.includes("signup/")
          ? {}
          : {
              market: { key: "other", country: "FR" },
              marketSignup: { key: "other", country: "FR" },
            }),
      })
      .expect(202);
    assert.equal(held.body.confirm, true, path);
    assert.deepEqual(
      [f.rows("alerts"), f.rows("signup_pending"), f.rows("markets_signups")],
      [0, 1, 0],
    );
    await f.confirm();
    assert.deepEqual(
      [f.rows("alerts"), f.rows("signup_pending"), f.rows("markets_signups")],
      [1, 0, 1],
    );
    assert.deepEqual(
      { ...f.d.one("select market,country from markets_signups") },
      { market: "canada", country: "CA" },
    );
    // Canada's alerts are off: this alert is held back, as it is for a
    // signup that needed no confirmation.
    const plan = alertPlan(f.d, shop, f.code());
    assert.deepEqual(
      { send: plan.send, market: plan.market, currency: plan.currency },
      { send: false, market: "canada", currency: "CAD" },
    );
  }

  // The same request with confirmation off, for comparison.
  const plain = setup(t, ["markets", "signup"]);
  await plain.save({ confirm: "off" });
  plain.market("canada", ["CA"], { alerts: 0 });
  await plain
    .proxy("f/markets/c/CA/subscribe", { id: "101", email: buyer, version: 2 })
    .expect(202);
  assert.equal(alertPlan(plain.d, shop, plain.code()).market, "canada");

  // Other countries' alerts off, the market's on: a confirmed buyer of the
  // market is still mailed.
  const strict = setup(t, ["markets", "signup"]);
  await strict.save();
  strict.market("canada", ["CA"]);
  strict.d.run(
    "insert into markets_settings(shop,unknown_alerts) values(?,0)",
    shop,
  );
  await strict
    .proxy("f/markets/c/CA/subscribe", { id: "101", email: buyer, version: 2 })
    .expect(202);
  await strict.confirm();
  const plan = alertPlan(strict.d, shop, strict.code());
  assert.deepEqual(
    { send: plan.send, market: plan.market },
    { send: true, market: "canada" },
  );

  // A request held on the plain path has no market, and one confirmed with
  // the markets feature switched off writes no market record.
  const none = setup(t, ["markets", "signup"]);
  await none.save();
  await none
    .proxy("subscribe", { id: "101", email: buyer, version: 2 })
    .expect(202);
  await none.confirm();
  assert.deepEqual([none.rows("alerts"), none.rows("markets_signups")], [1, 0]);
  // With the markets flag off the helper the confirmation uses writes
  // nothing.
  assert.equal(
    recordSignupMarket(none.d, { ...none.env, FEATURE_MARKETS: "0" }, shop, {
      id: "101",
      email: buyer,
      market: "canada",
      country: "CA",
      since: 0,
    }),
    false,
  );
  assert.equal(none.rows("markets_signups"), 0);
});

test("plain and market signup forms follow the shop's requested-units switch", async (t) => {
  for (const prefix of ["", "f/markets/c/CA/"]) {
    const f = setup(t, ["markets", "signup"], { REQUESTED_UNITS: "1" });
    f.market("canada", ["CA"]);
    await f.save();
    const item = { id: "101", version: 2 };
    const signup = () =>
      f.proxy(prefix + "f/signup/subscribe", {
        ...item,
        email: buyer,
        requestedUnits: 3,
      });
    await signup().expect(400);
    await f.admin({ action: "requestedUnits", enabled: true }).expect(200);
    const status = await f.proxy(prefix + "status", item).expect(200);
    assert.equal(status.body.signup, true);
    assert.equal(status.body.requestedUnits, true);
    assert.equal((await signup().expect(202)).body.confirm, true);
    await f.confirm();
    assert.equal(f.d.one("select units from alert_quantities").units, 3);
    await f.admin({ action: "requestedUnits", enabled: false }).expect(200);
    await signup().expect(400);
    assert.equal(f.rows("alerts"), 1);
  }
});

test("the signup form's routes answer behind the market path", async (t) => {
  const f = setup(t, ["markets", "signup"]);
  await f.save({ confirm: "off" });
  f.market("canada", ["CA"]);
  f.market("closed", ["DE"], { signup: 0 });
  const plain = await f.proxy("f/signup/config", { locale: "en" }).expect(200);
  const behind = await f
    .proxy("f/markets/c/CA/f/signup/config", { locale: "en" })
    .expect(200);
  assert.deepEqual(behind.body, plain.body);
  assert.equal(behind.body.consent, true);
  // The status answer says the options exist, and stops saying so in a
  // market that takes no signups.
  const status = (country) =>
    f.proxy("f/markets/c/" + country + "/status", { id: "101", version: 2 });
  assert.equal((await status("CA").expect(200)).body.signup, true);
  const shut = (await status("DE").expect(200)).body;
  assert.deepEqual([shut.mail, "signup" in shut], [false, false]);

  const sent = await f
    .proxy("f/markets/c/CA/f/signup/subscribe", {
      id: "101",
      email: buyer,
      version: 2,
      name: "Ana",
      consent: true,
      country: "CA",
    })
    .expect(202);
  assert.equal(sent.body.confirm, false);
  // The alert, its market and the consent the buyer gave on the form.
  assert.deepEqual(
    { ...f.d.one("select market,country from markets_signups") },
    { market: "canada", country: "CA" },
  );
  assert.equal(
    f.d.one("select count(*) n from signup_profiles where consent is not null")
      .n,
    1,
  );
  // A market that takes no signups refuses on this path too.
  await f
    .proxy("f/markets/c/DE/f/signup/subscribe", {
      id: "101",
      email: buyer,
      version: 2,
    })
    .expect(409);
  // Nothing else of another feature is reachable through a market path.
  await f.proxy("f/markets/c/CA/f/signup/other", {}).expect(404);
  await f.proxy("f/markets/c/CA/f/markets/c/CA/status", {}).expect(404);

  // Without the signup feature the path answers 404, like the plain one.
  const alone = setup(t, ["markets"]);
  // And the status answer never mentions signup options, so the storefront
  // loads no script and asks for nothing.
  const quiet = await alone
    .proxy("status", { id: "101", version: 2 })
    .expect(200);
  assert.deepEqual([quiet.body.mail, "signup" in quiet.body], [true, false]);
  await alone.proxy("f/signup/config", {}).expect(404);
  await alone.proxy("f/markets/c/CA/f/signup/config", {}).expect(404);
  await alone
    .proxy("f/markets/c/CA/f/signup/subscribe", {
      id: "101",
      email: buyer,
      version: 2,
    })
    .expect(404);
  assert.equal(alone.rows("alerts"), 0);
});

test("the storefront form shows the consent field when the block uses a market path", async (t) => {
  const f = setup(t, ["markets", "signup"]);
  await f.save({ confirm: "off" });
  f.market("canada", ["CA"]);
  const source = (name) =>
    readFileSync("extensions/storefront-source/" + name + ".js", "utf8");
  const liquid = readFileSync(
    "extensions/preorder/blocks/preorder.liquid",
    "utf8",
  );
  const html =
    '<div class="shopify-section"><form id="product-form-s"><input name="id" value="101"><button type="submit">Add</button></form>' +
    liquid
      .split("{% schema")[0]
      .replace(/{%.*?%}/g, "")
      .replace("{{ localization.country.iso_code | escape }}", "CA")
      .replace(
        "{{ 'signup.js' | asset_url | escape }}",
        "https://cdn.example.test/signup.js",
      )
      .replaceAll("{{ section.id | escape }}", "s")
      .replaceAll("{{ block.id | escape }}", "b")
      .replace("{{ routes.root_url | escape }}", "/")
      // What Liquid prints with "Apply market rules" on.
      .replace(
        "{{ block.settings.proxy | escape }}",
        "/apps/stock-options/f/markets/c/CA",
      )
      .replace("{{ product.selected_or_first_available_variant.id }}", "101")
      .replace("{{ product.id }}", "800")
      .replace("{{ theme.id }}", "100") +
    "</div>";
  const w = new JSDOM(html, {
    runScripts: "outside-only",
    url: "https://shop.example.org/products/demo",
    pretendToBeVisual: true,
  }).window;
  t.after(() => w.close());
  const calls = [];
  // The storefront's app proxy: Shopify signs and forwards to the app.
  w.fetch = async (url, options) => {
    const path = url.pathname.replace("/apps/stock-options/", "");
    const res = await f.proxy(path, JSON.parse(options.body));
    calls.push({ path, status: res.status });
    return new Response(JSON.stringify(res.body), { status: res.status });
  };
  const settle = async () => {
    for (let turn = 0; turn < 40; turn++)
      await new Promise((r) => setTimeout(r, 5));
  };
  w.eval(source("stock"));
  await settle();
  assert.deepEqual(
    [...w.document.head.querySelectorAll("script")].map((tag) => tag.src),
    ["https://cdn.example.test/signup.js"],
  );
  w.eval(source("signup"));
  await settle();
  const block = w.document.querySelector("stock-options");
  const consent = block.querySelector("[data-signup-consent]");
  assert.equal(consent.hidden, false);
  assert.equal(consent.querySelector("span").textContent, "Send me offers.");
  block.querySelector("[type=email]").value = buyer;
  consent.querySelector("input").checked = true;
  await block.submit(false);
  await settle();
  assert.deepEqual(calls, [
    { path: "f/markets/c/CA/status", status: 200 },
    { path: "f/markets/c/CA/f/signup/config", status: 200 },
    { path: "f/markets/c/CA/f/signup/subscribe", status: 202 },
  ]);
  assert.equal(
    f.d.one("select count(*) n from signup_profiles where consent is not null")
      .n,
    1,
  );
  assert.equal(f.d.one("select market from markets_signups").market, "canada");
});
