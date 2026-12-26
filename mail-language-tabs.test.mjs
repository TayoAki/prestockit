import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { mailAdmin, mailView } from "./mail.js";

const source = readFileSync(
  new URL("./mail-admin.html", import.meta.url),
  "utf8",
);
const shop = "themelizard.myshopify.com";
const env = { NODE_ENV: "staging", DASHBOARD_TOOLS: "1", MAIL_TEMPLATES: "0" };
const tick = () => new Promise((resolve) => setImmediate(resolve));

function mount(t) {
  const db = database(":memory:");
  db.run("insert into stores(shop) values(?)", shop);
  const before = db.one("select total_changes() n").n;
  const { window: w } = new JSDOM(source, {
    url: "https://example.test/",
    runScripts: "dangerously",
  });
  t.after(() => w.close());
  const state = {
    shop,
    canManagePlan: true,
    canViewAlerts: true,
    mailTemplates: true,
    mailDesignPreview: true,
    notifications: mailView(db, shop, true),
    catalogHealth: { state: "ready", completed: Date.now() },
    items: [
      {
        id: "54321",
        product_gid: "gid://shopify/Product/12",
        title: "Synthetic pine",
        stock: 0,
        price: "14.00",
        currency: "CAD",
        url: "https://example.test/products/pine",
      },
    ],
  };
  const el = (id) => w.document.getElementById("mail" + id);
  const calls = [];
  const request = async (body) => {
    calls.push(JSON.parse(JSON.stringify(body)));
    return mailAdmin(db, shop, body, env, true, undefined, () =>
      assert.fail("No sends"),
    );
  };
  w.mailAction = request;
  w.renderMail(state);
  el("Designer").open = true;
  const change = (id, value, event = "change") => {
    el(id).value = value;
    el(id).dispatchEvent(new w.Event(event, { bubbles: true }));
  };
  const edit = (id, value) => change(id, value, "input");
  const click = async (id) => {
    el(id).click();
    await tick();
  };
  const empty = () => {
    assert.equal(el("DesignPreview").hidden, true);
    assert.equal(el("DesignPreview").childElementCount, 0);
  };
  t.after(() => {
    assert.equal(db.one("select total_changes() n").n, before);
    assert.ok(
      calls.every(
        (c) =>
          c.action === "mailTemplate" && ["load", "preview"].includes(c.mode),
      ),
    );
  });
  return { w, el, state, calls, change, edit, click, request, empty };
}

test("F11.10 PS-12-17/19 switching language and message restores only edits and requires a fresh preview", async (t) => {
  const { w, el, calls, change, edit, click, empty } = mount(t);
  await click("DesignLoad");
  const fields = {
    Brand: "Pine & Fir",
    Accent: "#234567",
    Logo: "https://" + shop + "/cdn/shop/files/mark.png",
    Subject: "Your item returned",
    Blocks: "[stock]\n[variant]\n[withdrawal]\nFor your order only",
  };
  for (const [id, value] of Object.entries(fields)) edit(id, value);
  await click("Draft");
  assert.match(
    el("DesignPreview").querySelector("iframe").srcdoc,
    /Pine &amp; Fir/,
  );
  edit("CatalogSearch", "54321");
  change("CatalogChoice", "54321");
  change("DesignLocale", "fr");
  empty();
  assert.equal(el("Editor").hidden, true);
  await click("DesignLoad");
  edit("Subject", "Le retour");
  change("DesignKind", "delay");
  await click("DesignLoad");
  edit("Subject", "Nouvelle date");
  await click("Draft");
  assert.match(el("DesignPreview").textContent, /8 janvier 2099/);
  change("DesignKind", "restock");
  assert.equal(el("Subject").value, "Le retour");
  empty();
  change("DesignLocale", "en");
  for (const [id, value] of Object.entries(fields))
    assert.equal(el(id).value, value);
  assert.equal(el("CatalogSearch").value, "");
  assert.equal(el("CatalogChoice").value, "");
  assert.equal(el("Fallback").checked, false);
  assert.equal(el("Publish").hidden, true);
  assert.equal(el("Reset").hidden, true);
  assert.match(el("DesignStatus").textContent, /update preview/i);
  empty();
  assert.equal(calls.length, 5);
  await click("Draft");
  const body = calls.at(-1);
  assert.equal(body.mode, "preview");
  assert.equal(body.locale, "en");
  assert.equal(body.kind, "restock");
  assert.equal(body.revision, 0);
  assert.deepEqual(Object.keys(body.design).sort(), [
    "accent",
    "body",
    "brand",
    "logo",
    "subject",
  ]);
  for (const key of ["id", "catalog", "fallback", "proof", "sample", "preview"])
    assert.equal(key in body, false);
  assert.doesNotMatch(JSON.stringify(body), /54321|Synthetic pine|QA-TEST/);
  assert.match(el("DesignPreview").textContent, /Your item returned/);
  assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
});

