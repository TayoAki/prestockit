import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { migrateWorkspace, workspace } from "./workspace-tools.js";

const shop = "alpha.myshopify.com",
  other = "beta.myshopify.com";
const key = Buffer.alloc(32, 53).toString("base64");
const actor = "831765041935807",
  staff = "94237190362810";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "workspace-qa-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const file = join(dir, "qa.db"),
    d = database(file);
  const raw = new DatabaseSync(file);
  migrateWorkspace(raw);
  migrateWorkspace(raw);
  raw.close();
  for (const name of [shop, other]) {
    d.run("insert into stores(shop) values(?)", name);
    d.run("insert into items(shop,id,title,stock) values(?,'4','QA',0)", name);
  }
  const request = (body, who = actor, store = shop) =>
    workspace(d, store, who, key, body);
  const change = (area, values) => {
    const { version, proof, revision } = request()[area];
    return {
      action: "workspace",
      requestId: randomUUID(),
      area,
      version,
      proof,
      revision,
      values,
    };
  };
  return { request, d, change };
}
test("PS-01-16 / PS-02-15 staff preferences bind to install, account, area, version and shop, then cascade on uninstall", (t) => {
  const { request, d, change } = fixture(t);
  const defaults = request();
  const cmd = change("tour", { tourStep: "theme", dismissed: true });
  for (const args of [[staff], [actor, other]])
    assert.throws(() => request(cmd, ...args), { status: 409 });
  assert.throws(() => request(cmd, ""), { status: 403 });
  assert.throws(() => request(cmd, actor, "absent.myshopify.com"), {
    status: 403,
  });
  const saved = request(cmd);
  assert.equal(saved.revision, 1);
  assert.ok(saved.changed > 0);
  assert.equal(request().tour.values.dismissed, true);
  assert.deepEqual(request().dashboard, defaults.dashboard);
  assert.equal(request(undefined, staff).tour.values.dismissed, false);
  assert.equal(request(undefined, actor, other).tour.values.dismissed, false);
  const serialized = JSON.stringify([
    d.all("select * from workspace_settings"),
    d.all("select * from workspace_commands"),
    saved,
  ]);
  for (const raw of [key, actor, staff, cmd.requestId])
    assert.ok(!serialized.includes(raw));
  d.run("update workspace_settings set version=0 where shop=?", shop);
  assert.equal(request().tour.changed, null);
  assert.equal(request().tour.values.dismissed, false);
  assert.throws(() => request({ ...cmd, version: 0 }));
  d.run("delete from stores where shop=?", shop);
  for (const table of ["workspace_settings", "workspace_commands"])
    assert.equal(d.one("select count(*) n from " + table).n, 0);
  d.run("insert into stores(shop) values(?)", shop);
  assert.notEqual(request().tour.proof, defaults.tour.proof);
  assert.throws(() => request(cmd), { status: 409 });
  assert.equal(d.one("select count(*) n from items where shop=?", other).n, 1);
  assert.deepEqual(d.all("pragma foreign_key_check"), []);
});
test("PS-02-15 malformed, oversized and privilege-bearing values cannot hide warnings or override identity", (t) => {
  const { request, d, change } = fixture(t);
  const good = change("dashboard", { cardIds: ["guide"] });
  for (const invalid of [
    { actor: "other" },
    { shop: other },
    { revision: -1 },
    { version: 2 },
    { requestId: "x" },
    { proof: "x" },
    { area: "__proto__" },
    { values: { cardIds: ["guide", "guide"] } },
    { values: { cardIds: ["warning"] } },
    { values: { cardIds: Array(40).fill("guide") } },
    { values: { cardIds: [], role: "owner" } },
    { values: { cardIds: ["<script>"] } },
    { values: { tourStep: "draft", dismissed: false } },
  ])
    assert.throws(() => request({ ...good, ...invalid }));
  assert.throws(() => request({ ...good, area: "safety" }), {
    status: 403,
    message: "invalid_area",
  });
  assert.equal(d.one("select count(*) n from workspace_settings").n, 0);
  assert.equal(d.one("select count(*) n from workspace_commands").n, 0);
});
test("PS-02-15 repeat command receipts are bounded and a stale tab never overwrites newer settings", (t) => {
  const { request, d, change } = fixture(t);
  const cmd = change("dashboard", { cardIds: ["guide", "activity"] });
  const first = request(cmd);
  assert.deepEqual(request(cmd), first);
  assert.throws(() => request({ ...cmd, values: { cardIds: [] } }), {
    status: 409,
  });
  assert.throws(() => request({ ...cmd, requestId: randomUUID() }), {
    status: 409,
  });
  const next = change("dashboard", { cardIds: [] });
  request(next);
  const replay = request(cmd);
  assert.equal(replay.revision, first.revision);
  assert.equal(replay.changed, first.changed);
  assert.equal(replay.preferences.dashboard.revision, 2);
  assert.deepEqual(request().dashboard.values.cardIds, []);
  for (let i = 0; i < 35; i++)
    request(change("dashboard", { cardIds: ["guide"] }));
  assert.equal(d.one("select count(*) n from workspace_commands").n, 32);
  assert.throws(() => request(cmd), { status: 409 });
  assert.equal(request().dashboard.revision, 37);
});
const fragment = readFileSync(
  new URL("./workspace-admin.html", import.meta.url),
  "utf8",
);
const wait = () => new Promise((resolve) => setTimeout(resolve, 10));
function view(t, request, overrides = {}, send = request) {
  const dom = new JSDOM(
    '<!doctype html><html lang="en"><body><main>' +
      fragment +
      '<section id="progress"><p class="warning">Important safety notice</p><details data-workspace-card="demand"><summary>Demand</summary></details><details data-workspace-card="activity"><summary>Activity</summary></details><details data-workspace-card="guide"><summary>Guide</summary></details></section>' +
      '<input id="search"><button id="sync">Sync</button><p id="billing"></p><div id="list"></div><details id="setup"><summary>Setup</summary></details><details id="buyerHelp"><summary>Buyer help</summary></details><details id="ps-order-view"><summary>Orders</summary></details><details id="ps-checkout"><summary>Checkout</summary></details></main></body></html>',
    { runScripts: "outside-only", url: "https://example.test/" },
  );
  const { window } = dom,
    doc = window.document;
  t.after(() => window.close());
  window.eval(doc.querySelector("script").textContent);
  const root = doc.querySelector("#progress");
  const data = {
    items: [],
    billing: { allowed: true },
    preferences: request(),
    canViewAlerts: true,
    ...overrides,
  };
  const calls = [];
  window.renderWorkspace(root, data, async (body) => {
    const json = JSON.parse(JSON.stringify(body));
    calls.push(json);
    return send(json);
  });
  const find = (sel) => root.querySelector(sel);
  const button = async (label) => {
    const b = [...root.querySelectorAll("button")].find(
      (x) => x.textContent === label,
    );
    assert.ok(b, "missing button " + label);
    assert.equal(b.disabled, false);
    b.click();
    await wait();
  };
  const [review, tour, dashboard] = root.querySelectorAll(
    ".ps-workspace > details",
  );
  return { find, button, data, root, tour, dashboard, review, calls, doc };
}
test("PS-01-16 tour saves, resumes after skip and replays without changing checks or another account", async (t) => {
  const { d, request } = fixture(t);
  const before = d.all("select * from items");
  const { button, tour, data, calls, doc } = view(t, request);
  tour.open = true;
  assert.match(tour.textContent, /Check your catalog/);
  await button("Next step");
  await button("Next step");
  assert.equal(data.preferences.tour.values.tourStep, "theme");
  tour.querySelector("a").click();
  assert.equal(doc.getElementById("setup").open, true);
  await button("Skip tour");
  assert.equal(tour.open, false);
  assert.equal(request().tour.values.dismissed, true);
  const reopened = view(t, request);
  reopened.tour.open = true;
  await reopened.button("Resume tour");
  assert.match(reopened.tour.textContent, /Check the app block/);
  await reopened.button("Back");
  await reopened.button("Replay from start");
  assert.equal(request().tour.values.tourStep, "catalog");
  for (let i = 1; i < 5; i++) await reopened.button("Next step");
  await reopened.button("Finish tour");
  assert.equal(request().tour.values.dismissed, true);
  assert.equal(request(undefined, staff).tour.revision, 0);
  assert.deepEqual(d.all("select * from items"), before);
  assert.deepEqual(d.all("select * from placement_checks"), []);
  assert.ok(
    [...calls, ...reopened.calls].every(
      (x) => x.action === "workspace" && x.area === "tour",
    ),
  );
});
test("PS-02-15 panel order and visibility persist independently, and later warnings reappear", async (t) => {
  const { request } = fixture(t);
  const { dashboard, button, find, doc } = view(t, request);
  dashboard.open = true;
  dashboard.querySelector('[aria-label="Move Recent activity up"]').click();
  dashboard.querySelector("li:nth-child(2) input").click();
  await button("Save dashboard");
  assert.deepEqual(request().dashboard.values.cardIds, ["activity", "guide"]);
  const { find: again } = view(t, request);
  const demand = again('[data-workspace-card="demand"]');
  assert.equal(demand.hidden, true);
  assert.equal(
    again('[aria-label="Dashboard information"]').firstElementChild.dataset
      .workspaceCard,
    "activity",
  );
  assert.equal(find(".warning").hidden, false);
  const warning = doc.createElement("p");
  warning.className = "warning";
  warning.textContent = "Critical change";
  demand.append(warning);
  await wait();
  assert.equal(demand.hidden, false);
  assert.equal(demand.open, true);
  assert.equal(request(undefined, staff).dashboard.revision, 0);
});
test("PS-01-16 / PS-02-15 lost response never claims success and safe retry uses the same request ID", async (t) => {
  const { request } = fixture(t);
  let lost = true;
  const { calls, tour, button, find } = view(t, request, {}, (body) => {
    const result = request(body);
    if (lost) {
      lost = false;
      throw Error("unauthorized sensitive text");
    }
    return result;
  });
  tour.open = true;
  await button("Next step");
  assert.match(find("[role=status]").textContent, /couldn’t confirm/);
  assert.doesNotMatch(find("[role=status]").textContent, /sensitive|saved for/);
  assert.match(tour.textContent, /Check your catalog/);
  await button("Next step");
  assert.equal(calls[0].requestId, calls[1].requestId);
  assert.equal(request().tour.revision, 1);
  assert.match(tour.textContent, /Choose a dispatch date/);
});
test("PS-17-03 explicit weighted comparison leaves critical blocks pinned even with every setup point", async (t) => {
  const { request } = fixture(t);
  const now = Date.now();
  const ready = {
    catalogHealth: { state: "ready", completed: now },
    ordersEnabled: true,
    items: [
      {
        plan: "12",
        eta: "2099-01-01",
        planonly: true,
        policy: "CONTINUE",
        stock: 0,
        placement: { outcome: "verified", theme: "123", checked: now },
        pending: true,
      },
    ],
  };
  const { root, review, calls } = view(t, request, ready);
  review.open = true;
  await wait();
  assert.equal(review.querySelectorAll("tbody tr").length, 5);
  assert.doesNotMatch(review.textContent, /of 10 setup points/);
  const toggle = review.querySelector("input");
  toggle.click();
  assert.match(review.textContent, /10 of 10 setup points/);
  assert.ok(root.firstElementChild.classList.contains("warning"));
  assert.equal(root.firstElementChild.closest("details"), null);
  assert.equal(root.firstElementChild.hidden, false);
  toggle.click();
  assert.doesNotMatch(review.textContent, /of 10 setup points/);
  assert.equal(calls.length, 0);
  assert.equal(request().dashboard.revision, 0);
  for (const overrides of [
    { ordersEnabled: false },
    { reportFailed: true },
    { items: [] },
    { catalogHealth: { state: "failed" } },
  ]) {
    const limited = view(t, request, { ...ready, ...overrides });
    limited.review.open = true;
    await wait();
    assert.equal(limited.review.querySelector("input"), null);
  }
  const stale = view(t, request, {
    ...ready,
    items: [
      {
        ...ready.items[0],
        placement: { outcome: "verified", checked: now - 600001 },
      },
    ],
  });
  assert.match(stale.tour.textContent, /Check the app block/);
  const off = view(t, request, { preferences: null });
  assert.equal(off.find(".ps-workspace"), null);
});
test("PS-02-15 server enforces disabled-by-default, viewer identity, invalid areas, product context and conflicts", async () => {
  const { build } = await import("./server.js");
  const { default: http } = await import("supertest");
  for (const flag of [undefined, "1"]) {
    const env = {
      APP_URL: "https://example.test",
      SHOPIFY_API_KEY: "client",
      SHOPIFY_API_SECRET: "test-only",
      DB_PATH: ":memory:",
      DATA_KEY: key,
      DASHBOARD_TOOLS: flag,
    };
    const dest = "https://" + shop;
    const claims = {
      dest,
      iss: dest + "/admin",
      sub: actor,
      exp: Math.floor(Date.now() / 1000) + 180,
      aud: "client",
    };
    const identity = {
      associated_user: { id: actor },
      associated_user_scope:
        "read_products,read_inventory,read_purchase_options",
    };
    const { app, d } = build(env, () => ({
      session: { decodeSessionToken: async () => claims },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop,
            isOnline: true,
            accessToken: "online",
            onlineAccessInfo: identity,
          },
        }),
      },
    }));
    d.run("insert into stores(shop) values(?)", shop);
    const post = (body, path = "/admin") =>
      http(app).post(path).set("Authorization", "Bearer QA").send(body);
    const initial = workspace(d, shop, actor, key);
    const { version, proof, revision } = initial.dashboard;
    const cmd = {
      action: "workspace",
      area: "dashboard",
      version,
      proof,
      revision,
      requestId: randomUUID(),
      values: { cardIds: ["guide"] },
    };
    await http(app).post("/admin").send(cmd).expect(401);
    await post(
      { ...cmd, resource: "gid://shopify/Product/1" },
      "/admin/plans",
    ).expect(400);
    if (!flag) {
      await post(cmd).expect(404);
      assert.equal(d.one("select count(*) n from workspace_settings").n, 0);
      continue;
    }
    await post({ ...cmd, area: "admin" }).expect(403);
    await post({ ...cmd, owner: true }).expect(400);
    const written = await post(cmd).expect(200);
    assert.equal(written.body.revision, 1);
    assert.deepEqual(written.body.preferences.dashboard.values.cardIds, [
      "guide",
    ]);
    await post({ ...cmd, requestId: randomUUID() }).expect(409);
    claims.sub = staff;
    await post(cmd).expect(403);
    identity.associated_user.id = staff;
    await post(cmd).expect(409);
    const page = await http(app).get("/").query({ shop }).expect(200);
    const w = new JSDOM(page.text, {
      runScripts: "outside-only",
      url: env.APP_URL,
    }).window;
    try {
      w.shopify = { idToken: async () => "qa" };
      const preferences = workspace(d, shop, staff, key);
      w.fetch = async (_, opts) => {
        const body = JSON.parse(opts.body);
        if (body.action === "load")
          return Response.json({
            shop,
            preferences,
            items: [],
            billing: { allowed: true },
            stats: {},
            ordersEnabled: false,
            canViewAlerts: false,
          });
        const res = await post(body);
        return Response.json(res.body, { status: res.status });
      };
      for (const s of w.document.querySelectorAll("script:not([src])"))
        await w.eval(s.textContent);
      const panel = w.document.querySelector(".ps-workspace");
      assert.ok(panel);
      assert.doesNotMatch(panel.textContent, /Most requested products/);
      const [review, tour] = panel.querySelectorAll("details");
      review.open = true;
      tour.open = true;
      const next = [...tour.querySelectorAll("button")].find(
        (b) => b.textContent === "Next step",
      );
      next.click();
      const untilIdle = async () => {
        for (let i = 0; i < 100 && panel.hasAttribute("aria-busy"); i++)
          await wait();
        assert.equal(panel.hasAttribute("aria-busy"), false);
      };
      await untilIdle();
      assert.equal(workspace(d, shop, staff, key).tour.revision, 1);
      assert.equal(workspace(d, shop, actor, key).tour.revision, 0);
      identity.associated_user_scope = "";
      [...tour.querySelectorAll("button")]
        .find((b) => b.textContent === "Next step")
        .click();
      await untilIdle();
      assert.equal(w.document.querySelector("#progress").textContent, "");
      assert.match(
        w.document.querySelector("#notice").textContent,
        /Access changed/,
      );
      assert.equal(workspace(d, shop, staff, key).tour.revision, 1);
    } finally {
      w.close();
    }
  }
});
test("PS-01-16 / PS-02-15 / PS-17-03 all personal tools have labeled keyboard-operable controls", async (t) => {
  const { request } = fixture(t);
  const { doc, root, review, tour, dashboard } = view(t, request, {
    catalogHealth: { state: "ready", completed: Date.now() },
    ordersEnabled: true,
    items: [{ id: "4" }],
  });
  review.open = tour.open = dashboard.open = true;
  await wait();
  const w = doc.defaultView;
  const { default: axe } = await import("axe-core");
  w.eval(axe.source);
  const results = await w.axe.run(root.querySelector(".ps-workspace"), {
    runOnly: {
      type: "rule",
      values: [
        "button-name",
        "label",
        "link-name",
        "aria-valid-attr",
        "aria-valid-attr-value",
        "nested-interactive",
        "tabindex",
        "duplicate-id-aria",
        "scope-attr-valid",
      ],
    },
  });
  assert.deepEqual(
    Array.from(results.violations, (v) => v.id),
    [],
  );
});

