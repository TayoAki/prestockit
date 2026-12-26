import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import {
  budget,
  eager,
  eagerTotal,
  total,
} from "./extensions/storefront-source/budget.mjs";

const read = (file) => readFileSync("extensions/preorder/" + file, "utf8");
const schema = (liquid) =>
  JSON.parse(liquid.split("{% schema %}")[1].split("{% endschema %}")[0]);

test("the shipped storefront scripts are the current build, within their budgets", () => {
  // Fails when a source file changed without a rebuild, and when a rebuilt
  // asset breaks its own budget or the documented totals.
  execFileSync(
    process.execPath,
    ["extensions/storefront-source/build.mjs", "--check"],
    { stdio: "pipe" },
  );
});

test("storefront budgets are per asset, and optional scripts load on demand", () => {
  const sum = (names, key) =>
    names.reduce((n, name) => n + budget[name][key], 0);
  // The totals are the sums of the per-asset budgets, never more.
  assert.equal(sum(eager, "gzip"), eagerTotal);
  assert.equal(sum(Object.keys(budget), "gzip"), total);
  // Only the eager scripts may be loaded by a block's schema. Anything else
  // must be requested by a script when its capability is used.
  const loaded = new Set();
  for (const file of readdirSync("extensions/preorder/blocks")) {
    const script = schema(read("blocks/" + file)).javascript;
    if (script) {
      loaded.add(script.replace(/\.js$/, ""));
      assert.ok(Buffer.byteLength(read("assets/" + script)) <= 10000, script);
    }
  }
  assert.deepEqual([...loaded].sort(), [...eager].sort());
  // signup.js: the Preorder block only names it. stock.js adds the script
  // tag the first time a restock alert form is shown.
  const liquid = read("blocks/preorder.liquid");
  assert.match(
    liquid,
    /data-signup-src="{{ 'signup.js' \| asset_url \| escape }}"/,
  );
  assert.doesNotMatch(liquid, /<script[^>]*signup\.js/);
  const stock = readFileSync("extensions/storefront-source/stock.js", "utf8");
  assert.match(
    stock,
    /state\.mail === true &&\s+state\.signup === true &&\s+block\.dataset\.signupSrc/,
  );
  assert.doesNotMatch(stock, /f\/signup\/config/);
  // sms.js: the text alert block only names it. Its loader adds the script
  // tag after the app has answered that the store has text messages on.
  const sms = read("blocks/sms-signup.liquid");
  assert.match(sms, /data-src="{{ 'sms.js' \| asset_url \| escape }}"/);
  assert.doesNotMatch(sms, /<script[^>]*sms\.js/);
  assert.match(sms, /config\.enabled !== true/);
  // Every script that no schema loads has its own budget, and nothing ships
  // without one.
  const shipped = readdirSync("extensions/preorder/assets")
    .filter((file) => file.endsWith(".js"))
    .map((file) => file.replace(/\.js$/, ""));
  assert.deepEqual(shipped.sort(), Object.keys(budget).sort());
});
