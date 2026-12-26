import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { JSDOM } from "jsdom";
const base = "extensions/preorder/";
const [source, raw] = readFileSync(
  base + "blocks/preorder.liquid",
  "utf8",
).split("{% schema %}");
const schema = JSON.parse(raw.split("{% endschema %}")[0]);
const locale = (name) =>
  JSON.parse(readFileSync(base + "locales/" + name + ".json", "utf8")).preorder;
const languages = ["en.default", "es", "fr"];
test("PS-09-06 optional Shopify page selector, disclosure translations and no public account or recipient identifiers", () => {
  const page = schema.settings.find((s) => s.id === "cancel_contact");
  assert.equal(page?.type, "page");
  assert.equal(page.default, undefined);
  const help = source
    .split("<details data-preorder-help>")[1]
    .split("</details>")[0];
  assert.match(help, /block.settings.cancel_contact/);
  assert.match(help, /\.url \| escape/);
  assert.match(help, /routes.account_url \| escape/);
  assert.doesNotMatch(
    help,
    /shop\.email|customer\.|order\.id|mailto:|window\.|location\.|href="https?:/i,
  );
  for (const name of languages) {
    const messages = locale(name);
    for (const key of ["cancel", "contact", "review"]) {
      assert.ok(messages[key]?.length > 5);
      assert.doesNotMatch(messages[key], /[<>]|mailto:|https?:/i);
    }
  }
  assert.match(locale("en.default").cancel, /order number/);
  assert.match(locale("en.default").cancel, /confirmation/);
  assert.match(locale("en.default").review, /refund/i);
});
if (process.env.PS_THEME_RENDER === "1") {
  const global = execFileSync("npm", ["root", "-g"], {
    encoding: "utf8",
  }).trim();
  const { Liquid } = createRequire(
    join(global, "@shopify", "theme", "package.json"),
  )("liquidjs");
  const render = ({
    page,
    accounts = false,
    accountUrl = "/account",
    refundUrl = "/policies/refund-policy",
    root = "/",
    name = "en.default",
    policy = false,
    translate = true,
  } = {}) => {
    const engine = new Liquid({ root: base + "snippets", extname: ".liquid" });
    const messages = locale(name);
    engine.registerFilter("t", (key) => messages[key.split(".")[1]]);
    engine.registerFilter("money_with_currency", (v) => v);
    const html = engine.parseAndRenderSync(source, {
      block: { id: "x", settings: { cancel_contact: page, translate } },
      theme: { id: 1 },
      template: { name: "product" },
      section: { id: "1" },
      product: { id: "100", selected_or_first_available_variant: { id: "1" } },
      routes: { root_url: root, account_url: accountUrl },
      shop: {
        customer_accounts_enabled: accounts,
        email: "private@example.test",
        refund_policy: policy ? { body: "Available", url: refundUrl } : {},
      },
    });
    const doc = new JSDOM(html, { url: "https://qa.example.test" }).window
      .document;
    const help = doc.querySelector("[data-sale] [data-preorder-help]");
    assert.doesNotMatch(help.outerHTML, /private@example|<script/i);
    assert.equal(doc.querySelector("[data-alert] [data-cancel-contact]"), null);
    return {
      text: help.textContent,
      links: [...help.querySelectorAll("a")].map((a) => a.getAttribute("href")),
      contact: help.querySelector("[data-cancel-contact]")?.textContent.trim(),
    };
  };
  test("PS-09-01/06 + PS-15-06 local Liquid shows only selected page, conditional account and policy destinations in each language", () => {
    for (const name of languages) {
      const page = {
        id: 91,
        handle: "customer-help",
        url: "/fr/pages/customer-help",
      };
      const output = render({
        name,
        page,
        accounts: true,
        policy: true,
        root: "/fr",
      });
      assert.deepEqual(output.links, [
        "/account",
        page.url,
        "/policies/refund-policy",
      ]);
      assert.equal(output.contact, locale(name).contact);
      for (const key of ["step", "cancel", "review"])
        assert.ok(output.text.includes(locale(name)[key]));
      const noAccounts = render({ name });
      assert.deepEqual(noAccounts.links, []);
      assert.ok(noAccounts.text.includes(locale(name).cancel));
    }
    const direct = render({
      page: { id: 21, handle: "ask", url: "/pages/ask" },
      translate: false,
    });
    assert.deepEqual(direct.links, ["/pages/ask"]);
    assert.equal(direct.contact, locale("en.default").contact);
    for (const key of ["step", "cancel", "review"])
      assert.ok(direct.text.includes(locale("en.default")[key]));
  });
  test("PS-09-01/06 + PS-15-06 empty account or policy routes keep the confirmation fallback only", () => {
    const output = render({
      accounts: true,
      accountUrl: "",
      policy: true,
      refundUrl: "",
    });
    assert.deepEqual(output.links, []);
    assert.match(output.text, /confirmation/);
  });
  test("PS-09-06 unsafe, offsite, unselected or missing page never creates an override link", () => {
    for (const page of [
      null,
      "https://example.test",
      {},
      { id: 1, url: "/pages/ask", handle: "other" },
      ...[
        "//evil.test/pages/ask",
        "https://evil.test/pages/ask",
        "/\\evil.test/pages/ask",
        "/products/ask",
        "/pages/../ask",
        "/pages/ask?ref=1",
        "/pages/ask#frag",
        '/pages/ask" onclick="alert(1)',
      ].map((url) => ({ url, handle: "ask", id: 2 })),
      ...[
        "..",
        "a?b",
        "bad%2Fpart",
        "//evil.test",
        "foo/../checkout",
        "x\\y",
        "one two",
      ].map((handle) => ({ id: 7, handle, url: "/pages/" + handle })),
    ]) {
      const output = render({ page });
      assert.deepEqual(output.links, []);
      assert.match(output.text, /order number/);
    }
  });
}
