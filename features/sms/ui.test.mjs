import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { consentVersion } from "./messages.js";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const turn = () => new Promise((resolve) => setTimeout(resolve, 5));

const view = {
  owner: true,
  configured: true,
  enabled: false,
  restock: true,
  confirm: false,
  brand: "Demo",
  capUsd: 0,
  linkMode: "app",
  linkHost: "",
  appHost: "app.test.invalid",
  prices: [
    { country: "US", usd: 0.025 },
    { country: "CA", usd: 0.025 },
  ],
  period: "2026-06",
  usage: [{ country: "US", messages: 4, segments: 5, costUsd: 0.125 }],
  spentUsd: 0.125,
  warning: null,
  providerFault: false,
  waiting: 3,
  sent: 4,
  delivered: 3,
  undelivered: 1,
  clicks: 2,
};

function panel(t, language) {
  const w = new JSDOM("<main id=cards></main>" + read("./panel.html"), {
    runScripts: "outside-only",
  }).window;
  t.after(() => w.close());
  Object.defineProperty(w.navigator, "language", { value: language });
  w.eval(w.document.querySelector("script").textContent);
  const el = (id) => w.document.getElementById(id);
  return { w, el, draw: w.psFeatures.sms };
}

test("the panel shows prices before setup and saves through the shell", async (t) => {
  const { w, el, draw } = panel(t, "fr-FR");
  assert.ok(el("smsPanel").hidden);
  const sent = [];
  let reloads = 0;
  let answer = {
    ok: false,
    reason: "domain_unverified",
    target: "app.test.invalid",
  };
  const request = async (body) => {
    sent.push(body);
    return answer;
  };
  const reload = async () => void reloads++;
  const cards = el("cards");
  draw(cards, view, { shop: "demo.myshopify.com" }, request, reload);
  assert.ok(!el("smsPanel").hidden);
  assert.equal(el("smsTitle").textContent, "SMS");
  assert.match(el("smsPrices").textContent, /US0\.025 USD/);
  assert.match(
    el("smsLedger").textContent,
    /US : 4 SMS, 5 segments, 0\.13 USD/,
  );
  assert.match(el("smsActivity").textContent, /3 acheteurs en attente/);
  assert.ok(el("smsHostRow").hidden);
  // The owner's typing survives a redraw with unchanged saved values.
  el("smsBrand").value = "Typing";
  draw(cards, view, {}, request, reload);
  assert.equal(el("smsBrand").value, "Typing");
  assert.equal(el("smsPrices").rows.length, 2);
  el("smsEnabled").checked = true;
  el("smsCap").value = "12.5";
  el("smsLinkMode").value = "custom";
  el("smsLinkMode").onchange();
  assert.ok(!el("smsHostRow").hidden);
  el("smsHost").value = " go.example.com ";
  el("smsForm").dispatchEvent(new w.Event("submit", { cancelable: true }));
  await turn();
  assert.deepEqual(JSON.parse(JSON.stringify(sent)), [
    {
      action: "smsSave",
      enabled: true,
      restock: true,
      confirm: false,
      brand: "Typing",
      capUsd: 12.5,
      linkMode: "custom",
      linkHost: "go.example.com",
    },
  ]);
  assert.match(el("smsStatus").textContent, /CNAME vers app\.test\.invalid/);
  assert.equal(reloads, 0);
  answer = { ok: true };
  el("smsForm").dispatchEvent(new w.Event("submit", { cancelable: true }));
  await turn();
  assert.equal(el("smsStatus").textContent, "Enregistré.");
  assert.equal(reloads, 1);
});

