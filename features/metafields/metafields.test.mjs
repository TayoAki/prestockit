import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

const keys = ["preorder_active", "ship_date", "waitlist_enabled"];
const slots = ["PRODUCT", "PRODUCTVARIANT"].flatMap((owner) =>
  keys.map((key) => ({ owner, key })),
);
const reserved = "$app:prestockit";
const resolved = "app--4242--prestockit";

// An in-memory Shopify shaped after the Admin GraphQL 2026-10 reference
// (URLs in docs/metafields.md). Nothing in this file reaches the network.
function fakeShopify(existing) {
  const world = {
    // { id, namespace, owner, key }. `namespace` is the stored form.
    definitions: [],
    values: new Map(),
    // Another namespace on the same owners: must never be touched.
    foreign: new Map(),
    owners: new Set(existing),
    calls: [],
    mutations: [],
    // How often each owner was part of an applied or lost metafieldsSet.
    sent: new Map(),
    // Owners whose input Shopify refuses, and how the refusal is reported.
    reject: new Set(),
    traceable: true,
    refuseDefinitions: null,
    // Set to a function(name) that throws to fail a request before
    // (returns "before") or after ("after") Shopify applied it.
    fault: () => null,
  };
  const kind = (id) =>
    id.includes("ProductVariant") ? "PRODUCTVARIANT" : "PRODUCT";
  const mine = (owner, key) =>
    world.definitions.find(
      (d) => d.namespace === resolved && d.owner === owner && d.key === key,
    );
  const steps = {
    PreStockItDefinitions: ({ namespace }) => {
      assert.equal(namespace, reserved);
      return Object.fromEntries(
        slots.map(({ owner, key }, n) => {
          const def = mine(owner, key);
          // The stored namespace comes back resolved, never as "$app:".
          return ["d" + n, def ? { id: def.id, namespace: resolved } : null];
        }),
      );
    },
    PreStockItDefine: ({ definition: def }) => {
      assert.deepEqual(Object.keys(def).sort(), [
        "access",
        "description",
        "key",
        "name",
        "namespace",
        "ownerType",
        "type",
      ]);
      assert.equal(def.namespace, reserved);
      // MetafieldAdminAccessInput and MetafieldStorefrontAccessInput.
      assert.deepEqual(def.access, {
        admin: "MERCHANT_READ",
        storefront: "PUBLIC_READ",
      });
      const fail = (code) => ({
        metafieldDefinitionCreate: {
          createdDefinition: null,
          userErrors: [{ field: ["definition"], message: "no", code }],
        },
      });
      if (world.refuseDefinitions) return fail(world.refuseDefinitions);
      if (mine(def.ownerType, def.key)) return fail("TAKEN");
      const id =
        "gid://shopify/MetafieldDefinition/" + (world.definitions.length + 1);
      world.definitions.push({
        id,
        namespace: resolved,
        owner: def.ownerType,
        key: def.key,
        type: def.type,
      });
      return {
        metafieldDefinitionCreate: {
          createdDefinition: { id, namespace: resolved },
          userErrors: [],
        },
      };
    },
    PreStockItUndefine: ({ ownerType, namespace, key }) => {
      assert.equal(namespace, reserved);
      const def = mine(ownerType, key);
      if (!def)
        return {
          metafieldDefinitionDelete: {
            deletedDefinitionId: null,
            userErrors: [
              { field: ["identifier"], message: "gone", code: "NOT_FOUND" },
            ],
          },
        };
      world.definitions = world.definitions.filter((d) => d !== def);
      for (const name of [...world.values.keys()])
        if (kind(name.split("|")[0]) === def.owner && name.endsWith("|" + key))
          world.values.delete(name);
      return {
        metafieldDefinitionDelete: {
          deletedDefinitionId: def.id,
          userErrors: [],
        },
      };
    },
    PreStockItValues: ({ ids, namespace }) => {
      assert.equal(namespace, reserved);
      return {
        nodes: ids.map((id) =>
          world.owners.has(id)
            ? {
                id,
                ...Object.fromEntries(
                  keys.map((key) => [
                    key,
                    world.values.has(id + "|" + key)
                      ? { value: world.values.get(id + "|" + key) }
                      : null,
                  ]),
                ),
              }
            : null,
        ),
      };
    },
    PreStockItSet: ({ metafields }) => {
      // "Allows a maximum of 25 metafields to be set at a time."
      assert.ok(metafields.length >= 1 && metafields.length <= 25);
      for (const m of metafields) {
        assert.deepEqual(Object.keys(m).sort(), [
          "key",
          "namespace",
          "ownerId",
          "type",
          "value",
        ]);
        assert.equal(m.namespace, reserved);
        assert.ok(keys.includes(m.key));
        assert.equal(m.type, m.key === "ship_date" ? "date" : "boolean");
        // Booleans and calendar dates only: never anything about a buyer.
        assert.match(m.value, /^(true|false|\d{4}-\d\d-\d\d)$/);
        assert.match(m.ownerId, /^gid:\/\/shopify\/Product(Variant)?\/\d+$/);
      }
      for (const owner of new Set(metafields.map((m) => m.ownerId)))
        world.sent.set(owner, (world.sent.get(owner) ?? 0) + 1);
      // "This operation is atomic": one refused input stores nothing.
      const errors = metafields.flatMap((m, index) =>
        world.reject.has(m.ownerId) || !world.owners.has(m.ownerId)
          ? [
              {
                field: ["metafields", String(index), "value"],
                message: "no",
                code: "INVALID_VALUE",
                elementIndex: world.traceable ? index : null,
              },
            ]
          : [],
      );
      if (errors.length)
        return { metafieldsSet: { metafields: [], userErrors: errors } };
      for (const m of metafields)
        world.values.set(m.ownerId + "|" + m.key, m.value);
      return {
        metafieldsSet: {
          metafields: metafields.map(({ key }) => ({ key })),
          userErrors: [],
        },
      };
    },
    PreStockItUnset: ({ metafields }) => {
      assert.ok(metafields.length >= 1);
      for (const m of metafields) {
        assert.deepEqual(Object.keys(m).sort(), [
          "key",
          "namespace",
          "ownerId",
        ]);
        assert.equal(m.namespace, reserved);
      }
      // A metafield that does not exist comes back as null, without error.
      const deleted = metafields.map((m) =>
        world.values.delete(m.ownerId + "|" + m.key) ? { key: m.key } : null,
      );
      return {
        metafieldsDelete: { deletedMetafields: deleted, userErrors: [] },
      };
    },
  };
  world.g = async (query, variables) => {
    const [, type, name] = /^(query|mutation) (\w+)/.exec(query);
    world.calls.push(name);
    if (type === "mutation")
      world.mutations.push(structuredClone({ name, variables }));
    const fault = world.fault(name);
    if (fault === "before") throw Error("lost before");
    const result = steps[name](structuredClone(variables));
    if (fault === "after") throw Error("lost after");
    return structuredClone(result);
  };
  world.value = (owner) =>
    keys.map((key) => world.values.get(owner + "|" + key) ?? null);
  world.count = (name) => world.calls.filter((call) => call === name).length;
  return world;
}

