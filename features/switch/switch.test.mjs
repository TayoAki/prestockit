import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { JSDOM } from "jsdom";
import { fixture, shop, variant } from "../support/fixture.mjs";
import { cheapest, compare, sources } from "./pricing.js";
import { stepIds, steps } from "./steps.js";
import { copy } from "./copy.js";

const ours = [
  { name: "Free", price: 0, orders: 25, alerts: 100 },
  { name: "Lite", price: 9, orders: 100, alerts: 1000, extraOrder: 0.1 },
  { name: "Unlimited", price: 49, orders: null, alerts: null },
];
const theirs = {
  stoq: {
    asOf: "2026-12-01",
    plans: [
      { name: "Free", price: 0, orders: 10, alerts: 50 },
      { name: "Lite", price: 19, orders: 100, alerts: 500, extraOrder: 0.25 },
      { name: "Pro", price: 39, orders: 400, alerts: 5000 },
    ],
  },
};
const env = {
  FEATURE_SWITCH: "1",
  SWITCH_PLANS: JSON.stringify(ours),
  SWITCH_COMPETITOR_PLANS: JSON.stringify(theirs),
};

test("words exist in English, French and Spanish for every step", () => {
  const keys = (value) =>
    Object.entries(value).flatMap(([key, inner]) =>
      typeof inner === "object" ? keys(inner).map((k) => key + "." + k) : [key],
    );
  assert.deepEqual(keys(copy.fr), keys(copy.en));
  assert.deepEqual(keys(copy.es), keys(copy.en));
  for (const words of Object.values(copy)) {
    assert.deepEqual(Object.keys(words.steps).sort(), [...stepIds].sort());
    assert.deepEqual(Object.keys(words.sources), sources);
  }
  for (const list of Object.values(steps)) {
    assert.ok(list.every((id) => stepIds.includes(id)));
    // The old app's button goes before publishing, and it is uninstalled last.
    assert.equal(list.at(-1), "uninstall_old");
    if (list.includes("publish"))
      assert.ok(list.indexOf("hide_old") < list.indexOf("publish"));
  }
});

test("the cheapest plan that fits the volumes is chosen", () => {
  assert.deepEqual(cheapest(ours, 10, 80), { plan: "Free", monthly: 0 });
  assert.deepEqual(cheapest(ours, 60, 80), { plan: "Lite", monthly: 9 });
  // Overage is added, and a flat plan wins once overage costs more.
  assert.deepEqual(cheapest(ours, 150, 80), { plan: "Lite", monthly: 14 });
  assert.deepEqual(cheapest(ours, 900, 80), { plan: "Unlimited", monthly: 49 });
  // Alerts above a limit with no overage price rule the plan out.
  assert.deepEqual(cheapest(ours, 10, 5000), {
    plan: "Unlimited",
    monthly: 49,
  });
  assert.equal(cheapest(theirs.stoq.plans, 10, 10000), null);
});

test("compare uses the merchant's bill first, then published prices", () => {
  const at = (input, config = env) =>
    compare(config, { source: "stoq", orders: 60, alerts: 300, ...input });
  assert.deepEqual(at({}), {
    volumes: { orders: 60, alerts: 300 },
    ours: { plan: "Lite", monthly: 9 },
    theirs: { plan: "Lite", monthly: 19, basis: "listed", asOf: "2026-12-01" },
    difference: 10,
  });
  assert.deepEqual(at({ current: 29.99 }).theirs, {
    plan: null,
    monthly: 29.99,
    basis: "entered",
  });
  assert.equal(at({ current: 29.99 }).difference, 20.99);
  // We say so when we would cost more.
  assert.equal(at({ current: 5 }).difference, -4);
  // No published list for this source, and nothing entered.
  assert.deepEqual(at({ source: "waitlist_app" }).theirs, null);
  assert.equal(at({ source: "waitlist_app" }).difference, null);
  // Unset or malformed prices are never guessed.
  for (const SWITCH_PLANS of [
    undefined,
    "",
    "not json",
    "[]",
    '[{"name":"Free","price":-1,"orders":1,"alerts":1}]',
    '[{"name":"<b>","price":1,"orders":1,"alerts":1}]',
  ]) {
    const result = at({ current: 20 }, { ...env, SWITCH_PLANS });
    assert.equal(result.ours, null);
    assert.equal(result.difference, null);
  }
  assert.equal(
    at({}, { ...env, SWITCH_COMPETITOR_PLANS: '{"other":{}}' }).theirs,
    null,
  );
});

