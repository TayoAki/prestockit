import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { vault } from "../../db.js";

const shop = "demo.myshopify.com";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "tasklist",
);
const panel = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
const now = Date.parse("2027-01-10T00:00:00Z");
const day = 86400000;

// The panel alone, in an empty page with the anchors the shell provides.
function page(t, lang = "en") {
  const w = new JSDOM(
    `<html lang="${lang}"><body><button id="sync"></button><div id="billing"></div>
     <div id="alertPanel"></div><div id="list"></div>${panel}</body></html>`,
    { runScripts: "outside-only" },
  ).window;
  t.after(() => w.close());
  for (const script of w.document.querySelectorAll("script"))
    w.eval(script.textContent);
  const render = w.psFeatures.tasklist;
  const parent = w.document.getElementById("list");
  return {
    w,
    render,
    parent,
    // Copy out of the page's realm so deepEqual compares plain arrays.
    all: (data) => Array.from(render.tasks(data, now), (task) => ({ ...task })),
    keys: (data) => Array.from(render.tasks(data, now), (task) => task.key),
    draw(data) {
      parent.replaceChildren(w.document.createElement("div"));
      render(parent, true, data, assert.fail, assert.fail);
      return parent.querySelector(".ps-tasklist");
    },
  };
}
const healthy = {
  shop,
  canEdit: true,
  canManagePlan: true,
  canViewAlerts: true,
  mail: true,
  billing: { allowed: true, mode: "Free plan verified" },
  catalogHealth: {
    state: "ready",
    attempted: now - 1000,
    completed: now - 500,
  },
  operations: { recent: [], needsReview: [], demand: [] },
  notifications: { states: { delivered: 12, accepted: 3 } },
  stats: { sent: 12, waiting: 2, failed: 0 },
  reportFailed: false,
  items: [
    {
      id: "1",
      title: "Verified offer",
      plan: "77",
      eta: "2027-03-01",
      url: "https://example.test/p",
      placement: { outcome: "verified", checked: now - 1000 },
    },
  ],
};
const planUrl =
  "https://admin.shopify.com/store/demo/charges/prestockit/pricing_plans";

function fixture(...given) {
  const flag = given.length ? given[0] : "1";
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    TASK_LIST: flag,
  };
  let valid = true;
  // A fake Shopify client. Nothing here reaches the network.
  const api = {
    session: {
      decodeSessionToken: async () => {
        if (!valid) throw Error("invalid");
        return {
          sub: "1",
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          exp: Math.ceil(Date.now() / 1000) + 300,
          aud: "fixture",
        };
      },
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: true,
              email_verified: true,
            },
            associated_user_scope:
              "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: { validate: async () => ({ valid: false }) },
    utils: { validateHmac: async () => false },
  };
  const { app, d } = build(env, () => api, { features });
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    vault(Buffer.from(env.DATA_KEY, "base64")).seal(shop, {
      accessToken: "offline",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  const admin = (body) =>
    request(app).post("/admin").set("Authorization", "Bearer t").send(body);
  return { app, d, admin, env, revoke: () => (valid = false) };
}
function shopify(t, env) {
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop, "no outside request");
    const { query } = JSON.parse(body);
    if (/webhookSubscriptions/.test(query))
      return Response.json({
        data: {
          webhookSubscriptions: {
            nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
          },
        },
      });
    if (/accessScopes/.test(query))
      return Response.json({
        data: { currentAppInstallation: { accessScopes: [] } },
      });
    throw Error("Unexpected Shopify request");
  };
}

test("tasklist: a healthy store has nothing to do", (t) => {
  const { keys, draw } = page(t);
  assert.deepEqual(keys(healthy), []);
  const section = draw(healthy);
  assert.equal(section.querySelector("ol"), null);
  assert.equal(
    section.querySelector("p").textContent,
    "Nothing needs attention right now.",
  );
  assert.equal(section.querySelector("h2").textContent, "What needs attention");
});

