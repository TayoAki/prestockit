import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import request from "supertest";
import { notifications } from "./alerts.js";
import { expireRecords, vault } from "./db.js";
import { build } from "./server.js";

const shop = "shop-a.myshopify.com",
  other = "shop-b.myshopify.com";
const env = {
  NODE_ENV: "test",
  DB_PATH: ":memory:",
  APP_URL: "https://app.example.test",
  DATA_KEY: Buffer.alloc(32, 4).toString("base64"),
  SHOPIFY_API_KEY: "client",
  SHOPIFY_API_SECRET: "synthetic",
  QA_INBOX: "buyer@example.test",
  MAIL_FROM: "from@example.test",
  RESEND_API_KEY: "test",
  MAIL_TEMPLATES: "1",
};
function fixture() {
  const { app, d } = build(env);
  for (const tenant of [shop, other]) {
    d.run("insert into stores(shop,dirty) values (?,0)", tenant);
    for (const id of ["10", "11"])
      d.run(
        "insert into items(shop,id,title,stock,url) values (?,?,'Fixture item',0,'https://example.test/item')",
        tenant,
        id,
      );
  }
  function proxy(path, body, tenant = shop) {
    const query = {
      path_prefix: "/apps/stock-options",
      shop: tenant,
      timestamp: String(Math.floor(Date.now() / 1000)),
    };
    const signature = createHmac("sha256", env.SHOPIFY_API_SECRET)
      .update(
        Object.entries(query)
          .map((row) => row.join("="))
          .join(""),
      )
      .digest("hex");
    return request(app)
      .post("/proxy/" + path)
      .query({ ...query, signature })
      .send(body);
  }
  const signup = async (id = "10", tenant = shop) => {
    const response = await proxy(
      "subscribe",
      { id, version: 2, email: env.QA_INBOX, locale: "en" },
      tenant,
    ).expect(202);
    assert.equal(response.body.accepted, true);
    assert.equal(response.body.receiptCurrent, true);
    assert.ok(/^[a-zA-Z0-9_-]{43}$/.test(response.body.receipt));
    return response.body.receipt;
  };
  const withdraw = (receipt, tenant = shop) =>
    proxy("withdraw", { receipt }, tenant).expect(202);
  const alert = (id = "10", tenant = shop) =>
    d.one("select * from alerts where shop=? and id=?", tenant, id);
  const stock = (value) =>
    d.run("update items set stock=? where shop=? and id='10'", value, shop);
  const accepted = [];
  const provider = async (_, init) => {
    const message = JSON.parse(init.body);
    const url = new URL(
      message.text.match(/https:\/\/[^\s]+\/forget\/[^\s]+/)[0],
    );
    accepted.push({ key: init.headers["Idempotency-Key"], path: url.pathname });
    return {
      ok: true,
      json: async () => ({ id: "synthetic-" + accepted.length }),
    };
  };
  const queue = notifications(
    d,
    { ...vault(Buffer.from(env.DATA_KEY, "base64")), audit() {} },
    env,
    provider,
  );
  return { app, d, proxy, signup, withdraw, alert, stock, accepted, queue };
}

