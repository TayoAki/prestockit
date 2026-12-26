import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { CAPABILITIES, TIERS, TIER_ORDER } from "./tiers.js";

const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
const shop = "panel-fixture.myshopify.com";
const day = 86400000;
const start = Date.parse("2027-02-01T00:00Z");
const tiers = TIER_ORDER.map((tier) => ({
  tier,
  price: TIERS[tier].price,
  orders: TIERS[tier].orders,
  alerts: TIERS[tier].alerts,
  overage: TIERS[tier].overage,
  trialDays: TIERS[tier].trialDays,
}));
const usage = (used, limit, extra = {}) => ({
  used,
  limit,
  level:
    limit == null
      ? "ok"
      : used >= limit
        ? "limit"
        : used >= limit * 0.8
          ? "near"
          : "ok",
  mode: "pause",
  paused: limit != null && used >= limit,
  atLimit: limit != null && used >= limit,
  extra: limit == null ? 0 : Math.max(0, used - limit),
  billedUnits: 0,
  billed: 0,
  unit: 0.2,
  accepted: null,
  ...extra,
});
const view = (patch = {}) => ({
  owner: true,
  verified: true,
  tier: "lite",
  price: 10,
  monthly: true,
  enforced: true,
  ending: false,
  period: { start, end: start + 30 * day, cycle: true },
  usage: { orders: usage(40, 100), alerts: usage(10, 1000, { unit: 0.01 }) },
  cap: null,
  next: { amount: 10, date: start + 30 * day, plan: 10, overage: 0 },
  charges: { waiting: 0, unbilled: 0 },
  language: null,
  tiers,
  capabilities: CAPABILITIES,
  ...patch,
});
const data = {
  shop,
  billing: {
    allowed: true,
    url: "https://admin.shopify.com/store/panel-fixture/charges/prestockit/pricing_plans",
  },
};

function panel(t, language = "en") {
  const { window: w } = new JSDOM(
    `<html lang="${language}"><body><div id="cards"></div>${html}</body></html>`,
    { runScripts: "dangerously" },
  );
  t.after(() => w.close());
  const calls = [];
  let reloads = 0;
  let answer = { ok: true };
  const draw = (v, d = data) =>
    w.psFeatures.plans(
      w.document.getElementById("cards"),
      v,
      d,
      async (body) => {
        calls.push(body);
        if (answer instanceof Error) throw answer;
        return answer;
      },
      async () => {
        reloads++;
      },
    );
  const el = (id) => w.document.getElementById(id);
  return {
    w,
    draw,
    el,
    calls,
    reloads: () => reloads,
    respond: (value) => (answer = value),
    text: () => el("plansPanel").textContent,
    notes: () =>
      [...el("plansPanel").querySelectorAll("[data-level]")].map((note) => [
        note.dataset.kind,
        note.dataset.level,
        note.dataset.paused,
      ]),
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the panel ships in the admin shell only with the flag on and holds no shop data", async () => {
  const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
    ({ name }) => name === "plans",
  );
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
  };
  const on = build({ ...env, FEATURE_PLANS: "1" }, () => ({}), { features });
  const page = await request(on.app)
    .get("/?shop=" + shop)
    .expect(200);
  assert.ok(page.text.includes('id="plansPanel" hidden'));
  const off = build(env, () => ({}), { features });
  assert.ok(
    !(await request(off.app).get("/?shop=" + shop)).text.includes("plansPanel"),
  );
  assert.doesNotMatch(html, /myshopify|innerHTML|fetch\(|idToken/);
});

test("the usage card shows the plan, both meters, the exact next charge and that the plan never changes", (t) => {
  const p = panel(t);
  assert.equal(p.el("plansPanel").hidden, true);
  p.draw(view());
  assert.equal(p.el("plansPanel").hidden, false);
  assert.equal(p.el("plansPanel").lang, "en");
  assert.equal(p.el("plansPlan").textContent, "Lite plan, $10.00 per 30 days");
  assert.match(p.text(), /Usage period: 2027-02-01 to 2027-03-02 \(UTC\)/);
  assert.equal(p.el("plansUsedorders").textContent, "40 of 100 used");
  assert.equal(p.el("plansUsedalerts").textContent, "10 of 1000 used");
  const bars = p.el("plansPanel").querySelectorAll("progress");
  assert.equal(bars.length, 2);
  assert.equal(bars[0].value, 40);
  assert.equal(bars[0].max, 100);
  assert.equal(bars[0].getAttribute("aria-labelledby"), "plansUsedorders");
  assert.deepEqual(p.notes(), []);
  assert.equal(
    p.el("plansNext").textContent,
    "$10.00 on 2027-03-03 (plan $10.00 + extra usage $0.00).",
  );
  assert.equal(
    p.el("plansNever").textContent,
    "Your plan never changes automatically.",
  );
  assert.equal(p.el("plansManage").href, data.billing.url);
  assert.equal(p.el("plansManage").target, "_top");
  // A link that is not this shop's own plan page is not rendered.
  p.draw(view(), {
    shop,
    billing: {
      url: "https://admin.shopify.com/store/other/charges/prestockit/pricing_plans",
    },
  });
  assert.equal(p.el("plansManage"), null);
  p.draw(view(), {
    shop,
    billing: { url: "https://evil.example/pricing_plans" },
  });
  assert.equal(p.el("plansManage"), null);
});

