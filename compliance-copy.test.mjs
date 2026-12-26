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
    // Format only: the integrator bumps the version once per release, and a
    // literal here would fail on every later bump.
    assert.match(bundle.version, /^\d{4}-\d{2}-\d{2}\.\d+$/);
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

const stateOf = (notes, number) => {
  const line = new RegExp(
    "^\\| " + number.replaceAll(".", "\\.") + " +\\|.*$",
    "m",
  ).exec(notes)[0];
  const cells = line.split("|").map((cell) => cell.trim());
  return { how: cells[3], state: cells[5] };
};
// Old wording that sends a buyer to the merchant or to Shopify's request.
const oldRoute = /Cancel items|contact the store with your order number/;

test("review notes claim the manage link only as far as the code carries it", () => {
  const notes = read("./docs/review-notes.md");
  const blockers = notes.slice(
    notes.indexOf("### 6.2 Submission blockers"),
    notes.indexOf("### 6.3"),
  );
  // The dashboard still describes Shopify's cancellation request: 5.4.8 stays
  // open, with the blocker and its tests named for the integrator.
  if (oldRoute.test(read("./admin.html"))) {
    const { how, state } = stateOf(notes, "5.4.8");
    assert.match(state, /Open: the dashboard section/);
    assert.doesNotMatch(state, /^Code, flag$/);
    assert.match(how, /Not true yet: the dashboard section/);
    for (const phrase of [
      '`admin.html`, `<details id="buyerHelp">`',
      "`buyer-help.test.mjs` and `cancellation-review.test.mjs`",
      "Integrator",
    ])
      assert.ok(blockers.includes(phrase), phrase);
    assert.doesNotMatch(
      notes,
      /The app never sends buyers to Shopify's cancellation request/,
    );
  }
  // The delay email keeps the old sentence as its fallback while the
  // cancellation flag is off, so the row must say the flag has to be on.
  const fallback = [
    "./mail.js",
    "./delays.js",
    "./features/i18n/strings/en.json",
  ].some((name) => oldRoute.test(read(name)));
  if (fallback)
    assert.match(
      stateOf(notes, "5.4.17").how,
      /With that flag off it falls back .* the flag must be on in the reviewed deployment/,
    );
  // The confirmation is only sent on orders/paid until orders/create is
  // registered for order-mail: the limit and its blocker are stated.
  const orderMail = read("./features/order-mail/index.js");
  if (!/^\s*"orders\/create":/m.test(orderMail)) {
    assert.match(stateOf(notes, "5.4.8").how, /triggered by `orders\/paid`/);
    assert.ok(
      blockers.includes("`orders/create` handler that is not registered"),
    );
  }
  // Every row that depends on a flag names it, and none claims a store proof.
  for (const number of ["5.4.8", "5.4.9", "5.4.17"])
    assert.match(stateOf(notes, number).state, /Code, flag|Link: Code, flag/);
  assert.match(
    notes,
    /Nothing in this file has been exercised on a development store/,
  );
  // Order status targets do not render on the checkout Thank you page.
  assert.doesNotMatch(notes, /thank-you page link|Thank-you and order status/i);
});

test("review notes record the release gates for the self-cancellation copy and the agreement hash", () => {
  const notes = read("./docs/review-notes.md");
  const start = notes.indexOf("### 6.1 Release gates");
  assert.ok(start > notes.indexOf("## 6. Release gates"));
  const gates = notes.slice(start, notes.indexOf("### 6.2"));
  for (const phrase of [
    "Do not release the storefront or agreement text while the cancellation flags are off",
    "One version bump of `agreement.js` per release",
    "proven end to end on a development store",
    "Only after G3",
    "The server does not start without the new hash",
    "`APPROVED_AGREEMENT_SHA256`",
    "Review merchant documents before activation",
    "The storefront is gated until re-acceptance",
    "ready to re-accept immediately",
  ])
    assert.ok(gates.replace(/\s+/g, " ").includes(phrase), phrase);
  // The gate text must match what the code does: the copy that cannot be
  // flag-gated names the link, and nothing in this repository sends it yet
  // unless a feature module provides it.
  assert.match(
    read("./extensions/preorder/locales/en.default.json"),
    /Manage or cancel your preorder/,
  );
  assert.match(
    read("./agreement.js"),
    /env\.APPROVED_AGREEMENT_SHA256 !== revision\)\s+throw Error\("Review merchant documents before activation"\)/,
  );
  assert.match(
    read("./docs/data-processing.md").replace(/\s+/g, " "),
    /the server does not start without it/,
  );
  // The top of the notes says where the link comes from and that it is
  // switched by flags, so nobody reviews a deployment without them.
  const top = notes
    .slice(0, notes.indexOf("## 1. Requirement table"))
    .replace(/\s+/g, " ");
  assert.match(top, /Buyer cancellation is in this repository, behind flags/);
  for (const flag of ["FEATURE_CANCELLATION", "FEATURE_ORDER_MAIL"])
    assert.ok(top.includes(flag), flag);
});
