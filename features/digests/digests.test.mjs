import test from "node:test";
import assert from "node:assert/strict";
import { fixture, shop, ownerEmail } from "../_reporting/fixture.mjs";
import { compose, lastPeriod, preorders } from "./index.js";
import { copy } from "./copy.js";

const day = 86400000;
// Tuesday 1 December 2026, 09:00 UTC. The week of 23 to 29 November ended
// yesterday and November ended today, so both summaries are due.
const tuesday = Date.UTC(2026, 11, 1, 9);
const clock = (t, now = tuesday) =>
  t.mock.timers.enable({ apis: ["Date"], now });
const plan = "gid://shopify/SellingPlan/77";
const orderPage = (nodes, next = null) => ({
  orders: {
    pageInfo: { hasNextPage: Boolean(next), endCursor: next },
    nodes,
  },
});
const preorder = (id, quantity, rest = {}) => ({
  id: "gid://shopify/Order/" + id,
  test: false,
  lineItems: {
    pageInfo: { hasNextPage: false, endCursor: null },
    nodes: [
      { id: "l" + id, quantity, sellingPlan: { sellingPlanId: plan } },
      { id: "m" + id, quantity: 9, sellingPlan: null },
    ],
  },
  ...rest,
});
function seeded(t, options = {}) {
  const f = fixture(t, ["digests", "attribution"], {
    flags: { FEATURE_ATTRIBUTION: "0" },
    orders: () => orderPage([preorder(1, 2), preorder(2, 1, { test: true })]),
    ...options,
  });
  f.d.run("insert into plans(shop,plan) values(?,?)", shop, "77");
  f.item("101", "Blue <mug>");
  f.item("102", "Amber lamp");
  // In the week 23 to 29 November: three signups, one sent, one failed.
  const inWeek = Date.UTC(2026, 10, 25, 12);
  f.alert("101", "a@example.test", { created: inWeek });
  f.alert("101", "b@example.test", { created: inWeek });
  f.alert("102", "c@example.test", { created: inWeek, sent: inWeek + day });
  const failed = f.alert("102", "d@example.test", {
    created: Date.UTC(2026, 10, 10),
  });
  // A database trigger stamps failed_at with the real clock, so set the
  // test's own time afterwards.
  f.d.run("update alerts set attempt=7 where code=?", failed);
  f.d.run("update alerts set failed_at=? where code=?", inWeek, failed);
  // The week before: one signup.
  f.alert("102", "e@example.test", {
    created: Date.UTC(2026, 10, 18),
    sent: Date.UTC(2026, 10, 19),
  });
  f.d.run(
    "insert into waitlist_withdrawals(shop,day,total) values(?,?,2)",
    shop,
    Math.floor(inWeek / day),
  );
  f.enable = async (body = { weekly: true, monthly: true, locale: "en" }) => {
    await f.admin("digestsSave", "owner", body).expect(200);
    // Switched on before the periods ended.
    f.d.run(
      "update digests_settings set enabled_at=?1,monthly_enabled_at=?1",
      Date.UTC(2026, 10, 1),
    );
  };
  f.runs = () =>
    Object.fromEntries(
      f.d
        .all("select kind,period,state from digests_runs")
        .map((r) => [r.kind + " " + r.period, r.state]),
    );
  return f;
}

test("periods are the last completed UTC week and month", () => {
  const week = lastPeriod("weekly", tuesday);
  assert.equal(week.key, "2026-11-23");
  assert.equal(new Date(week.end).toISOString(), "2026-11-30T00:00:00.000Z");
  // On a Monday the week that just ended is the one reported.
  assert.equal(
    lastPeriod("weekly", Date.UTC(2026, 10, 30, 0, 5)).key,
    "2026-11-23",
  );
  assert.equal(
    lastPeriod("weekly", Date.UTC(2026, 10, 29, 23)).key,
    "2026-11-16",
  );
  const month = lastPeriod("monthly", tuesday);
  assert.equal(month.key, "2026-11");
  assert.equal(new Date(month.start).toISOString(), "2026-11-01T00:00:00.000Z");
  assert.equal(
    new Date(month.previous).toISOString(),
    "2026-10-01T00:00:00.000Z",
  );
  assert.equal(lastPeriod("monthly", Date.UTC(2027, 0, 3)).key, "2026-12");
});

