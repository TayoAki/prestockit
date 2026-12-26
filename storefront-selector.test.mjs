import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { setImmediate as tick } from "node:timers/promises";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { JSDOM } from "jsdom";

const read = (path) =>
  readFileSync(new URL("extensions/preorder/" + path, import.meta.url), "utf8");
const [liquid, schema] = read("blocks/preorder.liquid").split("{% schema %}");
const settings = JSON.parse(schema.split("{% endschema %}")[0]).settings;
const words = (lang) =>
  JSON.parse(read("locales/" + (lang === "en" ? "en.default" : lang) + ".json"))
    .preorder;

test("PS-06-07 the choice of a preorder or a restock email is opt-in and fully translated", () => {
  const field = settings.find((s) => s.id === "choice");
  assert.equal(field.type, "checkbox");
  assert.equal(field.default, false);
  for (const term of ["choice", "choice_buy", "choice_alert"]) {
    const all = ["en", "fr", "es"].map((lang) => words(lang)[term]);
    assert.ok(all.every((text) => text && text.trim().length > 10));
    assert.equal(new Set(all).size, 3);
    assert.ok(liquid.includes(all[0]));
  }
});

const sale = (id = "11") => ({
  mode: "preorder",
  plan: id === "11" ? "71" : "72",
  eta: id === "11" ? "2099-04-02" : "2099-05-01",
  mail: true,
});
const amount = (id) => (id === "11" ? "19,90 $ CAD" : "24,00 $ CAD");

let Liquid;
if (process.env.PS_THEME_RENDER === "1") {
  const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  ({ Liquid } = createRequire(join(root, "@shopify", "theme", "package.json"))(
    "liquidjs",
  ));
}

// Normal npm test uses a small DOM fixture. PS_THEME_RENDER=1 runs these same
// cases against the full block rendered by Shopify's local Liquid tooling.
function render(
  {
    lang = "en",
    choice = true,
    acknowledge = true,
    protectedPlan = true,
    extra = [],
  } = {},
  id = "11",
  charge = amount(id),
  plan = sale(id).plan,
) {
  if (!Liquid)
    return `<stock-options data-section="qa" data-root="/fr-ca/" data-id="${id}"
 data-block="one" data-product="42" data-version="2" data-plan-required data-proxy="/apps/stock-options">
 <span hidden data-full-charge="${plan}">${charge}</span>
 <p data-loading></p><button data-retry></button>
 <div data-panel hidden>
 ${choice && protectedPlan ? '<fieldset hidden data-choice="true"><input type="radio" name="action" value="preorder"><input type="radio" name="action" value="alert"></fieldset>' : ""}
 <div data-sale hidden><p data-terms></p>${acknowledge ? '<input type="checkbox" data-ack="true" required>' : ""}<button data-buy></button></div>
 <div data-alert hidden><p data-wait-instead></p><input type="email" required><button data-notify></button></div>
 <p role="status"></p></div>
 <details data-withdraw><p data-receipt><code></code></p><textarea></textarea><button data-remove></button><p role="status"></p></details>
 </stock-options>`;
  const engine = new Liquid({
    root: "extensions/preorder/snippets",
    extname: ".liquid",
  });
  engine.registerFilter("t", (key) => words(lang)[key.split(".")[1]]);
  engine.registerFilter("money_with_currency", (v) => v);
  return engine.parseAndRenderSync(liquid, {
    block: {
      id: "one",
      settings: {
        choice,
        acknowledge,
        translate: true,
        proxy: "/apps/stock-options",
      },
    },
    request: { locale: { iso_code: lang } },
    section: { id: "qa" },
    template: { name: "product" },
    theme: { id: "1" },
    routes: { root_url: "/fr-ca/" },
    product: {
      id: "42",
      requires_selling_plan: protectedPlan,
      selling_plan_groups: [{ name: "Preorder · ships " + sale(id).eta }],
      selected_or_first_available_variant: {
        id,
        selling_plan_allocations: [
          {
            selling_plan: { id: plan },
            price: charge,
            checkout_charge_amount: charge,
          },
          ...extra,
        ],
      },
    },
  });
}
const form =
  '<form action="/fr-ca/cart/add" id="product-form-qa"><input type="hidden" name="id" value="11"><input type="number" min="1" name="quantity" value="2"><button type="submit">Add</button></form>';
