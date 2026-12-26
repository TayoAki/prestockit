import { test } from "node:test";
import assert from "node:assert/strict";
import { drill } from "./incident-drill.mjs";
test("PS-16-20 local exercise contains access, preserves safe evidence and applies erasure before recovery", async () => {
  const result = await drill();
  assert.equal(result.state, "local_drill_passed");
  assert.equal(result.restoration, "operator_approval_required");
  assert.equal(result.notification, "exercise_only_unsent");
  assert.match(result.evidence, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(result), /@|\.myshopify|address|token/);
  for (const env of ["staging", "production"])
    await assert.rejects(drill(env), /environment_denied/);
});
