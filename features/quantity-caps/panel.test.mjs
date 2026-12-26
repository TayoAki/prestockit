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