test("F11.10 PS-12-17 keyboard controls discard one pair or all without loading or writing", async (t) => {
  const { w, el, calls, change, edit, click, empty } = mount(t);
  assert.match(
    el("DesignMode").textContent,
    /closing it[\s\S]*clears all edits/i,
  );
  assert.match(
    el("DesignMode").textContent,
    /nothing is\s+saved, sent or published/i,
  );
  assert.equal(el("Editor").getAttribute("autocomplete"), "off");
  for (const locale of ["en", "fr", "es"]) {
    change("DesignLocale", locale);
    await click("DesignLoad");
    edit("Subject", "Edited " + locale);
  }
  assert.equal(el("Edits").getAttribute("role"), "status");
  assert.match(el("Edits").textContent, /Restock \(Spanish\)/);
  assert.equal(el("DesignLoad").hidden, true);
  await click("DesignLoad");
  assert.equal(calls.length, 3);
  for (const id of ["Discard", "DiscardAll"]) {
    assert.equal(el(id).type, "button");
    assert.equal(el(id).hidden, false);
    assert.equal(el(id).tabIndex, 0);
  }
  el("Discard").focus();
  await click("Discard");
  assert.equal(w.document.activeElement, el("DesignLoad"));
  assert.equal(el("Subject").value, "");
  assert.doesNotMatch(el("Edits").textContent, /Spanish/);
  change("DesignLocale", "fr");
  assert.equal(el("Subject").value, "Edited fr");
  change("DesignLocale", "es");
  assert.equal(el("Editor").hidden, true);
  el("DesignLocale").focus();
  change("DesignLocale", "en");
  assert.equal(w.document.activeElement, el("DesignLocale"));
  assert.equal(el("Subject").value, "Edited en");
  el("DiscardAll").focus();
  await click("DiscardAll");
  assert.equal(w.document.activeElement, el("DesignLoad"));
  assert.equal(el("DiscardAll").hidden, true);
  change("DesignLocale", "fr");
  assert.equal(el("Editor").hidden, true);
  empty();
  assert.equal(calls.length, 3);
  await click("DesignLoad");
  assert.equal(el("Subject").value, "De nouveau en stock");
});

test("F11.10 PS-12-19 invalid language or kind cannot fetch, fall back or hydrate another pair", async (t) => {
  const { w, el, calls, change, edit, click, empty } = mount(t);
  await click("DesignLoad");
  edit("Subject", "Edited English");
  for (const [field, bad, good] of [
    ["DesignLocale", "de", "en"],
    ["DesignLocale", "en-US", "en"],
    ["DesignKind", "other", "restock"],
  ]) {
    el(field).add(new w.Option(bad, bad));
    change(field, bad);
    await click("DesignLoad");
    assert.equal(el("Editor").hidden, true);
    assert.equal(el("Subject").value, "");
    assert.match(el("Edits").textContent, /choose an available/i);
    empty();
    change(field, good);
    assert.equal(el("Subject").value, "Edited English");
  }
  assert.equal(calls.length, 1);
});