test("the owner receives weekly and monthly summaries with alert and preorder totals", async (t) => {
  clock(t);
  const f = seeded(t);
  await f.enable();
  await f.work();
  assert.deepEqual(f.runs(), {
    "weekly 2026-11-23": "sent",
    "monthly 2026-11": "sent",
  });
  assert.equal(f.sent.length, 2);
  const weekly = f.sent.find((m) => m.subject.startsWith("Weekly"));
  assert.deepEqual(weekly.to, [ownerEmail]);
  assert.equal(
    weekly.subject,
    "Weekly summary for " + shop + ": Nov 23, 2026 to Nov 29, 2026",
  );
  for (const line of [
    "- New requests: 3 (previous period: 1)",
    "- Alerts sent: 1 (previous period: 1)",
    "- Alerts that could not be delivered: 1",
    "- Requests withdrawn by buyers: 2",
    "- Buyers waiting now: 2",
    "- Blue <mug>: 2 waiting, 2 units",
    "- Preorder orders: 1",
    "- Preorder units: 2",
  ])
    assert.ok(weekly.text.includes(line), line + "\n" + weekly.text);
  // Item titles are escaped in the HTML part.
  assert.ok(weekly.html.includes("Blue &lt;mug&gt;"));
  assert.ok(!weekly.html.includes("<mug>"));
  // Attribution is off, so there is no recovered-orders section.
  assert.ok(!weekly.text.includes("recovered"));
  const monthly = f.sent.find((m) => m.subject.startsWith("Monthly"));
  assert.ok(monthly.text.includes("- New requests: 5 (previous period: 0)"));
  // No buyer address anywhere in what was sent or logged.
  const dump = JSON.stringify(f.sent) + f.lines.join("\n");
  assert.ok(!/[a-e]@example\.test/.test(dump));
  // Each summary is sent once, however often the worker runs.
  await f.work();
  await f.work();
  assert.equal(f.sent.length, 2);
  // The sealed message is dropped once it has been accepted.
  assert.equal(
    f.d.one("select count(*) n from digests_runs where payload is not null").n,
    0,
  );
});

test("summaries follow the chosen language and include recovered orders when attribution is on", async (t) => {
  clock(t);
  const f = seeded(t, { flags: { FEATURE_ATTRIBUTION: "1" } });
  await f.enable({ weekly: true, monthly: false, locale: "fr" });
  f.d.run(
    `insert into attribution_matches(shop,order_tag,id,recipient,alert_tag,units,amount,currency,alert_sent,ordered,created)
     values(?,?,?,?,?,?,?,?,?,?,?)`,
    shop,
    "o1",
    "101",
    "r1",
    "a1",
    2,
    45500,
    "EUR",
    1,
    Date.UTC(2026, 10, 26),
    1,
  );
  await f.work();
  assert.equal(f.sent.length, 1);
  const [mail] = f.sent;
  assert.ok(mail.subject.startsWith("Résumé hebdomadaire pour " + shop));
  assert.ok(mail.text.includes("Nouvelles demandes"));
  assert.match(mail.text, /1 commandes, 2 unités, 45,50\s€/);
  assert.ok(mail.html.includes('lang="fr"'));
  // Every string exists in all three languages.
  assert.deepEqual(Object.keys(copy.fr), Object.keys(copy.en));
  assert.deepEqual(Object.keys(copy.es), Object.keys(copy.en));
  const es = compose(
    shop,
    "monthly",
    "es",
    lastPeriod("monthly", tuesday),
    {
      current: { signups: 1, sent: 1, failed: 0, withdrawn: 0 },
      before: { signups: 0, sent: 0, failed: 0, withdrawn: 0 },
      waiting: 0,
      top: [],
      recovered: [],
    },
    null,
  );
  assert.ok(es.subject.startsWith("Resumen mensual de "));
  assert.ok(es.text.includes("Nadie espera una reposición"));
  assert.ok(es.text.includes("No se pudieron leer los totales"));
  assert.ok(es.text.includes("No hay pedidos recuperados"));
});