test("the checklist is saved per shop and finished steps are detected", async (t) => {
  const { admin, d } = fixture(t, ["switch"], env);
  const view = async () =>
    (await admin({ action: "load" }).expect(200)).body.features.switch;
  let state = await view();
  assert.equal(state.progress, null);
  assert.deepEqual(state.detected, []);
  assert.deepEqual(state.priced, { ours: true, listed: ["stoq"] });
  assert.deepEqual(state.usage, { alerts: 0 });

  const saved = await admin({
    action: "switchSave",
    source: "waitlist_app",
    // A step that is not on this source's list is dropped.
    done: ["note_setup", "publish", "hide_old"],
  }).expect(200);
  assert.deepEqual(saved.body, {
    ok: true,
    source: "waitlist_app",
    done: ["note_setup", "hide_old"],
  });
  await admin({
    action: "switchSave",
    source: "stoq",
    done: ["note_setup"],
  }).expect(200);
  state = await view();
  assert.deepEqual(state.progress, { source: "stoq", done: ["note_setup"] });
  assert.equal(d.one("select count(*) n from switch_progress").n, 1);
  for (const body of [
    { source: "shopify", done: [] },
    { source: "stoq", done: ["delete_theme"] },
    { source: "stoq" },
    { source: "stoq", done: [], shop: "other.myshopify.com" },
  ])
    await admin({ action: "switchSave", ...body }).expect(400);

  // The app sees a published offer, a verified page, a test mail and the
  // alert volume by itself.
  variant(d, 11, { plan: "501" });
  d.run(
    `insert into placement_checks(shop,id,theme,template,product,surface,checked,outcome)
     values(?,'11','1','product','gid://shopify/Product/1','live',?,'verified')`,
    shop,
    Date.now(),
  );
  d.run(
    "insert into mail_jobs(shop,job,kind,state,started,updated) values(?,?,?,?,?,?)",
    shop,
    "j1",
    "test",
    "accepted",
    Date.now(),
    Date.now(),
  );
  for (const [recipient, age] of [
    ["r1", 1],
    ["r2", 29],
    ["r3", 31],
  ])
    d.run(
      "insert into alerts(shop,id,recipient,email,code,created,sent) values(?,'11',?,'',?,?,?)",
      shop,
      recipient,
      "c-" + recipient,
      Date.now() - 40 * 86400000,
      Date.now() - age * 86400000,
    );
  state = await view();
  assert.deepEqual(state.detected.sort(), [
    "add_block",
    "check_page",
    "publish",
    "recreate_offers",
    "test_alert",
  ]);
  assert.deepEqual(state.usage, { alerts: 2 });
});

test("the comparison action validates its numbers", async (t) => {
  const { admin } = fixture(t, ["switch"], env);
  const run = (body) =>
    admin({ action: "switchCompare", source: "stoq", ...body });
  const { body } = await run({ orders: 150, alerts: 300 }).expect(200);
  assert.deepEqual(body, {
    ok: true,
    volumes: { orders: 150, alerts: 300 },
    ours: { plan: "Lite", monthly: 14 },
    theirs: {
      plan: "Lite",
      monthly: 31.5,
      basis: "listed",
      asOf: "2026-12-01",
    },
    difference: 17.5,
  });
  for (const bad of [
    { orders: -1, alerts: 0 },
    { orders: 1.5, alerts: 0 },
    { orders: "10", alerts: 0 },
    { orders: 1, alerts: 1, current: -3 },
    { orders: 1, alerts: 1, plans: ours },
    { orders: 1 },
  ])
    await run(bad).expect(400);
});

