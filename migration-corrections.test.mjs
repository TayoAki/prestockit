import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import { webcrypto } from "node:crypto";
const html = readFileSync(
  new URL("./migration-admin.html", import.meta.url),
  "utf8",
);
const now = Date.parse("2098-02-28T15:30:00Z");
const id = "90071992547409953682";
const header =
  "email,variant_id,restock_opt_in,restock_opt_in_at,restock_source,restock_status,unsubscribed,note";
const row = (key, patch = {}) =>
  [
    key + "@example.test",
    id,
    "yes",
    "2098-01-30T01:30Z",
    "product_page",
    "pending",
    "no",
    "私の個人情報",
  ]
    .map((v, k) => patch[k] ?? v)
    .join(",");
const fixture = [
  header,
  row("alice", { 7: '"élève\nمرحبا"' }),
  row("safe"),
  row("ALICE", { 2: "no", 6: "yes", 7: "＝私人" }),
  "",
  row("ö", {
    0: "private@example.invalid.3",
    1: "EXFIL",
    3: "yesterday",
    4: "sales",
    5: "notified",
    7: "\u200b＠cmd",
  }),
  row("expire", { 3: "2097-08-16T01:30Z" }),
].join("\r\n");
const noSecrets =
  /[@＝＠]|EXFIL|私の個人情報|élève|مرحبا|90071992547409953682|2098-01|example\.test|qa\.myshopify|private-token|private-variant/i;