test("the panel is read-only for staff and explains budget and provider states", (t) => {
  const { el, draw } = panel(t, "es");
  const request = async () => assert.fail("staff must not save");
  draw(el("cards"), { ...view, owner: false }, {}, request, async () => {});
  assert.ok([...el("smsForm").elements].every((control) => control.disabled));
  assert.match(el("smsNotice").textContent, /propietario/);
  draw(el("cards"), { ...view, warning: "limit" }, {}, request, async () => {});
  assert.match(el("smsNotice").textContent, /Tu plan no cambia/);
  draw(
    el("cards"),
    { ...view, configured: false },
    {},
    request,
    async () => {},
  );
  assert.match(el("smsNotice").textContent, /no están conectados/);
  // An unknown language falls back to English. A failed load hides it.
  const english = panel(t, "de");
  english.draw(english.el("cards"), view, {}, request, async () => {});
  assert.equal(english.el("smsTitle").textContent, "Text messages");
  english.draw(
    english.el("cards"),
    { failed: true },
    {},
    request,
    async () => {},
  );
  assert.ok(english.el("smsPanel").hidden);
});

test("the panel shows billed, waiting and unbilled segments and says which limit stopped sending", (t) => {
  const request = async () => assert.fail("nothing is saved here");
  const billing = {
    active: true,
    accepted: true,
    unitUsd: 0.025,
    periodEnd: Date.UTC(2026, 6, 1),
    billed: { segments: 12, usd: 0.3 },
    pending: { segments: 3, usd: 0.075 },
    unbilled: { segments: 1, usd: 0.025 },
    reported: { quantity: 12, cost: 0.3 },
    stopped: null,
  };
  const { el, draw } = panel(t, "en");
  const show = (patch) =>
    draw(el("cards"), { ...view, ...patch }, {}, request, async () => {});
  // Without plans nothing about billing is said.
  for (const none of [undefined, null, { active: false, reason: "no_meter" }]) {
    show({ billing: none });
    for (const id of ["smsBilling", "smsBilled", "smsReported", "smsStop"]) {
      assert.ok(el(id).hidden, id);
      assert.equal(el(id).textContent, "");
    }
  }
  show({ billing });
  assert.equal(
    el("smsBilling").textContent,
    "Texts are billed on your Shopify bill for this app at 0.025 USD per segment.",
  );
  assert.equal(
    el("smsBilled").textContent,
    "This billing cycle: 12 segments billed (0.30 USD), 3 waiting to be billed (0.075 USD), 1 not billed (0.025 USD).",
  );
  assert.equal(
    el("smsReported").textContent,
    "Shopify reports 12 segments and 0.30 USD on this meter so far.",
  );
  assert.ok(el("smsStop").hidden);
  assert.ok(!el("smsBilled").hidden);
  // Not accepted yet: the price, and that saving accepts it.
  show({ billing: { ...billing, accepted: false, reported: null } });
  assert.match(el("smsBilling").textContent, /Save these settings to accept/);
  assert.match(el("smsBilling").textContent, /0\.025 USD/);
  assert.ok(el("smsReported").hidden);
  // Each limit has its own sentence, in a live region.
  show({ billing: { ...billing, stopped: "budget" } });
  assert.equal(el("smsStop").getAttribute("role"), "status");
  assert.match(el("smsStop").textContent, /SMS budget is used up/);
  show({ billing: { ...billing, stopped: "cap" } });
  assert.match(el("smsStop").textContent, /spending limit for usage charges/);
  show({ billing: { active: false, reason: "trial" } });
  assert.equal(
    el("smsBilling").textContent,
    "During your trial, texts are not billed.",
  );
  assert.ok(el("smsBilled").hidden);
  // French and Spanish have the same lines.
  const french = panel(t, "fr");
  french.draw(
    french.el("cards"),
    { ...view, billing: { ...billing, stopped: "cap" } },
    {},
    request,
    async () => {},
  );
  assert.match(french.el("smsBilled").textContent, /12 segments facturés/);
  assert.match(french.el("smsStop").textContent, /plafond de dépenses/);
  const spanish = panel(t, "es");
  spanish.draw(
    spanish.el("cards"),
    { ...view, billing: { ...billing, stopped: "budget" } },
    {},
    request,
    async () => {},
  );
  assert.match(spanish.el("smsBilled").textContent, /12 segmentos cobrados/);
  assert.match(spanish.el("smsStop").textContent, /presupuesto de SMS/);
});

