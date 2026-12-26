import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { JSDOM } from "jsdom";

const source = (name) => readFileSync("extensions/preorder/" + name, "utf8");
const [liquid, raw] = source("blocks/preorder.liquid").split("{% schema %}");
const schema = JSON.parse(raw.split("{% endschema %}")[0]);
const setting = (id) => schema.settings.find((s) => s.id === id);
const locales = ["en", "fr", "es"];
const copy = (language) =>
  JSON.parse(
    source(
      "locales/" + (language === "en" ? "en.default" : language) + ".json",
    ),
  ).preorder;
const suffix = (language) => (language === "en" ? "" : "_" + language);
const notes = Object.fromEntries(
  locales.flatMap((language) =>
    ["preorder_note", "alert_note", "signup_note"].map((key) => [
      key + suffix(language),
      language + " " + key + " & gift wrap",
    ]),
  ),
);

test("PS-06-03/14/22 storefront messages opt in per block, with three independent locales", () => {
  assert.equal(setting("custom_messages")?.default, false);
  assert.equal(setting("alert_image")?.default, false);
  assert.equal(setting("message_style")?.default, "plain");
  for (const key of Object.keys(notes)) {
    assert.equal(setting(key)?.type, "textarea");
    assert.equal(setting(key).default, undefined);
  }
});