test("warnings appear at 80% and 100% and say exactly what pauses or what is billed", (t) => {
  const p = panel(t);
  p.draw(view({ usage: { orders: usage(80, 100), alerts: usage(799, 1000) } }));
  assert.deepEqual(p.notes(), [["orders", "near", undefined]]);
  assert.match(p.text(), /used 80% or more of the preorder orders/);
  assert.match(
    p.text(),
    /new preorders pause until the next period\. Existing orders are never affected/,
  );
  p.draw(
    view({
      usage: {
        orders: usage(90, 100, { mode: "overage", accepted: 0.2 }),
        alerts: usage(1000, 1000),
      },
    }),
  );
  assert.deepEqual(p.notes(), [
    ["orders", "near", undefined],
    ["alerts", "limit", "true"],
  ]);
  assert.match(p.text(), /each extra unit costs \$0\.20, as you chose/);
  assert.match(
    p.text(),
    /New alert signups are paused until the next period\. Alerts already queued are still sent/,
  );
  p.draw(
    view({
      usage: {
        orders: usage(103, 100, {
          mode: "overage",
          paused: false,
          atLimit: false,
          billedUnits: 3,
          billed: 0.6,
        }),
        alerts: usage(10, 1000),
      },
      next: { amount: 10.6, date: start + 30 * day, plan: 10, overage: 0.6 },
      charges: { waiting: 1, unbilled: 0 },
      reported: { orders: { quantity: 2, cost: 0.4 } },
    }),
  );
  assert.deepEqual(p.notes(), [["orders", "limit", "false"]]);
  assert.match(
    p.text(),
    /each extra unit is billed at \$0\.20\. Billed so far: 3 \(\$0\.60\)/,
  );
  assert.equal(
    p.el("plansNext").textContent,
    "$10.60 on 2027-03-03 (plan $10.00 + extra usage $0.60).",
  );
  assert.match(p.text(), /1 extra-usage charges are still being sent/);
  assert.match(p.text(), /Shopify reports \$0\.40 of extra usage/);
  // Paused with units above the limit: they are shown as free.
  p.draw(view({ usage: { orders: usage(104, 100), alerts: usage(1, 1000) } }));
  assert.match(p.text(), /New preorders are paused/);
  assert.match(p.text(), /4 above the included amount were not billed/);
  p.draw(view({ ordersUnavailable: true }));
  assert.match(p.text(), /could not be read from Shopify/);
});

test("next charge wording covers free, trial, ending, scheduled change and unknown", (t) => {
  const p = panel(t);
  p.draw(
    view({
      tier: "free",
      price: 0,
      usage: { orders: usage(1, 25), alerts: usage(1, 100) },
      next: { amount: 0, date: null, plan: 0, overage: 0 },
    }),
  );
  assert.equal(p.el("plansPlan").textContent, "Free plan, no charge");
  assert.equal(p.el("plansNext").textContent, "No charge. This plan costs $0.");
  assert.equal(p.el("plansChoice"), null);
  assert.match(
    p.text(),
    /This plan pauses at the limit\. To raise a limit, choose another plan yourself/,
  );
  p.draw(
    view({
      trial: { ends: start + 14 * day },
      next: {
        amount: 10,
        date: start + 14 * day,
        plan: 10,
        overage: 0,
        trial: true,
      },
    }),
  );
  assert.match(p.text(), /Free trial until 2027-02-15/);
  assert.match(
    p.el("plansNext").textContent,
    /^First charge: \$10\.00 on 2027-02-15, when the trial ends/,
  );
  p.draw(
    view({
      next: {
        amount: 0.4,
        date: start + 30 * day,
        plan: 0,
        overage: 0.4,
        ending: true,
      },
    }),
  );
  assert.equal(
    p.el("plansNext").textContent,
    "Your plan ends on 2027-03-03. Final charge for extra usage: $0.40.",
  );
  p.draw(
    view({
      next: {
        amount: 10,
        date: start + 30 * day,
        plan: 10,
        overage: 0,
        pending: "free",
      },
    }),
  );
  assert.equal(
    p.el("plansPending").textContent,
    "A change to the Free plan is scheduled for the next period. The plan amount above is the new plan's price.",
  );
  p.draw(view({ next: null }));
  assert.match(p.el("plansNext").textContent, /not reported a billing period/);
  p.draw(
    view({
      tier: "unlimited",
      price: 69,
      usage: { orders: usage(5000, null), alerts: usage(9, null) },
      next: { amount: 69, date: start + 30 * day, plan: 69, overage: 0 },
    }),
  );
  assert.equal(p.el("plansUsedorders").textContent, "5000 used, no limit");
  assert.equal(p.el("plansPanel").querySelectorAll("progress").length, 0);
  assert.equal(p.el("plansChoice"), null);
});

