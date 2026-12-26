// Checks docs/theme-developer.md against the embed it describes
// (extensions/preorder/blocks/developer.liquid). The behaviour of the embed
// with the real block is tested in ../theme-developer.test.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const read = (path) =>
  readFileSync(
    new URL("../extensions/preorder/" + path, import.meta.url),
    "utf8",
  );
const guide = readFileSync(
  new URL("./theme-developer.md", import.meta.url),
  "utf8",
);
const embed = read("blocks/developer.liquid");
const script = embed.split("<script>")[1].split("</script>")[0];
const schema = JSON.parse(
  embed.split("{% schema %}")[1].split("{% endschema %}")[0],
);
const block = read("blocks/preorder.liquid").split("{% schema")[0];
const section = (title) => {
  const start = guide.indexOf("\n## " + title + "\n");
  assert.ok(start >= 0, title);
  const end = guide.indexOf("\n## ", start + 4);
  return guide.slice(start, end < 0 ? undefined : end);
};

function run({ events }) {
  const { window: w } = new JSDOM(
    '<prestockit-developer hidden data-style="properties"' +
      (events ? " data-events" : "") +
      '></prestockit-developer><prestockit-offer data-product="7"></prestockit-offer>',
    { url: "https://example.test/", runScripts: "outside-only" },
  );
  const seen = [];
  for (const name of [
    "ready",
    "state",
    "signup",
    "message",
    "offer",
    "badge",
    "trigger",
    "quick",
    "review",
  ])
    w.document.addEventListener("prestockit:" + name, (event) =>
      seen.push([name, JSON.parse(JSON.stringify(event.detail))]),
    );
  w.eval(script);
  return { w, seen };
}

