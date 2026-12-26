// Direct application of a confirmed kit: the offer draft and the app-owned
// storefront wording. Shopify is a fake that records every request. The model
// is never called here: kits are stored as the draft flow would store them.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import { createAssist } from "./index.js";
import { KEY, NAMESPACE, wordingChanges, wordingFrom } from "./apply.js";
import { LIMITS, kit as kitSchema, wording } from "./schema.js";

const shop = "demo.myshopify.com";
const other = "other.myshopify.com";
const day = 86400000;
const loaded = (await loadFeatures(new URL("..", import.meta.url))).find(
  ({ name }) => name === "assist",
);
const future = (days = 40) =>
  new Date(Date.now() + days * day).toISOString().slice(0, 10);
const mail = (subject) => ({ subject, intro: "", closing: "" });
const entry = (locale, notes = {}) => ({
  locale,
  preorderNote: "",
  alertNote: "",
  signupNote: "",
  restock: mail("Back in stock"),
  delay: mail("A short delay"),
  ...notes,
});
const kit = (overrides = {}) => ({
  offer: { name: "Jacket preorder", shipDate: future() },
  settings: {
    cartReminder: "both",
    acknowledge: true,
    choice: false,
    messageStyle: "accent",
  },
  buttons: { buyLabel: "Reserve now", notifyLabel: "" },
  copy: [
    entry("en", { preorderNote: "Reserve yours today." }),
    entry("fr", { preorderNote: "Réservez la vôtre.", alertNote: "Bientôt." }),
  ],
  summary: "",
  ...overrides,
});

