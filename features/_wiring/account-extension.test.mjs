// account-ext -> cancellation: the extension's request module, unchanged,
// against the real /f/cancellation/account/* routes of a built app.
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import {
  createClient,
  createManager,
} from "../../extensions/prestockit-account/src/client.js";
import { manageLink } from "../cancellation/link.js";
import { customer, order, sessionToken, shop, wired } from "./fixture.mjs";

const APP = "https://test.invalid";
const gid = (id) => "gid://shopify/Order/" + id;

// The extension's fetch, carried to the app by supertest. Every header and
// the exact body the module sends go through. Returns a real Response.
function bridge(app) {
  const calls = [];
  const fetch = async (url, init) => {
    const { origin, pathname } = new URL(url);
    assert.equal(origin, APP);
    calls.push({ pathname, init });
    let call = request(app)[init.method.toLowerCase()](pathname);
    for (const [name, value] of Object.entries(init.headers))
      call = call.set(name, value);
    const answer = await call.send(init.body);
    return new Response(answer.text, {
      status: answer.status,
      headers: answer.headers,
    });
  };
  return { fetch, calls };
}
const extension = (app, token = sessionToken()) => {
  const net = bridge(app);
  const client = createClient({
    appUrl: APP,
    fetch: net.fetch,
    getToken: async () => token,
  });
  return { client, net };
};
const mixed = () =>
  order(7001, [
    { n: 1, title: "Lamp · Brass", price: "40.00", quantity: 2, plan: 501 },
    { n: 2, title: "Candle", price: "20.00", quantity: 1 },
  ]);

test("the extension reads a status the block can show, with the same link as the email", async (t) => {
  const f = wired(t, ["cancellation"], [mixed()]);
  const { client, net } = extension(f.app);
  const status = await client.status(gid(7001));
  assert.deepEqual(status, {
    ok: true,
    data: {
      eligible: true,
      reason: null,
      lines: [{ title: "Lamp · Brass", quantity: 2, shipDate: "2027-03-01" }],
      refund: { amount: "80.00", currencyCode: "EUR" },
      manageUrl: manageLink({ d: f.d, env: f.env }, shop, "7001"),
    },
  });
  assert.match(
    status.data.manageUrl,
    /^https:\/\/test\.invalid\/f\/cancellation\/m\//,
  );
  await request(f.app).get(new URL(status.data.manageUrl).pathname).expect(200);
  // Path, method, headers and body as the routes expect them.
  const [{ pathname, init }] = net.calls;
  assert.equal(pathname, "/f/cancellation/account/status");
  assert.equal(init.method, "POST");
  assert.match(init.headers.Authorization, /^Bearer [A-Za-z0-9._-]+$/);
  assert.equal(init.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(init.body), { orderId: gid(7001) });
});

test("the preflight the browser sends for the extension's request is answered", async (t) => {
  const f = wired(t, ["cancellation"], [mixed()]);
  for (const path of ["status", "cancel"]) {
    const res = await request(f.app)
      .options("/f/cancellation/account/" + path)
      .set("Origin", "https://extensions.shopifycdn.com")
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "authorization,content-type")
      .expect(204);
    assert.equal(res.headers["access-control-allow-origin"], "*");
    assert.match(res.headers["access-control-allow-headers"], /Authorization/);
    assert.match(res.headers["access-control-allow-headers"], /Content-Type/);
    assert.match(res.headers["access-control-allow-methods"], /POST/);
  }
  // The answer itself carries the header too, also when it is a refusal.
  const refused = await request(f.app)
    .post("/f/cancellation/account/status")
    .send({ orderId: gid(7001) })
    .expect(401);
  assert.equal(refused.headers["access-control-allow-origin"], "*");
});

test("the block's whole flow: ready, confirm, cancelled, and still shown after a reload", async (t) => {
  const f = wired(t, ["cancellation"], [mixed()]);
  const { client } = extension(f.app);
  const block = createManager({ client, orderId: gid(7001) });
  await block.load();
  assert.equal(block.state().view, "ready");
  block.ask();
  await block.confirm();
  assert.equal(block.state().view, "cancelled");
  // Only the preorder line went. The other line is untouched.
  const lines = f.fake.store.get("7001").lines;
  assert.deepEqual(
    lines.map((line) => line.currentQuantity),
    [0, 1],
  );
  // A second press, or a second tab, cannot cancel twice.
  assert.deepEqual(await client.cancel(gid(7001)), {
    ok: true,
    data: { state: "cancelled", reason: null },
  });
  assert.equal(f.count("CancellationEditCommit"), 1);
  // A reload reads the status again. The server now answers from its own
  // record, with no lines, and the block still says what happened.
  const reloaded = createManager({ client, orderId: gid(7001) });
  await reloaded.load();
  assert.equal(reloaded.state().view, "already_cancelled");
});

test("a cancellation still in progress is shown as pending, never as nothing", async (t) => {
  const f = wired(
    t,
    ["cancellation"],
    [
      order(7002, [
        { n: 1, title: "Lamp", price: "40.00", quantity: 1, plan: 501 },
      ]),
    ],
    { slowJob: true },
  );
  const { client } = extension(f.app);
  const block = createManager({ client, orderId: gid(7002) });
  await block.load();
  block.ask();
  await block.confirm();
  assert.equal(block.state().view, "pending");
  const reloaded = createManager({ client, orderId: gid(7002) });
  await reloaded.load();
  assert.equal(reloaded.state().view, "pending");
  f.fake.finishJobs();
  await reloaded.refresh();
  assert.equal(reloaded.state().view, "already_cancelled");
});