test("a throttled or lost delivery is retried with the identical message and the same key", async (t) => {
  clock(t);
  const f = seeded(t);
  await f.enable({ weekly: true, monthly: false, locale: "en" });
  f.failMail(429);
  await f.work();
  assert.deepEqual(f.runs(), { "weekly 2026-11-23": "retry" });
  assert.equal(f.sent.length, 1);
  // Not again within five minutes.
  await f.work();
  assert.equal(f.sent.length, 1);
  // New activity after the first attempt must not change the message.
  f.alert("101", "z@example.test", { created: Date.UTC(2026, 10, 27) });
  t.mock.timers.setTime(tuesday + 6 * 60000);
  f.failMail(200);
  await f.work();
  assert.equal(f.sent.length, 2);
  assert.deepEqual(f.sent[1], f.sent[0]);
  assert.deepEqual(f.runs(), { "weekly 2026-11-23": "sent" });
  // Shopify was asked for the order totals once, not once per attempt.
  assert.equal(f.shopify.filter((q) => /RecentPreorders/.test(q)).length, 1);
});

test("an unconfirmed delivery is never repeated after the idempotency window", async (t) => {
  clock(t);
  const f = seeded(t);
  await f.enable({ weekly: true, monthly: false, locale: "en" });
  f.failMail(500);
  await f.work();
  assert.deepEqual(f.runs(), { "weekly 2026-11-23": "retry" });
  t.mock.timers.setTime(tuesday + 24 * 3600000);
  f.failMail(200);
  await f.work();
  assert.deepEqual(f.runs(), { "weekly 2026-11-23": "uncertain" });
  assert.equal(f.sent.length, 1);
});

test("when Shopify cannot be read the summary is sent without preorder totals after three tries", async (t) => {
  clock(t);
  let calls = 0;
  const f = seeded(t, {
    orders: () => {
      calls++;
      throw Error("scope");
    },
  });
  await f.enable({ weekly: true, monthly: false, locale: "en" });
  await f.work();
  await f.work();
  assert.deepEqual(f.runs(), { "weekly 2026-11-23": "collecting" });
  const first = calls;
  t.mock.timers.setTime(tuesday + 11 * 60000);
  await f.work();
  t.mock.timers.setTime(tuesday + 22 * 60000);
  await f.work();
  assert.ok(calls > first);
  assert.deepEqual(f.runs(), { "weekly 2026-11-23": "sent" });
  assert.ok(f.sent[0].text.includes("could not be read from Shopify"));
  assert.ok(f.sent[0].text.includes("- New requests: 3"));
});

test("nothing is sent for a period that ended before opt-in, long ago, or after switching off", async (t) => {
  clock(t);
  const f = seeded(t);
  // Switched on today: the first summary is for the period that ends next.
  await f.admin("digestsSave", "owner", {
    weekly: true,
    monthly: true,
    locale: "en",
  });
  await f.work();
  assert.deepEqual(f.runs(), {});
  // Three days after the period ended it is too late to be useful.
  f.d.run(
    "update digests_settings set enabled_at=?1,monthly_enabled_at=?1",
    Date.UTC(2026, 10, 1),
  );
  t.mock.timers.setTime(Date.UTC(2026, 11, 4, 9));
  await f.work();
  assert.deepEqual(f.runs(), {});
  // Due on Monday 7 December, but switched off before the worker ran.
  t.mock.timers.setTime(Date.UTC(2026, 11, 7, 9));
  f.d.run(
    `insert into digests_runs(shop,kind,period,state,attempts,created,updated)
     values(?,'weekly','2026-11-30','collecting',0,?,0)`,
    shop,
    Date.now(),
  );
  await f.admin("digestsSave", "owner", {
    weekly: false,
    monthly: false,
    locale: "en",
  });
  await f.work();
  assert.deepEqual(f.runs(), { "weekly 2026-11-30": "cancelled" });
  assert.equal(f.sent.length, 0);
});

