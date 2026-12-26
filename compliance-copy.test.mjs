import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { acceptanceReview } from "./agreement.js";

const read = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
// Instructions that route a preorder cancellation through the merchant or
// through Shopify's cancellation request fail App Store requirement 5.4.8.
const merchantStep = [
  /Cancel items/,
  /cancellation instructions/i,
  /request(s|ed)? (a )?cancellation/i,
  /Contact the store for shopper refunds/,
];

test("5.4.8 the help article describes buyer self-cancellation and keeps the contact page as extra help", () => {
  const html = read("./help-admin.html");
  const doc = new JSDOM(html).window.document;
  const topics = [...doc.querySelectorAll("#ps-help details details")];
  const article = topics.find((node) =>
    /cancel a preorder/i.test(node.querySelector("summary").textContent),
  );
  assert.ok(article);
  const text = article.textContent.replace(/\s+/g, " ");
  for (const phrase of [
    "Manage or cancel your preorder",
    "confirmation email",
    "order status page",
    "original payment method",
    "until any preorder unit on that line is fulfilled",
    "You do not approve",
    "only the preorder items",
    "extra help only",
  ])
    assert.ok(text.includes(phrase), phrase);
  for (const word of ["cancel", "refund", "contact", "self-service"])
    assert.ok(article.dataset.keywords.includes(word));
  // The old article sent merchants to the Shopify request setup guide.
  assert.deepEqual(
    [...article.querySelectorAll("a")].map((a) => a.getAttribute("href")),
    ["#ps-order-view"],
  );
  assert.doesNotMatch(html, /href="#buyerHelp"/);
  assert.equal(
    topics.filter((node) =>
      /cancellation request/i.test(node.querySelector("summary").textContent),
    ).length,
    0,
  );
  const reminder = topics.find((node) =>
    /reminder to new preorder lines/i.test(
      node.querySelector("summary").textContent,
    ),
  );
  assert.match(reminder.textContent, /self-cancellation reminder/);
  for (const node of [article, reminder])
    assert.doesNotMatch(
      node.textContent,
      /Cancel items|cancellation instructions/,
    );
});

test("5.4.8 merchant terms, privacy policy and processing agreement describe the buyer's own link", () => {
  for (const qa of [false, true]) {
    const { bundle, revision } = acceptanceReview(qa);
    assert.match(revision, /^[a-f0-9]{64}$/);
    assert.equal(bundle.version, "2026-12-26.1");
    const section = (document, title) =>
      bundle.documents
        .find(([name]) => name === document)[1]
        .find(([heading]) => heading === title)?.[1];
    const terms = section(
      "Terms of Service",
      "Buyer cancellations and refunds",
    );
    for (const phrase of [
      "Manage or cancel your preorder",
      "confirmation email",
      "order status page",
      "Until any preorder unit on an order line is fulfilled",
      "original payment method",
      "You do not approve, decline or delay",
      "only as additional help",
    ])
      assert.ok(terms.includes(phrase), phrase);
    assert.match(
      section("Terms of Service", "Billing and ending service"),
      /ends the buyer’s “Manage or cancel your preorder” link/,
    );
    assert.match(
      section("Privacy Policy", "When you preorder"),
      /signed code and contains none of your personal details/,
    );
    assert.match(
      section("Privacy Policy", "How to stop an alert"),
      /To cancel a preorder, use the “Manage or cancel your preorder” link/,
    );
    assert.match(
      section("Privacy Policy", "How long records remain"),
      /Records of a preorder cancellation/,
    );
    assert.match(
      section("Data Processing Agreement", "2. Scope and duration"),
      /refunds them to the original payment method through Shopify/,
    );
    const all = JSON.stringify(bundle.documents);
    for (const pattern of merchantStep) assert.doesNotMatch(all, pattern);
  }
  // A text change must produce a new revision for merchants to accept.
  assert.notEqual(
    acceptanceReview(false).revision,
    acceptanceReview(true).revision,
  );
});

test("review notes cover every listed requirement, each scope and both documents exist without buyer data", () => {
  const notes = read("./docs/review-notes.md");
  const numbers = [
    "1.2.1",
    "1.2.2",
    "1.2.3",
    ...[1, 2, 3, 4, 5].map((n) => "5.1." + n),
    ...Array.from({ length: 19 }, (_, i) => "5.4." + (i + 1)),
  ];
  for (const number of numbers)
    assert.match(
      notes,
      new RegExp("^\\| " + number.replaceAll(".", "\\.") + " +\\|", "m"),
      number,
    );
  const scopes = /^scopes = "([^"]+)"/m
    .exec(read("./shopify.app.example.toml"))[1]
    .split(",");
  assert.ok(scopes.includes("write_order_edits"));
  for (const scope of scopes)
    assert.ok(notes.includes("**" + scope + ".**"), scope);
  for (const heading of [
    "## 4. Testing instructions",
    "## 5. Screencast shot list (5.4.1 and 5.4.4)",
  ])
    assert.ok(notes.includes(heading));
  const privacy = read("./docs/data-processing.md");
  for (const phrase of [
    "90 days",
    "30 days",
    "customers/redact",
    "shop/redact",
    "customers/data_request",
    "Double opt-in",
    "Manage or cancel your preorder",
  ])
    assert.ok(privacy.includes(phrase), phrase);
  // Fixtures only: no real store, inbox or person in either document.
  for (const text of [notes, privacy])
    assert.doesNotMatch(
      text,
      /themelizard|@(?!example\.test)[a-z0-9-]+\.[a-z]{2,}/i,
    );
});