test("every refusal maps to the state the block expects", async (t) => {
  const f = wired(
    t,
    ["cancellation"],
    [
      mixed(),
      order(7003, [{ n: 1, title: "Candle", price: "20.00", quantity: 1 }]),
      order(
        7004,
        [{ n: 1, title: "Lamp", price: "40.00", quantity: 1, plan: 501 }],
        { customer: "gid://shopify/Customer/8" },
      ),
      order(7005, [
        {
          n: 1,
          title: "Lamp",
          price: "40.00",
          quantity: 1,
          plan: 501,
          fulfilled: 1,
        },
      ]),
    ],
  );
  const signedIn = extension(f.app).client;
  // An order with no preorder line: lines [] and the block stays hidden.
  const plain = createManager({ client: signedIn, orderId: gid(7003) });
  await plain.load();
  assert.equal(plain.state().view, "hidden");
  // Someone else's order and an unknown order look the same: 404.
  assert.deepEqual(await signedIn.status(gid(7004)), {
    ok: false,
    error: "unavailable",
  });
  assert.deepEqual(await signedIn.status(gid(9999)), {
    ok: false,
    error: "unavailable",
  });
  assert.deepEqual(await signedIn.cancel(gid(7004)), {
    ok: false,
    error: "unavailable",
  });
  assert.equal(f.fake.store.get("7004").cancelledAt, null);
  // Shipped: a reason code the block has its own sentence for.
  const shipped = createManager({ client: signedIn, orderId: gid(7005) });
  await shipped.load();
  assert.equal(shipped.state().view, "ineligible");
  assert.equal(shipped.state().reason, "fulfilled");
  // Not signed in (no customer in the token) is 403, a forged or expired
  // token is 401. The module treats both as "sign in".
  for (const token of [
    sessionToken({ sub: undefined }),
    sessionToken({}, "wrong-secret"),
    sessionToken({ exp: Math.floor(Date.now() / 1000) - 10 }),
    // A staff session token from the admin is not a buyer.
    sessionToken({ iss: "https://demo.myshopify.com/admin", sub: "1" }),
  ])
    assert.deepEqual(await extension(f.app, token).client.status(gid(7001)), {
      ok: false,
      error: "unauthorized",
    });
  assert.equal(customer, "gid://shopify/Customer/7");
});

test("with the feature off the block stays hidden", async (t) => {
  const f = wired(t, ["cancellation"], [mixed()], {
    env: { FEATURE_CANCELLATION: "0" },
  });
  const { client } = extension(f.app);
  assert.deepEqual(await client.status(gid(7001)), {
    ok: false,
    error: "unavailable",
  });
  const block = createManager({ client, orderId: gid(7001) });
  await block.load();
  assert.equal(block.state().view, "hidden");
});

test("a cancel that could not be carried out leaves the button and a retry notice, never 'contact the store'", async (t) => {
  // A balance charge is in flight (features/deposits): the engine answers
  // { state: "ineligible", reason: "try_again" } and changes nothing.
  const f = wired(
    t,
    ["cancellation", "deposits"],
    [
      order(
        7010,
        [{ n: 1, title: "Lamp", price: "100.00", quantity: 1, plan: 501 }],
        { paid: "20.00" },
      ),
    ],
  );
  const now = Date.now();
  f.d.run(
    `INSERT INTO deposits_plans(shop,plan,id,groupid,state,terms,eta,created,updated)
     VALUES(?,'501','10','gid://shopify/SellingPlanGroup/54','active',?,?,?,?)`,
    shop,
    JSON.stringify({
      deposit: { type: "percentage", value: 20 },
      balance: { mode: "date", date: "2026-12-20" },
      discount: null,
    }),
    "2027-03-01",
    now,
    now,
  );
  f.d.run(
    `INSERT INTO deposits_orders(shop,order_id,plan,mode,state,currency,total,paid,refunded,owed,agreed,due,next,schedule,attempts,attempt_started,created,updated)
     VALUES(?,'7010','501','date','charging','EUR','100.00','20.00','0.00','80.00',?,?,?,?,1,?,?,?)`,
    shop,
    now - 86400000,
    now - 86400000,
    now + 86400000,
    "gid://shopify/PaymentSchedule/1",
    now,
    now,
    now,
  );
  const { client } = extension(f.app);
  const block = createManager({ client, orderId: gid(7010) });
  await block.load();
  assert.equal(block.state().view, "ready");
  block.ask();
  await block.confirm();
  // Still cancellable: "we could not cancel, nothing was changed", with a
  // retry that re-reads the order and brings the button back.
  assert.equal(block.state().view, "failed");
  assert.equal(block.state().reason, "try_again");
  await block.refresh();
  assert.equal(block.state().view, "ready");
  assert.equal(block.state().status.lines.length, 1);
  assert.equal(f.fake.store.get("7010").cancelledAt, null);
  // The charge settles. The same block cancels on the next attempt.
  f.d.run("UPDATE deposits_orders SET state='scheduled' WHERE order_id='7010'");
  block.ask();
  await block.confirm();
  assert.equal(block.state().view, "cancelled");
});
