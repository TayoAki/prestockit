// Offline regression run for both checkout validations. No app credentials,
// actual checkout, remote link, activation, or writes to either source tree.
// See README.md for the CLI, runner, dependency cache and schema prerequisites.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { brotliDecompressSync } from "node:zlib";

const { values } = parseArgs({
  options: {
    cli: { type: "string" },
    schema: {
      type: "string",
      default: join(
        homedir(),
        ".agents/skills/shopify/assets/functions_cart_checkout_validation_2026-10.json.br",
      ),
    },
    stress: { type: "boolean", default: false },
  },
});
assert(
  values.cli,
  "Provide --cli /path/to/@shopify/cli/bin/run.js for the cached Shopify CLI 5.2.9",
);
const cli = realpathSync(values.cli);
const binaries = dirname(cli);
const runner = join(binaries, "function-runner-9.2.4");
assert.equal(
  JSON.parse(readFileSync(join(binaries, "../package.json"), "utf8")).version,
  "5.2.9",
);
for (const filename of [
  runner,
  join(binaries, "javy-9.1.0"),
  join(binaries, "shopify_functions_javy_v4.wasm"),
  join(binaries, "wasm-opt.cjs"),
  values.schema,
])
  assert(existsSync(filename), "Missing offline prerequisite: " + filename);
const root = mkdtempSync(join(tmpdir(), "prestockit-guards-"));
const guards = ["cap", "market"];
const folder = (guard) => "extensions/prestockit-" + guard + "-guard";
const run = (command, args, options = {}) =>
  execFileSync(command, args, {
    cwd: root,
    encoding: "utf8",
    timeout: 120000,
    env: {
      PATH: process.env.PATH,
      HOME: root,
      TMPDIR: root,
      CI: "1",
      SHOPIFY_CLI_NO_ANALYTICS: "1",
      SHOPIFY_CLI_NO_UPDATE_NOTIFIER: "1",
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      npm_config_cache: process.env.npm_config_cache || join(homedir(), ".npm"),
      npm_config_offline: "true",
      npm_config_ignore_scripts: "true",
      npm_config_audit: "false",
      npm_config_fund: "false",
      npm_config_logs_dir: join(root, "logs"),
      npm_config_loglevel: "error",
    },
    ...options,
  });
function prepare() {
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "guard-verification",
      private: true,
      workspaces: ["extensions/*"],
    }),
  );
  writeFileSync(
    join(root, "shopify.app.toml"),
    `name = "Guard verification"
client_id = "00000000000000000000000000000000"
application_url = "https://example.invalid/"
embedded = true
[webhooks]
api_version = "2026-10"
[auth]
redirect_urls = ["https://example.invalid/auth"]
`,
  );
  for (const guard of guards) {
    const here = fileURLToPath(
      new URL("../../" + folder(guard) + "/", import.meta.url),
    );
    const dest = join(root, folder(guard));
    for (const file of ["package.json", "src", "locales"])
      cpSync(join(here, file), join(dest, file), { recursive: true });
    const manifest = join(here, "shopify.extension.toml");
    const config = readFileSync(
      existsSync(manifest) ? manifest : manifest + ".example",
      "utf8",
    );
    assert.match(config, /^api_version = "2026-10"$/m);
    assert.match(config, /^\s*target = "cart\.validations\.generate\.run"$/m);
    writeFileSync(join(dest, "shopify.extension.toml"), config);
  }
  run("npm", ["install", "--offline", "--ignore-scripts"]);
}
async function verify() {
  prepare();
  const gql = createRequire(join(root, "package.json"))("graphql");
  const raw = readFileSync(values.schema);
  const schema = values.schema.endsWith(".br")
    ? gql.buildClientSchema(JSON.parse(brotliDecompressSync(raw)).data)
    : gql.buildSchema(raw.toString());
  const resultType = schema.getType("CartValidationsGenerateRunResult");
  assert(
    resultType,
    "Expected the Shopify Cart and Checkout Validation schema",
  );
  for (const guard of guards) {
    const directory = join(root, folder(guard)),
      sdl = join(directory, "schema.graphql");
    const query = join(directory, "src/cart_validations_generate_run.graphql");
    const file = join(directory, "dist/index.wasm");
    const validation = gql.validate(
      schema,
      gql.parse(readFileSync(query, "utf8")),
    );
    assert.deepEqual(
      validation.map((e) => e.message),
      [],
    );
    writeFileSync(sdl, gql.printSchema(schema));
    run(process.execPath, [
      cli,
      "app",
      "function",
      "build",
      "--path",
      directory,
      "--no-color",
    ]);
    assert(WebAssembly.validate(readFileSync(file)));
    const { cases, stress } = await import(
      "../../" + folder(guard) + "/wasm-cases.mjs"
    );
    for (const { input, expected, name } of [
      ...cases,
      ...(values.stress ? stress : []),
    ]) {
      const json = JSON.stringify(input);
      const result = JSON.parse(
        run(
          runner,
          [
            "--function",
            file,
            "--export",
            "cart-validations-generate-run",
            "--schema-path",
            sdl,
            "--query-path",
            query,
            "--json",
          ],
          { input: json },
        ),
      );
      assert.equal(result.success, true, name);
      assert.deepEqual(result.input, input, name);
      gql.coerceInputValue(result.output, resultType);
      assert.deepEqual(result.output, expected, name);
      // Function Runner can report success above Shopify's hosted limits.
      // https://shopify.dev/docs/api/functions/latest#dynamic-limits
      assert(input.cart.lines.length <= 200);
      assert(Buffer.byteLength(json) <= 128000, name);
      assert(Buffer.byteLength(JSON.stringify(result.output)) <= 40000, name);
      const withinBudget =
        result.instructions > 0 && result.instructions <= 11000000;
      console.log(
        withinBudget ? "PASS" : "OVER LIMIT",
        guard,
        name,
        result.instructions,
        "instructions",
      );
      if (!withinBudget) process.exitCode = 1;
    }
  }
}
try {
  await verify();
} finally {
  rmSync(root, { recursive: true, force: true });
}
