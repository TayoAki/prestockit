import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { JSDOM } from "jsdom";
import { fixture, shop, variant } from "../support/fixture.mjs";
import { recordMilestone, summary } from "./index.js";
import { decide, resultCodes, cooldownDays } from "./review.js";
import { copy } from "./copy.js";

const day = 86400000;
const hour = 3600000;
const on = { FEATURE_MILESTONES: "1" };
const healthy = (d) =>
  d.run(
    "insert into catalog_health(shop,attempted,completed,state) values(?,?,?,'ready')",
    shop,
    Date.now(),
    Date.now(),
  );
const installed = (d, ago) =>
  d.run(
    "update installations set installed=? where shop=?",
    Date.now() - ago,
    shop,
  );
const events = (d) =>
  d
    .all("select kind,at,elapsed,exact from milestones_events order by kind")
    .map((row) => ({ ...row }));
function sentAlert(d, id, recipient, at) {
  d.run(
    "insert into alerts(shop,id,recipient,email,code,created,sent) values(?,?,?,'',?,?,?)",
    shop,
    String(id),
    recipient,
    "code-" + recipient,
    at - 1000,
    at,
  );
}

test("words exist in English, French and Spanish", () => {
  const keys = (value) =>
    Object.entries(value).flatMap(([key, inner]) =>
      typeof inner === "object" ? keys(inner).map((k) => key + "." + k) : [key],
    );
  assert.deepEqual(keys(copy.fr), keys(copy.en));
  assert.deepEqual(keys(copy.es), keys(copy.en));
  // Nothing of ours asks for a review or offers anything for one.
  assert.doesNotMatch(
    JSON.stringify(copy),
    /\breview|\brating|\bstars?\b|discount|reward|\bavis\b|reseña|étoile|estrella/i,
  );
});

test("the first alert sent is recorded once with the time since install", async (t) => {
  const { d, work, admin } = fixture(t, ["milestones"], on);
  installed(d, 3 * day);
  await work();
  assert.deepEqual(events(d), []);
  variant(d, 11);
  const at = Date.now() - 2 * hour;
  sentAlert(d, 11, "r1", at);
  sentAlert(d, 11, "r2", at + hour);
  await work();
  const [row] = events(d);
  assert.equal(row.kind, "alert_sent");
  assert.equal(row.at, at);
  assert.equal(row.exact, 1);
  assert.ok(Math.abs(row.elapsed - (3 * day - 2 * hour)) < 5000);
  // Later passes and later alerts change nothing.
  sentAlert(d, 11, "r3", at - hour);
  await work();
  assert.deepEqual(events(d), [row]);
  const { body } = await admin({ action: "load" }).expect(200);
  assert.deepEqual(body.features.milestones.milestones, [
    { kind: "preorder_order", reached: false, days: null },
    { kind: "alert_sent", reached: true, days: 2 },
  ]);
  // Nothing detects a recovered sale yet, so it is not shown as an open
  // goal. Once another feature reports one, it appears.
  recordMilestone(d, shop, "recovered_sale", Date.now());
  assert.deepEqual(
    (await admin({ action: "load" }).expect(200)).body.features.milestones
      .milestones[2],
    { kind: "recovered_sale", reached: true, days: 3 },
  );
  // Only counts and durations are kept: no recipient, variant or code.
  const stored = JSON.stringify([
    ...d.all("select * from milestones_events"),
    ...d.all("select * from milestones_state"),
  ]);
  assert.doesNotMatch(stored, /r1|code-|"11"/);
});

