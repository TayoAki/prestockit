// The feature as the registry runs it: actions behind the session and role
// checks, signed webhooks, the worker, privacy hooks, the flag and the panel.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { vault } from "../../db.js";
import { loadFeatures } from "../../registry.js";
import {
  day,
  iso,
  noon,
  remoteOrders,
  remotePlan,
  seed,
  shop,
} from "./fixture.mjs";

const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "deposits",
);
const scopes = {
  owner: "read_inventory,write_products,write_purchase_options,read_orders",
  // Can edit purchase options and cannot read orders.
  editor: "read_inventory,write_products,write_purchase_options",
  // Can read orders and cannot edit.
  reader: "read_inventory,read_products,read_purchase_options,read_orders",
};

async function fixture(t, { flag = "1", storefront = "1" } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    RESEND_API_KEY: "fixture",
    MAIL_FROM: "PreStockIt <alerts@example.test>",
    QA_INBOX: "buyer@example.test",
    ...(flag === null ? {} : { FEATURE_DEPOSITS: flag }),
    ...(storefront === null ? {} : { DEPOSITS_STOREFRONT: storefront }),
  };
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
      tokenExchange: async ({ sessionToken }) => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "online-secret",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: true,
              email_verified: true,
            },
            associated_user_scope: scopes[sessionToken],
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
  const mails = [];
  const { app, d, work } = build(env, () => api, {
    features,
    deliver: async (url, options) => {
      mails.push(JSON.parse(options.body));
      return Response.json({ id: "mail-" + mails.length });
    },
  });
  d.run(
    "insert into stores(shop,token) values(?,?)",
    shop,
    vault(Buffer.from(env.DATA_KEY, "base64")).seal(shop, {
      accessToken: "offline-secret",
      refreshToken: "refresh",
      expires: Date.now() + 3600000,
    }),
  );
  const item = seed(d);
  const plans = remotePlan({ eta: item().eta });
  const orders = remoteOrders();
  const tokens = [];
  const fetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = fetch;
  });
  // The only way out of the process. Anything unexpected fails the test.
  globalThis.fetch = async (url, { body, headers }) => {
    assert.equal(new URL(url).hostname, shop);
    const { query, variables } = JSON.parse(body);
    if (/Deposits/.test(query)) {
      tokens.push([
        /Deposits(\w+)/.exec(query)[1],
        headers["X-Shopify-Access-Token"],
      ]);
      const g = /DepositsPlan|DepositsTerms/.test(query) ? plans.g : orders.g;
      return Response.json({ data: await g(query, variables) });
    }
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
    if (/productVariants/.test(query))
      return Response.json({
        data: {
          productVariants: { nodes: [], pageInfo: { hasNextPage: false } },
        },
      });
    throw Error("Unexpected Shopify request");
  };
  const admin = (body, token = "owner") => {
    const call = request(app).post("/admin");
    if (token) call.set("Authorization", "Bearer " + token);
    return call.send(body);
  };
  const hook = (topic, payload, signed = true) =>
    request(app)
      .post("/hooks")
      .set("X-Shopify-Shop-Domain", shop)
      .set("X-Shopify-Topic", topic)
      .set("X-Shopify-Event-Id", "event-" + topic)
      .set("X-Shopify-Triggered-At", new Date().toISOString())
      .set("x-fixture", signed ? "signed" : "invalid")
      .send(payload);
  const terms = {
    deposit: { type: "percentage", value: 20 },
    balance: { mode: "date", date: iso(10) },
    discount: { type: "percentage", value: 10 },
  };
  const apply = { action: "depositsApply", id: "10", plan: "42", terms };
  return {
    app,
    d,
    work,
    admin,
    hook,
    item,
    plans,
    orders,
    mails,
    tokens,
    apply,
    terms,
    env,
  };
}
function silence(t) {
  const lines = [];
  for (const level of ["error", "info", "warn"])
    t.mock.method(console, level, (...args) => lines.push(args.join(" ")));
  return lines;
}
const rows = (d, table) =>
  d.all("select * from " + table + " where shop=?", shop);

