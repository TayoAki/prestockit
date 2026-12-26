// The registry's in-process events (features/README.md, "events").
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { featureRuntime, loadFeatures } from "../../registry.js";

function runtime(t, features, env = {}) {
  const lines = [];
  t.mock.method(console, "error", (...args) => lines.push(args.join(" ")));
  const loaded = features.map((feature) => ({ feature, name: feature.name }));
  const locks = [];
  const run = featureRuntime(loaded, {
    env,
    d: {},
    v: {},
    builtInActions: [],
    graphql: () => {},
    access: async () => "token",
    entitlement: async () => ({ allowed: true }),
    serial: async (shop, fn) => {
      locks.push(shop);
      return fn();
    },
    accepted: () => true,
    permitted: () => true,
  });
  return { run, lines, locks };
}
const shop = "demo.myshopify.com";

test("an event reaches every other enabled feature, with that feature's own context", async (t) => {
  const heard = [];
  const listener = (name, flag) => ({
    name,
    flag,
    events: {
      "thing.happened": (ctx, payload) =>
        heard.push([name, ctx.feature, ctx.shop, payload.n]),
    },
  });
  let emitter;
  const { run, locks } = runtime(
    t,
    [
      listener("on", "ON"),
      listener("off", "OFF"),
      listener("unflagged"),
      {
        name: "source",
        events: { "thing.happened": () => heard.push(["source"]) },
        webhooks: {
          "orders/paid": (ctx) => {
            emitter = ctx;
          },
        },
      },
    ],
    { ON: "1", OFF: "0" },
  );
  await run.webhook(run.topics("orders/paid"), shop, {}, {});
  // From a feature: everyone enabled but the emitter itself.
  assert.equal(emitter.emit(shop, "thing.happened", { n: 1 }), 2);
  assert.deepEqual(heard, [
    ["on", "on", shop, 1],
    ["unflagged", "unflagged", shop, 1],
  ]);
  // From built-in code: every enabled listener.
  heard.length = 0;
  assert.equal(run.emit(shop, "thing.happened", { n: 2 }), 3);
  assert.equal(heard.length, 3);
  // Unknown topics and malformed input go nowhere.
  assert.equal(run.emit(shop, "nobody.listens", {}), 0);
  assert.equal(run.emit(shop, "Not A Topic", {}), 0);
  assert.equal(run.emit(undefined, "thing.happened", {}), 0);
  assert.deepEqual(locks, []);
});

test("a failing listener never affects the emitter or the other listeners", async (t) => {
  const heard = [];
  const { run, lines } = runtime(t, [
    {
      name: "throws",
      events: {
        "thing.happened"() {
          throw new TypeError("buyer@example.test");
        },
      },
    },
    {
      name: "rejects",
      events: {
        "thing.happened": async () => {
          throw new RangeError("buyer@example.test");
        },
      },
    },
    { name: "works", events: { "thing.happened": () => heard.push("works") } },
  ]);
  assert.doesNotThrow(() => run.emit(shop, "thing.happened", {}));
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(heard, ["works"]);
  // Reported by feature and error class only.
  assert.deepEqual(lines.sort(), [
    "Feature event failed rejects RangeError",
    "Feature event failed throws TypeError",
  ]);
});

test("a listener's ctx.serial is the real lock, so its work waits for the emitter", async (t) => {
  let started;
  const { run, locks } = runtime(t, [
    {
      name: "worker",
      events: {
        "thing.happened"(ctx) {
          started = ctx.serial(ctx.shop, async () => "ran");
        },
      },
    },
  ]);
  run.emit(shop, "thing.happened", {});
  assert.equal(await started, "ran");
  assert.deepEqual(locks, [shop]);
});

test("the loader refuses a malformed events field", async () => {
  const load = async (body) => {
    const root = mkdtempSync(join(tmpdir(), "events-"));
    mkdirSync(join(root, "sample"));
    writeFileSync(
      join(root, "sample", "index.js"),
      `export default { name: "sample", ${body} };`,
    );
    return loadFeatures(root);
  };
  await assert.rejects(load("events: []"), /events must be an object/);
  await assert.rejects(
    load('events: { "NoDot": () => {} }'),
    /invalid event NoDot/,
  );
  await assert.rejects(
    load('events: { "a.b": "not a function" }'),
    /invalid event a\.b/,
  );
  const [{ feature }] = await load('events: { "a.b": () => {} }');
  assert.equal(typeof feature.events["a.b"], "function");
});
