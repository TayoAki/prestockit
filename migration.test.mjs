import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
const ui = () =>
  readFileSync(new URL("./migration-admin.html", import.meta.url), "utf8");
const id = "90071992547409993601",
  stamp = "2026-11-30T10:30:00Z",
  now = Date.parse("2026-12-01T12:00:00Z");
const header =
  "email,variant_id,restock_opt_in,restock_opt_in_at,restock_source,restock_status";
const row = (
  email = "one@example.test",
  v = id,
  allowed = "yes",
  date = stamp,
  source = "restock_form",
  state = "pending",
) => [email, v, allowed, date, source, state].join(",");
function view(t, patch = {}) {
  const w = new JSDOM("<main></main>" + ui(), {
    runScripts: "dangerously",
    url: "https://dashboard.example.test",
    pretendToBeVisual: true,
  }).window;
  const item = {
    id,
    sku: "SKU-Z",
    title: "private-title",
    url: "https://private.example.test/secret",
    waitlistEnabled: true,
    stock: 0,
    planonly: 0,
    has_group: 0,
    plan: null,
    pending: 0,
  };
  const data = {
    shop: "sample.myshopify.com",
    preferences: {},
    canViewAlerts: true,
    canManagePlan: true,
    themeEditorAccess: "owner",
    catalogHealth: {
      state: "ready",
      attempted: now - 100,
      completed: now - 20,
    },
    mail: true,
    items: [
      item,
      { ...item, id: "22", sku: "SKU-Y" },
      { ...item, id: "23", stock: 4 },
    ],
    ...patch,
  };
  const doc = w.document,
    q = (s) => doc.querySelector(s);
  const traffic = [];
  w.Date.now = () => now;
  w.TextDecoder = TextDecoder;
  w.fetch =
    w.XMLHttpRequest =
    w.navigator.sendBeacon =
    w.open =
    w.console.log =
    w.console.error =
    w.console.warn =
      (...args) => traffic.push(args);
  let picker;
  w.HTMLInputElement.prototype.click = function () {
    picker = this;
  };
  w.renderMigration(q("main"), data);
  const pane = q(".ps-migration");
  if (pane) pane.open = true;
  const button = (label) =>
    [...doc.querySelectorAll("button")].find((x) => x.textContent === label);
  const load = async (text, flags = {}) => {
    button("Choose CSV to check").click();
    assert.ok(picker);
    const bytes = new TextEncoder().encode(text);
    const file = {
      name: "one@example.test.csv",
      size: bytes.length,
      type: "text/csv",
      arrayBuffer: async () => bytes,
      ...flags,
    };
    Object.defineProperty(picker, "files", {
      value: [file],
      configurable: true,
    });
    return picker.onchange();
  };
  const output = () => q('[aria-label="CSV check results"]').textContent;
  t.after(() => {
    assert.equal(traffic.length, 0);
    assert.doesNotMatch(
      doc.body.querySelector("main").innerHTML,
      /@|private-title|SKU-Z|90071992547409993601|secret|EXFIL|example\.test|ignored-name/,
    );
    assert.equal(w.localStorage.length, 0);
    assert.equal(w.sessionStorage.length, 0);
    w.close();
  });
  return { q, w, doc, load, output, button, pane, data };
}
test("PS-17-07 owner-only dry run never displays or stores contact data and makes no requests", async (t) => {
  for (const flags of [
    { canViewAlerts: false },
    { canManagePlan: false },
    { preferences: null },
    { themeEditorAccess: "unverified" },
  ])
    assert.equal(view(t, flags).pane, null);
  const h = view(t);
  await h.load(
    "\uFEFF" +
      header +
      ",note\r\n" +
      row() +
      ',"ignored-name, ""quoted"""\r\n' +
      row("one@example.test", "22") +
      ",ignored\r\n",
  );
  assert.match(h.output(), /2 rows checked/);
  assert.match(h.output(), /2 variant matches/);
  assert.match(h.output(), /2 rows with complete fields/);
  assert.match(h.output(), /0 excluded/);
  assert.match(h.pane.textContent, /does not verify consent/i);
  assert.match(h.pane.textContent, /no registrations/i);
  assert.equal(h.q("textarea,form,a"), null);
  h.button("Clear results").click();
  assert.equal(h.output(), "");
});
test("PS-17-07 generic Klaviyo profile fields never supply restock evidence", async (t) => {
  const h = view(t);
  await h.load(
    "Email,First Name,Email Marketing Consent,$consent,Timestamp\nfirst@example.test,ignored-name,SUBSCRIBED,email," +
      stamp,
  );
  assert.match(h.output(), /1 excluded/);
  assert.match(h.output(), /Missing columns/);
  assert.match(h.output(), /restock_opt_in/);
  assert.match(h.output(), /variant_id/);
  await h.load(
    "$email,Shopify Variant ID,Back In Stock Opt In,Back In Stock Requested At,Back In Stock Source,Back In Stock Status,Email Marketing Consent\n" +
      row(
        "one@example.test",
        "gid://shopify/ProductVariant/" + id,
        "true",
        "2026-11-30T04:30:00-06:00",
        "Klaviyo Back In Stock",
        "waiting",
      ) +
      ",SUBSCRIBED",
  );
  assert.match(h.output(), /1 row with complete fields/);
});
test("PS-11-03 PS-17-07 addresses normalize per variant, conflicting or suppressed evidence rules out the whole pair and line numbers follow quoted newlines", async (t) => {
  const h = view(t);
  await h.load(
    [
      header + ",suppressed,note",
      row() + ',false,"first\nsecond"',
      row(" ONE@EXAMPLE.TEST ", id, "no") + ",false,",
      row("one@example.test", "22") + ",false,",
      row("badAddress") + ",false,",
      row("blocked@example.test") + ",true,",
    ].join("\n"),
  );
  assert.match(h.output(), /1 row with complete fields/);
  assert.match(h.output(), /4 excluded/);
  assert.match(h.output(), /Duplicate.*Lines 2, 4/);
  assert.match(h.output(), /opt-in.*Line 4/);
  assert.match(h.output(), /email.*Line 6/);
  assert.match(h.output(), /suppression.*Line 7/);
});
test("PS-17-07 excludes missing, expired, future, invalid and unrecognized source details and contradictory consent", async (t) => {
  const h = view(t);
  await h.load(
    [
      header,
      row("a@example.test", id, ""),
      row("b@example.test", id, "yes", ""),
      row("c@example.test", id, "yes", "2026-12-02T00:00:00Z"),
      row("d@example.test", id, "yes", "2026-02-29T00:00:00Z"),
      row("e@example.test", id, "yes", "2026-09-02T12:00:00Z"),
      row("f@example.test", id, "yes", stamp, "mailing list"),
      row("g@example.test", id, "yes", stamp, "restock_form", "notified"),
      row("h@example.test", id, "yes", "2026-11-30 12:00:00"),
    ].join("\n"),
  );
  assert.match(h.output(), /8 excluded/);
  assert.match(h.output(), /opt-in.*Line 2/);
  assert.match(h.output(), /timestamp.*Lines 3, 4, 5, 9/);
  assert.match(h.output(), /90 days.*Line 6/);
  assert.match(h.output(), /source.*Line 7/);
  assert.match(h.output(), /waiting.*Line 8/);
});
test("PS-03-18 PS-17-07 rejects missing or mismatched shop ownership, SKU and unsafe data without rendering values", async (t) => {
  const h = view(t);
  await h.load(
    [
      header + ",shop_domain,sku",
      row() + ",other.myshopify.com,SKU-Z",
      row("b@example.test") + ",sample.myshopify.com,WRONG",
      row("c@example.test", "23") + ",sample.myshopify.com,SKU-Z",
      row("d@example.test", "1234") + ",sample.myshopify.com,SKU-Y",
      row("e@example.test", "22") + ",sample.myshopify.com,＝EXFIL",
    ].join("\n"),
  );
  assert.match(h.output(), /5 excluded/);
  assert.match(h.output(), /store.*Line 2/);
  assert.match(h.output(), /SKU.*Lines 3, 6/);
  assert.match(h.output(), /availability.*Line 4/);
  assert.match(h.output(), /variant.*Line 5/);
  assert.match(h.output(), /formula.*Line 6/);
  h.data.catalogHealth.state = "failed";
  await h.load(header + "\n" + row());
  assert.match(h.output(), /Sync products/);
  assert.match(h.output(), /1 excluded/);
});
test("PS-17-07 malformed UTF-8, ambiguous aliases, formulas, excess rows, huge or malformed files fail closed", async (t) => {
  const h = view(t);
  for (const [text, file, why] of [
    ["", { size: 1048577 }, /1 MiB/],
    ["", { arrayBuffer: async () => Uint8Array.from([255]) }, /UTF-8/],
    [header + ",Email Address\n" + row() + ",x", {}, /ambiguous/i],
    [header + ",=EXFIL\n" + row() + ",x", {}, /header/i],
    [header + '\n"EXFIL', {}, /Line 2/],
    [header + "\n" + (row() + "\n").repeat(5001), {}, /5,000/],
    [
      header + "\n" + row(),
      { name: "bad.json", type: "application/json" },
      /CSV/,
    ],
    [
      header + "\n" + row(),
      {
        arrayBuffer: async () => {
          throw Error("EXFIL: unknown@example.test");
        },
      },
      /read/,
    ],
  ]) {
    await h.load(text, file);
    assert.match(h.q("[role=status]").textContent, why);
    assert.equal(h.output(), "");
  }
});
test("PS-17-07 clear, close, role revocation or a hidden tab discard the report including late reads", async (t) => {
  const h = view(t);
  for (const action of ["clear", "close", "revoke", "hidden"]) {
    h.pane.open = true;
    let finish;
    const pending = h.load("", {
      arrayBuffer: () => new Promise((done) => (finish = done)),
    });
    assert.equal(h.button("Choose CSV to check").disabled, true);
    if (action === "clear") h.button("Clear results").click();
    if (action === "close") {
      h.pane.open = false;
      h.pane.ontoggle();
    }
    if (action === "revoke") h.data.canViewAlerts = false;
    if (action === "hidden") {
      Object.defineProperty(h.doc, "hidden", {
        value: true,
        configurable: true,
      });
      h.doc.dispatchEvent(new h.w.Event("visibilitychange"));
    }
    finish(new TextEncoder().encode(header + "\n" + row()));
    await pending;
    assert.equal(h.output(), "");
    assert.equal(h.button("Choose CSV to check").disabled, false);
    h.data.canViewAlerts = true;
    Object.defineProperty(h.doc, "hidden", {
      value: false,
      configurable: true,
    });
  }
});
test("PS-17-07 only physical line numbers for complete rows, excluding duplicate pairs, blank lines and quoted newlines", async (t) => {
  const h = view(t);
  await h.load(
    [
      header + ",note",
      row() + ',"first\nsecond"',
      "",
      row("b@example.test") + ",",
      row() + ",",
    ].join("\n"),
  );
  assert.match(h.output(), /Lines for manual review5/);
  assert.match(h.output(), /Duplicate.*Lines 2, 6/);
});
test("PS-17-07 opt-out, unsubscribe and withdrawal evidence overrides a pending restock request", async (t) => {
  const h = view(t);
  for (const [field, blocked, clear] of [
    ["opted_out", "true", "false"],
    ["$isOptedOut", "yes", "no"],
    ["Email Opted-Out At", stamp, ""],
    ["optOut", "1", "0"],
    ["consent_withdrawn", "1", "0"],
    ["Email Unsubscribed At", stamp, ""],
    ["un_subscribed", "yes", "no"],
    ["consent_revocation_at", stamp, ""],
    ["doNotEmail", "true", "false"],
    ["Not subscribed", "true", "false"],
    ["Email Opted In", "false", "true"],
  ]) {
    await h.load(
      [
        header + "," + field,
        row() + "," + blocked,
        row("second@example.test") + "," + clear,
      ].join("\n"),
    );
    assert.match(h.output(), /1 row with complete fields · 1 excluded/, field);
    assert.match(h.output(), /suppression.*Line 2/, field);
    assert.match(h.output(), /Lines for manual review3/, field);
  }
});
test("PS-17-07 a slow file check preserves focus when the merchant moves to another field", async (t) => {
  const h = view(t);
  const search = h.doc.createElement("input");
  search.type = "search";
  h.doc.body.append(search);
  const bytes = new TextEncoder().encode(header + "\n" + row());
  const status = h.q("[role=status]");
  h.button("Choose CSV to check").focus();
  await h.load(header + "\n" + row());
  assert.equal(h.doc.activeElement, status);
  for (const fail of [false, true]) {
    h.button("Choose CSV to check").focus();
    const read = Promise.withResolvers();
    const pending = h.load("", { arrayBuffer: () => read.promise });
    search.focus();
    if (fail) read.reject(new Error("read failure"));
    else read.resolve(bytes);
    await pending;
    assert.match(
      status.textContent,
      fail ? /could not read/i : /check complete/i,
    );
    assert.equal(h.doc.activeElement, search);
  }
});