test("only the owner sees charges and the choice, and saving sends exactly the chosen values", async (t) => {
  const p = panel(t);
  const { owner: _, next: __, cap: ___, charges: ____, ...staff } = view();
  p.draw({ ...staff, owner: false });
  assert.equal(p.el("plansNext"), null);
  assert.equal(p.el("plansChoice"), null);
  assert.equal(p.el("plansManage"), null);
  assert.match(p.text(), /Only the store owner sees charges/);
  assert.equal(p.el("plansUsedorders").textContent, "40 of 100 used");

  p.draw(view());
  const form = p.el("plansChoice");
  const radio = (kind, mode) =>
    form.querySelector(`input[name="plans-${kind}"][value="${mode}"]`);
  assert.equal(radio("orders", "pause").checked, true);
  assert.equal(radio("alerts", "pause").checked, true);
  assert.match(form.textContent, /pay \$0\.20 per extra order/);
  assert.match(form.textContent, /pay \$0\.01 per extra alert/);
  assert.match(form.textContent, /no extra cost/);
  radio("orders", "overage").checked = true;
  p.el("plansCap").value = "5.5";
  // A redraw with unchanged data keeps what the owner typed.
  p.draw(view());
  assert.equal(p.el("plansCap").value, "5.5");
  form.dispatchEvent(new p.w.Event("submit", { cancelable: true }));
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(p.calls)), [
    {
      action: "plansChoose",
      orders: "overage",
      alerts: "pause",
      cap: 5.5,
      language: "en",
    },
  ]);
  assert.equal(p.reloads(), 1);
  assert.equal(
    p.el("plansStatus").textContent,
    "Saved. Your plan has not changed.",
  );
  for (const [answer, message] of [
    [
      { ok: false, reason: "not_offered" },
      /does not offer extra usage\. Nothing was changed/,
    ],
    [
      { ok: false, reason: "unverified" },
      /could not be verified\. Nothing was changed/,
    ],
    [Error("502"), /Could not save\. Nothing was changed/],
  ]) {
    p.respond(answer);
    p.el("plansCap").value = "";
    form.dispatchEvent(new p.w.Event("submit", { cancelable: true }));
    await settle();
    assert.match(p.el("plansStatus").textContent, message);
    assert.equal(p.calls.at(-1).cap, null);
  }
  assert.equal(p.reloads(), 1);
});