test("the first preorder order is found from Shopify without storing the order", async (t) => {
  const pages = [];
  let fail = false;
  const { d, work } = fixture(t, ["milestones"], on, {
    graphql(query, variables) {
      if (!/MilestoneOrders/.test(query)) return;
      if (fail) throw Error("access denied");
      // No identifier or customer field is ever requested.
      assert.doesNotMatch(query, /\bid\b|customer|email|name|address/);
      pages.push(variables);
      return { orders: pages.next() };
    },
  });
  installed(d, 5 * day);
  const created = new Date(Date.now() - day).toISOString();
  const line = (plan) => ({
    sellingPlan: plan
      ? { sellingPlanId: "gid://shopify/SellingPlan/" + plan }
      : null,
  });
  const page = (nodes, more = false) => ({
    pageInfo: {
      hasNextPage: more,
      endCursor: more ? "c" + pages.length : null,
    },
    nodes,
  });
  // No offer yet: Shopify is not asked at all.
  await work();
  assert.equal(pages.length, 0);
  d.run("insert into plans(shop,plan) values(?,?)", shop, "501");

  // Orders without our plan, a test order, and a failing read are skipped.
  pages.next = () =>
    page([
      {
        createdAt: created,
        test: false,
        lineItems: { nodes: [line(null), line("999")] },
      },
      { createdAt: created, test: true, lineItems: { nodes: [line("501")] } },
    ]);
  await work();
  assert.equal(pages.length, 1);
  assert.deepEqual(events(d), []);
  // At most one read an hour.
  await work();
  assert.equal(pages.length, 1);
  d.run("update milestones_state set order_tried=order_tried-?", 2 * hour);
  fail = true;
  await work();
  assert.deepEqual(events(d), []);
  fail = false;
  d.run("update milestones_state set order_tried=order_tried-?", 2 * hour);
  pages.next = () =>
    page([
      { createdAt: created, test: false, lineItems: { nodes: [line("501")] } },
    ]);
  await work();
  const [row] = events(d);
  assert.equal(row.kind, "preorder_order");
  assert.equal(row.at, Date.parse(created));
  assert.equal(row.exact, 1);
  assert.equal(Math.floor(row.elapsed / day), 4);
  // Found: Shopify is never asked again.
  const reads = pages.length;
  d.run("update milestones_state set order_tried=order_tried-?", 2 * hour);
  await work();
  assert.equal(pages.length, reads);
});

