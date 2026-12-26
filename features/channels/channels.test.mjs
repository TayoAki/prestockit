import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { recipientDigest } from "../../alerts.js";
import { vault } from "../../db.js";
import { assess, bundleApps, classify } from "./assess.js";
import { clearance, clearanceState } from "./index.js";
import { verifySession } from "./pos.js";
import { languages, strings } from "./strings.js";

const shop = "demo.myshopify.com";
const inbox = "qa@example.test";
const day = 86400000;
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "channels",
);

// A POS session token: the same HS256 ID token App Bridge issues.
function sessionToken(claims = {}, secret = "fixture") {
  const part = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const body =
    part({ alg: "HS256", typ: "JWT" }) +
    "." +
    part({
      iss: "https://" + shop + "/admin",
      dest: "https://" + shop,
      aud: "fixture",
      sub: "7",
      exp: Math.ceil(Date.now() / 1000) + 60,
      nbf: Math.floor(Date.now() / 1000) - 5,
      ...claims,
    });
  return (
    body + "." + createHmac("sha256", secret).update(body).digest("base64url")
  );
}

// Shapes follow the 2026-10 reference: ResourcePublicationV2
// { isPublished publication }, Publication { id catalog } (Publication.name
// is deprecated and no longer requested), AppCatalog.apps is a connection
// of App { handle title }.
const app = (title, handle) => ({
  isPublished: true,
  publication: {
    id: "gid://shopify/Publication/" + title.length,
    catalog: {
      __typename: "AppCatalog",
      id: "gid://shopify/AppCatalog/1",
      title,
      apps: { nodes: [{ handle, title }] },
    },
  },
});
const company = (title) => ({
  isPublished: true,
  publication: {
    id: "gid://shopify/Publication/9",
    catalog: {
      __typename: "CompanyLocationCatalog",
      id: "gid://shopify/CompanyLocationCatalog/1",
      title,
    },
  },
});

