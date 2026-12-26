// messaging -> order-mail: a merchant's published HTML template for
// confirmations is what the order confirmation goes out with.
import test from "node:test";
import assert from "node:assert/strict";
import { sanitize } from "../html-templates/sanitize.js";
import { buyer, order, shop, wired } from "./fixture.mjs";

const source =
  "<h1>Thanks from {{shop_name}}</h1><p>Order {{order_name}} ships {{ship_date}}.</p>{{items}}{{manage}}";
const paid = {
  id: 5001,
  admin_graphql_api_id: "gid://shopify/Order/5001",
  customer: { id: 7 },
};
function setup(t, env = {}) {
  const f = wired(
    t,
    ["order-mail", "cancellation", "html-templates"],
    [
      order(5001, [
        { n: 1, title: "Lamp · Brass", price: "40.00", quantity: 1, plan: 501 },
      ]),
    ],
    { env },
  );
  f.d.run(
    "insert into html_templates(shop,kind,locale,live,live_subject,updated) values(?,'confirmation','en',?,?,0)",
    shop,
    sanitize(source, "confirmation", shop).html,
    "Your preorder {{order_name}}",
  );
  return f;
}

test("the confirmation uses the merchant's published HTML template, with the cancellation link", async (t) => {
  const f = setup(t);
  await f.hook("orders/paid", paid).expect(200);
  await f.work();
  assert.equal(f.mail.length, 1);
  const [message] = f.mail;
  assert.deepEqual(message.to, [buyer]);
  assert.equal(message.subject, "Your preorder #5001");
  assert.match(message.html, /^<div lang="en">/);
  assert.match(message.html, /Thanks from demo\.myshopify\.com/);
  assert.match(message.html, /Order #5001 ships /);
  assert.match(message.html, /Lamp · Brass/);
  const link = /https:\/\/test\.invalid\/f\/cancellation\/m\/[A-Za-z0-9_.-]+/;
  assert.match(message.html, link);
  // The mandatory block says the buyer cancels alone. It must not tell
  // them to open this very email and use "Cancel items", or to contact
  // the store.
  assert.match(message.html, /You can cancel a preorder for a full refund/);
  assert.doesNotMatch(
    message.html,
    /Cancel items|contact the store|order confirmation/,
  );
  // The plain text part is still the built-in one, link included.
  assert.match(message.text, link);
  assert.equal(link.exec(message.html)[0], link.exec(message.text)[0]);
});

test("with the HTML template feature off the built-in confirmation goes out", async (t) => {
  const f = setup(t, { FEATURE_HTML_TEMPLATES: "0" });
  await f.hook("orders/paid", paid).expect(200);
  await f.work();
  assert.equal(f.mail.length, 1);
  assert.doesNotMatch(f.mail[0].html, /Thanks from/);
  assert.notEqual(f.mail[0].subject, "Your preorder #5001");
});