test("PS-11-07/08 one restock per signup, stale email links and private codes cannot remove a later generation", async () => {
  const { app, d, signup, stock, accepted, queue, withdraw, alert } = fixture();
  const original = await signup();
  await signup("11");
  await signup("10", other);
  const sibling = alert("11"),
    neighbor = alert("10", other);
  for (const level of [1, 0, 1, 0]) {
    stock(level);
    await queue.send(shop);
  }
  assert.equal(accepted.length, 1);
  assert.ok(alert().sent);
  assert.equal(alert().delivery, null);
  assert.equal(alert().email, "");
  const replacement = await signup();
  assert.ok(original !== replacement);
  assert.equal(d.one("select count(*) n from mail_jobs").n, 0);
  await withdraw(original);
  await request(app).post(accepted[0].path).expect(200);
  assert.equal(alert().sent, null);
  stock(1);
  await queue.send(shop);
  assert.equal(accepted.length, 2);
  assert.ok(
    accepted[0].key !== accepted[1].key &&
      accepted[0].path !== accepted[1].path,
  );
  await withdraw(replacement);
  assert.equal(alert(), undefined);
  assert.deepEqual(alert("11"), sibling);
  assert.deepEqual(alert("10", other), neighbor);
});
test("PS-11-08 mail scanners cannot delete, and valid, expired and replayed removal links have identical private responses", async () => {
  const { app, d, signup, stock, accepted, queue, alert } = fixture();
  await signup();
  stock(1);
  await queue.send(shop);
  const path = accepted[0].path;
  const invalid = "/forget/invalid";
  assert.ok(path.startsWith("/forget/v2-") && path.includes("."));
  assert.ok(path !== "/forget/" + accepted[0].key);
  assert.ok(!JSON.stringify(alert()).includes(path.split(".").at(-1)));
  const page = await request(app).get(path).expect(200);
  const blank = await request(app).get(invalid).expect(200);
  await request(app).head(path).expect(200);
  assert.equal(page.text, blank.text);
  assert.match(page.headers["cache-control"], /no-store/);
  assert.equal(page.headers["referrer-policy"], "no-referrer");
  const doc = new JSDOM(page.text).window.document;
  assert.equal(doc.forms.length, 1);
  assert.equal(doc.forms[0].method, "post");
  assert.ok(doc.forms[0].querySelector("button"));
  assert.equal(doc.querySelector("img,link,script,iframe,[src]"), null);
  doc.defaultView.close();
  assert.ok(alert().sent);
  const post = async (url) => (await request(app).post(url).expect(200)).text;
  const generic = await post(invalid);
  assert.equal(await post("/forget/" + accepted[0].key), generic);
  assert.ok(alert());
  for (let i = 0; i < 2; i++) assert.equal(await post(path), generic);
  assert.equal(alert(), undefined);
  stock(0);
  await signup();
  stock(1);
  await queue.send(shop);
  expireRecords(d, shop, Date.now() + 31 * 86400000);
  assert.equal(await post(accepted[1].path), generic);
  assert.doesNotMatch(generic + page.text, /buyer@|Fixture item|myshopify/);
  for (const table of [
    "alerts",
    "mail_jobs",
    "mail_languages",
    "alert_receipts",
  ])
    assert.equal(d.one("select count(*) n from " + table).n, 0);
});
test("PS-11-08 concurrent signups leave one working capability, independent of response order and tenant", async () => {
  const { d, signup, withdraw, alert } = fixture();
  const receipts = await Promise.all([signup(), signup()]);
  await signup("10", other);
  assert.equal(new Set(receipts).size, 2);
  assert.equal(
    d.one("select count(*) n from alert_receipts where code=?", alert().code).n,
    1,
  );
  const rows = JSON.stringify(d.all("select * from alert_receipts"));
  assert.ok(receipts.every((r) => !rows.includes(r)));
  const wrongTenant = await withdraw(receipts[0], other);
  await withdraw(receipts[1], other);
  assert.ok(alert() && alert("10", other));
  const replies = await Promise.all(
    receipts.flatMap((code) => [withdraw(code), withdraw(code)]),
  );
  assert.ok(replies.every((r) => r.text === wrongTenant.text));
  assert.equal(alert(), undefined);
  assert.ok(alert("10", other));
  assert.equal(
    d.one("select sum(total) n from waitlist_withdrawals where shop=?", shop).n,
    1,
  );
});
test("PS-11-07/08 late provider completion cannot revive a withdrawal or close the replacement request", async () => {
  for (const lost of [false, true]) {
    const { signup, stock, queue, withdraw, alert, d } = fixture();
    const initial = await signup();
    stock(1);
    const waiting = Promise.withResolvers();
    let submitted = 0;
    const sending = queue.send(shop, async () => {
      submitted++;
      return waiting.promise;
    });
    assert.equal(submitted, 1);
    await withdraw(initial);
    assert.equal(alert(), undefined);
    stock(0);
    const next = await signup();
    const pending = alert();
    if (lost) waiting.reject(Error("Lost receipt"));
    else
      waiting.resolve({ ok: true, json: async () => ({ id: "old-message" }) });
    await sending;
    assert.deepEqual(alert(), pending);
    assert.equal(d.one("select count(*) n from mail_jobs").n, 0);
    await withdraw(initial);
    assert.ok(alert());
    await withdraw(next);
    assert.equal(alert(), undefined);
  }
});

