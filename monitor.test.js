import { test } from "node:test";
import assert from "node:assert/strict";
import { transition } from "./monitor.mjs";
test("monitor debounces outages and sends one recovery", () => {
  let count = 0;
  const alerts = [false, true, false, false, false, false, true, true].map(
    (ok) => {
      const { failures, notice } = transition(count, ok);
      count = failures;
      return notice;
    },
  );
  assert.deepEqual(alerts.map(Boolean), [
    false,
    false,
    false,
    false,
    true,
    false,
    true,
    false,
  ]);
  assert.match(alerts[4], /failed/);
  assert.match(alerts[6], /recovered/);
});

import { probe, watcher, sender } from "./watch.mjs";
test("external monitor rejects redirects, HTML and unhealthy JSON", async () => {
  for (const response of [
    new Response("ok"),
    Response.json({ ok: 0 }),
    Response.json({ ok: 1 }, { status: 503 }),
  ]) {
    assert.equal(await probe(async () => response), false);
  }
  assert.equal(
    await probe(async (_, opts) => {
      assert.equal(opts.redirect, "error");
      return Response.json({ ok: 1 });
    }),
    true,
  );
  assert.equal(
    await probe(async () => {
      throw Error();
    }),
    false,
  );
});
test("remote alert retries preserve idempotency and recovery order", async () => {
  const sent = [];
  const watch = watcher(
    sender(
      {
        MONITOR_TO: "qa@example.org",
        MONITOR_FROM: "test@example.org",
        MONITOR_KEY: "fixture",
      },
      async (_, opts) => {
        sent.push([opts.headers["Idempotency-Key"], opts.body]);
        return sent.length === 1
          ? new Response(null, { status: 503 })
          : Response.json({ id: "ok" });
      },
    ),
  );
  await watch(false);
  await watch(false);
  assert.equal(sent.length, 0);
  await assert.rejects(watch(false));
  await watch(true);
  await watch(true);
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0], sent[1]);
  assert.notEqual(sent[0][0], sent[2][0]);
  assert.match(sent[2][1], /recovered/);
});
