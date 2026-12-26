import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { writeFileSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JSDOM } from "jsdom";
import request from "supertest";
import { SignJWT } from "jose";
import { build } from "./server.js";
import { client } from "./shop.js";
import { agreements, signingGate } from "./agreement.js";
import { database, vault } from "./db.js";
const shop = "one.myshopify.com",
  owner = { id: "7", name: "Synthetic Owner", email: "owner@example.test" };
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "agreement-")),
    path = join(dir, "file.pdf");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pdf = "%PDF-1.7 test fixture";
  writeFileSync(path, pdf);
  const env = {
    SIGNUDOC_MODE: "qa",
    SIGNUDOC_URL: "http://127.0.0.1:3219",
    SIGNUDOC_API_KEY: "sdk_" + "x".repeat(43),
    SIGNUDOC_OPERATOR_NAME: "Synthetic Operator",
    SIGNUDOC_OPERATOR_EMAIL: "operator@example.test",
    SIGNUDOC_PAGE: 1,
    SIGNUDOC_PDF: path,
    SIGNUDOC_SHA256: createHash("sha256").update(pdf).digest("hex"),
    SIGNUDOC_VERSION: "test1",
  };
  const d = database(":memory:"),
    v = vault(Buffer.alloc(32));
  return { env, d, v };
}
test("production requires approved signing configuration, pinned PDF and secure origin", (t) => {
  const { env, d, v } = fixture(t);
  for (const bad of [
    { NODE_ENV: "production" },
    { ...env, NODE_ENV: "production" },
    { ...env, SIGNUDOC_MODE: "approved", SIGNUDOC_PERMITTED_USE: "confirmed" },
    { ...env, SIGNUDOC_SHA256: "x" },
    { ...env, SIGNUDOC_URL: "https://external.example.org" },
  ])
    assert.throws(() => agreements(bad, d, v));
});
test("SignuDoc requires both signatures, bound identities, tenant, revision and receipts", async (t) => {
  const { env, d, v } = fixture(t);
  let remote,
    keys = [];
  const api = async (url, opts) => {
    assert.equal(opts.redirect, "error");
    if (opts.method === "POST") {
      keys.push(opts.headers["Idempotency-Key"]);
      if (keys.length === 1) throw Error("lost");
      const x = JSON.parse(opts.body.get("data"));
      assert.equal(x.signers[0].email, owner.email);
      assert.equal(x.signers[1].email, env.SIGNUDOC_OPERATOR_EMAIL);
      assert.equal(x.fields.length, 6);
      remote = {
        ...x,
        object: "envelope",
        pageCount: 1,
        copyRecipients: [],
        delivery: "email",
        status: "sent",
        id: randomUUID(),
        signers: x.signers.map((s, i) => ({
          ...s,
          id: randomUUID(),
          role: "signer",
          step: i + 1,
          status: "pending",
        })),
      };
    } else assert.ok(url.endsWith(remote.id));
    return Response.json(remote);
  };
  const a = agreements(env, d, v, api);
  const run = (action, body) => a.handle(shop, { owner }, action, body);
  const { agreement } = await run("load"),
    body = { revision: agreement.revision, authorized: true, signer: "forged" };
  await assert.rejects(run("agreementStart", { ...body, authorized: false }));
  await assert.rejects(run("agreementStart", { ...body, revision: "stale" }));
  await assert.rejects(run("agreementStart", body), /lost/);
  assert.equal((await run("agreementStart", body)).agreement.state, "merchant");
  assert.equal(keys[0], keys[1]);
  assert.equal((await run("agreementStart", body)).agreement.state, "merchant");
  assert.equal(keys.length, 2);
  remote.metadata.shop = "two.myshopify.com";
  await assert.rejects(run("load"));
  remote.metadata.shop = shop;
  const signed = { signedAt: new Date().toISOString(), status: "signed" };
  Object.assign(remote.signers[0], signed);
  assert.equal((await run("load")).agreement.state, "operator");
  remote.status = "completed";
  remote.completedAt = signed.signedAt;
  await assert.rejects(run("load"));
  Object.assign(remote.signers[1], signed);
  await assert.rejects(run("load"));
  remote.files = { certificate: "certificate", signed: "pdf" };
  remote.signers[1].email = owner.email;
  await assert.rejects(run("load"));
  remote.signers[1].email = env.SIGNUDOC_OPERATOR_EMAIL;
  assert.equal(a.accepted(shop), false);
  assert.equal((await run("load")).agreement.state, "completed");
  assert.ok(a.accepted(shop));
  assert.equal(a.accepted("two.myshopify.com"), false);
  assert.equal(
    agreements({ ...env, SIGNUDOC_VERSION: "next" }, d, v, api).accepted(shop),
    false,
  );
  const row = d.one("select evidence from agreements");
  assert.ok(!row.evidence.includes(owner.email));
  assert.equal(v.open(shop, row.evidence).receipt.signatures.length, 2);
});
test("verified Shopify identity gates admin, storefront and worker without touching offline credentials", async (t) => {
  const { env } = fixture(t);
  Object.assign(env, {
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32).toString("base64"),
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    APP_URL: "https://example.org",
  });
  const api = client(env),
    dest = "https://" + shop;
  const token = await new SignJWT({
    dest,
    iss: dest + "/admin",
    aud: "fixture",
    sub: owner.id,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("2m")
    .sign(new TextEncoder().encode("fixture"));
  const user = {
    ...owner,
    account_owner: false,
    email_verified: true,
    first_name: "QA",
    last_name: "Test",
  };
  api.auth.tokenExchange = async (opts) => {
    assert.match(opts.requestedTokenType, /:online-access-token$/);
    return {
      session: {
        shop,
        isOnline: true,
        accessToken: "test",
        onlineAccessInfo: {
          associated_user: user,
          associated_user_scope:
            "write_products,write_purchase_options,read_inventory",
        },
      },
    };
  };
  api.utils.validateHmac = async () => true;
  const { app, d, work } = build(env, () => api);
  const post = (action, rest = {}) =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + token)
      .send({ action, ...rest });
  assert.equal((await post("load")).body.agreement.canSign, false);
  await post("agreementStart", { authorized: true }).expect(403);
  user.account_owner = true;
  const info = (await post("load")).body.agreement;
  assert.equal(info.canSign, true);
  await post("agreementPDF", { revision: info.revision })
    .expect("Content-Type", "application/pdf")
    .expect(200);
  await post("agreementPDF", { revision: "wrong" }).expect(403);
  user.email_verified = false;
  await post("agreementPDF", { revision: info.revision }).expect(403);
  assert.equal((await post("load")).body.agreement.canSign, false);
  for (const action of ["sync", "publish", "protect", "pause", "restore"])
    await post(action, { accepted: true }).expect(403);
  await request(app)
    .post("/proxy/status?shop=" + shop)
    .send({ id: "1" })
    .expect(200, {});
  await request(app)
    .post("/proxy/subscribe?shop=" + shop)
    .send({ id: "1" })
    .expect(403);
  assert.equal(d.one("select count(*) n from stores").n, 0);
  d.run("insert into stores(shop) values(?)", shop);
  await work();
  assert.equal(d.one("select dirty from stores").dirty, 1);
});
test("onboarding requires explicit authority and shows countersignature status", async () => {
  const w = new JSDOM(readFileSync("admin.html", "utf8"), {
    runScripts: "outside-only",
  }).window;
  const el = (id) => w.document.getElementById(id);
  w.shopify = { idToken: async () => "test" };
  const sent = [];
  w.fetch = async (_, opts) => {
    sent.push(JSON.parse(opts.body));
    return {
      ok: true,
      json: async () => ({
        agreement: {
          shop,
          revision: "pinned",
          version: "v1",
          state: sent.length === 1 ? "ready" : "operator",
          canSign: true,
        },
      }),
    };
  };
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  assert.ok(el("dashboard").hidden && el("invite").disabled);
  el("authorized").click();
  el("invite").click();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent[1], {
    action: "agreementStart",
    authorized: true,
    revision: "pinned",
  });
  assert.match(el("agreementStatus").textContent, /countersign/);
  assert.ok(el("invite").hidden && !el("refreshAgreement").hidden);
  w.close();
});
test("approved agreement files are scoped to named stores without fallback", (t) => {
  const { env, d, v } = fixture(t);
  const approved = {
    ...env,
    NODE_ENV: "production",
    SIGNUDOC_MODE: "approved",
    SIGNUDOC_PERMITTED_USE: "confirmed",
    SIGNUDOC_URL: "https://example.org",
  };
  assert.throws(() => signingGate(approved, d, v));
  const gate = signingGate(
    {
      ...approved,
      SIGNUDOC_SHOPS: JSON.stringify({
        [shop]: {
          pdf: env.SIGNUDOC_PDF,
          sha256: env.SIGNUDOC_SHA256,
          version: "v1",
          page: 1,
        },
      }),
    },
    d,
    v,
  );
  assert.ok(gate.forShop(shop));
  assert.equal(gate.forShop("another.myshopify.com"), undefined);
  assert.equal(gate.accepted("another.myshopify.com"), false);
});
test("delivery rehearsal only accepts the fixed shop, recipients and nonbinding file, and cannot grant access", async (t) => {
  const { env, d, v } = fixture(t);
  Object.assign(env, {
    NODE_ENV: "staging",
    SIGNUDOC_MODE: "delivery-test",
    SIGNUDOC_URL: "https://sign.prestockit.com",
    SIGNUDOC_PERMITTED_USE: "confirmed",
    SIGNUDOC_OPERATOR_NAME: "UGCMediakits QA",
    QA_INBOX: "test@example.test",
    SIGNUDOC_VERSION: "delivery-test-v1",
    SIGNUDOC_PAGE: "1",
    SIGNUDOC_PDF: "review/signudoc/delivery-test.pdf",
    SIGNUDOC_SHA256:
      "a2d6c11d1852a726eefdecdfab010a882b34a7468d9e32913b9c2537c58a5d42",
  });
  for (const override of [
    { NODE_ENV: "production" },
    { SIGNUDOC_SHA256: "bad" },
    { SIGNUDOC_URL: "https://example.org" },
    { SIGNUDOC_PERMITTED_USE: "" },
  ])
    assert.throws(() => agreements({ ...env, ...override }, d, v));
  const testShop = "themelizard.myshopify.com";
  let calls = 0;
  const a = agreements(env, d, v, async (url, opts) => {
    calls++;
    const x = JSON.parse(opts.body.get("data"));
    assert.deepEqual(
      x.signers.map((s) => s.email),
      [env.QA_INBOX, env.SIGNUDOC_OPERATOR_EMAIL],
    );
    assert.match(x.title, /Nonbinding test/);
    const ts = new Date().toISOString();
    return Response.json({
      ...x,
      id: randomUUID(),
      object: "envelope",
      delivery: "email",
      pageCount: 1,
      copyRecipients: [],
      status: "completed",
      completedAt: ts,
      files: { signed: "pdf", certificate: "cert" },
      signers: x.signers.map((s, i) => ({
        ...s,
        id: randomUUID(),
        step: i + 1,
        status: "signed",
        signedAt: ts,
        role: "signer",
      })),
    });
  });
  const body = { revision: a.revision, authorized: true };
  await assert.rejects(a.handle(shop, { owner }, "agreementStart", body));
  for (let i = 0; i < 2; i++)
    assert.equal(
      (await a.handle(testShop, { owner }, "agreementStart", body)).agreement
        .state,
      "test_complete",
    );
  assert.equal(calls, 1);
  assert.equal(a.accepted(testShop), false);
});
test("electronic acceptance binds the shop, owner, text, time and environment", (t) => {
  const { d, v } = fixture(t),
    target = "themelizard.myshopify.com";
  const env = { NODE_ENV: "staging", ACCEPTANCE_MODE: "test" };
  const gate = signingGate(env, d, v),
    contract = gate.forShop(target);
  assert.equal(gate.forShop(shop), undefined);
  const start = (body, staff = { owner }) =>
    contract.handle(target, staff, "agreementStart", body).agreement;
  const body = {
    authorized: true,
    revision: contract.revision,
    reviewedShop: target,
  };
  assert.equal(start(body, {}).canSign, false);
  assert.equal(start({ ...body, authorized: "true" }).stale, true);
  assert.equal(start({ ...body, revision: "old" }).stale, true);
  assert.equal(start({ ...body, reviewedShop: shop }).stale, true);
  assert.equal(start({ ...body, reviewedShop: undefined }).stale, true);
  assert.equal(gate.accepted(target), false);
  assert.equal(gate.receipt(target), undefined);
  assert.equal(start({ ...body, ownerId: "999", shop }).state, "completed");
  assert.equal(gate.accepted(target), true);
  assert.equal(gate.accepted(shop), false);
  const row = d.one("SELECT * FROM agreements");
  const receipt = v.open(target, row.evidence);
  assert.deepEqual(gate.receipt(target), {
    ...receipt.bundle,
    completed: row.completed,
    revision: contract.revision,
    shop: target,
  });
  assert.equal(gate.receipt(shop), undefined);
  assert.equal(receipt.ownerId, owner.id);
  assert.equal(receipt.bundle.documents.length, 3);
  assert.equal(receipt.at, row.completed);
  assert.throws(() => v.open(shop, row.evidence));
  start(body);
  assert.deepEqual(d.one("SELECT * FROM agreements"), row);
  assert.throws(() => signingGate({ ...env, NODE_ENV: "production" }, d, v));
  assert.throws(() =>
    signingGate({ NODE_ENV: "production", ACCEPTANCE_MODE: "live" }, d, v),
  );
  d.run("UPDATE agreements SET completed=0");
  assert.equal(gate.accepted(target), false);
  assert.equal(gate.receipt(target), undefined);
});
test("Agree & Continue displays three readable documents and requires an explicit owner action", async (t) => {
  const { d, v } = fixture(t);
  const target = "themelizard.myshopify.com";
  const gate = signingGate(
    { NODE_ENV: "staging", ACCEPTANCE_MODE: "test" },
    d,
    v,
  );
  const w = new JSDOM(readFileSync("admin.html", "utf8"), {
    runScripts: "outside-only",
  }).window;
  t.after(() => w.close());
  const el = (id) => w.document.getElementById(id);
  w.shopify = { idToken: async () => "fixture" };
  let staff = {},
    calls = 0;
  w.fetch = async (_, opts) => {
    const body = JSON.parse(opts.body);
    calls++;
    const result = gate
      .forShop(target)
      .handle(target, staff, body.action, body);
    return {
      ok: true,
      json: async () =>
        result.agreement.state === "completed"
          ? { items: [], billing: { allowed: true, mode: "Test" } }
          : result,
    };
  };
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  assert.ok(el("authority").hidden && el("invite").hidden);
  staff = { owner };
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  el("refreshAgreement").click();
  await tick();
  assert.ok(
    el("dashboard").hidden &&
      el("invite").disabled &&
      el("agreementPDF").hidden,
  );
  assert.equal(el("invite").textContent, "Agree & Continue");
  const panels = [...el("documents").querySelectorAll("details")];
  assert.equal(panels.length, 3);
  for (const panel of panels) {
    panel.querySelector("summary").click();
    assert.ok(panel.open && panel.textContent.length > 800);
  }
  el("invite").click();
  await tick();
  assert.equal(calls, 2);
  el("authorized").click();
  el("invite").click();
  await tick();
  assert.equal(calls, 3);
  assert.ok(gate.accepted(target));
  assert.ok(el("agreement").hidden && !el("dashboard").hidden);
});
test("production requires the current reviewed text and cannot use a test receipt", async (t) => {
  const { d, v } = fixture(t),
    target = "themelizard.myshopify.com";
  const { acceptanceReview } = await import("./agreement.js");
  const qa = signingGate(
    { NODE_ENV: "staging", ACCEPTANCE_MODE: "test" },
    d,
    v,
  ).forShop(target);
  qa.handle(target, { owner }, "agreementStart", {
    revision: qa.revision,
    reviewedShop: target,
    authorized: true,
  });
  const { revision, bundle } = acceptanceReview();
  assert.equal(bundle.qa, false);
  const live = signingGate(
    {
      NODE_ENV: "production",
      ACCEPTANCE_MODE: "live",
      APPROVED_AGREEMENT_SHA256: revision,
    },
    d,
    v,
  );
  assert.equal(live.accepted(target), false);
  const contract = live.forShop(target);
  assert.equal(
    contract.handle(target, { owner }, "agreementStart", {
      revision: qa.revision,
      reviewedShop: target,
      authorized: true,
    }).agreement.stale,
    true,
  );
  contract.handle(target, { owner }, "agreementStart", {
    revision,
    reviewedShop: target,
    authorized: true,
  });
  assert.ok(live.accepted(target));
  assert.equal(live.receipt(target).qa, false);
  assert.equal(live.receipt(target).revision, revision);
  assert.equal(live.accepted(shop), false);
});