async function widget(t, x) {
  const block = readFileSync(
    "extensions/preorder/blocks/preorder.liquid",
    "utf8",
  )
    .split("{% schema")[0]
    .replace(/{%.*?%}/g, "")
    .replace("{{ product.selected_or_first_available_variant.id }}", "10")
    .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options");
  const { window: w } = new JSDOM(block, {
    url: "https://example.test/products/fixture",
    runScripts: "outside-only",
  });
  t.after(() => w.close());
  const calls = [];
  let delay;
  w.fetch = async (url, init) => {
    if (
      url.origin !== w.location.origin ||
      init.method !== "POST" ||
      url.search
    )
      throw Error("Unexpected storefront transport");
    const path = url.pathname.split("/").pop();
    const response = await x.proxy(path, JSON.parse(init.body));
    calls.push({ path, status: response.status });
    if (delay && path === "withdraw") {
      delay.processed.resolve();
      await delay.release.promise;
    }
    return new Response(response.text, { status: response.status });
  };
  const root = w.document.querySelector("stock-options");
  w.eval(readFileSync("extensions/preorder/assets/stock.js", "utf8"));
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(Error("Widget did not mount")),
      3000,
    );
    const observer = new w.MutationObserver(() => {
      if (root.dataset.mounted) {
        observer.disconnect();
        clearTimeout(timeout);
        resolve();
      }
    });
    observer.observe(root, { attributes: true });
  });
  assert.equal(root.dataset.mounted, "true");
  return {
    root,
    w,
    calls,
    pauseWithdrawal: () =>
      (delay = {
        processed: Promise.withResolvers(),
        release: Promise.withResolvers(),
      }),
    async signup() {
      const field = root.querySelector("[type=email]");
      field.value = env.QA_INBOX;
      field.dispatchEvent(new w.Event("input"));
      await root.submit(false);
      return root.querySelector("textarea").value;
    },
  };
}
test("PS-11-07/08 same-tab signup after another restock cycle refreshes the code and leaves no browser storage", async (t) => {
  const x = fixture();
  const ui = await widget(t, x);
  const first = await ui.signup();
  assert.ok(first && (await ui.signup()) === first);
  x.stock(1);
  await x.queue.send(shop);
  x.stock(0);
  const current = await ui.signup();
  assert.ok(
    current && current !== first,
    "a new cycle must replace the old code",
  );
  await x.withdraw(first);
  assert.ok(x.alert());
  await ui.root.withdraw();
  assert.equal(x.alert(), undefined);
  assert.equal(ui.root.querySelector("textarea").value, "");
  assert.ok(!ui.root.textContent.includes(current));
  assert.equal(ui.w.sessionStorage.length + ui.w.localStorage.length, 0);
  assert.equal(ui.w.document.cookie, "");
  assert.ok(ui.calls.every((c) => [200, 202].includes(c.status)));
});
test("PS-11-08 a delayed withdrawal response cannot clear the working code from a newer simultaneous signup", async (t) => {
  const x = fixture(),
    ui = await widget(t, x);
  const first = await ui.signup();
  const { processed, release } = ui.pauseWithdrawal();
  const pending = ui.root.withdraw();
  await Promise.race([
    processed.promise,
    pending.then(() => {
      throw Error("Withdrawal did not reach the proxy");
    }),
  ]);
  assert.equal(x.alert(), undefined);
  const fresh = await ui.signup();
  release.resolve();
  await pending;
  assert.ok(x.alert());
  assert.ok(
    fresh &&
      fresh !== first &&
      ui.root.querySelector("textarea").value === fresh,
  );
  await ui.root.withdraw();
  assert.equal(x.alert(), undefined);
});

test("PS-11-08 a previous receipt is returned only for the exact shop, recipient and active variant", async () => {
  const { proxy, signup, queue, alert, withdraw } = fixture();
  const first = await signup();
  const sibling = await signup("11");
  const neighbor = await signup("10", other);
  const requestCode = async (id, previousReceipt, tenant = shop) => {
    const { body } = await proxy(
      "subscribe",
      { id, version: 2, email: env.QA_INBOX, previousReceipt },
      tenant,
    ).expect(202);
    assert.deepEqual(Object.keys(body).sort(), [
      "accepted",
      "receipt",
      "receiptCurrent",
    ]);
    assert.ok(body.receiptCurrent && body.accepted);
    assert.ok(/^[a-zA-Z0-9_-]{43}$/.test(body.receipt));
    return body.receipt;
  };
  assert.ok((await requestCode("10", first)) === first);
  const foreignAddress = queue.subscribePublic(
    shop,
    "10",
    "another@example.test",
    true,
  ).receipt;
  for (const neutral of [
    await requestCode("10", sibling),
    await requestCode("10", neighbor),
    await requestCode("10", foreignAddress),
    await requestCode("10", [first]),
    await requestCode("10", "z".repeat(512)),
    await requestCode("10", first, other),
  ]) {
    assert.ok(![first, sibling, neighbor, foreignAddress].includes(neutral));
    await withdraw(neutral);
    await withdraw(neutral, other);
  }
  assert.ok(alert() && alert("11") && alert("10", other));
  assert.ok((await requestCode("10", first)) === first);
  await withdraw(first);
  const fresh = await requestCode("10", first);
  assert.ok(fresh !== first);
  await withdraw(first);
  assert.ok((await requestCode("10", fresh)) === fresh);
});

test("PS-11-08 suppressed recipients keep the same response shape without returning a prior capability", async () => {
  const { d, signup, queue, proxy, withdraw, alert } = fixture();
  const receipt = await signup();
  await signup("11");
  d.run("update items set stock=1 where shop=? and id='11'", shop);
  await queue.send(shop);
  d.run("update mail_jobs set state='bounced' where shop=?", shop);
  const { body } = await proxy("subscribe", {
    id: "10",
    version: 2,
    email: env.QA_INBOX,
    previousReceipt: receipt,
  }).expect(202);
  assert.ok(body.accepted && body.receiptCurrent);
  assert.ok(body.receipt !== receipt && body.receipt.length === receipt.length);
  await withdraw(body.receipt);
  assert.ok(alert());
  await withdraw(receipt);
  assert.equal(alert(), undefined);
});
