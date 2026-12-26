import { test } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "./server.js";
import { DatabaseSync } from "node:sqlite";
import {
  catalogInfo,
  checkOffer,
  operations,
  saveDraft,
  migrateCampaigns,
  draftHistory,
} from "./campaigns.js";

const shop = "themelizard.myshopify.com";
const other = "unrelated.myshopify.com";
const product = "gid://shopify/Product/90";
const date = "2099-02-15";
const name = "Winter <launch>";
const remove = { action: "deleteDraft", id: "11", revision: 1 };
const copy = {
  action: "duplicateDraft",
  id: "11",
  revision: 1,
  product,
  targets: ["12", "13"],
};

function setup(t, options = {}) {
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
      DATA_KEY: Buffer.alloc(32, 2).toString("base64"),
      DB_PATH: ":memory:",
      CAMPAIGN_TOOLS: "1",
      ...options,
    },
    () => ({
      session: {
        decodeSessionToken: async () => ({
          dest: "https://" + shop,
          iss: "https://" + shop + "/admin",
          sub: "1",
          exp: Math.floor(Date.now() / 1000) + 90,
          aud: "client",
        }),
      },
      auth: {
        tokenExchange: async () => ({
          session: {
            shop,
            isOnline: true,
            accessToken: "fixture",
            onlineAccessInfo: staff,
          },
        }),
      },
    }),
  );
  function catalog(s = shop) {
    return catalogInfo(
      d,
      s,
      d.all(
        "select *,0 as owned,0 as pending from items where shop=? order by id",
        s,
      ),
    );
  }
  for (const s of [shop, other]) {
    d.run("insert into stores(shop) values(?)", s);
    d.run(
      "insert into catalog_health values(?,?,?,'ready')",
      s,
      Date.now(),
      Date.now(),
    );
    for (const id of ["11", "12", "13", "14"]) {
      const n = id === "11" ? 1 : 3;
      d.run(
        "insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group,product_gid) values(?,?,?,?,0,'DENY',0,?,0,?)",
        s,
        id,
        "Coat " + id,
        "https://example.test/" + id,
        n,
        n === 1 ? product + "1" : product,
      );
      d.run(
        "insert into catalog_meta(shop,id,sku,price,currency,template,handle) values(?,?,?,?,?,'product',?)",
        s,
        id,
        "SKU-" + id,
        "19.95",
        "CAD",
        "coat-" + id,
      );
    }
    saveDraft(d, s, catalog(s)[0], {
      date,
      name: s === shop ? name : "Other",
      revision: 0,
    });
  }
  const post = (body, path = "/admin") =>
    request(app).post(path).set("Authorization", "Bearer fixture").send(body);
  return { app, d, post, catalog, staff };
}

test("PS-04-11/17 deletion preserves history and rejects stale single, family, publish and duplicate actions", async (t) => {
  const { d, post, catalog } = setup(t);
  const item = catalog()[0];
  assert.equal(item.canDeleteDraft, true);
  assert.deepEqual((await post(remove).expect(200)).body, {
    id: "11",
    deletedRevision: 2,
  });
  const deleted = catalog()[0];
  assert.equal(deleted.draft, null);
  assert.equal(deleted.deletedRevision, 2);
  assert.equal(catalog(other)[0].draft.name, "Other");
  assert.equal(
    d.one(
      "select name from draft_history where shop=? and id='11' and revision=1",
      shop,
    ).name,
    name,
  );
  assert.ok(operations(d, shop).recent.some((v) => v.kind === "draft_deleted"));
  await post(remove).expect(409);
  await post(copy).expect(409);
  for (const revision of [0, 1]) {
    await post({ action: "saveDraft", id: "11", date, name, revision }).expect(
      409,
    );
    await post({
      action: "saveFamilyDraft",
      id: "11",
      name,
      product: product + "1",
      lines: [{ id: "11", date, revision }],
    }).expect(409);
  }
  for (const revision of [1, 2])
    assert.throws(
      () =>
        checkOffer(d, shop, deleted, {
          action: "protect",
          date,
          revision,
          capacity: true,
          channels: true,
        }),
      /draft_conflict/,
    );
  const recreated = await post({
    action: "saveDraft",
    id: "11",
    date,
    name,
    revision: 2,
  }).expect(200);
  assert.equal(recreated.body.draft.revision, 3);
  await post(remove).expect(409);
  assert.equal(catalog()[0].draft.revision, 3);
  assert.equal(catalog()[0].deletedRevision, undefined);
  d.run("delete from stores where shop=?", shop);
  assert.equal(
    d.one("select count(*) n from draft_events where shop=?", shop).n,
    0,
  );
  assert.equal(catalog(other)[0].draft.name, "Other");
});

