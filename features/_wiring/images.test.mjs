// What the two images copy from features/. Both Dockerfiles copy the whole
// directory and install production dependencies only, so .dockerignore has
// to keep out every file that needs a development dependency, and nothing
// that ships may import a file that stays out.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8");
const ignore = read(".dockerignore").split("\n");
// The patterns this test understands, as .dockerignore must state them.
const excluded = (path) => {
  const name = path.split("/").pop();
  return (
    /\.test\.[^/]+$/.test(name) ||
    path.split("/").includes("fixtures") ||
    name === "fixture.mjs" ||
    /^fake-.*\.mjs$/.test(name)
  );
};
const files = readdirSync(join(root, "features"), { recursive: true })
  .map((path) => "features/" + path.split("\\").join("/"))
  .filter((path) => /\.(js|mjs|cjs)$/.test(path));
// Static imports and re-exports, bare imports and literal dynamic imports.
const imports = (path) =>
  [
    ...read(path).matchAll(
      /^\s*(?:import|export)\b[^;'"`]*?\bfrom\s*["']([^"']+)["']|^\s*import\s*["']([^"']+)["']|\bimport\s*\(\s*["']([^"']+)["']/gm,
    ),
  ].map((match) => match[1] ?? match[2] ?? match[3]);

test(".dockerignore keeps test files and test helpers out of both images", () => {
  for (const line of [
    "!features",
    "features/**/*.test.*",
    "features/**/fixtures",
    "features/**/fixture.mjs",
    "features/**/fake-*.mjs",
  ])
    assert.ok(ignore.includes(line), line);
  // The exclusions come after the line that lets the directory in.
  assert.ok(
    ignore.indexOf("features/**/fixture.mjs") > ignore.indexOf("!features"),
  );
  for (const dockerfile of ["Dockerfile", "production/Dockerfile"])
    assert.match(read(dockerfile), /^COPY features \.\/features\/$/m);
  // The helpers that exist today are all covered.
  const helpers = files.filter(
    (path) => excluded(path) && !/\.test\./.test(path),
  );
  assert.ok(helpers.includes("features/_wiring/fixture.mjs"));
  assert.ok(helpers.includes("features/quantity-caps/fake-shopify.mjs"));
});

test("no file that ships in the images needs a development dependency or a file that stays out", () => {
  const { dependencies, devDependencies } = JSON.parse(read("package.json"));
  const packageOf = (specifier) =>
    specifier.startsWith("@")
      ? specifier.split("/").slice(0, 2).join("/")
      : specifier.split("/")[0];
  const shipped = files.filter((path) => !excluded(path));
  assert.ok(shipped.length > 50);
  for (const path of shipped)
    for (const specifier of imports(path)) {
      if (specifier === "node:test")
        assert.fail(path + " is a test file that would ship");
      if (specifier.startsWith("node:")) continue;
      if (specifier.startsWith(".")) {
        const target = relative(root, resolve(root, dirname(path), specifier))
          .split("\\")
          .join("/");
        if (target.startsWith("features/"))
          assert.ok(!excluded(target), path + " imports " + target);
        // Nothing under extensions/ is copied into the images.
        assert.ok(
          !target.startsWith("extensions/"),
          path + " imports " + target,
        );
        continue;
      }
      const name = packageOf(specifier);
      assert.ok(
        !Object.hasOwn(devDependencies, name),
        path + " imports the development dependency " + name,
      );
      assert.ok(Object.hasOwn(dependencies, name), path + " imports " + name);
    }
});
