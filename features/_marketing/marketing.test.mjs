import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { JSDOM } from "jsdom";
import { marketingConsent } from "./consent.js";
import { request, setTransport } from "./http.js";
import { names, render } from "./build-panels.mjs";
import { consentTable } from "./fixture.mjs";

test("provider requests are classified without keeping the answer body", async (t) => {
  let answer;
  const seen = [];
  t.after(
    setTransport(async (url, init) => {
      seen.push({ url, init });
      return answer();
    }),
  );
  const call = () =>
    request({ url: "https://provider.invalid/x", method: "POST", body: {} });
  answer = () => Response.json({ id: 1 }, { status: 201 });
  assert.deepEqual(await call(), { kind: "ok", status: 201, data: { id: 1 } });
  assert.equal(seen[0].init.redirect, "error");
  assert.equal(seen[0].init.body, "{}");
  assert.ok(seen[0].init.signal instanceof AbortSignal);
  answer = () => new Response(null, { status: 202 });
  assert.deepEqual(await call(), { kind: "ok", status: 202, data: null });
  for (const status of [401, 403]) {
    answer = () => Response.json({ email: "x@example.test" }, { status });
    assert.deepEqual(await call(), { kind: "auth", code: "auth", status });
  }
  answer = () =>
    new Response("x@example.test", {
      status: 429,
      headers: { "Retry-After": "30" },
    });
  assert.deepEqual(await call(), {
    kind: "retry",
    code: "http_429",
    limited: true,
    after: 30000,
  });
  // Omnisend states the wait in the body. Only that number is read, and a
  // wait that is not a positive number is ignored.
  answer = () =>
    Response.json(
      { retryAfter: 45, detail: "x@example.test" },
      { status: 429 },
    );
  assert.deepEqual(await call(), {
    kind: "retry",
    code: "http_429",
    limited: true,
    after: 45000,
  });
  answer = () => Response.json({ retryAfter: "soon" }, { status: 429 });
  assert.equal((await call()).after, 0);
  for (const status of [408, 409, 500, 503]) {
    answer = () => new Response(null, { status });
    assert.equal((await call()).kind, "retry");
  }
  for (const status of [400, 404, 422]) {
    answer = () => Response.json({ detail: "x@example.test" }, { status });
    assert.deepEqual(await call(), { kind: "failed", code: "http_" + status });
  }
  answer = () => {
    throw Error("x@example.test");
  };
  assert.deepEqual(await call(), { kind: "uncertain", code: "network" });
});

test("the consent adapter answers false unless a consent record exists", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(
    "create table stores(shop text primary key); insert into stores values('s')",
  );
  const d = { one: (q, ...a) => db.prepare(q).get(...a) };
  // No table: the signup feature is not installed.
  assert.equal(marketingConsent(d, "s", "r"), false);
  db.exec(consentTable);
  assert.equal(marketingConsent(d, "s", "r"), false);
  // The record the signup feature keeps: one row per request, with the
  // sealed consent and when it was given. A withdrawal deletes the row.
  const put = (state, at, consent = "sealed") => {
    db.prepare("delete from signup_profiles where recipient='r'").run();
    if (state === "subscribed")
      db.prepare(
        "insert into signup_profiles(shop,code,id,recipient,consent,created,consent_at) values('s','c','1','r',?,?,?)",
      ).run(consent, 1, at);
  };
  put("subscribed", 1700000000000);
  assert.deepEqual(marketingConsent(d, "s", "r"), {
    at: 1700000000000,
    source: "restock_form",
  });
  assert.equal(marketingConsent(d, "other", "r"), false);
  // No marketing consent for text messages is collected anywhere.
  assert.equal(marketingConsent(d, "s", "r", "sms"), false);
  put("withdrawn", 1700000000001);
  assert.equal(marketingConsent(d, "s", "r"), false);
  put("subscribed", "yesterday");
  assert.equal(marketingConsent(d, "s", "r"), false);
  // A profile that only holds a first name is not consent.
  put("subscribed", 5, null);
  assert.equal(marketingConsent(d, "s", "r"), false);
  // A record from before consent_at existed counts from its creation.
  put("subscribed", null);
  assert.deepEqual(marketingConsent(d, "s", "r"), {
    at: 1,
    source: "restock_form",
  });
  // A schema we do not understand is not consent.
  const broken = new DatabaseSync(":memory:");
  broken.exec("create table signup_profiles(x)");
  assert.equal(
    marketingConsent(
      { one: (q, ...a) => broken.prepare(q).get(...a) },
      "s",
      "r",
    ),
    false,
  );
});