function fixture(t, { flag = "1" } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_ASSIST: flag,
  };
  const api = {
    session: {
      decodeSessionToken: async (token) => ({
        sub: token === "owner" ? "1" : "2",
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async ({ sessionToken }) => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online",
          onlineAccessInfo: {
            associated_user: {
              id: sessionToken === "owner" ? "1" : "2",
              email: "owner@example.test",
              account_owner: sessionToken === "owner",
              email_verified: true,
            },
            associated_user_scope:
              sessionToken === "viewer"
                ? "read_inventory,read_products,read_purchase_options"
                : "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest }) => ({
        valid: rawRequest.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  // The fake store: one app-data metafield, and switches for each failure.
  const remote = {
    value: null,
    sets: [],
    reads: 0,
    refuse: false, // metafieldsSet answers with a user error
    lose: false, // the mutation's answer is lost
    land: true, // whether a lost mutation was nevertheless stored
    down: false, // nothing answers
    reformat: false, // Shopify stores the JSON with other spacing and order
  };
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  globalThis.fetch = async (url, init) => {
    assert.match(
      String(url),
      /^https:\/\/demo\.myshopify\.com\/admin\/api\/[^/]+\/graphql\.json$/,
    );
    // Always the app's own offline token, never a staff token.
    assert.equal(init.headers["X-Shopify-Access-Token"], "offline");
    if (remote.down) throw Error("down");
    const { query, variables } = JSON.parse(init.body);
    if (query.includes("AssistWordingSet")) {
      remote.sets.push(variables.metafields);
      if (remote.refuse)
        return Response.json({
          data: {
            metafieldsSet: {
              metafields: [],
              userErrors: [{ field: ["metafields"], message: "no" }],
            },
          },
        });
      const stored = variables.metafields[0].value;
      if (!remote.lose || remote.land)
        remote.value = remote.reformat
          ? JSON.stringify(
              Object.fromEntries(Object.entries(JSON.parse(stored)).reverse()),
              null,
              2,
            )
          : stored;
      if (remote.lose) throw Error("lost");
      return Response.json({
        data: { metafieldsSet: { metafields: [{ id: "m" }], userErrors: [] } },
      });
    }
    if (query.includes("AssistWording")) {
      remote.reads++;
      return Response.json({
        data: {
          currentAppInstallation: {
            id: "gid://shopify/AppInstallation/7",
            metafield: remote.value === null ? null : { value: remote.value },
          },
        },
      });
    }
    throw Error("Unexpected Shopify request");
  };
  const lines = [];
  for (const level of ["error", "info", "warn", "log"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
  const feature = createAssist({
    transport: async () => {
      throw Error("The model must not be called");
    },
  });
  const { app, d, work } = build(env, () => api, {
    features: [{ ...loaded, feature }],
  });
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  for (const name of [shop, other])
    d.run(
      "insert into stores(shop,token) values(?,?)",
      name,
      v.seal(name, {
        accessToken: "offline",
        refreshToken: "refresh",
        expires: Date.now() + 3600000,
      }),
    );
  const admin = (body, token = "owner") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  // A kit as the draft flow stores it.
  const store = (value = kit(), state = "confirmed", target = shop) => {
    const id = randomUUID();
    d.run(
      `insert into assist_drafts(shop,id,request,state,kit,created,updated)
       values(?,?,?,?,?,?,?)`,
      target,
      id,
      randomUUID(),
      state,
      v.seal(target, { kit: value, warnings: [] }),
      Date.now(),
      Date.now(),
    );
    return { id, revision: 1 };
  };
  const item = (id, stock = 0) => {
    d.run(
      "insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group,product_gid) values(?,?,?,?,?,'DENY',0,1,0,?)",
      shop,
      id,
      "Jacket " + id,
      "https://example.test/" + id,
      stock,
      "gid://shopify/Product/9" + id,
    );
    d.run(
      "insert into catalog_meta(shop,id,sku,price,currency,template,handle) values(?,?,?,'19.95','CAD','product',?)",
      shop,
      id,
      "SKU-" + id,
      "jacket-" + id,
    );
  };
  const drafts = (id) =>
    d
      .all(
        "select revision,name,date from draft_history where shop=? and id=? order by revision",
        shop,
        id,
      )
      .map((row) => ({ ...row }));
  const ok = async (body, token) => (await admin(body, token).expect(200)).body;
  // The feature's part of the dashboard load, for staff who may edit.
  const view = () =>
    feature.load({
      d,
      v,
      shop,
      env,
      now: Date.now(),
      staff: { canEdit: true },
    });
  return {
    app,
    d,
    v,
    work,
    env,
    admin,
    ok,
    store,
    item,
    drafts,
    view,
    remote,
    lines,
    feature,
  };
}

test("an offer draft is applied only from confirmed wording, after a comparison, and can be undone", async (t) => {
  const { ok, store, item, drafts, d, remote, view } = fixture(t);
  item("11");
  const draft = store(kit(), "draft");
  const offer = { target: "offer", ...draft, item: "11" };

  // Unconfirmed wording is never applied, and neither is another revision.
  for (const action of ["assistPreview", "assistApply"])
    assert.deepEqual(
      await ok({
        action,
        ...offer,
        ...(action === "assistApply" ? { base: 0 } : {}),
      }),
      { ok: false, reason: "unconfirmed" },
    );
  const confirmed = await ok({ action: "assistConfirm", ...draft });
  assert.equal(confirmed.draft.state, "confirmed");
  assert.deepEqual(
    await ok({ action: "assistApply", ...offer, revision: 2, base: 0 }),
    { ok: false, reason: "conflict" },
  );
  assert.deepEqual(drafts("11"), []);

  // The comparison is read-only.
  const date = kit().offer.shipDate;
  assert.deepEqual(await ok({ action: "assistPreview", ...offer }), {
    ok: true,
    target: "offer",
    item: "11",
    base: 0,
    canUndo: false,
    changes: [
      { key: "name", before: "", after: "Jacket preorder" },
      { key: "date", before: "", after: date },
    ],
  });
  assert.deepEqual(drafts("11"), []);
  assert.deepEqual(
    await ok({ action: "assistPreview", ...offer, item: "404" }),
    { ok: false, reason: "gone" },
  );

  // Applied against the state that was compared, through saveDraft.
  assert.deepEqual(await ok({ action: "assistApply", ...offer, base: 3 }), {
    ok: false,
    reason: "conflict",
  });
  const applied = await ok({ action: "assistApply", ...offer, base: 0 });
  assert.equal(applied.ok, true);
  assert.equal(applied.draft.revision, 1);
  assert.deepEqual(drafts("11"), [
    { revision: 1, name: "Jacket preorder", date },
  ]);
  // Repeating the same click does not write twice.
  assert.deepEqual(await ok({ action: "assistApply", ...offer, base: 0 }), {
    ok: false,
    reason: "conflict",
  });
  assert.equal(drafts("11").length, 1);
  // A draft is local: no purchase option and no Shopify request at all.
  assert.equal(d.one("select count(*) n from pending_plans").n, 0);
  assert.equal(remote.reads + remote.sets.length, 0);
  assert.deepEqual(view().applied, ["11"]);

  // Undo with no earlier draft removes the one this created (a tombstone).
  assert.deepEqual(
    await ok({ action: "assistUndo", target: "offer", item: "11" }),
    {
      ok: true,
      target: "offer",
      id: "11",
      deletedRevision: 2,
      canUndo: false,
    },
  );
  assert.deepEqual(drafts("11").at(-1), { revision: 2, name: "", date: "" });
  assert.deepEqual(
    await ok({ action: "assistUndo", target: "offer", item: "11" }),
    { ok: false, reason: "nothing" },
  );
});

test("undoing an applied offer restores the earlier draft, unless it was edited since", async (t) => {
  const { ok, admin, store, item, drafts, view } = fixture(t);
  item("11");
  const earlier = future(90);
  await admin({
    action: "saveDraft",
    id: "11",
    date: earlier,
    revision: 0,
    name: "Spring drop",
  }).expect(200);
  const offer = { target: "offer", ...store(), item: "11" };
  const date = kit().offer.shipDate;
  const compared = await ok({ action: "assistPreview", ...offer });
  assert.deepEqual(compared.changes, [
    { key: "name", before: "Spring drop", after: "Jacket preorder" },
    { key: "date", before: earlier, after: date },
  ]);
  assert.equal(compared.base, 1);
  assert.equal(
    (await ok({ action: "assistApply", ...offer, base: 1 })).ok,
    true,
  );
  assert.equal((await ok({ action: "assistPreview", ...offer })).canUndo, true);
  assert.equal(
    (await ok({ action: "assistUndo", target: "offer", item: "11" })).ok,
    true,
  );
  assert.deepEqual(drafts("11"), [
    { revision: 1, name: "Spring drop", date: earlier },
    { revision: 2, name: "Jacket preorder", date },
    { revision: 3, name: "Spring drop", date: earlier },
  ]);

  // Apply again, then the merchant edits the draft: the undo leaves it.
  assert.equal(
    (await ok({ action: "assistApply", ...offer, base: 3 })).ok,
    true,
  );
  await admin({
    action: "saveDraft",
    id: "11",
    date,
    revision: 4,
    name: "Edited by hand",
  }).expect(200);
  assert.deepEqual(
    await ok({ action: "assistUndo", target: "offer", item: "11" }),
    { ok: false, reason: "changed" },
  );
  assert.equal(drafts("11").at(-1).name, "Edited by hand");
  assert.deepEqual(view().applied, []);

  // The built-in rules still decide: a kit without a date is not applied.
  const dateless = store(kit({ offer: { name: "No date", shipDate: null } }));
  assert.deepEqual(
    await ok({
      action: "assistApply",
      target: "offer",
      ...dateless,
      item: "11",
      base: 5,
    }),
    { ok: false, reason: "no_date" },
  );
  assert.equal(drafts("11").length, 5);
});

test("storefront wording is written once to the app's own metafield, confirmed by reading, and can be undone", async (t) => {
  const { ok, store, remote, d, view } = fixture(t);
  const draft = store();
  const storefront = { target: "storefront", ...draft };
  const compared = await ok({ action: "assistPreview", ...storefront });
  assert.deepEqual(compared, {
    ok: true,
    target: "storefront",
    expect: 0,
    pending: false,
    canUndo: false,
    changes: [
      { group: "labels", key: "buy", before: "", after: "Reserve now" },
      {
        group: "en",
        key: "preorderNote",
        before: "",
        after: "Reserve yours today.",
      },
      {
        group: "fr",
        key: "preorderNote",
        before: "",
        after: "Réservez la vôtre.",
      },
      { group: "fr", key: "alertNote", before: "", after: "Bientôt." },
    ],
  });
  // Comparing touches nothing.
  assert.equal(remote.reads + remote.sets.length, 0);
  assert.equal(d.one("select count(*) n from assist_wording").n, 0);

  assert.deepEqual(
    await ok({ action: "assistApply", ...storefront, expect: 4 }),
    { ok: false, reason: "conflict" },
  );
  assert.equal(remote.sets.length, 0);

  const applied = await ok({ action: "assistApply", ...storefront, expect: 0 });
  const expected = {
    v: 1,
    labels: { buy: "Reserve now" },
    en: { preorderNote: "Reserve yours today." },
    fr: { preorderNote: "Réservez la vôtre.", alertNote: "Bientôt." },
  };
  assert.deepEqual(applied, {
    ok: true,
    wording: { version: 1, live: expected, pending: false, canUndo: true },
  });
  // Exactly one mutation, on the app installation, as one JSON value.
  assert.equal(remote.sets.length, 1);
  assert.deepEqual(
    remote.sets[0].map(({ value, ...rest }) => rest),
    [
      {
        ownerId: "gid://shopify/AppInstallation/7",
        namespace: NAMESPACE,
        key: KEY,
        type: "json",
      },
    ],
  );
  assert.deepEqual(JSON.parse(remote.sets[0][0].value), expected);
  assert.deepEqual(wording.parse(JSON.parse(remote.value)), expected);
  assert.deepEqual(view().wording, applied.wording);
  // Applying the same wording again shows no change.
  assert.deepEqual(
    (await ok({ action: "assistPreview", ...storefront })).changes,
    [],
  );

  // A second kit replaces it, and the comparison shows fields going back
  // to the theme setting.
  const second = store(
    kit({
      buttons: { buyLabel: "", notifyLabel: "Tell me" },
      copy: [entry("en", { preorderNote: "Ships in spring." })],
    }),
  );
  const next = { target: "storefront", ...second };
  assert.deepEqual((await ok({ action: "assistPreview", ...next })).changes, [
    { group: "labels", key: "buy", before: "Reserve now", after: "" },
    { group: "labels", key: "notify", before: "", after: "Tell me" },
    {
      group: "en",
      key: "preorderNote",
      before: "Reserve yours today.",
      after: "Ships in spring.",
    },
    {
      group: "fr",
      key: "preorderNote",
      before: "Réservez la vôtre.",
      after: "",
    },
    { group: "fr", key: "alertNote", before: "Bientôt.", after: "" },
  ]);
  // The first comparison is stale now.
  assert.equal(
    (await ok({ action: "assistApply", ...next, expect: 1 })).ok,
    true,
  );
  assert.deepEqual(
    await ok({ action: "assistApply", ...storefront, expect: 1 }),
    { ok: false, reason: "conflict" },
  );
  assert.equal(remote.sets.length, 2);

  // Undo puts the previous wording back, once.
  assert.deepEqual(
    await ok({ action: "assistUndo", target: "storefront", expect: 1 }),
    { ok: false, reason: "conflict" },
  );
  const undone = await ok({
    action: "assistUndo",
    target: "storefront",
    expect: 2,
  });
  assert.deepEqual(undone.wording, {
    version: 3,
    live: expected,
    pending: false,
    canUndo: false,
  });
  assert.deepEqual(JSON.parse(remote.value), expected);
  assert.deepEqual(
    await ok({ action: "assistUndo", target: "storefront", expect: 3 }),
    { ok: false, reason: "nothing" },
  );
  assert.equal(remote.sets.length, 3);
});

test("undoing the first storefront wording returns every field to the theme setting", async (t) => {
  const { ok, store, remote } = fixture(t);
  remote.reformat = true; // other spacing and key order still confirm
  const storefront = { target: "storefront", ...store() };
  assert.equal(
    (await ok({ action: "assistApply", ...storefront, expect: 0 })).ok,
    true,
  );
  const undone = await ok({
    action: "assistUndo",
    target: "storefront",
    expect: 1,
  });
  assert.deepEqual(undone.wording.live, { v: 1 });
  assert.deepEqual(JSON.parse(remote.value), { v: 1 });
});

test("a refused, lost or unanswered storefront write is never repeated and never shown as live", async (t) => {
  const { ok, store, remote, d, feature, lines, view } = fixture(t);
  const storefront = { target: "storefront", ...store() };
  const live = async () => view().wording;

  // Shopify unreachable before anything is sent: nothing is pending.
  remote.down = true;
  assert.deepEqual(
    await ok({ action: "assistApply", ...storefront, expect: 0 }),
    { ok: false, reason: "shopify" },
  );
  assert.equal((await live()).pending, false);
  remote.down = false;

  // A user error is a definite refusal.
  remote.refuse = true;
  const refused = await ok({ action: "assistApply", ...storefront, expect: 0 });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "refused");
  assert.deepEqual(await live(), {
    version: 0,
    live: { v: 1 },
    pending: false,
    canUndo: false,
  });
  remote.refuse = false;
  assert.equal(remote.sets.length, 1);

  // The answer is lost but the write landed: the read confirms it.
  remote.lose = true;
  assert.equal(
    (await ok({ action: "assistApply", ...storefront, expect: 0 })).ok,
    true,
  );
  assert.equal((await live()).version, 1);
  assert.equal(remote.sets.length, 2);

  // The answer is lost and nothing is there yet: pending, and not repeated.
  const second = {
    target: "storefront",
    ...store(kit({ buttons: { buyLabel: "Later", notifyLabel: "" } })),
  };
  remote.land = false;
  assert.deepEqual(await ok({ action: "assistApply", ...second, expect: 1 }), {
    ok: false,
    reason: "pending",
  });
  assert.equal(remote.sets.length, 3);
  remote.lose = false;
  for (const body of [
    { action: "assistApply", ...second, expect: 1 },
    { action: "assistUndo", target: "storefront", expect: 1 },
  ])
    assert.deepEqual(await ok(body), { ok: false, reason: "pending" });
  assert.equal(remote.sets.length, 3);
  assert.equal((await live()).pending, true);
  assert.equal((await live()).version, 1);

  // It lands late: the worker's read settles it, without writing.
  remote.value = remote.sets[2][0].value;
  const ctx = {
    d,
    shop,
    now: Date.now(),
    g: async (query) => {
      assert.ok(!query.includes("mutation"));
      return {
        currentAppInstallation: { id: "x", metafield: { value: remote.value } },
      };
    },
  };
  await feature.tick(ctx);
  assert.equal((await live()).version, 2);
  assert.equal((await live()).live.labels.buy, "Later");
  assert.equal((await live()).pending, false);

  // It never lands: after the settling time it is given up, not resent,
  // and the earlier wording stays the live one.
  remote.lose = true;
  assert.deepEqual(
    await ok({ action: "assistApply", ...storefront, expect: 2 }),
    { ok: false, reason: "pending" },
  );
  remote.lose = false;
  d.run("update assist_wording set pending_at=pending_at-121000");
  await feature.tick({ ...ctx, now: Date.now() });
  const after = await live();
  assert.equal(after.pending, false);
  assert.equal(after.version, 2);
  assert.equal(after.live.labels.buy, "Later");
  assert.equal(remote.sets.length, 4);
  // No wording, shop or store answer in the log.
  assert.ok(lines.every((line) => !/Reserve|Later|myshopify/.test(line)));
});

test("stored wording that no longer passes the sanitiser is not applied", async (t) => {
  const { ok, store, remote } = fixture(t);
  // Not reachable through the actions: a row written around the schema.
  const bad = kit();
  bad.copy[0].preorderNote = "See https://example.test now";
  const storefront = { target: "storefront", ...store(bad) };
  for (const body of [
    { action: "assistPreview", ...storefront },
    { action: "assistApply", ...storefront, expect: 0 },
  ])
    assert.deepEqual(await ok(body), { ok: false, reason: "invalid" });
  assert.equal(remote.sets.length, 0);
  // The wording helpers apply the same limits as a manual edit.
  assert.throws(() =>
    wordingFrom({
      ...kit(),
      buttons: { buyLabel: "x".repeat(LIMITS.label + 1), notifyLabel: "" },
    }),
  );
  assert.deepEqual(wordingFrom(kitSchema.parse(kit({ copy: [entry("es")] }))), {
    v: 1,
    labels: { buy: "Reserve now" },
  });
  assert.deepEqual(wordingChanges({ v: 1 }, { v: 1 }), []);
});

test("applying needs a session that may edit, the shop's own draft, a valid body and the flag", async (t) => {
  const { admin, ok, store, item, remote } = fixture(t);
  item("11");
  const draft = store();
  const bodies = [
    { action: "assistPreview", target: "storefront", ...draft },
    { action: "assistApply", target: "storefront", ...draft, expect: 0 },
    { action: "assistApply", target: "offer", ...draft, item: "11", base: 0 },
    { action: "assistUndo", target: "storefront", expect: 0 },
    { action: "assistUndo", target: "offer", item: "11" },
  ];
  for (const body of bodies) {
    await admin(body, null).expect(401);
    await admin(body, "viewer").expect(403);
  }
  // Another shop's confirmed draft does not exist for this shop.
  const foreign = store(kit(), "confirmed", other);
  assert.deepEqual(
    await ok({
      action: "assistApply",
      target: "storefront",
      ...foreign,
      expect: 0,
    }),
    { ok: false, reason: "gone" },
  );
  // Strict bodies: no extra field, no wording or target from the client.
  for (const body of [
    { ...bodies[1], wording: { v: 1 } },
    { ...bodies[1], target: "theme" },
    { ...bodies[2], item: "../1" },
    { ...bodies[2], name: "Injected" },
    { ...bodies[0], shop: other },
  ])
    await admin(body).expect(400);
  assert.equal(remote.sets.length, 0);

  const off = fixture(t, { flag: "0" });
  for (const body of bodies) await off.admin(body).expect(400);
  assert.equal(off.remote.reads + off.remote.sets.length, 0);
});

test("applied records are erased with the shop and the undo record expires, with the flag off", async (t) => {
  const { d, work, app } = fixture(t, { flag: "0" });
  for (const [name, age] of [
    [shop, 181],
    [other, 1],
  ]) {
    d.run(
      "insert into assist_wording(shop,version,live,updated) values(?,1,'{\"v\":1}',?)",
      name,
      Date.now(),
    );
    d.run(
      "insert into assist_applied(shop,item,before,after_revision,at) values(?,'11',null,1,?)",
      name,
      Date.now() - age * day,
    );
  }
  await work();
  assert.deepEqual(
    d.all("select shop from assist_applied").map((row) => row.shop),
    [other],
  );
  // The live wording setting is not retention data: it stays.
  assert.equal(d.one("select count(*) n from assist_wording").n, 2);
  await request(app)
    .post("/hooks")
    .set("X-Shopify-Shop-Domain", other)
    .set("X-Shopify-Topic", "app/uninstalled")
    .set("X-Shopify-Event-Id", "e1")
    .set("X-Shopify-Triggered-At", new Date().toISOString())
    .set("x-fixture", "signed")
    .send({})
    .expect(200);
  assert.equal(
    d.one("select count(*) n from assist_wording where shop=?", other).n,
    0,
  );
  assert.equal(
    d.one("select count(*) n from assist_applied where shop=?", other).n,
    0,
  );
});

test("the Preorder block prefers app wording when set and keeps the block setting as the fallback", () => {
  const liquid = readFileSync(
    new URL(
      "../../extensions/preorder/blocks/preorder.liquid",
      import.meta.url,
    ),
    "utf8",
  ).split("{% schema %}")[0];
  // Read from the app's own metafield, under the namespace and key written.
  assert.ok(
    liquid.includes(
      `{% assign psi_app = app.metafields.${NAMESPACE}.${KEY}.value %}`,
    ),
  );
  // After the block settings, so a set value replaces them and an empty one
  // leaves them.
  const settings = liquid.indexOf("block.settings[psi_preorder_key]");
  const override = liquid.indexOf("psi_app_copy.preorderNote");
  assert.ok(settings > 0 && override > settings);
  for (const [field, target] of [
    ["preorderNote", "psi_preorder"],
    ["alertNote", "psi_alert"],
  ]) {
    assert.ok(
      liquid.includes(
        `{% assign psi_app_note = psi_app_copy.${field} | append: '' | strip_html | strip | truncate: ${LIMITS.note} %}`,
      ),
    );
    assert.ok(
      liquid.includes(
        `{% if psi_app_note != blank %}{% assign ${target} = psi_app_note %}{% endif %}`,
      ),
    );
  }
  assert.ok(liquid.includes("psi_app_copy.signupNote"));
  // Labels: the app's when set, then the block's own, then the default.
  for (const [name, custom] of [
    ["buy", "custom_buy"],
    ["notify", "custom_notify"],
  ]) {
    assert.ok(
      liquid.includes(
        `{% assign psi_app_${name} = psi_app.labels.${name} | append: '' | strip_html | strip | truncate: ${LIMITS.label} %}`,
      ),
    );
    assert.ok(
      liquid.includes(
        `{% if psi_app_${name} != blank %}{{ psi_app_${name} | escape }}{% elsif block.settings.custom_design and ${custom} != blank %}`,
      ),
    );
  }
  // Every note is still printed escaped.
  for (const note of ["psi_preorder", "psi_alert"])
    assert.ok(liquid.includes(`{{ ${note} | escape }}`));
});

test("the panel compares, applies on a click and offers the undo for storefront wording", async (t) => {
  const { admin, store, remote, view } = fixture(t);
  const draft = store();
  const confirmed = view();
  assert.equal(confirmed.confirmed.id, draft.id);
  const w = new JSDOM(
    `<!doctype html><html lang="en"><body><div id="cards"></div>${readFileSync(
      new URL("./panel.html", import.meta.url),
      "utf8",
    )}</body></html>`,
    { runScripts: "outside-only", url: "https://example.test/" },
  ).window;
  t.after(() => w.close());
  const doc = w.document;
  w.eval(doc.querySelector("script").textContent);
  const sent = [];
  const send = async (body) => {
    sent.push(body);
    const r = await admin(JSON.parse(JSON.stringify(body)));
    if (!r.ok) throw Error("failed");
    return r.body;
  };
  let reloads = 0;
  const data = { canEdit: true, billing: { allowed: true }, items: [] };
  const draw = (shown) =>
    w.psFeatures.assist(
      doc.getElementById("cards"),
      shown,
      data,
      send,
      async () => {
        reloads++;
      },
    );
  const panel = doc.getElementById("assistPanel");
  const button = (label) =>
    [...panel.querySelectorAll("button")].find((b) => b.textContent === label);
  const settle = async (done) => {
    for (let turn = 0; turn < 300 && !done(); turn++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.ok(done(), doc.getElementById("assistStatus").textContent);
  };
  const status = () => doc.getElementById("assistStatus").textContent;

  // An unconfirmed draft has no apply step at all.
  draw({
    ...confirmed,
    confirmed: null,
    draft: { ...confirmed.confirmed, state: "draft" },
  });
  assert.equal(doc.getElementById("assistStorefront"), null);

  draw(confirmed);
  assert.ok(doc.getElementById("assistStorefront"));
  assert.equal(button("Undo: restore the previous wording"), undefined);
  assert.equal(button("Apply these changes"), undefined);
  button("Compare with the storefront").click();
  await settle(() => button("Apply these changes"));
  assert.deepEqual(
    [...panel.querySelectorAll(".assistDiff tbody tr")].map((row) =>
      [...row.children].map((cell) => cell.textContent),
    ),
    [
      ["Preorder button label", "Block setting", "Reserve now"],
      ["Preorder message · English", "Block setting", "Reserve yours today."],
      ["Preorder message · French", "Block setting", "Réservez la vôtre."],
      ["Stock alert message · French", "Block setting", "Bientôt."],
    ],
  );
  // Nothing was written by comparing, and Cancel writes nothing either.
  assert.equal(remote.sets.length, 0);
  button("Cancel").click();
  assert.equal(button("Apply these changes"), undefined);
  assert.equal(remote.sets.length, 0);

  button("Compare with the storefront").click();
  await settle(() => button("Apply these changes"));
  button("Apply these changes").click();
  await settle(() => reloads === 1);
  assert.deepEqual(
    { ...sent.at(-1) },
    {
      action: "assistApply",
      target: "storefront",
      id: draft.id,
      revision: 1,
      expect: 0,
    },
  );
  assert.equal(remote.sets.length, 1);
  assert.match(status(), /^Applied\. Your storefront now uses this wording/);

  // The undo is there at once and needs its own click.
  assert.equal(remote.sets.length, 1);
  button("Undo: restore the previous wording").click();
  await settle(() => reloads === 2);
  assert.equal(remote.sets.length, 2);
  assert.deepEqual(JSON.parse(remote.value), { v: 1 });
  assert.equal(status(), "Undone. The previous values are back.");
  assert.equal(button("Undo: restore the previous wording"), undefined);

  // A refusal is explained and nothing looks applied.
  remote.refuse = true;
  button("Compare with the storefront").click();
  await settle(() => button("Apply these changes"));
  button("Apply these changes").click();
  await settle(
    () => status() === "Shopify refused the change. Nothing was changed.",
  );
  assert.equal(button("Undo: restore the previous wording"), undefined);
  assert.equal(reloads, 2);
  for (const body of sent) assert.ok(JSON.stringify(body).length < 2000);
});
