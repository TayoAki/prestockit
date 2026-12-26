import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
const ui = (name) =>
  readFileSync(new URL("./" + name + ".html", import.meta.url), "utf8");
const sync = Date.parse("2098-02-28T13:45:53.123Z");
const huge = "90071992547409990007";
const proof = "12abcdef".repeat(8);
const grant = () => ({ catalogExport: true, proof });
const item = (id, patch = {}) => ({
  id: String(id),
  sku: "SKU-" + id,
  title: "Linen " + id,
  url: "https://private-shop.example.test/item",
  product_gid: "gid://shopify/Product/" + id,
  stock: 0,
  policy: "DENY",
  owned: 0,
  variant_count: 1,
  pending: 0,
  planonly: 0,
  plan: null,
  groupid: null,
  has_group: 0,
  eta: null,
  ends: null,
  groupMismatch: false,
  price: "12.50",
  currency: "CAD",
  template: "private-template",
  lastPhase: null,
  ...patch,
});
async function mount(
  t,
  items = [item(1)],
  extra = {},
  full = false,
  reply = grant,
) {
  let now = sync + 1000;
  const data = {
    items,
    shop: "qa.myshopify.com",
    serverNow: now,
    campaignTools: true,
    catalogExportProof: proof,
    canEdit: true,
    canManagePlan: true,
    canViewAlerts: true,
    themeEditorAccess: "owner",
    billing: { mode: "Free", allowed: true },
    stats: {},
    operations: { needsReview: [] },
    catalogHealth: { state: "ready", attempted: sync - 500, completed: sync },
    ...extra,
  };
  const html = full
    ? ui("admin").replace(
        "<!-- OPERATIONS -->",
        () => ui("campaign-admin") + ui("targeting-admin"),
      )
    : '<main id="progress"></main>' + ui("campaign-admin");
  const w = new JSDOM(html, {
    runScripts: "outside-only",
    pretendToBeVisual: true,
    url: "https://app.example.test",
  }).window;
  const calls = [],
    checks = [],
    files = [],
    urls = [],
    delayed = [];
  let tokens = 0;
  w.shopify = { idToken: async () => "qa" + ++tokens };
  const request = (body) => {
    if (body.action !== "catalogExport") {
      calls.push(body);
      return;
    }
    checks.push(JSON.parse(JSON.stringify(body)));
    return reply();
  };
  w.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === "catalogExport") {
      assert.equal(url, "/admin");
      assert.equal(init.headers.Authorization, "Bearer qa" + tokens);
      const response = await request(body);
      return response instanceof Response ? response : Response.json(response);
    }
    calls.push(body);
    return Response.json(data);
  };
  w.psEvidenceTime = () => now;
  w.URL.createObjectURL = (blob) => {
    files.push({ blob });
    return "blob:qa" + files.length;
  };
  w.URL.revokeObjectURL = (u) => urls.push(u);
  w.HTMLAnchorElement.prototype.click = function () {
    files.at(-1).name = this.download;
  };
  const q = (s) => w.document.querySelector(s);
  for (const s of w.document.querySelectorAll("script:not([src])"))
    await w.eval(s.textContent);
  if (!full)
    w.renderBatch(q("#progress"), data, request, () =>
      calls.push({ refresh: true }),
    );
  const original = w.setTimeout.bind(w);
  w.setTimeout = (fn, ms, ...args) =>
    ms === 1000 ? delayed.push(fn) : original(fn, ms, ...args);
  const tick = () => new Promise((resolve) => original(resolve, 5));
  const pane = q(".ps-catalog-csv");
  if (pane) {
    pane.open = true;
    await tick();
  }
  const button = (text) =>
    [...pane.querySelectorAll("button")].find((x) => x.textContent === text);
  const preview = () => button("Review catalog export").click();
  const download = () => button("Download catalog CSV");
  const confirm = () => pane.querySelector('input[type="checkbox"]').click();
  const status = () => pane.querySelector("[role=status]").textContent;
  const change = (name, value) => {
    const f = pane.querySelector('[aria-label="' + name + '"]');
    f.value = value;
    assert.equal(f.value, value);
    f.dispatchEvent(
      new w.Event(f.tagName === "SELECT" ? "change" : "input", {
        bubbles: true,
      }),
    );
  };
  const read = () =>
    new Promise((resolve, reject) => {
      const reader = new w.FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = reject;
      reader.readAsText(files.at(-1).blob);
    });
  t.after(() => {
    for (const run of delayed) run();
    assert.deepEqual(
      urls,
      files.map((_, i) => "blob:qa" + (i + 1)),
    );
    assert.equal(q("a[download]"), null);
    assert.deepEqual(calls, full ? [{ action: "load" }] : []);
    for (const command of checks)
      assert.deepEqual(command, { action: "catalogExport", proof });
    assert.ok(!w.document.body.innerHTML.includes(proof));
    assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
    w.close();
  });
  return {
    checks,
    tokens: () => tokens,
    data,
    w,
    q,
    pane,
    preview,
    files,
    confirm,
    download,
    button,
    read,
    status,
    change,
    tick,
    clock: (v) => (now = v),
  };
}
test("PS-03-18 all synced pages export only owner-reviewed, allowlisted catalog fields with exact text IDs", async (t) => {
  const items = Array.from({ length: 1000 }, (_, i) => item(i + 1));
  items.push(
    item(huge, {
      sku: '001,"شاي"',
      title: 'Café, "红茶" 🫖',
      price: "90071992547409.757",
      currency: "KWD",
      stock: null,
      email: "buyer@example.test",
      secret: "private-token",
      options: [{ name: "private-option", value: "private-variant" }],
      plan: "private-plan",
      draft: {
        name: "private-draft",
        date: "2099-01-01",
        revision: 1,
        saved: sync,
      },
    }),
  );
  items.push(
    item("1002", { url: null, plan: "private-archive", title: "old-catalog" }),
  );
  const h = await mount(t, items);
  assert.ok(h.pane);
  h.preview();
  assert.equal(h.files.length, 0);
  assert.match(h.pane.textContent, /1001 variants/);
  assert.match(h.pane.textContent, /1001 products/);
  assert.match(h.pane.textContent, /2098-02-28 13:45/);
  assert.equal(h.download().disabled, true);
  h.confirm();
  const old = h.download();
  old.click();
  old.click();
  assert.equal(h.files.length, 0);
  assert.equal(h.checks.length, 1);
  await h.tick();
  assert.equal(h.files.length, 1);
  assert.match(h.files[0].name, /^prestockit-catalog-20980228T134553Z\.csv$/);
  assert.equal(h.files[0].blob.type, "text/csv;charset=utf-8");
  const csv = await h.read();
  assert.equal(csv.split("\r\n").length, 1003);
  assert.equal(
    csv.split("\r\n")[0],
    "synced_at_utc,product_gid,variant_gid,display_name,sku,price,shop_currency,online_quantity",
  );
  assert.ok(
    csv.endsWith(
      '"2098-02-28T13:45:53.123Z","gid://shopify/Product/' +
        huge +
        '","gid://shopify/ProductVariant/' +
        huge +
        '","Café, ""红茶"" 🫖","001,""شاي""","90071992547409.757","KWD",""\r\n',
    ),
  );
  assert.doesNotMatch(
    csv,
    /private|old-catalog|buyer|myshopify|example\.test|stock-options|2099|@/i,
  );
  assert.equal(h.q("a[download]"), null);
});
test("PS-03-18 assembled owner dashboard exports synced variants even with no drafts, staff and unverified billing get no controls", async (t) => {
  for (const patch of [
    { campaignTools: false },
    { canEdit: false },
    { themeEditorAccess: "unverified" },
    { canManagePlan: false },
    { canViewAlerts: false },
    { billing: { allowed: false } },
    { billing: { allowed: true, ending: true } },
    { shop: "qa.invalid" },
  ]) {
    assert.equal((await mount(t, [item(1)], patch)).pane, null);
  }
  const h = await mount(t, [item(1)], {}, true);
  assert.equal(h.q(".ps-saved"), null);
  assert.ok(h.pane);
  h.preview();
  h.confirm();
  h.download().click();
  await h.tick();
  assert.equal(h.tokens(), 2);
  assert.equal(h.checks.length, 1);
  assert.equal(h.files.length, 1);
});
test("PS-03-18 independent export scope, normalized matching and exact SKU or ID filters require new approval", async (t) => {
  const h = await mount(t, [
    item(1, { sku: "001", title: "Café 香", stock: 3 }),
    item(2, {
      sku: "001-X",
      title: "香 déco",
      product_gid: "gid://shopify/Product/1",
      stock: -1,
    }),
    item(3, { stock: null }),
    item(huge),
  ]);
  h.preview();
  assert.match(h.pane.textContent, /3 products/);
  h.confirm();
  const stale = h.download();
  h.change("Export stock", "sold");
  stale.click();
  assert.equal(h.files.length, 0);
  for (const [stock, field, text, ids] of [
    ["sold", "text", "", [2, huge]],
    ["unknown", "text", "", [3]],
    ["stock", "text", "", [1]],
    ["all", "text", "CAFE\u0301 香", [1]],
    ["all", "sku", "001", [1]],
    ["all", "product", "1", [1, 2]],
    ["all", "variant", "gid://shopify/ProductVariant/" + huge, [huge]],
  ]) {
    h.change("Export stock", stock);
    h.change("Export match", field);
    h.change("Search export", text);
    h.preview();
    h.confirm();
    h.download().click();
    await h.tick();
    const csv = await h.read();
    assert.deepEqual(
      [...csv.matchAll(/ProductVariant\/(\d+)"/g)].map((x) => x[1]),
      ids.map(String),
    );
  }
  h.change("Search export", "absent");
  h.preview();
  assert.equal(h.download(), undefined);
  assert.match(h.status(), /no matching|enter.*ID/i);
  h.button("Reset export filters").click();
  assert.equal(h.pane.querySelector("[type=search]").value, "");
});
test("PS-03-18 ambiguous IDs, unsafe or private values, malformed price and duplicate rows abort the entire review", async (t) => {
  const items = [item(1), item(2)];
  const h = await mount(t, items);
  for (const patch of [
    { title: "=SUM(1,2)" },
    { sku: "　＋1" },
    { sku: "\u200b－1" },
    { title: "\uFEFF＠cmd" },
    { sku: "\tSKU" },
    { title: "x\r\n=CMD" },
    { title: "red\u202eline" },
    { sku: "＝HYPERLINK" },
    { sku: "\u0001Hello" },
    { title: "buyer@example.test" },
    { title: "https://private-shop.example.test/token" },
    { sku: "shpat_example" },
    { sku: "Bearer secret" },
    { id: 2 },
    { id: "1" },
    { id: "2/3" },
    { product_gid: "gid://shopify/Customer/2" },
    { price: 15 },
    { price: "1e8" },
    { currency: "=CAD" },
    { stock: "5" },
  ]) {
    items[1] = item(2, patch);
    h.preview();
    assert.equal(h.download(), undefined, JSON.stringify(patch));
    assert.ok(h.status());
    assert.equal(h.files.length, 0);
  }
  items[1] = item(2, { title: "=CMD" });
  h.change("Export match", "variant");
  h.change("Search export", "1");
  h.preview();
  h.confirm();
  h.download().click();
  await h.tick();
  assert.equal(h.files.length, 1);
});
test("PS-03-18 unavailable sync, expired evidence, another owner scope or changed row cannot download", async (t) => {
  const h = await mount(t);
  const current = h.data.catalogHealth;
  for (const patch of [
    { state: "failed" },
    { attempted: null },
    { attempted: sync + 1 },
    { completed: sync + 1001 },
    { completed: sync - 600001, attempted: sync - 600002 },
  ]) {
    h.data.catalogHealth = { ...current, ...patch };
    h.preview();
    assert.equal(h.download(), undefined);
    assert.equal(h.files.length, 0);
  }
  for (const change of [
    (h) => (h.data.shop = "other.myshopify.com"),
    (h) => (h.data.canEdit = false),
    (h) => (h.data.canViewAlerts = false),
    (h) => (h.data.themeEditorAccess = "staff"),
    (h) => h.data.catalogHealth.completed++,
    (h) => (h.data.items[0].price = "20.00"),
    (h) => h.data.items[0].stock++,
    (h) => (h.data.items[0].url = null),
    (h) => h.data.items.push(item(2)),
    (h) => h.clock(sync + 600000),
    (h) => (h.pane.open = false),
    (h) => h.pane.remove(),
    (h) => (h.pane.querySelector("[type=search]").value = "not matching"),
  ]) {
    const s = await mount(t);
    s.preview();
    s.confirm();
    const file = s.download();
    change(s);
    file.click();
    await s.tick();
    assert.equal(s.checks.length, 0);
    assert.equal(s.files.length, 0);
  }
});
test("PS-03-18 closing the disclosure or leaving the page cancels reviewed scope and clears input", async (t) => {
  const h = await mount(t);
  h.change("Search export", "Linen");
  h.preview();
  h.confirm();
  const first = h.download();
  h.pane.open = false;
  await h.tick();
  h.pane.open = true;
  await h.tick();
  first.click();
  assert.equal(h.files.length, 0);
  assert.equal(h.pane.querySelector("[type=search]").value, "");
  h.preview();
  h.confirm();
  const second = h.download();
  h.w.dispatchEvent(new h.w.Event("pagehide"));
  second.click();
  assert.equal(h.files.length, 0);
  assert.equal(h.download(), undefined);
});
test("PS-03-18 failed browser downloads clean up object URLs without claiming success or revealing error details", async (t) => {
  const h = await mount(t);
  h.w.HTMLAnchorElement.prototype.click = () => {
    throw Error("private failure");
  };
  h.preview();
  h.confirm();
  h.download().click();
  await h.tick();
  assert.match(h.status(), /could not|couldn’t/i);
  assert.doesNotMatch(h.status(), /requested|private/i);
});
test("PS-03-18 the export byte limit refuses a large UTF-8 result without truncating, filtered results can still be reviewed", async (t) => {
  const title = "茶".repeat(990),
    sku = "春".repeat(990);
  const h = await mount(
    t,
    Array.from({ length: 2900 }, (_, i) => item(i + 1, { title, sku })),
  );
  h.preview();
  assert.equal(h.download(), undefined);
  assert.match(h.status(), /16 MiB/);
  assert.equal(h.files.length, 0);
  h.change("Export match", "variant");
  h.change("Search export", "256");
  h.preview();
  assert.match(h.pane.textContent, /#256/);
  h.confirm();
  h.download().click();
  await h.tick();
  const csv = await h.read();
  assert.ok(csv.includes(title));
  assert.ok(csv.includes(sku));
});

test("PS-03-18 missing, stale or malformed catalog proof gives owners sync guidance without an enabled download", async (t) => {
  for (const patch of [
    { catalogExportProof: undefined },
    { catalogExportProof: "" },
    { catalogExportProof: proof.toUpperCase() },
    { catalogExportProof: proof + "a" },
    { catalogExportProof: [proof] },
    {
      catalogHealth: {
        state: "ready",
        attempted: sync - 600100,
        completed: sync - 600000,
      },
    },
  ]) {
    const h = await mount(t, [item(1)], patch);
    assert.ok(h.pane);
    assert.match(h.pane.textContent, /sync products|reload/i);
    assert.notEqual(h.button("Review catalog export")?.disabled, false);
    assert.equal(h.download(), undefined);
    assert.equal(h.checks.length, 0);
  }
});
test("PS-03-18 authorization strictly requires an explicit matching server receipt, no retries or raw error display", async (t) => {
  for (const answer of [
    undefined,
    null,
    {},
    false,
    { catalogExport: false, proof },
    { catalogExport: 1, proof },
    { catalogExport: true },
    { catalogExport: true, proof: "f".repeat(64) },
    Error("private failure"),
  ]) {
    let allow = false;
    const h = await mount(t, [item(1)], {}, false, async () => {
      if (allow) return grant();
      if (answer instanceof Error) throw answer;
      return answer;
    });
    h.preview();
    h.confirm();
    assert.equal(h.checks.length, 0);
    await h.download().onclick();
    assert.equal(h.files.length, 0);
    assert.equal(h.checks.length, 1);
    assert.equal(h.download(), undefined);
    assert.match(h.status(), /review|sync/i);
    assert.doesNotMatch(h.status(), /private failure|download requested/i);
    allow = true;
    h.preview();
    assert.equal(h.download().disabled, true);
    h.confirm();
    await h.download().onclick();
    assert.equal(h.files.length, 1);
    assert.equal(h.checks.length, 2);
  }
});
test("PS-03-18 export checks reject every stale result after navigation, permission changes, expiry or edits while in flight", async (t) => {
  for (const change of [
    (h) => (h.data.canManagePlan = false),
    (h) => (h.data.billing.allowed = false),
    (h) => (h.data.shop = "other.myshopify.com"),
    (h) => (h.data.catalogExportProof = "f".repeat(64)),
    (h) => h.data.catalogHealth.completed++,
    (h) => h.clock(sync + 600001),
    (h) => (h.data.items[0].price = "2.00"),
    (h) => (h.data.items[0].sku = "STALE"),
    (h) => (h.pane.querySelector("input[type=search]").value = "changed"),
    (h) => (h.pane.querySelector("input[type=checkbox]").checked = false),
    (h) => (h.pane.open = false),
    (h) => (h.pane.hidden = true),
    (h) => h.pane.remove(),
    (h) => h.w.dispatchEvent(new h.w.Event("pagehide")),
    (h) => h.w.dispatchEvent(new h.w.Event("popstate")),
    (h) => h.w.dispatchEvent(new h.w.Event("hashchange")),
    (h) => {
      Object.defineProperty(h.w.document, "hidden", {
        value: true,
        configurable: true,
      });
      h.w.document.dispatchEvent(new h.w.Event("visibilitychange"));
      Object.defineProperty(h.w.document, "hidden", { value: false });
    },
  ]) {
    const deferred = Promise.withResolvers();
    const h = await mount(t, [item(1)], {}, false, () => deferred.promise);
    h.preview();
    h.confirm();
    const button = h.download();
    const work = button.onclick();
    button.click();
    assert.equal(button.disabled, true);
    assert.equal(h.checks.length, 1);
    assert.equal(h.files.length, 0);
    change(h);
    deferred.resolve(grant());
    await work;
    assert.equal(h.files.length, 0, String(change));
  }
});
test("PS-03-18 a superseded success or failure cannot discharge or erase a newer review", async (t) => {
  for (const reject of [false, true]) {
    const old = Promise.withResolvers(),
      next = Promise.withResolvers();
    let calls = 0;
    const h = await mount(t, [item(1), item(2)], {}, false, () =>
      ++calls === 1 ? old.promise : next.promise,
    );
    h.preview();
    h.confirm();
    const first = h.download().onclick();
    h.change("Search export", "Linen 2");
    h.preview();
    h.confirm();
    const button = h.download();
    const latest = button.onclick();
    assert.equal(h.checks.length, 2);
    if (reject) old.reject(new Error("obsolete"));
    else old.resolve(grant());
    await first;
    assert.equal(h.files.length, 0);
    assert.equal(h.download(), button);
    next.resolve(grant());
    await latest;
    assert.equal(h.files.length, 1);
    const csv = await h.read();
    assert.ok(csv.includes("Linen 2") && !csv.includes("Linen 1"));
  }
});
test("PS-03-18 current admin session denies a revoked owner and rejects sync conflicts without losing other panels", async (t) => {
  for (const status of [401, 403, 409]) {
    const h = await mount(t, [item(1)], {}, true, () =>
      Response.json({ error: "conflict" }, { status }),
    );
    h.preview();
    h.confirm();
    await h.download().onclick();
    assert.equal(h.tokens(), 2);
    assert.equal(h.files.length, 0);
    if (status === 409) {
      assert.ok(h.pane.isConnected);
      assert.match(h.status(), /sync|review/i);
    } else {
      assert.equal(h.pane.isConnected, false);
      assert.match(h.q("#notice").textContent, /reopen|access/i);
    }
  }
});

test("PS-03-18 catalog navigation invalidates pending approval even after closing and reopening in the same turn", async (t) => {
  for (const interrupt of [
    (h) => {
      h.pane.open = false;
      h.pane.open = true;
    },
    (h) => {
      h.pane.hidden = true;
      h.pane.hidden = false;
    },
    (h) => {
      const parent = h.pane.parentElement;
      h.pane.remove();
      parent.append(h.pane);
    },
  ]) {
    const deferred = Promise.withResolvers();
    const h = await mount(t, [item(1)], {}, false, () => deferred.promise);
    h.preview();
    h.confirm();
    const work = h.download().onclick();
    interrupt(h);
    deferred.resolve(grant());
    await work;
    assert.equal(h.files.length, 0);
    assert.equal(h.download(), undefined);
  }
});
test("PS-03-18 timeout discards the previous grant, releases review and leaves unrelated focus alone", async (t) => {
  const deferred = Promise.withResolvers();
  const h = await mount(t, [item(1)], {}, false, () => deferred.promise);
  const original = h.w.setTimeout;
  let timer;
  h.w.setTimeout = (fn, ms, ...args) =>
    ms === 30000 ? (timer = fn) : original(fn, ms, ...args);
  h.preview();
  h.confirm();
  const work = h.download().onclick();
  assert.ok(h.button("Review catalog export").disabled);
  const other = h.q(".ps-catalog-csv input[type=search]");
  other.focus();
  timer();
  assert.match(h.status(), /timed out/i);
  assert.equal(h.w.document.activeElement, other);
  assert.equal(h.button("Review catalog export").disabled, false);
  h.preview();
  deferred.resolve(grant());
  await work;
  assert.equal(h.files.length, 0);
  assert.equal(h.download().disabled, true);
});
test("PS-03-18 late verification after a suspended browser clock never writes even before the timeout callback", async (t) => {
  const deferred = Promise.withResolvers();
  const h = await mount(t, [item(1)], {}, false, () => deferred.promise);
  h.preview();
  h.confirm();
  const work = h.download().onclick();
  h.clock(sync + 31000);
  deferred.resolve(grant());
  await work;
  assert.equal(h.files.length, 0);
  assert.match(h.status(), /timed out/i);
});
test("PS-03-18 verified export delayed by session token acquisition cannot outlive owner revocation", async (t) => {
  const h = await mount(t, [item(1)], {}, true);
  const delayed = Promise.withResolvers();
  h.w.shopify.idToken = () => delayed.promise;
  h.preview();
  h.confirm();
  const work = h.download().onclick();
  h.w.shopify.idToken = async () => "changed";
  h.w.fetch = async () => new Response("", { status: 403 });
  await assert.rejects(h.w.orderAction({}));
  assert.equal(h.pane.isConnected, false);
  delayed.resolve("outdated");
  await work;
  assert.equal(h.checks.length, 0);
  assert.equal(h.files.length, 0);
  assert.match(h.q("#notice").textContent, /reopen|access/i);
});
