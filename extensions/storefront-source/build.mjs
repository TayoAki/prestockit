// Compile the checked-in storefront assets. Each script has its own size
// budget, and the scripts together have a documented total: see budget.mjs.
// The exact tool version lives in the development lockfile. No build step
// or minifier is required in the app image.
import { minify } from "terser";
import { readFileSync, writeFileSync } from "node:fs";
import { budget, checkBudget, sizes } from "./budget.mjs";
const outputs = await Promise.all(
  Object.keys(budget).map(async (name) => {
    // The optional offer and review blocks can share one Shopify-loaded script.
    // Each custom element activates independently when its own markup is present.
    const sources = name === "review" ? ["offer", "review"] : [name];
    const asset = new URL(
      "../preorder/assets/" + name + ".js",
      import.meta.url,
    );
    const input = sources
      .map((file) =>
        readFileSync(new URL("./" + file + ".js", import.meta.url), "utf8"),
      )
      .join("\n");
    const result = await minify(input, {
      ecma: 2022,
      compress: { passes: 2 },
      mangle: { properties: { regex: /^_psi/ } },
      format: { comments: false },
    });
    if (!result.code) throw Error(name + " was empty");
    const code = result.code + "\n";
    const size = sizes(code);
    console.log(name, size.raw, size.gzip);
    return { name, asset, code };
  }),
);
const totals = checkBudget(
  Object.fromEntries(outputs.map(({ name, code }) => [name, code])),
);
console.log("block scripts", totals.eager, "all scripts", totals.total);
for (const { asset, code } of outputs) {
  if (process.argv.includes("--check")) {
    if (readFileSync(asset, "utf8") !== code)
      throw Error("Rebuild the stale storefront asset");
  } else writeFileSync(asset, code);
}
