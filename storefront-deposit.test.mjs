// Deposits on the product page (review requirement 5.4.10: price and charge
// timing must be clear). A selling plan that charges less than the full
// price at checkout is sold with the deposit, the balance and the balance
// date stated, never with "pay in full today".
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { JSDOM } from "jsdom";

const js = readFileSync("extensions/preorder/assets/stock.js", "utf8");
const liquid = readFileSync(
  "extensions/preorder/blocks/preorder.liquid",
  "utf8",
);
const body = liquid.split("{% schema %}")[0];
const next = () => new Promise((r) => setImmediate(r));
const state = { mode: "preorder", plan: "31", eta: "2099-05-03", mail: true };
const sentence =
  "$10.00 USD per item is charged today as a deposit. The remaining $40.00 USD per item is charged to the payment method you use at checkout on 2099-04-01. Amounts are before discounts. Expected ship date";
const full = '<span hidden data-full-charge="31">$50.00 USD</span>';
const part = (text = sentence, plan = "31") =>
  `<span hidden data-part="${plan}">${text}</span>`;

// The block as Shopify prints it for a product with a deposit plan: every
// Liquid tag removed, then the charge markup replaced by the case under test.
function html(charge, { reminder = false } = {}) {
  const root = body
    .replace(/{% render 'preorder-charges'.*?%}/, "CHARGE")
    .replace(/{% comment %}[\s\S]*?{% endcomment %}/g, "")
    .replace(
      /{% if psi_line != blank %}(data-msg-reminder="[^"]*"){% endif %}/,
      (_, attribute) =>
        reminder
          ? 'data-msg-reminder="Payment terms are shown at checkout."'
          : "",
    )
    .replace(/{%.*?%}/g, "")
    .replaceAll("{{ section.id | escape }}", "s")
    .replaceAll("{{ block.id | escape }}", "b")
    .replace("{{ routes.root_url | escape }}", "/")
    .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options")
    .replace("{{ product.selected_or_first_available_variant.id }}", "10")
    .replace("{{ product.id }}", "800")
    .replace("{{ theme.id }}", "100")
    .replace("CHARGE", charge);
  assert.ok(root.includes(charge) || !charge);
  return (
    '<div class="shopify-section"><form id="product-form-s"><input name="id" value="10"><button type="submit">Add</button></form>' +
    root +
    "</div>"
  );
}
async function mount(t, charge, options) {
  const page = html(charge, options);
  const w = new JSDOM(page, {
    runScripts: "outside-only",
    url: "https://shop.example.org/products/demo",
    pretendToBeVisual: true,
  }).window;
  t.after(() => w.close());
  const calls = [];
  w.fetch = async (url, request) => {
    const sent = request.body && JSON.parse(request.body);
    calls.push({ url, body: sent });
    if (url.pathname.endsWith("/status")) return Response.json(state);
    if (url.searchParams.has("section_id")) return new Response(page);
    return Response.json({
      items: [
        {
          variant_id: 10,
          key: "10:k",
          selling_plan_allocation: { selling_plan: { id: 31 } },
        },
      ],
    });
  };
  w.eval(js);
  await next();
  await next();
  return { block: w.document.querySelector("stock-options"), calls, w };
}
const terms = (block) => block.querySelector("[data-terms]").textContent;

test("a deposit plan is sold with the deposit, the balance and its date, not refused", async (t) => {
  const { block, calls } = await mount(t, part());
  assert.equal(block.dataset.mounted, "true");
  assert.equal(block.querySelector("[data-sale]").hidden, false);
  assert.equal(block.querySelector("[data-buy]").disabled, false);
  assert.equal(terms(block), sentence + " 2099-05-03.");
  // Deposit now, balance and when: all three, and no claim of full payment.
  for (const fact of ["$10.00 USD", "$40.00 USD", "2099-04-01", "2099-05-03"])
    assert.ok(terms(block).includes(fact), fact);
  assert.doesNotMatch(terms(block), /in full|undefined|null/i);
  // The buy button is described by these terms.
  assert.ok(
    block
      .querySelector("[data-buy]")
      .getAttribute("aria-describedby")
      .split(" ")
      .includes(block.querySelector("[data-terms]").id),
  );
  await block.submit(true);
  const add = calls.find((c) => c.url.pathname === "/cart/add.js");
  assert.ok(add, "the deposit plan reaches the cart");
  assert.equal(add.body.items[0].selling_plan, "31");
  assert.equal(add.body.items[0].properties["Expected shipment"], "2099-05-03");
  // No reminder setting: the optional property is left out, never null.
  assert.equal("Preorder" in add.body.items[0].properties, false);
  // The amounts were read again from Shopify's section rendering before
  // the cart request, as for a full charge.
  assert.ok(
    calls.findIndex((c) => c.url.searchParams?.has("section_id")) <
      calls.indexOf(add),
  );
});

