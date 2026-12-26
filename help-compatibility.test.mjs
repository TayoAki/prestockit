import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import request from "supertest";
import { build } from "./server.js";

const shop = "help.myshopify.com";
async function dashboard(t) {
  const { app } = build({
    APP_URL: "https://app.example.test",
    SHOPIFY_API_KEY: "help-fixture",
    SHOPIFY_API_SECRET: "fixture",
    DATA_KEY: Buffer.alloc(32, 7).toString("base64"),
    DB_PATH: ":memory:",
  });
  const { text } = await request(app)
    .get("/")
    .query({ shop })
    .set("Accept-Encoding", "identity")
    .expect(200);
  const { window: w } = new JSDOM(text, {
    runScripts: "outside-only",
    url: "https://app.example.test/",
  });
  t.after(() => w.close());
  const doc = w.document;
  const root = doc.querySelector("#ps-help");
  const panel = root.querySelector("details");
  const input = root.querySelector('input[type="search"]');
  w.fetch = () =>
    assert.fail("Help must not call a provider or certify a product");
  w.eval(root.nextElementSibling.textContent);
  assert.equal(root.hidden, true);
  doc.getElementById("dashboard").hidden = false;
  doc.getElementById("ps-orders").hidden = false;
  w.renderHelp({ shop, canViewAlerts: true, ordersEnabled: true });
  panel.open = true;
  const topic = (query, heading) => {
    input.value = query;
    input.dispatchEvent(new w.Event("input"));
    const row = [...root.querySelectorAll("#ps-help-topics > details")].find(
      (el) =>
        !el.hidden && heading.test(el.querySelector("summary").textContent),
    );
    assert.ok(row, query);
    row.open = true;
    return row;
  };
  return { w, doc, topic, root, panel };
}

test("PS-03-11/13 and PS-07-13 compatibility checks are searchable in the actual dashboard without certifying or changing products", async (t) => {
  const { topic, w } = await dashboard(t);
  const cases = [
    [
      [
        "MBC Bundles",
        "Fast Bundle",
        "Adoric Bundles",
        "Easy Bundles",
        "multipack",
      ],
      /third-party bundles/i,
      [/components/i, /out of this pilot/i],
      "/products/bundles/eligibility-and-considerations",
    ],
    [
      ["combined listings", "parent child", "color switch"],
      /Combined Listings/,
      [/child products/i, /standalone product/i],
      "/products/combined-listings-app",
    ],
    [
      ["3PL", "SplitOrder", "third-party fulfillment", "warehouse"],
      /third-party fulfillment/i,
      [/merchant-managed/i, /provider/i, /cancellation/i],
      "/fulfillment/managing-orders/canceling-orders",
    ],
    [
      ["POS", "Hydrogen", "external sales channels", "headless"],
      /external sales channels/i,
      [/Online Store only/i, /republish/i, /unknown/i],
      "/products/purchase-options/pre-orders/setup",
    ],
  ];
  for (const [queries, heading, required, path] of cases) {
    for (const query of queries) {
      const row = topic(query, heading);
      const copy = row.textContent.replace(/\s+/g, " ");
      for (const phrase of required) assert.match(copy, phrase);
      const docLink = row.querySelector('a[href^="https://help.shopify.com/"]');
      assert.equal(docLink.href, "https://help.shopify.com/en/manual" + path);
      assert.equal(docLink.target, "_blank");
      assert.ok(
        docLink.relList.contains("noopener") &&
          docLink.relList.contains("noreferrer"),
      );
      assert.equal(row.querySelector("button,form,input,iframe"), null);
    }
  }
  assert.equal(w.localStorage.length, 0);
  assert.equal(w.sessionStorage.length, 0);
});

test("PS-01-15 prelaunch help links respect current dashboard access and clear on signout", async (t) => {
  const { topic, w, doc, root, panel } = await dashboard(t);
  const product = topic("Combined Listings", /Combined Listings/).querySelector(
    'a[href="#search"]',
  );
  assert.equal(product.hidden, false);
  product.click();
  assert.equal(doc.activeElement, doc.getElementById("search"));
  const view = doc.getElementById("ps-order-view");
  const orders = topic("3PL", /third-party fulfillment/i).querySelector(
    'a[href="#ps-order-view"]',
  );
  assert.equal(orders.hidden, false);
  orders.click();
  assert.equal(doc.activeElement, view.querySelector("summary"));
  view.open = false;
  w.renderHelp({ shop, ordersEnabled: false });
  panel.open = true;
  topic("3PL", /third-party fulfillment/i);
  assert.equal(orders.hidden, true);
  orders.click();
  assert.equal(view.open, false);
  w.renderHelp(null);
  assert.equal(root.hidden, true);
  assert.equal(root.querySelector("input").value, "");
});