test("F11.10 PS-12-17 restored invalid copy stays inert and must pass required block and contrast checks", async (t) => {
  const { w, el, change, edit, click, empty } = mount(t);
  await click("DesignLoad");
  const original = el("Blocks").value;
  for (const [field, bad, good, error] of [
    ["Blocks", "[stock]\n[variant]", original, /required blocks/],
    ["Accent", "#ffffff", "#173933", /darker color/],
    ["Brand", "<img onerror=top.stolen=true>", "Fir & Pine", /plain text/],
  ]) {
    edit(field, bad);
    change("DesignLocale", "es");
    change("DesignLocale", "en");
    assert.equal(el(field).value, bad);
    assert.equal(el("Designer").querySelector("img"), null);
    await click("Draft");
    assert.match(el("DesignStatus").textContent, error);
    empty();
    edit(field, good);
  }
  await click("Draft");
  assert.match(el("DesignPreview").textContent, /Remove your details/);
  assert.equal(w.stolen, undefined);
});

test("F11.10 PS-12-17 switching back, editing or discarding defeats delayed sample responses", async (t) => {
  const { w, el, change, edit, click, request, empty } = mount(t);
  await click("DesignLoad");
  edit("Subject", "Before request");
  for (const action of ["switch", "edit", "discard"]) {
    const pending = Promise.withResolvers();
    w.mailAction = async (body) => {
      const result = await request(body);
      await pending.promise;
      return result;
    };
    el("Draft").click();
    if (action === "switch") {
      change("DesignLocale", "fr");
      change("DesignLocale", "en");
    } else if (action === "edit") edit("Subject", "Newer input");
    else el("Discard").click();
    pending.resolve();
    await tick();
    empty();
    assert.equal(
      el("Subject").value,
      {
        switch: "Before request",
        edit: "Newer input",
        discard: "",
      }[action],
    );
  }
  change("DesignLocale", "es");
  change("DesignLocale", "en");
  assert.equal(el("Editor").hidden, true);
});

test("F11.10 PS-12-17 dashboard resets, replacement shops, owner loss, auth expiry and page exit invalidate every pair and late response", async (t) => {
  const { w, el, state, calls, change, edit, click, request, empty } = mount(t);
  for (const reset of [
    () => w.renderMail(state),
    () => w.renderMail({ ...state, shop: "another.myshopify.com" }),
    () => w.renderMail({ ...state, canManagePlan: false }),
    () => w.renderMail({ ...state, canViewAlerts: false }),
    () => w.renderMail({ ...state, mailTemplates: false }),
    () => w.renderMail({}),
    () => w.dispatchEvent(new w.Event("pagehide")),
  ]) {
    w.mailAction = request;
    w.renderMail(state);
    for (const value of ["en", "fr"]) {
      change("DesignLocale", value);
      await click("DesignLoad");
      edit("Subject", "Private " + value);
    }
    const pending = Promise.withResolvers();
    w.mailAction = (body) => pending.promise.then(() => request(body));
    el("Draft").click();
    reset();
    assert.equal(el("Subject").value, "");
    assert.equal(el("Edits").textContent, "");
    assert.equal(el("CatalogChoice").options.length, 0);
    pending.resolve();
    await tick();
    empty();
    change("DesignLocale", "en");
    assert.equal(el("Editor").hidden, true);
    w.renderMail(state);
    change("DesignLocale", "fr");
    assert.equal(el("Editor").hidden, true);
  }
  w.renderMail({ ...state, canManagePlan: false });
  const count = calls.length;
  assert.equal(el("Designer").hidden, true);
  await click("DesignLoad");
  assert.equal(calls.length, count);
});

test("F11.10 PS-12-19 closing the panel and losing shipment permissions clear inactive edits", async (t) => {
  const { w, el, change, edit, click, request, calls, empty } = mount(t);
  await click("DesignLoad");
  edit("Subject", "Restock edits");
  change("DesignKind", "delay");
  await click("DesignLoad");
  edit("Subject", "Shipment edits");
  change("DesignKind", "restock");
  w.mailAction = async (body) => {
    const result = await request(body);
    result.notifications.canReport = false;
    return result;
  };
  await click("Draft");
  assert.equal(el("Edits").textContent, "");
  assert.equal(el("Editor").hidden, true);
  empty();
  change("DesignKind", "delay");
  await click("DesignLoad");
  assert.equal(calls.length, 3);
  change("DesignKind", "restock");
  await click("DesignLoad");
  edit("Subject", "New draft");
  el("Designer").open = false;
  await new Promise((resolve) =>
    el("Designer").addEventListener("toggle", resolve, { once: true }),
  );
  assert.equal(el("Subject").value, "");
  el("Designer").open = true;
  change("DesignLocale", "fr");
  change("DesignLocale", "en");
  assert.equal(el("Editor").hidden, true);
  assert.equal(el("Edits").textContent, "");
  empty();
});

