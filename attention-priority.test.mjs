import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "./server.js";
import { vault } from "./db.js";
import { sync } from "./shop.js";
import { notifications } from "./alerts.js";
import { delays } from "./delays.js";
import { saveDraft, finishOffer } from "./campaigns.js";
import { startDelivery, finishDelivery } from "./mail.js";

const shop = "themelizard.myshopify.com",
  other = "foreign.myshopify.com",
  product = (n) => "gid://shopify/Product/" + n;
const group = "gid://shopify/SellingPlanGroup/51";
const approval = { action: "publish", revision: 1, date: "2099-01-03" };
const active = "31";
function catalog({ deleted = false, mismatch = false } = {}) {
  const rows = [
    ["11", 9, "Tee / Small"],
    ["12", 9, "Tee / Medium"],
    ["13", 90, "Hoodie"],
    ["14", 6, "Disabled"],
    ["15", 7, "Removed"],
    ["16", 8, "Expired"],
    [active, 5, "Cap"],
  ];
  return {
    shop: { currencyCode: "USD" },
    productVariants: {
      pageInfo: { hasNextPage: false },
      nodes: rows
        .filter(([id]) => !(deleted && id === "15"))
        .map(([id, n, displayName]) => ({
          id: "gid://shopify/ProductVariant/" + id,
          displayName,
          sku: "QA-" + id,
          price: "10",
          inventoryItem: { tracked: true },
          sellableOnlineQuantity: 0,
          inventoryPolicy: id === active ? "CONTINUE" : "DENY",
          sellingPlanGroups: {
            nodes:
              id === active ? [{ id: mismatch ? group + "9" : group }] : [],
          },
          product: {
            id: product(n),
            variantsCount: { count: n === 9 ? 2 : 1 },
            publishedAt: "2026-11-01",
            handle: "sample-" + n,
            requiresSellingPlan: id === active,
          },
        })),
    },
  };
}