test("tasklist: tasks come out in order of urgency, most blocking first", (t) => {
  const { keys } = page(t);
  const offer = (extra) => ({
    id: String(Math.random()),
    plan: "77",
    eta: "2027-03-01",
    url: "https://example.test/p",
    placement: { outcome: "verified" },
    ...extra,
  });
  const busy = {
    ...healthy,
    billing: { allowed: false, mode: "Free plan required", url: planUrl },
    catalogHealth: { state: "failed", attempted: now, completed: now - day },
    operations: { needsReview: [{ id: "5" }, { id: "6" }] },
    launches: [
      { id: "30", run: "a", state: "review", starts: now - day },
      { id: "31", run: "b", state: "queued", starts: now + day },
    ],
    mail: false,
    stats: { failed: 4 },
    notifications: { states: { bounced: 2, uncertain: 1, delivered: 9 } },
    reportFailed: true,
    items: [
      offer({ id: "5", pending: 1 }),
      offer({ groupMismatch: true }),
      offer({ eta: "2027-01-01" }),
      offer({ placement: null }),
      offer({ placement: { outcome: "missing" } }),
      offer({ ends: now + day }),
      // An offer that already ended is not counted anywhere.
      offer({ ends: now - day, eta: "2027-01-01", placement: null }),
      { id: "20", draft: { name: "Batch", revision: 1 } },
    ],
  };
  const all = page(t).all(busy);
  assert.deepEqual(
    all.map((task) => task.key),
    [
      "plan",
      "syncAgain",
      "unconfirmed",
      "mismatch",
      "launchReview",
      "shipDate",
      "placement",
      "mailOff",
      "failedAlerts",
      "mailReview",
      "report",
      "ending",
      "drafts",
    ],
  );
  const levels = all.map((task) => task.level);
  assert.deepEqual(
    levels,
    [...levels].sort(
      (a, b) =>
        ["now", "soon", "next"].indexOf(a) - ["now", "soon", "next"].indexOf(b),
    ),
    "levels never go back up the list",
  );
  const n = Object.fromEntries(all.map((task) => [task.key, task.n]));
  // One change listed by both sources is counted once.
  assert.equal(n.unconfirmed, 2);
  assert.equal(n.mismatch, 1);
  assert.equal(n.launchReview, 1);
  assert.equal(n.shipDate, 1);
  assert.equal(n.placement, 2);
  assert.equal(n.failedAlerts, 4);
  assert.equal(n.mailReview, 3);
  assert.equal(n.ending, 1);
  assert.equal(n.drafts, 1);

  // Individual rules.
  assert.deepEqual(keys({ ...healthy, catalogHealth: null }), ["syncFirst"]);
  assert.deepEqual(
    keys({
      ...healthy,
      catalogHealth: { state: "ready", attempted: now, completed: now - 5 },
    }),
    ["syncAgain"],
  );
  assert.deepEqual(
    keys({ ...healthy, billing: { allowed: true, ending: true } }),
    ["planEnding"],
  );
  assert.deepEqual(keys({ ...healthy, items: [] }), ["first"]);
  assert.deepEqual(keys({ ...healthy, items: [], canEdit: false }), []);
  // Malformed or missing data never throws and never invents a task.
  for (const odd of [undefined, null, "x", {}, { items: "x", stats: null }])
    assert.deepEqual(keys(odd), []);
  assert.deepEqual(
    keys({ ...healthy, stats: { failed: -3 }, notifications: null }),
    [],
  );
});