async function setup(t, options = {}) {
  const { window: w } = new JSDOM(
    '<section class="shopify-section">' +
      form +
      render(options) +
      "</section><prestockit-cart></prestockit-cart>",
    {
      url: "https://example.test/fr-ca/products/hat",
      runScripts: "outside-only",
      pretendToBeVisual: true,
    },
  );
  t.after(() => w.close());
  const node = (selector) => w.document.querySelector(selector);
  const writes = [],
    reviews = [],
    errors = [];
  const io = { status: sale, section: (id) => render(options, id) };
  node("prestockit-cart").review = (...args) => reviews.push(args);
  w.fetch = async (url, init) => {
    const body = init.body && JSON.parse(init.body);
    if (url.pathname === "/apps/stock-options/status")
      return Response.json(await io.status(body.id));
    if (url.searchParams.get("section_id") === "qa")
      return new Response(await io.section(url.searchParams.get("variant")));
    writes.push([url.pathname, body]);
    if (url.pathname === "/fr-ca/cart/add.js")
      return Response.json({
        items: body.items.map((i) => ({
          variant_id: i.id,
          key: i.id + ":cart",
          selling_plan_allocation: { selling_plan: { id: i.selling_plan } },
        })),
      });
    if (url.pathname === "/apps/stock-options/subscribe")
      return Response.json({ accepted: true, receipt: "synthetic" });
    errors.push(url.pathname);
    return new Response("", { status: 400 });
  };
  t.after(() => assert.deepEqual(errors, []));
  w.eval(read("assets/stock.js"));
  await tick();
  const block = node("stock-options");
  const field = node("[name=id]");
  const change = async (id) => {
    field.value = id;
    field.dispatchEvent(new w.Event("change", { bubbles: true }));
    await tick();
  };
  return {
    w,
    io,
    node,
    writes,
    reviews,
    block,
    change,
    group: node("[data-choice]"),
    paid: node('[value="preorder"]'),
    free: node('[value="alert"]'),
    ack: node("[data-ack]"),
    email: node("[type=email]"),
    salePanel: node("[data-sale]"),
    alert: node("[data-alert]"),
  };
}

test("PS-06-07 a selection never starts a purchase or signs up for mail, and acknowledgment cannot transfer", async (t) => {
  const {
    block,
    group,
    paid,
    free,
    ack,
    email,
    writes,
    salePanel,
    alert,
    reviews,
  } = await setup(t);
  assert.equal(group.hidden, false);
  assert.ok(!paid.checked && !free.checked && salePanel.hidden && alert.hidden);
  email.value = "test@example.test";
  await block.submit(true);
  await block.submit(false);
  paid.click();
  assert.ok(!salePanel.hidden && alert.hidden && !ack.checked);
  await block.submit(true);
  await block.submit(false);
  ack.click();
  free.click();
  assert.ok(salePanel.hidden && !alert.hidden && !ack.checked);
  await block.submit(true);
  assert.equal(writes.length, 0);
  await block.submit(false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0][0], "/apps/stock-options/subscribe");
  assert.equal(writes[0][1].email, "test@example.test");
  assert.ok(!("selling_plan" in writes[0][1]));
  paid.click();
  await block.submit(true);
  assert.equal(writes.length, 1);
  ack.click();
  await block.submit(true);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes.at(-1), [
    "/fr-ca/cart/add.js",
    {
      items: [
        {
          id: "11",
          selling_plan: "71",
          quantity: 2,
          properties: {
            _preorder_plan: "71",
            "Expected shipment": "2099-04-02",
          },
        },
      ],
    },
  ]);
  assert.deepEqual(reviews, [["11:cart", 2, "11", "71"]]);
});

