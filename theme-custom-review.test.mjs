import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { JSDOM } from "jsdom";

const read = (file) => readFileSync("extensions/preorder/" + file, "utf8");
const words = JSON.parse(read("locales/en.default.json"));
const html = read("blocks/cart-review.liquid")
  .split("{% schema")[0]
  .replace(/{%.*?%}/g, "")
  .replace(
    /{{ '(\w+)\.(\w+)' \| t \| escape }}/g,
    (_, section, key) => words[section][key],
  )
  .replace("{{ routes.root_url | escape }}", "/")
  .replace("{{ routes.cart_url | escape }}", "/cart")
  .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options")
  .replace("{{ block.shopify_attributes }}", "");

test("PS-07-09 a queued close event cannot cancel a newer cart review, while a real close still cancels outstanding checks", async (t) => {
  const { window: w } = new JSDOM(html, {
    runScripts: "outside-only",
    pretendToBeVisual: true,
    url: "https://store.example.test/products/shirt",
  });
  t.after(() => w.close());
  const review = w.document.querySelector("prestockit-cart"),
    dialog = review.querySelector("dialog");
  // Browsers set open synchronously but queue the close event. Explicitly
  // dispatch it after the next opening to reproduce this order every run.
  dialog.showModal = () => {
    dialog.open = true;
  };
  dialog.close = () => {
    dialog.open = false;
  };
  const reads = [],
    requests = [];
  w.fetch = async (url, init) => {
    requests.push(url);
    if (url === "/cart.js") {
      const pending = Promise.withResolvers();
      reads.push(pending);
      return pending.promise;
    }
    return Response.json({
      serverNow: Date.now(),
      variants: [{ id: "42", mode: "blocked" }],
    });
  };
  w.eval(read("assets/review.js"));
  await delay(1);
  const earlier = review.review();
  dialog.querySelector("[data-close]").click();
  const current = review.review();
  assert.equal(dialog.open, true);
  dialog.dispatchEvent(new w.Event("close"));
  reads[1].resolve(
    Response.json({
      currency: "CAD",
      total_price: 990,
      items: [
        {
          title: "Shirt",
          key: "42:old",
          quantity: 1,
          variant_id: 42,
          final_line_price: 990,
        },
      ],
    }),
  );
  await current;
  // The first request completing last must not blank the reopened review.
  reads[0].resolve(Response.json({ items: [] }));
  await earlier;
  assert.deepEqual(requests, [
    "/cart.js",
    "/cart.js",
    "/apps/stock-options/cart",
  ]);
  assert.equal(
    dialog.querySelector("li p").textContent,
    words.cart_review.stale,
  );
  assert.equal(dialog.querySelector("[data-refresh]").disabled, false);
  assert.equal(dialog.querySelector("[data-continue]").hidden, true);

  const last = review.review();
  dialog.querySelector("[data-close]").click();
  dialog.dispatchEvent(new w.Event("close"));
  reads[2].resolve(Response.json({ items: [{ variant_id: 42 }] }));
  await last;
  assert.equal(dialog.open, false);
  assert.equal(dialog.querySelectorAll("li").length, 0);
  assert.deepEqual(requests.slice(3), ["/cart.js"]);
});