test("an order found on a later pass keeps the exactness of the first scan", async (t) => {
  let nodes = [];
  const filters = [];
  const { d, work } = fixture(t, ["milestones"], on, {
    graphql(query, variables) {
      if (!/MilestoneOrders/.test(query)) return;
      filters.push(variables.filter);
      return { orders: { pageInfo: { hasNextPage: false }, nodes } };
    },
  });
  // Installed long before the feature was switched on: the first scan
  // reaches back 60 days, not to the install.
  installed(d, 200 * day);
  d.run("insert into plans(shop,plan) values(?,?)", shop, "501");
  await work();
  assert.equal(filters.length, 1);
  assert.deepEqual(
    {
      ...d.one(
        "select order_exact, order_from is not null scanned from milestones_state",
      ),
    },
    { order_exact: 0, scanned: 1 },
  );
  // The first matching order arrives later and is found on the second pass.
  nodes = [
    {
      createdAt: new Date().toISOString(),
      test: false,
      lineItems: {
        nodes: [
          { sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/501" } },
        ],
      },
    },
  ];
  d.run("update milestones_state set order_tried=order_tried-?", 2 * hour);
  await work();
  assert.equal(filters.length, 2);
  const [row] = events(d);
  assert.equal(row.kind, "preorder_order");
  assert.equal(row.exact, 0);
  // Kept for the merchant, left out of the operator's median.
  assert.deepEqual(summary(d).preorder_order, {
    shops: 1,
    measured: 0,
    medianHours: null,
  });
});

test("a recent install stays exact when the order is found on a later pass", async (t) => {
  let nodes = [];
  const { d, work } = fixture(t, ["milestones"], on, {
    graphql(query) {
      if (!/MilestoneOrders/.test(query)) return;
      return { orders: { pageInfo: { hasNextPage: false }, nodes } };
    },
  });
  installed(d, 5 * day);
  d.run("insert into plans(shop,plan) values(?,?)", shop, "501");
  await work();
  assert.equal(
    d.one("select order_exact from milestones_state").order_exact,
    1,
  );
  nodes = [
    {
      createdAt: new Date().toISOString(),
      test: false,
      lineItems: {
        nodes: [
          { sellingPlan: { sellingPlanId: "gid://shopify/SellingPlan/501" } },
        ],
      },
    },
  ];
  d.run("update milestones_state set order_tried=order_tried-?", 2 * hour);
  await work();
  assert.equal(events(d)[0].exact, 1);
  assert.equal(summary(d).preorder_order.measured, 1);
});

test("a success that may predate tracking is kept but not measured", (t) => {
  const { d } = fixture(t, ["milestones"], on);
  d.run("update installations set installed=null where shop=?", shop);
  assert.equal(recordMilestone(d, shop, "recovered_sale", Date.now()), true);
  assert.equal(recordMilestone(d, shop, "recovered_sale", Date.now()), false);
  assert.deepEqual(
    events(d).map(({ kind, elapsed, exact }) => ({ kind, elapsed, exact })),
    [{ kind: "recovered_sale", elapsed: null, exact: 0 }],
  );
  assert.throws(() => recordMilestone(d, shop, "refund"));
  assert.equal(recordMilestone(d, "other.myshopify.com", "alert_sent"), false);
  installed(d, 10 * hour);
  recordMilestone(d, shop, "alert_sent", Date.now());
  assert.deepEqual(summary(d), {
    preorder_order: { shops: 0, measured: 0, medianHours: null },
    alert_sent: { shops: 1, measured: 1, medianHours: 10 },
    recovered_sale: { shops: 1, measured: 0, medianHours: null },
  });
});

test("review timing rules", () => {
  const now = Date.now();
  const base = {
    now,
    owner: true,
    installed: now - 10 * day,
    events: [
      { reached: true, at: now - day },
      { reached: false, at: null },
    ],
    asks: [],
    blocked: false,
    cooldown: 90,
  };
  const why = (change) => {
    const result = decide({ ...base, ...change });
    return result.ask ? "ask" : result.reason;
  };
  assert.equal(why({}), "ask");
  assert.equal(why({ owner: false }), "not_owner");
  assert.equal(why({ events: [{ reached: false, at: null }] }), "no_success");
  assert.equal(why({ installed: now - day }), "recent_install");
  assert.equal(why({ blocked: true }), "open_problem");
  assert.equal(
    why({ events: [{ reached: true, at: now - 40 * day }] }),
    "stale_success",
  );
  // Never twice in a short period, whatever the first outcome was.
  for (const code of [
    null,
    "success",
    "cooldown-period",
    "merchant-ineligible",
  ])
    assert.equal(why({ asks: [{ asked: now - 30 * day, code }] }), "cooldown");
  // A prompt that could not open is retried, but not for a week.
  assert.equal(
    why({ asks: [{ asked: now - 2 * day, code: "mobile-app" }] }),
    "cooldown",
  );
  assert.equal(
    why({ asks: [{ asked: now - 8 * day, code: "mobile-app" }] }),
    "ask",
  );
  // After the cooldown only a new success earns another ask.
  assert.equal(
    why({ asks: [{ asked: now - 100 * day, code: "success" }] }),
    "ask",
  );
  assert.equal(
    why({
      asks: [{ asked: now - 100 * day, code: "success" }],
      events: [{ reached: true, at: now - 120 * day }],
    }),
    "no_new_success",
  );
  assert.equal(
    why({
      asks: [
        { asked: now - 300 * day, code: "success" },
        { asked: now - 100 * day, code: null },
      ],
    }),
    "yearly_limit",
  );
  assert.equal(
    why({ asks: [{ asked: now - 700 * day, code: "already-reviewed" }] }),
    "reviewed",
  );
  assert.equal(cooldownDays({}), 90);
  assert.equal(cooldownDays({ MILESTONES_REVIEW_COOLDOWN_DAYS: "7" }), 90);
  assert.equal(cooldownDays({ MILESTONES_REVIEW_COOLDOWN_DAYS: "120" }), 120);
  assert.equal(resultCodes.length, 10);
});

test("the review ask is recorded before the prompt and never repeated", async (t) => {
  // Both features ship together. Support's flag stays off here.
  const { d, admin } = fixture(t, ["milestones", "support"], on);
  healthy(d);
  installed(d, 10 * day);
  const ask = async () =>
    (await admin({ action: "load" }).expect(200)).body.features.milestones
      .review.ask;
  const begin = async () =>
    (await admin({ action: "milestonesReviewBegin" }).expect(200)).body;
  // No success yet.
  assert.equal(await ask(), false);
  assert.deepEqual(await begin(), { ok: false, reason: "no_success" });
  recordMilestone(d, shop, "alert_sent", Date.now() - hour);
  assert.equal(await ask(), true);

  // An open problem holds the ask back: a broken button...
  variant(d, 11, { plan: "501" });
  d.run(
    `insert into placement_checks(shop,id,theme,template,product,surface,checked,outcome)
     values(?,'11','1','product','gid://shopify/Product/1','live',?,'missing')`,
    shop,
    Date.now(),
  );
  assert.equal(await ask(), false);
  assert.deepEqual(await begin(), { ok: false, reason: "open_problem" });
  d.run("update placement_checks set outcome='verified'");
  // One buyer who unsubscribed, or one address the provider refused while
  // other alerts keep going out, is not an open problem.
  const ended = (recipient, state) => {
    d.run(
      "insert into alerts(shop,id,recipient,email,code,created,attempt,failed_at) values(?,'11',?,'',?,?,7,?)",
      shop,
      recipient,
      "code-" + recipient,
      Date.now() - hour,
      Date.now() - hour,
    );
    d.run(
      "insert into mail_jobs(shop,job,kind,alert_code,state,started,updated) values(?,?,'restock',?,?,?,?)",
      shop,
      "job-" + recipient,
      "code-" + recipient,
      state,
      Date.now() - hour,
      Date.now() - hour,
    );
  };
  ended("gone", "suppressed");
  assert.equal(await ask(), true);
  ended("refused", "failed");
  assert.equal(await ask(), false);
  sentAlert(d, 11, "later", Date.now() - 60000);
  assert.equal(await ask(), true);
  d.run("delete from alerts");
  // ...or a recent support request.
  d.run(
    "insert into support_tickets(shop,id,topic,state,created,updated) values(?,?,?,?,?,?)",
    shop,
    "t1",
    "other",
    "sent",
    Date.now() - 3 * day,
    Date.now(),
  );
  assert.equal(await ask(), false);
  d.run("update support_tickets set created=?", Date.now() - 20 * day);
  assert.equal(await ask(), true);

  const first = await begin();
  assert.equal(first.ok, true);
  // The attempt exists before the browser reports anything, so a lost
  // answer or a second tab cannot ask again.
  assert.equal(d.one("select code from milestones_reviews").code, null);
  assert.equal(await ask(), false);
  assert.deepEqual(await begin(), { ok: false, reason: "cooldown" });
  const result = (body) =>
    admin({ action: "milestonesReviewResult", ...body }).expect(200);
  assert.deepEqual(
    (await result({ attempt: first.attempt, code: "success" })).body,
    { ok: true },
  );
  // An outcome is recorded once, for a known attempt and a documented code.
  assert.deepEqual(
    (await result({ attempt: first.attempt, code: "cancelled" })).body,
    { ok: false },
  );
  assert.deepEqual((await result({ attempt: 5, code: "success" })).body, {
    ok: false,
  });
  await admin({
    action: "milestonesReviewResult",
    attempt: first.attempt,
    code: "five-stars-please",
  }).expect(400);
  assert.equal(d.one("select code from milestones_reviews").code, "success");
  assert.equal(d.one("select count(*) n from milestones_reviews").n, 1);

  // Once Shopify says the merchant reviewed, a new success never asks.
  d.run(
    "update milestones_reviews set code='already-reviewed',asked=?",
    Date.now() - 500 * day,
  );
  recordMilestone(d, shop, "preorder_order", Date.now());
  assert.deepEqual(await begin(), { ok: false, reason: "reviewed" });
});

test("only the owner's session can start a review ask", async (t) => {
  const { admin, app } = fixture(t, ["milestones"], on);
  await request(app)
    .post("/admin")
    .send({ action: "milestonesReviewBegin" })
    .expect(401);
  await admin({ action: "milestonesReviewBegin" }, "forged").expect(401);
  const staff = fixture(t, ["milestones"], on, { staff: { owner: false } });
  healthy(staff.d);
  installed(staff.d, 10 * day);
  recordMilestone(staff.d, shop, "alert_sent", Date.now() - hour);
  await staff
    .admin({ action: "milestonesReviewBegin" })
    .expect(403, { error: "staff_access" });
  await staff
    .admin({ action: "milestonesReviewResult", attempt: 1, code: "success" })
    .expect(403, { error: "staff_access" });
  const { body } = await staff.admin({ action: "load" }).expect(200);
  assert.equal(body.features.milestones.review.ask, false);
  assert.equal(staff.d.one("select count(*) n from milestones_reviews").n, 0);
});

test("milestones are inert with the flag off, and purged with the shop", async (t) => {
  const { d, work, admin, hook } = fixture(t, ["milestones"], {
    FEATURE_MILESTONES: "0",
  });
  variant(d, 11);
  sentAlert(d, 11, "r1", Date.now());
  // Retention runs with the flag off: old attempts go, the "already
  // reviewed" answer stays so the merchant is never asked again.
  for (const [asked, code] of [
    [Date.now() - 500 * day, "success"],
    [Date.now() - 501 * day, "already-reviewed"],
    [Date.now() - 10 * day, null],
  ])
    d.run("insert into milestones_reviews values(?,?,?)", shop, asked, code);
  await work();
  assert.deepEqual(events(d), []);
  assert.deepEqual(
    d
      .all("select code from milestones_reviews order by asked")
      .map((r) => r.code),
    ["already-reviewed", null],
  );
  await admin({ action: "milestonesReviewBegin" }).expect(400);
  assert.equal(
    (await admin({ action: "load" }).expect(200)).body.features,
    undefined,
  );
  recordMilestone(d, shop, "alert_sent");
  await hook("app/uninstalled", { myshopify_domain: shop }).expect(200);
  for (const table of ["events", "state", "reviews"])
    assert.equal(d.one("select count(*) n from milestones_" + table).n, 0);
});

test("the panel shows results and opens Shopify's prompt once, after a redraw", async (t) => {
  const { app, admin, d } = fixture(t, ["milestones"], on);
  healthy(d);
  installed(d, 10 * day);
  recordMilestone(d, shop, "alert_sent", Date.now() - 3 * day);
  const page = await request(app)
    .get("/?shop=" + shop)
    .expect(200);
  const fragment = page.text.slice(
    page.text.indexOf('<section id="milestonesPanel"'),
  );
  const { window } = new JSDOM(
    "<!doctype html><body><div id=wrap></div>" +
      fragment.slice(0, fragment.indexOf("</script>") + 9),
    { runScripts: "dangerously", url: "https://test.invalid/" },
  );
  let prompts = 0;
  window.shopify = {
    reviews: {
      request: async () => {
        prompts++;
        return { success: true, code: "success", message: "shown" };
      },
    },
  };
  const calls = [];
  const call = async (body) => {
    calls.push(body.action);
    return (await admin(body)).body;
  };
  const render = async (extra = {}) => {
    const { body: data } = await admin({ action: "load" }).expect(200);
    window.psFeatures.milestones(
      window.document.getElementById("wrap"),
      data.features.milestones,
      { ...data, ...extra },
      call,
    );
    for (let n = 0; n < 20; n++) await new Promise((r) => setTimeout(r, 10));
  };
  await render();
  const root = window.document.getElementById("milestonesPanel");
  assert.equal(root.hidden, false);
  // The recovered-sale goal is hidden: nothing can detect it yet.
  assert.equal(root.querySelectorAll("li").length, 2);
  assert.equal(root.querySelector('li[data-kind="recovered_sale"]'), null);
  assert.ok(
    root
      .querySelector('li[data-kind="alert_sent"]')
      .textContent.includes("reached 7 days after install"),
  );
  assert.equal(
    root.querySelector('li[data-kind="preorder_order"]').dataset.reached,
    "no",
  );
  // Not on first open, and not from any button.
  assert.equal(prompts, 0);
  assert.equal(root.querySelectorAll("button,a").length, 0);
  await render();
  assert.equal(prompts, 1);
  assert.deepEqual(calls, ["milestonesReviewBegin", "milestonesReviewResult"]);
  assert.equal(d.one("select code from milestones_reviews").code, "success");
  await render();
  await render({ preferences: { tour: { values: { language: "es" } } } });
  assert.equal(prompts, 1);
  assert.equal(calls.length, 2);
  assert.ok(root.textContent.includes("Primeros resultados"));
  window.close();
});

// Shopify shows its review modal at most once in any 60 days and three times
// in any 365 days (shopify.dev, App Bridge reviews API, read 2026-12-26).
// Whatever the browser reports back, and however often a new success
// arrives, our own asks must stay inside both limits.
test("no sequence of outcomes can ask more often than Shopify allows", () => {
  const outcomes = [...resultCodes, null];
  for (const cooldown of [cooldownDays({}), 60]) {
    for (let seed = 1; seed <= 40; seed++) {
      let state = seed;
      const random = (n) => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state % n;
      };
      const asks = [];
      // Three years, checked twice a day, with a fresh success every day
      // and never an open problem: the most eager merchant possible.
      for (let now = 3 * day; now < 1100 * day; now += day / 2) {
        const decision = decide({
          now,
          owner: true,
          installed: 0,
          events: [{ kind: "alert_sent", reached: true, at: now - hour }],
          asks,
          blocked: false,
          cooldown,
        });
        if (decision.ask)
          asks.push({ asked: now, code: outcomes[random(outcomes.length)] });
      }
      // Count every ask as if Shopify had shown its modal for it.
      for (let i = 1; i < asks.length; i++)
        assert.ok(asks[i].asked - asks[i - 1].asked >= 7 * day);
      const shown = asks.filter(
        ({ code }) =>
          ![
            "already-open",
            "cancelled",
            "mobile-app",
            "open-in-progress",
            "recently-installed",
          ].includes(code),
      );
      for (let i = 1; i < shown.length; i++)
        assert.ok(shown[i].asked - shown[i - 1].asked >= 60 * day, "60 days");
      for (const { asked } of shown)
        assert.ok(
          shown.filter((s) => s.asked >= asked && s.asked - asked < 365 * day)
            .length <= 2,
          "fewer than three in any 365 days",
        );
      // After "already-reviewed" nothing is ever asked again.
      const reviewed = asks.findIndex((a) => a.code === "already-reviewed");
      if (reviewed !== -1) assert.equal(reviewed, asks.length - 1);
    }
  }
  // The cooldown can be lengthened by configuration, never shortened below
  // Shopify's own.
  for (const value of ["1", "30", "59", "0", "-5", "abc", "", "400"])
    assert.equal(cooldownDays({ MILESTONES_REVIEW_COOLDOWN_DAYS: value }), 90);
  assert.equal(cooldownDays({ MILESTONES_REVIEW_COOLDOWN_DAYS: "60" }), 60);
  // Exactly the codes Shopify documents, so an unknown answer is refused
  // and its ask stays counted as shown.
  assert.deepEqual([...resultCodes].sort(), [
    "already-open",
    "already-reviewed",
    "annual-limit-reached",
    "cancelled",
    "cooldown-period",
    "merchant-ineligible",
    "mobile-app",
    "open-in-progress",
    "recently-installed",
    "success",
  ]);
});