test("deposit actions need a session, the right role and a valid body", async (t) => {
  silence(t);
  const { d, admin, plans, apply } = await fixture(t);
  await admin(apply, null).expect(401);
  await admin(apply, "forged").expect(401);
  // Reading orders does not allow changing purchase options or charging.
  await admin(apply, "reader").expect(403, { error: "staff_access" });
  await admin(
    {
      action: "depositsBalanceDate",
      id: "10",
      plan: "42",
      balance: { mode: "fulfillment" },
      orders: true,
    },
    "reader",
  ).expect(403);
  await admin({ action: "depositsCollect", order: "1" }, "reader").expect(403);
  // Editing purchase options does not allow reading or charging orders.
  await admin({ action: "depositsCollect", order: "1" }, "editor").expect(403);
  await admin({ action: "depositsOrder", order: "1" }, "editor").expect(403);
  assert.equal(plans.state.mutations.length, 0);

  for (const body of [
    { ...apply, shop: "other.myshopify.com" },
    { ...apply, id: "10 or 1" },
    {
      ...apply,
      terms: { ...apply.terms, deposit: { type: "percentage", value: 120 } },
    },
    { action: "depositsCollect", order: "1", amount: "1.00" },
    { action: "depositsOrder" },
    {
      action: "depositsBalanceDate",
      id: "10",
      plan: "42",
      balance: { mode: "date" },
      orders: true,
    },
  ])
    await admin(body).expect(400);
  await admin({ ...apply, plan: "43" }).expect(409, { error: "not_published" });
  await admin({ action: "depositsOrder", order: "1" }).expect(404, {
    error: "unknown_order",
  });
  await admin({ action: "depositsCollect", order: "1" }).expect(404);
  assert.equal(plans.state.mutations.length, 0);
  assert.equal(rows(d, "deposits_plans").length, 0);
});