test("PS-01-16 PS-02-15 tour language persists per staff member through all steps and preserves permission-aware links", async (t) => {
  const { request, change } = fixture(t);
  const first = view(t, request);
  const pick = async (v, code, button) => {
    const select = v.tour.querySelector("select");
    select.value = code;
    select.dispatchEvent(new v.doc.defaultView.Event("change"));
    await v.button(button);
  };
  await pick(first, "es", "Apply language");
  assert.equal(first.tour.lang, "es");
  assert.match(first.tour.textContent, /Revisa el catálogo/);
  await first.button("Siguiente paso");
  assert.match(first.tour.textContent, /Pide a alguien/);
  const reopened = view(t, request);
  assert.equal(reopened.tour.lang, "es");
  assert.match(reopened.tour.textContent, /fecha de envío/);
  await pick(reopened, "fr", "Aplicar idioma");
  assert.equal(reopened.tour.lang, "fr");
  await reopened.button("Étape suivante");
  await reopened.button("Étape suivante");
  assert.equal(reopened.tour.querySelector("a").hash, "#setup");
  await reopened.button("Étape suivante");
  assert.equal(reopened.tour.querySelector("a").hash, "#buyerHelp");
  await reopened.button("Terminer");
  assert.deepEqual(request().tour.values, {
    tourStep: "orders",
    dismissed: true,
    language: "fr",
  });
  assert.equal(request(undefined, staff).tour.values.language, undefined);
  assert.equal(request(undefined, actor, other).tour.revision, 0);
  assert.throws(() =>
    request(
      change("tour", {
        tourStep: "theme",
        dismissed: false,
        language: "pt-PT",
      }),
    ),
  );
  const again = view(t, request, { ordersEnabled: true });
  await pick(again, "en", "Appliquer la langue");
  await again.button("Resume tour");
  assert.equal(again.tour.querySelector("a").hash, "#ps-order-view");
  assert.match(again.tour.textContent, /Review the order/);
  assert.equal(request().dashboard.revision, 0);
});
