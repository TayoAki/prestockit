// Extension configuration that only Shopify's CLI validates for real. These
// tests pin the rules read from Shopify's configuration reference (see
// docs/verification/builds.md), so a later edit cannot quietly break a deploy.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const root = new URL("../../extensions/", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");
const dirs = readdirSync(root, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

test("every translated extension name has 5 to 30 characters", () => {
  let seen = 0;
  for (const dir of dirs) {
    if (dir === "preorder" || !existsSync(new URL(dir + "/locales", root)))
      continue;
    for (const file of readdirSync(new URL(dir + "/locales", root))) {
      const { name } = JSON.parse(read(dir + "/locales/" + file));
      if (name === undefined) continue;
      seen++;
      assert.ok(
        [...name].length >= 5 && [...name].length <= 30,
        dir + "/" + file + ": " + name,
      );
    }
  }
  assert.ok(seen >= 15);
  // The quantity-caps panel tells the merchant which checkout rule to add,
  // by the Function's translated name.
  const panel = readFileSync(
    new URL("../quantity-caps/panel.html", import.meta.url),
    "utf8",
  );
  for (const language of ["en.default", "fr", "es"])
    assert.ok(
      panel.includes(
        JSON.parse(read("prestockit-cap-guard/locales/" + language + ".json"))
          .name,
      ),
      language,
    );
});

test("a JavaScript Function states no build command and a package file", () => {
  for (const [dir, file] of [
    ["prestockit-cap-guard", "shopify.extension.toml"],
    ["prestockit-market-guard", "shopify.extension.toml.example"],
  ]) {
    const toml = read(dir + "/" + file).replace(/^\s*#.*$/gm, "");
    const build = toml.split("[extensions.build]")[1];
    assert.ok(build, dir);
    assert.doesNotMatch(build, /^\s*command\s*=/m, dir);
    assert.match(build, /^\s*path = "dist\/index\.wasm"$/m, dir);
    // The CLI writes the uid. An empty placeholder is an error.
    assert.doesNotMatch(toml, /^\s*uid\s*=\s*""/m, dir);
    assert.ok(existsSync(new URL(dir + "/src/index.js", root)), dir);
    const pack = JSON.parse(read(dir + "/package.json"));
    assert.ok(pack.dependencies["@shopify/shopify_function"], dir);
    assert.equal(pack.private, true);
  }
});

test("the admin action explains every refusal the publish endpoint adds for a feature", () => {
  const server = readFileSync(
    new URL("../../server.js", import.meta.url),
    "utf8",
  );
  assert.match(server, /new CampaignError\("channels_check_required", 409\)/);
  const action = read("shared-admin/Plans.jsx");
  assert.match(action, /channels_check_required:\s*"[^"]{40,}"/);
});

test("the theme extension stays inside Shopify's documented limits", () => {
  // Theme app extension limits: 100 KB of Liquid, 30 blocks, 25 characters
  // for a block name shown in the editor sidebar.
  const liquid = ["blocks", "snippets"].flatMap((dir) =>
    readdirSync(new URL("preorder/" + dir, root)).map((file) =>
      read("preorder/" + dir + "/" + file),
    ),
  );
  const bytes = liquid.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  assert.ok(bytes < 100000, "Liquid: " + bytes);
  const blocks = readdirSync(new URL("preorder/blocks", root));
  assert.ok(blocks.length <= 30);
  const labels = ["en.default", "fr", "es"].map((language) =>
    JSON.parse(read("preorder/locales/" + language + ".schema.json")),
  );
  for (const file of blocks) {
    const { name } = JSON.parse(
      read("preorder/blocks/" + file)
        .split("{% schema %}")[1]
        .split("{% endschema %}")[0],
    );
    const names = name.startsWith("t:")
      ? labels.map((words) =>
          name
            .slice(2)
            .split(".")
            .reduce((at, key) => at?.[key], words),
        )
      : [name];
    for (const text of names) {
      assert.equal(typeof text, "string", file);
      assert.ok([...text].length <= 25, file + ": " + text);
    }
  }
});
