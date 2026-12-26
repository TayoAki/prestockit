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
  // The dashboard tells the merchant the same thing: buyers cancel by
  // themselves, and nothing is approved, declined or requested.
  const guide = new JSDOM(readFileSync("admin.html", "utf8")).window.document;
  const steps = [...guide.querySelectorAll("details")].find((el) =>
    el
      .querySelector("summary")
      ?.textContent.includes("How buyers cancel a preorder"),
  ).textContent;
  assert.match(steps, /Manage or cancel your preorder/);
  assert.match(steps, /confirmation email/);
  assert.match(steps, /order status page/);
  assert.match(steps, /do not approve, decline or review/);
  assert.match(steps, /only the preorder items are removed and refunded/);
  assert.match(steps, /original payment method/);
  assert.doesNotMatch(
    steps,
    /Remove items to approve|Decline request|Customer request|order number|contact page|Mark as resolved/,
  );
});