test("PS-04-11 deletion rejects active, previously published, protected, scheduled and unresolved lines", async (t) => {
  const { d, post, catalog } = setup(t);
  for (const [table, mutation] of [
    ["protections", "insert into protections values(?,'11')"],
    [
      "pending_plans",
      "insert into pending_plans values(?,'11','abc','2099-01-01',1)",
    ],
    ["lifecycle", "insert into lifecycle values(?,'11','paused',1)"],
    [
      "offer_changes",
      "insert into offer_changes values(?,'11',1,'publish','verified',1,'15')",
    ],
    [
      "launches",
      "insert into launches values(?,'11','key',1,1,'UTC','2099-02-15',1,'proof','editor','queued',null,null)",
    ],
  ]) {
    d.run(mutation, shop);
    assert.ok(!catalog()[0].canDeleteDraft, table);
    await post(remove).expect(409);
    d.run("delete from " + table + " where shop=?", shop);
  }
  d.run("update items set plan='15' where shop=? and id='11'", shop);
  await post(remove).expect(409);
  await post(copy).expect(409);
  assert.deepEqual(d.all("select * from draft_events where shop=?", shop), []);
});

test("PS-04-18 duplicate copies paused terms only, checks the whole target and rejects replays", async (t) => {
  const { d, post, catalog } = setup(t);
  d.run("insert into lifecycle values(?,'11','paused',1)", shop);
  d.run(
    "update draft_history set fingerprint='expired' where shop=? and id='11'",
    shop,
  );
  for (const targets of [["12", "11"], ["13", "999"], ["11"], ["12", "12"]])
    assert.ok([409, 422].includes((await post({ ...copy, targets })).status));
  await post({ ...copy, revision: 2 }).expect(409);
  d.run("update items set stock=1 where shop=? and id='14'", shop);
  await post(copy).expect(409);
  d.run("update items set stock=0 where shop=? and id='14'", shop);
  assert.equal(catalog().filter((v) => v.draft).length, 1);
  const r = await post(copy).expect(200);
  assert.deepEqual(
    r.body.savedDrafts.map(({ saved, ...rest }) => rest),
    copy.targets.map((id) => ({ id, name, date, revision: 1 })),
  );
  const event = d.one(
    "select * from draft_events where shop=? and id='12'",
    shop,
  );
  assert.equal(event.kind, "draft_duplicated");
  assert.equal(event.source, "11");
  assert.notEqual(event.actor, "1");
  assert.notEqual(
    d.one(
      "select fingerprint from draft_history where shop=? and id='12'",
      shop,
    ).fingerprint,
    "expired",
  );
  for (const target of catalog().slice(1, 3)) {
    assert.equal(target.plan, null);
    assert.equal(target.planonly, 0);
    assert.equal(target.placement, null);
  }
  await post(copy).expect(409);
  await post({ ...copy, targets: ["14", "12"] }).expect(409);
  assert.equal(catalog()[3].draft, null);
  assert.equal(catalog(other)[1].draft, null);
  assert.ok(
    operations(d, shop).recent.some((v) => v.kind === "draft_duplicated"),
  );
  d.run(
    "update draft_history set date='2001-01-01' where shop=? and id='11'",
    shop,
  );
  await post({ ...copy, targets: ["14"] }).expect(422);
});

test("PS-04-11/18 permissions, strict payload, shop boundary and opt-in apply to draft operations", async (t) => {
  const { app, d, post, staff } = setup(t);
  for (const body of [remove, copy]) {
    await request(app).post("/admin").send(body).expect(401);
    await post({ ...body, resource: product }, "/admin/plans").expect(400);
    await post({ ...body, shop: other }).expect(400);
    await post({ ...body, date }).expect(400);
    await post({ ...body, plan: "1" }).expect(400);
  }
  staff.associated_user_scope =
    "read_products,read_purchase_options,read_inventory";
  for (const body of [remove, copy]) await post(body).expect(403);
  assert.equal(d.one("select count(*) n from draft_events").n, 0);
});
test("PS-04-18 duplicate is gated while deletion stays local", async (t) => {
  const { post } = setup(t, { CAMPAIGN_TOOLS: "0" });
  await post(copy).expect(404);
  await post(remove).expect(200);
});
test("PS-04-11/18 no management before required agreement", async (t) => {
  const { post } = setup(t, { NODE_ENV: "staging", ACCEPTANCE_MODE: "test" });
  for (const body of [remove, copy]) await post(body).expect(403);
});