test("only the verified owner can configure, and the recipient is the session's own address", async (t) => {
  clock(t);
  const f = seeded(t);
  const body = { weekly: true, monthly: false, locale: "es" };
  await f.admin("digestsSave", null, body).expect(401);
  await f.admin("digestsSave", "forged", body).expect(401);
  for (const token of ["staff", "viewer"]) {
    const refused = await f.admin("digestsSave", token, body).expect(403);
    assert.deepEqual(refused.body, { error: "staff_access" });
    await f.admin("digestsPreview", token, { kind: "weekly" }).expect(403);
  }
  // A body cannot name a recipient or another shop.
  await f
    .admin("digestsSave", "owner", { ...body, to: "x@example.test" })
    .expect(400);
  await f.admin("digestsSave", "owner", { ...body, locale: "de" }).expect(400);
  await f.admin("digestsPreview", "owner", { kind: "daily" }).expect(400);
  assert.equal(f.d.one("select count(*) n from digests_settings").n, 0);
  const saved = (await f.admin("digestsSave", "owner", body).expect(200)).body;
  assert.equal(saved.recipient, ownerEmail);
  // Sealed at rest.
  const row = f.d.one("select recipient from digests_settings");
  assert.ok(!row.recipient.includes("owner@"));
  assert.equal(f.v.open(shop, row.recipient), ownerEmail);
  assert.deepEqual(
    (await f.admin("load", "staff").expect(200)).body.features.digests,
    { owner: false },
  );
  const view = (await f.admin("load", "owner").expect(200)).body.features
    .digests;
  assert.deepEqual(
    [view.weekly, view.monthly, view.locale, view.recipient],
    [true, false, "es", ownerEmail],
  );
  // The preview composes the same text without sending anything.
  const preview = (
    await f.admin("digestsPreview", "owner", { kind: "weekly" }).expect(200)
  ).body;
  assert.ok(preview.subject.startsWith("Resumen semanal de " + shop));
  assert.ok(preview.text.includes("Solicitudes nuevas: 3"));
  assert.ok(preview.text.includes("Pedidos anticipados: 1"));
  assert.equal(f.sent.length, 0);
});

test("digests is inert with its flag off, and retention still runs", async (t) => {
  clock(t);
  const f = seeded(t, {
    flags: { FEATURE_DIGESTS: "0", FEATURE_ATTRIBUTION: "0" },
  });
  await f
    .admin("digestsSave", "owner", {
      weekly: true,
      monthly: true,
      locale: "en",
    })
    .expect(400);
  // Settings left over from when the flag was on are not acted on.
  f.d.run(
    "insert into digests_settings(shop,weekly,monthly,locale,recipient,enabled_at,updated) values(?,?,?,?,?,?,?)",
    shop,
    1,
    1,
    "en",
    f.v.seal(shop, ownerEmail),
    Date.UTC(2026, 10, 1),
    1,
  );
  const now = Date.now();
  for (const [period, created, payload] of [
    ["2026-08-03", now - 101 * day, null],
    ["2026-11-16", now - 3 * day, "sealed"],
    ["2026-11-23", now - 3600000, "sealed"],
  ])
    f.d.run(
      "insert into digests_runs(shop,kind,period,state,payload,created,updated) values(?,'weekly',?,'retry',?,?,?)",
      shop,
      period,
      payload,
      created,
      created,
    );
  f.d.run(
    "insert into digests_days values(?,?,1,1,0,0)",
    shop,
    Math.floor(now / day) - 120,
  );
  f.d.run(
    "insert into digests_days values(?,?,1,1,0,0)",
    shop,
    Math.floor(now / day) - 5,
  );
  await f.work();
  assert.equal(f.sent.length, 0);
  assert.deepEqual(
    f.d
      .all("select period,payload from digests_runs order by period")
      .map((r) => ({ ...r })),
    [
      { period: "2026-11-16", payload: null },
      { period: "2026-11-23", payload: "sealed" },
    ],
  );
  assert.equal(f.d.one("select count(*) n from digests_days").n, 1);
  // Uninstall removes the owner's address and everything else. Back to the
  // real clock: the server ignores an uninstall dated before the install.
  t.mock.timers.reset();
  await f.hook("app/uninstalled", {}).expect(200);
  for (const table of ["digests_settings", "digests_runs", "digests_days"])
    assert.equal(f.d.one("select count(*) n from " + table).n, 0, table);
});