test("F11.10 PS-12-17 a superseded request cannot unlock or replace the next language", async (t) => {
  const { w, el, change, edit, click, request, empty } = mount(t);
  await click("DesignLoad");
  edit("Subject", "First edits");
  const first = Promise.withResolvers(),
    second = Promise.withResolvers();
  w.mailAction = async (body) => {
    const result = await request(body);
    await (body.locale === "en" ? first : second).promise;
    return result;
  };
  el("Draft").click();
  change("DesignLocale", "es");
  assert.equal(el("DesignLoad").disabled, false);
  el("DesignLoad").click();
  first.resolve();
  await tick();
  assert.equal(el("DesignLoad").disabled, true);
  empty();
  second.resolve();
  await tick();
  assert.equal(el("Subject").value, "De nuevo disponible");
  assert.equal(el("DesignLoad").disabled, false);
  edit("Subject", "Second edits");
  el("Editor").reset();
  change("DesignLocale", "en");
  assert.equal(el("Subject").value, "");
  assert.equal(el("Edits").textContent, "");
  empty();
});

test("F11.10 PS-12-17 assembled dashboard clears all pairs on owner denial and session expiry without replay", async (t) => {
  const { build } = await import("./server.js");
  const { default: http } = await import("supertest");
  const { app, d } = build({
    APP_URL: "https://example.test",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    DATA_KEY: Buffer.alloc(32, 3).toString("base64"),
    DB_PATH: ":memory:",
  });
  const { text } = await http(app).get("/").query({ shop }).expect(200);
  const { window: w } = new JSDOM(text, {
    url: "https://example.test/",
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  t.after(() => w.close());
  const el = (id) => w.document.getElementById(id);
  const state = {
    shop,
    canManagePlan: true,
    canViewAlerts: true,
    mailTemplates: true,
    mailDesignPreview: true,
    billing: { allowed: true, mode: "Free" },
    stats: {},
    items: [],
    notifications: mailView(d, shop, true),
  };
  let deny;
  const calls = [];
  w.shopify = { idToken: async () => "fixture" };
  w.fetch = async (path, options) => {
    assert.equal(path, "/admin");
    const body = JSON.parse(options.body);
    calls.push(body.action === "load" ? "dashboard" : body.mode);
    if (body.action === "load") return Response.json(state);
    assert.equal(body.action, "mailTemplate");
    if (deny) return Response.json({ error: "staff_access" }, { status: deny });
    return Response.json(
      await mailAdmin(d, shop, body, env, true, undefined, () =>
        assert.fail("No sends"),
      ),
    );
  };
  for (const script of w.document.querySelectorAll("script:not([src])"))
    await w.eval(script.textContent);
  await tick();
  const select = (locale) => {
    el("mailDesignLocale").value = locale;
    el("mailDesignLocale").dispatchEvent(new w.Event("change"));
  };
  for (const status of [401, 403]) {
    el("mailDesigner").open = true;
    for (const locale of ["fr", "es"]) {
      select(locale);
      el("mailDesignLoad").click();
      await tick();
      assert.equal(el("mailEditor").hidden, false);
      el("mailSubject").value = "Private " + locale;
      el("mailSubject").dispatchEvent(new w.Event("input", { bubbles: true }));
    }
    deny = status;
    el("mailDraft").click();
    await tick();
    assert.equal(el("accessRecovery").hidden, false);
    assert.equal(el("mailCenter").hidden, true);
    assert.equal(el("mailEdits").textContent, "");
    assert.equal(el("mailSubject").value, "");
    assert.equal(el("mailDesignPreview").childElementCount, 0);
    deny = undefined;
    await el("recheckAccess").onclick();
    select("fr");
    assert.equal(el("mailEditor").hidden, true);
    assert.equal(el("mailSubject").value, "");
  }
  assert.deepEqual(calls, [
    "dashboard",
    "load",
    "load",
    "preview",
    "dashboard",
    "load",
    "load",
    "preview",
    "dashboard",
  ]);
});