async function editor(t, flags = {}) {
  const h = setup(t);
  const { app, d, catalog } = h;
  const page = await request(app).get("/").query({ shop }).expect(200);
  const w = new JSDOM(page.text, { runScripts: "outside-only" }).window;
  t.after(() => w.close());
  const actions = [];
  w.shopify = { idToken: async () => "fixture" };
  w.fetch = async (path, init) => {
    const body = JSON.parse(init.body);
    if (body.action === "load" || body.action === "sync") {
      return Response.json({
        shop,
        items: catalog(),
        canEdit: true,
        campaignTools: true,
        billing: { allowed: true, mode: "QA" },
        catalogHealth: d.one("select * from catalog_health where shop=?", shop),
        ...flags,
      });
    }
    actions.push(body);
    if (h.respond) return h.respond(body);
    const result = await request(app).post(path).set(init.headers).send(body);
    return Response.json(result.body, { status: result.status });
  };
  for (const script of w.document.querySelectorAll("script:not([src])"))
    await w.eval(script.textContent);
  const byId = (id) =>
    w.document.querySelector('article[data-variant="' + id + '"] .campaign');
  const byText = (box, text) =>
    [...box.querySelectorAll("button")].find(
      (node) => node.textContent === text,
    );
  const open = (id = "11") => {
    const box = byId(id);
    box.open = true;
    box.ontoggle();
    return box;
  };
  const enter = (node, text) => {
    node.value = text;
    node.dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  return Object.assign(h, { w, open, enter, byId, byText, actions });
}

test("PS-04-11/18 dashboard selects new variants, shows names as text, preserves unrelated edits and confirms deletion", async (t) => {
  const h = await editor(t);
  const { byText, byId, open, actions, catalog, enter } = h;
  const dirty = byId("14").querySelector(".editor input[type=text]");
  enter(dirty, "Unfinished campaign");
  const box = open();
  byText(box, "Duplicate draft").click();
  const form = box.querySelector(".draftActions fieldset");
  assert.ok(form);
  assert.match(form.textContent, /Winter <launch>/);
  assert.equal(form.querySelector("launch"), null);
  const search = form.querySelector("[type=search]");
  enter(search, "SKU-13");
  assert.equal(form.querySelectorAll("[type=checkbox]").length, 1);
  enter(search, "");
  assert.equal(form.querySelectorAll("[type=checkbox]").length, 2);
  for (const node of form.querySelectorAll("[type=checkbox]")) node.click();
  assert.equal(actions.length, 0);
  await byText(form, "Save 2 copies").onclick();
  assert.deepEqual(actions, [copy]);
  assert.equal(catalog()[1].draft.name, name);
  assert.equal(dirty.value, "Unfinished campaign");
  assert.equal(
    byId("12").querySelector(".editor input[type=date]").value,
    date,
  );
  assert.match(box.textContent, /2 drafts copied/);
  byText(box, "Delete draft").click();
  assert.equal(actions.length, 1);
  byText(box, "Cancel").click();
  assert.ok(!byText(box, "Confirm deletion"));
  byText(box, "Delete draft").click();
  await byText(box, "Confirm deletion").onclick();
  assert.deepEqual(actions, [copy, remove]);
  assert.equal(catalog()[0].draft, null);
  assert.match(box.textContent, /Draft deleted/);
  assert.equal(box.querySelector(".editor input[type=date]").value, "");
  assert.equal(box.querySelector(".draftActions").hidden, true);
  enter(box.querySelector(".editor input[type=date]"), date);
  await byText(box, "Save draft").onclick();
  assert.equal(actions[2].revision, 2);
  assert.equal(catalog()[0].draft.revision, 3);
  assert.equal(dirty.value, "Unfinished campaign");
});

test("PS-04-17 deleted in a second tab retains local edits until explicit comparison", async (t) => {
  const { post, open, w, enter, byText, catalog } = await editor(t);
  const box = open();
  enter(box.querySelector(".editor input[type=text]"), "Keep local");
  assert.equal(byText(box, "Delete draft").disabled, true);
  await post(remove).expect(200);
  await w.document.getElementById("sync").onclick();
  const after = open();
  assert.equal(
    after.querySelector(".editor input[type=text]").value,
    "Keep local",
  );
  assert.match(after.textContent, /saved draft was deleted/);
  assert.equal(byText(after, "Save draft").disabled, true);
  byText(after, "Keep my edits for the next revision").click();
  await byText(after, "Save draft").onclick();
  assert.equal(catalog()[0].draft.name, "Keep local");
});

test("PS-04-18 incomplete response shows uncertainty, never changes a subset or retries", async (t) => {
  const h = await editor(t);
  const box = h.open();
  h.respond = () =>
    Response.json({
      savedDrafts: [{ id: "12", date, name, saved: Date.now(), revision: 1 }],
    });
  h.byText(box, "Duplicate draft").click();
  box.querySelector(".copyChoices input[value='12']").click();
  box.querySelector(".copyChoices input[value='13']").click();
  const confirm = h.byText(box, "Save 2 copies");
  await Promise.all([confirm.onclick(), confirm.onclick()]);
  assert.equal(h.actions.length, 1);
  assert.match(box.textContent, /Could not confirm/);
  assert.equal(h.byText(box, "Duplicate draft").disabled, true);
  for (const id of ["12", "13"])
    assert.equal(
      h.byId(id).querySelector(".editor input[type=date]").value,
      "",
    );
});

// History is local, shop-scoped and editor-only. A restore never alters a
// historical row and never reuses the earlier variant's price or fingerprint.
const history = { action: "draftHistory", id: "11", revision: 2 };
const restore = (row, revision = 2) => ({
  action: "restoreDraft",
  id: "11",
  revision,
  from: row.revision,
  proof: row.proof,
  confirmed: true,
});
test("PS-04-11/17 read history of a deleted local draft and restore an immutable new revision without any Shopify writes", async (t) => {
  const { post, d, catalog } = setup(t);
  await post(remove).expect(200);
  d.run("update catalog_meta set price='22.50' where shop=? and id='11'", shop);
  const saved = d.all(
    "select * from draft_history where shop=? order by revision",
    shop,
  );
  const { body } = await post(history).expect(200);
  assert.equal(body.rows.length, 2);
  assert.equal(body.rows[0].kind, "draft_deleted");
  assert.equal(body.rows[0].proof, undefined);
  assert.equal(body.rows[1].name, name);
  assert.equal(body.price, "22.50");
  assert.doesNotMatch(
    JSON.stringify(body),
    /fingerprint|actor|generation|Other|proofKey/,
  );
  assert.deepEqual(
    d.all("select * from draft_history where shop=? order by revision", shop),
    saved,
  );
  const command = restore(body.rows[1]);
  await post({ ...command, confirmed: false }).expect(400);
  await post({ ...command, name: "override" }).expect(400);
  await post({ ...command, from: 2 }).expect(409);
  const result = await post(command).expect(200);
  assert.equal(result.body.draft.revision, 3);
  assert.equal(result.body.draft.name, name);
  assert.equal(result.body.draft.date, date);
  assert.equal(catalog()[0].draft.revision, 3);
  assert.equal(catalog(other)[0].draft.name, "Other");
  const all = d.all(
    "select * from draft_history where shop=? order by revision",
    shop,
  );
  assert.deepEqual(all.slice(0, 2), saved);
  assert.notEqual(all[0].fingerprint, all[2].fingerprint);
  assert.deepEqual(d.all("select * from offer_changes"), []);
  assert.deepEqual(d.all("select * from plans"), []);
  assert.ok(
    operations(d, shop).recent.some((x) => x.kind === "draft_restored"),
  );
  const again = await post({ ...history, revision: 3 }).expect(200);
  assert.equal(again.body.rows[0].kind, "draft_restored");
  assert.equal(again.body.rows[0].from, 1);
  assert.equal(again.body.rows[2].proof, undefined);
  await post(command).expect(409);
  await post(history).expect(409);
});
test("PS-04-17 history review expires and cannot move to another editor or installation", async (t) => {
  const { d, post, catalog } = setup(t);
  await post(remove).expect(200);
  const key = Buffer.alloc(32, 2).toString("base64");
  const command = restore((await post(history).expect(200)).body.rows[1]);
  const submit = (actor) => draftHistory(d, shop, actor, key, command);
  assert.throws(() => submit("2"), /preview_changed/);
  const generation = d.one(
    "select generation from installations where shop=?",
    shop,
  ).generation;
  d.run("update installations set generation='replaced' where shop=?", shop);
  assert.throws(() => submit("1"), /preview_changed/);
  d.run("update installations set generation=? where shop=?", generation, shop);
  const expires = Number(command.proof.split(".")[0]);
  t.mock.method(Date, "now", () => expires);
  assert.throws(() => submit("1"), /preview_changed/);
  assert.equal(catalog()[0].draft, null);
});
test("PS-04-11/17 history checks editor permissions, flags, agreement, product scope and tenant", async (t) => {
  const { post, staff } = setup(t);
  await post(remove).expect(200);
  const command = restore((await post(history).expect(200)).body.rows[1]);
  for (const body of [history, command]) {
    await post({ ...body, resource: product }, "/admin/plans").expect(400);
    await post({ ...body, shop: other }).expect(400);
  }
  staff.associated_user_scope =
    "read_inventory,read_products,read_purchase_options";
  for (const body of [history, command]) await post(body).expect(403);
});
test("PS-04-11 campaign tools disabled suppresses history and restore", async (t) => {
  const { post } = setup(t, { CAMPAIGN_TOOLS: "0" });
  await post(history).expect(404);
  await post({ action: "restoreDraft", id: "11" }).expect(404);
});
test("PS-04-11 no staff history before required consent", async (t) => {
  const { post } = setup(t, { NODE_ENV: "staging", ACCEPTANCE_MODE: "test" });
  await post(history).expect(403);
  await post({ action: "restoreDraft", id: "11" }).expect(403);
});
test("PS-04-17 history proof rejects a changed catalog, expired date, new revision and prior activation", async (t) => {
  const { post, d, catalog } = setup(t);
  await post(remove).expect(200);
  const get = async () =>
    restore((await post(history).expect(200)).body.rows[1]);
  const beforePrice = await get();
  d.run("update catalog_meta set price='20.95' where shop=? and id='11'", shop);
  await post(beforePrice).expect(409);
  const beforeStock = await get();
  d.run("update items set stock=1 where shop=? and id='11'", shop);
  await post(beforeStock).expect(409);
  d.run("update items set stock=0 where shop=? and id='11'", shop);
  const beforeActivation = await get();
  d.run("insert into lifecycle values(?,'11','paused',100)", shop);
  await post(beforeActivation).expect(409);
  await post(history).expect(409);
  d.run("delete from lifecycle where shop=?", shop);
  d.run(
    "update draft_history set date='2001-01-01' where shop=? and revision=1",
    shop,
  );
  const page = (await post(history).expect(200)).body;
  assert.equal(page.rows[1].proof, undefined);
  await post(beforeActivation).expect(409);
  assert.equal(catalog()[0].draft, null);
});
test("PS-04-17 older revisions use bounded pages and stale proof cannot replace a newer draft", async (t) => {
  const { post, d, catalog } = setup(t);
  const item = catalog()[0];
  for (let i = 1; i < 14; i++)
    saveDraft(d, shop, item, { name: "Winter " + i, date, revision: i });
  const query = { ...history, revision: 14 };
  const page = (await post(query).expect(200)).body;
  assert.equal(page.rows.length, 10);
  const older = (await post({ ...query, before: page.before }).expect(200))
    .body;
  assert.equal(older.rows.length, 4);
  assert.deepEqual(
    [...page.rows, ...older.rows].map((r) => r.revision),
    Array.from({ length: 14 }, (_, i) => 14 - i),
  );
  assert.equal(older.before, null);
  saveDraft(d, shop, item, { name: "Advance", date, revision: 14 });
  await post(restore(older.rows[3], 14)).expect(409);
  assert.equal(catalog()[0].draft.name, "Advance");
});
test("PS-04-11 dashboard compares deleted terms, confirms a new revision and resets previous checkout choices", async (t) => {
  const { open, byText, catalog, actions } = await editor(t);
  const box = open();
  byText(box, "Delete draft").click();
  await byText(box, "Confirm deletion").onclick();
  const view = byText(box, "Draft history");
  assert.equal(view.hidden, false);
  await view.onclick();
  const panel = box.querySelector(".draftHistory");
  assert.match(panel.textContent, /Draft deleted/);
  assert.equal(panel.querySelector("launch"), null);
  byText(panel, "Compare revision 1").click();
  assert.match(panel.textContent, /No saved draft/);
  assert.match(panel.textContent, /19.95 CAD/);
  assert.match(panel.textContent, /Winter <launch>/);
  assert.equal(actions.length, 2);
  byText(panel, "Cancel").click();
  assert.ok(!byText(panel, "Restore as revision 3"));
  byText(panel, "Compare revision 1").click();
  const restoreButton = byText(panel, "Restore as revision 3");
  await Promise.all([restoreButton.onclick(), restoreButton.onclick()]);
  assert.deepEqual(
    actions.map((x) => x.action),
    ["deleteDraft", "draftHistory", "restoreDraft"],
  );
  assert.equal(catalog()[0].draft.revision, 3);
  assert.equal(box.querySelector(".editor input[type=text]").value, name);
  assert.equal(box.querySelector(".editor input[type=date]").value, date);
  assert.match(box.textContent, /Saved revision 3 from revision 1/);
  assert.ok(
    [...box.querySelectorAll("input[type=checkbox]")].every((x) => !x.checked),
  );
});
test("PS-04-11 preview permits comparison but prevents overwriting unsaved edits and rejects ambiguous restores", async (t) => {
  const h = await editor(t);
  const { open, enter, byText, actions } = h;
  const box = open();
  const nameInput = box.querySelector(".editor input[type=text]");
  enter(nameInput, "Next");
  await byText(box, "Save draft").onclick();
  enter(nameInput, "Unfinished");
  await byText(box, "Draft history").onclick();
  byText(box, "Compare revision 1").click();
  assert.equal(byText(box, "Restore as revision 3").disabled, true);
  assert.equal(nameInput.value, "Unfinished");
  byText(box, "Discard local changes").click();
  h.respond = () =>
    Response.json({
      id: "11",
      from: 1,
      draft: { revision: 3, name: "Incorrect" },
    });
  await byText(box, "Restore as revision 3").onclick();
  assert.equal(nameInput.value, "Next");
  assert.match(box.textContent, /Could not confirm/);
  assert.equal(byText(box, "Save draft").disabled, true);
  assert.equal(actions.filter((x) => x.action === "restoreDraft").length, 1);
});
test("PS-04-11 existing history survives the first and repeated draft-event migration", (t) => {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE stores(shop TEXT PRIMARY KEY);
    CREATE TABLE items(shop TEXT,id TEXT,product_gid TEXT,plan TEXT,eta TEXT,PRIMARY KEY(shop,id));
    CREATE TABLE draft_history(shop TEXT,id TEXT,revision INTEGER,name TEXT,date TEXT,saved INTEGER,fingerprint TEXT,PRIMARY KEY(shop,id,revision));
    INSERT INTO stores VALUES('shop');
    INSERT INTO items VALUES('shop','11','product',NULL,NULL);
    INSERT INTO draft_history VALUES('shop','11',1,'Earlier','2099-01-01',100,'previous');`);
  migrateCampaigns(db);
  db.exec(`INSERT INTO draft_history VALUES('shop','11',2,'Earlier','2099-01-01',200,'updated');
    INSERT INTO draft_events VALUES('shop','11',2,'draft_restored','actor','11',1);`);
  migrateCampaigns(db);
  assert.equal(
    db.prepare("SELECT fingerprint FROM draft_history WHERE revision=1").get()
      .fingerprint,
    "previous",
  );
  assert.equal(db.prepare("SELECT count(*) n FROM draft_events").get().n, 1);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});
test("PS-04-11 legacy local event constraints permit a restore without losing old audit rows", async (t) => {
  const { post, d } = setup(t);
  d.run("ALTER TABLE draft_events RENAME TO empty_new_events");
  d.run(`CREATE TABLE draft_events(
     shop TEXT,id TEXT,revision INTEGER,kind TEXT CHECK(kind IN ('draft_deleted','draft_duplicated')),
     actor TEXT,source TEXT,source_revision INTEGER,PRIMARY KEY(shop,id,revision))`);
  await post(remove).expect(200);
  const row = (await post(history).expect(200)).body.rows[1];
  await post(restore(row)).expect(200);
  const rows = (await post({ ...history, revision: 3 }).expect(200)).body.rows;
  assert.deepEqual(
    rows.map((r) => r.kind),
    ["draft_restored", "draft_deleted", "draft"],
  );
  assert.equal(rows[0].from, 1);
  assert.ok(
    operations(d, shop).recent.some((r) => r.kind === "draft_restored"),
  );
});