function fixture({
  flag = "1",
  owner = true,
  mail = true,
  features: loaded = features,
  path = ":memory:",
  seed = true,
  key = randomBytes(32).toString("base64"),
  env: extra = {},
} = {}) {
  const env = {
    DB_PATH: path,
    DATA_KEY: key,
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
    ...extra,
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
  const { app, d } = build(env, () => api, { features: loaded });
  const start = Date.now();
  if (seed) {
    d.run(
      "insert into stores(shop,token,dirty) values(?,?,0)",
      shop,
      vault(Buffer.from(env.DATA_KEY, "base64")).seal(shop, {
        accessToken: "offline",
        refreshToken: "refresh",
        expires: start + 3600000,
      }),
    );
    d.run(
      "insert into catalog_health values(?,?,?,'ready')",
      shop,
      start,
      start,
    );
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
  }
  const world = fakeShopify([
    product(77),
    product(78),
    variant(42),
    variant(43),
    variant(44),
  ]);
  const admin = (body) =>
    request(app).post("/admin").set("Authorization", "Bearer t").send(body);
  // One worker pass at a given time, with the catalog synced at that time.
  const tick = (at = start) => {
    d.run("update catalog_health set attempted=?,completed=?", at, at);
    return feature.tick({ d, shop, env, now: at, g: world.g });
  };
  const state = () =>
    Object.fromEntries(
      d
        .all(
          "select owner,written,pending from metafields_state order by owner",
        )
        .map((row) => [row.owner, row]),
    );
  return { app, d, env, world, admin, tick, state, start };
}
const minute = 60000;
// Long enough for the rest after a failed pass.
const rested = 2 * minute + 1;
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
  const { admin, tick, world, start } = fixture();
  // Merely activating the feature must never contact Shopify.
  await tick();
  assert.deepEqual(world.calls, []);
  await tick(start + 30000);
  await tick(start + 3 * 86400000);
  assert.deepEqual(world.calls, []);
  assert.deepEqual(world.mutations, []);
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
    lastSync: null,
    stale: false,
    removing: false,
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
  assert.deepEqual(staff.world.mutations, []);
});

