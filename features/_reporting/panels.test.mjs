// Renderer smoke tests for the four reporting panels, in JSDOM, in each of
// the three shipped languages. The shell contract itself is covered by
// registry.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

function panel(t, name, language) {
  const html = readFileSync(
    new URL("../" + name + "/panel.html", import.meta.url),
    "utf8",
  );
  const dom = new JSDOM("<!doctype html><body>" + html, {
    runScripts: "outside-only",
  });
  const w = dom.window;
  t.after(() => w.close());
  Object.defineProperty(w.navigator, "language", { value: language });
  for (const script of w.document.querySelectorAll("script"))
    w.eval(script.textContent);
  const calls = [];
  const draw = (view, answer, data = { canEdit: true }) =>
    w.psFeatures[name](
      w.document.body,
      view,
      data,
      async (body) => {
        // Copy into this realm so that deepEqual compares plain objects.
        calls.push(JSON.parse(JSON.stringify(body)));
        return answer(body);
      },
      async () => calls.push("reload"),
    );
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  return { w, draw, calls, settle, el: (id) => w.document.getElementById(id) };
}
const languages = [
  ["en-US", "Waiting list", "Summary emails"],
  ["fr-FR", "Liste d’attente", "E-mails de résumé"],
  ["es-ES", "Lista de espera", "Correos de resumen"],
  ["de-DE", "Waiting list", "Summary emails"],
];

test("subscribers panel lists, filters and saves an edit", async (t) => {
  for (const [language, title] of languages) {
    const p = panel(t, "subscribers", language);
    const record = {
      id: "101",
      title: "Blue mug",
      created: 1,
      ageDays: 4,
      quantity: 1,
      locale: null,
      email: "ann@example.test",
      waiting: 2,
      demand: 3,
      edit: { sequence: 9, until: 5, proof: "p" },
    };
    const page = {
      records: [
        record,
        { ...record, email: "bob@example.test", edit: undefined },
      ],
      next: null,
      items: [
        { id: "101", title: "Blue mug", waiting: 2, demand: 3 },
        { id: "102", title: "Lamp", waiting: 1, demand: 1 },
      ],
    };
    const answer = (body) =>
      body.action === "subscribersList"
        ? page
        : { ok: false, reason: "duplicate" };
    // Hidden for anyone but the owner, and for a failed load.
    p.draw({ owner: false }, answer);
    assert.ok(p.el("subscribersPanel").hidden);
    p.draw({ failed: true }, answer);
    assert.ok(p.el("subscribersPanel").hidden);
    assert.equal(p.calls.length, 0);
    p.draw({ owner: true, waiting: 2 }, answer);
    await p.settle();
    assert.equal(p.el("subscribersTitle").textContent, title);
    assert.deepEqual(p.calls[0], {
      action: "subscribersList",
      sort: "newest",
      offset: 0,
    });
    const rows = p.el("subscribersTable").querySelectorAll("tbody tr");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].cells[0].textContent, "ann@example.test");
    // The locked row has no controls.
    assert.equal(rows[1].querySelectorAll("select,input,button").length, 0);
    rows[0].querySelector("select").value = "102";
    rows[0].querySelector("input").value = "3";
    rows[0].querySelector("button").click();
    await p.settle();
    assert.deepEqual(p.calls[1], {
      action: "subscribersEdit",
      sequence: 9,
      until: 5,
      proof: "p",
      variant: "102",
      quantity: 3,
    });
    // The refusal is explained, and the list is fetched again.
    assert.ok(p.el("subscribersStatus").textContent.length > 10);
    assert.equal(p.calls[2].action, "subscribersList");
    // A redraw without a new load does not fetch again.
    p.draw({ owner: true, waiting: 2 }, answer);
    await p.settle();
    assert.equal(p.calls.length, 3);
    // Filters travel with the next request.
    const [sort, item] = p.el("subscribersFilters").querySelectorAll("select");
    sort.value = "demand";
    item.value = "102";
    p.el("subscribersFilters").querySelector("button").click();
    await p.settle();
    assert.deepEqual(p.calls[3], {
      action: "subscribersList",
      sort: "demand",
      offset: 0,
      variant: "102",
    });
  }
});

test("digests panel shows the schedule and saves it", async (t) => {
  for (const [language, , title] of languages) {
    const p = panel(t, "digests", language);
    const view = {
      owner: true,
      weekly: false,
      monthly: true,
      locale: "fr",
      recipient: "owner@example.test",
      sessionEmail: "owner@example.test",
      runs: [{ kind: "weekly", period: "2026-11-23", state: "sent" }],
    };
    p.draw({ owner: false }, () => ({}));
    assert.ok(p.el("digestsPanel").hidden);
    p.draw(view, (body) =>
      body.action === "digestsPreview"
        ? { subject: "S", text: "T" }
        : { saved: true },
    );
    assert.ok(!p.el("digestsPanel").hidden);
    assert.equal(p.el("digestsTitle").textContent, title);
    assert.ok(p.el("digestsIntro").textContent.includes("owner@example.test"));
    assert.equal(p.el("digestsMonthly").checked, true);
    assert.equal(p.el("digestsLocale").value, "fr");
    assert.equal(p.el("digestsRuns").children.length, 1);
    p.el("digestsWeekly").checked = true;
    p.el("digestsSave").click();
    await p.settle();
    assert.deepEqual(p.calls, [
      { action: "digestsSave", weekly: true, monthly: true, locale: "fr" },
      "reload",
    ]);
    p.el("digestsPreview").click();
    await p.settle();
    assert.equal(p.el("digestsSample").textContent, "S\n\nT");
  }
});