test("the script interface is exactly the documented one", (t) => {
  const { w, seen } = run({ events: true });
  t.after(() => w.close());
  const members = Object.keys(w.PreStockIt).sort();
  assert.deepEqual(members, [
    "blocks",
    "properties",
    "restyle",
    "state",
    "version",
  ]);
  const documented = section("Script interface");
  for (const member of members)
    assert.ok(documented.includes("`PreStockIt." + member), member);
  // Nothing documented that does not exist.
  for (const [, member] of documented.matchAll(/`PreStockIt\.([a-z]+)/g))
    assert.ok(members.includes(member), member);
  assert.equal(w.PreStockIt.version, 1);
  assert.ok(Object.isFrozen(w.PreStockIt));
  assert.equal(w.PreStockIt.blocks().length, 0);
  assert.equal(w.PreStockIt.state(w.document.body), null);
  // Every supported property is in the guide's table, and no other.
  const listed = [
    ...section("CSS custom properties").matchAll(
      /^\| `(--prestockit-[a-z-]+)`/gm,
    ),
  ].map((match) => match[1]);
  assert.deepEqual(listed.sort(), [...w.PreStockIt.properties].sort());
  // Blocks already on the page report before ready: the badge block
  // through prestockit:offer, with the documented detail.
  assert.deepEqual(seen, [
    ["offer", { productId: "7", active: true }],
    ["ready", { version: 1 }],
  ]);
  assert.match(guide, /have already reported/);
});

test("ready is sent with events off, and nothing else is", async (t) => {
  const { w, seen } = run({ events: false });
  t.after(() => w.close());
  assert.deepEqual(seen, [["ready", { version: 1 }]]);
  // Attributes still work without events.
  assert.equal(
    w.document
      .querySelector("prestockit-offer")
      .getAttribute("data-prestockit-active"),
    "true",
  );
  assert.match(guide, /sent even when \*\*Send custom events\*\* is off/);
});

test("documented attributes, events, commands and hooks are the ones in the code", () => {
  // Attributes the script can set.
  const set = [...script.matchAll(/set\(el, "([a-z-]+)"/g)].map((m) => m[1]);
  const attributes = [...new Set(set)].sort();
  assert.deepEqual(attributes, [
    "active",
    "mode",
    "open",
    "partial",
    "props",
    "review",
    "ship-date",
    "variant",
    "waitlist",
  ]);
  const named = new Set(
    [...guide.matchAll(/`data-prestockit-([a-z-]+)`/g)].map((m) => m[1]),
  );
  // data-prestockit-card is the collection badge's own hook, not set here.
  named.delete("card");
  assert.deepEqual([...named].sort(), attributes);
  // Events the script can send.
  const sent = [
    ...new Set([...script.matchAll(/emit\(el, "([a-z]+)"/g)].map((m) => m[1])),
    // One event per kind of element, named in the script's table of kinds.
    ...[...script.matchAll(/^    \["[^"]+", "([a-z]+)", /gm)].map((m) => m[1]),
    "ready",
    "command",
  ].sort();
  const events = [
    ...new Set([...guide.matchAll(/`prestockit:([a-z]+)`/g)].map((m) => m[1])),
  ].sort();
  assert.deepEqual(events, sent);
  // The detail of prestockit:state, field by field.
  const detail = /\| `prestockit:state`[^\n]*`\{ ([^}]+) \}`/.exec(guide)[1];
  const fields = /function read\(el\) \{[\s\S]*?return \{([\s\S]*?)\};/
    .exec(script)[1]
    .match(/^\s*([a-zA-Z]+):/gm)
    .map((line) => line.trim().slice(0, -1));
  assert.deepEqual(detail.split(", "), fields);
  // The detail of the other blocks' events, field by field.
  for (const name of ["badge", "trigger", "quick", "review"]) {
    const documented = new RegExp(
      "\\| `prestockit:" + name + "`[^\\n]*`\\{ ([^}]+) \\}`",
    ).exec(guide)[1];
    const built = new RegExp(
      "function " +
        name +
        "\\(el\\) \\{[\\s\\S]*?\\n    return \\{([\\s\\S]*?)\\n    \\};",
    )
      .exec(script)[1]
      .match(/^ {6}([a-zA-Z]+)[:,]/gm)
      .map((line) => line.trim().slice(0, -1));
    assert.deepEqual(documented.split(", "), built, name);
  }
  // Every status and mode the other blocks can report is explained.
  const values = [
    ...script.matchAll(/(?:const mode = |status: )([^;\n]+)/g),
  ].flatMap((m) => [...m[1].matchAll(/"([a-z]+)"/g)].map((v) => v[1]));
  assert.deepEqual([...new Set(values)].sort(), [
    "alert",
    "attention",
    "checking",
    "closed",
    "done",
    "idle",
    "pending",
    "preorder",
    "ready",
  ]);
  for (const value of values)
    assert.ok(section("Other blocks").includes("`" + value + "`"), value);
  // Commands.
  const actions = [...script.matchAll(/action === "([a-z]+)"/g)].map(
    (m) => m[1],
  );
  const table = section("Driving the block");
  assert.deepEqual(
    [...table.matchAll(/^\| `([a-z]+)`\s+\|/gm)].map((m) => m[1]).sort(),
    actions.sort(),
  );
  // Modes the embed itself adds to the block's own.
  for (const mode of ["loading", "error", "preorder", "alert", "native"])
    assert.ok(
      script.includes('"' + mode + '"') && guide.includes("`" + mode + "`"),
    );
  // Every stable hook in the guide exists in the block's markup.
  const hooks = [
    ...section("Data attributes").matchAll(/`\[(data-[a-z]+)\]`/g),
  ].map((m) => m[1]);
  assert.ok(hooks.length >= 10);
  for (const hook of hooks)
    if (hook !== "data-prestockit-card")
      assert.match(block, new RegExp("[\\s<]" + hook + "[\\s=>]"), hook);
  // What the embed depends on in the block, as the guide says.
  for (const part of ["[data-receipt]", "[role=status]", "dataset.mounted"])
    assert.ok(script.includes(part), part);
  for (const member of [
    "el.state",
    "el.variant",
    "el.update",
    "el.submit",
    "el.withdraw",
  ])
    assert.ok(script.includes(member), member);
});

test("the theme editor settings carry the names the guide uses", () => {
  const words = JSON.parse(read("locales/en.default.schema.json")).developer;
  assert.equal(schema.target, "body");
  assert.deepEqual(
    schema.settings.map((setting) => setting.id ?? setting.type),
    ["paragraph", "style", "events"],
  );
  assert.deepEqual(
    schema.settings[1].options.map((option) => option.value),
    ["properties", "unstyled"],
  );
  assert.equal(schema.settings[1].default, "properties");
  assert.equal(schema.settings[2].default, true);
  const steps = section("Switch it on");
  for (const label of [
    words.name,
    words.style.label,
    words.style.properties,
    words.style.unstyled,
    words.events.label,
  ])
    assert.ok(steps.includes("**" + label + "**"), label);
  // The guide points at the list of checks that need a real browser.
  assert.ok(guide.includes("(verification/theme-developer.md)"));
});