test("a previous installation is untouched until this installation enrolls and explicitly disables", async () => {
  const { admin, tick, world, d, start } = fixture();
  // Shopify can keep definitions and values created through the API after
  // an uninstall. The local rows went with the uninstall.
  for (const { owner, key } of slots)
    world.definitions.push({
      id: "gid://shopify/MetafieldDefinition/9" + world.definitions.length,
      namespace: resolved,
      owner,
      key,
    });
  world.definitions.push({
    id: "gid://shopify/MetafieldDefinition/777",
    namespace: "custom",
    owner: "PRODUCT",
    key: "ship_date",
  });
  world.values.set(product(77) + "|preorder_active", "true");
  world.values.set(variant(42) + "|ship_date", "2020-01-01");
  world.foreign.set(product(77) + "|custom.ship_date", "2030-01-01");
  await tick();
  await admin({ action: "metafieldsSave", enabled: false }).expect(200);
  await tick();
  assert.equal(world.calls.length, 0);
  assert.equal(world.definitions.length, 7);
  assert.equal(world.values.size, 2);
  assert.equal(d.one("select count(*) n from metafields_settings").n, 0);
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await admin({ action: "metafieldsSave", enabled: false }).expect(200);
  await tick();
  assert.deepEqual(
    world.definitions.map((def) => def.namespace),
    ["custom"],
  );
  assert.equal(world.values.size, 0);
  assert.equal(world.foreign.size, 1);
  assert.equal(world.count("PreStockItUndefine"), 6);
  assert.equal(world.count("PreStockItSet"), 0);
  // Every delete named this app's reserved namespace and one of its keys.
  for (const { name, variables } of world.mutations) {
    assert.equal(name, "PreStockItUndefine");
    assert.equal(variables.namespace, "$app:prestockit");
    assert.ok(keys.includes(variables.key));
  }
  assert.equal(d.one("select count(*) n from metafields_definitions").n, 0);
  const calls = world.calls.length;
  await tick(start + 30000);
  assert.equal(world.calls.length, calls);
});

test("legacy cleanup resumes only with opt-in evidence and never repeats a completed sweep", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "prestockit-metafields-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const scenario of [
    "blank",
    "removing",
    "swept",
    "synced",
    "ready",
    "values",
  ]) {
    const path = join(dir, scenario + ".sqlite");
    const { d } = fixture({ path });
    d.run("alter table metafields_settings drop column cleanup_pending");
    d.run(
      "insert into metafields_settings(shop,enabled,synced,swept) values(?,0,?,?)",
      shop,
      scenario === "synced" ? 1 : 0,
      scenario === "swept" ? 1 : 0,
    );
    if (scenario === "ready" || scenario === "removing")
      d.run(
        "insert into metafields_definitions(shop,owner,key,state,updated) values(?,'PRODUCT','ship_date',?,1)",
        shop,
        scenario,
      );
    if (scenario === "values")
      d.run(
        "insert into metafields_state(shop,owner,written) values(?,?,'[]')",
        shop,
        product(77),
      );
    const restored = fixture({ path, seed: false });
    const { world, tick, admin } = restored;
    world.definitions.push({
      id: "gid://shopify/MetafieldDefinition/99",
      namespace: resolved,
      owner: "PRODUCT",
      key: "ship_date",
    });
    await tick();
    const authorized = ["synced", "ready", "values"].includes(scenario);
    assert.equal(
      world.count("PreStockItUndefine"),
      authorized ? 1 : 0,
      scenario,
    );
    assert.equal(world.definitions.length, authorized ? 0 : 1, scenario);
    const calls = world.calls.length;
    await admin({ action: "metafieldsSave", enabled: false }).expect(200);
    await tick();
    assert.equal(world.calls.length, calls, scenario);
  }
});