test("tasklist: an interrupted timed launch is listed only while it is unresolved", (t) => {
  const { keys, all, draw } = page(t);
  const stuck = { id: "30", run: "a", state: "review", starts: now - day };
  const product = { id: "30", draft: { name: "Launch", revision: 1 } };
  const withLaunches = (launches, items = [product]) => ({
    ...healthy,
    items,
    launches,
  });
  const open = withLaunches([stuck]);
  assert.deepEqual(keys(open), ["launchReview", "drafts"]);
  assert.deepEqual(all(open)[0], {
    key: "launchReview",
    level: "now",
    n: 1,
    target: "sync",
  });
  // The wording matches the launch panel: the write may have reached
  // Shopify, so check before scheduling again. It never says the launch
  // did not start.
  const line = draw(open).querySelector("[data-task=launchReview]").textContent;
  assert.match(line, /interrupted/);
  assert.match(line, /not confirmed/);
  assert.match(line, /Sync, then check the purchase option in Shopify/);
  assert.doesNotMatch(line, /before it started/);
  for (const text of Object.values(page(t).render.copy))
    for (const form of text.launchReview)
      assert.match(form, /Shopify/, "every language says where to check");

  // Resolved: the product now has a purchase option.
  assert.deepEqual(
    keys(withLaunches([stuck], [{ ...healthy.items[0], id: "30" }])),
    [],
  );
  // Resolved: a later launch for the same product, whatever its state.
  for (const state of ["queued", "published", "cancelled"])
    assert.deepEqual(
      keys(
        withLaunches([{ id: "30", run: "c", state, starts: now + day }, stuck]),
      ),
      ["drafts"],
      state,
    );
  // An earlier launch, or one for another product, resolves nothing.
  assert.deepEqual(
    keys(
      withLaunches([
        stuck,
        { id: "30", run: "c", state: "skipped", starts: now - 2 * day },
        { id: "31", run: "d", state: "queued", starts: now + day },
      ]),
    ),
    ["launchReview", "drafts"],
  );
  // The server lists it for 30 days. The task leaves after a week.
  assert.deepEqual(keys(withLaunches([{ ...stuck, starts: now - 6 * day }])), [
    "launchReview",
    "drafts",
  ]);
  assert.deepEqual(keys(withLaunches([{ ...stuck, starts: now - 8 * day }])), [
    "drafts",
  ]);
  // Two interrupted runs of one product are one thing to check.
  const twice = withLaunches([
    stuck,
    { ...stuck, run: "e", starts: now - 2 * day },
    { id: "32", run: "f", state: "review", starts: now - day },
  ]);
  assert.equal(all(twice)[0].n, 2);
  // Malformed rows are ignored.
  assert.deepEqual(
    keys(
      withLaunches([
        null,
        "x",
        { state: "review" },
        { state: "review", id: "30", starts: "soon" },
      ]),
    ),
    ["drafts"],
  );
});

test("tasklist: the list is trimmed to the staff member's role", (t) => {
  const { keys, draw } = page(t);
  const blocked = {
    ...healthy,
    billing: { allowed: false, mode: "Free plan required" },
    mail: false,
    stats: { failed: 2 },
  };
  // The owner is sent to the plan picker.
  const owner = draw({
    ...blocked,
    billing: { ...blocked.billing, url: planUrl },
  });
  const link = owner.querySelector('[data-task="plan"] a');
  assert.equal(link.href, planUrl);
  assert.equal(link.target, "_top");
  // Staff are told who can fix it, with no link and no alert details.
  const staff = { ...blocked, canManagePlan: false, canViewAlerts: false };
  assert.deepEqual(keys(staff), ["planAsk"]);
  assert.equal(draw(staff).querySelector("a"), null);
  // A link that is not Shopify's plan page is never rendered.
  for (const url of [
    "https://evil.example/store/demo/charges/prestockit/pricing_plans",
    "javascript:alert(1)",
    "https://admin.shopify.com/store/demo/charges/prestockit/pricing_plans?next=//evil.example",
  ]) {
    const section = draw({ ...blocked, billing: { allowed: false, url } });
    assert.equal(section.querySelector("a"), null);
    assert.ok(section.querySelector('[data-task="plan"] button'));
  }
});