test("an open problem or a missing success always wins over every other rule", () => {
  const base = {
    now: 100 * day,
    owner: true,
    installed: 0,
    events: [{ kind: "alert_sent", reached: true, at: 99 * day }],
    asks: [],
    blocked: false,
    cooldown: 90,
  };
  assert.deepEqual(decide(base), { ask: true });
  assert.equal(decide({ ...base, blocked: true }).ask, false);
  assert.equal(decide({ ...base, owner: false }).ask, false);
  assert.equal(decide({ ...base, events: [] }).ask, false);
  assert.equal(
    decide({
      ...base,
      events: [{ kind: "alert_sent", reached: false, at: null }],
    }).ask,
    false,
  );
  // A success from long ago is not "the end of a successful workflow".
  assert.equal(
    decide({
      ...base,
      events: [{ kind: "alert_sent", reached: true, at: 60 * day }],
    }).reason,
    "stale_success",
  );
});

// Shopify's rules forbid offering anything in exchange for a review, and
// the only review request this app makes is Shopify's own modal. So none of
// the merchant-facing files of the support and review tooling may mention a
// review, a rating or a reward at all, in any of the three languages.
test("no merchant-facing text asks for a review or offers anything for one", async () => {
  const { readFileSync, readdirSync } = await import("node:fs");
  const words =
    /\b(reviews?|ratings?|rate us|stars?|testimonial|incentiv\w*|rewards?|gift\w*|coupon\w*|discount\w*|free month|credit for|avis|évaluation\w*|étoiles?|récompense\w*|cadeau\w*|remise\w*|réduction\w*|reseñas?|valoraci[oó]n\w*|estrellas?|recompensa\w*|regalo\w*|descuento\w*|cupón|cupones)\b/i;
  const strings = (value, out = []) => {
    if (typeof value === "string") out.push(value);
    else if (value && typeof value === "object")
      for (const inner of Object.values(value)) strings(inner, out);
    return out;
  };
  const sources = {
    milestones: copy,
    support: (await import("../support/copy.js")).copy,
    switch: (await import("../switch/copy.js")).copy,
  };
  // Support and switch use "review" for other things ("Cart review", "review
  // the text"), so there the check is for a rating request or a reward.
  const reward =
    /\b(app store|ratings?|rate us|stars?|testimonial|incentiv\w*|rewards?|gift\w*|coupon\w*|free month|credit for|évaluation\w*|étoiles?|récompense\w*|cadeau\w*|reseñas?|valoraci[oó]n\w*|estrellas?|recompensa\w*|regalo\w*|cupón|cupones)\b/i;
  for (const [name, source] of Object.entries(sources))
    for (const text of strings(source))
      assert.doesNotMatch(
        text,
        name === "milestones" ? words : reward,
        name + ": " + text,
      );
  // Panels carry no words of their own about reviews either: every visible
  // string comes from copy. Text nodes and string literals are checked.
  for (const name of ["milestones", "support", "switch", "tasklist"]) {
    const dir = new URL("../" + name + "/", import.meta.url);
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".html"))) {
      const html = readFileSync(new URL(file, dir), "utf8")
        .replace(/\/\/[^\n]*/g, "")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/<!--[\s\S]*?-->/g, "");
      for (const [, literal] of html.matchAll(/"((?:[^"\\\n]|\\.){12,})"/g))
        assert.doesNotMatch(
          literal,
          /\b(incentiv\w*|rewards?|gift\w*|coupon\w*|discount\w*|free month|stars?|rate us)\b/i,
          name + "/" + file + ": " + literal,
        );
    }
  }
  // The prompt is Shopify's modal, called with no arguments and no wrapper.
  const panel = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  assert.match(panel, /window\.shopify\.reviews\.request\(\)/);
  assert.equal(panel.match(/reviews\.request\(/g).length, 1);
  assert.doesNotMatch(panel, /<button|onclick|addEventListener/);
});