test("a plan paid in full keeps the wording it had before deposits", async (t) => {
  const { block, calls } = await mount(t, full, { reminder: true });
  assert.equal(
    terms(block),
    "$50.00 USD per item before discounts. Pay in full today. Expected ship date 2099-05-03.",
  );
  await block.submit(true);
  const add = calls.find((c) => c.url.pathname === "/cart/add.js");
  assert.equal(
    add.body.items[0].properties.Preorder,
    "Payment terms are shown at checkout.",
  );
});

test("a deposit plan without readable terms is still refused", async (t) => {
  for (const charge of [
    // Liquid printed nothing: no amounts, or no balance date in the plan.
    "",
    // Another plan's terms.
    part(sentence, "32"),
    // Contradictory markup: both a full charge and a deposit for one plan.
    full + part(),
    part() + part(),
    part("   "),
  ]) {
    const { block, calls } = await mount(t, charge);
    assert.equal(block.dataset.mounted, "error", charge);
    assert.equal(block.querySelector("[data-sale]").hidden, true);
    assert.equal(block.querySelector("[data-buy]").disabled, true);
    await block.submit(true);
    assert.equal(
      calls.some((c) => c.url.pathname === "/cart/add.js"),
      false,
    );
  }
});

test("the block prints deposit terms from Shopify's own amounts and the app's balance date", () => {
  assert.match(
    body,
    /render 'preorder-charges', allocations: product\.selected_or_first_available_variant\.selling_plan_allocations/,
  );
  const charges = readFileSync(
    "extensions/preorder/snippets/preorder-charges.liquid",
    "utf8",
  );
  // Full charge first, unchanged; a deposit only with both amounts.
  assert.match(
    charges,
    /{% if allocation\.checkout_charge_amount == allocation\.price %}\s*<span hidden data-full-charge="{{ allocation\.selling_plan\.id }}">/,
  );
  assert.match(
    charges,
    /{% elsif allocation\.checkout_charge_amount > 0 and allocation\.remaining_balance_charge_amount > 0 %}/,
  );
  for (const filter of [
    "allocation.checkout_charge_amount | money_with_currency | strip_html",
    "allocation.remaining_balance_charge_amount | money_with_currency | strip_html",
  ])
    assert.ok(charges.includes(filter), filter);
  // The date is the one the app wrote ("balance due YYYY-MM-DD"), checked to
  // be a real date, and nothing is printed without it.
  assert.ok(charges.includes("split: 'balance due ' | last | slice: 0, 10"));
  assert.ok(
    charges.includes(
      "{% if psi_due_check != psi_due %}{% assign psi_due = '' %}{% endif %}",
    ),
  );
  const printed = charges.slice(
    charges.indexOf("{% if psi_due != '' %}"),
    charges.indexOf("</span>", charges.indexOf("<span hidden data-part=")),
  );
  assert.ok(
    printed.includes(
      '<span hidden data-part="{{ allocation.selling_plan.id }}">',
    ),
  );
  // Everything printed into the page is escaped.
  for (const output of printed.match(/{{[^}]*}}/g))
    assert.match(
      output,
      /\| escape }}$|allocation\.selling_plan\.id }}$/,
      output,
    );
  // The English sentences state the deposit, the balance, the payment method
  // and the date, for both ways the balance can fall due.
  for (const words of [
    "per item is charged today as a deposit. The remaining",
    "is charged to the payment method you use at checkout on {{ psi_due | escape }}.",
    "when your order ships, no later than {{ psi_due | escape }}.",
  ])
    assert.ok(printed.includes(words), words);
});

