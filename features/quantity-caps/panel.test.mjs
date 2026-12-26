import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const html = readFileSync(new URL("panel.html", import.meta.url), "utf8");
const rule = {
  id: "11",
  title: "Tee · Large",
  cap: 5,
  perOrder: 2,
  holdBack: 0,
  source: "backorder",
  sold: 7,
  left: 0,
  over: 2,
  live: false,
  stock: 0,
  guard: "current",
  drift: null,
  pause: { state: "done", reason: "cap", at: 1 },
};
function open(language) {
  const dom = new JSDOM("<main id=wrap></main>" + html, {
    runScripts: "dangerously",
  });
  const { window } = dom;
  const calls = [];
  let reloads = 0;
  const draw = (view, answer = { ok: true }) =>
    window.psFeatures["quantity-caps"](
      window.document.getElementById("wrap"),
      view,
      {
        items: [{ id: "11", title: "Tee · Large" }],
        preferences: { tour: { values: { language } } },
      },
      async (body) => {
        calls.push(JSON.parse(JSON.stringify(body))); // out of the JSDOM realm
        return typeof answer === "function" ? answer(body) : answer;
      },
      async () => {
        reloads++;
      },
    );
  const text = () =>
    window.document.getElementById("quantity-caps-panel").textContent;
  return { window, calls, draw, text, reloads: () => reloads };
}
const flush = () => new Promise((done) => setTimeout(done, 0));

test("the panel starts hidden and stays hidden when the view failed", () => {
  const { window, draw } = open("en");
  const section = window.document.getElementById("quantity-caps-panel");
  assert.equal(section.hidden, true);
  draw({ failed: true });
  assert.equal(section.hidden, true);
  draw({ canEdit: true, canReport: true, rules: [] });
  assert.equal(section.hidden, false);
});

test("the panel explains the limit and its state in English, French and Spanish", () => {
  for (const [language, title, paused, over] of [
    ["en", "Preorder limits", "Paused automatically", "2 units sold past"],
    ["fr", "Limites de précommande", "Mise en pause automatique", "2 unités"],
    ["es", "Límites de reserva", "Pausada automáticamente", "2 unidades"],
  ]) {
    const { draw, text, window } = open(language);
    draw({ canEdit: true, canReport: true, rules: [rule] });
    for (const expected of [title, paused, over, "Tee · Large"])
      assert.ok(text().includes(expected), language + ": " + expected);
    assert.equal(
      window.document.getElementById("quantity-caps-panel").lang,
      language,
    );
    // No untranslated label is left empty.
    for (const node of window.document.querySelectorAll("[data-t]"))
      assert.ok(node.textContent.trim(), language + ": " + node.dataset.t);
  }
});

test("staff without edit access see no controls", () => {
  const { draw, window } = open("en");
  draw({ canEdit: false, canReport: false, rules: [rule] });
  assert.equal(
    window.document.getElementById("quantity-caps-form").hidden,
    true,
  );
  assert.equal(window.document.querySelectorAll("article button").length, 0);
});

test("saving posts the typed limit once, reloads, and explains a refusal", async () => {
  const { draw, window, calls, reloads, text } = open("en");
  const view = { canEdit: true, canReport: true, rules: [] };
  draw(view);
  draw(view); // redrawn without a reload: the form must not submit twice
  const el = (id) => window.document.getElementById("quantity-caps-" + id);
  el("cap").value = "25";
  el("per-order").value = "";
  el("source").value = "stock";
  el("form").dispatchEvent(
    new window.Event("submit", { cancelable: true, bubbles: true }),
  );
  await flush();
  assert.deepEqual(calls, [
    {
      action: "quantityCapsSave",
      id: "11",
      source: "stock",
      cap: 25,
      perOrder: null,
      holdBack: 0,
      language: "en",
    },
  ]);
  assert.equal(reloads(), 1);
  assert.ok(text().includes("Saved."));

  draw(view, { ok: false, reason: "offer_live" });
  el("form").dispatchEvent(
    new window.Event("submit", { cancelable: true, bubbles: true }),
  );
  await flush();
  assert.equal(reloads(), 1);
  assert.ok(text().includes("Pause the offer before changing"));
});

test("orders past the limit are fetched only on request", async () => {
  const { draw, window, calls, text } = open("en");
  draw({ canEdit: false, canReport: true, rules: [rule] }, () => ({
    ok: true,
    orders: [{ order: "5001", units: 2, over: 2 }],
  }));
  assert.deepEqual(calls, []);
  window.document.querySelector("article button").click();
  await flush();
  assert.deepEqual(calls, [{ action: "quantityCapsOver", id: "11" }]);
  assert.ok(text().includes("Order 5001: 2 past the limit"));
});