test("a merchant adds deposit terms, a buyer orders, and the balance is collected", async (t) => {
  silence(t);
  const { d, admin, hook, work, plans, orders, tokens, apply, terms, mails } =
    await fixture(t);
  const first = await admin({ action: "load" }).expect(200);
  assert.deepEqual(first.body.features.deposits.plans, []);
  assert.deepEqual(
    first.body.features.deposits.eligible.map(({ id, plan, title, price }) => [
      id,
      plan,
      title,
      price,
    ]),
    [["10", "42", "Blue lamp", "100.00"]],
  );

  await admin(apply).expect(200, { ok: true });
  // The staff member's own token made the change, like the built-in actions.
  assert.ok(tokens.every(([, token]) => token === "online-secret"));
  assert.equal(plans.state.billing.checkoutCharge.value.percentage, 20);
  assert.equal(plans.state.pricing[0].adjustmentValue.percentage, 10);
  await admin(apply).expect(200, { ok: false, reason: "already_applied" });
  assert.equal(plans.state.mutations.length, 1);

  const loaded = (await admin({ action: "load" }).expect(200)).body.features
    .deposits;
  assert.deepEqual(loaded.eligible, []);
  assert.equal(loaded.storefront, true);
  assert.deepEqual(
    [
      loaded.plans[0].state,
      loaded.plans[0].live,
      loaded.plans[0].balanceDay,
      loaded.plans[0].estimate,
    ],
    [
      "active",
      true,
      iso(10),
      { price: "90.00", saving: "10.00", today: "18.00", later: "72.00" },
    ],
  );
  assert.deepEqual(loaded.plans[0].terms, terms);
  assert.deepEqual(loaded.orders, []);
  // Staff who cannot read orders see the plans and no order.
  const limited = (await admin({ action: "load" }, "editor").expect(200)).body
    .features.deposits;
  assert.equal(limited.orders, undefined);
  assert.equal(limited.counts, undefined);
  assert.equal(limited.plans.length, 1);

  // Webhooks must be signed.
  orders.place(5, { total: "90.00", received: "18.00" });
  await hook(
    "orders/create",
    { id: 5, financial_status: "partially_paid" },
    false,
  ).expect(401);
  assert.equal(rows(d, "deposits_orders").length, 0);
  await hook("orders/create", {
    id: 5,
    financial_status: "partially_paid",
  }).expect(200);
  await hook("orders/create", {
    id: 5,
    financial_status: "partially_paid",
  }).expect(200);
  assert.equal(rows(d, "deposits_orders").length, 1);

  tokens.length = 0;
  await work();
  // The worker reads with the app's own offline token.
  assert.ok(
    tokens.length && tokens.every(([, token]) => token === "offline-secret"),
  );
  const [order] = (await admin({ action: "load" }).expect(200)).body.features
    .deposits.orders;
  assert.deepEqual(
    [
      order.order,
      order.state,
      order.paid,
      order.owed,
      order.total,
      order.next.code,
      order.next.at,
    ],
    [
      "5",
      "scheduled",
      "18.00",
      "72.00",
      "90.00",
      "charge_on_date",
      noon(iso(10)),
    ],
  );

  // The balance is not due: a person cannot charge it early.
  assert.equal(order.collectable, false);
  const early = await admin({ action: "depositsCollect", order: "5" }).expect(
    200,
  );
  assert.deepEqual(
    [early.body.ok, early.body.result, early.body.order.collectable],
    [false, "not_due", false],
  );
  assert.equal(orders.state.charges.length, 0);
  // The agreed date arrives.
  d.run(
    "update deposits_orders set agreed=?,due=?",
    Date.now() - 1000,
    Date.now() - 1000,
  );
  assert.equal(
    (await admin({ action: "load" }).expect(200)).body.features.deposits
      .orders[0].collectable,
    true,
  );

  // A failed manual collection: the timeline shows it and the buyer is told.
  orders.state.outcome = "decline";
  const collected = await admin({
    action: "depositsCollect",
    order: "5",
  }).expect(200);
  assert.deepEqual([collected.body.ok, collected.body.result], [true, "sent"]);
  assert.equal(tokens.at(-1)[1], "offline-secret");
  assert.equal(orders.state.charges.length, 1);
  const again = await admin({ action: "depositsCollect", order: "5" }).expect(
    200,
  );
  assert.deepEqual(
    [again.body.ok, again.body.result],
    [false, "not_collectable"],
  );
  assert.equal(orders.state.charges.length, 1);
  d.run("update deposits_orders set next=0");
  await work();
  const view = (
    await admin({ action: "depositsOrder", order: "5" }).expect(200)
  ).body;
  assert.deepEqual(
    view.entries.map(({ kind }) => kind),
    ["deposit", "scheduled", "attempt", "failed", "notified"],
  );
  assert.deepEqual(
    [
      view.state,
      view.reason,
      view.paid,
      view.owed,
      view.next.code,
      view.next.by,
    ],
    ["failed", "card_declined", "18.00", "72.00", "retry_on_date", "app"],
  );
  assert.equal(view.entries[2].manual, true);
  assert.equal(mails.length, 1);
  assert.deepEqual(mails[0].to, ["buyer@example.test"]);
  // Nothing about the buyer is stored with the order, its events or the mail record.
  const stored = JSON.stringify([
    rows(d, "deposits_orders"),
    rows(d, "deposits_events"),
    rows(d, "feature_mail"),
  ]);
  for (const secret of ["buyer@example.test", "#1001", "example.test/orders"])
    assert.ok(!stored.includes(secret), secret);

  // The retry succeeds.
  orders.state.outcome = "success";
  d.run("update deposits_orders set next=0");
  await work();
  d.run("update deposits_orders set next=0");
  await work();
  const done = (
    await admin({ action: "depositsOrder", order: "5" }).expect(200)
  ).body;
  assert.deepEqual(
    [done.state, done.owed, done.next.code],
    ["paid", "0.00", "none"],
  );
  assert.equal(orders.state.charges.length, 2);
  assert.equal(mails.length, 1);
});