function storefront(t, { config, out = "11", selected = "11" }) {
  const w = new JSDOM(
    `<div class="shopify-section"><form action="/cart/add"><input name="id" value="${selected}"></form>
     <prestockit-sms hidden data-proxy="/apps/stock-options" data-selected="${selected}" data-out="${out}"
       data-locale="fr" data-consent="${consentVersion}" data-msg-ok="OK" data-msg-phone="PHONE"
       data-msg-country="COUNTRY" data-msg-tick="TICK" data-msg-error="ERROR">
       <form novalidate><input type="tel"><input type="checkbox"><button type="submit">Go</button><p role="status"></p></form>
     </prestockit-sms></div>`,
    {
      runScripts: "outside-only",
      url: "https://shop.example.com/products/mug",
    },
  ).window;
  t.after(() => w.close());
  const calls = [];
  let next = { status: 202, body: { accepted: true } };
  w.fetch = async (url, options = {}) => {
    calls.push({ url, ...options });
    if (url.endsWith("/config")) return { ok: true, json: async () => config };
    return {
      ok: next.status < 300,
      status: next.status,
      json: async () => next.body,
    };
  };
  w.eval(read("../../extensions/storefront-source/sms.js"));
  const element = w.document.querySelector("prestockit-sms");
  const submit = async () => {
    element
      .querySelector("form")
      .dispatchEvent(new w.Event("submit", { cancelable: true }));
    await turn();
  };
  return {
    w,
    element,
    calls,
    submit,
    answer: (value) => (next = value),
    status: () => element.querySelector("[role=status]").textContent,
    tel: element.querySelector("[type=tel]"),
    box: element.querySelector("[type=checkbox]"),
  };
}

test("the storefront field appears only for sold-out variants of a store with SMS on", async (t) => {
  const on = { enabled: true, consent: consentVersion, countries: ["US"] };
  const shown = storefront(t, { config: on });
  await turn();
  assert.equal(shown.element.hidden, false);
  assert.equal(shown.calls[0].url, "/apps/stock-options/f/sms/config");
  const off = storefront(t, {
    config: { enabled: false, consent: consentVersion },
  });
  await turn();
  assert.equal(off.element.hidden, true);
  // Older wording on a cached page must not collect consent.
  const stale = storefront(t, {
    config: { enabled: true, consent: "sms-restock-v0" },
  });
  await turn();
  assert.equal(stale.element.hidden, true);
  const available = storefront(t, { config: on, out: "12" });
  await turn();
  assert.equal(available.element.hidden, true);
  assert.equal(available.calls.length, 0);
});

test("the storefront field sends a number only with the consent box ticked", async (t) => {
  const f = storefront(t, {
    config: { enabled: true, consent: consentVersion, countries: ["US"] },
  });
  await turn();
  const posts = () => f.calls.filter((call) => call.method === "POST");
  f.tel.value = "415 555 0123";
  f.box.checked = true;
  await f.submit();
  assert.equal(f.status(), "PHONE");
  assert.equal(f.tel.getAttribute("aria-invalid"), "true");
  f.tel.value = "+1 (415) 555-0123";
  f.box.checked = false;
  await f.submit();
  assert.equal(f.status(), "TICK");
  assert.equal(posts().length, 0);
  f.box.checked = true;
  await f.submit();
  assert.equal(posts().length, 1);
  assert.equal(posts()[0].url, "/apps/stock-options/f/sms/subscribe");
  assert.deepEqual(JSON.parse(posts()[0].body), {
    id: "11",
    phone: "+14155550123",
    consent: consentVersion,
    locale: "fr",
  });
  assert.equal(f.status(), "OK");
  // The number does not stay in the page, and consent is not remembered.
  assert.equal(f.tel.value, "");
  assert.equal(f.box.checked, false);
  f.tel.value = "+447700900123";
  f.box.checked = true;
  f.answer({ status: 422, body: { error: "unsupported_country" } });
  await f.submit();
  assert.equal(f.status(), "COUNTRY");
  f.answer({ status: 503, body: {} });
  await f.submit();
  assert.equal(f.status(), "ERROR");
});