if (process.env.PS_THEME_RENDER === "1") {
  const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  const { Liquid } = createRequire(
    join(root, "@shopify", "theme", "package.json"),
  )("liquidjs");
  const render = (language, settings = {}, id = "qa", image = true) => {
    const engine = new Liquid({
      root: "extensions/preorder/snippets",
      extname: ".liquid",
    });
    engine.registerFilter("t", (key) => copy(language)[key.split(".")[1]]);
    engine.registerFilter("money_with_currency", (v) => v);
    engine.registerFilter("image_url", () => "/image.png?width=112&height=112");
    const html = engine.parseAndRenderSync(liquid, {
      block: {
        id,
        settings: {
          proxy: "/apps/stock-options",
          custom_messages: true,
          message_style: "accent",
          acknowledge: true,
          alert_image: true,
          translate: true,
          ...notes,
          ...settings,
        },
      },
      request: {
        design_mode: false,
        locale: {
          iso_code: { en: "en-US", fr: "fr-CA", es: "es-MX" }[language],
        },
      },
      product: {
        id: "999",
        featured_image: image ? "fixture" : null,
        selected_or_first_available_variant: {
          id: "11",
          selling_plan_allocations: [
            {
              selling_plan: { id: "77" },
              checkout_charge_amount: "19.90 CAD",
              price: "19.90 CAD",
            },
          ],
        },
      },
      template: { name: "product" },
      section: { id },
      theme: { id: "3" },
      routes: { root_url: "/" },
    });
    return (
      '<div class="shopify-section"><form id="product-form-' +
      id +
      '" action="/cart/add"><input name="id" value="11" type="hidden"></form>' +
      html +
      "</div>"
    );
  };
  const dom = (html) =>
    new JSDOM(html, {
      runScripts: "outside-only",
      url: "https://store.example.test/products/example",
      pretendToBeVisual: true,
    }).window;
  for (const language of locales) {
    test(
      "PS-06-03/11/14/22 " +
        language +
        " contextual messages preserve terms, consent, single-alert disclosure and neutral confirmation",
      async (t) => {
        const w = dom(render(language));
        t.after(() => w.close());
        const text = copy(language);
        const block = w.document.querySelector("stock-options");
        const q = (s) => block.querySelector(s);
        const posts = [];
        let fail = true;
        w.fetch = async (url, options) => {
          if (url.pathname.endsWith("/status"))
            return Response.json({
              mode: "preorder",
              plan: "77",
              eta: "2099-03-05",
              mail: true,
            });
          assert.equal(url.pathname, "/apps/stock-options/subscribe");
          posts.push(options.body);
          if (fail) return new Response(null, { status: 503 });
          return Response.json({ accepted: true, receipt: "synthetic" });
        };
        w.eval(source("assets/stock.js"));
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(q("[data-sale]").hidden, false);
        assert.equal(q("[data-alert]").hidden, false);
        const note = (name) => notes[name + suffix(language)];
        assert.equal(
          q("[data-sale] [data-psi-note]").textContent,
          note("preorder_note"),
        );
        assert.equal(
          q("[data-alert] [data-psi-note]").textContent,
          note("alert_note"),
        );
        assert.equal(q("[data-alert] img").alt, "");
        assert.ok(q("[data-terms]").textContent.includes(text.terms));
        assert.ok(q("[data-terms]").textContent.includes("19.90 CAD"));
        assert.ok(q("[data-terms]").textContent.includes("2099-03-05"));
        assert.ok(q("[data-ack-label]").textContent.includes(text.acknowledge));
        assert.ok(q("[data-preorder-help]").textContent.includes(text.review));
        assert.ok(q("[data-alert]").textContent.includes(text.disclosure));
        const email = q("[type=email]");
        email.value = "buyer@example.test";
        const status = q("[data-panel] [role=status]");
        await block.submit(false);
        assert.equal(status.textContent, text.unsaved);
        assert.equal(email.value, "buyer@example.test");
        fail = false;
        for (let i = 0; i < 2; i++) {
          email.value = "buyer@example.test";
          await block.submit(false);
          assert.equal(
            status.textContent,
            text.received + " " + note("signup_note"),
          );
        }
        assert.ok(posts.every((body) => !body.includes("_note")));
        assert.equal(posts.length, 3);
      },
    );
  }

  test("PS-06-14/22 opt-out, untranslated copy, empty and malicious input stay scoped and inactive where appropriate", () => {
    const w = dom(
      render("fr", { custom_messages: false, alert_image: false }, "first") +
        render("es", { translate: false }, "second") +
        render(
          "es",
          {
            preorder_note_es: "  ",
            alert_note_es: " <br> ",
            signup_note_es: " ",
          },
          "third",
          false,
        ) +
        render(
          "en",
          {
            preorder_note: "<img onerror=trigger()>" + "a".repeat(240),
            alert_note: "</p><script>trigger()</script><b>Read</b>",
            signup_note: '" onfocus="trigger() <em>thanks</em>',
            message_style: '" onclick="trigger()',
          },
          "fourth",
        ),
    );
    try {
      const [off, english, blank, safe] =
        w.document.querySelectorAll("stock-options");
      for (const block of [off, blank])
        assert.equal(block.querySelector("[data-psi-note], img"), null);
      assert.equal(off.dataset.msgReceived, copy("fr").received);
      assert.equal(blank.dataset.msgReceived, copy("es").received);
      assert.equal(
        english.querySelector("[data-alert] [data-psi-note]").textContent,
        notes.alert_note,
      );
      assert.equal(
        english.dataset.msgReceived,
        copy("en").received + " " + notes.signup_note,
      );
      assert.equal(safe.querySelector("script,b,[onerror]"), null);
      assert.equal(safe.hasAttribute("onclick"), false);
      assert.equal(safe.hasAttribute("onfocus"), false);
      assert.ok(safe.dataset.msgReceived.startsWith(copy("en").received + " "));
      assert.ok(
        safe.querySelector("[data-sale] [data-psi-note]").textContent.length <=
          160,
      );
      assert.equal(
        safe.querySelector("[data-alert] [data-psi-note]").textContent,
        "Read",
      );
      assert.equal(
        safe.querySelector("img").getAttribute("src"),
        "/image.png?width=112&height=112",
      );
      for (const el of w.document.querySelectorAll("[aria-describedby]")) {
        for (const id of el.getAttribute("aria-describedby").split(/\s+/)) {
          assert.ok(el.closest("stock-options").querySelector("#" + id));
        }
      }
    } finally {
      w.close();
    }
  });
  test("PS-06-22 blank translations and rejected confirmation markers preserve the localized standard text", () => {
    const w = dom(
      render(
        "fr",
        { preorder_note_fr: "", signup_note_fr: "{{placeholder}}" },
        "fr",
      ) +
        render(
          "es",
          { alert_note_es: "", signup_note_es: "Translation missing" },
          "es",
        ),
    );
    try {
      const [fr, es] = w.document.querySelectorAll("stock-options");
      assert.equal(fr.dataset.msgReceived, copy("fr").received);
      assert.equal(es.dataset.msgReceived, copy("es").received);
      assert.equal(fr.querySelector("[data-sale] [data-psi-note]"), null);
      assert.equal(es.querySelector("[data-alert] [data-psi-note]"), null);
    } finally {
      w.close();
    }
  });
  if (process.env.PS_MESSAGE_BROWSER) {
    test("PS-06-03/11/12/14/22 browser rendering preserves keyboard, accessible descriptions and all current signup terms", () => {
      const cases = Object.fromEntries(
        locales.map((language) => {
          const note = (id) => notes[id + suffix(language)];
          const sale = note("preorder_note") + " " + "x".repeat(105);
          return [
            language,
            {
              block: render(language, {
                ["preorder_note" + suffix(language)]: sale,
              }),
              sale,
              alert: note("alert_note"),
              disclosure: copy(language).disclosure,
              received: copy(language).received + " " + note("signup_note"),
            },
          ];
        }),
      );
      execFileSync("python3", ["-Bu", "placement/check-messages.py"], {
        input: JSON.stringify(cases),
        timeout: 90000,
        stdio: ["pipe", "inherit", "inherit"],
      });
    });
  }
}