test("switch needs a session, write access to save, and its flag", async (t) => {
  const { admin, app } = fixture(t, ["switch"], env);
  await request(app)
    .post("/admin")
    .send({ action: "switchSave", source: "stoq", done: [] })
    .expect(401);
  await admin(
    { action: "switchSave", source: "stoq", done: [] },
    "forged",
  ).expect(401);

  const viewer = fixture(t, ["switch"], env, {
    staff: {
      owner: false,
      scope: "read_inventory,read_products,read_purchase_options",
    },
  });
  await viewer
    .admin({ action: "switchSave", source: "stoq", done: [] })
    .expect(403, { error: "staff_access" });
  await viewer
    .admin({ action: "switchCompare", source: "stoq", orders: 1, alerts: 1 })
    .expect(200);
  assert.equal(viewer.d.one("select count(*) n from switch_progress").n, 0);

  for (const flag of [undefined, "0"]) {
    const off = fixture(t, ["switch"], { ...env, FEATURE_SWITCH: flag });
    await off
      .admin({ action: "switchSave", source: "stoq", done: [] })
      .expect(400);
    await off
      .admin({ action: "switchCompare", source: "stoq", orders: 1, alerts: 1 })
      .expect(400);
    assert.equal(
      (await off.admin({ action: "load" }).expect(200)).body.features,
      undefined,
    );
  }
});

test("the checklist is removed with the shop", async (t) => {
  const { admin, d, hook } = fixture(t, ["switch"], env);
  await admin({
    action: "switchSave",
    source: "stoq",
    done: ["note_setup"],
  }).expect(200);
  await hook("app/uninstalled", { myshopify_domain: shop }).expect(200);
  assert.equal(d.one("select count(*) n from switch_progress").n, 0);
});

test("the panel saves ticks and states the difference either way", async (t) => {
  const { app, admin, d } = fixture(t, ["switch"], env);
  variant(d, 11, { plan: "501" });
  const page = await request(app)
    .get("/?shop=" + shop)
    .expect(200);
  const fragment = page.text.slice(
    page.text.indexOf('<details id="switchPanel"'),
  );
  const { window } = new JSDOM(
    "<!doctype html><body><div id=wrap></div>" +
      fragment.slice(0, fragment.indexOf("</script>") + 9),
    { runScripts: "dangerously", url: "https://test.invalid/" },
  );
  const { body: data } = await admin({ action: "load" }).expect(200);
  const render = (extra = {}) =>
    window.psFeatures.switch(
      window.document.getElementById("wrap"),
      data.features.switch,
      { ...data, stats: { orders: 60 }, ...extra },
      async (body) => (await admin(body)).body,
    );
  const settle = async () => {
    for (let n = 0; n < 30; n++) await new Promise((r) => setTimeout(r, 10));
  };
  render();
  render();
  const root = window.document.getElementById("switchPanel");
  assert.equal(root.hidden, false);
  const box = (id) => root.querySelector(`li[data-step="${id}"] input`);
  assert.equal(root.querySelectorAll("ol li").length, 10);
  // A published offer was detected: ticked and locked.
  assert.equal(box("publish").checked, true);
  assert.equal(box("publish").disabled, true);
  assert.ok(root.textContent.includes("2 of 10 steps done"));
  box("note_setup").checked = true;
  box("note_setup").onchange();
  await settle();
  assert.ok(root.textContent.includes("3 of 10 steps done"));
  assert.deepEqual(
    { ...d.one("select source,done from switch_progress") },
    { source: "stoq", done: '["note_setup"]' },
  );

  // The merchant's own volumes are filled in.
  const [orders, alerts, current] = root.querySelectorAll(
    'input[type="number"]',
  );
  assert.equal(orders.value, "60");
  assert.equal(alerts.value, "0");
  const compareButton = [...root.querySelectorAll("button")].at(-1);
  compareButton.click();
  await settle();
  const verdict = () => root.querySelector("[data-difference]");
  assert.equal(verdict().dataset.difference, "10");
  assert.ok(verdict().textContent.includes("$10.00 less each month"));
  assert.ok(verdict().textContent.includes("$120.00 less each year"));
  assert.ok(root.textContent.includes("2026-12-01"));
  current.value = "5";
  compareButton.click();
  await settle();
  assert.ok(verdict().textContent.includes("would cost $4.00 more"));
  orders.value = "";
  compareButton.click();
  await settle();
  assert.equal(verdict(), null);
  assert.ok(root.textContent.includes("Enter whole numbers"));

  // Read-only staff see the list but cannot tick it. French.
  render({
    canEdit: false,
    preferences: { tour: { values: { language: "fr" } } },
  });
  assert.equal(root.lang, "fr");
  assert.ok(root.textContent.includes("Passer d’une autre application"));
  assert.ok([...root.querySelectorAll("ol input")].every((b) => b.disabled));
  window.close();
});
