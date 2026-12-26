import test from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
const page = readFileSync(
  new URL("./migration-admin.html", import.meta.url),
  "utf8",
);
const now = Date.parse("2098-05-09T00:00Z");
const fixture =
  "email,variant_id,restock_opt_in,restock_opt_in_at,restock_source,restock_status,note\nqa@example.test,220753098765433211,no,2098-05-01T00:00Z,restock_form,pending,秘密";
function setup(t, extra = {}) {
  const w = new JSDOM("<main></main>" + page, {
    runScripts: "dangerously",
    url: "https://dashboard.example.test",
    pretendToBeVisual: true,
  }).window;
  w.TextDecoder = TextDecoder;
  Object.defineProperty(w, "crypto", { value: webcrypto });
  let stamp = now;
  w.psEvidenceTime = () => stamp;
  const events = [],
    selectors = [],
    doc = w.document;
  w.fetch =
    w.XMLHttpRequest =
    w.open =
    w.navigator.sendBeacon =
    w.console.error =
    w.console.log =
    w.console.warn =
      (...args) => events.push(args);
  const q = (s) => doc.querySelector(s);
  const button = (s) =>
    [...doc.querySelectorAll("button")].find((x) => x.textContent === s);
  const data = {
    shop: "qa.myshopify.com",
    preferences: {},
    canManagePlan: true,
    canViewAlerts: true,
    themeEditorAccess: "owner",
    mail: true,
    items: [],
    catalogHealth: {
      state: "ready",
      attempted: now - 200,
      completed: now - 10,
    },
    ...extra,
  };
  w.renderMigration(q("main"), data);
  const pane = q(".ps-migration"),
    zone = q(".ps-file-zone");
  if (pane) pane.open = true;
  const source = q('[aria-label="CSV source"]');
  const mode = (v) => {
    source.value = v;
    source.dispatchEvent(new w.Event("change"));
  };
  const picker = () => q("input[type=file]");
  const note = () => q("[role=status]").textContent;
  const output = () => q('[aria-label="CSV check results"]').textContent;
  const reads = [];
  const make = (
    text = fixture,
    name = "EXFIL@example.test.csv",
    type = "text/csv",
    promise = null,
  ) => {
    const bytes = new TextEncoder().encode(text);
    const f = new w.File([bytes], name, { type });
    f.arrayBuffer = async () => {
      reads.push("read");
      return promise || bytes;
    };
    return f;
  };
  const choose = () =>
    button(
      source.value === "klaviyo"
        ? "Choose CSV to preview"
        : "Choose CSV to check",
    ).click();
  w.HTMLInputElement.prototype.click = function () {
    if (this.type !== "file") return w.HTMLElement.prototype.click.call(this);
    selectors.push({ node: this, connected: this.isConnected });
  };
  const fill = (node, files, event = "change") => {
    let value = files[0]?.name || "";
    Object.defineProperty(node, "files", {
      configurable: true,
      get: () => (value ? files : []),
    });
    Object.defineProperty(node, "value", {
      configurable: true,
      get: () => value,
      set: (v) => (value = v),
    });
    return node["on" + event]?.(new w.Event(event));
  };
  const transfer = (file = make()) => ({
    types: ["Files"],
    files: [file],
    items: [
      {
        kind: "file",
        type: file.type,
        getAsFile: () => file,
        webkitGetAsEntry: () => ({ isDirectory: false, isFile: true }),
      },
    ],
    getData() {
      throw Error("Do not read text");
    },
    dropEffect: "none",
  });
  const drop = async (dt = transfer(), trusted = true) => {
    let prevented = false;
    await zone.ondrop({
      isTrusted: trusted,
      target: zone,
      dataTransfer: dt,
      preventDefault() {
        prevented = true;
      },
      stopPropagation() {},
    });
    assert.ok(prevented);
  };
  t.after(() => {
    assert.equal(events.length, 0);
    assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
    assert.doesNotMatch(
      q("main").innerHTML,
      /EXFIL|@|example\.test|秘密|220753098765433211/,
    );
    w.close();
  });
  return {
    w,
    q,
    pane,
    zone,
    button,
    mode,
    picker,
    note,
    output,
    data,
    selectors,
    reads,
    make,
    choose,
    fill,
    transfer,
    drop,
    advance: (ms) => (stamp += ms),
  };
}
test("PS-17-07 picker is connected for the native chooser, removed and cleared synchronously on input or change", async (t) => {
  const h = setup(t);
  assert.equal(h.picker(), null);
  for (const name of ["input", "change"]) {
    h.choose();
    const node = h.picker();
    assert.equal(h.selectors.at(-1).connected, true);
    assert.equal(h.selectors.at(-1).node, node);
    assert.equal(node.hidden, true);
    assert.equal(node.multiple, false);
    assert.equal(node.form, null);
    assert.match(node.getAttribute("aria-label"), /CSV/i);
    assert.equal(node.accept, ".csv,text/csv");
    const read = h.fill(node, [h.make()], name);
    assert.equal(node.value, "");
    assert.equal(node.files.length, 0);
    assert.equal(h.picker(), null);
    await read;
    assert.match(h.output(), /1 excluded/);
    await h.fill(node, [h.make()]);
    assert.equal(node.value, "");
  }
  assert.equal(h.reads.length, 2);
});
test("PS-17-07 cancellation, expiry, closing, tab hiding, access loss and supersession revoke connected picker callbacks", async (t) => {
  for (const action of [
    "cancel",
    "clear",
    "expiry",
    "revoke",
    "remove",
    "collapse",
    "hidden",
    "supersede",
    "switch",
  ]) {
    const h = setup(t);
    h.choose();
    const picker = h.picker();
    assert.ok(picker);
    if (action === "cancel") picker.dispatchEvent(new h.w.Event("cancel"));
    if (action === "clear") h.button("Clear results").click();
    if (action === "expiry") h.advance(300001);
    if (action === "revoke") h.data.canViewAlerts = false;
    if (action === "remove") h.pane.remove();
    if (action === "collapse") {
      h.pane.open = false;
      h.pane.ontoggle();
    }
    if (action === "hidden") {
      Object.defineProperty(h.w.document, "hidden", { value: true });
      h.w.document.dispatchEvent(new h.w.Event("visibilitychange"));
    }
    if (action === "supersede") h.choose();
    if (action === "switch") h.mode("klaviyo");
    await h.fill(picker, [h.make()]);
    assert.equal(picker.value, "");
    assert.ok(!picker.isConnected);
    assert.equal(h.reads.length, 0, action);
    if (action === "supersede") {
      const fresh = h.picker();
      assert.ok(fresh);
      await h.fill(fresh, [h.make()]);
      assert.equal(h.reads.length, 1);
    }
  }
});
test("PS-17-07 picker rejects multiple files, directories, markup and failed launches without exposing provider errors", async (t) => {
  const h = setup(t);
  const folder = h.make();
  Object.defineProperty(folder, "webkitRelativePath", {
    value: "folder/file.csv",
  });
  for (const files of [
    [h.make(), h.make()],
    [folder],
    [h.make(fixture, "private.csv", "text/html")],
  ]) {
    h.choose();
    await h.fill(h.picker(), files);
    assert.equal(h.reads.length, 0);
    assert.equal(h.output(), "");
    assert.ok(h.note());
  }
  h.w.HTMLInputElement.prototype.click = () => {
    throw Error("EXFIL@example.test");
  };
  h.choose();
  assert.equal(h.picker(), null);
  assert.match(h.note(), /picker|choose/i);
});
test("PS-17-07 a trusted single-file drop uses the same standard and Klaviyo review paths and never auto-approves", async (t) => {
  const h = setup(t);
  assert.ok(h.zone);
  h.choose();
  const old = h.picker();
  await h.drop();
  assert.match(h.output(), /1 excluded/);
  assert.ok(!old.isConnected);
  assert.equal(h.q(".ps-corrections input[type=checkbox]").checked, false);
  h.mode("klaviyo");
  await h.drop();
  assert.equal(h.output(), "");
  assert.ok(h.button("Check mapped rows"));
  assert.equal(h.q("input[type=checkbox]").checked, false);
  h.q("input[type=checkbox]").click();
  await h.button("Check mapped rows").onclick();
  assert.match(h.output(), /1 excluded/);
  assert.equal(h.reads.length, 3);
});
test("PS-17-07 untrusted, mixed, remote and directory drop payloads are rejected before any file read", async (t) => {
  const h = setup(t);
  assert.ok(h.zone);
  for (const change of [
    (d) => d.types.push("text/html"),
    (d) => (d.types = ["text/uri-list"]),
    (d) => (d.types = ["text/plain"]),
    (d) => d.files.push(h.make()),
    (d) => d.items.push({ kind: "string" }),
    (d) => (d.items[0].kind = "string"),
    (d) => (d.items[0].webkitGetAsEntry = () => ({ isDirectory: true })),
    (d) => delete d.items[0].webkitGetAsEntry,
    (d) => (d.items[0].webkitGetAsEntry = () => null),
    (d) => (d.items[0].getAsFile = () => null),
    (d) =>
      (d.items[0].getAsFile = () => {
        throw Error("EXFIL");
      }),
    (d) => (d.items[0].type = "text/html"),
  ]) {
    const d = h.transfer();
    change(d);
    await h.drop(d);
    assert.equal(h.reads.length, 0, String(change));
    assert.ok(h.note());
  }
  for (const [name, type] of [
    ["x.csv", "text/uri-list"],
    ["x.csv", "text/html"],
    ["x.csv", "text/plain"],
    ["x.csv", "application/json"],
    ["x.html", "text/csv"],
    ["x.url", "text/csv"],
  ])
    await h.drop(h.transfer(h.make(fixture, name, type)));
  await h.drop(h.transfer(), false);
  await h.drop(null);
  assert.equal(h.reads.length, 0);
  assert.equal(h.output(), "");
  for (const raw of [
    "<html><body>EXFIL,EXFIL</body></html>\nEXFIL",
    "https://example.test/EXFIL,download\nx",
    "EXFIL text\nmore text",
  ]) {
    await h.drop(h.transfer(h.make(raw)));
    assert.equal(h.output(), "");
    assert.match(h.note(), /csv/i);
  }
});
test("PS-17-07 access changes and resets discard slow dropped files and reject drops for closed or detached panes", async (t) => {
  for (const mode of ["clear", "close", "source", "role", "pagehide"]) {
    const h = setup(t);
    const wait = Promise.withResolvers();
    const response = h.drop(
      h.transfer(h.make(fixture, "real.csv", "text/csv", wait.promise)),
    );
    assert.equal(h.reads.length, 1);
    if (mode === "clear") h.button("Clear results").click();
    if (mode === "close") {
      h.pane.open = false;
      h.pane.ontoggle();
    }
    if (mode === "source") h.mode("klaviyo");
    if (mode === "role") h.data.canManagePlan = false;
    if (mode === "pagehide") h.w.dispatchEvent(new h.w.Event("pagehide"));
    wait.resolve(new TextEncoder().encode(fixture));
    await response;
    assert.equal(h.output(), "");
    h.pane.remove();
    await h.drop();
    assert.equal(h.reads.length, 1);
  }
  assert.equal(setup(t, { canManagePlan: false }).zone, null);
});