test("only a verified owner may page through their own retained requests", async (t) => {
  const env = {};
  Object.assign(env, {
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32).toString("base64"),
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    APP_URL: "https://example.org",
  });
  const api = client(env),
    dest = "https://" + shop;
  const token = await new SignJWT({
    dest,
    iss: dest + "/admin",
    aud: "fixture",
    sub: owner.id,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("2m")
    .sign(new TextEncoder().encode("fixture"));
  const user = {
    ...owner,
    account_owner: false,
    email_verified: true,
    first_name: "QA",
    last_name: "Test",
  };
  api.auth.tokenExchange = async (opts) => {
    assert.match(opts.requestedTokenType, /:online-access-token$/);
    return {
      session: {
        shop,
        isOnline: true,
        accessToken: "test",
        onlineAccessInfo: {
          associated_user: user,
          associated_user_scope:
            "write_products,write_purchase_options,read_inventory",
        },
      },
    };
  };
  api.utils.validateHmac = async () => true;
  const { app, d, work } = build(env, () => api);
  const post = (action, rest = {}) =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + token)
      .send({ action, ...rest });

  const v = vault(Buffer.alloc(32));
  for (const tenant of [shop, "second.myshopify.com"]) {
    d.run("insert into stores(shop) values(?)", tenant);
    d.run(
      "insert into items(shop,id,title) values(?,?,?)",
      tenant,
      "1",
      tenant,
    );
    for (let i = 0; i < 26; i++)
      d.run(
        "insert into alerts(shop,id,recipient,email,created) values(?,?,?,?,?)",
        tenant,
        "1",
        String(i),
        v.seal(tenant, "qa" + i + "@example.test"),
        Date.now(),
      );
  }
  await post("alertRecords").expect(403);
  user.account_owner = true;
  user.email_verified = false;
  await post("alertRecords").expect(403);
  user.email_verified = true;
  await post("alertRecords", { before: -1 }).expect(400);
  const first = await post("alertRecords", {
    shop: "second.myshopify.com",
  }).expect(200);
  assert.match(first.headers["cache-control"], /no-store/);
  assert.equal(first.body.records.length, 25);
  assert.ok(
    first.body.records.every(
      (r) => r.title === shop && !r.recipient && !r.code,
    ),
  );
  const last = await post("alertRecords", { before: first.body.next }).expect(
    200,
  );
  assert.equal(last.body.next, null);
  assert.equal(last.body.records.length, 1);
  assert.equal(last.body.records[0].email, "qa0@example.test");
  d.run(
    "UPDATE alerts SET sent=?,email='' WHERE shop=? AND recipient=?",
    Date.now(),
    shop,
    "25",
  );
  d.run(
    "UPDATE alerts SET attempt=7,email='' WHERE shop=? AND recipient=?",
    shop,
    "24",
  );
  const cleared = await post("alertRecords").expect(200);
  assert.deepEqual(
    cleared.body.records.slice(0, 2).map((r) => [r.email, r.status]),
    [
      [null, "Email accepted"],
      [null, "Failed"],
    ],
  );
});
test("restock addresses appear on demand only, escape text and clear when closed", async (t) => {
  const w = new JSDOM(readFileSync("admin.html", "utf8"), {
    runScripts: "outside-only",
  }).window;
  t.after(() => w.close());
  const el = (id) => w.document.getElementById(id);
  w.shopify = { idToken: async () => "test" };
  const calls = [];
  w.fetch = async (_, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    return {
      ok: true,
      json: async () =>
        body.action === "load"
          ? {
              canViewAlerts: true,
              items: [],
              stats: {},
              theme: "https://example.org",
              billing: { allowed: true, mode: "Test" },
            }
          : {
              records: [
                {
                  email: "qa@example.test",
                  title: "<i>test</i>",
                  id: "1",
                  created: 1000,
                  status: "Waiting",
                },
              ],
              next: 2,
            },
    };
  };
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  assert.equal(calls.length, 1);
  assert.equal(el("alertPanel").hidden, false);
  assert.equal(el("alertRows").textContent, "");
  el("alertPanel").open = true;
  await new Promise((r) => w.setTimeout(r, 30));
  assert.equal(calls[1].action, "alertRecords");
  assert.equal(el("alertStatus").textContent, "Showing 1 request.");
  assert.match(el("alertRows").textContent, /qa@example.test/);
  assert.equal(el("alertRows").querySelector("i"), null);
  el("alertNext").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(calls[2].before, 2);
  el("alertPanel").open = false;
  await new Promise((r) => w.setTimeout(r, 30));
  assert.equal(el("alertRows").textContent, "");
});
test("product actions restrict selection to the authenticated resource and reject unrelated endpoints", async () => {
  const { planContext, inContext } = await import("./server.js");
  const item = {
    id: "45",
    product_gid: "gid://shopify/Product/67",
    url: "https://example.org",
  };
  const context = (resource, action = "publish") =>
    planContext({ resource, action, id: "45" });
  assert.ok(inContext(context(item.product_gid), item));
  assert.ok(inContext(context("gid://shopify/ProductVariant/45"), item));
  assert.equal(
    inContext(context("gid://shopify/ProductVariant/67"), item),
    false,
  );
  assert.equal(inContext(context("gid://shopify/Product/45"), item), false);
  for (const action of ["load", "alertRecords", "agreementStart"])
    assert.equal(context(item.product_gid, action), null);
  assert.equal(context("gid://shopify/Order/45"), null);
  const { app } = build({
    DATA_KEY: Buffer.alloc(32).toString("base64"),
    APP_URL: "https://example.org",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    DB_PATH: ":memory:",
  });
  await request(app)
    .options("/admin/plans")
    .expect("Access-Control-Allow-Origin", "*")
    .expect(204);
  await request(app)
    .post("/admin/plans")
    .send({ resource: item.product_gid, action: "sync" })
    .expect(401);
  await request(app)
    .post("/admin/plans")
    .send({ resource: item.product_gid, action: "alertRecords" })
    .expect(400);
});

test("extension CORS paths cannot expose other admin actions via case or slash aliases", async () => {
  const { app } = build({
    DATA_KEY: Buffer.alloc(32).toString("base64"),
    APP_URL: "https://example.org",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    DB_PATH: ":memory:",
  });
  for (const path of ["/admin/plans/", "/ADMIN/PLANS"]) {
    await request(app).post(path).send({ action: "alertRecords" }).expect(400);
    await request(app)
      .post(path)
      .send({
        resource: "gid://shopify/Product/67",
        action: "changeDate",
        id: "12",
      })
      .expect(401);
  }
});
