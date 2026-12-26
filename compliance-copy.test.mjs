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

test("review notes state when the delay email falls back to the old wording, and claim nothing that is not in the repository", () => {
  const notes = read("./docs/review-notes.md");
  const flat = notes.replace(/\s+/g, " ");
  // The fallback sentence still exists for a message without the buyer's
  // link (cancellation off). While it does, the three rows must say so.
  const fallback = [
    "./features/i18n/strings/en.json",
    "./features/html-templates/render.js",
  ].filter((name) => oldRoute.test(read(name)));
  for (const number of ["5.4.8", "5.4.9", "5.4.17"]) {
    const { how, state } = stateOf(notes, number);
    assert.match(state, /Code, flag/, number);
    assert.match(state, /`FEATURE_CANCELLATION=1`/, number);
    assert.match(state, /required in production/, number);
    assert.doesNotMatch(how + state, /Not true yet|not on this branch/, number);
    if (fallback.length)
      assert.match(
        how,
        /With `FEATURE_CANCELLATION` off the (shipping-delay |delay )?email falls back to the old wording/,
        number,
      );
  }
  // Nothing describes a pre-merge state any more.
  assert.doesNotMatch(
    flat,
    /At this commit the buyer cancellation link does not exist|not part of this branch|Do not deploy this branch on its own|being built by the billing team|Set up buyer cancellation requests/,
  );
  // The features the notes rely on are in the repository.
  for (const name of [
    "./features/cancellation/index.js",
    "./features/order-mail/index.js",
    "./features/plans/index.js",
    "./extensions/prestockit-account/src/client.js",
  ])
    assert.ok(read(name).length > 0, name);
  assert.match(stateOf(notes, "1.2.2").state, /`FEATURE_PLANS`/);
  assert.match(
    notes
      .slice(0, notes.indexOf("## 1. Requirement table"))
      .replace(/\s+/g, " "),
    /exists only with `FEATURE_CANCELLATION=1` and `FEATURE_ORDER_MAIL=1`.*refuses to start without them/,
  );
  // The dashboard section named in 6.2 is the self-service one.
  assert.match(read("./admin.html"), /How buyers cancel a preorder/);
  assert.doesNotMatch(read("./admin.html"), oldRoute);
});

test("review notes name the order status block as it is, and list what it needs before a reviewer can see it", () => {
  const notes = read("./docs/review-notes.md");
  const flat = notes.replace(/\s+/g, " ");
  const block = JSON.parse(
    read("./extensions/prestockit-account/locales/en.default.json"),
  );
  // The labels a reviewer is told to look for are the block's own.
  assert.equal(block.heading, "Manage or cancel your preorder");
  for (const label of [
    block.heading,
    block.cancel,
    block.portal,
    block.confirm.yes,
  ])
    assert.ok(flat.includes("**" + label + "**"), label);
  // The block ships unconfigured: the notes must not let that be missed.
  const shipped = /REPLACE_ME_APP_HOST/.test(
    read("./extensions/prestockit-account/src/config.js"),
  );
  const open = flat.slice(flat.indexOf("### 6.3 Open items before submission"));
  for (const phrase of [
    "`extensions/prestockit-account/src/config.js`",
    "Allow network access in checkout and account UI extensions",
    'add the "PreStockIt manage preorder" block to the Order status page',
  ])
    assert.ok(open.includes(phrase), phrase);
  if (shipped) assert.ok(open.includes("`https://REPLACE_ME_APP_HOST`"));
  const store = flat.slice(
    flat.indexOf("## 3. What a reviewer needs"),
    flat.indexOf("## 4. Testing instructions"),
  );
  assert.match(
    store,
    /"PreStockIt manage preorder" block placed on the Order status page/,
  );
});

test("review notes claim the manage link only as far as the code carries it", () => {
  const notes = read("./docs/review-notes.md");
  const blockers = notes.slice(
    notes.indexOf("### 6.2 Submission blockers"),
    notes.indexOf("### 6.3"),
  );
  assert.ok(blockers.length > 0);
  // The confirmation is only sent on orders/paid until orders/create is
  // registered for order-mail: the limit and its blocker are stated.
  const orderMail = read("./features/order-mail/index.js");
  if (!/^\s*"orders\/create":/m.test(orderMail)) {
    assert.match(stateOf(notes, "5.4.8").how, /triggered by `orders\/paid`/);
    assert.ok(
      blockers.includes("`orders/create` handler that is not registered"),
    );
  }
  // The two email-link tests do not establish account block or delay mail coverage.
  for (const number of ["5.4.8", "5.4.9", "5.4.17"])
    assert.match(stateOf(notes, number).state, /Code, flag|Link: Code, flag/);
  assert.match(stateOf(notes, "5.4.8").state, /\(\.\.\/TESTING\.md\)/);
  assert.match(stateOf(notes, "5.4.9").state, /network access and placement/);
  // Order status targets do not render on the checkout Thank you page.
  assert.doesNotMatch(notes, /thank-you page link|Thank-you and order status/i);
  // The top of the notes names both flags, so nobody reviews a deployment
  // without them.
  const top = notes
    .slice(0, notes.indexOf("## 1. Requirement table"))
    .replace(/\s+/g, " ");
  assert.doesNotMatch(top, /Nothing in this file has been exercised/i);
  assert.match(top, /staging version \d+.*development store/i);
  assert.match(
    top,
    /signed links delivered by email.*whole preorder.*mixed order/i,
  );
  assert.match(top, /account block.*separate verification/i);
  for (const flag of ["FEATURE_CANCELLATION", "FEATURE_ORDER_MAIL"])
    assert.ok(top.includes(flag), flag);
});

test("review notes record the release gates for the self-cancellation copy and the agreement hash", () => {
  const notes = read("./docs/review-notes.md");
  const start = notes.indexOf("### 6.1 Release gates");
  assert.ok(start > notes.indexOf("## 6. Release gates"));
  const gates = notes.slice(start, notes.indexOf("### 6.2"));
  for (const phrase of [
    "Do not release the theme extension or the agreement text with those two flags off",
    "it does not start without both",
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
  // The gate text must match what the code does: the copy that is not
  // flag-gated names the link, which only the two feature modules provide.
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
  // The gate is enforced where the server can enforce it.
  assert.match(
    read("./server.js"),
    /env\.NODE_ENV === "production" &&\s+!\(env\.FEATURE_CANCELLATION === "1" && env\.FEATURE_ORDER_MAIL === "1"\)/,
  );
});
