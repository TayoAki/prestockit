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
