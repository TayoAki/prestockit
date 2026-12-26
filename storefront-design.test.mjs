import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";
import { JSDOM } from "jsdom";

const base = "extensions/preorder/";
const source = (name) => readFileSync(base + name, "utf8");
const [template, schema] = source("blocks/preorder.liquid").split(
  "{% schema %}",
);
const parser = source("snippets/button-tokens.liquid");
const css = source("assets/stock.css");
const allowed = [
  ["border-radius", "r", ["0px", "4px", "8px", "16px"]],
  ["border-width", "b", ["1px", "2px", "3px"]],
  ["font-weight", "w", ["400", "500", "600", "700"]],
];

test("PS-06-21 design tokens require a second opt-in and never interpolate input into HTML or CSS", () => {
  const { settings } = JSON.parse(schema.split("{% endschema %}")[0]);
  for (const id of ["custom_design", "custom_tokens"])
    assert.equal(settings.find((x) => x.id === id).default, false);
  const field = settings.find((x) => x.id === "button_rules");
  assert.equal(field.type, "textarea");
  assert.equal(field.default, undefined);
  assert.equal(template.match(/block\.settings\.button_rules/g)?.length, 1);
  assert.match(
    template,
    /render 'button-tokens', declarations: block\.settings\.button_rules/,
  );
  assert.match(template, /data-psi-tokens="{{ psi_tokens \| escape }}"/);
  assert.doesNotMatch(
    parser,
    /\{\{|\becho\s+(?:declarations|rule|parts|input|property|value)\b/,
  );
  assert.ok(
    template.indexOf("if contrast < 4.5") <
      template.indexOf("elsif block.settings.custom_tokens"),
  );
});

test("PS-06-21 every accepted token has exactly one static, button-scoped CSS property", () => {
  const scope = "stock-options[data-design][data-psi-tokens";
  const targets = ":is(button[data-buy], button[data-notify])";
  const styles = new JSDOM("<style>" + css + "</style>").window;
  try {
    const rules = Array.from(styles.document.styleSheets[0].cssRules)
      .filter((r) => r.selectorText?.includes("data-psi-tokens"))
      .map(({ selectorText, style }) => ({
        selectorText: selectorText.replace(/\s+/g, " "),
        style,
      }));
    const expected = new Set();
    for (const [property, prefix, values] of allowed)
      for (const value of values) {
        const token = prefix + parseInt(value, 10);
        expected.add(token);
        const matching = rules.filter(
          (rule) =>
            rule.selectorText === scope + '~="' + token + '"] ' + targets,
        );
        assert.equal(matching.length, 1, token);
        // CSSOM expands border-width to four additional subproperties.
        assert.equal(
          matching[0].style.cssText,
          property + ": " + value + " !important;",
        );
      }
    assert.equal(rules.length, expected.size + 1);
    assert.ok(rules.some((r) => r.selectorText === scope + "] " + targets));
    assert.deepEqual(
      new Set(
        [...parser.matchAll(/assign (?:radius|width|weight) = '([^']+)'/g)].map(
          (m) => m[1],
        ),
      ),
      expected,
    );
  } finally {
    styles.close();
  }
});

// Isolated acceptance checks. No Shopify CLI runtime dependency in npm test.
if (process.env.PS_THEME_RENDER === "1") {
  const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  const { Liquid } = createRequire(
    join(root, "@shopify", "theme", "package.json"),
  )("liquidjs");
  const engine = new Liquid({ root: base + "snippets", extname: ".liquid" });
  // Shopify-specific color and currency filters are absent from LiquidJS.
  // Supply fixed outputs from the two synthetic color pairs and allocation.
  engine.registerFilter("color_to_hex", (v) => v);
  engine.registerFilter("color_contrast", (bg, fg) => (bg === fg ? 1 : 21));
  engine.registerFilter("money_with_currency", (v) => v);
  const design = "border-radius: 16px; border-width: 3px; font-weight: 700;";
  const render = (settings = {}, editor = true, id = "1", source = template) =>
    engine.parseAndRenderSync(source, {
      block: {
        id,
        settings: {
          button_bg: "#000000",
          button_fg: "#ffffff",
          typography: "theme",
          custom_design: true,
          custom_tokens: true,
          button_rules: design,
          acknowledge: true,
          proxy: "/apps/stock-options",
          ...settings,
        },
      },
      request: { design_mode: editor },
      theme: { id: "17" },
      template: { name: "product" },
      section: { id },
      product: {
        id,
        selected_or_first_available_variant: {
          id,
          selling_plan_allocations: [
            {
              selling_plan: { id: "21" },
              checkout_charge_amount: "12.00 USD",
              price: "12.00 USD",
            },
          ],
        },
      },
      routes: { root_url: "/" },
    });
  const tokens = (declarations) =>
    engine
      .renderFileSync("button-tokens", { declarations })
      .trim()
      .replace(/ +/g, " ");
  test("PS-06-21 Liquid renders all fixed combinations and disabled controls preserve the base design", () => {
    for (const [key, prefix, values] of allowed)
      for (const value of values)
        assert.equal(
          tokens("  " + key + " : " + value + "; "),
          prefix + parseInt(value, 10),
        );
    for (const r of allowed[0][2])
      for (const b of allowed[1][2])
        for (const w of allowed[2][2])
          assert.equal(
            tokens(
              "  font-weight: " +
                w +
                ";\n border-width:" +
                b +
                ";border-radius:" +
                r +
                ";",
            ),
            "r" + parseInt(r, 10) + " b" + parseInt(b, 10) + " w" + w,
          );
    assert.match(render(), /data-psi-tokens="r16 b3 w700"/);
    assert.doesNotMatch(
      render({ custom_design: false }),
      /data-design=|data-psi-tokens=/,
    );
    assert.doesNotMatch(render({ custom_tokens: false }), /data-psi-tokens=/);
    assert.doesNotMatch(render({ button_fg: "#000000" }), /data-psi-tokens=/);
    assert.match(
      render({ button_fg: "#000000" }),
      /--psi-bg:#142c36;--psi-fg:#ffffff/,
    );
    assert.match(render({ button_fg: "#000000" }), /Colors were reset/);
    assert.doesNotMatch(
      render({ button_fg: "#000000" }, false),
      /Colors were reset/,
    );
  });
  test("PS-06-21 Shopify's snippet markers cannot mask invalid overrides or split allowed CSS tokens", () => {
    const marked = template.replace(
      /{% render 'button-tokens', declarations: block.settings.button_rules %}/,
      "<!-- BEGIN app snippet: button-tokens -->\n$&<!-- END app snippet -->",
    );
    assert.notEqual(marked, template);
    for (const editor of [false, true]) {
      const rejected = render(
        { button_rules: "display: none" },
        editor,
        "1",
        marked,
      );
      assert.doesNotMatch(
        rejected,
        /data-psi-tokens=|display: none|BEGIN app snippet/,
      );
      assert.equal(rejected.includes("Button rules were ignored"), editor);
      assert.match(
        render({}, editor, "1", marked),
        /data-psi-tokens="r16 b3 w700"/,
      );
    }
  });
  test("PS-06-21 invalid or colliding declarations discard the entire set with editor-only feedback", () => {
    for (const button_rules of [
      "",
      "font-weight: 700:",
      "font-weight:700;;",
      "border-width: 1px; border-width: 1px",
      "font-weight: 500; font-weight: 600",
      "border-radius: 8px; border-radius: 4px",
      "border-radius: 16px; position: fixed",
      "font-weight:700;visibility:hidden",
      "opacity:0",
      "color:#fff",
      "z-index:2",
      "background-image:url(https://invalid.test/x)",
      "button {border-radius:4px}",
      "[data-terms]{ display:none }",
      "border-width:0px",
      "font-weight:700 !important",
      "border-radius: calc(1px + 7px)",
      "--psi-bg: black",
      "font-weight: 700; @import 'https://invalid.test/x'",
      "font-weight:400; </style><script>alert(1)</script>",
      "font-weight:700;" + " ".repeat(150) + "border-width:1px",
    ]) {
      assert.equal(tokens(button_rules), "invalid", button_rules);
      assert.match(render({ button_rules }), /Button rules were ignored/);
      const page = render({ button_rules }, false);
      assert.doesNotMatch(
        page,
        /Button rules were ignored|data-psi-tokens=|invalid\.test|<script>/,
      );
      assert.match(page, /I understand I’ll pay in full/);
    }
  });
  test("PS-06-21 desktop and mobile Chromium preserve terms, activation and neighboring buttons", () => {
    const blocks = [
      {},
      { custom_tokens: false },
      { button_rules: "border-width: 3px; [data-terms]{display:none}" },
    ]
      .map((settings, index) => {
        const id = String(index + 1);
        return (
          '<section class="shopify-section"><form id="product-form-' +
          id +
          '"><input name="id" value="' +
          id +
          '"></form>' +
          render(settings, false, id) +
          "</section>"
        );
      })
      .join("");
    execFileSync(
      "python3",
      ["-B", "extensions/storefront-source/check-design.py"],
      {
        timeout: 30000,
        input:
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>button{font-weight:400;border-radius:0px}' +
          css +
          '</style><button id="theme">Theme</button>' +
          blocks +
          "<script>" +
          source("assets/stock.js") +
          "</script>",
      },
    );
  });
}
