import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "./server.js";
import { sync } from "./shop.js";
import {
  catalogInfo,
  checkOffer,
  publicPlans,
  requireChannelReview,
  saveFamilyDraft,
} from "./campaigns.js";

const shop = "themelizard.myshopify.com";
const another = "unrelated.myshopify.com";
const product = "gid://shopify/Product/90";
const line = (id, date = "2099-04-02", revision = 0) => ({
  id,
  date,
  revision,
});
const command = {
  action: "saveFamilyDraft",
  id: "21",
  product,
  name: "  Spring  ",
  lines: [line("22"), line("21", "2099-04-01")],
};
async function fixture(t, count = 3, extra = {}) {
  const staff = {
    associated_user: { id: 1 },
    associated_user_scope:
      "read_inventory,write_products,write_purchase_options",
  };
  const calls = t.mock.method(globalThis, "fetch", async () => {
    throw Error("Unexpected network access");
  });
  t.after(() => assert.equal(calls.mock.callCount(), 0));
  const { app, d } = build(
    {
      APP_URL: "https://app.example.test",
      SHOPIFY_API_KEY: "client",
      SHOPIFY_API_SECRET: "fixture",
      DATA_KEY: Buffer.alloc(32, 7).toString("base64"),
      DB_PATH: ":memory:",
      ...extra,
    },
    () => ({
      session: {
        decodeSessionToken: async () => ({
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          sub: "1",
          exp: Math.floor(Date.now() / 1000) + 60,
          aud: "client",
        }),
      },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop,
            isOnline: true,
            accessToken: "synthetic",
            onlineAccessInfo: staff,
          },
        }),
      },
    }),
  );
  for (const tenant of [shop, another]) {
    d.run("insert into stores(shop) values(?)", tenant);
    const variant = (number, otherProduct = false) => ({
      id: "gid://shopify/ProductVariant/" + number,
      displayName: "Jacket / " + number,
      sku: "J-" + number,
      price: "42.00",
      inventoryPolicy: "DENY",
      sellableOnlineQuantity: 0,
      inventoryItem: { tracked: true },
      sellingPlanGroups: { nodes: [] },
      product: {
        id: otherProduct ? product + "1" : product,
        handle: otherProduct ? "other" : "jacket",
        variantsCount: { count: otherProduct ? 1 : count },
        requiresSellingPlan: false,
        onlineStoreUrl: "https://example.test/products/jacket",
      },
    });
    const nodes = Array.from({ length: count }, (_, i) => variant(i + 21));
    nodes.push(variant(901, true));
    if (tenant === another) nodes.push(variant(902, true));
    await sync(d, tenant, async () => ({
      shop: { currencyCode: "CAD" },
      productVariants: { nodes, pageInfo: { hasNextPage: false } },
    }));
  }
  const post = (body = command, path = "/admin") =>
    request(app).post(path).set("Authorization", "Bearer test").send(body);
  const drafts = (s = shop) =>
    d.all("select * from draft_history where shop=? order by id,revision", s);
  return { app, d, staff, post, drafts };
}