test("a deposit cannot be applied until the storefront can sell one", async (t) => {
  silence(t);
  for (const storefront of [null, "0", "true"]) {
    const { d, admin, plans, apply, terms } = await fixture(t, { storefront });
    assert.equal(
      (await admin({ action: "load" }).expect(200)).body.features.deposits
        .storefront,
      false,
    );
    // Percentage and fixed deposits are refused before anything is written:
    // the live preorder stays on sale exactly as it was.
    for (const deposit of [terms.deposit, { type: "fixed", value: "25.00" }])
      await admin({ ...apply, terms: { ...terms, deposit } }).expect(200, {
        ok: false,
        reason: "storefront_unsupported",
      });
    assert.equal(plans.state.mutations.length, 0);
    assert.equal(rows(d, "deposits_plans").length, 0);
    assert.equal(plans.state.billing.checkoutCharge.value.percentage, 100);
    // A discount on a plan paid in full is something the storefront sells.
    await admin({
      ...apply,
      terms: {
        deposit: { type: "full" },
        balance: null,
        discount: terms.discount,
      },
    }).expect(200, { ok: true });
    assert.equal(plans.state.billing.checkoutCharge.value.percentage, 100);
    assert.equal(
      plans.state.billing.remainingBalanceChargeTrigger,
      "NO_REMAINING_BALANCE",
    );
    assert.equal(plans.state.pricing[0].adjustmentValue.percentage, 10);
  }
});