test("PS-06-04 a variant change, quantity edit or changed availability clears both choices", async (t) => {
  const {
    node,
    block,
    io,
    change,
    group,
    paid,
    free,
    ack,
    salePanel,
    alert,
    writes,
  } = await setup(t);
  const select = () => {
    paid.click();
    ack.click();
  };
  const reset = () =>
    assert.ok(
      !paid.checked &&
        !free.checked &&
        !ack.checked &&
        alert.hidden &&
        salePanel.hidden,
    );
  select();
  await block.update(true);
  assert.ok(paid.checked && ack.checked);
  await change("12");
  reset();
  assert.match(node("[data-terms]").textContent, /24,00 .*2099-05-01/);
  select();
  node("[name=quantity]").value = "3";
  await block.submit(true);
  reset();
  select();
  io.status = (id) => ({ ...sale(id), mail: false });
  await block.submit(true);
  assert.ok(
    group.hidden &&
      !salePanel.hidden &&
      alert.hidden &&
      !paid.checked &&
      !ack.checked,
  );
  io.status = sale;
  await block.update(true);
  reset();
  select();
  io.section = (id) => render({}, id, "26,00 $ CAD");
  await block.submit(true);
  reset();
  io.section = (id) => render({}, id);
  await change("11");
  reset();
  assert.deepEqual(writes, []);
  select();
  await block.submit(true);
  assert.equal(writes[0][1].items[0].selling_plan, "71");
});

test("PS-06-07 an action changed during revalidation cannot finish the first purchase, even if the buyer switches back", async (t) => {
  const { block, io, paid, free, writes } = await setup(t, {
    acknowledge: false,
  });
  let release;
  io.section = () => new Promise((resolve) => (release = resolve));
  paid.click();
  const attempt = block.submit(true);
  await tick();
  free.click();
  paid.click();
  release(render({ acknowledge: false }));
  await attempt;
  assert.deepEqual(writes, []);
});

test("PS-06-07 malformed eligibility, a missing native allocation and stale terms cannot authorize adding", async (t) => {
  const { block, io, paid, ack, writes, node } = await setup(t);
  for (const state of [
    { ...sale(), mail: "false" },
    { ...sale(), mode: "native" },
    { ...sale(), plan: "7x" },
    { ...sale(), plan: 71 },
    { ...sale(), plan: "999" },
  ]) {
    io.status = () => state;
    await block.update(true);
    assert.equal(block.dataset.mounted, "error");
    assert.equal(node("[data-panel]").hidden, true);
    await block.submit(true);
  }
  io.status = sale;
  await block.update(true);
  paid.click();
  ack.click();
  io.section = () => render({}, "11", "19,90 $ CAD", "99");
  await block.submit(true);
  assert.ok(!paid.checked && !ack.checked);
  assert.deepEqual(writes, []);
});

test("PS-06-01 reconnecting a section cannot revive a prior choice or a pending purchase", async (t) => {
  const { block, w, io, paid, ack, salePanel, alert, writes, node } =
    await setup(t);
  const parent = block.parentElement;
  let release;
  io.section = () => new Promise((resolve) => (release = resolve));
  paid.click();
  ack.click();
  const pending = block.submit(true);
  await tick();
  block.remove();
  parent.append(block);
  await tick();
  assert.ok(!paid.checked && !ack.checked && salePanel.hidden && alert.hidden);
  release(render());
  await pending;
  await block.submit(true);
  assert.deepEqual(writes, []);
  const other = node("form");
  assert.equal(
    other.dispatchEvent(
      new w.Event("submit", { bubbles: true, cancelable: true }),
    ),
    false,
  );
  assert.equal(w.document.activeElement, paid);
});

test("PS-06-10 network failure suppresses the choice and recovery never selects a prior action", async (t) => {
  const { io, block, paid, ack, node, writes } = await setup(t);
  paid.click();
  ack.click();
  io.status = () => {
    throw Error("offline");
  };
  await block.update(true);
  assert.equal(node("[data-panel]").hidden, true);
  assert.equal(node("[data-retry]").hidden, false);
  await block.submit(true);
  io.status = sale;
  node("[data-retry]").click();
  await tick();
  assert.equal(block.dataset.mounted, "true");
  assert.ok(!paid.checked && !ack.checked);
  await block.submit(true);
  assert.deepEqual(writes, []);
});