// Fake Shopify. `shopify` holds the answers a test wants. Every request is
// recorded, and anything unexpected fails the test instead of reaching out.
function fixture(
  t,
  {
    flag = "1",
    mail = true,
    role = "owner",
    extra = {},
    loaded = features,
  } = {},
) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_CHANNELS: flag,
    ...(mail
      ? { RESEND_API_KEY: "re_fixture", MAIL_FROM: "a@b.test", QA_INBOX: inbox }
      : {}),
    ...extra,
  };
  const v = vault(Buffer.from(env.DATA_KEY, "base64"));
  const state = { role };
  const api = {
    session: {
      decodeSessionToken: async (token) => {
        if (token === "forged") throw Error("Invalid signature");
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
          accessToken: "online",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: state.role === "owner",
              email_verified: true,
            },
            associated_user_scope:
              state.role === "viewer"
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
  const shopify = {
    variant: {
      id: "gid://shopify/ProductVariant/11",
      requiresComponents: false,
      productVariantComponents: { nodes: [] },
      productParents: { nodes: [], pageInfo: { hasNextPage: false } },
      product: {
        id: "gid://shopify/Product/1",
        requiresSellingPlan: false,
        hasVariantsThatRequiresComponents: false,
        bundleComponents: { nodes: [] },
        tags: [],
        productType: "",
        metafields: { nodes: [] },
      },
    },
    publications: [app("Online Store", "online_store")],
    // Company location catalogs of the shop (the `catalogs` query).
    catalogs: [],
    scope: true,
    // false: the B2B read is refused (staff may not view companies).
    b2bScope: true,
    location: {
      id: "gid://shopify/CompanyLocation/5",
      name: "Lyon",
      company: {
        id: "gid://shopify/Company/3",
        name: "Atelier Nord",
        mainContact: {
          id: "gid://shopify/CompanyContact/4",
          customer: { id: "gid://shopify/Customer/77" },
        },
      },
      roleAssignments: {
        nodes: [
          {
            companyContact: {
              id: "gid://shopify/CompanyContact/4",
              customer: { id: "gid://shopify/Customer/77" },
            },
          },
        ],
      },
      // An active catalog without a publication sells what the channel sells.
      catalogs: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            id: "gid://shopify/CompanyLocationCatalog/1",
            status: "ACTIVE",
            publication: null,
          },
        ],
      },
    },
    // Publications of the product to company location catalogs.
    b2bPublished: [],
    drafts: [],
    draftAnswer: "ok",
  };
  const calls = [];
  const names = () => calls.map(({ name }) => name);
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  const denied = () =>
    Response.json({ errors: [{ extensions: { code: "ACCESS_DENIED" } }] });
  globalThis.fetch = async (url, { body }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
    const name = /^\s*(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
    calls.push({ name, variables });
    const data = (value) => Response.json({ data: value });
    switch (name) {
      case "ChannelsInspect":
        return data({ productVariant: shopify.variant });
      case "ChannelsPublications": {
        if (!shopify.scope) return denied();
        // Product.resourcePublicationsV2: "When not specified, defaults to
        // APP", and onlyPublished defaults to true.
        assert.match(
          query,
          /resourcePublicationsV2\(first:50,onlyPublished:false\)/,
        );
        assert.doesNotMatch(query, /publication\{id name/);
        return data({
          product: {
            id: variables.id,
            resourcePublicationsV2: {
              pageInfo: { hasNextPage: Boolean(shopify.more) },
              nodes: shopify.publications.filter(
                ({ publication }) =>
                  publication.catalog?.__typename !== "CompanyLocationCatalog",
              ),
            },
          },
        });
      }
      case "ChannelsB2b":
        if (!shopify.b2bScope) return denied();
        assert.match(query, /catalogType:COMPANY_LOCATION/);
        assert.match(query, /catalogs\(first:50,type:COMPANY_LOCATION\)/);
        return data({
          product: {
            id: variables.id,
            resourcePublicationsV2: {
              pageInfo: { hasNextPage: false },
              nodes: shopify.publications.filter(
                ({ publication }) =>
                  publication.catalog?.__typename === "CompanyLocationCatalog",
              ),
            },
          },
          catalogs: {
            pageInfo: { hasNextPage: false },
            nodes: shopify.catalogs,
          },
        });
      case "ChannelsLocation":
        if (!shopify.scope) return denied();
        return data({
          companyLocation: shopify.location,
          productVariant: {
            product: {
              id: "gid://shopify/Product/1",
              resourcePublicationsV2: {
                pageInfo: { hasNextPage: false },
                nodes: shopify.b2bPublished,
              },
            },
          },
        });
      case "ChannelsCompanies":
        return data({
          companyLocations: {
            nodes: [
              {
                id: "gid://shopify/CompanyLocation/5",
                name: "Lyon",
                company: { name: "Atelier Nord" },
              },
            ],
          },
        });
      case "ChannelsDraft": {
        shopify.onDraft?.(variables);
        if (shopify.draftAnswer === "denied") return denied();
        if (shopify.draftAnswer === "rejected")
          return data({
            draftOrderCreate: {
              draftOrder: null,
              userErrors: [
                { field: ["lineItems", "0"], message: "Variant unavailable" },
              ],
            },
          });
        const draft = {
          id: "gid://shopify/DraftOrder/" + (shopify.drafts.length + 1),
          name: "#D" + (shopify.drafts.length + 1),
          tags: variables.input.tags,
          status: "OPEN",
          email: "buyer@example.test",
          order: null,
          lineItems: {
            nodes: variables.input.lineItems.map((line) => ({
              quantity: line.quantity,
              variant: { id: line.variantId },
            })),
          },
        };
        shopify.drafts.push(draft);
        // Shopify created it, but the answer never arrives.
        if (shopify.draftAnswer === "lost") throw Error("socket hang up");
        return data({
          draftOrderCreate: { draftOrder: draft, userErrors: [] },
        });
      }
      case "ChannelsDraftRead":
        return data({
          draftOrder: shopify.drafts.find(({ id }) => id === variables.id),
        });
      case "ChannelsWholesaleDraft":
      case "ChannelsWholesaleDraftMail":
        return data({
          shop: { name: "Demo" },
          draftOrder:
            shopify.drafts.find(({ id }) => id === variables.id) ?? null,
        });
      case "ChannelsWholesaleOrder":
      case "ChannelsWholesaleOrderMail":
        return data({
          shop: { name: "Demo" },
          order: shopify.orders?.[variables.id] ?? null,
        });
      case "ChannelsWholesaleDelete": {
        shopify.onDelete?.(variables);
        const at = shopify.drafts.findIndex(
          ({ id }) => id === variables.input.id,
        );
        if (shopify.deleteAnswer === "refused")
          return data({
            draftOrderDelete: {
              deletedId: null,
              userErrors: [{ field: null, message: "Checkout in progress" }],
            },
          });
        if (at >= 0) shopify.drafts.splice(at, 1);
        if (shopify.deleteAnswer === "lost") throw Error("socket hang up");
        return data({
          draftOrderDelete: {
            deletedId: at >= 0 ? variables.input.id : null,
            userErrors:
              at >= 0
                ? []
                : [{ field: null, message: "Draft order not found" }],
          },
        });
      }
      case "ChannelsDraftFind":
        return data({
          draftOrders: {
            nodes: shopify.drafts.filter(({ tags }) =>
              tags.includes(variables.query.slice(4)),
            ),
          },
        });
    }
    // Built-in worker and admin reads. Empty answers keep them quiet.
    if (/webhookSubscriptions/.test(query))
      return data({
        webhookSubscriptions: {
          nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
        },
      });
    if (/accessScopes/.test(query))
      return data({ currentAppInstallation: { accessScopes: [] } });
    if (/productVariants/.test(query))
      return data({
        shop: { currencyCode: "EUR" },
        productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
      });
    throw Error("Unexpected Shopify request " + name);
  };
  const sent = [];
  const mailer = { status: 200 };
  const built = build(env, () => api, {
    features: loaded,
    deliver: async (url, options) => {
      assert.equal(url, "https://api.resend.com/emails");
      sent.push(JSON.parse(options.body));
      return mailer.status === 200
        ? Response.json({ id: "mail-" + sent.length })
        : new Response("{}", { status: mailer.status });
    },
  });
  const { d } = built;
  d.run(
    // dirty=0: the built-in catalog sync is not what these tests exercise.
    "insert into stores(shop,token,dirty) values(?,?,0)",
    shop,
    v.seal(shop, {
      accessToken: "offline",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  const add = (id, values = {}) => {
    const row = {
      title: "Lamp " + id,
      url: "https://" + shop + "/products/lamp",
      stock: 0,
      policy: "DENY",
      plan: null,
      eta: null,
      ...values,
    };
    d.run(
      "insert into items(shop,id,title,url,stock,policy,plan,eta,product_gid) values(?,?,?,?,?,?,?,?,?)",
      shop,
      id,
      row.title,
      row.url,
      row.stock,
      row.policy,
      row.plan,
      row.eta,
      "gid://shopify/Product/1",
    );
  };
  add("11"); // sold out, no offer yet
  add("12", { plan: "900", eta: "2027-03-01" }); // live preorder
  add("13", { stock: 4 }); // in stock
  const admin = (body, token = "t") => {
    const call = request(built.app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  const pos = (path, body, token = sessionToken()) => {
    const call = request(built.app).post("/f/channels/pos/" + path);
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  const hook = (topic, payload) =>
    request(built.app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", randomUUID())
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", "signed")
      .send(payload);
  return {
    ...built,
    env,
    v,
    state,
    shopify,
    calls,
    names,
    sent,
    mailer,
    admin,
    pos,
    hook,
  };
}
function silence(t) {
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, () => {});
}

test("rules: what each channel, catalog and bundle fact turns into", () => {
  const online = { kind: "online", label: "Online Store" };
  const pos = { kind: "pos", label: "Point of Sale" };
  const b2b = { kind: "b2b", label: "Wholesale EU" };
  const codes = (facts) =>
    assess({ phase: "before", planOnly: false, bundle: {}, ...facts })
      .warnings.map(({ code, severity }) => severity + ":" + code)
      .join(" ");
  const listed = (...entries) => ({
    publications: { truncated: false, entries },
  });
  // Online Store only: nothing to say.
  const clear = assess({
    phase: "before",
    planOnly: false,
    bundle: {},
    ...listed(online),
  });
  assert.deepEqual(clear.warnings, []);
  assert.equal(clear.attention, false);
  // Before go-live the other channels will lose the product.
  assert.equal(
    codes(listed(online, pos, { kind: "shop", label: "Shop" })),
    "warning:channel_loss info:pos_handoff",
  );
  assert.deepEqual(
    assess({
      phase: "before",
      bundle: {},
      ...listed(pos, { kind: "app", label: "Facebook & Instagram" }),
    }).warnings[0].names,
    ["Point of Sale", "Facebook & Instagram"],
  );
  // Live and no longer plan-only: buyable elsewhere without the terms.
  assert.equal(
    codes({ phase: "live", planOnly: false, ...listed(online, pos) }),
    "critical:sold_without_terms info:pos_handoff",
  );
  assert.equal(codes({ phase: "live", planOnly: true, ...listed(online) }), "");
  // A B2B catalog sells it as an ordinary purchase too, and a recorded
  // wholesale decision does not make that go away.
  for (const b2bMode of [null, "excluded", "draft"]) {
    const open = assess({
      phase: "live",
      planOnly: false,
      bundle: {},
      b2bMode,
      ...listed(online, b2b),
    });
    assert.deepEqual(open.warnings[0], {
      code: "sold_without_terms",
      severity: "critical",
      names: ["Wholesale EU"],
    });
    assert.equal(open.attention, true, String(b2bMode));
  }
  assert.deepEqual(
    assess({
      phase: "live",
      planOnly: false,
      bundle: {},
      ...listed(online, pos, b2b),
    }).warnings[0].names,
    ["Point of Sale", "Wholesale EU"],
  );
  // While Shopify limits the product to its purchase option, a decided
  // catalog needs no attention.
  const limited = assess({
    phase: "live",
    planOnly: true,
    bundle: {},
    b2bMode: "excluded",
    ...listed(online, b2b),
  });
  assert.deepEqual(
    limited.warnings.map(({ code }) => code),
    ["b2b_excluded"],
  );
  assert.equal(limited.attention, false);
  // B2B needs a decision, and a recorded decision turns it into a note.
  assert.equal(codes(listed(online, b2b)), "warning:b2b_undecided");
  assert.equal(
    codes({ b2bMode: "excluded", ...listed(online, b2b) }),
    "info:b2b_excluded",
  );
  assert.equal(
    codes({ b2bMode: "draft", ...listed(online, b2b) }),
    "info:b2b_draft",
  );
  // Without read_publications the merchant is told, not reassured.
  // Nor is a B2B read that failed, or a list that was cut short.
  assert.equal(codes({ publications: null }), "warning:publications_unknown");
  assert.equal(
    codes({
      publications: { truncated: false, entries: [online], b2b: "unknown" },
    }),
    "warning:b2b_unknown",
  );
  assert.equal(
    codes({
      publications: { truncated: true, entries: [online], b2b: "read" },
    }),
    "warning:publications_truncated",
  );
  for (const facts of [
    { publications: null },
    { publications: { truncated: false, entries: [online], b2b: "unknown" } },
    { publications: { truncated: true, entries: [online] } },
  ])
    assert.equal(
      assess({ phase: "before", planOnly: false, bundle: {}, ...facts })
        .attention,
      true,
    );
  assert.equal(
    codes({
      ...listed(online),
      bundle: { parent: true, componentOf: 2, apps: ["Bundler"] },
    }),
    "warning:bundle_parent warning:bundle_component warning:bundle_app",
  );
  // The digest binds an acknowledgement to exactly these warnings.
  assert.notEqual(
    assess({ phase: "before", bundle: {}, ...listed(online, pos) }).digest,
    assess({ phase: "before", bundle: {}, ...listed(online, b2b) }).digest,
  );
  assert.deepEqual(classify(app("Shop", "shop")), {
    kind: "shop",
    label: "Shop",
  });
  assert.equal(classify(app("Point of Sale", "unknown")).kind, "pos");
  assert.equal(classify(app("TikTok", "tiktok")).kind, "app");
  assert.equal(classify(company("Wholesale EU")).kind, "b2b");
  assert.deepEqual(
    bundleApps({
      tags: ["summer"],
      productType: "Gift",
      metafields: { nodes: [{ namespace: "simple_bundles" }] },
    }),
    ["Simple Bundles & Kits"],
  );
  assert.deepEqual(bundleApps({ tags: ["bundle"], metafields: null }), []);
});

test("every string ships in English, French and Spanish", () => {
  const shape = (value) =>
    typeof value === "string"
      ? [...value.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort()
      : Object.fromEntries(
          Object.entries(value).map(([key, inner]) => [key, shape(inner)]),
        );
  assert.deepEqual(languages, ["en", "fr", "es"]);
  // Same keys and the same placeholders in every language.
  for (const code of ["fr", "es"]) {
    assert.deepEqual(shape(strings[code]), shape(strings.en), code);
    for (const [key, text] of Object.entries(strings[code].warnings))
      assert.notEqual(text, strings.en.warnings[key], code + " " + key);
  }
  // Every code the rules can emit has a text.
  const all = [
    assess({ phase: "before", bundle: {}, publications: null }),
    assess({
      phase: "before",
      bundle: {},
      publications: { truncated: false, entries: [], b2b: "unknown" },
    }),
    assess({
      phase: "live",
      planOnly: false,
      bundle: { parent: true, componentOf: 1, apps: ["x"] },
      publications: {
        truncated: true,
        entries: [
          { kind: "pos", label: "p" },
          { kind: "b2b", label: "b" },
        ],
      },
    }),
    ...["excluded", "draft"].map((b2bMode) =>
      assess({
        phase: "before",
        b2bMode,
        bundle: {},
        publications: {
          truncated: false,
          entries: [
            { kind: "pos", label: "p" },
            { kind: "b2b", label: "b" },
          ],
        },
      }),
    ),
  ].flatMap(({ warnings }) => warnings.map(({ code }) => code));
  assert.deepEqual(
    [...new Set(all)].sort(),
    Object.keys(strings.en.warnings).sort(),
  );
});

test("a channel check warns before go-live and can be acknowledged", async (t) => {
  silence(t);
  const f = fixture(t);
  f.shopify.publications = [
    app("Online Store", "online_store"),
    app("Point of Sale", "pos"),
    app("Shop", "shop"),
    company("Wholesale EU"),
  ];
  f.shopify.variant.productParents.nodes = [{ id: "gid://shopify/Product/8" }];
  await f.admin({ action: "channelsCheck", id: "11" }, null).expect(401);
  await f.admin({ action: "channelsCheck", id: "11" }, "forged").expect(401);
  await f.admin({ action: "channelsCheck", id: "x" }).expect(400);
  await f.admin({ action: "channelsCheck", id: "999" }).expect(404);
  const { body } = await f
    .admin({ action: "channelsCheck", id: "11" })
    .expect(200);
  assert.equal(body.ok, true);
  assert.deepEqual(
    body.check.warnings.map(({ code }) => code),
    ["channel_loss", "pos_handoff", "b2b_undecided", "bundle_component"],
  );
  assert.deepEqual(body.check.warnings[0].names, ["Point of Sale", "Shop"]);
  assert.equal(body.check.phase, "before");
  assert.equal(body.check.acknowledged, false);
  assert.equal(clearance(f.d, shop, "11"), false);
  // Only the warnings that were shown can be acknowledged.
  assert.deepEqual(
    (
      await f
        .admin({
          action: "channelsAcknowledge",
          id: "11",
          digest: "A".repeat(43),
        })
        .expect(200)
    ).body,
    { ok: false, reason: "stale" },
  );
  await f
    .admin({
      action: "channelsAcknowledge",
      id: "11",
      digest: body.check.digest,
    })
    .expect(200, { ok: true });
  assert.equal(clearance(f.d, shop, "11"), true);
  // A check that is too old no longer clears an offer.
  assert.equal(clearance(f.d, shop, "11", Date.now() + 2 * day), false);
  // The dashboard shows the remembered result.
  const load = (await f.admin({ action: "load" }).expect(200)).body.features
    .channels;
  assert.equal(load.canEdit, true);
  assert.equal(load.checks[0].id, "11");
  assert.equal(load.checks[0].check.acknowledged, true);
  assert.deepEqual(
    load.offers.map(({ id, check }) => [id, check]),
    [["12", null]],
  );
  assert.deepEqual(Object.keys(load.text), ["en", "fr", "es"]);
  // New facts void the acknowledgement.
  f.shopify.publications.push(app("TikTok", "tiktok"));
  const again = (await f.admin({ action: "channelsCheck", id: "11" })).body
    .check;
  assert.equal(again.acknowledged, false);
  assert.equal(clearance(f.d, shop, "11"), false);
});

test("roles: any staff may check, only editors may decide", async (t) => {
  silence(t);
  const f = fixture(t, { role: "viewer" });
  // Missing read_publications is reported, the bundle check still runs.
  f.shopify.scope = false;
  f.shopify.variant.requiresComponents = true;
  const { body } = await f
    .admin({ action: "channelsCheck", id: "12" })
    .expect(200);
  assert.deepEqual(
    body.check.warnings.map(({ code }) => code),
    ["publications_unknown", "bundle_parent"],
  );
  assert.equal(body.check.phase, "live");
  for (const blocked of [
    { action: "channelsAcknowledge", id: "12", digest: body.check.digest },
    { action: "channelsB2bSet", id: "12", mode: "draft" },
    { action: "channelsCompanies", query: "" },
    {
      action: "channelsDraftCreate",
      key: randomUUID(),
      id: "12",
      quantity: 1,
      location: "gid://shopify/CompanyLocation/5",
    },
  ])
    await f.admin(blocked).expect(403, { error: "staff_access" });
  assert.equal(f.names().includes("ChannelsDraft"), false);
});

test("a live offer sold elsewhere without terms is flagged by the worker", async (t) => {
  silence(t);
  const f = fixture(t);
  f.shopify.publications = [
    app("Online Store", "online_store"),
    app("Point of Sale", "pos"),
  ];
  await f.work();
  const check = (await f.admin({ action: "load" })).body.features.channels
    .offers[0].check;
  assert.deepEqual(
    check.warnings.map(({ code, severity }) => [code, severity]),
    [
      ["sold_without_terms", "critical"],
      ["pos_handoff", "info"],
    ],
  );
  // Fresh results are not requested again on the next pass.
  const before = f.names().filter((name) => name === "ChannelsInspect").length;
  assert.equal(before, 1);
  await f.work();
  assert.equal(
    f.names().filter((name) => name === "ChannelsInspect").length,
    before,
  );
});

test("a saved draft is checked by the worker before it goes live", async (t) => {
  silence(t);
  const f = fixture(t);
  f.shopify.publications = [
    app("Online Store", "online_store"),
    app("Point of Sale", "pos"),
    company("Wholesale EU"),
  ];
  const save = (id, revision, name) =>
    f.d.run(
      "insert into draft_history(shop,id,revision,name,date,saved,fingerprint) values(?,?,?,?,'2027-03-01',?,'x')",
      shop,
      id,
      revision,
      name,
      Date.now(),
    );
  save("11", 1, "Spring preorder");
  // A deleted draft (its latest revision has no name) is not an offer.
  save("13", 1, "Old");
  save("13", 2, "");
  f.d.run("update items set plan=null,eta=null where id='12'");
  await f.work();
  const inspected = () =>
    f.calls
      .filter(({ name }) => name === "ChannelsInspect")
      .map(({ variables }) => variables.id);
  assert.deepEqual(inspected(), ["gid://shopify/ProductVariant/11"]);
  // Nobody pressed Check: the warning is already on the dashboard.
  const load = (await f.admin({ action: "load" })).body.features.channels;
  assert.deepEqual(
    load.checks.map(({ id }) => id),
    ["11"],
  );
  assert.equal(load.checks[0].check.phase, "before");
  assert.equal(load.checks[0].check.acknowledged, false);
  assert.deepEqual(
    load.checks[0].check.warnings.map(({ code }) => code),
    ["channel_loss", "pos_handoff", "b2b_undecided"],
  );
  assert.equal(clearance(f.d, shop, "11"), false);
  // Fresh results are not requested again.
  await f.work();
  assert.equal(inspected().length, 1);
  // Once the offer is live, the stored "before" result is replaced on the
  // next pass instead of after six hours.
  f.d.run("update items set plan='901',eta='2027-03-01' where id='11'");
  await f.work();
  assert.equal(inspected().length, 2);
  assert.equal(
    (await f.admin({ action: "load" })).body.features.channels.offers[0].check
      .warnings[0].code,
    "sold_without_terms",
  );
  // A variant Shopify no longer has is recorded once, in its own phase.
  save("13", 3, "Again");
  f.shopify.variant = null;
  await f.work();
  await f.work();
  assert.equal(inspected().length, 3);
  assert.equal(
    JSON.parse(
      f.d.one("select result from channels_checks where id='13'").result,
    ).phase,
    "before",
  );
  // ... and is never a clearance to publish.
  assert.deepEqual(clearanceState(f.d, shop, "13"), {
    ok: false,
    reason: "missing",
  });
});

test("B2B: a wholesale preorder becomes one draft order with the ship date", async (t) => {
  silence(t);
  const f = fixture(t);
  const key = randomUUID();
  const draft = (extra = {}) =>
    f.admin({
      action: "channelsDraftCreate",
      key,
      id: "12",
      quantity: 6,
      location: "gid://shopify/CompanyLocation/5",
      locale: "fr",
      ...extra,
    });
  // The merchant must first decide that wholesale buyers use draft orders.
  await draft().expect(200, { ok: false, reason: "b2b_mode" });
  await f
    .admin({ action: "channelsB2bSet", id: "12", mode: "nope" })
    .expect(400);
  await f
    .admin({ action: "channelsB2bSet", id: "12", mode: "draft" })
    .expect(200, { ok: true, mode: "draft" });
  // No live offer, no draft.
  await f.admin({ action: "channelsB2bSet", id: "11", mode: "draft" });
  await draft({ id: "11" }).expect(200, { ok: false, reason: "no_offer" });
  // The body cannot name the company or the contact.
  await draft({ companyId: "gid://shopify/Company/666" }).expect(400);
  await draft({ location: "gid://shopify/Customer/5" }).expect(400);
  await draft({ quantity: 0 }).expect(400);
  assert.equal(f.names().includes("ChannelsDraft"), false);

  const { body } = await draft().expect(200);
  assert.equal(body.ok, true);
  assert.deepEqual(
    { ...body.draft, created: 0 },
    { key, id: "12", state: "created", name: "#D1", quantity: 6, created: 0 },
  );
  const sentDraft = f.calls.find(({ name }) => name === "ChannelsDraft");
  const input = sentDraft.variables.input;
  assert.deepEqual(input.purchasingEntity, {
    purchasingCompany: {
      companyId: "gid://shopify/Company/3",
      companyContactId: "gid://shopify/CompanyContact/4",
      companyLocationId: "gid://shopify/CompanyLocation/5",
    },
  });
  assert.deepEqual(input.lineItems, [
    {
      variantId: "gid://shopify/ProductVariant/12",
      quantity: 6,
      customAttributes: [
        { key: "Précommande", value: "Expédition à partir du 2027-03-01" },
        { key: "_prestockit_offer", value: "900" },
      ],
    },
  ]);
  assert.equal(input.tags[0], "prestockit-preorder");
  assert.match(input.tags[1], /^psk-[0-9a-f]{24}$/);
  // Intent, write, confirmation by reading.
  assert.deepEqual(
    f.names().filter((name) => name.startsWith("ChannelsDraft")),
    ["ChannelsDraft", "ChannelsDraftRead"],
  );
  // The row holds no company, contact or buyer value.
  const row = f.d.one("select * from channels_drafts");
  assert.doesNotMatch(JSON.stringify(row), /Company|Contact/);
  // The same key answers again without a second write.
  assert.equal((await draft().expect(200)).body.draft.name, "#D1");
  const changed = (await draft({ quantity: 7 }).expect(200)).body;
  assert.equal(changed.reason, "changed");
  assert.equal(changed.draft.name, "#D1");
  assert.equal(f.shopify.drafts.length, 1);
  const load = (await f.admin({ action: "load" })).body.features.channels;
  assert.equal(load.offers[0].b2b, "draft");
  assert.equal(load.drafts[0].name, "#D1");
  assert.deepEqual(
    (await f.admin({ action: "channelsCompanies", query: "atel" })).body,
    {
      ok: true,
      locations: [
        { id: "gid://shopify/CompanyLocation/5", label: "Atelier Nord · Lyon" },
      ],
    },
  );
});

test("B2B: an unconfirmed draft order write is never repeated", async (t) => {
  silence(t);
  const f = fixture(t);
  await f.admin({ action: "channelsB2bSet", id: "12", mode: "draft" });
  const draft = (key) =>
    f.admin({
      action: "channelsDraftCreate",
      key,
      id: "12",
      quantity: 2,
      location: "gid://shopify/CompanyLocation/5",
    });
  const writes = () =>
    f.names().filter((name) => name === "ChannelsDraft").length;

  // 1. The answer is lost after Shopify created the draft.
  const lost = randomUUID();
  f.shopify.draftAnswer = "lost";
  const first = (await draft(lost).expect(200)).body;
  assert.equal(first.ok, false);
  assert.equal(first.reason, "pending");
  assert.equal(writes(), 1);
  f.shopify.draftAnswer = "ok";
  // Asking again reads by the recorded tag. It does not write.
  const second = (await draft(lost).expect(200)).body;
  assert.equal(second.ok, true);
  assert.equal(second.draft.name, "#D1");
  assert.equal(writes(), 1);
  assert.equal(f.shopify.drafts.length, 1);

  // 2. The answer is lost and Shopify never created it: the worker
  //    reconciles by reading, and gives up after the index has caught up.
  const never = randomUUID();
  f.shopify.draftAnswer = "lost";
  await draft(never);
  f.shopify.drafts.pop();
  f.shopify.draftAnswer = "ok";
  assert.equal(writes(), 2);
  f.d.run(
    "update channels_drafts set created=created-60000 where key=?",
    never,
  );
  await f.work();
  assert.equal(
    f.d.one("select state from channels_drafts where key=?", never).state,
    "pending",
  );
  f.d.run(
    "update channels_drafts set created=created-16*60000 where key=?",
    never,
  );
  await f.work();
  assert.equal(
    f.d.one("select state from channels_drafts where key=?", never).state,
    "absent",
  );
  assert.equal((await draft(never)).body.reason, "absent");
  assert.equal(writes(), 2);

  // 3. A reloaded page has lost its key. A new key for the same variant
  //    does not get past the unanswered request: it is reconciled by
  //    reading and reported, and nothing is written.
  const open = randomUUID();
  f.shopify.draftAnswer = "lost";
  await draft(open);
  assert.equal(writes(), 3);
  f.shopify.draftAnswer = "ok";
  const hidden = f.shopify.drafts.pop(); // not in Shopify's search yet
  const blocked = (await draft(randomUUID()).expect(200)).body;
  assert.equal(blocked.ok, false);
  assert.equal(blocked.reason, "pending");
  assert.equal(blocked.draft.key, open);
  assert.equal(writes(), 3);
  // The dashboard lists the unanswered request first.
  const listed = (await f.admin({ action: "load" })).body.features.channels
    .drafts;
  assert.deepEqual(
    [listed[0].key, listed[0].state, listed[0].id, listed[0].quantity],
    [open, "pending", "12", 2],
  );
  // The same key with another quantity is refused and stays open.
  const other = (
    await f
      .admin({
        action: "channelsDraftCreate",
        key: open,
        id: "12",
        quantity: 1,
        location: "gid://shopify/CompanyLocation/5",
      })
      .expect(200)
  ).body;
  assert.equal(other.reason, "changed");
  assert.equal(other.draft.state, "pending");
  assert.equal(writes(), 3);
  // Shopify's index catches up: the earlier draft is reported, not a new one.
  f.shopify.drafts.push(hidden);
  const fresh = randomUUID();
  const earlier = (await draft(fresh).expect(200)).body;
  assert.equal(earlier.ok, false);
  assert.equal(earlier.reason, "earlier");
  assert.deepEqual(
    [earlier.draft.key, earlier.draft.state, earlier.draft.name],
    [open, "created", hidden.name],
  );
  assert.equal(writes(), 3);
  // With nothing open, a deliberate second draft goes through.
  assert.equal((await draft(fresh).expect(200)).body.ok, true);
  assert.equal(writes(), 4);

  // 4. A definite refusal leaves nothing behind.
  f.shopify.draftAnswer = "rejected";
  const rejected = randomUUID();
  assert.equal((await draft(rejected)).body.reason, "rejected");
  assert.equal((await draft(rejected)).body.reason, "rejected");
  f.shopify.draftAnswer = "denied";
  const denied = randomUUID();
  assert.deepEqual((await draft(denied)).body, { ok: false, reason: "scope" });
  assert.equal(
    f.d.one("select count(*) n from channels_drafts where key=?", denied).n,
    0,
  );
  // A company location with nobody to order for it cannot receive a draft.
  f.shopify.location.company.mainContact = null;
  f.shopify.location.roleAssignments = { nodes: [] };
  const writesBefore = writes();
  assert.deepEqual((await draft(randomUUID())).body, {
    ok: false,
    reason: "contact",
  });
  assert.equal(writes(), writesBefore);
});

function publishPosPlans(d) {
  d.run(
    `update items set product_gid='gid://shopify/Product/'||id,policy='CONTINUE',planonly=1,
        variant_count=1,has_group=1,groupid='g'||id where shop=? and plan is not null`,
    shop,
  );
  d.run(
    `insert or ignore into catalog_meta(shop,id,template,group_ref)
         select shop,id,'product',groupid from items where shop=? and plan is not null`,
    shop,
  );
  d.run(
    "insert or ignore into protections select shop,id from items where shop=? and plan is not null",
    shop,
  );
}
function posFixture(t, options) {
  const f = fixture(t, options);
  const now = Date.now();
  f.d.run("insert into catalog_health values(?,?,?,'ready')", shop, now, now);
  publishPosPlans(f.d);
  return f;
}

test("POS: stale stock and pending plan changes never collect an address", async (t) => {
  silence(t);
  const f = posFixture(t);
  const alert = () =>
    f.pos("alert", { variant: "11", email: inbox, consent: true });
  f.d.run("update stores set dirty=1");
  assert.notEqual(
    (await f.pos("offer", { variant: "11" })).body.state,
    "waitlist",
  );
  await alert().expect(409);
  f.d.run("update stores set dirty=0");
  f.d.run("update items set stock=null where id='11'");
  await alert().expect(409);
  f.d.run("update items set stock=0 where id='11'");
  f.d.run(
    "insert into pending_plans(shop,id,created) values(?,'11',?)",
    shop,
    Date.now(),
  );
  await alert().expect(409);
  f.d.run("delete from pending_plans");
  f.d.run("update catalog_health set completed=completed-660000");
  await alert().expect(409);
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
});

test("POS: a held signup explicitly requires buyer confirmation", async (t) => {
  silence(t);
  const loaded = (await loadFeatures(new URL("..", import.meta.url))).filter(
    ({ name }) => name === "channels" || name === "signup",
  );
  const f = posFixture(t, { loaded, extra: { FEATURE_SIGNUP: "1" } });
  f.d.run(
    "insert into signup_settings(shop,confirm,updated) values(?,'eu',1)",
    shop,
  );
  await f
    .pos("alert", { variant: "11", email: inbox, consent: true })
    .expect(202, { accepted: true, confirm: true });
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
});

test("POS: expired or unprotected preorders cannot be offered or emailed", async (t) => {
  silence(t);
  const f = posFixture(t);
  const send = () =>
    f.pos("handoff", {
      variant: "12",
      email: inbox,
      consent: true,
      key: randomUUID(),
    });
  f.d.run(
    "insert into end_schedule(shop,id,plan,ends) values(?,'12','900',?)",
    shop,
    Date.now() - 1000,
  );
  await send().expect(409);
  assert.notEqual(
    (await f.pos("offer", { variant: "12" })).body.state,
    "preorder",
  );
  f.d.run("delete from end_schedule");
  f.d.run("delete from protections");
  await send().expect(409);
  assert.equal(f.sent.length, 0);
});

test("POS: a QR link cannot open an unprotected offer or use stale stock", async (t) => {
  silence(t);
  const f = posFixture(t);
  const make = () =>
    f.pos("link", { variant: "12", key: randomUUID(), quantity: 1 });
  const made = await make().expect(200);
  const path = new URL(made.body.url).pathname;
  for (const sql of ["update stores set dirty=1", "delete from protections"]) {
    f.d.run(sql);
    assert.equal((await f.pos("offer", { variant: "12" })).body.link, false);
    await make().expect(409);
    const ended = await request(f.app).get(path).expect(410);
    assert.doesNotMatch(ended.text, /<form/);
    f.d.run("update stores set dirty=0");
  }
});

test("POS: the session token is the only authority", async (t) => {
  silence(t);
  const f = posFixture(t);
  const body = { variant: "12" };
  await f.pos("offer", body, null).expect(401, { error: "session" });
  await f.pos("offer", body, "not-a-token").expect(401);
  await f.pos("offer", body, sessionToken({}, "other-secret")).expect(401);
  await f.pos("offer", body, sessionToken({ aud: "another-app" })).expect(401);
  await f
    .pos(
      "offer",
      body,
      sessionToken({ exp: Math.floor(Date.now() / 1000) - 60 }),
    )
    .expect(401);
  // `sub` is read, not validated (Shopify's ID token page).
  await f.pos("offer", body, sessionToken({ sub: undefined })).expect(200);
  await f
    .pos(
      "offer",
      body,
      sessionToken({ iss: "https://evil.myshopify.com/admin" }),
    )
    .expect(401);
  await f
    .pos("offer", body, sessionToken({ dest: "https://evil.example" }))
    .expect(401);
  // A valid token for a shop that never installed the app.
  await f
    .pos(
      "offer",
      body,
      sessionToken({
        dest: "https://other.myshopify.com",
        iss: "https://other.myshopify.com/admin",
      }),
    )
    .expect(403, { error: "shop" });
  // The body cannot choose the shop.
  await f.pos("offer", { ...body, shop: "other.myshopify.com" }).expect(400);
  // An "alg: none" token is refused.
  const none =
    Buffer.from('{"alg":"none"}').toString("base64url") +
    "." +
    sessionToken().split(".")[1] +
    "." +
    "A".repeat(43);
  await f.pos("offer", body, none).expect(401);
  assert.equal(verifySession(f.env, "Bearer " + sessionToken()).shop, shop);
  // Preflight for the extension's fetch.
  const preflight = await request(f.app)
    .options("/f/channels/pos/offer")
    .expect(204);
  assert.equal(preflight.get("access-control-allow-origin"), "*");
  assert.match(preflight.get("access-control-allow-headers"), /authorization/);
  await request(f.app).get("/f/channels/pos/offer").expect(405);

  const offer = await f.pos("offer", body).expect(200);
  assert.deepEqual(offer.body, {
    state: "preorder",
    title: "Lamp 12",
    eta: "2027-03-01",
    url: "https://" + shop + "/products/lamp?variant=12",
    mail: true,
    link: true,
    max: 99,
  });
  assert.equal(offer.get("x-robots-tag"), "noindex");
  assert.equal(
    (await f.pos("offer", { variant: "11" })).body.state,
    "waitlist",
  );
  assert.equal((await f.pos("offer", { variant: "13" })).body.state, "none");
  assert.deepEqual((await f.pos("offer", { variant: "404" })).body, {
    state: "none",
    title: null,
    eta: null,
    url: null,
    mail: true,
    link: false,
    max: 99,
  });
});

test("POS: staff register a customer for a restock alert", async (t) => {
  silence(t);
  const f = posFixture(t);
  const alert = (extra = {}) =>
    f.pos("alert", { variant: "11", email: inbox, consent: true, ...extra });
  await alert({ consent: false }).expect(400, { error: "input" });
  await alert({ consent: undefined }).expect(400);
  await alert({ email: "not-an-email" }).expect(400);
  await alert({ variant: "13" }).expect(409, { error: "unavailable" }); // in stock
  await alert({ variant: "12" }).expect(409); // live preorder, not a waitlist
  // Outside production only the QA inbox may be registered.
  await alert({ email: "buyer@example.test" }).expect(403, {
    error: "test_inbox",
  });
  assert.equal(f.d.one("select count(*) n from alerts").n, 0);
  await alert({ locale: "fr-CA" }).expect(202, { accepted: true });
  // It is an ordinary built-in alert: sealed, with the usual digest, so the
  // built-in sending, erasure, retention and export all cover it.
  const row = f.d.one("select * from alerts");
  assert.equal(row.id, "11");
  assert.equal(row.recipient, recipientDigest(f.env.DATA_KEY, shop, inbox));
  assert.equal(f.v.open(shop, row.email), inbox);
  assert.doesNotMatch(JSON.stringify(row), /qa@example/);
  // A second registration answers the same and adds nothing.
  await alert().expect(202, { accepted: true });
  assert.equal(f.d.one("select count(*) n from alerts").n, 1);
  // Nothing of this feature stored the address.
  assert.equal(f.d.one("select count(*) n from channels_handoffs").n, 0);
});

test("POS: a preorder is handed off by one emailed link", async (t) => {
  silence(t);
  const f = posFixture(t);
  const key = randomUUID();
  const handoff = (extra = {}) =>
    f.pos("handoff", {
      variant: "12",
      email: inbox,
      consent: true,
      locale: "es",
      key,
      ...extra,
    });
  await handoff({ key: "1" }).expect(400);
  await handoff({ consent: false }).expect(400);
  await handoff({ variant: "11" }).expect(409, { error: "unavailable" });
  await handoff({ email: "buyer@example.test" }).expect(403, {
    error: "test_inbox",
  });
  assert.equal(f.sent.length, 0);
  await handoff().expect(200, { state: "sent" });
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].to, [inbox]);
  assert.equal(f.sent[0].subject, "Tu enlace de preventa para Lamp 12");
  // The emailed link is the hand-off link, which carries the choice.
  assert.match(
    f.sent[0].text,
    /https:\/\/test\.invalid\/f\/channels\/h\/[\w-]{16}\n/,
  );
  assert.match(f.sent[0].text, /2027-03-01/);
  // Once accepted, the address is gone. Only a keyed digest remains.
  const row = f.d.one("select * from channels_handoffs");
  assert.equal(row.payload, null);
  assert.equal(row.state, "sent");
  assert.doesNotMatch(JSON.stringify(row), /qa@example/);
  // A previous send with a different quantity does not confirm this choice.
  await handoff({ quantity: 2 }).expect(409);
  await handoff({ key: randomUUID(), quantity: 2 }).expect(409);
  // Same key, or the same customer and variant again: no second email.
  await handoff().expect(200, { state: "sent" });
  await handoff({ key: randomUUID() }).expect(200, { state: "sent" });
  assert.equal(f.sent.length, 1);
  assert.equal(f.d.one("select count(*) n from channels_handoffs").n, 1);
});

test("POS: a throttled link is retried by the worker with the same message", async (t) => {
  silence(t);
  const f = posFixture(t);
  f.d.run(
    "insert into items(shop,id,title,url,stock,policy,plan,eta) values(?,?,?,?,?,?,?,?)",
    shop,
    "14",
    "Chair",
    "https://" + shop + "/products/chair",
    0,
    "DENY",
    "901",
    "2027-04-01",
  );
  publishPosPlans(f.d);
  f.mailer.status = 429;
  const key = randomUUID();
  await f
    .pos("handoff", { variant: "14", email: inbox, consent: true, key })
    .expect(202, { state: "pending" });
  await f
    .pos("handoff", {
      variant: "14",
      email: inbox,
      consent: true,
      key: randomUUID(),
    })
    .expect(202, { state: "pending" });
  await f
    .pos("handoff", { variant: "12", email: inbox, consent: true, key })
    .expect(409);
  assert.equal(f.sent.length, 1);
  const row = () => f.d.one("select * from channels_handoffs where key=?", key);
  // The sealed message waits for the retry, and is not readable at rest.
  assert.ok(row().payload);
  assert.doesNotMatch(row().payload, /qa@example|Chair/);
  assert.equal(f.v.open(shop, row().payload).to, inbox);
  f.mailer.status = 200;
  f.d.run("update channels_handoffs set updated=updated-120000");
  await f.work();
  assert.equal(row().state, "sent");
  assert.equal(row().payload, null);
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[0], f.sent[1]);
  await f.work();
  assert.equal(f.sent.length, 2);
});

test("POS: without mail configured nothing is promised", async (t) => {
  silence(t);
  const f = posFixture(t, { mail: false });
  assert.deepEqual((await f.pos("offer", { variant: "11" })).body, {
    state: "none",
    title: "Lamp 11",
    eta: null,
    url: null,
    mail: false,
    link: false,
    max: 99,
  });
  await f
    .pos("alert", { variant: "11", email: inbox, consent: true })
    .expect(503, { error: "mail" });
  await f
    .pos("handoff", {
      variant: "12",
      email: inbox,
      consent: true,
      key: randomUUID(),
    })
    .expect(503, { error: "mail" });
  assert.equal(f.d.one("select count(*) n from channels_handoffs").n, 0);
});

test("the feature is inert with its flag off, but still purges", async (t) => {
  silence(t);
  const f = fixture(t, { flag: "0" });
  await f.admin({ action: "channelsCheck", id: "11" }).expect(400);
  await f
    .admin({ action: "channelsB2bSet", id: "11", mode: "draft" })
    .expect(400);
  await f.pos("offer", { variant: "12" }).expect(404);
  assert.equal((await f.admin({ action: "load" })).body.features, undefined);
  const page = await request(f.app).get("/?shop=" + shop);
  assert.doesNotMatch(page.text, /channelsPanel/);
  // Rows written while the flag was on still expire.
  const now = Date.now();
  const insert = (key, age, state, payload) =>
    f.d.run(
      "insert into channels_handoffs(shop,key,id,recipient,payload,state,created,updated) values(?,?,?,?,?,?,?,?)",
      shop,
      key,
      "12",
      "digest",
      payload,
      state,
      now - age,
      now - age,
    );
  insert("old", 31 * day, "sent", null);
  insert("stuck", 2 * day, "pending", "sealed");
  insert("fresh", 3600000, "pending", "sealed");
  for (const [key, age] of [
    ["old", 181],
    ["recent", 10],
  ])
    f.d.run(
      "insert into channels_drafts(shop,key,id,quantity,tag,state,created,updated) values(?,?,?,?,?,?,?,?)",
      shop,
      key,
      "12",
      1,
      "psk-" + key,
      "created",
      now - age * day,
      now,
    );
  for (const [id, age] of [
    ["11", 91],
    ["12", 1],
  ])
    f.d.run(
      "insert into channels_checks(shop,id,checked,result) values(?,?,?,'{}')",
      shop,
      id,
      now - age * day,
    );
  await f.work();
  assert.deepEqual(
    f.d
      .all("select key,state,payload from channels_handoffs order by key")
      .map((row) => ({ ...row })),
    [
      { key: "fresh", state: "pending", payload: "sealed" },
      { key: "stuck", state: "failed", payload: null },
    ],
  );
  assert.deepEqual(
    f.d.all("select key from channels_drafts").map(({ key }) => key),
    ["recent"],
  );
  assert.deepEqual(
    f.d.all("select id from channels_checks").map(({ id }) => id),
    ["12"],
  );
  // No feature tick ran: nothing of ours was asked of Shopify or the mailer.
  assert.deepEqual(
    f.names().filter((name) => name.startsWith("Channels")),
    [],
  );
  assert.equal(f.sent.length, 0);
});

test("privacy: customer and shop erasure reach the feature's rows", async (t) => {
  silence(t);
  for (const flag of ["1", "0"]) {
    const f = fixture(t, { flag });
    const now = Date.now();
    for (const [key, email] of [
      ["a", "Buyer@Example.test"],
      ["b", "other@example.test"],
    ])
      f.d.run(
        "insert into channels_handoffs(shop,key,id,recipient,payload,state,created,updated) values(?,?,?,?,?,?,?,?)",
        shop,
        key,
        "12",
        recipientDigest(f.env.DATA_KEY, shop, email),
        f.v.seal(shop, { to: email, subject: "s", text: "t" }),
        "pending",
        now,
        now,
      );
    await f
      .hook("customers/redact", {
        shop_domain: shop,
        customer: { id: 3, email: "buyer@example.test" },
        orders_to_redact: [],
      })
      .expect(200);
    assert.deepEqual(
      f.d.all("select key from channels_handoffs").map(({ key }) => key),
      ["b"],
      "flag " + flag,
    );
    // Idempotent, and harmless without an address.
    await f
      .hook("customers/redact", { shop_domain: shop, customer: { id: 3 } })
      .expect(200);
    f.d.run(
      "insert into channels_b2b(shop,id,mode,updated) values(?,?,?,?)",
      shop,
      "12",
      "draft",
      now,
    );
    await f.hook("shop/redact", { shop_domain: shop }).expect(200);
    for (const table of [
      "channels_handoffs",
      "channels_b2b",
      "channels_drafts",
      "channels_checks",
    ])
      assert.equal(f.d.one("select count(*) n from " + table).n, 0, table);
  }
});

test("the panel shows warnings in the merchant's language", async (t) => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const w = new JSDOM(
    `<!doctype html><html lang="fr"><body><div id="wrap"></div>${html}</body></html>`,
    { runScripts: "dangerously" },
  ).window;
  t.after(() => w.close());
  const panel = w.document.getElementById("channelsPanel");
  assert.ok(panel.hidden);
  const requests = [];
  let reloads = 0;
  const check = assess({
    phase: "before",
    bundle: {},
    publications: {
      truncated: false,
      entries: [
        { kind: "pos", label: "Point of Sale" },
        { kind: "b2b", label: "Wholesale <b>EU</b>" },
      ],
    },
  });
  const view = {
    canEdit: true,
    text: strings,
    offers: [
      {
        id: "12",
        title: "Lamp 12",
        eta: "2027-03-01",
        b2b: "draft",
        check: null,
      },
    ],
    checks: [
      {
        id: "11",
        title: "Lamp 11",
        b2b: null,
        check: { ...check, checked: Date.now(), acknowledged: false },
      },
    ],
    drafts: [],
  };
  const draw = (current) =>
    w.psFeatures.channels(
      w.document.getElementById("wrap"),
      current,
      { items: [{ id: 15, title: "Saved draft", draft: { date: "x" } }] },
      async (body) => {
        requests.push(body);
        return { ok: true };
      },
      async () => {
        reloads++;
      },
    );
  draw(view);
  assert.ok(!panel.hidden);
  const text = panel.textContent;
  assert.match(text, /Canaux, vente en gros et lots/);
  assert.match(text, /Shopify retire le produit de : Point of Sale/);
  assert.match(text, /1 catalogue\(s\) B2B : Wholesale <b>EU<\/b>/);
  // Shopify values are text, never markup.
  assert.equal(panel.querySelector("b"), null);
  assert.match(text, /Saved draft/);
  assert.match(text, /Lamp 12 · Offre en ligne/);
  const button = (label) =>
    [...panel.querySelectorAll("button")].find(
      (node) => node.textContent === label,
    );
  button(strings.fr.acknowledge).click();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(JSON.parse(JSON.stringify(requests)), [
    { action: "channelsAcknowledge", id: "11", digest: check.digest },
  ]);
  assert.equal(reloads, 1);
  // Drawing twice does not duplicate rows.
  draw(view);
  draw(view);
  assert.equal(panel.querySelectorAll(".channelsRow").length, 3);
  // Staff who cannot edit only get the check button.
  draw({ ...view, canEdit: false });
  assert.equal(button(strings.fr.acknowledge), undefined);
  assert.equal(panel.querySelector("select"), null);
  assert.ok(button(strings.fr.check));
  // A failed load hides the panel.
  draw({ failed: true });
  assert.ok(panel.hidden);
});

test("the panel never turns a lost draft answer into a second request", async (t) => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const w = new JSDOM(
    `<!doctype html><html lang="en"><body><div id="wrap"></div>${html}</body></html>`,
    { runScripts: "dangerously" },
  ).window;
  t.after(() => w.close());
  const panel = w.document.getElementById("channelsPanel");
  const place = "gid://shopify/CompanyLocation/5";
  const view = {
    canEdit: true,
    text: strings,
    offers: [
      {
        id: "12",
        title: "Lamp 12",
        eta: "2027-03-01",
        b2b: "draft",
        check: null,
      },
    ],
    checks: [],
    drafts: [],
  };
  const sent = [];
  const answers = [];
  const draw = () =>
    w.psFeatures.channels(
      w.document.getElementById("wrap"),
      view,
      { items: [] },
      async (body) => {
        if (body.action === "channelsCompanies")
          return { ok: true, locations: [{ id: place, label: "Atelier" }] };
        sent.push([body.key, body.quantity, body.location]);
        return answers.shift();
      },
      // The shell reloads and redraws, as after every action.
      async () => draw(),
    );
  const button = (label) =>
    [...panel.querySelectorAll("button")].find(
      (node) => node.textContent === label,
    );
  const settle = () => new Promise((resolve) => setTimeout(resolve, 10));
  const quantity = () => panel.querySelector('input[type="number"]');
  const pending = (key, amount) => ({
    key,
    id: "12",
    state: "pending",
    name: null,
    quantity: amount,
    created: Date.now(),
  });
  draw();
  assert.ok(w.document.getElementById("channelsDrafts").hidden);
  button(strings.en.draftSearch).click();
  await settle();
  quantity().value = "5";
  quantity().dispatchEvent(new w.Event("input"));
  // A redraw without any request (the shell rebuilding its cards) keeps
  // what the merchant typed.
  draw();
  assert.equal(quantity().value, "5");

  // 1. Shopify's answer is lost.
  answers.push({ ok: false, reason: "pending", draft: pending("?", 5) });
  button(strings.en.draftCreate).click();
  await settle();
  assert.match(panel.textContent, /Do not create it again/);
  assert.equal(quantity().value, "5");
  // 2. The next click repeats exactly the same request.
  answers.push({ ok: false, reason: "pending", draft: pending("?", 5) });
  button(strings.en.draftCreate).click();
  await settle();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0]);
  assert.equal(sent[0][1], 5);
  // 3. The merchant edits the quantity while the first request is open:
  //    the server refuses, and the key is kept, not replaced.
  quantity().value = "1";
  quantity().dispatchEvent(new w.Event("input"));
  answers.push({ ok: false, reason: "changed", draft: pending("?", 5) });
  button(strings.en.draftCreate).click();
  await settle();
  assert.match(panel.textContent, /Do not create it again/);
  assert.doesNotMatch(panel.textContent, /rejected/);
  answers.push({ ok: false, reason: "pending", draft: pending("?", 5) });
  button(strings.en.draftCreate).click();
  await settle();
  assert.deepEqual(
    sent.map(([key]) => key),
    Array(4).fill(sent[0][0]),
  );
  // 4. Another key's request for this product was open and is now settled.
  answers.push({
    ok: false,
    reason: "earlier",
    draft: { ...pending("other", 5), state: "created", name: "#D7" },
  });
  button(strings.en.draftCreate).click();
  await settle();
  assert.match(panel.textContent, /earlier draft order request/);
  // Only now does a click start a new attempt.
  answers.push({
    ok: true,
    draft: { ...pending("?", 1), state: "created", name: "#D8" },
  });
  button(strings.en.draftCreate).click();
  await settle();
  assert.notEqual(sent[5][0], sent[0][0]);
  assert.match(panel.textContent, /Draft order #D8 created/);

  // After a page reload the page memory is gone, but the requests are
  // listed from the server, pending ones included.
  view.drafts = [
    pending("a", 5),
    { ...pending("b", 2), state: "created", name: "#D<i>7</i>" },
  ];
  draw();
  const list = w.document.getElementById("channelsDrafts");
  assert.ok(!list.hidden);
  const lines = [...list.querySelectorAll("li")].map(
    (node) => node.textContent,
  );
  assert.equal(lines.length, 2);
  assert.match(
    lines[0],
    /No draft order number · Lamp 12 · Quantity: 5 · Waiting for Shopify to confirm/,
  );
  assert.match(lines[1], /#D<i>7<\/i> · Lamp 12 · Quantity: 2 · Created/);
  assert.equal(list.querySelector("i"), null);
  assert.equal(list.querySelector("li").dataset.state, "pending");
  draw();
  assert.equal(list.querySelectorAll("li").length, 2);
  view.drafts = [];
  draw();
  assert.ok(list.hidden);
});

// ---------------------------------------------------------------------
// Hardening: what the hand-over left unproven.

test("B2B catalogs are read with their own catalog type, and an unread one is not good news", async (t) => {
  silence(t);
  const f = fixture(t);
  // Shopify returns company location publications only when asked for
  // catalogType:COMPANY_LOCATION (the fake does the same).
  f.shopify.publications = [
    app("Online Store", "online_store"),
    company("Wholesale EU"),
  ];
  // A company location catalog without a publication follows the sales
  // channel, so it sells the product too. Archived and draft ones do not.
  f.shopify.catalogs = [
    {
      id: "gid://shopify/CompanyLocationCatalog/2",
      title: "Open catalog",
      status: "ACTIVE",
      publication: null,
    },
    {
      id: "gid://shopify/CompanyLocationCatalog/3",
      title: "Old",
      status: "ARCHIVED",
      publication: null,
    },
    {
      id: "gid://shopify/CompanyLocationCatalog/1",
      title: "Wholesale EU",
      status: "ACTIVE",
      publication: { id: "gid://shopify/Publication/9" },
    },
  ];
  const check = async () =>
    (await f.admin({ action: "channelsCheck", id: "11" }).expect(200)).body
      .check;
  let result = await check();
  assert.deepEqual(result.warnings, [
    {
      code: "b2b_undecided",
      severity: "warning",
      names: ["Wholesale EU", "Open catalog"],
      count: 2,
    },
  ]);
  assert.deepEqual(
    f.names().filter((name) => name.startsWith("Channels")),
    ["ChannelsInspect", "ChannelsPublications", "ChannelsB2b"],
  );
  // The B2B read is refused: the merchant is told, and nothing is cleared.
  f.shopify.b2bScope = false;
  result = await check();
  assert.deepEqual(
    result.warnings.map(({ code, severity }) => [code, severity]),
    [["b2b_unknown", "warning"]],
  );
  assert.equal(result.attention, true);
  assert.equal(clearance(f.d, shop, "11"), false);
  // No read_publications at all: the same.
  f.shopify.scope = false;
  result = await check();
  assert.deepEqual(
    result.warnings.map(({ code, severity }) => [code, severity]),
    [["publications_unknown", "warning"]],
  );
  assert.equal(clearance(f.d, shop, "11"), false);
  // More channels than one page: said, and not cleared either.
  f.shopify.scope = f.shopify.b2bScope = true;
  f.shopify.publications = [app("Online Store", "online_store")];
  f.shopify.catalogs = [];
  f.shopify.more = true;
  result = await check();
  assert.deepEqual(
    result.warnings.map(({ code, severity }) => [code, severity]),
    [["publications_truncated", "warning"]],
  );
  assert.equal(clearance(f.d, shop, "11"), false);
});

test("an unknown channel is reported, never treated as fine", () => {
  const kinds = (node) => classify(node);
  // No catalog, no app, no title: still a channel that loses the product.
  for (const node of [
    { isPublished: true, publication: { id: "x", catalog: null } },
    { isPublished: true, publication: null },
    {},
    app("", ""),
    app("Marketplace Connect", null),
    {
      isPublished: false,
      publication: {
        id: "y",
        catalog: { __typename: "AppCatalog", title: "", apps: { nodes: [] } },
      },
    },
  ]) {
    const entry = kinds(node);
    assert.equal(entry.kind, "app");
    assert.ok(entry.label);
    const result = assess({
      phase: "before",
      planOnly: false,
      bundle: {},
      publications: { truncated: false, entries: [entry], b2b: "read" },
    });
    assert.equal(result.warnings[0].code, "channel_loss");
    assert.equal(result.attention, true);
  }
  // A catalog type this code has never seen is not "online".
  assert.equal(
    classify({
      publication: { catalog: { __typename: "FutureCatalog", title: "New" } },
    }).kind,
    "app",
  );
  // Only the Online Store itself is ever silent.
  assert.equal(classify(app("Online Store", "online_store")).kind, "online");
  assert.equal(classify(app("Online Store 2", "x")).kind, "app");
  assert.equal(classify(app("My shop", "my_shop")).kind, "app");
});

test("clearance: every channel combination", () => {
  const entries = {
    online: { kind: "online", label: "Online Store" },
    pos: { kind: "pos", label: "Point of Sale" },
    shop: { kind: "shop", label: "Shop" },
    app: { kind: "app", label: "TikTok" },
    market: { kind: "market", label: "Canada" },
    b2b: { kind: "b2b", label: "Wholesale" },
  };
  const names = Object.keys(entries);
  let combinations = 0;
  for (let mask = 0; mask < 1 << names.length; mask++) {
    const listed = names.filter((_, index) => mask & (1 << index));
    for (const b2bMode of [null, "excluded", "draft"])
      for (const bundle of [
        {},
        { parent: true },
        { componentOf: 1 },
        { apps: ["Bundler"] },
      ]) {
        combinations++;
        const result = assess({
          phase: "before",
          planOnly: false,
          b2bMode,
          bundle,
          publications: {
            truncated: false,
            entries: listed.map((name) => entries[name]),
            b2b: "read",
          },
        });
        // Clean only when the product is sold nowhere but the Online Store
        // (and its markets), any B2B catalog has a decision, and no bundle
        // fact was found.
        const clean =
          !listed.some((name) => ["pos", "shop", "app"].includes(name)) &&
          (!listed.includes("b2b") || b2bMode !== null) &&
          !Object.keys(bundle).length;
        assert.equal(result.attention, !clean, listed + " " + b2bMode);
        const codes = result.warnings.map(({ code }) => code);
        assert.equal(
          codes.includes("channel_loss"),
          listed.some((name) => ["pos", "shop", "app"].includes(name)),
        );
        assert.equal(codes.includes("pos_handoff"), listed.includes("pos"));
        assert.equal(
          codes.some((code) => code.startsWith("b2b_")),
          listed.includes("b2b"),
        );
      }
  }
  assert.equal(combinations, 64 * 3 * 4);
});

test("clearance: only a fresh, pre-launch, clean or acknowledged check clears", async (t) => {
  silence(t);
  const f = fixture(t);
  const state = (id = "11", ...rest) => clearanceState(f.d, shop, id, ...rest);
  // Never checked.
  assert.deepEqual(state(), { ok: false, reason: "unchecked" });
  assert.equal(clearance(f.d, shop, "11"), false);
  // Clean check, Online Store only.
  await f.admin({ action: "channelsCheck", id: "11" }).expect(200);
  assert.deepEqual(state(), { ok: true, reason: null });
  assert.equal(clearance(f.d, shop, "11"), true);
  // A numeric ID from the publish path works like the string.
  assert.equal(clearance(f.d, shop, 11), true);
  // Another shop's check clears nothing here, and the other way round.
  assert.deepEqual(clearanceState(f.d, "other.myshopify.com", "11"), {
    ok: false,
    reason: "unchecked",
  });
  // Too old, or dated in the future.
  assert.deepEqual(state("11", Date.now() + day + 1000), {
    ok: false,
    reason: "stale",
  });
  assert.deepEqual(state("11", Date.now() - 3600000), {
    ok: false,
    reason: "stale",
  });
  assert.equal(state("11", Date.now() + 3600000, 2 * 3600000).ok, true);
  // Warnings need the acknowledgement of exactly this result.
  f.shopify.publications.push(app("Shop", "shop"));
  const { check } = (await f.admin({ action: "channelsCheck", id: "11" })).body;
  assert.deepEqual(state(), { ok: false, reason: "attention" });
  await f.admin({
    action: "channelsAcknowledge",
    id: "11",
    digest: check.digest,
  });
  assert.deepEqual(state(), { ok: true, reason: null });
  // A wholesale decision voids the check.
  await f.admin({ action: "channelsB2bSet", id: "11", mode: "excluded" });
  assert.deepEqual(state(), { ok: false, reason: "unchecked" });
  // A check made while an offer was live never clears a launch.
  await f.admin({ action: "channelsCheck", id: "12" }).expect(200);
  assert.deepEqual(state("12"), { ok: false, reason: "live" });
  // Info-only notes (a decided B2B catalog) do not block.
  f.shopify.publications = [app("Online Store", "online_store"), company("W")];
  await f.admin({ action: "channelsCheck", id: "11" });
  assert.deepEqual(state(), { ok: true, reason: null });
  // A stored result that cannot be read is a refusal, not a crash.
  f.d.run("update channels_checks set result='{' where id='11'");
  assert.deepEqual(state(), { ok: false, reason: "unchecked" });
  f.d.run(
    `update channels_checks set result='{"phase":"before"}' where id='11'`,
  );
  assert.deepEqual(state(), { ok: false, reason: "unchecked" });
});

test("bundles: the name heuristic can only add a warning", async (t) => {
  silence(t);
  // Hostile or odd product data never throws and never hides a signature.
  assert.deepEqual(bundleApps(null), []);
  assert.deepEqual(bundleApps({}), []);
  assert.deepEqual(
    bundleApps({
      tags: [null, 7, "x"],
      productType: null,
      metafields: { nodes: [{}] },
    }),
    [],
  );
  assert.deepEqual(
    bundleApps({ tags: ["Made with Bundler"], productType: "fast-bundle kit" }),
    ["Bundler", "Fast Bundle"],
  );
  // No signature is not "no bundle app": the clear text says so, in every
  // language, and no warning code or text claims a product is safe.
  for (const code of languages) {
    assert.match(
      strings[code].clear,
      /cannot be detected|ne sont pas détectables|no se pueden detectar/,
    );
    assert.doesNotMatch(
      JSON.stringify(strings[code]),
      /\bsafe\b|sans risque|seguro/i,
    );
  }
  // Native bundle facts always win over an empty heuristic.
  const f = fixture(t);
  for (const change of [
    (v) => (v.requiresComponents = true),
    (v) => (v.productVariantComponents = { nodes: [{ id: "c" }] }),
    (v) => (v.product.hasVariantsThatRequiresComponents = true),
    (v) =>
      (v.product.bundleComponents = {
        nodes: [{ componentProduct: { id: "p" } }],
      }),
    (v) =>
      (v.productParents = {
        nodes: [{ id: "p" }],
        pageInfo: { hasNextPage: true },
      }),
    (v) => (v.product.metafields = { nodes: [{ namespace: "pickystory" }] }),
  ]) {
    const variant = structuredClone(f.shopify.variant);
    change(f.shopify.variant);
    const { check } = (await f.admin({ action: "channelsCheck", id: "11" }))
      .body;
    assert.equal(check.attention, true);
    assert.match(check.warnings[0].code, /^bundle_/);
    assert.equal(clearance(f.d, shop, "11"), false);
    f.shopify.variant = variant;
  }
});

test("POS: the token checks Shopify lists for an ID token", async (t) => {
  silence(t);
  const f = posFixture(t);
  const now = Math.floor(Date.now() / 1000);
  const ok = (claims) => verifySession(f.env, "Bearer " + sessionToken(claims));
  assert.deepEqual(ok({}), { shop, subject: "7" });
  for (const [why, claims] of Object.entries({
    "iss is not the shop origin plus /admin": { iss: "https://" + shop },
    "iss with another path": { iss: "https://" + shop + "/admin/x" },
    "iss over http": { iss: "http://" + shop + "/admin" },
    "dest over http": {
      dest: "http://" + shop,
      iss: "http://" + shop + "/admin",
    },
    "dest with a path": {
      dest: "https://" + shop + "/x",
      iss: "https://" + shop + "/x/admin",
    },
    "dest with a port": {
      dest: "https://" + shop + ":8443",
      iss: "https://" + shop + ":8443/admin",
    },
    "dest with credentials": {
      dest: "https://" + shop + "@evil.example",
      iss: "https://" + shop + "@evil.example/admin",
    },
    "dest in upper case": {
      dest: "https://DEMO.myshopify.com",
      iss: "https://DEMO.myshopify.com/admin",
    },
    "dest is not a string": { dest: { href: "https://" + shop } },
    "not a myshopify.com shop": {
      dest: "https://demo.example.com",
      iss: "https://demo.example.com/admin",
    },
    "expired beyond the allowance": { exp: now - 11 },
    "exp as a string": { exp: String(now + 60) },
    "no exp": { exp: undefined },
    "not valid yet": { nbf: now + 30 },
    "nbf as a string": { nbf: "0" },
    "audience list": { aud: ["fixture"] },
    "no audience": { aud: undefined },
  }))
    assert.equal(ok(claims), null, why);
  // Inside the ten second allowance on both sides.
  assert.ok(ok({ exp: now - 5 }));
  assert.ok(ok({ nbf: now + 5 }));
  // Token shape: strict compact JWS only.
  const token = sessionToken();
  for (const header of [
    token,
    "bearer " + token,
    "Bearer " + token + "=",
    "Bearer " + token + ".x",
    "Bearer  " + token,
    "Bearer " + token.replace(/\.[\w-]{43}$/, "." + "A".repeat(42)),
    "Bearer " + token.split(".").slice(0, 2).join("."),
  ])
    assert.equal(verifySession(f.env, header), null, header.slice(0, 12));
  // A changed claim invalidates the signature.
  const [head, , signature] = token.split(".");
  const forged = Buffer.from(
    JSON.stringify({
      iss: "https://other.myshopify.com/admin",
      dest: "https://other.myshopify.com",
      aud: "fixture",
      exp: now + 60,
    }),
  ).toString("base64url");
  assert.equal(
    verifySession(f.env, ["Bearer " + head, forged, signature].join(".")),
    null,
  );
  // Without a secret or client ID nothing verifies, and the route says 500.
  assert.equal(
    verifySession({ SHOPIFY_API_KEY: "fixture" }, "Bearer " + token),
    null,
  );
  assert.equal(
    verifySession(
      { SHOPIFY_API_KEY: "fixture", SHOPIFY_API_SECRET: "" },
      "Bearer " + token,
    ),
    null,
  );
  // The preflight carries no token and runs nothing.
  const before = f.d.one("select count(*) n from channels_handoffs").n;
  const preflight = await request(f.app)
    .options("/f/channels/pos/handoff")
    .set("Origin", "https://extensions.shopifycdn.com")
    .set("Authorization", "Bearer " + token)
    .expect(204);
  assert.equal(
    preflight.get("access-control-allow-origin"),
    "https://extensions.shopifycdn.com",
  );
  assert.equal(preflight.text, "");
  assert.equal(f.d.one("select count(*) n from channels_handoffs").n, before);
  // An error answer still carries the CORS and no-store headers.
  const refused = await f.pos("offer", { variant: "12" }, "x").expect(401);
  assert.equal(refused.get("cache-control"), "private, no-store");
  assert.equal(refused.get("content-security-policy"), "default-src 'none'");
});

test("POS: a shop outside the allowlist, or one that uninstalled, gets nothing", async (t) => {
  silence(t);
  // Staging permits one fixed shop only.
  const staging = fixture(t, {
    extra: { NODE_ENV: "staging", ACCEPTANCE_MODE: "test" },
  });
  await staging.pos("offer", { variant: "12" }).expect(403, { error: "shop" });
  // Installed, then uninstalled: the store row is gone.
  const f = fixture(t);
  await f.pos("offer", { variant: "12" }).expect(200);
  f.d.run("delete from stores where shop=?", shop);
  await f.pos("offer", { variant: "12" }).expect(403, { error: "shop" });
  await f
    .pos("handoff", {
      variant: "12",
      email: inbox,
      consent: true,
      key: randomUUID(),
    })
    .expect(403);
  assert.equal(f.sent.length, 0);
});

test("POS: one shop never sees or spends another shop's data", async (t) => {
  silence(t);
  const f = posFixture(t);
  const other = "other.myshopify.com";
  f.d.run("insert into stores(shop,dirty) values(?,0)", other);
  f.d.run(
    "insert into items(shop,id,title,url,stock,policy,plan,eta) values(?,?,?,?,?,?,?,?)",
    other,
    "77",
    "Secret prototype",
    "https://" + other + "/products/secret",
    0,
    "DENY",
    "5",
    "2027-09-09",
  );
  const theirs = sessionToken({
    dest: "https://" + other,
    iss: "https://" + other + "/admin",
  });
  // Shop A asks for shop B's variant, and the other way round.
  const mine = await f.pos("offer", { variant: "77" }).expect(200);
  assert.deepEqual(mine.body, {
    state: "none",
    title: null,
    eta: null,
    url: null,
    mail: true,
    link: false,
    max: 99,
  });
  assert.equal(
    (await f.pos("offer", { variant: "12" }, theirs).expect(200)).body.title,
    null,
  );
  assert.equal(
    (await f.pos("offer", { variant: "77" }, theirs).expect(200)).body.title,
    "Secret prototype",
  );
  await f
    .pos("handoff", {
      variant: "77",
      email: inbox,
      consent: true,
      key: randomUUID(),
    })
    .expect(409, { error: "unavailable" });
  // An idempotency key used by shop A tells shop B nothing.
  const key = randomUUID();
  await f
    .pos("handoff", { variant: "12", email: inbox, consent: true, key })
    .expect(200, { state: "sent" });
  await f
    .pos("handoff", { variant: "12", email: inbox, consent: true, key }, theirs)
    .expect(409, { error: "unavailable" });
  assert.equal(f.sent.length, 1);
  assert.deepEqual(
    f.d.all("select shop from channels_handoffs").map((row) => row.shop),
    [shop],
  );
  // No field of any body can name the shop.
  for (const path of ["offer", "alert", "handoff"])
    await f
      .pos(path, {
        variant: "12",
        email: inbox,
        consent: true,
        key,
        shop: other,
      })
      .expect(400, { error: "input" });
});

test("POS: requests are rate limited per shop", async (t) => {
  silence(t);
  const f = posFixture(t);
  const other = "other.myshopify.com";
  f.d.run("insert into stores(shop,dirty) values(?,0)", other);
  for (let index = 0; index < 60; index++)
    await f.pos("offer", { variant: "12" }).expect(200);
  await f.pos("offer", { variant: "12" }).expect(429);
  await f
    .pos("handoff", {
      variant: "12",
      email: inbox,
      consent: true,
      key: randomUUID(),
    })
    .expect(429);
  assert.equal(f.sent.length, 0);
  // Another shop's tills are not affected.
  await f
    .pos(
      "offer",
      { variant: "12" },
      sessionToken({
        dest: "https://" + other,
        iss: "https://" + other + "/admin",
      }),
    )
    .expect(200);
});

test("POS: the emailed link cannot be turned into a mail cannon", async (t) => {
  silence(t);
  const f = posFixture(t);
  for (let id = 100; id < 110; id++)
    f.d.run(
      "insert into items(shop,id,title,url,stock,policy,plan,eta) values(?,?,?,?,?,?,?,?)",
      shop,
      String(id),
      "Item " + id,
      "https://" + shop + "/products/item-" + id,
      0,
      "DENY",
      "9" + id,
      "2027-05-01",
    );
  publishPosPlans(f.d);
  const send = (variant, email = inbox, key = randomUUID()) =>
    f.pos("handoff", { variant, email, consent: true, key });
  // Without the customer's request, confirmed by staff, nothing is sent.
  await f
    .pos("handoff", { variant: "100", email: inbox, key: randomUUID() })
    .expect(400);
  // Outside production no address but the QA inbox is ever written to.
  await send("100", "victim@example.test").expect(403, {
    error: "test_inbox",
  });
  assert.equal(f.sent.length, 0);
  // A subject cannot smuggle a header through a product title, and the
  // message is plain text to exactly one recipient.
  f.d.run(
    "update items set title=? where id='100'",
    "Lamp\r\nBcc: x@evil.test",
  );
  await send("100").expect(200, { state: "sent" });
  assert.doesNotMatch(f.sent[0].subject, /[\r\n]/);
  assert.equal(f.sent[0].html, undefined);
  assert.deepEqual(f.sent[0].to, [inbox]);
  assert.equal(f.sent[0].cc, undefined);
  assert.equal(f.sent[0].bcc, undefined);
  // One address: at most five links a day from one shop.
  for (let id = 101; id < 105; id++)
    await send(String(id)).expect(200, { state: "sent" });
  await send("105").expect(429, { error: "limit" });
  // The same link again is answered without a second email.
  await send("100").expect(200, { state: "sent" });
  assert.equal(f.sent.length, 5);
  // The mail key is the request's UUID: no address, title or variant.
  const mail = f.d.all("select * from feature_mail");
  assert.equal(mail.length, 5);
  for (const row of mail)
    assert.doesNotMatch(JSON.stringify(row), /example\.test|Item 10|Lamp/);
  // The stored rows keep a keyed digest only.
  for (const row of f.d.all("select * from channels_handoffs")) {
    assert.equal(row.payload, null);
    assert.doesNotMatch(JSON.stringify(row), /example\.test/);
  }
  // The shop as a whole: 200 links a day, then nothing more leaves.
  f.d.run("delete from channels_handoffs");
  const now = Date.now();
  f.d.atomic(() => {
    for (let index = 0; index < 200; index++)
      f.d.run(
        "insert into channels_handoffs(shop,key,id,recipient,state,created,updated) values(?,?,?,?,'sent',?,?)",
        shop,
        randomUUID(),
        "100",
        "digest-" + index,
        now,
        now,
      );
  });
  await send("107").expect(429, { error: "limit" });
  assert.equal(f.sent.length, 5);
  // Yesterday's links no longer count.
  f.d.run("update channels_handoffs set created=created-?", day + 1000);
  await send("107").expect(200, { state: "sent" });
  assert.equal(f.sent.length, 6);
});

test("B2B: the intent is recorded before the write, and no selling plan is claimed", async (t) => {
  silence(t);
  const f = fixture(t);
  await f.admin({ action: "channelsB2bSet", id: "12", mode: "draft" });
  const key = randomUUID();
  let seen = null;
  f.shopify.onDraft = (variables) => {
    // At the moment Shopify receives the mutation, the row already exists
    // with the tag that the mutation carries.
    const row = f.d.one("select * from channels_drafts where key=?", key);
    seen = { row, variables };
  };
  const result = (
    await f
      .admin({
        action: "channelsDraftCreate",
        key,
        id: "12",
        quantity: 3,
        location: "gid://shopify/CompanyLocation/5",
      })
      .expect(200)
  ).body;
  assert.equal(result.ok, true);
  assert.equal(seen.row.state, "pending");
  assert.ok(seen.variables.input.tags.includes(seen.row.tag));
  assert.match(seen.row.tag, /^psk-[0-9a-f]{24}$/);
  // The order of requests: read the company, write once, read back.
  assert.deepEqual(
    f.names().filter((name) => name.startsWith("Channels")),
    ["ChannelsLocation", "ChannelsDraft", "ChannelsDraftRead"],
  );
  // DraftOrderInput / DraftOrderLineItemInput (2026-10): documented fields
  // only, and nothing that is or looks like a selling plan.
  const input = seen.variables.input;
  assert.deepEqual(Object.keys(input).sort(), [
    "lineItems",
    "note",
    "purchasingEntity",
    "tags",
  ]);
  assert.deepEqual(Object.keys(input.lineItems[0]).sort(), [
    "customAttributes",
    "quantity",
    "variantId",
  ]);
  assert.deepEqual(input.purchasingEntity, {
    purchasingCompany: {
      companyId: "gid://shopify/Company/3",
      companyContactId: "gid://shopify/CompanyContact/4",
      companyLocationId: "gid://shopify/CompanyLocation/5",
    },
  });
  assert.doesNotMatch(JSON.stringify(input), /sellingPlan|selling_plan/i);
  // The row holds no company, contact or buyer value.
  assert.doesNotMatch(JSON.stringify(seen.row), /Company|Contact|Location/);
  // What the merchant reads never says a purchase option was attached:
  // every language says the opposite next to the form.
  for (const code of languages) {
    const text = strings[code];
    assert.match(
      text.draftNote,
      /cannot carry|ne peut pas porter|no puede llevar/,
    );
    for (const value of [
      text.draftCreated,
      text.draft.note,
      text.draft.ships,
      text.draft.attribute,
    ])
      assert.doesNotMatch(
        value,
        /purchase option|selling plan|option d'achat|opción de compra/i,
      );
  }
});

test("B2B: a refused, rejected or impossible draft creates nothing and is not retried", async (t) => {
  silence(t);
  const f = fixture(t);
  const draft = (extra = {}) =>
    f.admin({
      action: "channelsDraftCreate",
      key: randomUUID(),
      id: "12",
      quantity: 1,
      location: "gid://shopify/CompanyLocation/5",
      ...extra,
    });
  const writes = () =>
    f.names().filter((name) => name === "ChannelsDraft").length;
  // Not decided for draft orders: nothing is read or written.
  assert.deepEqual((await draft().expect(200)).body, {
    ok: false,
    reason: "b2b_mode",
  });
  await f.admin({ action: "channelsB2bSet", id: "12", mode: "draft" });
  // No live offer on that variant.
  await f.admin({ action: "channelsB2bSet", id: "11", mode: "draft" });
  assert.deepEqual((await draft({ id: "11" })).body, {
    ok: false,
    reason: "no_offer",
  });
  // Unknown company location, or a company without a main contact.
  const location = f.shopify.location;
  f.shopify.location = null;
  assert.equal((await draft()).body.reason, "company");
  f.shopify.location = {
    ...location,
    company: { id: "gid://shopify/Company/3", mainContact: null },
    roleAssignments: { nodes: [] },
  };
  assert.equal((await draft()).body.reason, "contact");
  f.shopify.location = location;
  assert.equal(writes(), 0);
  assert.equal(f.d.one("select count(*) n from channels_drafts").n, 0);
  // Shopify refuses the mutation for lack of scope or staff permission:
  // it ran nothing, so no intent is left behind.
  f.shopify.draftAnswer = "denied";
  assert.deepEqual((await draft()).body, { ok: false, reason: "scope" });
  assert.equal(writes(), 1);
  assert.equal(f.d.one("select count(*) n from channels_drafts").n, 0);
  // userErrors: Shopify answered, the draft does not exist.
  f.shopify.draftAnswer = "rejected";
  const key = randomUUID();
  const rejected = (await draft({ key })).body;
  assert.equal(rejected.ok, false);
  assert.equal(rejected.reason, "rejected");
  assert.equal(writes(), 2);
  // The same key again reads; it never writes a second time.
  f.shopify.draftAnswer = "ok";
  assert.equal((await draft({ key })).body.reason, "rejected");
  assert.equal(writes(), 2);
  assert.equal(f.shopify.drafts.length, 0);
});

test("every admin action refuses unknown fields, wrong types and other shops' variants", async (t) => {
  silence(t);
  const f = fixture(t);
  const valid = {
    channelsCheck: { id: "11" },
    channelsAcknowledge: { id: "11", digest: "A".repeat(43) },
    channelsB2bSet: { id: "11", mode: "draft" },
    channelsCompanies: { query: "nord" },
    channelsDraftCreate: {
      key: randomUUID(),
      id: "12",
      quantity: 1,
      location: "gid://shopify/CompanyLocation/5",
    },
  };
  for (const [action, body] of Object.entries(valid)) {
    // zod strictObject: an extra key is a 400, whatever it is called.
    await f.admin({ action, ...body, shop: "other.myshopify.com" }).expect(400);
    await f.admin({ action, ...body, extra: 1 }).expect(400);
    // No session, no action.
    await f.admin({ action, ...body }, null).expect(401);
  }
  for (const bad of [
    { action: "channelsCheck", id: 11 },
    { action: "channelsCheck", id: "11; drop" },
    { action: "channelsAcknowledge", id: "11", digest: "short" },
    { action: "channelsB2bSet", id: "11", mode: "selling_plan" },
    { action: "channelsCompanies", query: "x".repeat(61) },
    {
      action: "channelsDraftCreate",
      ...valid.channelsDraftCreate,
      quantity: 0,
    },
    {
      action: "channelsDraftCreate",
      ...valid.channelsDraftCreate,
      quantity: 1.5,
    },
    {
      action: "channelsDraftCreate",
      ...valid.channelsDraftCreate,
      quantity: 10000,
    },
    { action: "channelsDraftCreate", ...valid.channelsDraftCreate, key: "k" },
    {
      action: "channelsDraftCreate",
      ...valid.channelsDraftCreate,
      location: "gid://shopify/Company/5",
    },
    {
      action: "channelsDraftCreate",
      ...valid.channelsDraftCreate,
      location: 'gid://shopify/CompanyLocation/5" OR 1',
    },
  ])
    await f.admin(bad).expect(400);
  assert.equal(
    f.names().some((name) => name.startsWith("Channels")),
    false,
  );
  // A variant that belongs to another shop does not exist here.
  f.d.run("insert into stores(shop,dirty) values('other.myshopify.com',0)");
  f.d.run(
    "insert into items(shop,id,title,url,stock,policy) values('other.myshopify.com','77','Theirs','https://other.myshopify.com/products/x',0,'DENY')",
  );
  for (const body of [
    { action: "channelsCheck", id: "77" },
    { action: "channelsB2bSet", id: "77", mode: "draft" },
    { action: "channelsDraftCreate", ...valid.channelsDraftCreate, id: "77" },
  ])
    await f.admin(body).expect(404);
  assert.deepEqual(
    (
      await f.admin({
        action: "channelsAcknowledge",
        id: "77",
        digest: "A".repeat(43),
      })
    ).body,
    { ok: false, reason: "stale" },
  );
});

test("the panel treats product, channel, company and draft text as text", async (t) => {
  silence(t);
  const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
  // No sink that parses markup, anywhere in the fragment.
  assert.doesNotMatch(
    html,
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(|new Function|srcdoc|\.href\s*=|javascript:/,
  );
  const dom = new JSDOM(
    `<!doctype html><html lang="x-klingon"><body><div id="wrap"></div>${html}</body></html>`,
    { runScripts: "dangerously" },
  );
  const w = dom.window;
  const evil = `"><img src=x onerror="window.pwned=1"><script>window.pwned=1</script>`;
  const check = assess({
    phase: "live",
    planOnly: false,
    bundle: { apps: [evil] },
    publications: {
      truncated: false,
      b2b: "read",
      entries: [
        { kind: "app", label: evil },
        { kind: "b2b", label: evil },
      ],
    },
  });
  w.psFeatures.channels(
    w.document.getElementById("wrap"),
    {
      canEdit: true,
      text: strings,
      offers: [
        {
          id: "12",
          title: evil,
          eta: "2027-03-01",
          b2b: "draft",
          check: { ...check, checked: Date.now(), acknowledged: false },
        },
      ],
      checks: [],
      drafts: [
        {
          key: "k",
          id: "12",
          state: evil,
          name: evil,
          quantity: 1,
          created: Date.now(),
        },
      ],
    },
    { items: [{ id: 15, title: evil, draft: {} }] },
    async () => ({ ok: true, locations: [{ id: evil, label: evil }] }),
    async () => {},
  );
  const panel = w.document.getElementById("channelsPanel");
  // An unknown page language does not stop the panel either.
  assert.equal(panel.hidden, false);
  assert.ok(panel.textContent.includes(evil));
  assert.equal(panel.querySelector("img"), null);
  assert.equal(panel.querySelectorAll("script").length, 0);
  assert.equal(w.pwned, undefined);
  for (const node of panel.querySelectorAll("*"))
    for (const { name } of node.attributes) assert.doesNotMatch(name, /^on/);
});

// --- Tracked wholesale preorders -------------------------------------------

async function wholesaleDraft(f, quantity = 4, locale = "fr") {
  await f
    .admin({ action: "channelsB2bSet", id: "12", mode: "draft" })
    .expect(200);
  const key = randomUUID();
  const made = await f
    .admin({
      action: "channelsDraftCreate",
      key,
      id: "12",
      quantity,
      location: "gid://shopify/CompanyLocation/5",
      locale,
    })
    .expect(200);
  assert.equal(made.body.ok, true);
  return key;
}
const tracked = (f) => f.d.one("select * from channels_wholesale");
const deletes = (f) =>
  f.names().filter((name) => name === "ChannelsWholesaleDelete").length;

test("wholesale: a moved ship date is told once to the buyer of an open draft", async (t) => {
  silence(t);
  const f = fixture(t);
  await wholesaleDraft(f);
  f.shopify.drafts[0].email = inbox;
  await f.work();
  assert.equal(f.sent.length, 0);
  // The merchant moves the offer's ship date.
  f.d.run("update items set eta='2027-04-15' where id='12'");
  await f.work();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.sent[0].to, [inbox]);
  // In the language the draft was made in, with both dates and no link:
  // there is no order to cancel yet.
  assert.equal(
    f.sent[0].subject,
    "Nouvelle date d'expédition pour votre précommande #D1",
  );
  assert.match(f.sent[0].text, /Date précédente : 2027-03-01/);
  assert.match(f.sent[0].text, /à partir du 2027-04-15/);
  assert.match(f.sent[0].text, /4 × Lamp 12/);
  assert.doesNotMatch(f.sent[0].text, /https?:/);
  assert.equal(tracked(f).eta, "2027-04-15");
  // Once per change, and the sealed message is gone once accepted.
  await f.work();
  await f.work();
  assert.equal(f.sent.length, 1);
  const job = f.d.one("select * from channels_wholesale_mail");
  assert.equal(job.state, "sent");
  assert.equal(job.message, null);
  assert.doesNotMatch(JSON.stringify(job), /qa@example|Lamp/);
  // A second move is a second notice.
  f.d.run("update items set eta='2027-05-01' where id='12'");
  await f.work();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].text, /Date précédente : 2027-04-15/);
  // An offer that ended, or a preorder that ended, tells nobody.
  f.d.run("update items set plan=null,eta=null where id='12'");
  await f.work();
  f.d.run("update items set plan='900',eta='2027-06-01' where id='12'");
  f.d.run("update channels_wholesale set state='cancelled'");
  await f.work();
  assert.equal(f.sent.length, 2);
});

test("wholesale: outside production a notice only reaches the test inbox, and a throttled one is retried unchanged", async (t) => {
  silence(t);
  const f = fixture(t);
  await wholesaleDraft(f, 2, "en");
  // The draft's buyer address is not the test inbox.
  f.d.run("update items set eta='2027-04-15' where id='12'");
  await f.work();
  assert.equal(f.sent.length, 0);
  assert.equal(
    f.d.one("select state from channels_wholesale_mail").state,
    "blocked",
  );
  // A throttled notice keeps its sealed message and goes out later.
  f.shopify.drafts[0].email = inbox;
  f.d.run("update items set eta='2027-05-15' where id='12'");
  f.mailer.status = 429;
  await f.work();
  const waiting = f.d.one(
    "select * from channels_wholesale_mail where state='pending'",
  );
  assert.ok(waiting.message);
  assert.doesNotMatch(waiting.message, /qa@example/);
  const first = f.sent.at(-1);
  f.mailer.status = 200;
  f.d.run("update channels_wholesale_mail set retry=0");
  // The retry carries the message that was composed and sealed the first
  // time.
  await f.work();
  assert.equal(f.sent.at(-1).text, first.text);
  assert.equal(
    f.d.one(
      "select state from channels_wholesale_mail where key=?",
      waiting.key,
    ).state,
    "sent",
  );
});

test("wholesale: the merchant cancels an open draft by deleting it, once", async (t) => {
  silence(t);
  const f = fixture(t);
  const key = await wholesaleDraft(f);
  const cancel = (id = key) =>
    f.admin({ action: "channelsWholesaleCancel", key: id });
  await cancel("nope").expect(400);
  assert.deepEqual((await cancel(randomUUID()).expect(200)).body, {
    ok: false,
    reason: "unknown",
  });
  // Intent before the write: the row says a delete is in flight when the
  // mutation arrives.
  f.shopify.onDelete = () => {
    assert.equal(tracked(f).remove, "sending");
  };
  assert.deepEqual((await cancel().expect(200)).body, {
    ok: true,
    state: "deleted",
  });
  assert.equal(deletes(f), 1);
  assert.equal(f.shopify.drafts.length, 0);
  assert.equal(tracked(f).state, "deleted");
  assert.equal(tracked(f).remove, null);
  // Asking again changes nothing and sends nothing.
  assert.equal((await cancel().expect(200)).body.ok, true);
  assert.equal(deletes(f), 1);
  const view = (await f.admin({ action: "load" })).body.features.channels
    .wholesale;
  assert.equal(view.rows[0].state, "deleted");
  assert.equal(view.totals.drafts, 0);
});

test("wholesale: an unanswered delete is never sent again", async (t) => {
  silence(t);
  const f = fixture(t);
  const key = await wholesaleDraft(f);
  const cancel = () => f.admin({ action: "channelsWholesaleCancel", key });
  // Shopify refuses (a checkout is in progress): nothing changed, and the
  // merchant may try again later.
  f.shopify.deleteAnswer = "refused";
  assert.deepEqual((await cancel().expect(200)).body, {
    ok: false,
    reason: "refused",
  });
  assert.equal(tracked(f).state, "draft");
  assert.equal(tracked(f).remove, null);
  assert.equal(deletes(f), 1);
  // The draft is deleted but the answer is lost, and so is the read that
  // would confirm it.
  f.shopify.deleteAnswer = "lost";
  const drafts = f.shopify.drafts;
  const kept = drafts[0];
  f.shopify.onDelete = () => {
    // Make the confirming read still see the draft, as a lagging read would.
    queueMicrotask(() => drafts.push(kept));
  };
  assert.deepEqual((await cancel().expect(200)).body, {
    ok: false,
    reason: "pending",
  });
  assert.equal(deletes(f), 2);
  assert.equal(tracked(f).remove, "uncertain");
  // Another click and the worker only read.
  f.shopify.onDelete = () => assert.fail("the delete was sent again");
  assert.equal((await cancel().expect(200)).body.reason, "pending");
  await f.work();
  assert.equal(deletes(f), 2);
  assert.equal(tracked(f).state, "draft");
  // The read catches up: the draft is gone.
  drafts.length = 0;
  f.d.run("update channels_wholesale set recheck=1");
  await f.work();
  assert.equal(tracked(f).state, "deleted");
  assert.equal(deletes(f), 2);
});

test("wholesale: a draft the buyer completed is an order, not something to delete", async (t) => {
  silence(t);
  const f = fixture(t);
  const key = await wholesaleDraft(f, 3, "en");
  const draft = f.shopify.drafts[0];
  draft.status = "COMPLETED";
  draft.order = { id: "gid://shopify/Order/8001" };
  f.shopify.orders = {
    "gid://shopify/Order/8001": {
      id: "gid://shopify/Order/8001",
      name: "#8001",
      email: inbox,
      test: true,
      cancelledAt: null,
      customerLocale: "es",
      customer: { id: "gid://shopify/Customer/77" },
      totalReceivedSet: {
        presentmentMoney: { amount: "0.00", currencyCode: "EUR" },
      },
      totalOutstandingSet: {
        presentmentMoney: { amount: "90.00", currencyCode: "EUR" },
      },
      lineItems: {
        nodes: [
          {
            id: "gid://shopify/LineItem/1",
            currentQuantity: 3,
            unfulfilledQuantity: 3,
            variant: { id: "gid://shopify/ProductVariant/12" },
          },
        ],
      },
    },
  };
  // The page still showed the draft: the delete is refused by Shopify, the
  // app reads, and nothing is deleted.
  f.shopify.deleteAnswer = "refused";
  assert.deepEqual(
    (await f.admin({ action: "channelsWholesaleCancel", key }).expect(200))
      .body,
    { ok: false, reason: "ordered" },
  );
  // The order's webhook only marks; the worker reads and confirms in the
  // buyer's language. No cancellation feature here, so no link.
  await f.hook("orders/create", { id: 8001, tags: draft.tags.join(", ") });
  await f.work();
  const row = tracked(f);
  assert.equal(row.state, "ordered");
  assert.equal(row.order_id, "8001");
  assert.equal(row.test, 1);
  assert.equal(f.sent.length, 1);
  assert.match(f.sent[0].subject, /Tu reserva está confirmada · #8001/);
  assert.match(f.sent[0].text, /3 × Lamp 12/);
  assert.match(f.sent[0].text, /Pendiente de pago/);
  assert.deepEqual(
    (await f.admin({ action: "channelsWholesaleCancel", key }).expect(200))
      .body,
    { ok: false, reason: "ordered" },
  );
  assert.equal(deletes(f), 1);
  // A moved date now carries on to the order's buyer.
  f.d.run("update items set eta='2027-04-15' where id='12'");
  await f.work();
  assert.equal(f.sent.length, 2);
  assert.match(f.sent[1].subject, /Nueva fecha de envío.*#8001/);
  // Staff reduce the line, then fulfil it, then cancel the order: each is
  // read after its webhook.
  const line = f.shopify.orders["gid://shopify/Order/8001"].lineItems.nodes[0];
  line.currentQuantity = 2;
  line.unfulfilledQuantity = 2;
  await f.hook("orders/edited", { order_edit: { order_id: 8001 } });
  await f.work();
  assert.equal(tracked(f).quantity, 2);
  line.unfulfilledQuantity = 0;
  await f.hook("orders/edited", { order_edit: { order_id: 8001 } });
  await f.work();
  assert.equal(tracked(f).state, "fulfilled");
  f.shopify.orders["gid://shopify/Order/8001"].cancelledAt = "2027-01-01";
  await f.hook("orders/cancelled", { id: 8001 });
  await f.work();
  assert.equal(tracked(f).state, "cancelled");
  const view = (await f.admin({ action: "load" })).body.features.channels
    .wholesale;
  assert.equal(view.rows[0].ordered, true);
  assert.equal(view.rows[0].test, true);
});

test("wholesale: roles, the report without order access, and the flag", async (t) => {
  silence(t);
  const f = fixture(t);
  const key = await wholesaleDraft(f);
  // Staff without product access may neither cancel nor see who bought.
  f.state.role = "viewer";
  await f
    .admin({ action: "channelsWholesaleCancel", key })
    .expect(403, { error: "staff_access" });
  const view = (await f.admin({ action: "load" })).body.features.channels
    .wholesale;
  assert.equal(view.canView, false);
  assert.deepEqual(view.rows, []);
  assert.equal(view.totals.drafts, 1);
  assert.equal(view.totals.draftUnits, 4);
  assert.equal(deletes(f), 0);
  await request(f.app)
    .post("/admin")
    .send({ action: "channelsWholesaleCancel", key })
    .expect(401);
  // Flag off: no action, no webhook work, no worker pass.
  const off = fixture(t, { flag: "0" });
  await off.admin({ action: "channelsWholesaleCancel", key }).expect(400);
  const now = Date.now();
  off.d.run(
    "insert into channels_wholesale(shop,key,id,quantity,eta,tag,state,draft,created,updated) values(?,?,?,?,?,?,?,?,?,?)",
    shop,
    "k",
    "12",
    2,
    "2027-01-01",
    "psk-" + "a".repeat(24),
    "draft",
    "gid://shopify/DraftOrder/1",
    now,
    now,
  );
  await off.work();
  assert.equal(off.names().includes("ChannelsWholesaleDraft"), false);
  assert.equal(off.sent.length, 0);
  assert.equal(
    off.d.one("select eta from channels_wholesale").eta,
    "2027-01-01",
  );
});

test("wholesale: erasure and retention reach the tracked preorders", async (t) => {
  silence(t);
  for (const flag of ["1", "0"]) {
    const f = fixture(t, { flag });
    const now = Date.now();
    const { customerTag } = await import("./wholesale.js");
    const add = (key, values = {}) => {
      const row = {
        state: "ordered",
        order_id: null,
        customer: "77",
        created: now,
        updated: now,
        ...values,
      };
      f.d.run(
        "insert into channels_wholesale(shop,key,id,quantity,eta,tag,state,order_id,buyer,customer_tag,created,updated) values(?,?,?,?,?,?,?,?,?,?,?,?)",
        shop,
        key,
        "12",
        1,
        "2027-03-01",
        "psk-" + key,
        row.state,
        row.order_id,
        f.v.seal(shop, { company: "Atelier Nord", location: "Lyon" }),
        customerTag(f.env, shop, row.customer),
        row.created,
        row.updated,
      );
      f.d.run(
        "insert into channels_wholesale_mail(shop,key,ref,kind,message,created,updated) values(?,?,?,'placed',?,?,?)",
        shop,
        "m-" + key,
        key,
        f.v.seal(shop, { to: inbox }),
        row.created,
        row.updated,
      );
    };
    add("theirs", { order_id: "501" });
    add("other", { order_id: "502", customer: "78" });
    add("byorder", { order_id: "503", customer: "79" });
    add("ended", {
      state: "cancelled",
      customer: "80",
      created: now - 200 * day,
      updated: now - 181 * day,
    });
    add("ancient", { customer: "81", created: now - 401 * day });
    add("recent", { state: "cancelled", customer: "82" });
    const keys = () =>
      f.d
        .all("select key from channels_wholesale order by key")
        .map(({ key }) => key);
    // customers/redact: by the contact's customer ID, and by order.
    await f
      .hook("customers/redact", {
        shop_domain: shop,
        customer: { id: 77 },
        orders_to_redact: [503],
      })
      .expect(200);
    assert.deepEqual(
      keys(),
      ["ancient", "ended", "other", "recent"],
      "flag " + flag,
    );
    assert.deepEqual(
      f.d
        .all("select ref from channels_wholesale_mail order by ref")
        .map(({ ref }) => ref),
      ["ancient", "ended", "other", "recent"],
    );
    // Retention runs with the flag off too. An unsent message that can no
    // longer go out loses its sealed copy.
    f.d.run(
      "update channels_wholesale_mail set created=? where ref='other'",
      now - 3 * day,
    );
    f.d.run(
      "update channels_wholesale set state='cancelled' where key='other'",
    );
    await f.work();
    assert.deepEqual(keys(), ["other", "recent"], "flag " + flag);
    const stale = f.d.one(
      "select state,message from channels_wholesale_mail where ref='other'",
    );
    assert.equal(stale.message, null);
    assert.notEqual(stale.state, "pending");
    await f.hook("shop/redact", { shop_domain: shop }).expect(200);
    for (const table of [
      "channels_wholesale",
      "channels_wholesale_mail",
      "channels_pos_orders",
    ])
      assert.equal(f.d.one("select count(*) n from " + table).n, 0, table);
  }
});

// --- POS hand-off link ---------------------------------------------------

test("POS: staff hand over a link that carries the variant and quantity", async (t) => {
  silence(t);
  const f = posFixture(t);
  const key = randomUUID();
  const body = {
    key,
    variant: "12",
    quantity: 3,
    location: "44",
    staff: "9",
  };
  await f.pos("link", body, null).expect(401);
  await f.pos("link", { ...body, quantity: 0 }).expect(400);
  await f.pos("link", { ...body, quantity: 100 }).expect(400);
  await f.pos("link", { ...body, shop: "other.myshopify.com" }).expect(400);
  await f.pos("link", { ...body, variant: "11" }).expect(409);
  const made = await f.pos("link", body).expect(200);
  const { url, qr } = made.body;
  assert.match(url, /^https:\/\/test\.invalid\/f\/channels\/h\/[\w-]{16}$/);
  assert.equal(qr, url.replace("/h/", "/q/") + ".png");
  const code = url.split("/").pop();
  // Reusing the key cannot present a link for another choice.
  await f.pos("link", { ...body, quantity: 2 }).expect(409);
  await f.pos("link", { ...body, variant: "11" }).expect(409);
  // The same key shows the same link, and stores one row.
  assert.deepEqual((await f.pos("link", body).expect(200)).body, made.body);
  const row = f.d.one("select * from channels_handoffs");
  assert.equal(f.d.one("select count(*) n from channels_handoffs").n, 1);
  // Nothing about a customer: no address, no digest, no message.
  assert.equal(row.recipient, "");
  assert.equal(row.payload, null);
  assert.equal(row.mode, "qr");
  assert.equal(row.quantity, 3);
  assert.equal(row.location, "44");
  assert.equal(row.staff, "9");
  // The signed-in account comes from the token, not the body.
  assert.equal(row.subject, "7");
  assert.equal(f.sent.length, 0);

  // The QR code is a PNG of that link.
  const image = await request(f.app)
    .get(new URL(qr).pathname)
    .buffer(true)
    .parse((res, done) => {
      const parts = [];
      res.on("data", (part) => parts.push(part));
      res.on("end", () => done(null, Buffer.concat(parts)));
    })
    .expect(200);
  assert.equal(image.get("content-type"), "image/png");
  assert.deepEqual(
    [...image.body.subarray(0, 8)],
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  );

  // What the customer opens: the product, the quantity, the ship date, and
  // a form that posts the choice to the shop's own cart.
  const page = await request(f.app)
    .get(new URL(url).pathname)
    .set("Accept-Language", "fr-FR,fr;q=0.9")
    .expect(200);
  assert.match(page.text, /Lamp 12/);
  assert.match(page.text, /Quantité : 3/);
  assert.match(page.text, /à partir du 2027-03-01/);
  assert.match(
    page.text,
    /<form method="post" action="https:\/\/demo\.myshopify\.com\/cart\/add">/,
  );
  for (const [name, value] of [
    ["id", "12"],
    ["quantity", "3"],
    ["selling_plan", "900"],
    ["properties\\[_prestockit_pos\\]", code],
  ])
    assert.match(
      page.text,
      new RegExp('name="' + name + '" value="' + value + '"'),
    );
  const policy = page.get("content-security-policy");
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /form-action https:\/\/demo\.myshopify\.com$/);
  assert.equal(page.get("x-robots-tag"), "noindex");
  assert.equal(page.get("referrer-policy"), "no-referrer");
  assert.ok(f.d.one("select opened from channels_handoffs").opened);

  // The online order carries the code on its line, and is attributed to
  // the POS location and staff member. A redelivery counts once.
  for (let round = 0; round < 2; round++)
    await f
      .hook("orders/create", {
        id: 9001,
        tags: "",
        line_items: [
          {
            variant_id: 12,
            quantity: 3,
            properties: [{ name: "_prestockit_pos", value: code }],
          },
          { variant_id: 13, quantity: 1, properties: [] },
        ],
      })
      .expect(200);
  // A code nobody issued attributes nothing.
  await f
    .hook("orders/create", {
      id: 9002,
      line_items: [
        {
          quantity: 1,
          properties: [{ name: "_prestockit_pos", value: "A".repeat(16) }],
        },
      ],
    })
    .expect(200);
  const orders = f.d.all("select * from channels_pos_orders");
  assert.equal(orders.length, 1);
  assert.equal(orders[0].location, "44");
  assert.equal(orders[0].staff, "9");
  assert.equal(orders[0].units, 3);
  assert.doesNotMatch(JSON.stringify(orders[0]), /9001/);
  const report = (await f.admin({ action: "load" })).body.features.channels.pos;
  assert.deepEqual(report, {
    links: 1,
    opened: 1,
    orders: 1,
    units: 3,
    places: [
      { location: "44", staff: "9", links: 1, opened: 1, orders: 1, units: 3 },
    ],
  });
  // orders_to_redact removes the attribution of that order.
  await f
    .hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 3 },
      orders_to_redact: [9001],
    })
    .expect(200);
  assert.equal(f.d.one("select count(*) n from channels_pos_orders").n, 0);
});