test("with the flag off the feature is inert, and still purges", async (t) => {
  const lines = silence(t);
  for (const flag of ["0", null]) {
    const { app, d, admin, hook, work, plans, orders, apply } = await fixture(
      t,
      { flag },
    );
    await admin(apply).expect(400);
    await admin({ action: "depositsCollect", order: "1" }).expect(400);
    await hook("orders/create", {
      id: 5,
      financial_status: "partially_paid",
    }).expect(400);
    const loaded = await admin({ action: "load" }).expect(200);
    assert.equal(loaded.body.features?.deposits, undefined);
    const page = await request(app).get("/?shop=" + shop);
    assert.ok(!page.text.includes("psFeatures ??= {}).deposits"));

    // Data written while the flag was on: an order that is due is not
    // charged, a redacted order is erased and an old one expires.
    d.run(
      "insert into deposits_plans(shop,plan,id,groupid,state,terms,created,updated) values(?,'42','10','g','active','{}',1,1)",
      shop,
    );
    const put = (id, state, closed) =>
      d.run(
        "insert into deposits_orders(shop,order_id,state,next,closed,created,updated) values(?,?,?,0,?,?,?)",
        shop,
        id,
        state,
        closed,
        Date.now(),
        Date.now(),
      );
    put("1", "scheduled", null);
    put("2", "scheduled", null);
    put("3", "paid", Date.now() - 91 * day);
    orders.place(1);
    await hook("customers/redact", {
      shop_domain: shop,
      customer: { id: 3 },
      orders_to_redact: [2],
    }).expect(200);
    await work();
    assert.deepEqual(
      rows(d, "deposits_orders").map(({ order_id, state }) => [
        order_id,
        state,
      ]),
      [["1", "scheduled"]],
    );
    assert.equal(orders.state.charges.length, 0);
    assert.equal(plans.state.mutations.length, 0);
    await hook("shop/redact", { shop_domain: shop }).expect(200);
    for (const table of [
      "deposits_plans",
      "deposits_orders",
      "deposits_events",
    ])
      assert.equal(d.all("select * from " + table).length, 0);
  }
  assert.ok(!lines.some((line) => /buyer@|#1001/.test(line)));
});

test("signed privacy webhooks erase an order's record while the flag is on", async (t) => {
  silence(t);
  const { d, admin, hook, work, orders, apply } = await fixture(t);
  await admin(apply).expect(200, { ok: true });
  for (const id of [5, 6]) {
    orders.place(id);
    await hook("orders/create", {
      id,
      financial_status: "partially_paid",
    }).expect(200);
  }
  await work();
  assert.equal(rows(d, "deposits_events").length, 4);
  const redact = {
    shop_domain: shop,
    customer: { id: 3 },
    orders_to_redact: [5],
  };
  await hook("customers/redact", redact, false).expect(401);
  assert.equal(rows(d, "deposits_orders").length, 2);
  await hook("customers/redact", redact).expect(200);
  await hook("customers/redact", redact).expect(200);
  assert.deepEqual(
    rows(d, "deposits_orders").map(({ order_id }) => order_id),
    ["6"],
  );
  assert.deepEqual(
    [...new Set(rows(d, "deposits_events").map((e) => e.order_id))],
    ["6"],
  );
  await admin({ action: "depositsOrder", order: "5" }).expect(404);
});

const copy = () => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  const w = new JSDOM(
    "<!doctype html><html lang='fr'><body><div id='cards'></div></body></html>",
    {
      runScripts: "outside-only",
    },
  ).window;
  w.eval(/<script>([\s\S]*)<\/script>/.exec(html)[1]);
  return w;
};
test("the panel ships the same strings in English, French and Spanish", () => {
  const w = copy();
  const shape = (value) =>
    typeof value === "string"
      ? (value.match(/\{\w+\}/g) ?? []).sort().join()
      : Object.fromEntries(
          Object.entries(value).map(([key, inner]) => [key, shape(inner)]),
        );
  const { en, fr, es } = w.psDepositsCopy;
  assert.deepEqual(shape(fr), shape(en));
  assert.deepEqual(shape(es), shape(en));
  assert.notEqual(fr.title, en.title);
  assert.notEqual(es.title, en.title);
  w.close();
});

test("the panel renders the timeline and next action, and hides controls by role", async () => {
  const w = copy();
  const parent = w.document.getElementById("cards");
  const order = {
    order: "5",
    state: "failed",
    currency: "EUR",
    total: "90.00",
    paid: "18.00",
    owed: "72.00",
    collectable: true,
    next: { code: "retry_on_date", by: "app", at: Date.UTC(2099, 0, 5) },
  };
  const view = {
    canEdit: true,
    storefront: true,
    plans: [
      {
        id: "10",
        plan: "42",
        title: "Blue lamp",
        live: true,
        state: "active",
        terms: {
          deposit: { type: "percentage", value: 20 },
          balance: { mode: "date", date: "2099-01-01" },
          discount: null,
        },
        balanceDay: "2099-01-01",
        currency: "EUR",
        estimate: { today: "18.00", later: "72.00" },
      },
    ],
    eligible: [{ id: "11", plan: "43", title: "Red lamp", eta: "2099-02-01" }],
    orders: [order],
  };
  const calls = [];
  const answer = async (body) => {
    calls.push(body);
    if (body.action === "depositsOrder")
      return {
        currency: "EUR",
        entries: [
          { at: 1, kind: "deposit", amount: "18.00" },
          {
            at: 2,
            kind: "failed",
            code: "card_declined",
            retry: Date.UTC(2099, 0, 5),
          },
        ],
      };
    return { ok: false, reason: "balance_date_past" };
  };
  let reloads = 0;
  const draw = (data) =>
    w.psFeatures.deposits(
      parent,
      data,
      { shop },
      answer,
      async () => reloads++,
    );
  draw(view);
  const text = () => parent.textContent;
  // French, from the document language.
  assert.match(text(), /Acomptes et soldes/);
  assert.match(text(), /Paiement échoué/);
  assert.match(
    text(),
    /Le même moyen de paiement sera réessayé le 5 janv\. 2099/,
  );
  assert.match(text(), /Acompte de 20 % à la commande, solde le 1 janv\. 2099/);
  assert.equal(
    parent.querySelector("[data-order] a").href,
    "https://" + shop + "/admin/orders/5",
  );
  const buttons = () =>
    [...parent.querySelectorAll("button")].map((b) => b.textContent);
  assert.deepEqual(buttons(), [
    "Historique des paiements",
    "Encaisser maintenant",
    "Enregistrer",
    "Appliquer",
  ]);
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  parent.querySelector("[data-order] button").click();
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    { action: "depositsOrder", order: "5" },
  ]);
  assert.match(text(), /Acompte payé à la commande : 18,00/);
  assert.match(
    text(),
    /Paiement échoué \(card_declined\)\. Prochaine tentative le 5 janv\. 2099/,
  );

  // A refusal is explained in the merchant's language. Nothing reloads.
  parent.querySelector("[data-plan] button").click();
  await settle();
  assert.equal(calls[1].action, "depositsBalanceDate");
  assert.equal(
    [calls[1].id, calls[1].plan, calls[1].orders].join(),
    "10,42,true",
  );
  assert.match(
    parent.querySelector("[role=status]").textContent,
    /doit être dans le futur/,
  );
  parent.querySelector("[data-apply] button").click();
  await settle();
  assert.equal(
    [calls[2].action, calls[2].id, calls[2].plan].join(),
    "depositsApply,11,43",
  );
  assert.equal(reloads, 0);

  // A refused collection says why.
  w.confirm = () => true;
  parent.querySelectorAll("[data-order] button")[1].click();
  await settle();
  assert.equal(calls.at(-1).action, "depositsCollect");
  assert.match(
    parent.querySelector("[role=status]").textContent,
    /ne peut pas être débitée/,
  );

  // Until the storefront can sell a deposit, only "full price" is offered.
  parent.replaceChildren();
  draw({ ...view, storefront: false });
  const choice = parent.querySelector("[data-apply] select:nth-of-type(2)");
  assert.deepEqual(
    [...choice.options].map((option) => option.value),
    ["full"],
  );
  assert.match(
    parent.querySelector("[data-storefront]").textContent,
    /pas encore disponibles/,
  );
  parent.querySelector("[data-apply] button").click();
  await settle();
  const last = JSON.parse(JSON.stringify(calls.at(-1)));
  assert.deepEqual(
    [last.action, last.terms.deposit, last.terms.balance],
    ["depositsApply", { type: "full" }, null],
  );
  // An order that is not collectable has no "collect" button.
  parent.replaceChildren();
  draw({ ...view, orders: [{ ...order, collectable: false }] });
  assert.ok(!buttons().includes("Encaisser maintenant"));

  // Staff who cannot edit get no charging or editing control.
  parent.replaceChildren();
  draw({ ...view, canEdit: false });
  assert.deepEqual(buttons(), ["Historique des paiements"]);
  // The plain enabled marker and a failed load draw nothing and do not throw.
  parent.replaceChildren();
  draw(true);
  draw({ failed: true });
  assert.equal(parent.children.length, 0);
  w.close();
});