test("every plan's total monthly cost and every capability's minimum plan are shown before setup", (t) => {
  const p = panel(t);
  // Even an unverified shop sees the cost and capability tables.
  p.draw({
    owner: true,
    verified: false,
    language: null,
    tiers,
    capabilities: CAPABILITIES,
  });
  assert.match(
    p.text(),
    /could not be verified.*Nothing has been paused or charged/,
  );
  const totals = () =>
    Object.fromEntries(
      [...p.el("plansCost").querySelectorAll("tbody tr")].map((row) => [
        row.dataset.tier,
        row.lastElementChild.dataset.total,
      ]),
    );
  assert.deepEqual(totals(), {
    free: "0",
    lite: "10",
    pro: "29",
    unlimited: "69",
  });
  const set = (kind, value) => {
    const input = p.el("plansExpect" + kind);
    input.value = String(value);
    input.dispatchEvent(new p.w.Event("input"));
  };
  set("orders", 112);
  set("alerts", 3003);
  // lite: 10 + 12 x 0.20 + 2003 x 0.01. pro: 29 + 3 x 0.008.
  assert.deepEqual(totals(), {
    free: "",
    lite: "32.43",
    pro: "29.024",
    unlimited: "69",
  });
  assert.match(
    p.el("plansCost").querySelector('tr[data-tier="free"]').textContent,
    /Pauses at the limit/,
  );
  assert.match(p.el("plansCost").textContent, /14-day free trial/);
  const rows = [...p.el("plansCapabilities").querySelectorAll("tbody tr")];
  assert.equal(rows.length, CAPABILITIES.length);
  const row = (key) =>
    [...rows.find((r) => r.dataset.capability === key).children].map(
      (c) => c.textContent,
    );
  assert.deepEqual(row("preorders"), [
    "Pay-in-full preorders",
    "Free",
    "$0.00 per month",
  ]);
  assert.deepEqual(row("deposits"), [
    "Deposits and balance collection",
    "Lite",
    "$10.00 per month",
  ]);
  assert.deepEqual(row("html_templates"), [
    "HTML email templates",
    "Pro",
    "$29.00 per month",
  ]);
  // The current plan is marked once verified.
  p.draw(view({ tier: "pro" }));
  assert.equal(
    p.el("plansCost").querySelector('tr[aria-current="true"]').dataset.tier,
    "pro",
  );
  // The typed estimate survives the redraw.
  assert.equal(p.el("plansExpectorders").value, "112");
});

test("the card follows the saved language, then the setup language, then the page", (t) => {
  const french = panel(t);
  french.draw(
    view({
      language: "fr",
      usage: { orders: usage(100, 100), alerts: usage(1, 1000) },
    }),
  );
  assert.equal(french.el("plansPanel").lang, "fr");
  assert.equal(french.el("plansTitle").textContent, "Forfait et utilisation");
  assert.match(french.text(), /Les nouvelles précommandes sont suspendues/);
  assert.match(french.text(), /Votre forfait ne change jamais automatiquement/);
  assert.match(
    french.el("plansCapabilities").textContent,
    /Précommandes payées en totalité/,
  );
  const spanish = panel(t);
  spanish.draw(view(), {
    ...data,
    preferences: { tour: { values: { language: "es" } } },
  });
  assert.equal(spanish.el("plansTitle").textContent, "Plan y uso");
  assert.match(spanish.text(), /Su plan nunca cambia automáticamente/);
  assert.match(spanish.el("plansNext").textContent, /uso adicional/);
  const page = panel(t, "fr-CA");
  page.draw(view());
  assert.equal(page.el("plansPanel").lang, "fr");
  const fallback = panel(t, "de");
  fallback.draw(view());
  assert.equal(fallback.el("plansPanel").lang, "en");
  // A failed load shows a fixed message and never throws.
  fallback.draw({ failed: true });
  assert.match(fallback.text(), /unavailable right now/);
  fallback.draw(true);
});

test("all three languages define the same strings", () => {
  const block = /const copy = (\{[\s\S]*?\n    \});\n    const el =/.exec(
    html,
  )[1];
  const copy = new Function("return " + block)();
  const shape = (value) =>
    typeof value === "object" && value !== null
      ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]))
      : Array.isArray(value)
        ? value.length
        : typeof value;
  assert.deepEqual(Object.keys(copy), ["en", "fr", "es"]);
  assert.deepEqual(shape(copy.fr), shape(copy.en));
  assert.deepEqual(shape(copy.es), shape(copy.en));
});

