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
import { clearance } from "./index.js";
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

const app = (title, handle) => ({
  isPublished: true,
  publication: {
    id: "gid://shopify/Publication/" + title.length,
    name: title,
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
    name: title,
    catalog: {
      __typename: "CompanyLocationCatalog",
      id: "gid://shopify/CompanyLocationCatalog/1",
      title,
    },
  },
});

// Fake Shopify. `shopify` holds the answers a test wants. Every request is
// recorded, and anything unexpected fails the test instead of reaching out.
function fixture(t, { flag = "1", mail = true, role = "owner" } = {}) {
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
    scope: true,
    location: {
      id: "gid://shopify/CompanyLocation/5",
      company: {
        id: "gid://shopify/Company/3",
        mainContact: { id: "gid://shopify/CompanyContact/4" },
      },
    },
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
      case "ChannelsPublications":
        if (!shopify.scope) return denied();
        return data({
          product: {
            id: variables.id,
            resourcePublicationsV2: {
              pageInfo: { hasNextPage: false },
              nodes: shopify.publications,
            },
          },
        });
      case "ChannelsLocation":
        if (!shopify.scope) return denied();
        return data({ companyLocation: shopify.location });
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
        if (shopify.draftAnswer === "denied") return denied();
        if (shopify.draftAnswer === "rejected")
          return data({
            draftOrderCreate: {
              draftOrder: null,
              userErrors: [{ message: "Variant unavailable" }],
            },
          });
        const draft = {
          id: "gid://shopify/DraftOrder/" + (shopify.drafts.length + 1),
          name: "#D" + (shopify.drafts.length + 1),
          tags: variables.input.tags,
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
    features,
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
  assert.equal(codes({ publications: null }), "info:publications_unknown");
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
        { key: "_prestockit_plan", value: "900" },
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
  // A company without a main contact cannot receive a draft.
  f.shopify.location.company.mainContact = null;
  const writesBefore = writes();
  assert.deepEqual((await draft(randomUUID())).body, {
    ok: false,
    reason: "contact",
  });
  assert.equal(writes(), writesBefore);
});

test("POS: the session token is the only authority", async (t) => {
  silence(t);
  const f = fixture(t);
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
  await f.pos("offer", body, sessionToken({ sub: undefined })).expect(401);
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
  });
});

test("POS: staff register a customer for a restock alert", async (t) => {
  silence(t);
  const f = fixture(t);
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
  const f = fixture(t);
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
  assert.match(f.sent[0].text, /products\/lamp\?variant=12/);
  assert.match(f.sent[0].text, /2027-03-01/);
  // Once accepted, the address is gone. Only a keyed digest remains.
  const row = f.d.one("select * from channels_handoffs");
  assert.equal(row.payload, null);
  assert.equal(row.state, "sent");
  assert.doesNotMatch(JSON.stringify(row), /qa@example/);
  // Same key, or the same customer and variant again: no second email.
  await handoff().expect(200, { state: "sent" });
  await handoff({ key: randomUUID() }).expect(200, { state: "sent" });
  assert.equal(f.sent.length, 1);
  assert.equal(f.d.one("select count(*) n from channels_handoffs").n, 1);
});

test("POS: a throttled link is retried by the worker with the same message", async (t) => {
  silence(t);
  const f = fixture(t);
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
  f.mailer.status = 429;
  const key = randomUUID();
  await f
    .pos("handoff", { variant: "14", email: inbox, consent: true, key })
    .expect(202, { state: "pending" });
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
  const f = fixture(t, { mail: false });
  assert.deepEqual((await f.pos("offer", { variant: "11" })).body, {
    state: "none",
    title: "Lamp 11",
    eta: null,
    url: null,
    mail: false,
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
