import { test } from "node:test";
import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "./server.js";

const shop = "fixture.myshopify.com";
const dashboard = {
  shop,
  canEdit: true,
  canManagePlan: true,
  themeEditorAccess: "owner",
  canViewAlerts: true,
  ordersEnabled: true,
  billing: { mode: "Free", allowed: true },
  stats: { tests: 2 },
  catalogHealth: { state: "ready", completed: Date.now() },
  items: [
    {
      id: "9",
      product_gid: "gid://shopify/Product/3",
      title: "Private variant",
      plan: "12",
      eta: "2099-01-03",
      policy: "CONTINUE",
      owned: 1,
      planonly: 1,
      stock: 0,
      has_group: 1,
      variant_count: 1,
      template: "product",
      url: "https://fixture.myshopify.com/products/private",
    },
  ],
};

async function mount(t, first = Response.json(dashboard)) {
  const { app } = build({
    APP_URL: "https://app.example.test",
    SHOPIFY_API_KEY: "test",
    SHOPIFY_API_SECRET: "fixture",
    DATA_KEY: Buffer.alloc(32, 2).toString("base64"),
    DB_PATH: ":memory:",
  });
  const { text } = await request(app).get("/").query({ shop }).expect(200);
  const { window: w } = new JSDOM(text, {
    url: "https://app.example.test",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  const q = (selector) => w.document.querySelector(selector);
  const replies = [first],
    calls = [];
  t.after(() => {
    q("#alertPanel").ontoggle = null;
    w.close();
  });
  w.shopify = { idToken: async () => "fixture" };
  w.fetch = async (path, init) => {
    assert.equal(path, "/admin");
    calls.push(JSON.parse(init.body));
    return replies.shift();
  };
  for (const script of w.document.querySelectorAll("script:not([src])"))
    await w.eval(script.textContent);
  await tick();
  const open = () => {
    const panel = q(".livePlacement");
    panel.open = true;
    const button = panel.querySelector("button");
    button.focus();
    return button;
  };
  function locked(message) {
    assert.equal(q("#dashboard").hidden, true);
    assert.equal(q("#agreement").hidden, true);
    const screen = q("#accessRecovery");
    assert.ok(screen && !screen.hidden);
    assert.match(screen.querySelector("[role=alert]").textContent, message);
    assert.match(screen.textContent, /Shopify admin/);
    assert.equal(w.document.activeElement, screen.querySelector("h1"));
    assert.equal(q("#recheckAccess").disabled, false);
    for (const id of [
      "progress",
      "list",
      "stats",
      "receipt",
      "alertRows",
      "theme",
      "documents",
    ])
      assert.equal(q("#" + id).textContent, "", id);
    assert.equal(q("#alertEmail").value, "");
    assert.doesNotMatch(
      w.document.body.textContent,
      /Private variant|sensitive-fixture|fixture\.myshopify\.com/,
    );
  }
  return { w, q, open, calls, replies, locked };
}

for (const status of [401, 403])
  test(
    "PS-01-15 first placement check " +
      status +
      " gives immediate focused recovery and never replays",
    async (t) => {
      const { q, open, calls, replies, locked, w } = await mount(t);
      const button = open();
      q("#alertEmail").value = "owner@example.test";
      const body = Promise.withResolvers();
      replies.push({ status, ok: false, json: () => body.promise });
      const attempt = button.onclick();
      await tick();
      locked(status === 401 ? /Session expired/ : /Access changed/);
      assert.match(q("#accessRecovery").textContent, /placement/i);
      await button.onclick();
      await q("#sync").onclick();
      await assert.rejects(w.orderAction({}), /Access changed/);
      assert.deepEqual(
        calls.map((x) => x.action),
        ["load", "verifyPlacement"],
      );
      body.resolve({ error: "sensitive-fixture" });
      await attempt;
      replies.push(
        Response.json({
          ...dashboard,
          canEdit: false,
          canViewAlerts: false,
          items: [],
        }),
      );
      await q("#recheckAccess").onclick();
      assert.deepEqual(calls.at(-1), { action: "load" });
      assert.equal(calls.length, 3);
      assert.ok(
        q("#accessRecovery").hidden &&
          !q("#dashboard").hidden &&
          q("#alertPanel").hidden,
      );
      assert.equal(w.document.activeElement, q("#dashboard h1"));
      assert.equal(q(".livePlacement"), null);
    },
  );

test("PS-01-15 unavailable inspector keeps the placement-specific status, focus, and dashboard", async (t) => {
  const { q, open, calls, replies } = await mount(t);
  const button = open();
  replies.push(
    Response.json(
      { error: "placement_unavailable", detail: "sensitive-fixture" },
      { status: 503 },
    ),
  );
  await button.onclick();
  const status = q(".livePlacement [role=status]");
  assert.match(status.textContent, /independent theme check is unavailable/i);
  assert.doesNotMatch(status.textContent, /sensitive/);
  assert.equal(q("#dashboard").hidden, false);
  assert.equal(button.ownerDocument.activeElement, button);
  assert.equal(button.hasAttribute("aria-busy"), false);
  assert.equal(calls.length, 2);
});

test("PS-01-02 token failure drops private panels and a manual access check still honors the agreement gate", async (t) => {
  const { q, open, calls, replies, locked, w } = await mount(t);
  const token = w.shopify.idToken;
  w.shopify.idToken = async () => {
    throw Error("sensitive-fixture");
  };
  await open().onclick();
  locked(/session/i);
  assert.equal(calls.length, 1);
  w.shopify.idToken = token;
  replies.push(
    Response.json({
      agreement: { shop, canSign: false, state: "ready", version: "1" },
    }),
  );
  await q("#recheckAccess").onclick();
  assert.equal(q("#accessRecovery").hidden, true);
  assert.equal(q("#dashboard").hidden, true);
  assert.ok(!q("#agreement").hidden && q("#invite").disabled);
  assert.equal(w.document.activeElement, q("#agreementTitle"));
  assert.deepEqual(
    calls.map((x) => x.action),
    ["load", "load"],
  );
});

test("PS-01-02 a secondary denial cancels the old sync and a failed access check stays locked", async (t) => {
  const { q, calls, replies, locked, w } = await mount(t);
  const old = Promise.withResolvers(),
    fresh = Promise.withResolvers();
  replies.push(
    old.promise,
    new Response("sensitive-fixture", { status: 403 }),
    fresh.promise,
  );
  const sync = q("#sync").onclick();
  await tick();
  await assert.rejects(w.mailAction({ action: "mail" }));
  locked(/Access changed/);
  const verify = q("#recheckAccess").onclick();
  await tick();
  old.resolve(Response.json(dashboard));
  await sync;
  await q("#recheckAccess").onclick();
  assert.equal(q("#recheckAccess").disabled, true);
  assert.equal(q("#list").textContent, "");
  fresh.resolve(new Response("sensitive-fixture", { status: 502 }));
  await verify;
  locked(/verify/i);
  assert.deepEqual(
    calls.map((x) => x.action),
    ["load", "sync", "mail", "load"],
  );
});

test("PS-01-02 initial denial and agreement access failure cannot reveal the dashboard", async (t) => {
  const { q, calls, replies, locked } = await mount(
    t,
    new Response("", { status: 401 }),
  );
  locked(/Session expired/);
  replies.push(
    Response.json({ error: "agreement_unavailable" }, { status: 503 }),
  );
  await q("#recheckAccess").onclick();
  assert.equal(q("#accessRecovery").hidden, true);
  assert.ok(
    q("#dashboard").hidden && !q("#agreement").hidden && q("#invite").disabled,
  );
  assert.deepEqual(calls, [{ action: "load" }, { action: "load" }]);
});

test("PS-01-15 transport failures keep placement retry available without printing raw diagnostics", async (t) => {
  const { q, open, w } = await mount(t);
  const button = open();
  w.fetch = async () => {
    throw Error("sensitive-fixture");
  };
  await button.onclick();
  assert.ok(!q("#dashboard").hidden && q("#accessRecovery").hidden);
  assert.match(
    q(".livePlacement [role=status]").textContent,
    /check placement again/i,
  );
  assert.equal(button.hasAttribute("aria-disabled"), false);
  assert.equal(w.document.activeElement, button);
  assert.doesNotMatch(w.document.body.textContent, /sensitive-fixture/);
  await assert.rejects(w.orderAction({}), /Sync to check/);
});

test("PS-01-02 a late rejection from the old session cannot revoke fresh access", async (t) => {
  const { w, q, calls, replies, locked, open } = await mount(t);
  const pending = Promise.withResolvers();
  const token = w.shopify.idToken;
  w.shopify.idToken = () => pending.promise;
  const attempt = open().onclick();
  w.shopify.idToken = token;
  replies.push(
    new Response("", { status: 401 }),
    Response.json({ ...dashboard, deliveryTest: true }),
  );
  await assert.rejects(w.orderAction({}), /Access changed/);
  locked(/Session expired/);
  await q("#recheckAccess").onclick();
  pending.reject(Error("sensitive-fixture"));
  await attempt;
  assert.ok(q("#accessRecovery").hidden && !q("#dashboard").hidden);
  assert.equal(w.document.activeElement, q("#dashboard h1"));
  assert.deepEqual(
    calls.map((x) => x.action),
    ["load", "orders", "load"],
  );
});

test("PS-01-02 empty tokens, incomplete reads and an explicit agreement requirement stay closed", async (t) => {
  const { w, q, calls, replies, locked, open } = await mount(t);
  const token = w.shopify.idToken;
  w.shopify.idToken = async () => " ";
  await open().onclick();
  locked(/session/i);
  w.shopify.idToken = token;
  replies.push(
    Response.json({ shop, items: [] }),
    Response.json({ error: "agreement_required" }, { status: 403 }),
  );
  await q("#recheckAccess").onclick();
  locked(/verify/i);
  await q("#recheckAccess").onclick();
  assert.ok(q("#dashboard").hidden && q("#accessRecovery").hidden);
  assert.ok(!q("#agreement").hidden && q("#invite").disabled);
  assert.equal(w.document.activeElement, q("#agreementTitle"));
  assert.deepEqual(calls, [
    { action: "load" },
    { action: "load" },
    { action: "load" },
  ]);
});

test("PS-01-04 denial while accepting clears the statement and requires a fresh explicit choice", async (t) => {
  const agreement = {
    shop,
    statement: "sensitive-fixture",
    revision: "d".repeat(64),
    version: "2",
    canSign: true,
    state: "ready",
    qa: true,
    documents: [
      "Terms of Service",
      "Privacy Policy",
      "Data Processing Agreement",
    ].map((title) => [title, [["Synthetic", "Fixture"]]]),
  };
  const { q, calls, replies, locked } = await mount(
    t,
    Response.json({ agreement }),
  );
  assert.equal(q("#statement").textContent, agreement.statement);
  q("#authorized").click();
  assert.equal(q("#invite").disabled, false);
  replies.push(new Response("", { status: 401 }), Response.json({ agreement }));
  q("#invite").click();
  await tick();
  locked(/Session expired/);
  assert.equal(q("#authorized").checked, false);
  await q("#recheckAccess").onclick();
  assert.ok(
    q("#dashboard").hidden &&
      q("#accessRecovery").hidden &&
      !q("#agreement").hidden,
  );
  assert.ok(q("#invite").disabled && !q("#authorized").checked);
  assert.deepEqual(
    calls.map((x) => x.action),
    ["load", "agreementStart", "load"],
  );
});