test("attribution panel shows totals per variant and saves the window", async (t) => {
  for (const [language] of languages) {
    const p = panel(t, "attribution", language);
    const report = {
      days: 30,
      windowDays: 7,
      totals: [{ currency: "EUR", orders: 2, units: 3, amount: 104.99 }],
      variants: [
        {
          id: "101",
          title: "Blue mug",
          currency: "EUR",
          orders: 2,
          units: 3,
          amount: 55,
        },
        {
          id: "9",
          title: null,
          currency: "EUR",
          orders: 1,
          units: 1,
          amount: 49.99,
        },
      ],
    };
    const answer = (body) =>
      body.action === "attributionReport"
        ? { ...report, days: body.days, variants: [] }
        : { saved: true };
    // Without order access no revenue is shown and the picker is disabled.
    p.draw({ owner: false, canReport: false, windowDays: 7 }, answer, {
      canEdit: false,
    });
    assert.equal(p.el("attributionTable").children.length, 0);
    assert.ok(p.el("attributionPeriod").disabled);
    assert.ok(p.el("attributionSettings").hidden);
    p.draw({ owner: true, canReport: true, windowDays: 7, report }, answer);
    assert.ok(!p.el("attributionPanel").hidden);
    assert.match(p.el("attributionTotals").textContent, /104[.,]99/);
    const rows = p.el("attributionTable").querySelectorAll("tbody tr");
    assert.equal(rows.length, 2);
    assert.equal(rows[0].cells[0].textContent, "Blue mug");
    assert.ok(rows[1].cells[0].textContent.length > 3);
    p.el("attributionWindow").value = "14";
    p.el("attributionSave").click();
    await p.settle();
    assert.deepEqual(p.calls, [
      { action: "attributionSave", windowDays: 14 },
      "reload",
    ]);
    p.el("attributionPeriod").value = "90";
    p.el("attributionPeriod").onchange();
    await p.settle();
    assert.deepEqual(p.calls[2], { action: "attributionReport", days: 90 });
    assert.equal(p.el("attributionTable").children.length, 0);
  }
});

test("waitlist import panel uploads a file in chunks and lists the rejects", async (t) => {
  for (const [language] of languages) {
    const p = panel(t, "waitlist-import", language);
    const answer = (body) => {
      if (body.action === "waitlistImportBegin") return { batch: "b1" };
      if (body.action === "waitlistImportRows")
        return {
          results: body.rows.map(({ line }) => ({
            line,
            outcome: line === 3 ? "withdrawn" : "imported",
          })),
        };
      return { imported: 1, rejected: 1 };
    };
    p.draw({ owner: false }, answer);
    assert.ok(p.el("waitlistImportPanel").hidden);
    p.draw({ owner: true, canEdit: false }, answer);
    assert.ok(p.el("waitlistImportStart").disabled);
    p.draw({ owner: true, canEdit: true }, answer);
    assert.ok(!p.el("waitlistImportStart").disabled);
    const csv =
      "email,variant_id,restock_opt_in,restock_opt_in_at,restock_source,status\n" +
      "a@example.test,101,yes,2026-12-01T10:00:00Z,restock_form,waiting\n" +
      "b@example.test,101,yes,2026-12-01T10:00:00Z,restock_form,withdrawn\n";
    Object.defineProperty(p.el("waitlistImportFile"), "files", {
      value: [{ size: csv.length, text: async () => csv }],
    });
    p.w.URL.createObjectURL = () => "blob:rejects";
    // Nothing is sent before the merchant confirms the statement.
    p.el("waitlistImportStart").click();
    await p.settle();
    assert.equal(p.calls.length, 0);
    p.el("waitlistImportAttest").checked = true;
    p.el("waitlistImportStart").click();
    await p.settle();
    assert.deepEqual(
      p.calls.map((c) => c.action),
      ["waitlistImportBegin", "waitlistImportRows", "waitlistImportFinish"],
    );
    assert.deepEqual(p.calls[0], {
      action: "waitlistImportBegin",
      origin: "standard_csv",
      rows: 2,
      attest: true,
    });
    assert.equal(p.calls[1].rows[1].status, "withdrawn");
    const rows = p.el("waitlistImportResult").querySelectorAll("tbody tr");
    assert.equal(rows.length, 1);
    assert.equal(rows[0].cells[0].textContent, "3");
    // The reason is a sentence in the panel language, not the code.
    assert.notEqual(rows[0].cells[1].textContent, "withdrawn");
  }
});