test("all three languages warn about unsupported checkout even after a declared or detected activation", () => {
  for (const [language, expected] of [
    ["en", "Shopify does not support this checkout validation"],
    ["fr", "Shopify ne prend pas en charge cette validation"],
    ["es", "Shopify no admite esta validación"],
  ]) {
    const { draw, window } = open(language);
    const note = window.document.getElementById("quantity-caps-checkout");
    for (const checkout of ["inactive", "active", undefined])
      for (const checkoutDetected of ["unknown", "active", "inactive"]) {
        draw({
          canEdit: true,
          canReport: true,
          checkout,
          checkoutDetected,
          checkoutDeclared: true,
          rules: [rule],
        });
        assert.equal(note.hidden, false);
        assert.ok(note.textContent.includes(expected), language);
        assert.doesNotMatch(
          note.textContent,
          /activate it|activez-la|actívala/i,
        );
      }
  }
});

test("the panel distinguishes missing rules without activation advice and explains the declared-variant limit", async () => {
  for (const [language, expected, limit] of [
    [
      "en",
      "did not report an enabled rule",
      "largest supported number of variants",
    ],
    [
      "fr",
      "n’a signalé aucune règle active",
      "le plus grand nombre de variantes",
    ],
    ["es", "no indicó ninguna regla activa", "el mayor número de variantes"],
  ]) {
    const { draw, window, text } = open(language);
    const note = window.document.getElementById("quantity-caps-checkout");
    draw({
      canEdit: true,
      canReport: true,
      checkout: "inactive",
      checkoutReason: "missing",
      checkoutDetected: "inactive",
      rules: [rule],
    });
    assert.equal(note.hidden, false);
    assert.ok(note.textContent.includes(expected), language);
    // Not declared by the owner: the general text, not the instruction.
    draw({
      canEdit: true,
      canReport: true,
      checkout: "inactive",
      checkoutReason: "undeclared",
      checkoutDetected: "active",
      rules: [rule],
    });
    assert.equal(note.textContent.includes(expected), false, language);
    draw(
      { canEdit: true, canReport: true, checkout: "active", rules: [] },
      { ok: false, reason: "too_many_stock" },
    );
    assert.equal(note.hidden, false);
    window.document
      .getElementById("quantity-caps-form")
      .dispatchEvent(
        new window.Event("submit", { cancelable: true, bubbles: true }),
      );
    await flush();
    assert.ok(text().includes(limit), language);
  }
});

test("the panel sends the language it is shown in with a saved limit", async () => {
  for (const [language, sent] of [
    ["fr", "fr"],
    ["es", "es"],
    ["de", "en"],
  ]) {
    const { draw, window, calls } = open(language);
    draw({ canEdit: true, canReport: true, rules: [] });
    window.document.getElementById("quantity-caps-cap").value = "3";
    window.document
      .getElementById("quantity-caps-form")
      .dispatchEvent(
        new window.Event("submit", { cancelable: true, bubbles: true }),
      );
    await flush();
    assert.equal(calls[0].language, sent);
  }
});

// Presale from stock through the panel: the form shows what the chosen
// variant holds, a declared variant says what is still open, and the case
// that is not supported (ordinary in-stock siblings) is refused in words.
function openWith(language, items) {
  const dom = new JSDOM("<main id=wrap></main>" + html, {
    runScripts: "dangerously",
  });
  const { window } = dom;
  const calls = [];
  const draw = (view, answer = { ok: true }) =>
    window.psFeatures["quantity-caps"](
      window.document.getElementById("wrap"),
      view,
      { items, preferences: { tour: { values: { language } } } },
      async (body) => {
        calls.push(JSON.parse(JSON.stringify(body)));
        return answer;
      },
      async () => {},
    );
  const el = (id) => window.document.getElementById("quantity-caps-" + id);
  const change = (id, value) => {
    el(id).value = value;
    el(id).dispatchEvent(new window.Event("change", { bubbles: true }));
  };
  return {
    window,
    calls,
    draw,
    el,
    change,
    text: () => el("panel").textContent,
  };
}
const catalog = [
  { id: "21", title: "Tee · S", stock: 5, policy: "DENY" },
  { id: "22", title: "Tee · M", stock: 0, policy: "DENY" },
  { id: "23", title: "Tee · L", stock: 4, policy: "CONTINUE" },
];
const stockRule = {
  ...rule,
  id: "21",
  title: "Tee · S",
  cap: 5,
  perOrder: null,
  source: "stock",
  sold: 0,
  left: 5,
  over: 0,
  stock: 5,
  pause: null,
  next: "protect",
  siblings: [],
  moreSiblings: false,
};