test("definitions are created once, values follow offers, and a quiet pass writes nothing", async (t) => {
  fakeLoad(t);
  const { admin, tick, world, state, d, start } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200, {
    ok: true,
    enabled: true,
  });
  // One pass: read, create what is absent, confirm by reading, write values.
  await tick();
  assert.deepEqual(world.calls, [
    "PreStockItDefinitions",
    ...Array(6).fill("PreStockItDefine"),
    "PreStockItDefinitions",
    "PreStockItSet",
    "PreStockItValues",
  ]);
  assert.equal(world.definitions.length, 6);
  assert.deepEqual(world.value(product(77)), ["true", eta, "true"]);
  assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
  assert.deepEqual(world.value(product(78)), ["false", null, "true"]);
  assert.deepEqual(world.value(variant(43)), ["false", null, "true"]);
  assert.equal(
    Object.values(state()).filter((row) => row.written && !row.pending).length,
    5,
  );
  const view = (await admin({ action: "load" }).expect(200)).body.features
    .metafields;
  assert.equal(view.definitions, 6);
  assert.equal(view.synced, 5);
  assert.equal(view.lastSync, start);
  assert.equal(view.stale, false);

  // In step: later passes read nothing and write nothing.
  const before = world.calls.length;
  await tick(start + 30000);
  await tick(start + minute);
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
  await tick(start + 2 * minute);
  assert.deepEqual(world.value(product(77)), ["false", null, "true"]);
  assert.deepEqual(world.value(variant(42)), ["false", null, "true"]);
  assert.deepEqual(world.value(variant(43)), ["false", null, "false"]);
  assert.deepEqual(world.value(product(78)), ["false", null, "true"]);
  assert.equal(world.count("PreStockItUnset"), 1);
  assert.equal(world.count("PreStockItDefine"), 6);
  // The removed ship dates were deleted by identifier, nothing more.
  assert.deepEqual(
    world.mutations
      .at(-1)
      .variables.metafields.map((m) => m.ownerId)
      .sort(),
    [product(77), variant(42)],
  );
});

test("a stale catalog or missing mail setup never reports a wrong state", async (t) => {
  fakeLoad(t);
  const { admin, tick, world, d, start } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  d.run("update stores set dirty=1 where shop=?", shop);
  await tick();
  assert.equal(world.definitions.length, 6);
  assert.equal(world.values.size, 0);
  // The panel says so instead of showing an old time as current.
  let view = (await admin({ action: "load" }).expect(200)).body.features
    .metafields;
  assert.equal(view.lastSync, null);
  assert.equal(view.stale, true);
  d.run("update stores set dirty=0 where shop=?", shop);
  await tick(start + 30000);
  assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
  view = (await admin({ action: "load" }).expect(200)).body.features.metafields;
  assert.equal(view.lastSync, start + 30000);
  assert.equal(view.stale, false);

  const silent = fixture({ mail: false });
  await silent.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await silent.tick();
  assert.deepEqual(silent.world.value(variant(43)), ["false", null, "false"]);

  // At a plan limit the storefront offers nothing new, and so do the fields.
  const limited = fixture({
    features: (await loadFeatures(new URL("..", import.meta.url))).filter(
      ({ name }) => name === "metafields" || name === "plans",
    ),
    env: { FEATURE_PLANS: "1" },
  });
  await limited.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  limited.d.run(
    "insert into plans_state(shop,snapshot,checked) values(?,?,?)",
    shop,
    JSON.stringify({ limits: { orders: 0, alerts: 0 } }),
    // Verified just now: a snapshot older than a day never pauses a store.
    Date.now(),
  );
  await limited.tick();
  assert.deepEqual(limited.world.value(variant(42)), ["false", null, "false"]);
  assert.deepEqual(limited.world.value(product(78)), ["false", null, "false"]);

  // The plan gate is consulted without the plans feature being installed.
  const planned = fixture({ env: { FEATURE_PLANS: "1" } });
  await planned.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await planned.tick();
  assert.deepEqual(planned.world.value(variant(42)), ["true", eta, "true"]);
});

