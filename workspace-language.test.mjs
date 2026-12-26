import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "./db.js";
import { workspace } from "./workspace-tools.js";

const fragment = readFileSync(
  new URL("./workspace-admin.html", import.meta.url),
  "utf8",
);
const shop = "alpha.myshopify.com",
  other = "beta.myshopify.com";
function accounts() {
  const db = database(":memory:");
  for (const name of [shop, other])
    db.run("insert into stores(shop) values(?)", name);
  const key = Buffer.alloc(32, 31).toString("base64");
  return (actor = "101", store = shop) =>
    (body) =>
      workspace(db, store, actor, key, body);
}

function panel(t, request, overrides = {}, send = request) {
  const w = new JSDOM(
    `<!doctype html><html lang="en"><body><main>
    <section id="progress">
      <details data-workspace-card="demand"><summary>Demand</summary></details>
      <details data-workspace-card="activity"><summary>Activity</summary><input value="My title"></details>
      <details data-workspace-card="guide" lang="es"><summary>Guía</summary></details>
    </section><input id="search"></main>${fragment}</body></html>`,
    {
      runScripts: "outside-only",
      url: "https://example.test/",
    },
  ).window;
  t.after(() => w.close());
  const doc = w.document,
    root = doc.querySelector("#progress");
  w.eval(doc.querySelector("script").textContent);
  const data = {
    preferences: request(),
    canEdit: true,
    canViewAlerts: true,
    ordersEnabled: true,
    items: [{ id: "42", pending: true }],
    billing: { allowed: true },
    catalogHealth: { state: "ready", completed: Date.now() },
    ...overrides,
  };
  const commands = [];
  w.renderWorkspace(root, data, async (body) => {
    const command = structuredClone(body);
    commands.push(command);
    return send(command);
  });
  const tools = root.querySelector(".ps-workspace");
  const [review, tour, dashboard] = tools.querySelectorAll("details");
  review.open = tour.open = dashboard.open = true;
  review.dispatchEvent(new w.Event("toggle"));
  const button = (name) => {
    const el = [...tools.querySelectorAll("button")].find(
      (node) => node.textContent === name,
    );
    assert.ok(el && !el.matches(":disabled"), name);
    return el;
  };
  const choose = (code) => {
    const picker = tour.querySelector("select");
    picker.value = code;
    picker.dispatchEvent(new w.Event("change"));
  };
  return {
    w,
    doc,
    data,
    root,
    tools,
    review,
    tour,
    dashboard,
    button,
    choose,
    commands,
    status: tools.querySelector("[role=status]"),
  };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

test("F19.03 PS-02-15 saved French covers setup evidence and personal controls only for the current operator and store", async (t) => {
  const account = accounts(),
    owner = account();
  const p = panel(t, owner);
  p.choose("fr");
  p.button("Apply language").click();
  await settled();
  assert.equal(owner().tour.values.language, "fr");
  for (const view of [p, panel(t, owner)]) {
    const { doc, tools, review, root, dashboard } = view;
    assert.equal(tools.lang, "fr");
    assert.equal(
      tools.getAttribute("aria-label"),
      "Outils de configuration personnels",
    );
    assert.equal(doc.documentElement.lang, "en");
    const cards = root.querySelector(
      '[aria-label="Informations du tableau de bord"]',
    );
    assert.equal(cards.lang, "fr");
    assert.equal(cards.querySelector("summary").closest("[lang]").lang, "en");
    assert.equal(
      cards.querySelector('[data-workspace-card="guide"]').lang,
      "es",
    );
    assert.match(
      review.querySelector("summary").textContent,
      /Vérifier la configuration/,
    );
    assert.match(
      review.querySelector("caption").textContent,
      /dernière actualisation/,
    );
    assert.match(review.textContent, /Synchronisation du catalogue/);
    assert.match(review.textContent, /dix minutes/);
    assert.match(
      root.querySelector(".warning").textContent,
      /Vérifier les variantes/,
    );
    assert.equal(root.querySelector(".warning").lang, "fr");
    assert.match(dashboard.textContent, /Personnaliser le tableau de bord/);
    assert.match(dashboard.textContent, /Produits les plus demandés/);
    assert.ok(
      dashboard.querySelector('[aria-label="Monter Activité récente"]'),
    );
    assert.equal(view.commands.length, view === p ? 1 : 0);
  }
  assert.equal(owner().dashboard.revision, 0);
  for (const request of [account("202"), account("101", other)]) {
    const fresh = panel(t, request);
    assert.equal(fresh.tools.lang, "en");
    assert.match(fresh.review.textContent, /Review setup evidence/);
    assert.equal(request().tour.revision, 0);
  }
});

test("F19.03 PS-02-15 applying Spanish waits for confirmation and keeps open checks, unsaved choices, user text and keyboard focus", async (t) => {
  const request = accounts()();
  const pending = Promise.withResolvers();
  const p = panel(t, request, {}, async (command) => {
    await pending.promise;
    return request(command);
  });
  const { review, dashboard, doc, root, tour, tools, status } = p;
  const original = root.querySelector("[data-workspace-card=activity] input");
  original.value = "My draft — <b>Guide</b>";
  review.querySelector("input").click();
  dashboard.querySelector('[aria-label="Move Recent activity up"]').click();
  dashboard.querySelector("li:nth-child(2) input").click();
  p.choose("es");
  assert.equal(tools.lang, "en");
  assert.equal(p.commands.length, 0);
  p.button("Apply language").click();
  assert.equal(tools.getAttribute("aria-busy"), "true");
  assert.equal(tools.lang, "en");
  assert.match(review.textContent, /2 of 10 setup points/);
  assert.equal(request().tour.revision, 0);
  pending.resolve();
  await settled();
  assert.equal(tools.lang, "es");
  assert.equal(doc.activeElement, tour.querySelector("select"));
  assert.equal(tools.hasAttribute("aria-busy"), false);
  assert.equal(tools.querySelectorAll("select").length, 1);
  assert.match(tour.textContent, /Idioma de las herramientas de configuración/);
  assert.match(tour.textContent, /solo para tu cuenta en esta tienda/);
  assert.match(status.textContent, /Idioma de las herramientas guardado/);
  assert.equal(tour.open && review.open && dashboard.open, true);
  assert.equal(review.querySelector("input").checked, true);
  assert.match(review.textContent, /2 de 10 puntos/);
  assert.match(review.textContent, /diez minutos/);
  assert.deepEqual(
    [...review.querySelectorAll("thead th")].map((n) => n.textContent),
    ["Comprobación", "Resultado", "Peso"],
  );
  assert.equal(
    review.querySelector('a[href="#sync"]').textContent,
    "Registrado",
  );
  assert.equal(review.querySelector('a[href="#setup"]').textContent, "Revisar");
  assert.deepEqual(
    [...dashboard.querySelectorAll("input")].map((n) => n.checked),
    [true, false, true],
  );
  assert.equal(
    dashboard.querySelector("label").textContent,
    "Actividad reciente",
  );
  assert.equal(
    root.querySelector("[data-workspace-card=activity] input"),
    original,
  );
  assert.equal(original.value, "My draft — <b>Guide</b>");
  assert.equal(request().dashboard.revision, 0);
  assert.deepEqual(
    p.commands.map((c) => c.area),
    ["tour"],
  );
  p.button("Guardar panel").click();
  await settled();
  assert.deepEqual(request().dashboard.values.cardIds, ["activity", "guide"]);
  assert.equal(request().tour.revision, 1);
  assert.match(status.textContent, /Panel guardado/);
  assert.equal(doc.activeElement, status);
});

test("F19.03 PS-02-15 failed and unconfirmed saves keep the last saved language, allow retry and never expose the error payload", async (t) => {
  const request = accounts()();
  let failure;
  const p = panel(t, request, {}, (body) => {
    if (failure === "denied") throw Error("private details");
    const result = request(body);
    if (failure === "ambiguous") result.changed++;
    return result;
  });
  p.choose("fr");
  p.button("Apply language").click();
  await settled();
  p.choose("es");
  for (failure of ["denied", "ambiguous"]) {
    p.button("Appliquer la langue").click();
    assert.match(p.status.textContent, /Enregistrement de vos préférences/);
    await settled();
    assert.equal(p.tools.lang, "fr");
    assert.equal(p.status.lang, "fr");
    assert.match(p.status.textContent, /Impossible de confirmer/);
    assert.doesNotMatch(p.status.textContent, /private details/);
    assert.equal(p.doc.activeElement, p.status);
    assert.equal(p.tour.querySelector("select").value, "es");
    assert.equal(p.tools.querySelector(":disabled:not(button)"), null);
    assert.equal(p.data.preferences.tour.values.language, "fr");
    if (failure === "denied")
      assert.equal(request().tour.values.language, "fr");
  }
  failure = null;
  p.button("Appliquer la langue").click();
  await settled();
  assert.equal(new Set(p.commands.slice(1).map((c) => c.requestId)).size, 1);
  assert.equal(request().tour.revision, 2);
  assert.equal(p.tools.lang, "es");
  assert.equal(p.status.hasAttribute("data-error"), false);
});

test("F19.03 PS-02-15 restricted staff see localized, read-only guidance and keep hidden cards and critical warnings intact", async (t) => {
  const request = accounts()("202");
  const p = panel(t, request, {
    canEdit: false,
    canViewAlerts: false,
    ordersEnabled: false,
    billing: { allowed: false },
  });
  p.choose("es");
  p.button("Apply language").click();
  await settled();
  assert.match(p.tour.textContent, /Pide a alguien/);
  assert.equal(p.review.querySelector("input"), null);
  assert.equal(p.root.firstElementChild.querySelector("a").hash, "#billing");
  assert.match(
    p.root.firstElementChild.textContent,
    /Comprobar el acceso al plan/,
  );
  assert.doesNotMatch(
    p.tools.textContent,
    /Products|Productos más solicitados|ponderados/,
  );
  p.dashboard.querySelectorAll("input").forEach((input) => input.click());
  p.button("Guardar panel").click();
  await settled();
  assert.deepEqual(request().dashboard.values.cardIds, ["demand"]);
  const card = p.root.querySelector("[data-workspace-card=activity]");
  assert.equal(card.hidden, true);
  const notice = p.doc.createElement("p");
  notice.setAttribute("role", "alert");
  notice.textContent = "Original alert";
  card.append(notice);
  await settled();
  assert.equal(card.hidden, false);
  assert.equal(card.open, true);
  p.choose("en");
  p.button("Aplicar idioma").click();
  await settled();
  assert.equal(p.tools.lang, "en");
  assert.equal(notice.textContent, "Original alert");
  assert.equal(card.open, true);
  assert.match(p.review.textContent, /Review setup evidence/);
  assert.match(p.status.textContent, /Setup tools language saved/);
  assert.doesNotMatch(p.tools.textContent, /Most requested products/);
});

test("F19.03 PS-06-22 unsupported language defaults to English without writing and remains usable on replay", async (t) => {
  const request = accounts()();
  const preferences = request();
  preferences.tour.values.language = "__proto__";
  const p = panel(t, request, { preferences, billing: {}, reportFailed: true });
  assert.equal(p.tools.lang, "en");
  assert.equal(
    p.review.querySelector('a[href="#billing"]').textContent,
    "Unknown",
  );
  assert.match(p.review.textContent, /Weighted comparison needs/);
  assert.equal(p.commands.length, 0);
  p.button("Replay from start").click();
  await settled();
  assert.equal(p.tour.querySelector("h3").textContent, "Check your catalog");
  assert.equal(p.doc.activeElement, p.tour.querySelector("h3"));
  assert.equal(p.tools.lang, "en");
  assert.equal(request().tour.values.language, "en");
});

test("F19.03 a delayed language save respects focus moved outside the panel and cannot repopulate a reset workspace", async (t) => {
  const request = accounts()();
  for (const reset of [false, true]) {
    const pending = Promise.withResolvers();
    const p = panel(t, request, {}, async (body) => {
      const receipt = request(body);
      await pending.promise;
      return receipt;
    });
    const search = p.doc.getElementById("search");
    p.choose(reset ? "es" : "fr");
    const apply = p.button(reset ? "Appliquer la langue" : "Apply language");
    apply.focus();
    apply.click();
    if (reset) p.root.replaceChildren();
    search.focus();
    search.value = "Keep typing";
    pending.resolve();
    await settled();
    assert.equal(p.doc.activeElement, search);
    assert.equal(search.value, "Keep typing");
    assert.equal(p.tools.lang, "fr");
    if (reset) {
      assert.equal(p.root.children.length, 0);
      assert.equal(p.tour.querySelector("select"), null);
      assert.equal(p.data.preferences.tour.values.language, "fr");
    }
  }
});

test("F19.03 PS-02-15 localized evidence refreshes retain keyboard focus and accessible names across languages", async (t) => {
  const { default: axe } = await import("axe-core");
  const p = panel(t, accounts()());
  p.w.eval(axe.source);
  p.review.querySelector("input").click();
  for (const [code, apply, score, review] of [
    ["es", "Apply language", "4 de 10 puntos", "Revisar"],
    ["fr", "Aplicar idioma", "4 sur 10", "À vérifier"],
  ]) {
    p.choose(code);
    p.button(apply).click();
    await settled();
    const current = p.review.querySelector('a[href="#setup"]');
    current.focus();
    p.data.items[0].draft = { date: "2099-01-01" };
    p.doc.dispatchEvent(new p.w.Event("ps:placement-change"));
    const link = p.review.querySelector('a[href="#setup"]');
    assert.equal(p.doc.activeElement, link);
    assert.equal(link.textContent, review);
    assert.ok(
      p.review.querySelector("[role=status]").textContent.startsWith(score),
    );
    assert.equal(p.review.querySelector("input").checked, true);
    const issues = await p.w.axe.run(p.tools, {
      runOnly: {
        type: "rule",
        values: [
          "button-name",
          "label",
          "link-name",
          "aria-valid-attr",
          "aria-valid-attr-value",
          "nested-interactive",
          "tabindex",
          "duplicate-id-aria",
          "scope-attr-valid",
          "valid-lang",
          "select-name",
        ],
      },
    });
    assert.deepEqual(
      Array.from(issues.violations, (issue) => issue.id),
      [],
    );
    delete p.data.items[0].draft;
    p.doc.dispatchEvent(new p.w.Event("ps:placement-change"));
  }
  assert.deepEqual(
    p.commands.map((c) => c.area),
    ["tour", "tour"],
  );
});