test("the form shows the stock of each variant and what choosing stock on hand means", () => {
  for (const [language, inStock, cannot, whole, policy, none] of [
    [
      "en",
      "Tee · S · 5 in stock",
      "5 in stock. A limit cannot be higher than that.",
      "cannot keep selling as ordinary items",
      "continues selling when out of stock",
      "has no stock on hand",
    ],
    [
      "fr",
      "Tee · S · 5 en stock",
      "5 en stock. Une limite ne peut pas dépasser ce nombre.",
      "ne peuvent pas continuer à se vendre comme articles ordinaires",
      "continue à se vendre en rupture de stock",
      "n’a aucun stock disponible",
    ],
    [
      "es",
      "Tee · S · 5 en existencias",
      "5 en existencias. Un límite no puede ser mayor.",
      "no pueden seguir vendiéndose como artículos normales",
      "sigue vendiéndose sin existencias",
      "no tiene existencias disponibles",
    ],
  ]) {
    const { draw, el, change } = openWith(language, catalog);
    draw({ canEdit: true, canReport: true, rules: [] });
    const options = [...el("variant").options].map((node) => node.textContent);
    assert.equal(options[0], inStock, language);
    assert.equal(options[1], "Tee · M", "a sold-out variant shows no count");
    // Incoming stock is the default: no note.
    assert.equal(el("hint").hidden, true);
    change("source", "stock");
    assert.equal(el("hint").hidden, false);
    assert.ok(el("hint").textContent.includes(cannot), language);
    assert.ok(el("hint").textContent.includes(whole), language);
    change("variant", "22");
    assert.ok(el("hint").textContent.includes(none), language);
    change("variant", "23");
    assert.ok(el("hint").textContent.includes(policy), language);
    change("source", "backorder");
    assert.equal(el("hint").hidden, true);
  }
});

test("a refused declaration is explained, with the stock the server counted", async () => {
  for (const [answer, expected] of [
    [
      { ok: false, reason: "cap_over_stock", stock: 5 },
      "Only 5 units are in stock. Lower the limit",
    ],
    [{ ok: false, reason: "stock_policy" }, "Turn that off in Shopify"],
    [{ ok: false, reason: "no_stock" }, "Add the units in Shopify and sync"],
  ]) {
    const { draw, el, text, calls, window } = openWith("en", catalog);
    draw({ canEdit: true, canReport: true, rules: [] }, answer);
    el("source").value = "stock";
    el("cap").value = "9";
    el("form").dispatchEvent(
      new window.Event("submit", { cancelable: true, bubbles: true }),
    );
    await flush();
    assert.equal(calls[0].source, "stock");
    assert.equal(calls[0].cap, 9);
    assert.ok(text().includes(expected), expected);
  }
});

test("a declared variant says what is still open, in three languages", () => {
  for (const [language, protect, publish, empty, siblings] of [
    [
      "en",
      "Ready for a draft",
      "Ready to publish",
      "No stock on hand",
      "In stock on the same product and not declared: Tee · L, 24 and more. They would keep selling as ordinary items beside the presale, which is not supported.",
    ],
    [
      "fr",
      "Prête pour un brouillon",
      "Prête à publier",
      "Aucun stock disponible",
      "non déclarées : Tee · L, 24 et d’autres. Elles continueraient à se vendre comme articles ordinaires",
    ],
    [
      "es",
      "Lista para un borrador",
      "Lista para publicar",
      "Sin existencias disponibles",
      "sin declarar: Tee · L, 24 y otras. Seguirían vendiéndose como artículos normales",
    ],
  ]) {
    const { draw, text } = openWith(language, catalog);
    const shown = (next, extra = {}) => {
      draw({
        canEdit: true,
        canReport: true,
        rules: [{ ...stockRule, next, ...extra }],
      });
      return text();
    };
    assert.ok(shown("protect").includes(protect), language);
    assert.ok(shown("publish").includes(publish), language);
    assert.ok(shown("empty").includes(empty), language);
    assert.ok(
      shown("siblings", {
        siblings: [
          { id: "23", title: "Tee · L", stock: 4 },
          { id: "24", title: null, stock: 1 },
        ],
        moreSiblings: true,
      }).includes(siblings),
      language,
    );
    // Live (no open step) and limits on incoming stock say none of it.
    for (const quiet of [
      shown(null, { live: true }),
      shown("protect", { source: "backorder" }),
    ])
      for (const phrase of [protect, publish, empty])
        assert.equal(quiet.includes(phrase), false, language);
  }
});

test("a ready variant can be shown in the catalog when the dashboard offers that", () => {
  const { draw, window } = openWith("en", catalog);
  const buttons = () =>
    [...window.document.querySelectorAll("article button")].map(
      (node) => node.textContent,
    );
  const view = { canEdit: true, canReport: true, rules: [stockRule] };
  // Alone (no dashboard function): no button, nothing breaks.
  draw(view);
  assert.equal(buttons().includes("Show in catalog"), false);
  const shown = [];
  window.psFindVariant = (id) => shown.push(id);
  draw(view);
  window.document.querySelector("article button").click();
  assert.deepEqual(shown, ["21"]);
  // Not while a sibling blocks the product, and not for read-only staff.
  draw({
    ...view,
    rules: [
      {
        ...stockRule,
        next: "siblings",
        siblings: [{ id: "23", title: "Tee · L", stock: 4 }],
      },
    ],
  });
  assert.equal(buttons().includes("Show in catalog"), false);
  draw({ ...view, canEdit: false });
  assert.equal(buttons().length, 0);
});
