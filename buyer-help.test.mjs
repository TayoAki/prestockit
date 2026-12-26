import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
test("cancellation guidance is preorder-only and keeps account and refund links conditional", () => {
  const raw = readFileSync(
    "extensions/preorder/blocks/preorder.liquid",
    "utf8",
  );
  const doc = new JSDOM(raw).window.document;
  const help = doc.querySelector("[data-sale] [data-preorder-help]");
  assert.match(help.textContent, /Manage or cancel your preorder/);
  assert.match(help.textContent, /confirmation email/);
  assert.match(help.textContent, /order status page/);
  assert.match(help.textContent, /only the preorder items/);
  assert.match(help.textContent, /does not need to approve/);
  assert.match(help.textContent, /original payment method/);
  assert.match(help.textContent, /stay active/);
  assert.doesNotMatch(
    help.textContent,
    /Cancel items|request a cancellation|reviews requests|order number/i,
  );
  assert.equal(doc.querySelector("[data-alert] details"), null);
  assert.match(
    raw,
    /if shop.customer_accounts_enabled[^%]*%}\s*<p>.*routes.account_url \| escape/,
  );
  assert.match(
    raw,
    /if shop.refund_policy.body != blank.*shop.refund_policy.url \| escape/,
  );
  const guide = new JSDOM(readFileSync("admin.html", "utf8")).window.document;
  const steps = [...guide.querySelectorAll("details")].find((el) =>
    el
      .querySelector("summary")
      ?.textContent.includes("Set up buyer cancellation requests"),
  ).textContent;
  assert.match(steps, /This affects the whole store/);
  assert.match(steps, /Remove items to approve/);
  assert.match(steps, /only the requested items and quantities/);
  assert.match(
    steps,
    /Mark as resolved closes the request without changing the order/,
  );
});
