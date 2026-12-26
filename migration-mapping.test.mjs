import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { webcrypto } from "node:crypto";
const ui = readFileSync(
  new URL("./migration-admin.html", import.meta.url),
  "utf8",
);
const anchor = Date.parse("2098-12-22T12:00Z");
const id = "90071992547409955569";
const proof = "yes,2098-11-30T11:00:00-05:00,klaviyo_back_in_stock,waiting";
const known =
  "$email,Shopify Variant ID,Shopify Variant SKU,Back In Stock Opt In,Back In Stock Requested At,Back In Stock Source,Back In Stock Status";
const file = (...lines) => [known, ...lines].join("\r\n");
const row = (
  email = "qa",
  variant = id,
  sku = "PrivateSky",
  permission = proof,
) => [email + "@example.test", variant, sku, permission].join(",");
function harness(t, access = {}) {
  const w = new JSDOM("<main></main>" + ui, {
    runScripts: "dangerously",
    pretendToBeVisual: true,
    url: "https://dashboard.example.test",
  }).window;
  const doc = w.document;
  let now = anchor;
  w.Date.now = () => now;
  w.TextDecoder = TextDecoder;
  Object.defineProperty(w, "crypto", { value: webcrypto });
  const variant = {
    id,
    sku: "PrivateSky",
    stock: 0,
    plan: null,
    planonly: 0,
    pending: 0,
    has_group: 0,
    url: "private-product",
    waitlistEnabled: true,
  };
  const data = {
    shop: "qa.myshopify.com",
    themeEditorAccess: "owner",
    canViewAlerts: true,
    canManagePlan: true,
    preferences: {},
    mail: true,
    catalogHealth: {
      state: "ready",
      attempted: anchor - 100,
      completed: anchor - 10,
    },
    items: [variant, { ...variant, id: "2", sku: "PrivateAmber" }],
    ...access,
  };
  const q = (s) => doc.querySelector(s),
    button = (s) =>
      [...doc.querySelectorAll("button")].find((b) => b.textContent === s);
  const calls = [];
  w.fetch =
    w.open =
    w.XMLHttpRequest =
    w.navigator.sendBeacon =
    w.console.error =
    w.console.warn =
    w.console.log =
      (...args) => calls.push(args);
  let picker;
  w.HTMLInputElement.prototype.click = function () {
    if (this.type === "file") picker = this;
    else w.HTMLElement.prototype.click.call(this);
  };
  const clean = () => {
    assert.equal(calls.length, 0);
    assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
    assert.doesNotMatch(
      q("main").innerHTML,
      /@|PrivateSky|PrivateAmber|EXFIL|private-product|example\.test|qa\.myshopify|90071992547409955569|2098-11-30/i,
    );
    assert.equal(q("a,form,textarea,[type=file]"), null);
  };
  t.after(() => {
    clean();
    w.close();
  });
  w.renderMigration(q("main"), data);
  const pane = q(".ps-migration");
  if (pane) pane.open = true;
  const set = (el, value) => {
    assert.ok(el);
    el.value = value;
    assert.equal(el.value, value);
    el.dispatchEvent(new w.Event("change", { bubbles: true }));
  };
  const source = q('[aria-label="CSV source"]');
  const mode = (v) => set(source, v);
  if (pane) mode("klaviyo");
  const preview = () => q('[aria-label="CSV column preview"]');
  const output = () =>
    pane.querySelector('[aria-label="CSV check results"]').textContent;
  const status = () => q("[role=status]").textContent;
  const select = (c) => q('[aria-label="Map column ' + c + '"]');
  const map = (c, v) => set(select(c), v);
  const agree = () => q(".ps-migration input[type=checkbox]").click();
  const check = () => button("Check mapped rows").onclick();
  const load = async (text, read = null) => {
    button("Choose CSV to preview").click();
    const bytes = new TextEncoder().encode(text);
    const file = {
      name: "EXFIL@example.test.csv",
      size: bytes.length,
      type: "text/csv",
      arrayBuffer: async () => (read ? read(bytes) : bytes),
    };
    Object.defineProperty(picker, "files", { value: [file] });
    await picker.onchange();
    clean();
  };
  return {
    w,
    doc,
    q,
    button,
    data,
    pane,
    mode,
    source,
    map,
    select,
    load,
    clean,
    agree,
    check,
    preview,
    output,
    status,
    advance: (ms) => (now += ms),
  };
}
test("PS-17-07 Klaviyo preview preserves only column positions, safe field types, counts and physical lines", async (t) => {
  const h = harness(t);
  const text = [
    "$email,Inventory code,BIS permission,BIS recorded,BIS widget,BIS state,EXFIL@example.test",
    "qa@example.test,PrivateSky," + proof + ',"extra\nEXFIL"',
    "other@example.test,PrivateAmber," + proof + ",",
  ].join("\r\n");
  let reads = 0;
  await h.load(text, (b) => {
    reads++;
    return b;
  });
  assert.equal(reads, 1);
  assert.match(h.preview().textContent, /2 rows.*7 columns/);
  assert.match(h.preview().textContent, /Line 2.*Line 4/);
  assert.equal(h.output(), "");
  assert.equal(h.select("A").value, "email");
  assert.ok(h.select("A").disabled);
  for (const [c, k] of [
    ["B", "sku"],
    ["C", "restock_opt_in"],
    ["D", "restock_opt_in_at"],
    ["E", "restock_source"],
    ["F", "restock_status"],
  ])
    h.map(c, k);
  h.agree();
  await h.check();
  assert.equal(reads, 2);
  assert.match(h.output(), /2 rows with complete fields · 0 excluded/);
  assert.match(h.output(), /2.*exact SKU/i);
  assert.match(h.output(), /manual review2, 4/);
  assert.equal(h.preview().textContent, "");
});
test("PS-17-07 no generic profile, marketing, consent, negative or unsubscribe column can supply restock evidence", async (t) => {
  const h = harness(t);
  await h.load(
    [
      "Email,SKU,$consent,Email Marketing Consent,Membership,BIS marketing opt-in,Opted Out,BIS timestamp,BIS source,BIS state,BIS subscription consent,Waitlist consent",
      "qa@example.test,PrivateSky,email,SUBSCRIBED,active,yes,no,2098-11-30T10:10Z,restock_form,pending,yes,yes",
    ].join("\n"),
  );
  for (const col of ["C", "D", "E", "F", "G", "K", "L"])
    assert.ok(
      !h.select(col) ||
        ![...h.select(col).options].some((o) => o.value === "restock_opt_in"),
      col,
    );
  h.map("H", "restock_opt_in_at");
  h.map("I", "restock_source");
  h.map("J", "restock_status");
  h.agree();
  await h.check();
  assert.match(h.status(), /restock opt.in/i);
  assert.equal(h.output(), "");
});
test("PS-17-07 mapped consent cannot replace a negative flag or override a recognized ID, store, status or SKU", async (t) => {
  const h = harness(t);
  await h.load(
    [
      known + ",shop,Consent withdrawn,Email Marketing Consent",
      row() + ",qa.myshopify.com,true,SUBSCRIBED",
      row("profile", "2", "PrivateAmber", proof.replace("yes", "no")) +
        ",qa.myshopify.com,false,SUBSCRIBED",
      row("wrong") + ",other.myshopify.com,false,SUBSCRIBED",
      row("done", id, "PrivateSky", proof.replace("waiting", "notified")) +
        ",qa.myshopify.com,no,SUBSCRIBED",
      row("correct") + ",qa.myshopify.com,false,SUBSCRIBED",
    ].join("\n"),
  );
  for (const c of ["A", "B", "C", "D", "E", "F", "G", "H"])
    assert.equal(h.select(c).disabled, true);
  h.agree();
  await h.check();
  assert.match(h.output(), /1 row with complete fields · 4 excluded/);
  assert.match(h.output(), /suppression.*Line 2/);
  assert.match(h.output(), /opt-in.*Line 3/);
  assert.match(h.output(), /store.*Line 4/);
  assert.match(h.output(), /waiting.*Line 5/);
});
test("PS-03-18 PS-17-07 exact SKU fallback never repairs malformed, unknown, wrong or conflicting explicit IDs", async (t) => {
  const h = harness(t);
  await h.load(
    file(
      row("exact", ""),
      row("case", "", "privatesky"),
      row("space", "", " PrivateSky"),
      row("bad", "2e0"),
      row("absent", "100"),
      row("conflict", "2"),
      row("formula", "", "=EXFIL"),
      row("gid", "gid://shopify/ProductVariant/" + id),
    ),
  );
  h.agree();
  await h.check();
  assert.match(h.output(), /2 rows with complete fields · 6 excluded/);
  assert.match(h.output(), /manual review2, 9/);
  assert.match(h.output(), /variant ID.*Lines 5, 6/);
  assert.match(h.output(), /selected variant.*Line 7/);
  assert.match(h.output(), /formula.*Line 8/);
});
test("PS-17-07 ambiguous or stale SKU matches and duplicate email pairs across ID and SKU are held for correction", async (t) => {
  const h = harness(t);
  for (const dupe of [
    "PrivateSky",
    " PrivateSky ",
    "PRIVATESKY",
    "ＰrivateSky",
  ]) {
    h.data.items[1].sku = dupe;
    await h.load(file(row("first", "")));
    h.agree();
    await h.check();
    assert.match(h.output(), /1 excluded/);
    assert.match(h.output(), /ambiguous|unique/i);
  }
  h.data.items[1].sku = "PrivateAmber";
  await h.load(file(row(), row("QA", "")));
  h.agree();
  await h.check();
  assert.match(h.output(), /Duplicate.*Lines 2, 3/);
  await h.load(file(row("stale", "")));
  h.data.catalogHealth.state = "failed";
  h.agree();
  await h.check();
  assert.match(h.output(), /Sync products/);
  assert.match(h.output(), /0 variant matches/);
});
test("PS-17-07 mapping requires explicit review, rejects duplicate assignments and never accepts a schema swap", async (t) => {
  const h = harness(t);
  await h.load(known + ",Alias\n" + row() + ",EXFIL");
  await h.check();
  assert.equal(h.output(), "");
  h.map("H", "sku");
  h.agree();
  await h.check();
  assert.match(h.status(), /one column/i);
  h.map("H", "");
  assert.equal(h.q("input[type=checkbox]").checked, false);
  let n = 0;
  await h.load(file(row()), (b) =>
    ++n === 1
      ? b
      : new TextEncoder().encode(
          file(row()).replace("Back In Stock Opt In", "$consent"),
        ),
  );
  h.agree();
  await h.check();
  assert.equal(h.output(), "");
  assert.match(h.status(), /changed|preview/i);
  await h.load(known + ",Email\n" + row() + ",qa@example.test");
  assert.match(h.status(), /ambiguous/i);
  assert.equal(h.preview().textContent, "");
  await h.load(file(row(), '"EXFIL'));
  assert.match(h.status(), /unclosed quote/i);
  assert.equal(h.preview().textContent, "");
});
test("PS-17-07 late rechecks cannot expose results after clear, close, switch, removal, visibility, expiration or losing authority", async (t) => {
  for (const action of [
    "clear",
    "close",
    "source",
    "remove",
    "hidden",
    "timeout",
    "revoke",
  ]) {
    const h = harness(t);
    const pending = Promise.withResolvers();
    let reads = 0;
    const text = file(row());
    await h.load(text, (b) => (++reads === 1 ? b : pending.promise));
    h.agree();
    const read = h.check();
    assert.equal(reads, 2);
    if (action === "clear") h.button("Clear results").click();
    if (action === "close") {
      h.pane.open = false;
      h.pane.ontoggle();
    }
    if (action === "remove") h.pane.remove();
    if (action === "hidden") {
      Object.defineProperty(h.doc, "hidden", { value: true });
      h.doc.dispatchEvent(new h.w.Event("visibilitychange"));
    }
    if (action === "source") h.mode("standard");
    if (action === "timeout") h.advance(300001);
    if (action === "revoke") h.data.canViewAlerts = false;
    pending.resolve(new TextEncoder().encode(text));
    await read;
    assert.equal(h.output(), "", action);
    assert.equal(h.preview()?.textContent || "", "", action);
  }
});
test("PS-17-07 owner only mapping expires before validation, obsolete controls cannot reread a released file", async (t) => {
  for (const flags of [
    { canViewAlerts: false },
    { canManagePlan: false },
    { preferences: null },
    { themeEditorAccess: "staff" },
  ])
    assert.equal(harness(t, flags).source, null);
  const h = harness(t);
  let reads = 0;
  await h.load(file(row()), (b) => {
    reads++;
    return b;
  });
  const button = h.button("Check mapped rows");
  h.agree();
  h.advance(300000);
  await button.onclick();
  assert.equal(h.preview().textContent, "");
  assert.equal(reads, 1);
  assert.match(h.status(), /expired/i);
  await h.load(file(row()));
  h.agree();
  h.button("Clear results").click();
  await button.onclick();
  assert.equal(h.output(), "");
  assert.equal(reads, 1);
});
test("PS-17-07 stale catalog revisions and same-shape file changes require another authorized preview", async (t) => {
  const h = harness(t);
  let reads = 0;
  await h.load(file(row()), (b) =>
    ++reads === 1 ? b : new TextEncoder().encode(file(row("xb"))),
  );
  h.agree();
  await h.check();
  assert.equal(h.output(), "");
  assert.match(h.status(), /changed|preview/i);
  await h.load(file(row("stable")));
  h.agree();
  h.data.catalogHealth.completed = anchor;
  await h.check();
  assert.equal(h.output(), "");
  assert.match(h.status(), /changed|preview/i);
});
test("PS-17-07 contradictory SKU and ID flag other rows for either targeted variant on the same address", async (t) => {
  const h = harness(t);
  await h.load(
    file(
      row("first"),
      row("FIRST", "2", "PrivateSky", proof.replace("yes", "no")),
      row("first", "2", "PrivateAmber"),
    ),
  );
  h.agree();
  await h.check();
  assert.match(h.output(), /3 excluded/);
  assert.match(h.output(), /Duplicate.*Lines 2, 3, 4/);
});
