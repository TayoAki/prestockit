import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { vault } from "../../db.js";

const shop = "demo.myshopify.com";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "metafields",
);
const feature = features[0].feature;
const eta = new Date(Date.now() + 40 * 86400000).toISOString().slice(0, 10);
const product = (id) => "gid://shopify/Product/" + id;
const variant = (id) => "gid://shopify/ProductVariant/" + id;

// An in-memory Shopify. Nothing in this file reaches the network.
function fakeShopify(existing) {
  const world = {
    definitions: [],
    values: new Map(),
    owners: new Set(existing),
    calls: [],
    // Set to a function(name) that throws to fail a request before
    // (returns "before") or after ("after") Shopify applied it.
    fault: () => null,
  };
  const kind = (id) =>
    id.includes("ProductVariant") ? "PRODUCTVARIANT" : "PRODUCT";
  const steps = {
    PreStockItDefinitions: () => {
      const nodes = (owner) =>
        world.definitions
          .filter((def) => def.owner === owner)
          .map(({ id, key }) => ({ id, key }));
      return {
        product: { nodes: nodes("PRODUCT") },
        variant: { nodes: nodes("PRODUCTVARIANT") },
      };
    },
    PreStockItDefine: ({ definition: def }) => {
      assert.equal(def.namespace, "$app:prestockit");
      assert.deepEqual(def.access, {
        admin: "MERCHANT_READ",
        storefront: "PUBLIC_READ",
      });
      if (
        world.definitions.some(
          (d) => d.owner === def.ownerType && d.key === def.key,
        )
      )
        return {
          metafieldDefinitionCreate: {
            createdDefinition: null,
            userErrors: [
              { field: ["definition", "key"], message: "taken", code: "TAKEN" },
            ],
          },
        };
      const id =
        "gid://shopify/MetafieldDefinition/" + (world.definitions.length + 1);
      world.definitions.push({
        id,
        owner: def.ownerType,
        key: def.key,
        type: def.type,
      });
      return {
        metafieldDefinitionCreate: {
          createdDefinition: { id, key: def.key },
          userErrors: [],
        },
      };
    },
    PreStockItUndefine: ({ id }) => {
      const def = world.definitions.find((d) => d.id === id);
      if (!def)
        return {
          metafieldDefinitionDelete: {
            deletedDefinitionId: null,
            userErrors: [{ message: "gone", code: "NOT_FOUND" }],
          },
        };
      world.definitions = world.definitions.filter((d) => d !== def);
      for (const name of [...world.values.keys()])
        if (
          kind(name.split("|")[0]) === def.owner &&
          name.endsWith("|" + def.key)
        )
          world.values.delete(name);
      return {
        metafieldDefinitionDelete: { deletedDefinitionId: id, userErrors: [] },
      };
    },
    PreStockItValues: ({ ids, namespace }) => {
      assert.equal(namespace, "$app:prestockit");
      return {
        nodes: ids.map((id) =>
          world.owners.has(id)
            ? {
                id,
                ...Object.fromEntries(
                  ["preorder_active", "ship_date", "waitlist_enabled"].map(
                    (key) => [
                      key,
                      world.values.has(id + "|" + key)
                        ? { value: world.values.get(id + "|" + key) }
                        : null,
                    ],
                  ),
                ),
              }
            : null,
        ),
      };
    },
    PreStockItSet: ({ metafields }) => {
      assert.ok(metafields.length <= 25);
      // Shopify applies metafieldsSet atomically.
      if (metafields.some((m) => !world.owners.has(m.ownerId)))
        return {
          metafieldsSet: {
            metafields: null,
            userErrors: [{ message: "Owner does not exist", code: "INVALID" }],
          },
        };
      for (const m of metafields) {
        assert.equal(m.namespace, "$app:prestockit");
        assert.equal(m.type, m.key === "ship_date" ? "date" : "boolean");
        world.values.set(m.ownerId + "|" + m.key, m.value);
      }
      return {
        metafieldsSet: {
          metafields: metafields.map(({ key }) => ({ key })),
          userErrors: [],
        },
      };
    },
    PreStockItUnset: ({ metafields }) => {
      for (const m of metafields) world.values.delete(m.ownerId + "|" + m.key);
      return {
        metafieldsDelete: {
          deletedMetafields: metafields.map(({ key }) => ({ key })),
          userErrors: [],
        },
      };
    },
  };
  world.g = async (query, variables) => {
    const name = /^(?:query|mutation) (\w+)/.exec(query)[1];
    world.calls.push(name);
    const fault = world.fault(name);
    if (fault === "before") throw Error("lost before");
    const result = steps[name](variables);
    if (fault === "after") throw Error("lost after");
    return structuredClone(result);
  };
  world.value = (owner) =>
    ["preorder_active", "ship_date", "waitlist_enabled"].map(
      (key) => world.values.get(owner + "|" + key) ?? null,
    );
  world.count = (name) => world.calls.filter((call) => call === name).length;
  return world;
}

