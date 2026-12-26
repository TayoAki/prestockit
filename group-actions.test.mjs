import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
const ui = (part) =>
  readFileSync(new URL("./" + part + "-admin.html", import.meta.url), "utf8");
const date = "2099-02-01";
const large = "9007199254740999";
function mount(t) {
  const w = new JSDOM("<main></main>" + ui("campaign") + ui("targeting"), {
    runScripts: "dangerously",
  }).window;
  t.after(() => w.close());
  const doc = w.document;
  const all = (s) => [...doc.querySelectorAll(s)];
  const q = (s) => doc.querySelector(s);
  const find = (text) => all("button").find((x) => x.textContent === text);
  const enter = (node, value) => {
    node.value = value;
    node.dispatchEvent(new w.Event("input", { bubbles: true }));
  };
  return { w, doc, all, q, find, enter };
}
const data = {
  canEdit: true,
  campaignTools: true,
  catalogHealth: { state: "ready" },
};
function groups(t) {
  const h = mount(t);
  const { w, q, find, enter } = h;
  h.calls = [];
  h.refreshes = 0;
  h.preview = (body) => {
    const rows = [
      ["11", "1"],
      ["12", "1"],
      ["13", large],
    ].map(([id, product]) => ({
      id,
      product,
      title: "<b>Size " + id + "</b>",
      price: "25",
      currency: "CAD",
      sku: "S" + id,
      reason: body.exclude?.includes(product)
        ? "Excluded from this batch."
        : undefined,
    }));
    const eligible = rows.filter((r) => !r.reason).length;
    return {
      rows,
      eligible,
      label: "Autumn",
      matched: 2,
      selection: eligible ? "fresh" + h.calls.length : null,
      added: [],
      removed: [],
      expires: Date.now() + 300000,
    };
  };
  w.renderTargeting(
    q("main"),
    data,
    async (body) => {
      h.calls.push(JSON.parse(JSON.stringify(body)));
      if (h.intercept) return h.intercept(body);
      const result = h.preview(body);
      if (body.mode === "preview") return result;
      return {
        saved: result.eligible,
        ids: result.rows.filter((row) => !row.reason).map((row) => row.id),
      };
    },
    async () => h.refreshes++,
  );
  q("details").open = true;
  const [source, name, dispatch, omit] = h.all("input");
  enter(source, "3");
  enter(name, "Autumn");
  enter(dispatch, date);
  return Object.assign(h, {
    source,
    name,
    dispatch,
    omit,
    previewButton: find("Preview drafts"),
    status: q("[role=status]"),
  });
}
test("PS-03-16/17 one product action skips both sizes, clears old approval and saves the exact re-preview", async (t) => {
  const h = groups(t);
  await h.previewButton.onclick();
  assert.equal(h.q("main b"), null);
  const approval = h.q("[type=checkbox]");
  approval.click();
  const save = h.find("Save new drafts");
  assert.equal(save.disabled, false);
  const exclude = h.find("Exclude product #1");
  assert.ok(exclude);
  assert.equal(
    h.all("button").filter((x) => x.textContent === "Exclude product #1")
      .length,
    1,
  );
  await exclude.onclick();
  assert.deepEqual(h.calls[1].exclude, ["1"]);
  assert.equal(h.omit.value, "1");
  assert.equal(h.calls[1].mode, "preview");
  assert.equal(h.doc.activeElement, h.find("Undo exclusion #1"));
  assert.equal(h.q("[type=checkbox]").checked, false);
  assert.equal(h.find("Save new drafts").disabled, true);
  assert.match(h.q("main").textContent, /1 excluded/);
  assert.equal(
    h.all("li").filter((li) => li.textContent.includes("Skipped · Excluded"))
      .length,
    2,
  );
  await save.onclick();
  await exclude.onclick();
  assert.equal(h.calls.length, 2);
  h.q("[type=checkbox]").click();
  const final = h.find("Save new drafts");
  await Promise.all([final.onclick(), final.onclick()]);
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[2].mode, "save");
  assert.equal(h.calls[2].selection, "fresh2");
  assert.deepEqual(h.calls[2].exclude, ["1"]);
  assert.equal(h.refreshes, 1);
});
test("PS-03-16 manual exclusions, multiple whole products, all excluded, undo and source switch", async (t) => {
  const h = groups(t);
  h.enter(h.omit, large);
  await h.previewButton.onclick();
  assert.deepEqual(h.calls[0].exclude, [large]);
  await h.find("Exclude product #1").onclick();
  assert.deepEqual(h.calls[1].exclude, [large, "1"]);
  assert.ok(!h.find("Save new drafts"));
  assert.match(h.status.textContent, /No eligible/);
  await h.find("Undo exclusion #" + large).onclick();
  assert.deepEqual(h.calls[2].exclude, ["1"]);
  assert.equal(h.doc.activeElement, h.find("Exclude product #" + large));
  h.enter(h.name, "Winter");
  assert.equal(h.omit.value, "1");
  assert.ok(!h.find("Save new drafts"));
  await h.previewButton.onclick();
  assert.deepEqual(h.calls[3].exclude, ["1"]);
  await h.find("Remove #1 from exclusions").onclick();
  assert.ok(!("exclude" in h.calls[4]));
  h.enter(h.omit, "4, 4");
  await h.previewButton.onclick();
  assert.equal(h.calls.length, 5);
  assert.match(h.status.textContent, /different numeric/);
  h.q("select").value = "catalog";
  h.q("select").onchange();
  assert.equal(h.omit.value, "");
});
test("PS-03-16 delayed replies, stale closures and failed exclusion rechecks never recreate a prior save", async (t) => {
  const h = groups(t);
  await h.previewButton.onclick();
  const button = h.find("Exclude product #1");
  let resolve;
  h.intercept = () => new Promise((done) => (resolve = done));
  const pending = button.onclick();
  await button.onclick();
  await h.previewButton.onclick();
  assert.equal(h.calls.length, 2);
  h.enter(h.name, "Changed");
  h.enter(h.name, "Autumn");
  resolve(h.preview(h.calls[1]));
  await pending;
  assert.ok(!h.find("Save new drafts"));
  assert.equal(h.omit.value, "1");
  h.intercept = async () => {
    throw new Error("Product left this selection.");
  };
  await h.previewButton.onclick();
  assert.match(h.status.textContent, /left this selection/);
  assert.equal(h.doc.activeElement, h.status);
  assert.ok(!h.find("Save new drafts"));
  h.intercept = null;
  await h.find("Remove #1 from exclusions").onclick();
  assert.equal(h.omit.value, "");
  assert.equal(h.find("Save new drafts").disabled, true);
});
test("PS-03-16 malformed exclusions or a mismatched save receipt are never presented as success", async (t) => {
  const h = groups(t);
  h.enter(h.omit, "1");
  h.intercept = () => h.preview({});
  await h.previewButton.onclick();
  assert.ok(!h.find("Save new drafts"));
  h.intercept = null;
  await h.previewButton.onclick();
  h.q("[type=checkbox]").click();
  h.intercept = () => ({ saved: 1, ids: ["12"] });
  await h.find("Save new drafts").onclick();
  assert.equal(h.refreshes, 0);
  assert.match(h.status.textContent, /Could not confirm/);
  assert.ok(!h.find("Save new drafts"));
});
function batch(t, sku = 'Long,SKU"4') {
  const h = mount(t);
  const item = {
    id: large,
    sku,
    title: "Name",
    stock: 0,
    price: "15.00",
    currency: "CAD",
    policy: "DENY",
    planonly: 0,
    has_group: 0,
    url: "https://example.org/p",
    product_gid: "gid://shopify/Product/1",
  };
  h.w.renderBatch(
    h.q("main"),
    { ...data, items: [item] },
    async () => assert.fail("No request before preview"),
    () => {},
  );
  const files = [];
  h.w.URL.createObjectURL = (blob) => {
    files.push({ blob });
    return "blob:test";
  };
  h.w.URL.revokeObjectURL = () => {};
  h.w.HTMLAnchorElement.prototype.click = function () {
    files.at(-1).name = this.download;
  };
  const saved = () =>
    new Promise((resolve, reject) => {
      const reader = new h.w.FileReader();
      reader.onload = () => resolve(reader.result);
      reader.onerror = () => reject(reader.error);
      reader.readAsText(files.at(-1).blob);
    });
  const csv = h.q("textarea");
  return {
    ...h,
    files,
    saved,
    csv,
    status: () =>
      csv.closest("details").querySelector("[aria-live]").textContent,
  };
}
test("PS-03-15 download blank or selected templates before dates, edit and import with exact IDs", async (t) => {
  const h = batch(t);
  const template = h.find("Download CSV template");
  const header = "variant,sku,dispatch\r\n";
  template.click();
  assert.equal(h.files.at(-1).name, "prestockit-drafts-template.csv");
  assert.equal(await h.saved(), header);
  h.find("Select matching candidates").click();
  template.click();
  const text = await h.saved();
  assert.equal(text, header + '"' + large + '","Long,SKU""4",""\r\n');
  h.enter(h.csv, text);
  assert.match(h.status(), /Row 2.*YYYY-MM-DD/);
  const filled = text.replace(',""\r\n', ',"' + date + '"\r\n');
  h.enter(h.csv, filled);
  assert.match(h.status(), /1 valid row/);
  h.find("Use CSV rows").click();
  h.find("Clear CSV").click();
  assert.equal(h.csv.value, "");
  assert.equal(h.doc.activeElement, h.csv);
  assert.equal(h.status(), "");
  h.find("Export selection").click();
  assert.equal(await h.saved(), filled);
  assert.equal(h.files.at(-1).name, "prestockit-drafts.csv");
});
test("PS-03-15 CSV file validation catches malformed rows without echoing or modifying selected variants", async (t) => {
  const h = batch(t, "regular");
  h.find("Select matching candidates").click();
  const upload = h.q("[type=file]");
  Object.defineProperty(upload, "files", {
    value: [
      {
        name: "test.csv",
        size: 100,
        arrayBuffer: async () =>
          new TextEncoder().encode(
            "variant,sku,dispatch\n" +
              large +
              ",regular," +
              date +
              '\n"example@example.com',
          ),
      },
    ],
  });
  h.w.TextDecoder = TextDecoder;
  await upload.onchange();
  assert.match(h.status(), /Row 3.*Missing closing quote/);
  assert.doesNotMatch(h.status(), /example/);
  h.find("Use CSV rows").click();
  assert.match(h.q("[data-problem=yes]").textContent, /Row 3/);
  assert.equal(h.q("li input[type=checkbox]").checked, true);
});
test("PS-03-15 templates reject unsafe SKUs without creating a download", (t) => {
  const h = batch(t, "  =sum(A1)");
  h.find("Select matching candidates").click();
  h.find("Download CSV template").click();
  assert.equal(h.files.length, 0);
  assert.match(h.q("[data-problem=yes]").textContent, /exported safely/);
});
