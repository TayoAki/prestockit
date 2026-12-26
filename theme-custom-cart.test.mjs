import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setImmediate as tick } from "node:timers/promises";
import { JSDOM } from "jsdom";

const read = (name) => readFileSync("extensions/preorder/" + name, "utf8");
const [liquid, schema] = read("blocks/preorder.liquid").split("{% schema %}");
const settings = JSON.parse(schema.split("{% endschema %}")[0]).settings;
const choices = ["none", "payment", "cancellation", "both"];
const locales = ["en", "fr", "es"];
const copy = (lang) =>
  JSON.parse(read("locales/" + (lang === "en" ? "en.default" : lang) + ".json"))
    .preorder;
function note(language, choice) {
  const { line_payment: payment, line_cancellation: cancellation } =
    copy(language);
  return { payment, cancellation, both: payment + " " + cancellation }[choice];
}

test("PS-07-08 public cart reminder is a closed choice and disabled by default", () => {
  const fields = settings.filter((f) => f.id === "cart_reminder");
  assert.equal(fields.length, 1);
  const [field] = fields;
  assert.equal(field.type, "select");
  assert.equal(field.default, "none");
  assert.deepEqual(
    field.options.map((o) => o.value),
    choices,
  );
  assert.doesNotMatch(liquid, /\{\{\s*block.settings.cart_reminder/);
  for (const locale of locales) {
    for (const choice of choices.slice(1)) {
      const value = note(locale, choice);
      assert.ok(value?.length && value.length <= 200);
      assert.doesNotMatch(value, /undefined|[<>/@{}]|https?:|\d/);
    }
  }
});

if (process.env.PS_THEME_RENDER === "1") {
  const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  const { Liquid } = createRequire(
    join(root, "@shopify", "theme", "package.json"),
  )("liquidjs");
  const offers = {
    11: { plan: "71", eta: "2099-02-05", amount: "19.90 CAD" },
    12: { plan: "72", eta: "2099-03-27", amount: "24.00 CAD" },
  };
  function render(language, choice, id = "11", options = {}) {
    const engine = new Liquid({
      root: "extensions/preorder/snippets",
      extname: ".liquid",
    });
    const words = { ...copy(language), ...options.words };
    engine.registerFilter("t", (key) => words[key.split(".")[1]]);
    engine.registerFilter("money_with_currency", (v) => v);
    const { plan, amount } = offers[id];
    return engine.parseAndRenderSync(liquid, {
      block: {
        id: "qa",
        settings: {
          proxy: "/apps/stock-options",
          acknowledge: true,
          custom_messages: true,
          preorder_note: "Private extra copy",
          alert_note: "Other note",
          signup_note: "Newsletter",
          translate: options.translate ?? true,
          cart_reminder: choice,
        },
      },
      request: {
        design_mode: options.editor ?? false,
        locale: { iso_code: language },
      },
      section: { id: "qa" },
      template: { name: "product" },
      theme: { id: "1" },
      routes: { root_url: "/fr-ca/" },
      product: {
        id: "101",
        selected_or_first_available_variant: {
          id,
          selling_plan_allocations: [
            {
              selling_plan: { id: plan },
              price: amount,
              checkout_charge_amount: amount,
            },
          ],
        },
      },
    });
  }
  const blockFor = (...args) =>
    JSDOM.fragment(render(...args)).querySelector("stock-options");
  test("PS-07-08 the merchant preview shows exactly the chosen line value, with no preview on the storefront", () => {
    for (const language of locales) {
      for (const choice of choices) {
        const expected = note(language, choice);
        const block = blockFor(language, choice);
        const preview = blockFor(language, choice, "11", { editor: true });
        assert.equal(block.dataset.msgReminder, expected);
        assert.equal(preview.dataset.msgReminder, expected);
        assert.equal(block.querySelector("[data-psi-line-preview]"), null);
        const text = preview.querySelector(
          "[data-psi-line-preview]",
        )?.textContent;
        assert.equal(text, expected && "Cart reminder · " + expected);
      }
      assert.equal(
        blockFor(language, "both", "11", { translate: false }).dataset
          .msgReminder,
        note("en", "both"),
      );
    }
  });
  test("PS-07-08 unsupported selections and unsafe translations cannot provide public line copy", () => {
    for (const value of [undefined, "", "<img>", "buyer@example.test", "other"])
      assert.equal(blockFor("en", value).dataset.msgReminder, undefined);
    for (const line_payment of [
      "{{ value }}",
      "<svg onload=x>",
      "/uploads/not-an-image",
      "Translation missing: en.line_payment",
      "x".repeat(201),
    ]) {
      const block = blockFor("en", "payment", "11", {
        words: { line_payment },
      });
      assert.equal(block.dataset.msgReminder, undefined);
    }
  });

  async function mount(t, language, choice) {
    const form =
      '<form id="product-form-qa" action="/fr-ca/cart/add"><input name="id" value="11" type="hidden"><input type="number" name="quantity" value="2"><button type="submit">Buy</button></form>';
    const { window: w } = new JSDOM(
      '<section class="shopify-section">' +
        form +
        render(language, choice) +
        "</section><prestockit-cart></prestockit-cart>",
      {
        runScripts: "outside-only",
        url: "https://fixture.example.test/fr-ca/products/hat",
        pretendToBeVisual: true,
      },
    );
    t.after(() => w.close());
    const writes = [],
      reads = [],
      reviews = [],
      unexpected = [];
    w.document.querySelector("prestockit-cart").review = (...args) =>
      reviews.push(args);
    w.fetch = async (url, init) => {
      const body = init.body && JSON.parse(init.body);
      if (url.pathname === "/apps/stock-options/status") {
        reads.push(body);
        const { plan, eta } = offers[body.id];
        return Response.json({ mode: "preorder", plan, eta, mail: true });
      }
      if (url.searchParams.get("section_id") === "qa")
        return new Response(
          render(language, choice, url.searchParams.get("variant")),
        );
      if (url.pathname === "/fr-ca/cart/add.js") {
        writes.push(body);
        const item = body.items[0];
        return Response.json({
          items: [
            {
              variant_id: item.id,
              key: item.id + ":item",
              selling_plan_allocation: {
                selling_plan: { id: item.selling_plan },
              },
            },
          ],
        });
      }
      unexpected.push(url.pathname);
      return new Response("", { status: 400 });
    };
    w.eval(read("assets/stock.js"));
    await tick();
    const block = w.document.querySelector("stock-options");
    const ack = block.querySelector("[data-ack]");
    const field = w.document.querySelector('[name="id"]');
    block.querySelector("[type=email]").value = "private@example.test";
    block.querySelector("textarea").value = "synthetic withdrawal receipt";
    return { block, ack, field, writes, reads, reviews, unexpected };
  }
  for (const [language, choice] of [
    ["en", "none"],
    ["en", "payment"],
    ["fr", "both"],
    ["es", "cancellation"],
  ]) {
    test(
      "PS-07-08/17 " +
        language +
        " " +
        choice +
        " only adds the selected variant, without sharing buyer inputs or bypassing consent",
      async (t) => {
        const { block, field, ack, writes, reads, reviews, unexpected } =
          await mount(t, language, choice);
        await block.submit(true);
        assert.equal(writes.length, 0);
        ack.click();
        await block.submit(true);
        field.value = "12";
        await block.update(true);
        assert.equal(ack.checked, false);
        await block.submit(true);
        assert.equal(writes.length, 1);
        ack.click();
        await block.submit(true);
        const lines = Object.entries(offers).map(([id, { plan, eta }]) => ({
          items: [
            {
              id,
              quantity: 2,
              selling_plan: plan,
              properties: {
                _preorder_plan: plan,
                "Expected shipment": eta,
                ...(choice === "none"
                  ? {}
                  : { Preorder: note(language, choice) }),
              },
            },
          ],
        }));
        assert.deepEqual(writes, lines);
        assert.deepEqual(reviews, [
          ["11:item", 2, "11", "71"],
          ["12:item", 2, "12", "72"],
        ]);
        assert.deepEqual(unexpected, []);
        assert.ok(
          reads.every((v) => Object.keys(v).sort().join(",") === "id,version"),
        );
        assert.match(
          block.querySelector("[data-terms]").textContent,
          /24\.00 CAD/,
        );
        assert.ok(
          block
            .querySelector("[data-terms]")
            .textContent.includes(copy(language).terms),
        );
      },
    );
  }
  test("PS-07-08 a detached product block cannot add a stale reminder after a section swap", async (t) => {
    const { block, ack, writes } = await mount(t, "fr", "both");
    ack.click();
    const attempt = block.submit(true);
    block.remove();
    await attempt;
    assert.equal(writes.length, 0);
  });
}