test("missing definition aliases never authorize creation or confirm removal", async () => {
  const { admin, tick, world, d, start } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  const read = world.g;
  world.g = async (...args) => {
    const data = await read(...args);
    delete data.d5;
    return data;
  };
  await assert.rejects(tick());
  assert.equal(world.mutations.length, 0);
  world.g = read;
  await tick(start + rested);
  assert.equal(world.definitions.length, 6);
  await admin({ action: "metafieldsSave", enabled: false }).expect(200);
  world.g = async (...args) => {
    const data = await read(...args);
    delete data.d5;
    return data;
  };
  await assert.rejects(tick(start + rested + minute));
  assert.equal(world.definitions.length, 6);
  assert.equal(d.one("select count(*) n from metafields_definitions").n, 6);
});

test("a truncated, displaced or incomplete read cannot settle a pending value", async () => {
  for (const corrupt of [
    (nodes) => nodes.pop(),
    (nodes) => nodes.reverse(),
    (nodes) => delete nodes[0].preorder_active,
  ]) {
    const { admin, tick, world, state, start } = fixture();
    await admin({ action: "metafieldsSave", enabled: true }).expect(200);
    const read = world.g;
    world.g = async (...args) => {
      const data = await read(...args);
      if (data.nodes) corrupt(data.nodes);
      return data;
    };
    await assert.rejects(tick());
    assert.equal(Object.values(state()).filter((row) => row.pending).length, 5);
    world.g = read;
    await tick(start + rested);
    assert.equal(world.count("PreStockItSet"), 1);
    assert.equal(Object.values(state()).filter((row) => row.pending).length, 0);
  }
});

test("a lost definition answer is settled by reading, not by creating again", async () => {
  for (const fault of ["after", "before"]) {
    const { admin, tick, world, d, start } = fixture();
    await admin({ action: "metafieldsSave", enabled: true }).expect(200);
    let lost = 0;
    world.fault = (name) =>
      name === "PreStockItDefine" && !lost++ ? fault : null;
    await assert.rejects(tick());
    assert.equal(world.definitions.length, fault === "after" ? 1 : 0);
    // Intent was recorded before the request.
    assert.deepEqual(
      d
        .all("select owner,key,state from metafields_definitions")
        .map((row) => ({ ...row })),
      [{ owner: "PRODUCT", key: "preorder_active", state: "creating" }],
    );
    // The shop rests after a failure: no request on the very next pass.
    const calls = world.calls.length;
    await tick(start + 30000);
    assert.equal(world.calls.length, calls);
    await tick(start + rested);
    // Six definitions exist. A create is repeated only when the read
    // showed that the lost one did not land.
    assert.equal(world.definitions.length, 6);
    assert.equal(world.count("PreStockItDefine"), fault === "after" ? 6 : 7);
    assert.equal(
      d.one("select count(*) n from metafields_definitions where state='ready'")
        .n,
      6,
    );
    assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
  }
  // A definition that another process created first is simply adopted,
  // and one that appears between the read and the create (TAKEN) too.
  const again = fixture();
  await again.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  again.world.definitions.push({
    id: "gid://shopify/MetafieldDefinition/900",
    namespace: resolved,
    owner: "PRODUCT",
    key: "ship_date",
  });
  let raced = 0;
  again.world.fault = (name) => {
    if (name === "PreStockItDefine" && !raced++)
      again.world.definitions.push({
        id: "gid://shopify/MetafieldDefinition/901",
        namespace: resolved,
        owner: "PRODUCT",
        key: "preorder_active",
      });
    return null;
  };
  await again.tick();
  assert.equal(again.world.count("PreStockItDefine"), 5);
  assert.equal(again.world.definitions.length, 6);
  assert.deepEqual(again.world.value(variant(42)), ["true", eta, "true"]);
});

test("a refused definition rests for an hour instead of failing every pass", async () => {
  const { admin, tick, world, start } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  world.refuseDefinitions = "RESOURCE_TYPE_LIMIT_EXCEEDED_BY_APP";
  await assert.rejects(tick());
  assert.equal(world.count("PreStockItDefine"), 1);
  await tick(start + rested);
  await tick(start + 59 * minute);
  assert.equal(world.count("PreStockItDefine"), 1);
  assert.equal(world.count("PreStockItSet"), 0);
  // Saving the setting again ends the rest.
  world.refuseDefinitions = null;
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await tick(start + 60 * minute);
  assert.equal(world.definitions.length, 6);
  assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
});