test("POS: a link that is unknown, old, ended or from a shop that left opens nothing", async (t) => {
  silence(t);
  const f = posFixture(t);
  const made = await f
    .pos("link", { key: randomUUID(), variant: "12", quantity: 1 })
    .expect(200);
  const path = new URL(made.body.url).pathname;
  const image = new URL(made.body.qr).pathname;
  await request(f.app).get(path).expect(200);
  await request(f.app)
    .get("/f/channels/h/" + "A".repeat(16))
    .expect(404);
  await request(f.app).get("/f/channels/h/short").expect(404);
  await request(f.app)
    .get("/f/channels/q/" + "A".repeat(16) + ".png")
    .expect(404);
  // Product text is text, never markup.
  f.d.run("update items set title='<img src=x onerror=1>' where id='12'");
  const hostile = await request(f.app).get(path).expect(200);
  assert.doesNotMatch(hostile.text, /<img/);
  assert.match(hostile.text, /&lt;img src=x onerror=1&gt;/);
  // The offer ended: the page says so and has no cart form.
  f.d.run("update items set plan=null,eta=null where id='12'");
  const ended = await request(f.app).get(path).expect(410);
  assert.doesNotMatch(ended.text, /<form/);
  assert.match(ended.text, /products\/lamp\?variant=12/);
  f.d.run("update items set plan='900',eta='2027-03-01' where id='12'");
  // Older than 30 days.
  f.d.run("update channels_handoffs set created=?", Date.now() - 31 * day);
  await request(f.app).get(path).expect(404);
  await request(f.app).get(image).expect(404);
  f.d.run("update channels_handoffs set created=?", Date.now());
  await request(f.app).get(path).expect(200);
  // The shop uninstalled: the cascade removed the row.
  f.d.run("delete from stores where shop=?", shop);
  await request(f.app).get(path).expect(404);
  // With the flag off the routes do not exist.
  const off = fixture(t, { flag: "0" });
  await request(off.app).get(path).expect(404);
  await off.pos("link", { key: randomUUID(), variant: "12" }).expect(404);
});