test("the panel has the same strings in English, French and Spanish", () => {
  const lines = readFileSync(
    new URL("./panel.html", import.meta.url),
    "utf8",
  ).split("\n");
  const start = (code) => lines.findIndex((l) => l === `      ${code}: {`);
  const keys = (code) => {
    const found = [];
    for (let i = start(code) + 1; !/^ {6}\},?$/.test(lines[i]); i++) {
      const key = /^ {8}([A-Za-z]\w*):/.exec(lines[i])?.[1];
      if (key) found.push(key);
    }
    return found.sort();
  };
  assert.ok(start("en") > 0 && start("fr") > 0 && start("es") > 0);
  assert.ok(keys("en").length > 20);
  assert.deepEqual(keys("fr"), keys("en"));
  assert.deepEqual(keys("es"), keys("en"));
});

// The block's own loader (the inline script of sms-signup.liquid): sms.js is
// an optional asset and is requested only for a store with text messages on.
function loader(t, config, { consent = consentVersion, status = 200 } = {}) {
  const block = read("../../extensions/preorder/blocks/sms-signup.liquid");
  const script = /<script>([\s\S]*?)<\/script>/.exec(block)[1];
  const element = (id) =>
    `<prestockit-sms hidden id="${id}" data-proxy="/apps/stock-options" data-selected="11" data-out="11"
       data-src="https://cdn.example.test/sms.js" data-consent="${consent}">
       <form novalidate><input type="tel"><input type="checkbox"><button type="submit">Go</button><p role="status"></p></form>
     </prestockit-sms>`;
  const w = new JSDOM(
    `<div class="shopify-section"><form action="/cart/add"><input name="id" value="11"></form>${element("a")}${element("b")}</div>`,
    {
      runScripts: "outside-only",
      url: "https://shop.example.com/products/mug",
    },
  ).window;
  t.after(() => w.close());
  const calls = [];
  w.fetch = async (url) => {
    calls.push(url);
    if (status === 0) throw Error("offline");
    return { ok: status === 200, json: async () => config };
  };
  // Shopify prints the script once per block on the page.
  w.eval(script);
  w.eval(script);
  return {
    w,
    calls,
    tags: () => [...w.document.querySelectorAll("script[data-prestockit-sms]")],
  };
}

test("the text alert script is requested only when the store has text messages on", async (t) => {
  const on = { enabled: true, consent: consentVersion, countries: ["US"] };
  const ready = loader(t, on);
  await turn();
  // One question to the app and one script tag, however many blocks.
  assert.deepEqual(ready.calls, ["/apps/stock-options/f/sms/config"]);
  assert.equal(ready.tags().length, 1);
  assert.equal(ready.tags()[0].src, "https://cdn.example.test/sms.js");
  // The script reuses the loader's answer instead of asking again.
  ready.w.eval(read("../../extensions/storefront-source/sms.js"));
  await turn();
  assert.equal(ready.calls.length, 1);
  assert.equal(ready.w.document.getElementById("a").hidden, false);

  for (const [config, options] of [
    [{ enabled: false, consent: consentVersion }, {}],
    // The feature flag is off: the route does not exist.
    [{}, { status: 404 }],
    [{}, { status: 0 }],
    // This page shows wording the server no longer accepts.
    [on, { consent: "sms-restock-v0" }],
    [{ enabled: "true", consent: consentVersion }, {}],
  ]) {
    const off = loader(t, config, options);
    await turn();
    assert.equal(off.calls.length, 1);
    assert.equal(off.tags().length, 0);
    assert.equal(off.w.document.getElementById("a").hidden, true);
  }

  // A product with nothing sold out prints no form, no loader and no request.
  const block = read("../../extensions/preorder/blocks/sms-signup.liquid");
  const body = block.split("{% schema %}")[0];
  const guard = body.indexOf("{% if sms_out != blank %}");
  assert.ok(guard > 0);
  assert.ok(body.indexOf("<prestockit-sms") > guard);
  assert.ok(body.indexOf("<script>") > guard);
});