test("a lost write answer is never repeated: the next pass reads and settles", async () => {
  for (const [lostCall, fault] of [
    ["PreStockItSet", "after"],
    ["PreStockItSet", "before"],
    // The write landed and its confirming read was lost.
    ["PreStockItValues", "before"],
  ]) {
    const { admin, tick, world, state, d, start } = fixture();
    await admin({ action: "metafieldsSave", enabled: true }).expect(200);
    let lost = 0;
    world.fault = (name) => (name === lostCall && !lost++ ? fault : null);
    await assert.rejects(tick());
    // Intent was recorded before the request.
    assert.equal(Object.values(state()).filter((row) => row.pending).length, 5);
    assert.equal(world.count("PreStockItSet"), 1);
    // Passes until a read has settled it send nothing.
    await tick(start + 30000);
    assert.equal(world.count("PreStockItSet"), 1);
    assert.equal(Object.values(state()).filter((row) => row.pending).length, 5);
    const read = start + rested;
    await tick(read);
    assert.equal(world.count("PreStockItSet"), 1);
    assert.equal(Object.values(state()).filter((row) => row.pending).length, 0);
    if (fault === "after" || lostCall === "PreStockItValues") {
      assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
      assert.equal(
        Object.values(state()).filter((row) => row.written).length,
        5,
      );
      await tick(read + 30000);
      await tick(read + 20 * minute);
      assert.equal(world.count("PreStockItSet"), 1);
      assert.deepEqual([...world.sent.values()], [1, 1, 1, 1, 1]);
    } else {
      // Confirmed not applied. It waits, then one new write goes out.
      assert.deepEqual(world.value(variant(42)), [null, null, null]);
      await tick(read + 30000);
      assert.equal(world.count("PreStockItSet"), 1);
      assert.ok(
        d.one("select min(retry_after) m from metafields_state").m > read,
      );
      await tick(read + 11 * minute);
      assert.equal(world.count("PreStockItSet"), 2);
      assert.deepEqual(world.value(variant(43)), ["false", null, "true"]);
    }
  }
});

test("a lost answer to a value delete is settled by reading too", async () => {
  const { admin, tick, world, d, start } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await tick();
  d.run(
    "insert into end_schedule(shop,id,plan,ends) values(?,'42','123',?)",
    shop,
    Date.now() - 1,
  );
  let lost = 0;
  world.fault = (name) =>
    name === "PreStockItUnset" && !lost++ ? "after" : null;
  await assert.rejects(tick(start + minute));
  assert.equal(world.count("PreStockItUnset"), 1);
  await tick(start + minute + rested);
  await tick(start + 30 * minute);
  // The delete landed. The read confirmed it and nothing was sent again.
  assert.equal(world.count("PreStockItUnset"), 1);
  assert.equal(world.count("PreStockItSet"), 2);
  assert.deepEqual(world.value(variant(42)), ["false", null, "true"]);
  assert.equal(
    d.one("select count(*) n from metafields_state where pending is not null")
      .n,
    0,
  );
});