test("PS-04-02 installed family editor saves two selected dates through /admin and reloads committed revisions", async (t) => {
  const { app, d, drafts } = await fixture(t);
  for (const tenant of [shop, another])
    saveFamilyDraft(d, tenant, {
      ...command,
      name: "Earlier",
      lines: [line("21", "2099-01-10"), line("23", "2099-03-01")],
    });
  const otherBefore = drafts(another);
  const untouched = drafts().find((row) => row.id === "23");
  const actions = [];
  async function openEditor() {
    const page = await request(app).get("/").query({ shop }).expect(200);
    const w = new JSDOM(page.text, { runScripts: "outside-only" }).window;
    t.after(() => w.close());
    w.shopify = { idToken: async () => "test" };
    w.fetch = async (path, init) => {
      const body = JSON.parse(init.body);
      actions.push(body);
      assert.equal(path, "/admin");
      assert.equal(init.headers.Authorization, "Bearer test");
      if (body.action === "load")
        return Response.json({
          shop,
          canEdit: true,
          canViewAlerts: false,
          billing: { allowed: true, mode: "QA" },
          catalogHealth: d.one(
            "select attempted,completed,state from catalog_health where shop=?",
            shop,
          ),
          items: catalogInfo(
            d,
            shop,
            d.all(
              `select i.*,
                 exists(select 1 from protections p where p.shop=i.shop and p.id=i.id) owned,
                 exists(select 1 from pending_plans p where p.shop=i.shop and p.id=i.id) pending
               from items i where i.shop=? and i.url is not null order by i.title`,
              shop,
            ),
          ),
        });
      assert.equal(body.action, "saveFamilyDraft");
      const response = await request(app)
        .post(path)
        .set(init.headers)
        .send(body)
        .expect(200);
      return Response.json(response.body);
    };
    for (const script of w.document.querySelectorAll("script:not([src])"))
      await w.eval(script.textContent);
    const panel = w.document.querySelector(".familyDraft");
    const opened = new Promise((resolve) =>
      panel.addEventListener("toggle", resolve, { once: true }),
    );
    panel.querySelector("summary").click();
    await opened;
    const fill = (input, value) => {
      input.value = value;
      input.dispatchEvent(new w.Event("input", { bubbles: true }));
    };
    return {
      panel,
      fill,
      date: (id) => panel.querySelector('input[data-id="' + id + '"]'),
    };
  }
  const { panel, fill, date } = await openEditor();
  fill(panel.querySelector('input[type="text"]'), "Spring");
  for (const { id, date: when } of command.lines) {
    panel.querySelector('input[type="checkbox"][value="' + id + '"]').click();
    fill(date(id), when);
  }
  const save = [...panel.querySelectorAll("button")].find(
    (b) => b.textContent === "Save selected drafts",
  );
  assert.equal(save.disabled, false);
  await save.onclick();
  assert.match(
    panel.querySelector('[role="status"]').textContent,
    /2 saved\. Storefront unchanged/,
  );
  assert.equal(save.disabled, true);
  assert.deepEqual(
    drafts().map((r) => [r.id, r.revision, r.name, r.date]),
    [
      ["21", 1, "Earlier", "2099-01-10"],
      ["21", 2, "Spring", "2099-04-01"],
      ["22", 1, "Spring", "2099-04-02"],
      ["23", 1, "Earlier", "2099-03-01"],
    ],
  );
  assert.deepEqual(
    drafts().find((r) => r.id === "23"),
    untouched,
  );
  assert.deepEqual(drafts(another), otherBefore);
  const reopened = await openEditor();
  for (const row of [...command.lines, untouched])
    assert.equal(reopened.date(row.id).value, row.date);
  assert.match(reopened.panel.textContent, /Revision 2 · Spring · 2099-04-01/);
  assert.deepEqual(actions, [
    { action: "load" },
    {
      ...command,
      name: "Spring",
      lines: [line("21", "2099-04-01", 1), line("22")],
    },
    { action: "load" },
  ]);
});

test("PS-04-02 sibling dates share a single revision instant and family check without activation", async (t) => {
  const { d, post, drafts } = await fixture(t);
  const { body } = await post().expect(200);
  const saved = body.draft.saved;
  assert.ok(Number.isSafeInteger(saved));
  assert.deepEqual(
    body.savedDrafts,
    command.lines.map(({ id, date }) => ({
      id,
      date,
      name: "Spring",
      saved,
      revision: 1,
    })),
  );
  assert.deepEqual(body.draft, {
    name: "Spring",
    saved,
    date: "2099-04-01",
    revision: 1,
  });
  assert.deepEqual(
    drafts().map((r) => r.id),
    ["21", "22"],
  );
  assert.equal(drafts()[0].fingerprint, drafts()[1].fingerprint);
  assert.deepEqual(drafts(another), []);
  for (const table of [
    "pending_plans",
    "plans",
    "protections",
    "placement_checks",
    "offer_changes",
    "launches",
  ])
    assert.equal(d.one("select count(*) n from " + table).n, 0);
  const item = d.one("select * from items where shop=? and id='21'", shop);
  // A saved revision remains subject to the separate, live publication guards.
  const approval = {
    action: "protect",
    id: "21",
    revision: 1,
    date: body.draft.date,
    capacity: true,
    channels: true,
  };
  assert.ok(checkOffer(d, shop, item, approval));
  assert.throws(
    () => requireChannelReview(d, shop, item, { NODE_ENV: "staging" }),
    /channel_review_required/,
  );
  d.run("update items set stock=1 where shop=? and id='23'", shop);
  assert.throws(() => checkOffer(d, shop, item, approval), /draft_conflict/);
});