function fixture({ flag = "1", owner = true, mail = true } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    APP_ID: "4242",
    ...(mail
      ? {
          RESEND_API_KEY: "fixture",
          MAIL_FROM: "a@test.invalid",
          QA_INBOX: "qa@example.test",
        }
      : {}),
    FEATURE_METAFIELDS: flag,
  };
  const api = {
    session: {
      decodeSessionToken: async () => ({
        sub: "1",
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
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
              account_owner: owner,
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
  const now = Date.now();
  d.run(
    "insert into stores(shop,token,dirty) values(?,?,0)",
    shop,
    vault(Buffer.from(env.DATA_KEY, "base64")).seal(shop, {
      accessToken: "offline",
      refreshToken: "refresh",
      expires: now + 3600000,
    }),
  );
  d.run("insert into catalog_health values(?,?,?,'ready')", shop, now, now);
  // Product 77 / variant 42: live preorder. Product 78: 43 sold out, 44 in stock.
  d.run(
    `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group,plan,eta,groupid)
     values(?,'42','https://test.invalid/products/shirt',0,'CONTINUE',1,1,?,1,'123',?,'g')`,
    shop,
    product(77),
    eta,
  );
  d.run(
    "insert into catalog_meta(shop,id,template,group_ref) values(?,'42','product','g')",
    shop,
  );
  d.run("insert into protections values(?,'42')", shop);
  for (const id of ["43", "44"])
    d.run(
      `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group)
       values(?,?,'https://test.invalid/products/mug',0,'DENY',0,2,?,0)`,
      shop,
      id,
      product(78),
    );
  const world = fakeShopify([
    product(77),
    product(78),
    variant(42),
    variant(43),
    variant(44),
  ]);
  const admin = (body) =>
    request(app).post("/admin").set("Authorization", "Bearer t").send(body);
  const tick = (at = Date.now()) =>
    feature.tick({ d, shop, env, now: at, g: world.g });
  // Definitions take one pass to create and one to confirm by reading.
  const settle = async () => {
    await tick();
    await tick();
    await tick();
  };
  const state = () =>
    Object.fromEntries(
      d
        .all(
          "select owner,written,pending from metafields_state order by owner",
        )
        .map((row) => [row.owner, row]),
    );
  return { app, d, env, world, admin, tick, settle, state };
}
const realFetch = globalThis.fetch;
function fakeLoad(t) {
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  globalThis.fetch = async (url, { body }) => {
    const { query } = JSON.parse(body);
    if (/webhookSubscriptions/.test(query))
      return Response.json({
        data: {
          webhookSubscriptions: {
            nodes: [{ id: "1", uri: "https://test.invalid/hooks/inventory" }],
          },
        },
      });
    if (/accessScopes/.test(query))
      return Response.json({
        data: { currentAppInstallation: { accessScopes: [] } },
      });
    if (/productVariants/.test(query))
      return Response.json({
        data: {
          productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      });
    throw Error("Unexpected Shopify request");
  };
}

test("nothing is written until the owner switches the shop on", async (t) => {
  fakeLoad(t);
  const { admin, tick, world } = fixture();
  await tick();
  assert.deepEqual(world.calls, []);
  const view = (await admin({ action: "load" }).expect(200)).body.features
    .metafields;
  assert.deepEqual(view, {
    owner: true,
    enabled: false,
    namespace: "$app:prestockit",
    resolved: "app--4242--prestockit",
    keys: ["preorder_active", "ship_date", "waitlist_enabled"],
    definitions: 0,
    definitionsWanted: 6,
    synced: 0,
    pending: 0,
  });
  await admin({ action: "metafieldsSave", enabled: "yes" }).expect(400);
  await admin({
    action: "metafieldsSave",
    enabled: true,
    shop: "x.myshopify.com",
  }).expect(400);
  await request(fixture().app)
    .post("/admin")
    .send({ action: "metafieldsSave", enabled: true })
    .expect(401);
  const staff = fixture({ owner: false });
  await staff
    .admin({ action: "metafieldsSave", enabled: true })
    .expect(403, { error: "staff_access" });
  await staff.tick();
  assert.deepEqual(staff.world.calls, []);
});

test("definitions are created once, values follow offers, and a quiet pass writes nothing", async () => {
  const { admin, settle, tick, world, state, d } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200, {
    ok: true,
    enabled: true,
  });
  await settle();
  assert.equal(world.definitions.length, 6);
  assert.equal(world.count("PreStockItDefine"), 6);
  assert.deepEqual(world.value(product(77)), ["true", eta, "true"]);
  assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
  assert.deepEqual(world.value(product(78)), ["false", null, "true"]);
  assert.deepEqual(world.value(variant(43)), ["false", null, "true"]);
  assert.equal(
    Object.values(state()).filter((row) => row.written && !row.pending).length,
    5,
  );

  // In step: later passes read nothing and write nothing.
  const before = world.calls.length;
  await tick();
  await tick();
  assert.equal(world.calls.length, before);

  // The offer ends and one waitlist is switched off: only those owners change.
  d.run(
    "insert into end_schedule(shop,id,plan,ends) values(?,'42','123',?)",
    shop,
    Date.now() - 1,
  );
  d.run(
    "insert into alert_preferences(shop,id,enabled,revision,minimum) values(?,'43',0,1,1)",
    shop,
  );
  await tick();
  assert.deepEqual(world.value(product(77)), ["false", null, "true"]);
  assert.deepEqual(world.value(variant(42)), ["false", null, "true"]);
  assert.deepEqual(world.value(variant(43)), ["false", null, "false"]);
  assert.deepEqual(world.value(product(78)), ["false", null, "true"]);
  assert.equal(world.count("PreStockItUnset"), 1);
  assert.equal(world.count("PreStockItDefine"), 6);
});

test("a stale catalog or missing mail setup never reports a wrong state", async () => {
  const { admin, settle, tick, world, d } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  d.run("update stores set dirty=1 where shop=?", shop);
  await settle();
  assert.equal(world.definitions.length, 6);
  assert.equal(world.values.size, 0);
  d.run("update stores set dirty=0 where shop=?", shop);
  await tick();
  assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);

  const silent = fixture({ mail: false });
  await silent.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await silent.settle();
  assert.deepEqual(silent.world.value(variant(43)), ["false", null, "false"]);
});

test("a lost definition answer is settled by reading, not by creating again", async () => {
  const { admin, tick, world, d } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  let lost = 0;
  world.fault = (name) =>
    name === "PreStockItDefine" && !lost++ ? "after" : null;
  await assert.rejects(tick());
  assert.equal(world.definitions.length, 1);
  assert.equal(
    d.one("select state from metafields_definitions").state,
    "creating",
  );
  await tick();
  await tick();
  // Six definitions exist and six creates were sent in total: no duplicate.
  assert.equal(world.definitions.length, 6);
  assert.equal(world.count("PreStockItDefine"), 6);
  assert.equal(
    d.one("select count(*) n from metafields_definitions where state='ready'")
      .n,
    6,
  );
  // A definition that another process created first is simply adopted.
  const again = fixture();
  await again.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  again.world.definitions.push({
    id: "gid://shopify/MetafieldDefinition/900",
    owner: "PRODUCT",
    key: "ship_date",
  });
  await again.settle();
  assert.equal(again.world.count("PreStockItDefine"), 5);
  assert.equal(again.world.definitions.length, 6);
});

test("a lost write answer is never repeated: the next pass reads and settles", async () => {
  for (const fault of ["after", "before"]) {
    const { admin, tick, world, state, d } = fixture();
    await admin({ action: "metafieldsSave", enabled: true }).expect(200);
    // The first pass creates definitions. The second confirms them and writes.
    await tick();
    let lost = 0;
    world.fault = (name) =>
      name === "PreStockItSet" && !lost++ ? fault : null;
    await assert.rejects(tick());
    // Intent was recorded before the request.
    assert.equal(Object.values(state()).filter((row) => row.pending).length, 5);
    assert.equal(world.count("PreStockItSet"), 1);
    world.fault = () => null;
    await tick();
    // The pass after a lost answer reads. It does not write those owners again.
    assert.equal(world.count("PreStockItSet"), 1);
    assert.equal(Object.values(state()).filter((row) => row.pending).length, 0);
    if (fault === "after") {
      assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
      assert.equal(
        Object.values(state()).filter((row) => row.written).length,
        5,
      );
      await tick();
      assert.equal(world.count("PreStockItSet"), 1);
    } else {
      // Confirmed not applied. It waits, then one new write goes out.
      assert.deepEqual(world.value(variant(42)), [null, null, null]);
      await tick();
      assert.equal(world.count("PreStockItSet"), 1);
      assert.ok(
        d.one("select min(retry_after) m from metafields_state").m > Date.now(),
      );
      const later = Date.now() + 11 * 60000;
      d.run("update catalog_health set attempted=?,completed=?", later, later);
      await tick(later);
      assert.equal(world.count("PreStockItSet"), 2);
      assert.deepEqual(world.value(variant(43)), ["false", null, "true"]);
    }
  }
});

test("a refused write backs off and the rest of the catalog still syncs", async () => {
  const { admin, tick, world, d } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  world.owners.delete(variant(44));
  await tick();
  await tick();
  await tick();
  assert.equal(world.values.size, 0);
  assert.equal(
    d.one("select count(*) n from metafields_state where pending is not null")
      .n,
    0,
  );
  // Same clock: everything is backing off, so nothing is sent.
  const sent = world.count("PreStockItSet");
  await tick();
  assert.equal(world.count("PreStockItSet"), sent);
  // Catalog rows are fresh for ten minutes. Move both clocks forward.
  const later = Date.now() + 11 * 60000;
  d.run("update catalog_health set attempted=?,completed=?", later, later);
  d.run(
    "update items set eta=? where id='42'",
    new Date(later + 40 * 86400000).toISOString().slice(0, 10),
  );
  await tick(later);
  assert.equal(world.count("PreStockItSet"), sent + 1);
  assert.deepEqual(world.value(variant(43)), ["false", null, "true"]);
  assert.deepEqual(world.value(variant(44)), [null, null, null]);
});

test("a large catalog is written in bounded batches across passes", async () => {
  const { admin, tick, world, d } = fixture();
  for (let n = 0; n < 60; n++) {
    d.run(
      `insert into items(shop,id,url,stock,policy,planonly,variant_count,product_gid,has_group)
       values(?,?,'https://test.invalid/p',1,'DENY',0,1,?,0)`,
      shop,
      String(1000 + n),
      product(5000 + n),
    );
    world.owners.add(product(5000 + n)).add(variant(1000 + n));
  }
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await tick();
  await tick();
  assert.equal(world.count("PreStockItSet"), 5);
  assert.equal(
    d.one("select count(*) n from metafields_state where written is not null")
      .n,
    40,
  );
  for (let pass = 0; pass < 3; pass++) await tick();
  assert.equal(
    d.one("select count(*) n from metafields_state where written is not null")
      .n,
    125,
  );
  assert.equal(world.values.size, 125 * 2 + 2);
  const sent = world.count("PreStockItSet");
  await tick();
  assert.equal(world.count("PreStockItSet"), sent);
});

test("switching off removes definitions and values, and survives a lost answer", async () => {
  const { admin, settle, tick, world, d } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await settle();
  assert.ok(world.values.size > 0);
  await admin({ action: "metafieldsSave", enabled: false }).expect(200, {
    ok: true,
    enabled: false,
  });
  let lost = 0;
  world.fault = (name) =>
    name === "PreStockItUndefine" && !lost++ ? "after" : null;
  await assert.rejects(tick());
  await tick();
  await tick();
  assert.equal(world.definitions.length, 0);
  assert.equal(world.values.size, 0);
  // One delete per definition. The lost one was confirmed gone by reading.
  assert.equal(world.count("PreStockItUndefine"), 6);
  assert.equal(d.one("select count(*) n from metafields_definitions").n, 0);
  assert.equal(d.one("select count(*) n from metafields_state").n, 0);
  const calls = world.calls.length;
  await tick();
  assert.equal(world.calls.length, calls);
  // Switching back on starts again from definitions.
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await settle();
  assert.equal(world.definitions.length, 6);
  assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
});

test("with the flag off the feature is inert, and erase and expire still clean up", async (t) => {
  fakeLoad(t);
  const on = fixture();
  await on.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await on.settle();
  const { d } = on;
  // Retention: rows for products and variants that left the catalog go.
  d.run("delete from items where id='44'");
  d.run(
    "insert into metafields_state(shop,owner,written) values(?,?,?)",
    shop,
    product(999),
    "[false,null,false]",
  );
  assert.equal(feature.expire({ d, shop, now: Date.now() }), false);
  assert.deepEqual(
    d
      .all("select owner from metafields_state order by owner")
      .map((row) => row.owner),
    [product(77), product(78), variant(42), variant(43)],
  );
  feature.erase.shop({ d, shop });
  for (const table of ["state", "definitions", "settings"])
    assert.equal(d.one("select count(*) n from metafields_" + table).n, 0);
  // The cascade from the store row does the same.
  const cascade = fixture();
  await cascade.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await cascade.settle();
  cascade.d.run("delete from stores where shop=?", shop);
  for (const table of ["state", "definitions", "settings"])
    assert.equal(
      cascade.d.one("select count(*) n from metafields_" + table).n,
      0,
    );

  const off = fixture({ flag: "0" });
  await off.admin({ action: "metafieldsSave", enabled: true }).expect(400);
  assert.equal(
    (await off.admin({ action: "load" }).expect(200)).body.features,
    undefined,
  );
});

test("the panel reports progress in three languages and only the owner can switch it", async () => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  for (const [lang, title] of [
    ["en", "Product and variant metafields"],
    ["fr", "Champs méta des produits et des variantes"],
    ["es", "Metacampos de productos y variantes"],
  ]) {
    const w = new JSDOM(html, { runScripts: "outside-only" }).window;
    Object.defineProperty(w.navigator, "language", { value: lang });
    w.eval(w.document.querySelector("script").textContent);
    const draw = w.psFeatures.metafields;
    const el = (id) => w.document.getElementById(id);
    draw(null, { failed: true }, {}, null, null);
    assert.ok(el("metafieldsPanel").hidden);
    const view = {
      owner: true,
      enabled: true,
      namespace: "$app:prestockit",
      resolved: "app--4242--prestockit",
      keys: ["preorder_active", "ship_date", "waitlist_enabled"],
      definitions: 6,
      definitionsWanted: 6,
      synced: 12,
      pending: 1,
    };
    const calls = [];
    let reloads = 0;
    draw(
      null,
      view,
      {},
      async (body) => calls.push(body),
      async () => reloads++,
    );
    assert.ok(!el("metafieldsPanel").hidden);
    assert.equal(el("metafieldsTitle").textContent, title);
    assert.match(el("metafieldsProgress").textContent, /6.*6.*12.*1/);
    assert.match(
      el("metafieldsNamespace").textContent,
      /^app--4242--prestockit\.preorder_active/,
    );
    assert.equal(el("metafieldsEnabled").checked, true);
    el("metafieldsEnabled").checked = false;
    await el("metafieldsEnabled").onchange();
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
      { action: "metafieldsSave", enabled: false },
    ]);
    assert.equal(reloads, 1);
    draw(null, { ...view, owner: false, enabled: false }, {}, null, null);
    assert.ok(el("metafieldsEnabled").disabled);
    assert.notEqual(el("metafieldsStatus").textContent, "");
    assert.doesNotMatch(el("metafieldsProgress").textContent, /12/);
    w.close();
  }
});