test("a refusal holds back only the input Shopify names", async () => {
  const { admin, tick, world, d, start } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  world.reject.add(variant(44));
  // metafieldsSet is atomic: the whole first call stores nothing.
  await tick();
  assert.equal(world.values.size, 0);
  assert.equal(world.count("PreStockItSet"), 1);
  assert.equal(
    d.one("select count(*) n from metafields_state where pending is not null")
      .n,
    0,
  );
  // The read showed nothing landed, so the others go again at once,
  // without the refused owner.
  await tick(start + 30000);
  assert.equal(world.count("PreStockItSet"), 2);
  assert.deepEqual(world.value(variant(43)), ["false", null, "true"]);
  assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
  assert.deepEqual(world.value(variant(44)), [null, null, null]);
  assert.ok(
    !world.mutations
      .at(-1)
      .variables.metafields.some((m) => m.ownerId === variant(44)),
  );
  await tick(start + minute);
  assert.equal(world.count("PreStockItSet"), 2);
  // The refused owner is tried again after ten minutes, alone.
  await tick(start + 11 * minute);
  assert.equal(world.count("PreStockItSet"), 3);
  assert.deepEqual(
    [
      ...new Set(
        world.mutations.at(-1).variables.metafields.map((m) => m.ownerId),
      ),
    ],
    [variant(44)],
  );

  // A refusal that names no input holds the whole batch back.
  const vague = fixture();
  await vague.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  vague.world.reject.add(variant(44));
  vague.world.traceable = false;
  await vague.tick();
  await vague.tick(vague.start + 30000);
  assert.equal(vague.world.count("PreStockItSet"), 1);
  await vague.tick(vague.start + 11 * minute);
  assert.equal(vague.world.count("PreStockItSet"), 2);

  // An owner Shopify no longer knows waits an hour.
  const gone = fixture();
  await gone.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  gone.world.owners.delete(variant(44));
  await gone.tick();
  await gone.tick(gone.start + 30000);
  assert.deepEqual(gone.world.value(variant(43)), ["false", null, "true"]);
  await gone.tick(gone.start + 30 * minute);
  assert.equal(gone.world.count("PreStockItSet"), 2);
  await gone.tick(gone.start + 61 * minute);
  assert.equal(gone.world.count("PreStockItSet"), 3);
});

function large(d, world) {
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
}

test("a large catalog is written in bounded batches across passes", async () => {
  const { admin, tick, world, d, start } = fixture();
  large(d, world);
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await tick();
  assert.equal(world.count("PreStockItSet"), 5);
  // Eight owners with three keys: within the 25 per call that Shopify allows.
  for (const { name, variables } of world.mutations)
    if (name === "PreStockItSet") assert.ok(variables.metafields.length <= 24);
  assert.equal(
    d.one("select count(*) n from metafields_state where written is not null")
      .n,
    40,
  );
  for (let pass = 1; pass < 4; pass++) await tick(start + pass * 30000);
  assert.equal(
    d.one("select count(*) n from metafields_state where written is not null")
      .n,
    125,
  );
  assert.equal(world.values.size, 125 * 2 + 2);
  const sent = world.count("PreStockItSet");
  await tick(start + 5 * 30000);
  assert.equal(world.count("PreStockItSet"), sent);
  // Every owner was written exactly once.
  assert.equal(world.sent.size, 125);
  assert.ok([...world.sent.values()].every((n) => n === 1));
});

test("a restart in the middle of a batch resumes by reading, never by resending", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "prestockit-metafields-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "app.sqlite");
  const first = fixture({ path });
  large(first.d, first.world);
  await first.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  // The process dies after Shopify applied the third write of the pass.
  let sets = 0;
  first.world.fault = (name) =>
    name === "PreStockItSet" && ++sets === 3 ? "after" : null;
  await assert.rejects(first.tick());
  assert.equal(
    first.d.one(
      "select count(*) n from metafields_state where pending is not null",
    ).n,
    8,
  );
  // A new process on the same database, talking to the same Shopify.
  const second = fixture({ path, seed: false, key: first.env.DATA_KEY });
  const tick = (at) => {
    second.d.run("update catalog_health set attempted=?,completed=?", at, at);
    return feature.tick({
      d: second.d,
      shop,
      env: second.env,
      now: at,
      g: first.world.g,
    });
  };
  first.world.fault = () => null;
  const calls = first.world.calls.length;
  await tick(first.start + rested);
  // First thing after the restart: a read of the eight unsettled owners.
  assert.equal(first.world.calls[calls], "PreStockItValues");
  for (let pass = 1; pass < 5; pass++)
    await tick(first.start + rested + pass * 30000);
  assert.equal(
    second.d.one(
      "select count(*) n from metafields_state where written is not null and pending is null",
    ).n,
    125,
  );
  assert.equal(first.world.values.size, 125 * 2 + 2);
  assert.equal(first.world.sent.size, 125);
  assert.ok([...first.world.sent.values()].every((n) => n === 1));
});