test("PS-04-02 foreign products, tenant-only variants and a substituted anchor leave every revision intact", async (t) => {
  const { post, drafts } = await fixture(t);
  for (const patch of [
    { id: "901" },
    { id: "902" },
    { product: product + "1" },
    { lines: [line("21"), line("901")] },
    { lines: [line("21"), line("902")] },
  ]) {
    const { body } = await post({ ...command, ...patch }).expect(409);
    assert.deepEqual(body, { error: "draft_conflict" });
  }
  assert.deepEqual(drafts(), []);
  assert.deepEqual(drafts(another), []);
});

test("PS-04-02 stale final sibling and expired dates roll back, single drafts remain interoperable", async (t) => {
  const { post, drafts } = await fixture(t);
  await post({ action: "saveDraft", name: "Old", ...line("21") }).expect(200);
  const before = drafts();
  await post().expect(409);
  await post({
    ...command,
    lines: [line("22"), line("21", "2000-03-01", 1)],
  }).expect(422);
  assert.deepEqual(drafts(), before);
  const { body } = await post({
    ...command,
    lines: [line("22"), line("21", "2099-04-12", 1)],
  }).expect(200);
  assert.deepEqual(
    body.savedDrafts.map((r) => r.revision),
    [1, 2],
  );
  const single = await post({
    action: "saveDraft",
    name: "New",
    ...line("21", "2099-04-15", 2),
  }).expect(200);
  assert.equal(single.body.draft.revision, 3);
  assert.deepEqual(
    drafts().map((x) => x.name),
    ["Old", "Spring", "New", "Spring"],
  );
});

test("PS-04-02 competing family saves commit one whole selection", async (t) => {
  const { post, drafts } = await fixture(t);
  const attempts = await Promise.all([
    post(),
    post({ ...command, name: "Autumn" }),
  ]);
  assert.deepEqual(attempts.map((r) => r.status).sort(), [200, 409]);
  assert.equal(drafts().length, 2);
  assert.equal(new Set(drafts().map((x) => x.name)).size, 1);
});

test("PS-04-02 family revisions require dashboard editor permission and current agreement", async (t) => {
  const { app, post, drafts } = await fixture(t, 3, {
    NODE_ENV: "staging",
    ACCEPTANCE_MODE: "test",
  });
  await request(app).post("/admin").send(command).expect(401);
  await post({ ...command, resource: product }, "/admin/plans").expect(400);
  const unsigned = await post().expect(403);
  assert.equal(unsigned.body.error, "agreement_required");
  assert.deepEqual(drafts(), []);
});

test("PS-04-02 a viewer or an editor with read-only purchase options cannot save", async (t) => {
  const { post, staff, drafts } = await fixture(t);
  for (const scope of [
    "read_products,read_purchase_options",
    "write_products,read_purchase_options",
  ]) {
    staff.associated_user_scope = scope + ",read_inventory";
    const denied = await post().expect(403);
    assert.equal(denied.body.error, "staff_access");
  }
  assert.deepEqual(drafts(), []);
});

test("PS-04-02 strict payload excludes policy, activation, pricing and repeated variants", async (t) => {
  const { post, drafts } = await fixture(t);
  for (const patch of [
    { name: "  " },
    { name: "a".repeat(121) },
    { id: "021" },
    { product: "90" },
    { lines: [] },
    { shop: another },
    { channels: true },
    { resource: product },
    { date: "2099-03-01" },
    { lines: [{ ...line("21"), price: "1" }] },
    { lines: [{ ...line("21"), publish: true }] },
    { lines: [line("021")] },
    { lines: [line("21", "2099-02-29")] },
    { lines: [line("21", "2099-04-01", -1)] },
  ])
    await post({ ...command, ...patch }).expect(400);
  await post({ ...command, lines: [line("21"), line("21")] }).expect(422);
  assert.deepEqual(drafts(), []);
});
test("PS-04-02 fifty rows in one 4 KiB request, reject the fifty-first", async (t) => {
  const { post, drafts } = await fixture(t, 51);
  const lines = Array.from({ length: 51 }, (_, i) => line(String(i + 21)));
  await post({ ...command, lines }).expect(400);
  const selected = { ...command, lines: lines.slice(1) };
  assert.ok(Buffer.byteLength(JSON.stringify(selected)) <= 4096);
  const { body } = await post(selected).expect(200);
  assert.equal(body.draft, undefined);
  assert.equal(body.savedDrafts.length, 50);
  assert.equal(drafts().length, 50);
});