// Shopify removed public access to app-owned metafields (changelog "Public
// access for app owned metafields and metaobjects is now disabled", 2025).
// The fake Shopify above cannot show that, so pin what we promise instead.
test("a reserved namespace is promised to the theme only, never to other apps", async () => {
  const { namespace } = await import("./index.js");
  assert.match(namespace, /^\$app:/);
  const doc = readFileSync(
    new URL("../../docs/metafields.md", import.meta.url),
    "utf8",
  );
  const panel = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  // No example that reads the reserved namespace over GraphQL, and no
  // sentence offering the fields to another app or to the Storefront API.
  assert.doesNotMatch(doc, /```graphql/);
  assert.doesNotMatch(doc, /from another app/i);
  assert.doesNotMatch(
    doc,
    /(theme|Liquid)[^.\n]*(Storefront API|another app|other apps)[^.\n]*can read/i,
  );
  assert.match(doc, /Another app, through the Admin API\s*\|\s*No\b/);
  assert.match(doc, /Storefront API\s*\|\s*Not supported/);
  assert.match(doc, /\[public API\]\(api\.md\)/);
  for (const promise of [
    /other apps can read/i,
    /autres applications peuvent les lire/i,
    /otras aplicaciones pueden leerlos/i,
  ])
    assert.doesNotMatch(panel, promise);
  for (const limit of [
    "Other apps cannot read them.",
    "Les autres applications ne peuvent pas les lire.",
    "Otras aplicaciones no pueden leerlos.",
  ])
    assert.ok(panel.includes(limit));
});