test("POS: the emailed link carries the quantity and the attribution too", async (t) => {
  silence(t);
  const f = posFixture(t);
  await f
    .pos("handoff", {
      key: randomUUID(),
      variant: "12",
      email: inbox,
      consent: true,
      quantity: 2,
      location: "44",
      staff: "9",
    })
    .expect(200, { state: "sent" });
  const row = f.d.one("select * from channels_handoffs");
  assert.equal(row.quantity, 2);
  assert.equal(row.location, "44");
  assert.equal(row.mode, "email");
  assert.ok(f.sent[0].text.includes("/f/channels/h/" + row.code));
  const page = await request(f.app)
    .get("/f/channels/h/" + row.code)
    .expect(200);
  assert.match(page.text, /name="quantity" value="2"/);
  // Links without an address share the shop's daily limit with emails.
  const now = Date.now();
  for (let n = 0; n < 199; n++)
    f.d.run(
      "insert into channels_handoffs(shop,key,id,recipient,state,created,updated) values(?,?,?,?,?,?,?)",
      shop,
      "fill-" + n,
      "12",
      "",
      "sent",
      now,
      now,
    );
  await f
    .pos("link", { key: randomUUID(), variant: "12", quantity: 1 })
    .expect(429);
});

test("the panel reports wholesale preorders with their marker, beside the order report too", async (t) => {
  silence(t);
  const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
  const dom = new JSDOM(
    `<!doctype html><html lang="es"><body><p id="report">Orders: 4.</p><div id="wrap"></div>${html}</body></html>`,
    { runScripts: "dangerously" },
  );
  const w = dom.window;
  const evil = `<img src=x onerror="window.pwned=1">`;
  const asked = [];
  const view = {
    canEdit: true,
    text: strings,
    offers: [],
    checks: [],
    drafts: [],
    wholesale: {
      canView: true,
      totals: { drafts: 1, draftUnits: 4, orders: 2, units: 9, tests: 0 },
      rows: [
        {
          key: "11111111-1111-4111-8111-111111111111",
          id: "12",
          title: evil,
          channel: "wholesale",
          company: evil,
          quantity: 4,
          eta: "2027-03-01",
          state: "draft",
          name: "#D1",
          ordered: false,
          test: false,
          removing: false,
          created: Date.now(),
        },
        {
          key: "22222222-2222-4222-8222-222222222222",
          id: "12",
          title: "Lamp",
          channel: "wholesale",
          company: "",
          quantity: 9,
          eta: "2027-03-01",
          state: "ordered",
          name: "#D2",
          ordered: true,
          test: true,
          removing: false,
          created: Date.now(),
        },
      ],
    },
    pos: {
      links: 3,
      opened: 2,
      orders: 1,
      units: 2,
      places: [
        {
          location: "44",
          staff: null,
          links: 3,
          opened: 2,
          orders: 1,
          units: 2,
        },
      ],
    },
  };
  const draw = () =>
    w.psFeatures.channels(
      w.document.getElementById("wrap"),
      view,
      { items: [] },
      async (body) => {
        asked.push(body);
        return { ok: false, reason: "ordered" };
      },
      async () => draw(),
    );
  draw();
  draw();
  const list = w.document.getElementById("channelsWholesaleList");
  assert.equal(w.document.getElementById("channelsWholesale").hidden, false);
  assert.equal(list.children.length, 2);
  // Every row carries the marker, in the page language.
  for (const row of list.children)
    assert.equal(row.querySelector(".channelsMarker").textContent, "Mayorista");
  assert.ok(list.textContent.includes(evil));
  assert.equal(list.querySelector("img"), null);
  assert.match(list.children[1].textContent, /Empresa no registrada/);
  assert.match(list.children[1].textContent, /Pedido de prueba/);
  assert.match(
    w.document.getElementById("channelsWholesaleSummary").textContent,
    /2 pedido\(s\) con 9 unidad\(es\), y 1 pedido\(s\) preliminar\(es\) abierto\(s\) con 4 unidad\(es\)/,
  );
  // The dashboard's order report gets the same figures once, marked, and
  // keeps its own text.
  const report = w.document.getElementById("report");
  assert.match(report.textContent, /^Orders: 4\. /);
  assert.equal(report.querySelectorAll("[data-channels-wholesale]").length, 1);
  assert.equal(
    report.querySelector(".channelsMarker").textContent,
    "Mayorista",
  );
  // Only an open draft can be cancelled from here.
  const buttons = list.querySelectorAll("button");
  assert.equal(buttons.length, 1);
  buttons[0].click();
  await new Promise((done) => setTimeout(done, 10));
  // (The request object was made in the page's realm.)
  assert.deepEqual(JSON.parse(JSON.stringify(asked)), [
    {
      action: "channelsWholesaleCancel",
      key: "11111111-1111-4111-8111-111111111111",
    },
  ]);
  assert.match(
    w.document.getElementById("channelsWholesaleList").textContent,
    /ahora es un pedido/,
  );
  // POS hand-offs and what they led to.
  assert.match(
    w.document.getElementById("channelsPosReport").textContent,
    /3 enlace\(s\).*2 abierto\(s\).*1 pedido\(s\) online con 2 unidad\(es\)/,
  );
  assert.match(
    w.document.getElementById("channelsPosPlaces").textContent,
    /Ubicación POS 44 · personal sin indicar: 3 enlace\(s\), 1 pedido\(s\)/,
  );
  assert.equal(w.pwned, undefined);
  // Without order access the totals are shown and the list says why not.
  view.wholesale = {
    canView: false,
    totals: { drafts: 1, draftUnits: 4, orders: 0, units: 0, tests: 0 },
    rows: [],
  };
  draw();
  assert.match(
    w.document.getElementById("channelsWholesaleSummary").textContent,
    /Tu rol no puede ver pedidos/,
  );
  // Nothing tracked: no section and no line in the report.
  view.wholesale = { canView: true, totals: {}, rows: [] };
  draw();
  assert.equal(w.document.getElementById("channelsWholesale").hidden, true);
  assert.equal(report.querySelector("[data-channels-wholesale]"), null);
  assert.equal(report.textContent, "Orders: 4.");
});