test("the cart terms block is Liquid only and translated", () => {
  const block = readFileSync(
    new URL(
      "../../extensions/preorder/blocks/cart-terms.liquid",
      import.meta.url,
    ),
    "utf8",
  );
  const schema = JSON.parse(
    /{% schema %}([\s\S]*){% endschema %}/.exec(block)[1],
  );
  assert.equal(schema.target, "section");
  assert.deepEqual(schema.enabled_on, { templates: ["cart"] });
  assert.ok(schema.name.length <= 25);
  assert.ok(!/<script|javascript|fetch\(/i.test(block));
  for (const field of [
    "selling_plan_allocation",
    "checkout_charge_amount",
    "remaining_balance_charge_amount",
    "compare_at_price",
  ])
    assert.ok(block.includes(field), field);
  for (const sample of [
    "Due today",
    "À payer aujourd’hui",
    "A pagar hoy",
    "Preorder saving",
    "Économie précommande",
    "Ahorro por pedido anticipado",
  ])
    assert.ok(block.includes(sample), sample);
  // Every string variable is assigned in all three languages.
  const assigned = [...block.matchAll(/assign (t_\w+) =/g)].map((m) => m[1]);
  for (const name of new Set(assigned))
    assert.equal(assigned.filter((n) => n === name).length, 3, name);
  // Everything printed is escaped or a money or date filter.
  for (const [, output] of block.matchAll(/{{-?\s*([^}]*?)\s*-?}}/g))
    assert.match(
      output,
      /\| (escape|money|date: format: 'date')$|^block\.shopify_attributes$/,
      output,
    );
  // The date the block reads is the one the plan builder writes.
  assert.ok(block.includes("split: 'balance due '"));
  assert.ok(block.includes("contains 'balance at shipping'"));
});