test("preorder counting pages through orders and long orders, within a budget", async () => {
  const d = {
    all: () => [{ plan: "77" }],
  };
  const calls = [];
  const g = async (query, variables) => {
    calls.push(variables);
    if (/OrderLines/.test(query))
      return {
        order: {
          lineItems: {
            pageInfo: { hasNextPage: false },
            nodes: [{ quantity: 5, sellingPlan: { sellingPlanId: plan } }],
          },
        },
      };
    if (!variables.after)
      return orderPage(
        [
          preorder(1, 2, {
            lineItems: {
              pageInfo: { hasNextPage: true, endCursor: "more" },
              nodes: [{ quantity: 2, sellingPlan: { sellingPlanId: plan } }],
            },
          }),
          preorder(1, 2),
        ],
        "page2",
      );
    return orderPage([
      preorder(3, 4),
      {
        id: "gid://shopify/Order/4",
        test: false,
        lineItems: {
          pageInfo: { hasNextPage: false },
          nodes: [{ quantity: 1, sellingPlan: { sellingPlanId: "other" } }],
        },
      },
    ]);
  };
  const start = Date.UTC(2026, 10, 23);
  const totals = await preorders(d, shop, g, start, start + 7 * day);
  assert.deepEqual(totals, { orders: 2, units: 11, complete: true });
  assert.equal(
    calls[0].filter,
    "created_at:>='2026-11-23T00:00:00.000Z' AND created_at:<'2026-11-30T00:00:00.000Z'",
  );
  // A shop without registered plans asks Shopify nothing.
  assert.deepEqual(
    await preorders({ all: () => [] }, shop, () => assert.fail(), 0, 1),
    { orders: 0, units: 0, complete: true },
  );
  // An endless history stops at the budget and says so.
  let n = 0;
  const endless = await preorders(
    d,
    shop,
    async () => orderPage([preorder(++n, 1)], "c" + n),
    0,
    1,
  );
  assert.deepEqual(endless, { orders: 20, units: 20, complete: false });
});

test("turning on a second digest never backfills a period that already ended", async (t) => {
  clock(t);
  const f = seeded(t);
  await f.enable({ weekly: true, monthly: false, locale: "en" });
  await f
    .admin("digestsSave", "owner", {
      weekly: true,
      monthly: true,
      locale: "en",
    })
    .expect(200);
  await f.work();
  assert.deepEqual(f.runs(), { "weekly 2026-11-23": "sent" });
  assert.equal(f.sent.length, 1);
});

test("turning a digest off and on again does not revive a pending retry", async (t) => {
  clock(t);
  const f = seeded(t);
  await f.enable({ weekly: true, monthly: false, locale: "en" });
  f.failMail(429);
  await f.work();
  for (const weekly of [false, true])
    await f
      .admin("digestsSave", "owner", { weekly, monthly: false, locale: "en" })
      .expect(200);
  t.mock.timers.setTime(tuesday + 6 * 60000);
  await f.work();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.runs(), { "weekly 2026-11-23": "cancelled" });
  assert.equal(f.d.one("select payload from digests_runs").payload, null);
});

test("a queued digest cannot reach a previous owner", async (t) => {
  clock(t);
  const f = seeded(t);
  await f.enable({ weekly: true, monthly: false, locale: "en" });
  f.failMail(429);
  await f.work();
  f.d.run(
    "update digests_settings set recipient=?",
    f.v.seal(shop, "new@example.test"),
  );
  t.mock.timers.setTime(tuesday + 6 * 60000);
  await f.work();
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.runs(), { "weekly 2026-11-23": "cancelled" });
  assert.equal(f.d.one("select payload from digests_runs").payload, null);
});