// Seed a mixed synthetic store. Session exchange and remote reads are local
// fixtures. The real dashboard loads the Express projections from SQLite.
async function dashboard(t, exportsEnabled = false) {
  const key = randomBytes(32),
    v = vault(key);
  const env = {
    NODE_ENV: "staging",
    ENABLE_ORDER_EXPORTS: exportsEnabled ? "1" : "0",
    APP_URL: "https://example.test",
    SHOPIFY_API_KEY: "test-client",
    SHOPIFY_API_SECRET: "test-only",
    DB_PATH: ":memory:",
    DATA_KEY: key.toString("base64"),
    RESEND_API_KEY: "test",
    RESEND_WEBHOOK_SECRET: "whsec_" + randomBytes(32).toString("base64"),
    MAIL_FROM: "sender@example.test",
    RESEND_WEBHOOK_SOURCE: "isolated-staging-team",
    RESEND_WEBHOOK_SENDER: "sender@example.test",
    QA_INBOX: "inbox@example.test",
    PLACEMENT_URL: "https://placement.example.test/",
    PLACEMENT_TOKEN: randomBytes(32).toString("hex"),
  };
  const state = { owner: true, groupMismatch: true, visible: false };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const params = JSON.parse(options.body);
    if (String(url) === env.PLACEMENT_URL)
      return Response.json({
        ...params,
        theme: "1",
        total: 1,
        visible: Number(state.visible),
        mounted: true,
      });
    assert.equal(url, "https://" + shop + "/admin/api/2026-10/graphql.json");
    const name = /^query (\w+)/.exec(params.query)?.[1];
    const data = {
      Access: {
        currentAppInstallation: { accessScopes: [{ handle: "read_orders" }] },
      },
      OrderScopes: {
        currentAppInstallation: { accessScopes: [{ handle: "read_orders" }] },
      },
      OrderZone: { shop: { ianaTimezone: "America/New_York" } },
      Hooks: {
        webhookSubscriptions: {
          nodes: [{ id: "1", uri: env.APP_URL + "/hooks/inventory" }],
        },
      },
      RecentPreorders: {
        orders: { nodes: [], pageInfo: { hasNextPage: false } },
      },
      Catalog: catalog({ deleted: true, mismatch: state.groupMismatch }),
    }[name];
    assert.ok(data, "Unknown remote operation");
    return Response.json({ data });
  });
  const { app, d } = build(env, () => ({
    session: {
      decodeSessionToken: async () => ({
        sub: "1",
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        exp: Math.floor(Date.now() / 1000) + 120,
        aud: env.SHOPIFY_API_KEY,
      }),
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online",
          onlineAccessInfo: {
            associated_user: {
              id: 1,
              account_owner: state.owner,
              email_verified: true,
              email: "admin@example.test",
            },
            associated_user_scope: state.owner
              ? "write_products,read_inventory,write_purchase_options,read_orders"
              : "read_products,read_inventory,read_purchase_options",
          },
        },
      }),
    },
  }));
  const alerts = notifications(d, v, env);
  for (const tenant of [shop, other]) {
    d.run(
      "insert into stores(shop,token) values(?,?)",
      tenant,
      v.seal(tenant, { accessToken: "offline", expires: Date.now() + 999999 }),
    );
    await sync(d, tenant, async () => catalog({ mismatch: true }));
  }
  const subscribe = (tenant, id, n) =>
    assert.equal(
      alerts.subscribe(tenant, id, "buyer" + n + "@example.test").changes,
      1,
    );
  // Same buyer on two sizes. Product/9 and Product/90 should tie at three.
  for (const [id, count] of [
    ["11", 2],
    ["12", 1],
    ["13", 3],
    ["14", 1],
    ["15", 1],
    ["16", 1],
  ])
    for (let n = 0; n < count; n++)
      subscribe(shop, id, (id === "12" ? "11" : id) + "-" + n);
  subscribe(other, "13", 1);
  const foreign = () => d.all("select * from alerts where shop=?", other);
  const saved = foreign();
  t.after(() => assert.deepEqual(foreign(), saved));
  d.run(
    "update alerts set created=? where shop=? and id='16'",
    Date.now() - 91 * 86400000,
    shop,
  );
  d.run(
    "insert into alert_preferences(shop,id,enabled,revision) values(?,'14',0,1)",
    shop,
  );
  await sync(d, shop, async () => catalog({ deleted: true, mismatch: true }));
  const target = d.one(
    "select * from items where shop=? and id=?",
    shop,
    active,
  );
  saveDraft(d, shop, target, {
    date: approval.date,
    name: "Wave",
    revision: 0,
  });
  d.run("insert into protections(shop,id) values(?,?)", shop, active);
  d.run(
    "insert into offer_changes values(?,?,1,'publish','pending',?,null)",
    shop,
    active,
    Date.now(),
  );
  d.run(
    "update items set plan='41',groupid=?,eta=? where shop=? and id=?",
    group,
    approval.date,
    shop,
    active,
  );
  d.run("insert into plans values(?,'41')", shop);
  await assert.rejects(
    sync(d, shop, async () => {
      throw Error("Unavailable");
    }),
    /Unavailable/,
  );
  const page = await request(app).get("/").query({ shop }).expect(200);
  const w = new JSDOM(page.text, { runScripts: "outside-only" }).window;
  t.after(() => w.close());
  const post = async (body) =>
    (
      await request(app)
        .post("/admin")
        .set("Authorization", "Bearer qa")
        .send(body)
        .expect(200)
    ).body;
  const snapshots = [];
  w.shopify = { idToken: async () => "qa" };
  w.fetch = async (url, options) => {
    assert.equal(url, "/admin");
    const input = JSON.parse(options.body);
    const result = await post(input);
    if (["load", "sync"].includes(input.action)) snapshots.push(result);
    return Response.json(result);
  };
  for (const script of w.document.querySelectorAll("script:not([src])"))
    await w.eval(script.textContent);
  const find = (s) => w.document.querySelector(s);
  const all = (s) => Array.from(w.document.querySelectorAll(s));
  const refresh = async () => {
    const previous = snapshots.length;
    await find("#sync").onclick();
    assert.equal(snapshots.length, previous + 1, find("#notice").textContent);
  };
  assert.equal(snapshots.length, 1, find("#notice").textContent);
  return {
    app,
    d,
    v,
    env,
    state,
    find,
    all,
    refresh,
    post,
    data: () => snapshots.at(-1),
  };
}

test("PS-02-08 active requests tie by product ID, exclude disabled, deleted, expired and foreign requests, and drill down to exact sizes", async (t) => {
  const { data, find, all } = await dashboard(t);
  assert.deepEqual(
    data().operations.demand.map((p) => [p.product, p.total, p.sizes]),
    [
      [product(9), 3, 2],
      [product(90), 3, 1],
    ],
  );
  const demand = find('[data-workspace-card="demand"]');
  demand.open = true;
  const buttons = demand.querySelectorAll("button");
  assert.equal(buttons.length, 2);
  buttons[0].click();
  const rows = all("#list article");
  assert.deepEqual(rows.map((row) => row.getAttribute("aria-label")).sort(), [
    "Tee / Medium",
    "Tee / Small",
  ]);
  for (const [size, label] of [
    ["Medium", /^1 active request\b/],
    ["Small", /^2 active requests\b/],
  ]) {
    assert.ok(
      all(`#list [aria-label="Tee / ${size}"] small`).some((field) =>
        label.test(field.textContent.trim()),
      ),
    );
  }
  assert.doesNotMatch(JSON.stringify(data()), /@example\.test|buyer\d/);
  assert.doesNotMatch(find("#list").textContent, /@example\.test/);
  buttons[1].click();
  assert.deepEqual(
    all("#list article").map((row) => row.getAttribute("aria-label")),
    ["Hoodie"],
  );
});