if (process.env.PS_THEME_RENDER === "1") {
  test("Liquid passes the selected variant and translation choice into the charge snippet", () => {
    const root = execFileSync("npm", ["root", "-g"], {
      encoding: "utf8",
    }).trim();
    const { Liquid } = createRequire(
      join(root, "@shopify", "theme", "package.json"),
    )("liquidjs");
    const engine = new Liquid({
      root: "extensions/preorder/snippets",
      extname: ".liquid",
      timezoneOffset: 0,
    });
    const fr = JSON.parse(
      readFileSync("extensions/preorder/locales/fr.json", "utf8"),
    );
    engine.registerFilter("t", (key) =>
      key.split(".").reduce((obj, k) => obj?.[k], fr),
    );
    engine.registerFilter(
      "money_with_currency",
      (amount) => "$" + (amount / 100).toFixed(2) + " USD",
    );
    const render = (translate, description) =>
      engine.parseAndRenderSync(body, {
        block: { settings: { translate } },
        product: {
          selected_or_first_available_variant: {
            selling_plan_allocations: [
              {
                price: 5000,
                checkout_charge_amount: 1000,
                remaining_balance_charge_amount: 4000,
                selling_plan: { id: "31", description },
              },
            ],
          },
        },
      });
    const due = "balance due 2099-04-01";
    assert.ok(render(false, due).includes(part()));
    const localized = fr.preorder.deposit_date
      .replace("[today]", "$10.00 USD")
      .replace("[later]", "$40.00 USD")
      .replace("[date]", "2099-04-01");
    assert.ok(render(true, due).includes(part(localized)));
    assert.doesNotMatch(
      render(true, "missing date"),
      /data-part=|data-full-charge=/,
    );
  });
}

test("fixed wording never promises full payment on a product with a deposit plan", () => {
  // The check covers every plan of the product, so the wording is true for
  // whichever variant the buyer picks without the block being rendered again.
  assert.match(
    body,
    /{% for group in product\.selling_plan_groups %}\s*{% for plan in group\.selling_plans %}\s*{% if plan\.checkout_charge\.value_type == 'price' or plan\.checkout_charge\.value < 100 %}\s*{% assign psi_part = true %}/,
  );
  const english = JSON.parse(
    readFileSync("extensions/preorder/locales/en.default.json", "utf8"),
  ).preorder;
  for (const [key, neutral, paid] of [
    ["choice_buy", "choice_buy_terms", "Preorder and pay in full today"],
    ["acknowledge", "acknowledge_terms", "I understand I’ll pay in full today"],
    ["line_payment", "line_terms", "Full payment at checkout"],
  ]) {
    assert.doesNotMatch(english[neutral], /in full|full payment/i);
    const at = body.indexOf("'preorder." + neutral + "' | t");
    const guard = body.lastIndexOf("{% if psi_part %}", at);
    assert.ok(at > 0 && guard > 0 && at - guard < 200, neutral);
    // The pay-in-full wording sits in the other branch.
    const other = body.indexOf(paid, at);
    assert.ok(other > at, key);
    assert.match(body.slice(at, other), /{% els(e|if)/, key);
  }
});

test("deposit wording exists in every storefront language with its markers", () => {
  const files = readdirSync("extensions/preorder/locales").filter(
    (file) => !file.includes(".schema."),
  );
  assert.equal(files.length, 24);
  for (const file of files) {
    const words = JSON.parse(
      readFileSync("extensions/preorder/locales/" + file, "utf8"),
    );
    for (const key of ["deposit_date", "deposit_ship"]) {
      const text = words.preorder[key];
      for (const marker of ["[today]", "[later]", "[date]"])
        assert.equal(text.split(marker).length, 2, file + " " + key + marker);
      // The script appends the ship date after the same closing words as
      // the pay-in-full sentence.
      assert.equal(text.slice(-5), words.preorder.terms.slice(-5), file + key);
    }
    for (const key of ["choice_buy_terms", "acknowledge_terms", "line_terms"])
      assert.ok(words.preorder[key].length > 10, file + " " + key);
    // The cart reminder is a public line property: plain text only.
    assert.doesNotMatch(words.preorder.line_terms, /[<>/]/, file);
    assert.ok(words.preorder.line_terms.length <= 200, file);
    assert.ok(words.cart_review.terms_part.length > 10, file);
  }
});