test("PS-17-07 a cancelled or expired native picker leaves no sensitive field, timer or selection behind", async (t) => {
  const h = setup(t);
  const original = h.w.setTimeout;
  let expire;
  h.w.setTimeout = (fn, ms, ...args) =>
    ms === 300000 ? (expire = fn) : original(fn, ms, ...args);
  h.choose();
  const input = h.picker();
  assert.ok(input);
  expire();
  assert.equal(h.picker(), null);
  assert.match(h.note(), /expired/i);
  assert.equal(h.button("Clear results").disabled, true);
  await h.fill(input, [h.make()]);
  assert.equal(h.reads.length, 0);
  h.choose();
  const second = h.picker();
  await h.fill(second, []);
  assert.match(h.note(), /cancel/i);
  assert.equal(h.picker(), null);
  Object.defineProperty(h.w.navigator, "userActivation", {
    value: { isActive: false },
  });
  h.choose();
  assert.equal(h.picker(), null);
  assert.match(h.note(), /activate|choose/i);
});
test("PS-17-07 a valid drop still observes the byte limit, malformed UTF-8 rule and pending read lock", async (t) => {
  const h = setup(t);
  await h.drop(h.transfer(h.make("a".repeat(1024 * 1024 + 1))));
  assert.match(h.note(), /1 MiB/);
  assert.equal(h.reads.length, 0);
  await h.drop(
    h.transfer(
      h.make(
        fixture,
        "private.csv",
        "text/csv",
        Promise.resolve(Uint8Array.of(255)),
      ),
    ),
  );
  assert.match(h.note(), /UTF-8/);
  assert.equal(h.output(), "");
  const pending = Promise.withResolvers();
  const work = h.drop(
    h.transfer(h.make(fixture, "private.csv", "text/csv", pending.promise)),
  );
  await h.drop();
  h.choose();
  assert.equal(h.picker(), null);
  assert.equal(h.reads.length, 2);
  pending.resolve(new TextEncoder().encode(fixture));
  await work;
  assert.match(h.output(), /1 excluded/);
});