test("PS-02-09 verified publish replay, pause, schedule and provider acceptance appear once without personal details", async (t) => {
  const { app, data, d, env, v, find, refresh, state } = await dashboard(t);
  assert.equal(
    data().operations.recent.some((e) => e.kind === "publish"),
    false,
  );
  state.groupMismatch = false;
  await refresh();
  finishOffer(d, shop, active, approval);
  const published = () =>
    d.one(
      "select changed from offer_changes where shop=? and id=? and operation='publish' and revision=1",
      shop,
      active,
    ).changed;
  const original = published();
  const clock = t.mock.method(Date, "now", () => original + 60000);
  try {
    finishOffer(d, shop, active, approval);
    assert.equal(
      published(),
      original,
      "A replay must preserve the time of the first acknowledgment",
    );
  } finally {
    clock.mock.restore();
  }
  d.run(
    "update items set plan=null,groupid=null,eta=null where shop=? and id=?",
    shop,
    active,
  );
  const queue = delays(d, v, env);
  const event = {
    fulfillment_order: {
      id: "gid://shopify/FulfillmentOrder/777",
      fulfill_at: "2099-01-05T12:00:00Z",
    },
  };
  for (let i = 0; i < 2; i++) queue.enqueue(shop, event, "same-event");
  const { key } = d.one("select key from delays where shop=?", shop);
  d.run(
    "update delay_context set order_tag='private-tag',original=? where shop=? and key=?",
    approval.date,
    shop,
    key,
  );
  d.run(
    "update delays set state='accepted',payload=null where shop=? and key=?",
    shop,
    key,
  );
  const job = startDelivery(d, shop, "delay", key);
  finishDelivery(d, shop, job, env, "accepted", "private-provider-ref", false, {
    from: env.MAIL_FROM,
    to: [env.QA_INBOX],
  });
  await refresh();
  const recent = data().operations.recent;
  for (const kind of ["publish", "paused", "rescheduled", "mail_accepted"]) {
    const entries = recent.filter((row) => row.kind === kind);
    assert.equal(entries.length, 1, kind);
    assert.ok(
      Number.isSafeInteger(entries[0].at) && entries[0].at <= Date.now(),
    );
  }
  assert.deepEqual(
    recent.map((e) => e.at),
    recent.map((e) => e.at).sort((a, b) => b - a),
  );
  const timeline = find('[data-workspace-card="activity"]').textContent;
  assert.match(timeline, /Offer published/);
  assert.match(timeline, /Preorder paused/);
  assert.match(timeline, /rescheduled/i);
  assert.match(timeline, /accepted/i);
  assert.doesNotMatch(
    timeline + JSON.stringify(recent),
    /delivered|@example\.test|private-tag|private-provider-ref|FulfillmentOrder|same-event/i,
  );
  // PS-02-12. A provider acceptance can still bounce. A replay must not
  // count a second failure or expose the recipient in the dashboard.
  const body = JSON.stringify({
    type: "email.bounced",
    created_at: new Date().toISOString(),
    data: {
      email_id: "private-provider-ref",
      from: env.MAIL_FROM,
      to: [env.QA_INBOX],
    },
  });
  const stamp = String(Math.floor(Date.now() / 1000));
  const eventId = "bounce-event";
  const mac = createHmac(
    "sha256",
    Buffer.from(env.RESEND_WEBHOOK_SECRET.slice(6), "base64"),
  )
    .update([eventId, stamp, body].join("."))
    .digest("base64");
  for (let i = 0; i < 2; i++) {
    await request(app)
      .post("/hooks/resend")
      .set({
        "Content-Type": "application/json",
        "svix-id": eventId,
        "svix-timestamp": stamp,
        "svix-signature": "v1," + mac,
      })
      .send(body)
      .expect(204);
  }
  await refresh();
  assert.equal(data().notifications.states.bounced, 1);
  assert.equal(data().notifications.states.accepted, undefined);
  assert.equal(data().notifications.jobs[0].confirmations, 1);
  assert.equal(
    data().operations.recent.filter((e) => e.kind === "mail_bounced").length,
    1,
  );
  assert.match(
    find('[data-workspace-card="activity"]').textContent,
    /Email bounced/,
  );
  assert.doesNotMatch(
    JSON.stringify(data()),
    /buyer@example\.test|private-provider-ref|bounce-event/,
  );
  state.owner = false;
  await refresh();
  assert.ok(
    !data().operations.recent.some((e) => /mail_|rescheduled/.test(e.kind)),
  );
});