test("PS-06-07 defaults, sole actions and ordinary variants retain their existing behavior", async (t) => {
  const off = await setup(t, { choice: false });
  assert.ok(!off.group && !off.alert.hidden && !off.salePanel.hidden);
  const { io, block, group, salePanel, alert, node } = await setup(t);
  for (const [state, buy, mail] of [
    [{ ...sale(), mail: false }, true, false],
    [{ mode: "alert", mail: true }, false, true],
    [{ mode: "blocked", mail: false }, false, false],
    [{ mode: "native", mail: false }, false, false],
  ]) {
    io.status = () => state;
    await block.update(true);
    assert.ok(group.hidden);
    assert.equal(salePanel.hidden, !buy);
    assert.equal(alert.hidden, !mail);
    assert.equal(node("[data-panel]").hidden, !buy && !mail);
  }
});

if (Liquid)
  test("PS-06-02 ambiguous native allocations never authorize a selected preorder", async (t) => {
    const extra = [
      {
        selling_plan: { id: "98" },
        price: "19,90 $ CAD",
        checkout_charge_amount: "9,95 $ CAD",
      },
    ];
    const { block, node, writes } = await setup(t, { extra });
    assert.equal(block.dataset.mounted, "error");
    assert.equal(node("[data-panel]").hidden, true);
    await block.submit(true);
    assert.deepEqual(writes, []);
  });

if (Liquid)
  test("PS-06-07 localized controls stay separate from the theme form and point to the actual terms", () => {
    for (const lang of ["en", "fr", "es"]) {
      const fragment = JSDOM.fragment(form + render({ lang }));
      const group = fragment.querySelector("fieldset[data-choice]");
      assert.equal(
        group.querySelector("legend").textContent,
        words(lang).choice,
      );
      const radios = [...group.elements];
      assert.equal(radios.length, 2);
      assert.equal(radios[0].name, radios[1].name);
      for (const input of radios) {
        assert.equal(input.form, null);
        assert.equal(input.checked, false);
        assert.ok(
          input.labels[0].textContent.includes(
            words(lang)[
              input.value === "preorder" ? "choice_buy" : "choice_alert"
            ],
          ),
        );
        assert.ok(
          fragment.getElementById(input.getAttribute("aria-describedby")),
        );
      }
      for (const options of [{ choice: false }, { protectedPlan: false }])
        assert.doesNotMatch(render({ lang, ...options }), /data-choice=/);
    }
  });

