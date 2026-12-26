import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

const source = readFileSync(
  new URL("../../extensions/preorder/blocks/waitlist.liquid", import.meta.url),
  "utf8",
);
const [liquid] = source.split("{% schema %}");

test("the any-option signup does not depend on the product being purchasable", () => {
  // product.available is false when every option is sold out, which is the
  // main case for "tell me when any option returns".
  const rule = liquid
    .split("\n")
    .find((line) => line.includes("ps_mode == 'any'"));
  assert.ok(rule, "the any-option show rule exists");
  assert.match(rule, /product\.variants\.size > 1/);
  assert.doesNotMatch(rule, /product\.available/);
});

// Rendering needs the Liquid engine of the globally installed Shopify theme
// tools, as the other storefront render tests do.
if (process.env.PS_THEME_RENDER === "1") {
  const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  const { Liquid } = createRequire(
    join(root, "@shopify", "theme", "package.json"),
  )("liquidjs");
  const render = (variants, mode = "any", design = false) =>
    new Liquid().parseAndRenderSync(liquid, {
      block: {
        id: "qa",
        settings: { proxy: "/apps/stock-options", mode, product_id: "" },
      },
      request: { design_mode: design, locale: { iso_code: "en-US" } },
      product: {
        id: "900",
        available: variants.some(Boolean),
        variants: variants.map((available, index) => ({
          id: index + 1,
          available,
        })),
      },
    });
  const shown = (html) => html.includes('class="prestockit-waitlist"');

  test("the any-option signup renders whenever an option is sold out", () => {
    assert.equal(shown(render([false, false])), true, "all sold out");
    assert.equal(shown(render([true, false])), true, "one sold out");
    assert.equal(shown(render([true, true])), false, "nothing to wait for");
    assert.equal(shown(render([false])), false, "a single option");
    assert.match(
      render([true, true], "any", true),
      /including when all of them are/,
    );
    assert.equal(shown(render([false, false], "launch")), false);
  });
}

// The block's inline script, run against the markup the block prints.
async function joined(t, answer, country = "DE") {
  const { JSDOM } = await import("jsdom");
  const script = /<script>([\s\S]*?)<\/script>/.exec(liquid)[1];
  const w = new JSDOM(
    `<form class="prestockit-waitlist" novalidate data-proxy="/apps/stock-options" data-kind="any"
       data-product="900" data-locale="fr" ${country === null ? "" : `data-country="${country}"`}
       data-error="ERROR" data-invalid="INVALID" data-done="DONE" data-left="LEFT">
       <input type="email" name="email" required><button type="submit">Go</button>
       <p role="status"></p><button type="button" data-leave hidden>Leave</button></form>`,
    {
      runScripts: "outside-only",
      url: "https://shop.example.com/products/mug",
    },
  ).window;
  t.after(() => w.close());
  const calls = [];
  w.fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => answer };
  };
  w.eval(script);
  w.document.querySelector("input").value = "buyer@example.com";
  w.document
    .querySelector("form")
    .dispatchEvent(new w.Event("submit", { cancelable: true }));
  await new Promise((done) => setTimeout(done, 10));
  return {
    calls,
    status: w.document.querySelector("[role=status]"),
    leave: w.document.querySelector("[data-leave]"),
  };
}

test("the waitlist form tells the buyer to check their inbox when the request awaits confirmation", async (t) => {
  assert.match(
    liquid,
    /data-country="{{ localization\.country\.iso_code \| escape }}"/,
  );
  const held = await joined(t, {
    accepted: true,
    confirm: true,
    check: "Vérifiez votre boîte <b>mail</b>.",
  });
  assert.equal(held.calls.length, 1);
  assert.equal(held.calls[0].url, "/apps/stock-options/f/alert-triggers/join");
  assert.equal(held.calls[0].body.country, "DE");
  assert.equal(held.calls[0].body.locale, "fr");
  // The server's wording, as text: nothing from the answer becomes markup.
  assert.equal(held.status.textContent, "Vérifiez votre boîte <b>mail</b>.");
  assert.equal(held.status.children.length, 0);
  // Nothing exists to withdraw until the buyer confirms.
  assert.equal(held.leave.hidden, true);

  // Without a confirmation step the block keeps its own promise and offers
  // the withdrawal. An unknown country is left out, not sent empty.
  const direct = await joined(t, { accepted: true, receipt: "r1" }, null);
  assert.equal(direct.status.textContent, "DONE");
  assert.equal(direct.leave.hidden, false);
  assert.equal("country" in direct.calls[0].body, false);
  // A malformed answer never replaces the block's own text.
  for (const answer of [
    { accepted: true, confirm: true },
    { accepted: true, confirm: true, check: "" },
    { accepted: true, confirm: "yes", check: "x" },
    { accepted: true, check: "x" },
  ])
    assert.equal((await joined(t, answer)).status.textContent, "DONE");
});