function mount(t, extra = {}) {
  const w = new JSDOM("<main></main>" + html, {
    url: "https://local.example.test",
    runScripts: "dangerously",
    pretendToBeVisual: true,
  }).window;
  const doc = w.document,
    q = (s) => doc.querySelector(s),
    button = (name) =>
      [...doc.querySelectorAll("button")].find((x) => x.textContent === name);
  const data = {
    shop: "qa.myshopify.com",
    preferences: {},
    canManagePlan: true,
    canViewAlerts: true,
    themeEditorAccess: "owner",
    mail: true,
    items: [
      {
        id,
        title: "private-variant",
        sku: "private-token",
        stock: 0,
        url: "https://qa.example.test/product",
        waitlistEnabled: true,
        planonly: 0,
        pending: 0,
        plan: null,
        has_group: 0,
      },
    ],
    catalogHealth: {
      state: "ready",
      attempted: now - 2000,
      completed: now - 1000,
    },
    ...extra,
  };
  w.TextDecoder = TextDecoder;
  Object.defineProperty(w, "crypto", { value: webcrypto });
  const traffic = [],
    files = [],
    revoked = [],
    delays = [];
  w.fetch =
    w.open =
    w.XMLHttpRequest =
    w.navigator.sendBeacon =
    w.console.log =
    w.console.warn =
    w.console.error =
      (...a) => traffic.push(a);
  w.URL.createObjectURL = (blob) => {
    files.push({ blob });
    return "blob:csv" + files.length;
  };
  w.URL.revokeObjectURL = (value) => revoked.push(value);
  w.HTMLAnchorElement.prototype.click = function () {
    files.at(-1).filename = this.download;
  };
  const timeout = w.setTimeout.bind(w);
  w.setTimeout = (f, ms, ...args) =>
    ms === 1000 ? delays.push(f) : timeout(f, ms, ...args);
  const settle = () => new Promise((res) => timeout(res, 5));
  let time = now,
    picker;
  w.psEvidenceTime = () => time;
  w.HTMLInputElement.prototype.click = function () {
    if (this.type === "file") picker = this;
    else w.HTMLElement.prototype.click.call(this);
  };
  w.renderMigration(q("main"), data);
  const pane = q(".ps-migration");
  if (pane) pane.open = true;
  const set = (el, value) => {
    el.value = value;
    assert.equal(el.value, value);
    el.dispatchEvent(new w.Event("change", { bubbles: true }));
  };
  const source = q('[aria-label="CSV source"]');
  const load = async (text = fixture) => {
    button(
      source.value === "standard"
        ? "Choose CSV to check"
        : "Choose CSV to preview",
    ).click();
    const bytes = new TextEncoder().encode(text);
    const f = {
      name: "private-token@example.test.csv",
      size: bytes.length,
      type: "text/csv",
      arrayBuffer: async () => bytes,
    };
    Object.defineProperty(picker, "files", { value: [f] });
    await picker.onchange();
  };
  const panel = () => q(".ps-corrections");
  const open = async () => {
    assert.ok(panel());
    panel().open = true;
    await settle();
  };
  const approve = () => panel().querySelector("input[type=checkbox]").click();
  const download = () => button("Download corrections CSV");
  const read = () =>
    new Promise((resolve, reject) => {
      const reader = new w.FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsText(files.at(-1).blob);
    });
  t.after(() => {
    delays.forEach((run) => run());
    assert.deepEqual(
      revoked,
      files.map((_, i) => "blob:csv" + (i + 1)),
    );
    assert.equal(q("a"), null);
    assert.deepEqual(traffic, []);
    assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
    assert.doesNotMatch(q("main").innerHTML, noSecrets);
    w.close();
  });
  return {
    w,
    q,
    data,
    button,
    pane,
    source,
    set,
    load,
    panel,
    open,
    approve,
    download,
    read,
    files,
    settle,
    advance: (n) => (time += n),
  };
}
test("PS-17-07 corrections combine every issue by physical source line, using only safe instructions across languages", async (t) => {
  const h = mount(t);
  await h.load();
  await h.open();
  assert.match(h.panel().textContent, /4 excluded lines/i);
  assert.match(h.panel().textContent, /Line 5.*withdrawal.*duplicate/i);
  assert.doesNotMatch(h.panel().innerHTML, noSecrets);
  assert.equal(h.download().disabled, true);
  h.approve();
  h.download().click();
  assert.equal(h.files.length, 1);
  assert.equal(h.files[0].filename, "prestockit-waitlist-corrections.csv");
  const csv = await h.read();
  assert.doesNotMatch(csv, noSecrets);
  const lines = csv.trimEnd().split("\r\n");
  assert.equal(lines.shift(), "source_line,next_steps");
  assert.deepEqual(
    lines.map((row) => row.split(",")[0]),
    ["2", "5", "7", "8"],
  );
  assert.match(lines[0], /duplicate/i);
  assert.match(lines[1], /withdrawal.*duplicate/i);
  assert.match(lines[1], /opt.in/i);
  assert.match(lines[2], /timestamp/i);
  assert.match(lines[3], /new request/i);
  for (const line of lines) assert.match(line, /^\d+,"[a-zA-Z][^"\n\r]*"$/);
  assert.equal(h.download().disabled, true);
});
test("PS-17-07 issue filters preserve overlapping reasons and require a fresh private download confirmation", async (t) => {
  const h = mount(t);
  await h.load();
  await h.open();
  h.approve();
  h.set(h.q('[aria-label="Filter corrections"]'), "duplicate");
  assert.equal(h.download().disabled, true);
  h.approve();
  h.download().click();
  const csv = await h.read();
  assert.equal(csv.split("\r\n").length, 4);
  assert.match(csv, /5,".*withdrawal/i);
  assert.doesNotMatch(csv, /\r\n7,|\r\n8,/);
});
test("PS-17-07 the correction list works after Klaviyo review and excludes complete, malformed and stale source checks", async (t) => {
  const h = mount(t);
  await h.load(header + "\n" + row("ok"));
  assert.equal(h.panel(), null);
  await h.load(header + '\n"EXFIL');
  assert.equal(h.panel(), null);
  h.set(h.source, "klaviyo");
  await h.load();
  assert.equal(h.panel(), null);
  h.q("input[type=checkbox]").click();
  await h.button("Check mapped rows").onclick();
  await h.open();
  h.approve();
  h.download().click();
  assert.doesNotMatch(await h.read(), noSecrets);
  h.set(h.source, "standard");
  h.data.catalogHealth.state = "failed";
  await h.load();
  assert.equal(h.panel(), null);
});
test("PS-17-07 all 5000 excluded lines remain reviewable without creating an oversized DOM or partial file", async (t) => {
  const h = mount(t);
  const many = [
    header,
    ...Array.from({ length: 5000 }, (_, i) => row("contact" + i, { 2: "no" })),
  ].join("\n");
  await h.load(many);
  await h.open();
  assert.equal(h.panel().querySelectorAll("li").length, 25);
  h.button("Next corrections").click();
  assert.equal(h.panel().querySelector("li strong").textContent, "Line 27");
  h.button("Previous corrections").click();
  assert.equal(h.panel().querySelector("li strong").textContent, "Line 2");
  h.approve();
  h.download().click();
  const csv = await h.read();
  assert.equal(csv.split("\r\n").length, 5002);
  assert.doesNotMatch(csv, noSecrets);
  assert.match(csv, /\r\n5001,/);
  await h.load(many + "\n" + row("extra"));
  assert.equal(h.panel(), null);
  assert.match(h.q("[role=status]").textContent, /5,000/);
});
test("PS-17-07 revoked, expired, superseded, hidden or detached correction controls cannot write a file", async (t) => {
  for (const flags of [
    { canManagePlan: false },
    { canViewAlerts: false },
    { preferences: null },
    { themeEditorAccess: "staff" },
  ])
    assert.equal(mount(t, flags).pane, null);
  for (const act of [
    (h) => (h.data.canManagePlan = false),
    (h) => (h.data.preferences = null),
    (h) => (h.data.shop = "other.myshopify.com"),
    (h) => h.data.catalogHealth.completed++,
    (h) => (h.data.catalogHealth.state = "failed"),
    (h) => (h.data.items[0].stock = 4),
    (h) => h.advance(300000),
    (h) => h.pane.remove(),
    (h) => (h.pane.open = false),
    (h) => (h.panel().open = false),
    (h) => h.button("Clear results").click(),
    (h) => h.load(header + "\n" + row("ok")),
    (h) => h.set(h.source, "klaviyo"),
    (h) => h.w.dispatchEvent(new h.w.Event("pagehide")),
    (h) => {
      Object.defineProperty(h.w.document, "hidden", { value: true });
      h.w.document.dispatchEvent(new h.w.Event("visibilitychange"));
    },
  ]) {
    const h = mount(t);
    await h.load();
    await h.open();
    h.approve();
    const b = h.download();
    await act(h);
    b.click();
    assert.equal(h.files.length, 0, String(act));
  }
});
test("PS-17-07 failures release object URLs, clear approval and never echo browser errors", async (t) => {
  const h = mount(t);
  await h.load();
  await h.open();
  h.w.HTMLAnchorElement.prototype.click = () => {
    throw Error("EXFIL@example.test");
  };
  h.approve();
  h.download().click();
  assert.match(h.panel().textContent, /could not|retry/i);
  assert.equal(h.download().disabled, true);
});

test("PS-17-07 an expiring opt-in or a catalog crossing ten minutes clears correction access before the five-minute ceiling", async (t) => {
  for (const boundary of ["time", "sync"]) {
    const h = mount(t);
    const nearExpiry = new Date(now - 90 * 86400000 + 20000).toISOString();
    if (boundary === "sync") {
      h.data.catalogHealth.attempted = now - 590000;
      h.data.catalogHealth.completed = now - 580000;
    }
    await h.load(
      boundary === "time"
        ? header + "\n" + row("limit", { 2: "no", 3: nearExpiry })
        : fixture,
    );
    await h.open();
    h.approve();
    const old = h.download();
    h.advance(20000);
    old.click();
    assert.equal(h.files.length, 0);
    assert.equal(h.panel(), null);
    assert.match(h.q("[role=status]").textContent, /expired.*check the file/i);
  }
});
test("PS-17-07 changing the filter and closing the list invalidate approval even without a change event", async (t) => {
  const h = mount(t);
  await h.load();
  await h.open();
  h.approve();
  h.q('[aria-label="Filter corrections"]').value = "expired";
  h.download().click();
  assert.equal(h.files.length, 0);
  assert.equal(h.download().disabled, true);
  h.approve();
  h.panel().open = false;
  await h.settle();
  await h.open();
  assert.equal(h.download().disabled, true);
  h.approve();
  const old = h.download();
  h.pane.open = false;
  h.pane.open = true;
  await h.settle();
  old.click();
  assert.equal(h.panel(), null);
  assert.equal(h.files.length, 0);
});
test("PS-17-07 multilingual spreadsheet expressions yield fixed instructions even under a changed header", async (t) => {
  const h = mount(t);
  const formulas = [
    "＠hidden",
    "＝1+1",
    "＋2",
    "－4",
    "\uFEFF=CMD",
    "　\u200D-1",
    "−8",
    "\u202eunsafe",
  ];
  await h.load(
    [
      header.replace("note", "確認"),
      ...formulas.map((value, i) => row("c" + i, { 7: value })),
    ].join("\n"),
  );
  await h.open();
  h.approve();
  h.download().click();
  const csv = await h.read();
  assert.equal(csv.split("\r\n").length, formulas.length + 2);
  assert.doesNotMatch(
    csv,
    /確認|hidden|CMD|example\.test|[\u200D\uFEFF\u202E]/,
  );
  for (const line of csv.trimEnd().split("\r\n").slice(1))
    assert.match(line, /^\d+,"Use a plain-text editor/);
});
