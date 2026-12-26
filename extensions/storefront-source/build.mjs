// Compile the checked-in storefront assets under Shopify's 10 KB compressed
// budget. Also cap each individual script at 10,000 bytes before compression.
// The exact tool version lives in the development lockfile. No build step
// or minifier is required in the app image.
import { minify } from "terser";
import { readFileSync, writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
const outputs = await Promise.all(
  ["stock", "cards", "review"].map(async (name) => {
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
    console.log(name, Buffer.byteLength(code), gzipSync(code).length);
    if (Buffer.byteLength(code) > 10000)
      throw Error(name + " exceeds the single-file size limit");
    return { asset, code };
  }),
);
if (
  outputs.reduce((total, output) => total + gzipSync(output.code).length, 0) >
  10000
)
  throw Error("Storefront scripts exceed Shopify's compressed 10 KB budget");
for (const { asset, code } of outputs) {
  if (process.argv.includes("--check")) {
    if (readFileSync(asset, "utf8") !== code)
      throw Error("Rebuild the stale storefront asset");
  } else writeFileSync(asset, code);
}