test("tasklist: at most five rows, the rest summarised, and Show me moves focus", (t) => {
  const { draw, w, parent } = page(t);
  const many = {
    ...healthy,
    billing: { allowed: false },
    catalogHealth: null,
    operations: { needsReview: [{ id: "5" }] },
    mail: false,
    stats: { failed: 1 },
    reportFailed: true,
    items: [{ id: "9", plan: "1", eta: "2026-12-01", groupMismatch: true }],
  };
  const section = draw(many);
  const rows = [...section.querySelectorAll("li")];
  assert.deepEqual(
    rows.map((row) => row.dataset.task),
    ["plan", "syncFirst", "unconfirmed", "mismatch", "shipDate"],
  );
  assert.equal(
    section.querySelector("p").textContent,
    "3 more items after these.",
  );
  // Urgency is written out, not shown by colour alone.
  assert.equal(
    rows[0].querySelector(".ps-tasklist-level").textContent,
    "Do now",
  );
  // Singular and plural read correctly.
  assert.match(rows[2].textContent, /^Do now1 change is waiting/);
  // The list sits first on the home screen and is rebuilt, not duplicated.
  assert.equal(parent.firstElementChild, section);
  w.psFeatures.tasklist(parent, true, many);
  assert.equal(parent.querySelectorAll(".ps-tasklist").length, 1);
  // Keyboard users land on the control that fixes the task.
  const button = parent.querySelector('[data-task="syncFirst"] button');
  assert.equal(button.textContent, "Show me");
  button.click();
  assert.equal(w.document.activeElement, w.document.getElementById("sync"));
  parent.querySelector('[data-task="mismatch"] button').click();
  assert.equal(w.document.activeElement, parent);
  // No button when the shell has nothing to show for it.
  w.document.getElementById("sync").remove();
  assert.equal(
    draw(many).querySelector('[data-task="syncFirst"] button'),
    null,
  );
});

test("tasklist: every string ships in English, French and Spanish", (t) => {
  const { render } = page(t);
  const { en, fr, es } = render.copy;
  const shape = (text) =>
    Object.entries(text)
      .map(([key, value]) =>
        Array.isArray(value)
          ? key + "[" + value.length + "]"
          : typeof value === "object"
            ? key + "{" + Object.keys(value).sort() + "}"
            : key,
      )
      .sort();
  assert.deepEqual(shape(fr), shape(en));
  assert.deepEqual(shape(es), shape(en));
  for (const [locale, text] of Object.entries({ fr, es }))
    for (const [key, value] of Object.entries(text)) {
      const flat = JSON.stringify(value);
      assert.notEqual(flat, JSON.stringify(en[key]), locale + " " + key);
      // Counted sentences keep their placeholder in both forms.
      if (Array.isArray(value))
        for (const form of value) assert.match(form, /\{n\}/, locale + key);
    }
  const data = { ...healthy, catalogHealth: null, stats: { failed: 2 } };
  const french = page(t, "fr").draw(data);
  assert.equal(french.lang, "fr");
  assert.equal(
    french.querySelector("h2").textContent,
    "Ce qui demande votre attention",
  );
  assert.match(french.textContent, /2 alertes de réapprovisionnement/);
  assert.equal(french.querySelector("button").textContent, "Me montrer");
  const spanish = page(t, "es-MX").draw(data);
  assert.equal(
    spanish.querySelector("h2").textContent,
    "Lo que necesita tu atención",
  );
  // The language saved in the setup tools wins over the browser's.
  const saved = page(t, "fr").draw({
    ...data,
    preferences: { tour: { values: { language: "es" } } },
  });
  assert.equal(saved.lang, "es");
  // Anything else falls back to English.
  assert.equal(page(t, "de").draw(data).lang, "en");
});