// Optional browser pass with PS_THEME_RENDER=1 and PS_PLAYWRIGHT_MODULE
// pointing to a local Playwright package. Intercept every request locally.
if (Liquid && process.env.PS_PLAYWRIGHT_MODULE) {
  const require = createRequire(import.meta.url);
  const { chromium, webkit } = require(process.env.PS_PLAYWRIGHT_MODULE);
  for (const engine of [chromium, webkit])
    test(
      "PS-06-07 accessible localized purchase choice in " + engine.name(),
      async (t) => {
        const chrome = engine === chromium;
        const browser = await engine.launch({
          ...(chrome && { channel: "chrome", chromiumSandbox: true }),
          headless: true,
          proxy: { server: "http://127.0.0.1:1" },
        });
        t.after(() => browser.close());
        for (const lang of ["en", "fr", "es"])
          for (const width of [320, 1366]) {
            const mobile = width === 320;
            const ctx = await browser.newContext({
              viewport: { width, height: 810 },
              isMobile: mobile,
              hasTouch: mobile,
              serviceWorkers: "block",
            });
            const page = await ctx.newPage(),
              errors = [],
              writes = [];
            page.setDefaultTimeout(4000);
            page.on("pageerror", (err) => errors.push(err.message));
            const url = "https://shop.example.test/fr-ca/products/hat";
            const content = `<!doctype html><html lang="${lang}"><meta charset="utf-8"><title>Hat</title><meta name="viewport" content="width=device-width"><style>${read("assets/stock.css")}</style><main class="shopify-section">${form}${render({ lang })}<prestockit-cart></prestockit-cart></main><script>document.querySelector('prestockit-cart').review=(...args)=>window.review=args</script><script>${read("assets/stock.js")}</script></html>`;
            await ctx.route("**/*", (route) => {
              const req = route.request(),
                u = new URL(req.url());
              if (req.url() === url)
                return route.fulfill({
                  contentType: "text/html",
                  body: content,
                });
              if (
                req.url().startsWith(url + "?") &&
                u.searchParams.get("section_id") === "qa"
              )
                return route.fulfill({
                  contentType: "text/html",
                  body: render({ lang }, u.searchParams.get("variant")),
                });
              if (
                u.origin === "https://shop.example.test" &&
                req.method() === "POST"
              ) {
                const body = req.postDataJSON();
                if (u.pathname === "/apps/stock-options/status")
                  return route.fulfill({ json: sale(body.id) });
                writes.push([u.pathname, body]);
                if (u.pathname === "/apps/stock-options/subscribe")
                  return route.fulfill({
                    json: { accepted: true, receipt: "test" },
                  });
                if (u.pathname === "/fr-ca/cart/add.js")
                  return route.fulfill({
                    json: {
                      items: [
                        {
                          variant_id: "12",
                          key: "12:x",
                          selling_plan_allocation: {
                            selling_plan: { id: "72" },
                          },
                        },
                      ],
                    },
                  });
              }
              errors.push(u.pathname);
              return route.abort();
            });
            await page.goto(url);
            const copy = words(lang);
            const paid = page.getByRole("radio", { name: copy.choice_buy }),
              free = page.getByRole("radio", { name: copy.choice_alert });
            const buy = page.locator("[data-buy]"),
              notify = page.locator("[data-notify]"),
              ack = page.locator("[data-ack]");
            await page.getByRole("group", { name: copy.choice }).waitFor();
            assert.ok(!(await paid.isChecked()) && !(await free.isChecked()));
            assert.ok(!(await buy.isVisible()) && !(await notify.isVisible()));
            await paid.focus();
            await page.keyboard.press("Space");
            assert.ok(await buy.isVisible());
            await buy.press("Enter");
            assert.ok(await ack.evaluate((el) => el.matches(":focus")));
            assert.equal(writes.length, 0);
            await ack.press("Space");
            await paid.press("ArrowDown");
            assert.ok((await free.isChecked()) && !(await ack.isChecked()));
            assert.ok(!(await buy.isVisible()) && (await notify.isVisible()));
            await page.locator('[type="email"]').fill("synthetic@example.test");
            await notify.press("Enter");
            await page.locator("[data-withdraw][open]").waitFor();
            assert.equal(writes[0][0], "/apps/stock-options/subscribe");
            const activate = async (control) =>
              mobile ? control.tap() : control.press("Space");
            await activate(paid);
            await activate(ack);
            await page.locator("[name=id]").evaluate((el) => {
              el.value = "12";
              el.dispatchEvent(new Event("change", { bubbles: true }));
            });
            await page
              .locator("[data-terms]")
              .filter({ hasText: "2099-05-01" })
              .waitFor({ state: "attached" });
            assert.ok(
              !(await paid.isChecked()) &&
                !(await ack.isChecked()) &&
                !(await buy.isVisible()),
            );
            await activate(paid);
            assert.ok(
              (await page.locator("[data-terms]").textContent()).includes(
                copy.terms,
              ),
            );
            assert.ok(
              await page.evaluate(
                () => document.documentElement.scrollWidth <= window.innerWidth,
              ),
            );
            await page.addScriptTag({
              path: require.resolve("axe-core/axe.min.js"),
            });
            const violations = await page.evaluate(async () =>
              (
                await window.axe.run(document.querySelector("stock-options"))
              ).violations.map((v) => v.id),
            );
            assert.deepEqual(violations, []);
            await activate(ack);
            await activate(buy);
            await page.waitForFunction(() => !!window.review);
            assert.deepEqual(await page.evaluate(() => window.review), [
              "12:x",
              2,
              "12",
              "72",
            ]);
            assert.equal(writes.length, 2);
            assert.equal(writes[1][1].items[0].selling_plan, "72");
            assert.deepEqual(errors, []);
            await ctx.close();
          }
      },
    );
}