test("PS-04-02 database error inserting the last line cannot leave a partial selection", async (t) => {
  const { d, drafts } = await fixture(t);
  d.run(`CREATE TRIGGER reject_second BEFORE INSERT ON draft_history
    WHEN new.id='21' AND EXISTS (select 1 from draft_history where shop=new.shop and id='22')
    BEGIN SELECT RAISE(ABORT,'write interrupted'); END`);
  assert.throws(() => saveFamilyDraft(d, shop, command), /write interrupted/);
  assert.deepEqual(drafts(), []);
  assert.deepEqual(drafts(another), []);
});

test("PS-04-02 only one selected protected size can gain a draft, the existing sibling stays unchanged", async (t) => {
  const { post, drafts, d } = await fixture(t);
  const group = "gid://shopify/SellingPlanGroup/101";
  d.run("update stores set dirty=0 where shop=?", shop);
  d.run(
    "update items set planonly=1 where shop=? and product_gid=?",
    shop,
    product,
  );
  d.run(
    "insert into protections select shop,id from items where shop=? and product_gid=?",
    shop,
    product,
  );
  d.run(
    "update items set has_group=1,plan='123',eta='2099-06-01',policy='CONTINUE',groupid=? where shop=? and id='23'",
    group,
    shop,
  );
  d.run(
    "update catalog_meta set group_ref=? where shop=? and id='23'",
    group,
    shop,
  );
  d.run("insert into plans values(?,'123')", another);
  const onlyM = { ...command, lines: [line("21")] };
  await post(onlyM).expect(409);
  d.run("insert into plans values(?,'123')", shop);
  await post({ ...command, lines: [line("21"), line("23")] }).expect(409);
  assert.deepEqual(drafts(), []);
  const active = () =>
    publicPlans(d, shop, ["90"], Date.now()).map((r) => r.id);
  assert.deepEqual(active(), ["23"]);
  const before = d.all("select * from items where shop=? order by id", shop);
  await post(onlyM).expect(200);
  assert.deepEqual(
    drafts().map((r) => r.id),
    ["21"],
  );
  assert.deepEqual(
    d.all("select * from items where shop=? order by id", shop),
    before,
  );
  assert.deepEqual(active(), ["23"]);
});

test("PS-04-02 a prior complete catalog suffices for local drafts during a later failed refresh", async (t) => {
  const { post, d } = await fixture(t);
  d.run(
    "update catalog_health set state='failed',completed=null where shop=?",
    shop,
  );
  await post().expect(409);
  d.run(
    "update catalog_health set completed=? where shop=?",
    Date.now() - 3600000,
    shop,
  );
  await post().expect(200);
});

for (const [description, query] of [
  ["missing metadata", "delete from catalog_meta where shop=? and id='23'"],
  ["unavailable item", "update items set url=null where shop=? and id='23'"],
  [
    "untracked sibling",
    "update items set variant_count=4 where shop=? and id='23'",
  ],
  ["unknown stock", "update items set stock=null where shop=? and id='23'"],
  ["positive stock", "update items set stock=1 where shop=? and id='23'"],
  ["unknown policy", "update items set policy=null where shop=? and id='23'"],
  ["foreign group", "update items set has_group=1 where shop=? and id='23'"],
  ["foreign protection", "update items set planonly=1 where shop=?"],
  [
    "missing selected price",
    "update catalog_meta set price=null where shop=? and id='22'",
  ],
  ["pending plan", "insert into pending_plans(shop,id) values(?,'23')"],
  [
    "pending protection",
    "insert into offer_changes values(?,'23',1,'protect','pending',1,null)",
  ],
  [
    "timed launch",
    "insert into launches values(?,'23','test',1,100,'UTC','2099-04-02',1,'test','test','queued',null,null)",
  ],
]) {
  test("PS-04-02 no sibling changes on " + description, async (t) => {
    const { post, d, drafts } = await fixture(t);
    await post({
      action: "saveDraft",
      name: "Other size",
      ...line("23"),
    }).expect(200);
    const before = drafts();
    d.run(query, shop);
    const { body } = await post().expect(409);
    assert.equal(
      body.error,
      description === "timed launch" ? "launch_conflict" : "ineligible",
    );
    assert.deepEqual(drafts(), before);
    assert.deepEqual(drafts(another), []);
  });
}