test("tasklist: on with its flag, the shell draws the list from the real load response", async (t) => {
  const { app, admin, env, revoke } = fixture();
  shopify(t, env);
  const { body } = await admin({ action: "load" }).expect(200);
  assert.equal(body.features.tasklist, true);
  const shell = await request(app)
    .get("/?shop=" + shop)
    .expect(200);
  assert.ok(shell.text.includes("ps-tasklist"));
  // Draw it the way the shell does, with the server's own response.
  const { draw } = page(t);
  const section = draw(body);
  const shown = [...section.querySelectorAll("li")].map(
    (row) => row.dataset.task,
  );
  // A new store has never synced its catalog. That comes first.
  assert.equal(shown[0], "syncFirst");
  // And in the real shell: the list appears on the dashboard, first.
  const w = new JSDOM(shell.text, { runScripts: "outside-only" }).window;
  t.after(() => w.close());
  w.shopify = { idToken: async () => "owner" };
  w.fetch = async (path, { headers, body }) => {
    assert.equal(path, "/admin");
    const r = await request(app).post("/admin").set(headers).send(body);
    return {
      ok: r.ok,
      status: r.status,
      headers: { get: (name) => r.get(name) },
      json: async () => JSON.parse(r.text),
    };
  };
  for (const script of w.document.querySelectorAll("script:not([src])"))
    if (script.type !== "module") w.eval(script.textContent);
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  const drawn = () => w.document.querySelector("#dashboard .ps-tasklist");
  for (let turn = 0; turn < 200 && !drawn(); turn++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(drawn(), "the shell drew the task list");
  assert.ok(!w.document.getElementById("dashboard").hidden);
  assert.equal(drawn().parentElement.firstElementChild, drawn());
  assert.equal(
    drawn().querySelector("li").dataset.task,
    "syncFirst",
    "the shell and the unit agree",
  );
  assert.equal(w.document.querySelectorAll(".ps-tasklist").length, 1);
  // The feature adds no action of its own, and load still needs a session.
  await admin({ action: "tasklist" }).expect(400);
  revoke();
  await admin({ action: "load" }).expect(401);
});

test("tasklist: inert with its flag off", async (t) => {
  for (const flag of ["0", "", "true", undefined]) {
    const { app, admin, env } = fixture(flag);
    shopify(t, env);
    const { body } = await admin({ action: "load" }).expect(200);
    assert.equal(body.features, undefined);
    const shell = await request(app)
      .get("/?shop=" + shop)
      .expect(200);
    assert.ok(!shell.text.includes("ps-tasklist"));
  }
});

test("tasklist: stores nothing, so there is nothing to erase or expire", () => {
  const [{ feature }] = features;
  assert.equal(feature.name, "tasklist");
  assert.equal(feature.flag, "TASK_LIST");
  for (const hook of [
    "migrate",
    "actions",
    "proxy",
    "routes",
    "webhooks",
    "tick",
  ])
    assert.equal(feature[hook], undefined, hook);
  // The panel never talks to the server or the network itself.
  assert.doesNotMatch(
    panel,
    /fetch\(|idToken|XMLHttpRequest|localStorage|cookie/,
  );
});

test("tasklist: mail and order report tasks lead to their sections when the shell shows them", (t) => {
  const { draw, w } = page(t);
  const data = {
    ...healthy,
    notifications: { states: { failed: 2 } },
    reportFailed: true,
  };
  const keys = () =>
    [...draw(data).querySelectorAll("li")].map((row) => row.dataset.task);
  // Neither section exists for this role: the tasks are listed, no button.
  assert.ok(keys().includes("mailReview") && keys().includes("report"));
  assert.equal(draw(data).querySelector("button"), null);
  const mail = w.document.body.appendChild(w.document.createElement("section"));
  mail.id = "mailCenter";
  mail.hidden = true;
  const orders = w.document.body.appendChild(
    w.document.createElement("details"),
  );
  orders.id = "ps-orders";
  // A hidden section gets no button. A visible one does.
  let section = draw(data);
  assert.equal(section.querySelector('[data-task="mailReview"] button'), null);
  assert.ok(section.querySelector('[data-task="report"] button'));
  mail.hidden = false;
  section = draw(data);
  section.querySelector('[data-task="mailReview"] button').click();
  assert.equal(w.document.activeElement, mail);
  // A collapsed report is opened before focus moves to it.
  assert.equal(orders.open, false);
  section.querySelector('[data-task="report"] button').click();
  assert.equal(orders.open, true);
  assert.equal(w.document.activeElement, orders);
});
