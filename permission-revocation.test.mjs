import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const source = readFileSync("admin.html", "utf8").replace(
  "<!-- OPERATIONS -->",
  () =>
    ["workspace", "inbound", "diagnostics", "migration"]
      .map((n) => readFileSync(n + "-admin.html", "utf8"))
      .join("\n"),
);
const settle = () => new Promise((resolve) => setImmediate(resolve));
const denied = (status) => Response.json({ error: "staff_access" }, { status });

async function mount(t, handler) {
  const w = new JSDOM(source, {
    runScripts: "outside-only",
    pretendToBeVisual: true,
  }).window;
  const q = (selector) => w.document.querySelector(selector);
  t.after(() => {
    q("#alertPanel").ontoggle = null;
    w.close();
  });
  const owner = {
    shop: "qa.myshopify.com",
    canViewAlerts: true,
    canManagePlan: true,
    themeEditorAccess: "owner",
    canEdit: true,
    mail: true,
    inboundPlanning: true,
    items: [],
    billing: { mode: "Test", allowed: true },
    preferences: {
      dashboard: { values: { cardIds: ["activity", "demand", "guide"] } },
      tour: { values: { dismissed: false, tourStep: "catalog" } },
    },
    stats: { waiting: 9, sent: 13, failed: 2 },
  };
  w.shopify = { idToken: async () => "verified" };
  const calls = [];
  w.fetch = async (_, options) => {
    const { action } = JSON.parse(options.body);
    calls.push(action);
    return action === "load" ? Response.json(owner) : handler(action, owner);
  };
  for (const script of w.document.querySelectorAll("script:not([src])"))
    await w.eval(script.textContent);
  await settle();
  assert.equal(q("#alertPanel").hidden, false);
  assert.ok(q(".ps-diagnostics") && q(".ps-migration") && q(".ps-inbound"));
  assert.ok(q("#stats").childElementCount);
  function revoked() {
    assert.equal(q("#alertPanel").hidden, true);
    assert.equal(q("#alertPanel").open, false);
    assert.ok(!q("#alertEmail").value);
    assert.equal(q("#alertRows").childElementCount, 0);
    assert.equal(q("#stats").childElementCount, 0);
    assert.equal(q("#progress").childElementCount, 0);
    assert.match(q("#notice").textContent, /access|session|reopen/i);
  }
  return { q, calls, revoked };
}
for (const phase of ["fetch", "json"]) {
  test(
    "PS-01-02 A late Sync " +
      phase +
      " cannot restore the dashboard after a newer owner request was denied",
    async (t) => {
      const pending = Promise.withResolvers();
      let resume;
      const { q, calls, revoked } = await mount(t, (action, owner) => {
        if (action === "inbound") return denied(403);
        if (action === "sync") {
          resume = () =>
            pending.resolve(phase === "fetch" ? Response.json(owner) : owner);
          return phase === "fetch"
            ? pending.promise
            : { ok: true, status: 200, json: () => pending.promise };
        }
      });
      q(".ps-inbound").open = true;
      const sync = q("#sync").onclick();
      await settle();
      q(".ps-inbound button").click();
      await settle();
      assert.deepEqual(calls, ["load", "sync", "inbound"]);
      revoked();
      const notice = q("#notice").textContent;
      resume();
      await sync;
      revoked();
      assert.equal(q("#notice").textContent, notice);
    },
  );
}
for (const [action, status] of [
  ["alertRecords", 403],
  ["stopAlert", 401],
]) {
  test(
    "PS-11-13 " +
      action +
      " " +
      status +
      " clears the email filter, subscriber actions and owner panels",
    async (t) => {
      const { q, calls, revoked } = await mount(t, (request) => {
        if (request === action && calls.length > 2) return denied(status);
        return Response.json({
          records: [
            {
              id: "1",
              title: "Tee",
              status: "Waiting",
              created: 123,
              removal: { sequence: 1 },
            },
          ],
        });
      });
      const panel = q("#alertPanel");
      const toggled = new Promise((resolve) =>
        panel.addEventListener("toggle", resolve, { once: true }),
      );
      panel.open = true;
      await toggled;
      await settle();
      assert.equal(calls.at(-1), "alertRecords");
      q("#alertEmail").value = "owner-fixture@example.test";
      q("#alertFilters").requestSubmit();
      await settle();
      if (action === "stopAlert") {
        q("#alertRows button").click();
        [...q("#alertRows").querySelectorAll("button")]
          .find((x) => x.textContent === "Confirm removal")
          .click();
        await settle();
      }
      assert.deepEqual(calls, [
        "load",
        "alertRecords",
        "alertRecords",
        ...(action === "stopAlert" ? ["stopAlert"] : []),
      ]);
      revoked();
    },
  );
}

test("PS-01-02 a deferred staff token cannot initiate a request after revocation", async (t) => {
  const { q, calls, revoked } = await mount(t, () => denied(403));
  const auth = Promise.withResolvers();
  let first = true;
  q("#sync").ownerDocument.defaultView.shopify.idToken = async () => {
    if (!first) return "another-token";
    first = false;
    return auth.promise;
  };
  const sync = q("#sync").onclick();
  q(".ps-inbound").open = true;
  q(".ps-inbound button").click();
  await settle();
  revoked();
  auth.resolve("expired-token");
  await sync;
  assert.deepEqual(calls, ["load", "inbound"]);
  revoked();
});
test("PS-01-02 an unrecognized primary denial also clears the prior owner session", async (t) => {
  const { q, calls, revoked } = await mount(
    t,
    () => new Response("denied", { status: 403 }),
  );
  await q("#sync").onclick();
  assert.deepEqual(calls, ["load", "sync"]);
  revoked();
});
