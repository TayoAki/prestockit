import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { verifyReportMail } from "./verify-report-mail.mjs";
const env = {
  NODE_ENV: "staging",
  RAILWAY_SERVICE_NAME: "prestockit",
  RAILWAY_ENVIRONMENT_NAME: "staging",
  APP_URL: "https://prestockit-staging.up.railway.app",
  ACCEPTANCE_MODE: "test",
  QA_INBOX: "qa@example.test",
  MAIL_FROM: "QA <qa@alerts.prestockit.com>",
  RESEND_API_KEY: "re_fake_for_tests",
  DB_PATH: "/never/open/a/database.db",
};
const approved = createHash("sha256").update(env.QA_INBOX).digest("hex");
function setup(t) {
  t.mock.timers.enable({
    apis: ["Date"],
    now: Date.parse("2026-12-26T18:00:00Z"),
  });
  const outbound = t.mock.method(globalThis, "fetch", () => {
    throw Error("no external transport");
  });
  t.after(() => assert.equal(outbound.mock.callCount(), 0));
  const seen = [];
  const transport = async (url, init) => {
    seen.push({
      url,
      key: init.headers["Idempotency-Key"],
      body: JSON.parse(init.body),
    });
    return Response.json({ id: "private-receipt-" + seen.length });
  };
  return { seen, transport };
}
const mode = "--send-approved-three";
test("the preflight renders and checks all envelopes without delivery", async (t) => {
  const { seen, transport } = setup(t);
  assert.deepEqual(
    await verifyReportMail(env, "--check", approved, transport),
    { ready: true, checked: 3, attempted: 0, accepted: 0 },
  );
  assert.equal(seen.length, 0);
});
test("only two empty reports and one sanitized French preview can leave for one approved inbox", async (t) => {
  const { seen, transport } = setup(t);
  const result = await verifyReportMail(env, mode, approved, transport);
  assert.deepEqual(result, {
    ready: true,
    checked: 3,
    attempted: 3,
    accepted: 3,
  });
  assert.equal(seen.length, 3);
  assert.equal(new Set(seen.map((r) => r.key)).size, 3);
  for (const { body, url } of seen) {
    assert.equal(url, "https://api.resend.com/emails");
    assert.deepEqual(body.to, [env.QA_INBOX]);
    assert.deepEqual(Object.keys(body).sort(), [
      "from",
      "html",
      "subject",
      "text",
      "to",
    ]);
    assert.doesNotMatch(
      body.html + body.text,
      /https?:|href|onclick|qaOnly|\{\{|@|switched on|<\/?a\b/i,
    );
  }
  for (const [i, kind] of ["Weekly", "Monthly"].entries()) {
    assert.match(seen[i].body.subject, new RegExp(kind + " summary"));
    assert.match(seen[i].body.text, /No recurring summaries/);
    assert.match(seen[i].body.text, /Preorder orders: 0/);
    assert.match(seen[i].body.text, /Buyers waiting now: 0/);
  }
  assert.match(seen[2].body.subject, /Aperçu en français/);
  assert.match(seen[2].body.html, /lang="fr"/);
  assert.match(seen[2].body.html, /Taille M/);
  t.mock.timers.setTime(Date.parse("2026-12-27T14:59:00Z"));
  await verifyReportMail(
    { ...env, DATA_KEY: "changed" },
    mode,
    approved,
    transport,
  );
  assert.deepEqual(seen.slice(0, 3), seen.slice(3));
});
test("bad targets, wrong recipient, live agreement and replay attempts are refused", async (t) => {
  const { seen, transport } = setup(t);
  for (const patch of [
    { NODE_ENV: "production" },
    { MERCHANT_ACCESS: "enabled" },
    { RAILWAY_SERVICE_NAME: "other" },
    { RAILWAY_ENVIRONMENT_NAME: "production" },
    { APP_URL: "https://app.prestockit.com" },
    { APP_URL: "", SHOPIFY_APP_URL: "https://unknown.invalid" },
    { ACCEPTANCE_MODE: "live" },
    { SIGNUDOC_MODE: "approved" },
    { LOCAL_QA_INBOX: "1" },
    { QA_INBOX: "unapproved@example.test" },
    { QA_INBOX: "qa@example.test,other@example.test" },
    { QA_INBOX: "" },
    { QA_INBOX: undefined },
    { RESEND_API_KEY: "" },
    { MAIL_FROM: "QA <test@other.example>" },
  ])
    await assert.rejects(
      verifyReportMail({ ...env, ...patch }, mode, approved, transport),
    );
  await assert.rejects(verifyReportMail(env, mode, "", transport));
  await assert.rejects(verifyReportMail(env, "--other", approved, transport));
  for (const timestamp of ["2026-12-26T17:29:59Z", "2026-12-27T15:00:00Z"]) {
    t.mock.timers.setTime(Date.parse(timestamp));
    await assert.rejects(verifyReportMail(env, mode, approved, transport));
  }
  assert.equal(seen.length, 0);
});
test("provider failure stops on the first uncertain result without returning any private response", async (t) => {
  const { seen, transport } = setup(t);
  const result = await verifyReportMail(
    env,
    mode,
    approved,
    async (...args) => {
      if (seen.length === 1) throw Error("private-receipt-2 " + env.QA_INBOX);
      return transport(...args);
    },
  );
  assert.deepEqual(result, {
    ready: false,
    attempted: 2,
    accepted: 1,
    stopped: true,
  });
  assert.equal(seen.length, 1);
});