test("no amount is shown when the next charge is not proven, and a discount or yearly plan is said so", (t) => {
  const p = panel(t);
  const date = start + 30 * day;
  // A discounted plan: the discounted amount, and a line that says so.
  p.draw(
    view({
      next: { amount: 8.4, date, plan: 8, overage: 0.4, discounted: true },
    }),
  );
  assert.equal(
    p.el("plansNext").textContent,
    "$8.40 on 2027-03-03 (plan $8.00 + extra usage $0.40).",
  );
  assert.equal(
    p.el("plansDiscount").textContent,
    "The plan amount above includes your discount.",
  );
  // Unproven: no dollar amount for the plan or the total, only the overage.
  for (const unknown of ["period", "pending", "discount", "unverified"]) {
    p.draw(
      view({
        next: {
          amount: null,
          date,
          plan: null,
          overage: 0.4,
          unknown,
          pending: "pro",
        },
      }),
    );
    const line = p.el("plansNext").textContent;
    assert.match(line, /^A charge is due on 2027-03-03\. The plan amount /);
    assert.match(line, /no total is shown/);
    assert.deepEqual(line.match(/\$[\d.]+/g), ["$0.40."]);
    assert.doesNotMatch(line, /null|NaN|undefined/);
    assert.equal(p.el("plansPending"), null);
    assert.equal(p.el("plansDiscount"), null);
  }
  p.draw(
    view({
      trial: { ends: start + 14 * day },
      next: {
        amount: null,
        date: start + 14 * day,
        plan: null,
        overage: 0,
        trial: true,
        unknown: "discount",
      },
    }),
  );
  assert.match(
    p.el("plansNext").textContent,
    /^The first charge is due on 2027-02-15, when the trial ends\. The amount could not be confirmed here/,
  );
  assert.doesNotMatch(p.el("plansNext").textContent, /\$|null|NaN/);
  // A plan that is not billed every 30 days is not described as monthly.
  p.draw(
    view({
      price: 100,
      monthly: false,
      next: { amount: null, date, plan: null, overage: 0, unknown: "period" },
    }),
  );
  assert.equal(
    p.el("plansPlan").textContent,
    "Lite plan, $100.00 per billing period",
  );
});

test("nothing is called paused while the storefront does not consult the limit gate", (t) => {
  const p = panel(t);
  const open = (used, limit, extra) =>
    usage(used, limit, { paused: false, ...extra });
  p.draw(
    view({
      enforced: false,
      usage: { orders: open(80, 100), alerts: open(1000, 1000) },
    }),
  );
  assert.deepEqual(p.notes(), [
    ["orders", "near", undefined],
    ["alerts", "limit", "false"],
  ]);
  assert.match(p.el("plansOpen").textContent, /not switched on yet/);
  assert.match(
    p.text(),
    /so new preorders continue past the limit at no extra cost/,
  );
  assert.match(
    p.text(),
    /Limit reached\. Pausing at the limit is not switched on yet, so new alert signups continue and the extra alerts are not billed/,
  );
  const warnings = [...p.el("plansPanel").querySelectorAll("[data-level]")]
    .map((note) => note.textContent)
    .join(" ");
  assert.doesNotMatch(warnings, /are paused|pause until/);
  // Chosen overage is still described as billed.
  p.draw(
    view({
      enforced: false,
      usage: {
        orders: open(103, 100, {
          mode: "overage",
          atLimit: false,
          billedUnits: 3,
          billed: 0.6,
        }),
        alerts: open(1, 1000),
      },
    }),
  );
  assert.match(p.text(), /each extra unit is billed at \$0\.20/);
  // Once the routes consult the gate, the notice is gone.
  p.draw(view());
  assert.equal(p.el("plansOpen"), null);
});

test("a plan that could not be confirmed for a day is never shown as paused or billed", (t) => {
  for (const [language, pattern] of [
    ["en", /could not be confirmed with Shopify for more than a day/],
    ["fr", /n’a pas pu être confirmé auprès de Shopify/],
    ["es", /no se ha podido confirmar con Shopify/],
  ]) {
    const p = panel(t, language);
    p.draw(
      view({
        stale: true,
        language,
        usage: {
          // What summary() reports then: at the limit, gate open.
          orders: usage(103, 100, {
            mode: "overage",
            paused: false,
            atLimit: false,
          }),
          alerts: usage(1000, 1000, { paused: false, atLimit: false }),
        },
      }),
    );
    assert.deepEqual(p.notes(), [
      ["orders", "limit", "false"],
      ["alerts", "limit", "false"],
    ]);
    const warnings = [...p.el("plansPanel").querySelectorAll("[data-level]")]
      .map((note) => note.textContent)
      .join(" ");
    assert.match(warnings, pattern);
    assert.doesNotMatch(
      warnings,
      /are paused|is billed at|sont suspendues|est facturée|en pausa|se factura a/,
    );
  }
});

test("the next charge says how much of the extra usage is text message segments", (t) => {
  const p = panel(t);
  const date = start + 30 * day;
  p.draw(view());
  assert.equal(p.el("plansSms"), null);
  p.draw(
    view({
      next: { amount: 10.475, date, plan: 10, overage: 0.475, sms: 0.075 },
    }),
  );
  assert.match(p.el("plansNext").textContent, /extra usage \$0\.475\)/);
  assert.equal(
    p.el("plansSms").textContent,
    "Extra usage includes $0.075 for text message segments.",
  );
});
