import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { readFileSync } from "node:fs";
import request from "supertest";
import { SignJWT } from "jose";
import { client } from "./shop.js";
import { build } from "./server.js";
import { vault } from "./db.js";
import { recipientDigest } from "./alerts.js";

const shop = "qa.myshopify.com",
  other = "other.myshopify.com",
  address = "buyer@example.test";
async function fixture() {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: Buffer.alloc(32).toString("base64"),
    SHOPIFY_API_KEY: "test",
    SHOPIFY_API_SECRET: "test",
    APP_URL: "https://example.org",
  };
  const api = client(env);
  const user = {
    id: "7",
    account_owner: true,
    email_verified: true,
    email: "owner@example.test",
    first_name: "QA",
    last_name: "Owner",
  };
  api.auth.tokenExchange = async () => ({
    session: {
      shop,
      isOnline: true,
      accessToken: "test",
      onlineAccessInfo: {
        associated_user: user,
        associated_user_scope:
          "read_inventory,write_products,write_purchase_options",
      },
    },
  });
  const { app, d } = build(env, () => api);
  const token = await new SignJWT({
    dest: "https://" + shop,
    iss: "https://" + shop + "/admin",
    sub: "7",
    aud: "test",
  })
    .setProtectedHeader({ alg: "HS256" })
    .setExpirationTime("2m")
    .sign(new TextEncoder().encode("test"));
  const post = (body) =>
    request(app)
      .post("/admin")
      .set("Authorization", "Bearer " + token)
      .send(body);
  const v = vault(Buffer.alloc(32));
  for (const tenant of [shop, other]) {
    d.run("insert into stores(shop) values(?)", tenant);
    for (const id of ["1", "2", "3"]) {
      d.run(
        "insert into items(shop,id,title,stock,url) values(?,?,?,?,?)",
        tenant,
        id,
        "Hat " + id,
        0,
        "https://example.org",
      );
      const email = id === "3" ? "other@example.test" : address;
      d.run(
        "insert into alerts(shop,id,recipient,email,code,created) values(?,?,?,?,?,?)",
        tenant,
        id,
        recipientDigest(env.DATA_KEY, tenant, email),
        v.seal(tenant, email),
        "private-" + tenant + id,
        Date.now(),
      );
    }
  }
  return {
    post,
    d,
    user,
    list: (body = {}) => post({ action: "alertRecords", ...body }),
  };
}
test("PS-11-13 owner lookup uses exact scoped address and variant, no search against removed email or stale data", async () => {
  const { list, d, user } = await fixture();
  const hit = await list({
    email: "  BUYER@example.test ",
    variant: "2",
    state: "pending",
    shop: other,
  }).expect(200);
  assert.match(hit.headers["cache-control"], /no-store/);
  assert.deepEqual(
    hit.body.records.map((x) => x.id),
    ["2"],
  );
  assert.doesNotMatch(hit.text, /private-|recipient|other@example/);
  await list({ email: "buyer%" }).expect(400);
  await list({ state: "all or 1=1" }).expect(400);
  await list({ variant: "0 or 1=1" }).expect(400);
  d.run(
    "update alerts set sent=?,email='' where shop=? and id='2'",
    Date.now(),
    shop,
  );
  d.run("update alerts set created=1 where shop=? and id='3'", shop);
  assert.equal((await list({ email: address })).body.records.length, 1);
  const terminal = await list({ state: "accepted" }).expect(200);
  assert.equal(terminal.body.records.length, 1);
  assert.equal(terminal.body.records[0].email, null);
  assert.ok(!terminal.body.records[0].removal);
  assert.equal((await list()).body.records.length, 2);
  user.account_owner = false;
  await list({ email: address }).expect(403);
});
test("PS-11-13/PS-16-04 only verified owner removes one explicitly confirmed untouched generation", async () => {
  const { list, d, post, user } = await fixture();
  const item = (await list({ variant: "1" })).body.records[0];
  assert.ok(item.removal);
  const remove = { action: "stopAlert", ...item.removal };
  await post(remove).expect(400);
  remove.confirm = true;
  user.account_owner = false;
  await post(remove).expect(403);
  user.account_owner = true;
  await post({ ...remove, proof: "a".repeat(43) }).expect(409);
  d.run("update alerts set code='renewed' where shop=? and id='1'", shop);
  await post(remove).expect(409);
  const fresh = (await list({ variant: "1" })).body.records[0].removal;
  assert.equal(d.one("select count(*) n from alerts").n, 6);
  const stopped = await post({ ...remove, ...fresh }).expect(200);
  assert.deepEqual(stopped.body, { removed: true });
  await post({ ...remove, ...fresh }).expect(409);
  assert.deepEqual(
    d
      .all("select id from alerts where shop=? order by id", shop)
      .map((x) => x.id),
    ["2", "3"],
  );
  assert.equal(d.one("select count(*) n from alerts where shop=?", other).n, 3);
  assert.equal(d.one("select count(*) n from waitlist_withdrawals").n, 0);
});
test("PS-11-13 sending, uncertain and previously submitted requests refuse removal even after an owner read", async () => {
  const { list, d, post } = await fixture();
  const remove = (await list({ variant: "1" })).body.records[0].removal;
  d.run(
    "insert into mail_jobs(shop,job,kind,alert_code,state,started,updated) values(?,'job','restock',?,'processing',?,?)",
    shop,
    "private-" + shop + "1",
    Date.now(),
    Date.now(),
  );
  for (const state of [
    "processing",
    "uncertain",
    "retry",
    "accepted",
    "bounced",
  ]) {
    d.run("update mail_jobs set state=? where shop=?", state, shop);
    assert.ok(!(await list({ variant: "1" })).body.records[0].removal);
    await post({ action: "stopAlert", ...remove, confirm: true }).expect(409);
  }
  assert.equal(d.one("select count(*) n from alerts").n, 6);
});
async function panel(t, handler) {
  const w = new JSDOM(readFileSync("admin.html", "utf8"), {
    runScripts: "outside-only",
  }).window;
  t.after(() => {
    w.document.getElementById("alertPanel").ontoggle = null;
    w.close();
  });
  w.shopify = { idToken: async () => "verified" };
  const el = (id) => w.document.getElementById(id);
  const calls = [];
  const response = (body) => ({ ok: true, json: async () => body });
  w.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (body.action === "load")
      return response({
        canViewAlerts: true,
        items: [],
        stats: {},
        theme: "https://example.org",
        billing: { allowed: true, mode: "Test" },
      });
    calls.push(body);
    return handler(body, response);
  };
  await w.eval(w.document.querySelector('script[type="module"]').textContent);
  el("alertPanel").open = true;
  await new Promise((r) => setTimeout(r, 35));
  return { w, el, calls };
}
const wait = () => new Promise((r) => setImmediate(r));
test("PS-11-13 filters reset pagination and removal requires confirmation. Hiding clears addresses, filters and actions", async (t) => {
  const { w, el, calls } = await panel(t, (body, ok) =>
    body.action === "stopAlert"
      ? ok({ removed: true })
      : ok({
          records: [
            {
              title: "Tee",
              id: "1",
              email: address,
              status: "Waiting",
              created: 1234,
              removal: { sequence: 1, proof: "abc", until: 100 },
            },
          ],
          next: 14,
        }),
  );
  el("alertEmail").value = address;
  el("alertVariant").value = "1";
  el("alertState").value = "pending";
  el("alertFilters").dispatchEvent(new w.Event("submit", { cancelable: true }));
  await wait();
  el("alertNext").click();
  await wait();
  assert.deepEqual(calls.at(-1), {
    action: "alertRecords",
    email: address,
    variant: "1",
    state: "pending",
    before: 14,
  });
  const buttons = () => [...el("alertRows").querySelectorAll("button")];
  buttons()[0].click();
  assert.equal(calls.length, 3);
  buttons()
    .find((b) => b.textContent === "Keep alert")
    .click();
  assert.equal(calls.length, 3);
  buttons()[0].click();
  const sure = buttons().find((b) => b.textContent === "Confirm removal");
  sure.click();
  sure.click();
  await wait();
  assert.equal(calls.filter((c) => c.action === "stopAlert").length, 1);
  assert.equal(calls[3].confirm, true);
  assert.ok(!calls[3].email);
  assert.match(el("alertStatus").textContent, /removed/i);
  w.dispatchEvent(new w.Event("pagehide"));
  assert.equal(el("alertEmail").value, "");
  assert.equal(el("alertRows").textContent, "");
});
test("PS-11-13 late personal responses are dropped after the owner changes a filter or closes the view", async (t) => {
  let reply;
  const { w, el } = await panel(
    t,
    (_, ok) =>
      new Promise((r) => {
        reply = () => r(ok({ records: [{ email: address, created: 1 }] }));
      }),
  );
  el("alertEmail").dispatchEvent(new w.Event("input", { bubbles: true }));
  reply();
  await wait();
  assert.equal(el("alertRows").textContent, "");
});
test("PS-11-13 an uncertain removal clears sensitive data and never claims success or automatically retries", async (t) => {
  const { el, calls } = await panel(t, (body, ok) => {
    if (body.action === "stopAlert") throw Error("network");
    return ok({
      records: [
        {
          title: "Tee",
          id: "1",
          email: address,
          status: "Waiting",
          created: 1234,
          removal: { sequence: 1, proof: "abc", until: 100 },
        },
      ],
    });
  });
  el("alertRows").querySelector("button").click();
  Array.from(el("alertRows").querySelectorAll("button"))
    .find((b) => b.textContent === "Confirm removal")
    .click();
  await wait();
  assert.match(el("alertStatus").textContent, /confirm/i);
  assert.doesNotMatch(el("alertRows").textContent, /buyer/);
  assert.equal(calls.length, 2);
});

test("PS-11-13 only the owner can dismiss signup notices", async () => {
  const { post, user } = await fixture();
  const body = {
    action: "reviewSignups",
    cursor: "212f355d-8d2b-4610-b361-c14692c00321",
  };
  await post(body).expect(200);
  await post({ ...body, cursor: "invalid" }).expect(400);
  user.account_owner = false;
  await post(body).expect(403);
});
