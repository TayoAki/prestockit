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
  const english = locale("en.default");
  assert.match(english.step, /confirmation email/);
  assert.match(english.step, /order status page/);
  assert.match(english.step, /Manage or cancel your preorder/);
  assert.match(english.cancel, /does not need to approve/);
  assert.match(english.review, /refund/i);
  assert.match(english.review, /original payment method/);
  // The page is extra help. It must never read as the way to cancel.
  assert.match(page.label, /other questions/i);
  assert.match(page.info, /do not need it to cancel/);
  assert.doesNotMatch(page.label + page.info, /Cancel items|unavailable/);
  assert.doesNotMatch(english.contact, /cancel/i);
  assert.ok(
    help.indexOf("preorder.step") <
      help.indexOf("block.settings.cancel_contact"),
  );
});
test("5.4.8 no buyer text sends a preorder cancellation through a Shopify request or the store", () => {
  const old = [
    /Cancel items|Annuler les articles|Cancelar artículos/,
    /request a cancellation|demander une annulation|solicitar una cancelación/i,
    /reviews (each )?requests?|examine (les|chaque) demandes?|revisa (las|cada) solicitud/i,
    /until cancellation is confirmed|jusqu’à confirmation|hasta que se confirme/i,
    /order number|numéro de commande|número de pedido/i,
  ];
  const texts = [source, raw];
  const names = {
    "en.default": "Manage or cancel your preorder",
    fr: "Gérer ou annuler votre précommande",
    es: "Gestionar o cancelar tu reserva",
  };
  for (const name of languages) {
    const messages = locale(name);
    assert.equal(messages.or, undefined);
    assert.ok(messages.step.includes(names[name]));
    assert.ok(messages.account_intro.length > 5);
    texts.push(JSON.stringify(messages));
  }
  assert.deepEqual(
    languages.map((name) => Object.keys(locale(name)).join()),
    Array(3).fill(Object.keys(locale("en.default")).join()),
  );
  for (const text of texts)
    for (const pattern of old) assert.doesNotMatch(text, pattern);
});
test("the cancel link has one name per language everywhere a buyer meets it", async () => {
  // The storefront promises a link by name. The emails, the designed email
  // templates and the order status page must use exactly that name.
  const names = {
    en: "Manage or cancel your preorder",
    fr: "Gérer ou annuler votre précommande",
    es: "Gestionar o cancelar tu reserva",
  };
  const json = (path) => JSON.parse(readFileSync(path, "utf8"));
  const orderMail = await import("./features/order-mail/copy.js");
  const templates = await import("./features/html-templates/render.js");
  for (const [language, name] of Object.entries(names)) {
    const file = language === "en" ? "en.default" : language;
    assert.ok(locale(file).step.includes(name), language);
    const account = json(
      "extensions/prestockit-account/locales/" + file + ".json",
    );
    assert.equal(account.heading, name);
    assert.equal(account.portal, name);
    const strings = json("features/i18n/strings/" + language + ".json");
    assert.equal(strings["mail.manage"], name);
    assert.equal(templates.copy[language].manageLink, name);
    assert.ok(
      JSON.stringify(orderMail).includes(JSON.stringify(name)) ||
        Object.values(orderMail).some((value) =>
          JSON.stringify(value ?? null).includes(name),
        ),
      language,
    );
  }
  // Spanish says "reserva" in every string about the buyer's own link.
  const es = json("features/i18n/strings/es.json");
  for (const key of ["mail.manage", "mail.lateManage", "mail.late"])
    assert.doesNotMatch(es[key], /pedido anticipado/, key);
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
    assert.equal(doc.querySelector("[data-alert] [data-help-contact]"), null);
    assert.equal(doc.querySelector("[data-cancel-contact]"), null);
    return {
      text: help.textContent,
      links: [...help.querySelectorAll("a")].map((a) => a.getAttribute("href")),
      contact: help.querySelector("[data-help-contact]")?.textContent.trim(),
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
        "/policies/refund-policy",
        "/account",
        page.url,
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
    assert.match(output.text, /confirmation email/);
    assert.match(output.text, /Manage or cancel your preorder/);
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
      assert.match(output.text, /Manage or cancel your preorder/);
    }
  });
}