test("panels are generated from the template and ship en, fr and es", () => {
  const template = readFileSync(
    new URL("./panel.template.html", import.meta.url),
    "utf8",
  );
  const copy = new Function(
    "return " +
      /const copy = (\{[\s\S]*?\n    \});\n    const language/.exec(
        template,
      )[1],
  )();
  // Every language has the same keys, including the nested tables.
  const keys = (table) =>
    Object.entries(table).flatMap(([key, value]) =>
      value && typeof value === "object"
        ? keys(value).map((inner) => key + "." + inner)
        : [key],
    );
  assert.deepEqual(Object.keys(copy), ["en", "fr", "es"]);
  assert.ok(keys(copy.en).length > 35);
  assert.deepEqual(keys(copy.fr), keys(copy.en));
  assert.deepEqual(keys(copy.es), keys(copy.en));
  for (const name of names)
    assert.equal(
      readFileSync(
        new URL("../" + name + "/panel.html", import.meta.url),
        "utf8",
      ),
      render(name),
      name + "/panel.html is stale: run build-panels.mjs",
    );
});

async function draw(t, name, view, { language = "en", respond } = {}) {
  const w = new JSDOM("<main id=cards></main>", { runScripts: "outside-only" })
    .window;
  t.after(() => w.close());
  Object.defineProperty(w.navigator, "language", { value: language });
  const html = readFileSync(
    new URL("../" + name + "/panel.html", import.meta.url),
    "utf8",
  );
  w.eval(/<script>([\s\S]*)<\/script>/.exec(html)[1]);
  const parent = w.document.getElementById("cards");
  const requests = [];
  let reloads = 0;
  const render = () => {
    parent.textContent = "";
    w.psFeatures[name](
      parent,
      view,
      {},
      async (body) => {
        requests.push(body);
        return respond ? respond(body) : { ok: true };
      },
      async () => {
        reloads++;
        render();
      },
    );
  };
  render();
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  return {
    w,
    parent,
    // Plain copies: objects made inside JSDOM belong to another realm.
    get requests() {
      return JSON.parse(JSON.stringify(requests));
    },
    render,
    settle,
    reloads: () => reloads,
  };
}
const button = (parent, label) =>
  [...parent.querySelectorAll("button")].find((b) => b.textContent === label);

test("panel: an owner connects, and nobody else sees controls", async (t) => {
  const p = await draw(t, "klaviyo", { owner: true, connected: false });
  assert.match(p.parent.querySelector("summary").textContent, /Not connected/);
  p.parent.querySelector("input").value = " pk_abc ";
  button(p.parent, "Connect").click();
  await p.settle();
  assert.deepEqual(p.requests, [
    { action: "klaviyoConnect", apiKey: "pk_abc" },
  ]);
  assert.equal(p.reloads(), 1);
  // The renderer is safe to call repeatedly.
  p.render();
  p.render();
  assert.equal(p.parent.querySelectorAll("details").length, 1);

  const staff = await draw(t, "klaviyo", { owner: false, connected: true });
  assert.equal(staff.parent.querySelectorAll("button,input,select").length, 0);
  const failed = await draw(t, "klaviyo", { failed: true });
  assert.equal(failed.parent.children.length, 0);
});

test("panel: shows the error state, saves settings and explains a refusal", async (t) => {
  const view = {
    owner: true,
    connected: true,
    label: "Demo Org",
    status: "error",
    error: "auth",
    list: { id: "LISTA1", name: "Newsletter" },
    settings: { events: true, scope: "consented", delivery: "app" },
    queue: { held: 0, pending: 2, done: 5, failed: 1 },
    consentReady: false,
    deliveryAvailable: false,
  };
  const p = await draw(t, "klaviyo", view, {
    respond: (body) =>
      body.action === "klaviyoSave"
        ? { ok: false, reason: "list_missing" }
        : { ok: true },
  });
  const text = p.parent.textContent;
  assert.match(text, /Needs attention/);
  assert.match(text, /Connected to Demo Org/);
  assert.match(p.parent.querySelector("[role=alert]").textContent, /rejected/);
  assert.match(text, /Waiting: 2 · Synced: 5 · Failed: 1/);
  assert.match(text, /nobody is synced to a list/);
  const klaviyoOption = [...p.parent.querySelectorAll("option")].find(
    (o) => o.value === "klaviyo",
  );
  assert.equal(klaviyoOption.disabled, true);
  button(p.parent, "Save").click();
  await p.settle();
  assert.deepEqual(p.requests[0], {
    action: "klaviyoSave",
    listId: "LISTA1",
    events: true,
    scope: "consented",
    delivery: "app",
    // The SMS marketing consent box is off unless the owner ticks it.
    smsMarketing: false,
  });
  assert.match(
    p.parent.querySelector("[role=status]").textContent,
    /no longer exists/,
  );
  button(p.parent, "Try failed items again").click();
  await p.settle();
  assert.deepEqual(p.requests[1], { action: "klaviyoRetry" });

  const fr = await draw(t, "mailchimp", view, { language: "fr-CA" });
  assert.match(fr.parent.textContent, /Action requise/);
  assert.match(fr.parent.textContent, /double opt-in/);
  const es = await draw(
    t,
    "omnisend",
    { ...view, error: "http_400" },
    {
      language: "es",
    },
  );
  assert.match(es.parent.textContent, /Requiere atención/);
  assert.match(es.parent.textContent, /http_400/);
  assert.equal(es.parent.querySelectorAll("select").length, 0);
});