test("PS-02-08/09 demotion removes alert totals and owner-only demand from both the response and rendered dashboard", async (t) => {
  const { data, find, refresh, state } = await dashboard(t);
  assert.ok(data().stats.waiting > 0);
  assert.ok(find('[data-workspace-card="demand"]'));
  state.owner = false;
  await refresh();
  for (const key of ["waiting", "sent", "failed"])
    assert.equal(Object.hasOwn(data().stats, key), false, key);
  assert.equal(data().operations.waiting, undefined);
  assert.equal(data().operations.demand?.length ?? 0, 0);
  assert.equal(data().notifications, null);
  assert.equal(find('[data-workspace-card="demand"]'), null);
  assert.equal(find("#mailCenter").hidden, true);
  assert.doesNotMatch(
    find("#stats").textContent + find("#list").textContent,
    /Pending alerts|Emails accepted|Failed alerts|\d+ active request/i,
  );
});

test("PS-02-10/12/13 unsafe checkout outranks mail and maintenance, persistent warnings clear only on independent recovery", async (t) => {
  const { d, find, all, refresh, state, post } = await dashboard(t);
  const warnings = () =>
    all("#psChecks .warning")
      .map((el) => el.textContent)
      .join("\n");
  const unsafe = /Checkout protection/i,
    maintenance = /verification is out of date/i,
    placement = /live block check/i,
    mail = /held requests/i,
    repair = /uncertain publication attempts/i;
  for (const issue of [unsafe, maintenance, placement, mail, repair])
    assert.match(warnings(), issue);
  assert.ok(warnings().search(unsafe) < warnings().search(mail));
  assert.ok(warnings().search(mail) < warnings().search(maintenance));
  assert.ok(find('#psChecks a[href="#mailCenter"]'));
  assert.equal(find("#progress").firstElementChild.id, "psChecks");
  assert.equal(
    all("#psChecks button").some((b) => /dismiss/i.test(b.textContent)),
    false,
  );
  await refresh();
  assert.doesNotMatch(warnings(), maintenance);
  for (const issue of [unsafe, placement, mail, repair])
    assert.match(warnings(), issue);
  const inspect = async () => {
    all("#psChecks button")
      .find((b) => /Check placement for Cap/.test(b.textContent))
      .click();
    const panel = find('#list details.livePlacement[data-variant="31"]');
    assert.equal(panel.open, true);
    await panel.querySelector("button").onclick();
  };
  await inspect();
  assert.match(warnings(), placement);
  state.visible = true;
  await inspect();
  assert.doesNotMatch(warnings(), placement);
  for (const issue of [unsafe, mail, repair]) assert.match(warnings(), issue);
  state.groupMismatch = false;
  await refresh();
  assert.doesNotMatch(warnings(), unsafe);
  assert.match(warnings(), mail);
  assert.match(warnings(), repair);
  finishOffer(d, shop, active, approval);
  await refresh();
  assert.doesNotMatch(warnings(), repair);
  assert.match(warnings(), mail);
  await post({ action: "enroll", id: "14", enabled: true, revision: 1 });
  await refresh();
  for (const issue of [unsafe, maintenance, placement, mail, repair])
    assert.doesNotMatch(warnings(), issue);
  // Fixing a mail hold or a block cannot attest the remaining sales surfaces.
  assert.match(warnings(), /^Channel review required for [1-9]/);
  assert.equal(all("#psChecks .warning").length, 1);
});

test("PS-13-29 registration download stays hidden when exports are off", async (t) => {
  const { data, find } = await dashboard(t);
  assert.equal(data().canExportRegistrations, false);
  assert.ok(find("#ps-registration-report").hidden);
});

test("PS-13-29 PS-16-06 the owner registration export rechecks real dashboard access after demotion", async (t) => {
  const { app, data, post, find, state, refresh } = await dashboard(t, true);
  const panel = find("#ps-registration-report");
  assert.equal(data().canExportRegistrations, true);
  assert.equal(panel.hidden, false);
  const filters = { view: "registrations", period: "retained", state: "all" };
  const response = await post({ action: "orders", filters });
  assert.equal(response.rows.length, 8);
  assert.equal(response.zone, "America/New_York");
  const download = {
    action: "orders",
    filters: { ...filters, proof: response.proof },
  };
  const { csv } = await post(download);
  assert.equal(csv.trim().split("\r\n").length, 9);
  assert.doesNotMatch(csv, /buyer|example|https|@|myshopify/i);
  panel.open = true;
  state.owner = false;
  await refresh();
  assert.equal(data().canExportRegistrations, false);
  assert.ok(panel.hidden);
  assert.equal(panel.open, false);
  await request(app)
    .post("/admin")
    .set("Authorization", "Bearer qa")
    .send(download)
    .expect(403);
});