test("a value Shopify lost behind our back is found by the daily read and written again", async () => {
  const { admin, tick, world, start } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await tick();
  world.values.delete(variant(42) + "|ship_date");
  world.values.set(product(78) + "|preorder_active", "true");
  // Within a day nothing is read again.
  const calls = world.calls.length;
  await tick(start + 23 * 3600000);
  assert.equal(world.calls.length, calls);
  const day = start + 25 * 3600000;
  await tick(day);
  // The read corrects the record only. The next pass writes.
  assert.equal(world.count("PreStockItSet"), 1);
  await tick(day + 30000);
  assert.equal(world.count("PreStockItSet"), 2);
  assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
  assert.deepEqual(world.value(product(78)), ["false", null, "true"]);
  assert.deepEqual(
    [
      ...new Set(
        world.mutations.at(-1).variables.metafields.map((m) => m.ownerId),
      ),
    ].sort(),
    [product(78), variant(42)],
  );
});

test("switching off removes only this app's definitions and values, and survives a lost answer", async (t) => {
  fakeLoad(t);
  const { admin, tick, world, d, start } = fixture();
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await tick();
  assert.ok(world.values.size > 0);
  world.definitions.push({
    id: "gid://shopify/MetafieldDefinition/777",
    namespace: "custom",
    owner: "PRODUCT",
    key: "ship_date",
  });
  world.foreign.set(product(77) + "|custom.ship_date", "2030-01-01");
  await admin({ action: "metafieldsSave", enabled: false }).expect(200, {
    ok: true,
    enabled: false,
  });
  let view = (await admin({ action: "load" }).expect(200)).body.features
    .metafields;
  assert.equal(view.removing, true);
  assert.equal(view.stale, false);
  const marker = world.mutations.length;
  let lost = 0;
  world.fault = (name) =>
    name === "PreStockItUndefine" && !lost++ ? "after" : null;
  await assert.rejects(tick(start + minute));
  // Intent: the definitions Shopify listed are marked as being removed.
  assert.equal(
    d.one(
      "select count(*) n from metafields_definitions where state='removing'",
    ).n,
    6,
  );
  await tick(start + minute + 30000);
  assert.equal(world.count("PreStockItUndefine"), 1);
  await tick(start + minute + rested);
  assert.deepEqual(
    world.definitions.map((def) => def.namespace),
    ["custom"],
  );
  assert.equal(world.values.size, 0);
  assert.equal(world.foreign.size, 1);
  // One delete per definition. The lost one was confirmed gone by reading.
  assert.equal(world.count("PreStockItUndefine"), 6);
  for (const { name, variables } of world.mutations.slice(marker)) {
    assert.equal(name, "PreStockItUndefine");
    assert.deepEqual(Object.keys(variables).sort(), [
      "key",
      "namespace",
      "ownerType",
    ]);
    assert.equal(variables.namespace, "$app:prestockit");
  }
  assert.equal(d.one("select count(*) n from metafields_definitions").n, 0);
  assert.equal(d.one("select count(*) n from metafields_state").n, 0);
  view = (await admin({ action: "load" }).expect(200)).body.features.metafields;
  assert.equal(view.removing, false);
  const calls = world.calls.length;
  await tick(start + 10 * minute);
  assert.equal(world.calls.length, calls);
  // Switching back on starts again from definitions.
  await admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await tick(start + 11 * minute);
  assert.equal(world.definitions.length, 7);
  assert.deepEqual(world.value(variant(42)), ["true", eta, "true"]);
});

test("with the flag off the feature is inert, and erase and expire still clean up", async (t) => {
  fakeLoad(t);
  const on = fixture();
  await on.admin({ action: "metafieldsSave", enabled: true }).expect(200);
  await on.tick();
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
  await cascade.tick();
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
  // The registry never calls tick with the flag off: no row, no request.
  assert.equal(off.d.one("select count(*) n from metafields_settings").n, 0);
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
      lastSync: Date.UTC(2026, 0, 2, 3, 4),
      stale: false,
      removing: false,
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
    // One line says how current the values are.
    const health = el("metafieldsHealth");
    assert.ok(!health.hidden);
    assert.match(health.textContent, /2026/);
    const current = health.textContent;
    draw(null, { ...view, stale: true }, {}, null, null);
    assert.match(health.textContent, /15/);
    assert.notEqual(health.textContent, current);
    const late = health.textContent;
    draw(
      null,
      { ...view, enabled: false, lastSync: null, removing: true },
      {},
      null,
      null,
    );
    assert.ok(!health.hidden);
    assert.notEqual(health.textContent, late);
    draw(null, { ...view, lastSync: null }, {}, null, null);
    assert.ok(health.hidden);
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
