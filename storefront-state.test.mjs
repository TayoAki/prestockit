import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { gzipSync } from "node:zlib";
import { budget } from "./extensions/storefront-source/budget.mjs";
const js = readFileSync("extensions/preorder/assets/stock.js", "utf8");
const liquid = readFileSync(
  "extensions/preorder/blocks/preorder.liquid",
  "utf8",
).replace(
  /{% render 'preorder-charges'.*?%}/,
  readFileSync("extensions/preorder/snippets/preorder-charges.liquid", "utf8"),
);
const offerScript = readFileSync("extensions/preorder/assets/review.js", "utf8");
const offerLiquid = readFileSync(
  "extensions/preorder/blocks/offer.liquid",
  "utf8",
);
const next = () => new Promise((r) => setImmediate(r));
const preorder = {
  mode: "preorder",
  plan: "31",
  eta: "2099-05-03",
  mail: true,
};
function html(id, price = "16,00 $ CAD", plan = "31", acknowledge = false) {
  const root = liquid
    .split("{% schema")[0]
    .replace(
      /{% if block.settings.acknowledge %}[\s\S]*?<\/label>\s*{% endif %}/,
      (text) => (acknowledge ? text : ""),
    )
    .replace("{{ block.settings.acknowledge | escape }}", "true")
    .replace(/{%.*?%}/g, "")
    .replaceAll("{{ section.id | escape }}", "s")
    .replaceAll("{{ block.id | escape }}", "b")
    .replace("{{ routes.root_url | escape }}", "/fr-ca/")
    .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options")
    .replace("{{ product.selected_or_first_available_variant.id }}", id)
    .replace("{{ product.id }}", "800")
    .replace("{{ theme.id }}", "100")
    .replace("{{ allocation.selling_plan.id }}", plan)
    .replace(
      "{{ allocation.checkout_charge_amount | money_with_currency | strip_html | escape }}",
      price,
    );
  return (
    '<div class="shopify-section"><form id="product-form-s"><input name="id" value="' +
    id +
    '"><button type="submit">Add</button></form>' +
    root +
    "</div>"
  );
}
async function mount(
  t,
  responder,
  initial = "16,00 $ CAD",
  acknowledge = false,
) {
  const w = new JSDOM(html("10", initial, "31", acknowledge), {
    runScripts: "outside-only",
    url: "https://shop.example.org/fr-ca/products/demo",
    pretendToBeVisual: true,
  }).window;
  t.after(() => w.close());
  const calls = [];
  w.fetch = async (url, options) => {
    const body = options.body && JSON.parse(options.body);
    calls.push({ url, body });
    return responder(url, body);
  };
  w.eval(js);
  await next();
  const block = w.document.querySelector("stock-options");
  return { block, w, calls, field: w.document.querySelector("[name=id]") };
}
for (const amount of ["16,00 $ CAD", "10,76 €", "¥1,899"]) {
  test(
    "PS-06-08 + PS-07-02 binds native presentment amount and rechecks the selected plan " +
      amount,
    async (t) => {
      const { block, calls } = await mount(
        t,
        (url, body) => {
          if (url.pathname.endsWith("/status")) {
            assert.equal(body.version, 2);
            return Response.json(preorder);
          }
          if (url.searchParams.has("section_id"))
            return new Response(html("10", amount));
          return Response.json({
            items: [
              {
                variant_id: 999,
                selling_plan_allocation: { selling_plan: { id: 31 } },
              },
            ],
          });
        },
        amount,
      );
      assert.equal(block.dataset.mounted, "true");
      assert.ok(
        block.querySelector("[data-terms]").textContent.includes(amount),
      );
      assert.equal(block.querySelector("[data-wait-instead]").hidden, false);
      await block.submit(true);
      assert.equal(calls[2].url.searchParams.get("section_id"), "s");
      assert.equal(calls[2].url.searchParams.get("variant"), "10");
      assert.equal(calls[3].url.pathname, "/fr-ca/cart/add.js");
      assert.equal(calls[3].body.items[0].selling_plan, "31");
      assert.match(
        block.querySelector("[data-panel] [role=status]").textContent,
        /could not be confirmed/,
      );
    },
  );
}
test("PS-06-04 late response after M to L to M cannot replace the current size", async (t) => {
  let resolve,
    n = 0;
  const delayed = new Promise((r) => (resolve = r));
  const { block, field } = await mount(t, () =>
    ++n === 2 ? delayed : Response.json(preorder),
  );
  field.value = "11";
  const old = block.update();
  assert.equal(block.querySelector("[data-panel]").hidden, true);
  field.value = "10";
  await block.update();
  resolve(Response.json({ mode: "blocked", mail: false }));
  await old;
  assert.equal(block.variant, "10");
  assert.equal(block.state.plan, "31");
  assert.equal(block.querySelector("[data-sale]").hidden, false);
});
test("PS-06-09 + PS-07-10 restored tabs revalidate even when the size never changed", async (t) => {
  let paused = false;
  const { block, w, calls } = await mount(t, () =>
    Response.json(paused ? { mode: "blocked", mail: false } : preorder),
  );
  paused = true;
  w.dispatchEvent(new w.PageTransitionEvent("pageshow", { persisted: true }));
  await next();
  assert.equal(block.querySelector("[data-panel]").hidden, true);
  assert.equal(block.querySelector("[data-sale]").hidden, true);
  await block.submit(true);
  assert.equal(calls.length, 2);
  block.remove();
  w.dispatchEvent(new w.PageTransitionEvent("pageshow", { persisted: true }));
  await next();
  assert.equal(calls.length, 2);
});
test("PS-06-09 price change between display and submit requires a new confirmation", async (t) => {
  const { block, calls } = await mount(t, (url) =>
    url.searchParams.has("section_id")
      ? new Response(html("10", "18,00 $ CAD"))
      : Response.json(preorder),
  );
  await block.submit(true);
  assert.match(block.querySelector("[data-terms]").textContent, /18,00/);
  assert.match(
    block.querySelector("[data-panel] [role=status]").textContent,
    /changed/,
  );
  assert.ok(calls.every(({ url }) => !url.pathname.endsWith("/cart/add.js")));
});
test("PS-06-10 missing allocation or mismatched plan fails closed and retry can recover", async (t) => {
  let plan = "999";
  const { block, calls } = await mount(t, (url) =>
    url.searchParams.has("section_id")
      ? new Response(html("10"))
      : Response.json({ ...preorder, plan }),
  );
  assert.equal(block.dataset.mounted, "error");
  assert.equal(block.querySelector("[data-retry]").hidden, false);
  await block.submit(true);
  assert.equal(calls.length, 1);
  plan = "31";
  block.querySelector("[data-retry]").click();
  await next();
  assert.equal(block.dataset.mounted, "true");
  assert.equal(block.querySelector("[data-sale]").hidden, false);
});
test("PS-11-07 + PS-11-10 private withdrawal via POST without putting codes in URLs", async (t) => {
  const { block, calls } = await mount(t, (url) =>
    url.pathname.endsWith("/status")
      ? Response.json({ mode: "alert", mail: true })
      : Response.json({ accepted: true, receipt: "test-receipt" }),
  );
  assert.match(
    block.querySelector("[data-alert]").textContent,
    /does not reserve/,
  );
  assert.equal(block.querySelector("[data-sale]").hidden, true);
  block.querySelector("[type=email]").value = "fixture@example.test";
  await block.submit(false);
  assert.equal(calls[1].body.version, 2);
  assert.equal(block.querySelector("textarea").value, "test-receipt");
  await block.withdraw();
  assert.equal(calls[2].url.pathname, "/apps/stock-options/withdraw");
  assert.deepEqual(calls[2].body, { receipt: "test-receipt" });
  assert.equal(block.querySelector("textarea").value, "");
  assert.ok(!block.textContent.includes("test-receipt"));
});
test("PS-11-10 duplicate signups retain the original private receipt across variants and section replacement", async (t) => {
  let attempt = 0;
  const { block, field, w, calls } = await mount(t, (url) => {
    if (url.pathname.endsWith("/subscribe"))
      return Response.json({ accepted: true, receipt: "opaque-" + ++attempt });
    if (url.pathname.endsWith("/withdraw"))
      return new Response(null, { status: 202 });
    return Response.json({ mode: "alert", mail: true });
  });
  const signup = async (root, address, code) => {
    const email = root.querySelector("[type=email]");
    email.value = address;
    email.dispatchEvent(new w.Event("input"));
    assert.equal(root.querySelector("textarea").value, "");
    assert.equal(root.querySelector("[data-receipt]").hidden, true);
    await root.submit(false);
    assert.equal(root.querySelector("textarea").value, code);
    assert.equal(root.querySelector("code").textContent, code);
    assert.equal(email.value, "");
  };
  const a = "one@example.test";
  await signup(block, a, "opaque-1");
  await signup(block, a.toUpperCase(), "opaque-1");
  await signup(block, "two@example.test", "opaque-3");
  assert.ok(!block.textContent.includes("opaque-1"));
  field.value = "20";
  await block.update();
  assert.ok(!block.textContent.includes("opaque-3"));
  await signup(block, a, "opaque-4");
  field.value = "10";
  const replacement = block.cloneNode(true);
  block.replaceWith(replacement);
  await next();
  assert.ok(!replacement.textContent.includes("opaque-"));
  await signup(replacement, a, "opaque-1");
  await replacement.withdraw();
  assert.deepEqual(calls.at(-1).body, { receipt: "opaque-1" });
  await signup(replacement, a, "opaque-6");
  assert.equal(w.localStorage.length + w.sessionStorage.length, 0);
  assert.ok(calls.every(({ url }) => !/opaque-|example.test/.test(url.href)));
});
test("PS-11-10 returning buyers can withdraw when enrollment is off or stock has returned", async (t) => {
  for (const mode of ["native", "blocked", "unmanaged"]) {
    const { block, calls } = await mount(t, (url) =>
      url.pathname.endsWith("/status")
        ? Response.json({ mode, mail: false })
        : new Response(null, { status: 202 }),
    );
    assert.equal(block.querySelector("[data-alert]").hidden, true);
    assert.equal(block.querySelector("[data-panel]").hidden, true);
    const details = block.querySelector("[data-withdraw]");
    assert.equal(details.hidden, false);
    details.open = true;
    assert.equal(details.querySelector("textarea").value, "");
    details.querySelector("textarea").value = "saved-private-code";
    await block.withdraw();
    assert.deepEqual(calls.at(-1).body, { receipt: "saved-private-code" });
    assert.equal(details.querySelector("textarea").value, "");
    assert.match(
      details.querySelector("[role=status]").textContent,
      /processed/,
    );
  }
});
test("App block JS stays within the Shopify asset threshold", () => {
  // Per-asset budgets: extensions/storefront-source/budget.mjs.
  assert.ok(Buffer.byteLength(js) <= budget.stock.raw);
  assert.ok(gzipSync(js).length <= budget.stock.gzip);
  assert.ok(Buffer.byteLength(offerScript) <= budget.review.raw);
  assert.ok(gzipSync(offerScript).length <= budget.review.gzip);
  assert.ok(gzipSync(js).length + gzipSync(offerScript).length <= 10000);
});

function offerBlock(
  { w, block },
  { badge = true, countdown = true, locale = "en.default" } = {},
) {
  const words = JSON.parse(
    readFileSync("extensions/preorder/locales/" + locale + ".json", "utf8"),
  ).preorder;
  w.document.documentElement.lang = locale.split(".")[0];
  const template = w.document.createElement("template");
  const raw = offerLiquid.slice(
    offerLiquid.indexOf("<prestockit-offer"),
    offerLiquid.indexOf("</prestockit-offer>") + 19,
  );
  template.innerHTML = raw
    .replace(/{% if block.settings.badge %}[\s\S]*?{% endif %}/, (s) =>
      badge ? s : "",
    )
    .replace(/{% if block.settings.countdown %}[\s\S]*?{% endif %}/, (s) =>
      countdown ? s : "",
    )
    .replace(/{%.*?%}/g, "")
    .replace("{{ section.id | escape }}", "s")
    .replace("{{ theme.id }}", "100")
    .replace("{{ product.id }}", "800")
    .replace("{{ block.shopify_attributes }}", "")
    .replace("{{ 'preorder.badge' | t | escape }}", words.badge)
    .replace("{{ 'preorder.countdown' | t | escape }}", words.countdown);
  const view = template.content.firstElementChild;
  block.after(view);
  w.eval(offerScript);
  return view;
}

test("PS-06-17/19 optional product-only controls default off and keep all buyer locales complete", () => {
  const schema = JSON.parse(
    offerLiquid.split("{% schema %}")[1].split("{% endschema %}")[0],
  );
  assert.deepEqual(schema.enabled_on, { templates: ["product"] });
  assert.deepEqual(
    schema.settings.map((s) => [s.id, s.default]),
    [
      ["badge", false],
      ["countdown", false],
    ],
  );
  assert.match(
    offerLiquid,
    /if block.settings.badge or block.settings.countdown/,
  );
  assert.equal(schema.javascript, "review.js");
  assert.doesNotMatch(liquid, /(?:offer|review)\.js/);
  for (const locale of ["en.default", "fr", "es"]) {
    const words = JSON.parse(
      readFileSync("extensions/preorder/locales/" + locale + ".json", "utf8"),
    ).preorder;
    assert.ok(words.badge.trim() && words.countdown.trim());
  }
});

test("PS-06-17 only a current verified allocation shows a badge and pause removes it without another status feed", async (t) => {
  let state = preorder;
  const fixture = await mount(t, (url) =>
    url.searchParams.has("section_id")
      ? new Response(html(url.searchParams.get("variant")))
      : Response.json(state),
  );
  const { block, calls, field } = fixture;
  const view = offerBlock(fixture, { locale: "fr" });
  assert.equal(view.hidden, false);
  assert.equal(
    view.querySelector("[data-badge]").textContent,
    "Disponible en précommande",
  );
  assert.equal(view.querySelector("[data-countdown]").hidden, true);
  assert.equal(calls.length, 1);
  state = { mode: "blocked", mail: true };
  await block.update(true);
  await next();
  assert.equal(view.hidden, true);
  assert.equal(block.querySelector("[data-alert]").hidden, false);
  state = preorder;
  await block.update(true);
  await next();
  assert.equal(view.hidden, false);
  field.value = "11";
  state = { mode: "native", mail: false };
  await block.update();
  await next();
  assert.equal(view.hidden, true);
  assert.equal(
    calls.filter((c) => c.url.pathname.endsWith("/status")).length,
    4,
  );
  assert.equal(
    calls.some((c) => c.url.pathname.includes("/cart")),
    false,
  );
});

test("PS-06-19 clock skew cannot extend the server cutoff and duplicate displays trigger just one expiry recheck", async (t) => {
  const serverNow = Date.parse("2099-05-01T08:00:00Z");
  let state = { ...preorder, serverNow, ends: serverNow + 6500 };
  const fixture = await mount(t, (url) =>
    url.searchParams.has("section_id")
      ? new Response(html("10"))
      : Response.json(state),
  );
  const { block, w, calls } = fixture;
  let elapsed = 0;
  Object.defineProperty(w.performance, "now", { value: () => elapsed });
  w.Date.now = () => Date.parse("2200-05-01T08:00:00Z");
  await block.update(true);
  const view = offerBlock(fixture, { locale: "es" });
  const second = offerBlock(fixture, { badge: false, locale: "es" });
  const time = view.querySelector("time");
  assert.equal(second.hidden, false);
  assert.equal(time.dateTime, new Date(state.ends).toISOString());
  assert.match(time.textContent, /7/);
  assert.match(view.textContent, /Las reservas cierran en/);
  assert.equal(
    view.querySelector("[data-countdown]").getAttribute("aria-live"),
    "off",
  );
  elapsed = 2100;
  block.dataset.mounted = "true";
  await next();
  assert.match(time.textContent, /5/);
  const n = calls.length;
  state = { mode: "blocked", mail: false };
  elapsed = 6500;
  block.dataset.mounted = "true";
  await next();
  assert.equal(view.hidden, true);
  assert.equal(second.hidden, true);
  assert.equal(time.textContent, "");
  assert.equal(calls.length, n + 1);
  assert.ok(calls.at(-1).url.pathname.endsWith("/status"));
  assert.equal(block.querySelector("[data-sale]").hidden, true);
  assert.equal(block.form().hasAttribute("data-stock-plan"), true);
});

test("PS-06-19 expiry during the final price check blocks cart addition without an optional countdown", async (t) => {
  const serverNow = Date.parse("2099-05-01T08:00:00Z");
  const active = { ...preorder, serverNow, ends: serverNow + 5000 };
  let elapsed = 0;
  const { block, w, calls } = await mount(t, (url) => {
    if (url.searchParams.has("section_id")) {
      elapsed = 5000;
      return new Response(html("10"));
    }
    return Response.json(elapsed ? { mode: "blocked", mail: true } : active);
  });
  Object.defineProperty(w.performance, "now", { value: () => elapsed });
  w.Date.now = () => Date.parse("2020-01-01T00:00:00Z");
  assert.equal(block.querySelector("[data-sale]").hidden, false);
  assert.equal(w.document.querySelector("prestockit-offer"), null);
  await block.submit(true);
  assert.equal(calls[2].url.searchParams.get("section_id"), "s");
  assert.ok(calls.every(({ url }) => !url.pathname.endsWith("/cart/add.js")));
  assert.equal(block.querySelector("[data-sale]").hidden, true);
  assert.equal(block.querySelector("[data-alert]").hidden, false);
  assert.equal(block.form().hasAttribute("data-stock-plan"), true);
});

test("PS-06-19 resume waits for a fresh allocation and malformed, stale or cross-product data never shows a countdown", async (t) => {
  const serverNow = Date.parse("2099-05-01T08:00:00Z");
  const initial = { ...preorder, serverNow, ends: serverNow + 100000 };
  let state = initial;
  const fixture = await mount(t, async (url) =>
    url.searchParams.has("section_id")
      ? new Response(html("10"))
      : Response.json(await state),
  );
  const { block, w } = fixture;
  const view = offerBlock(fixture);
  assert.equal(view.hidden, false);
  let release;
  state = new Promise((resolve) => (release = resolve));
  w.dispatchEvent(new w.PageTransitionEvent("pageshow", { persisted: true }));
  assert.equal(view.hidden, true);
  release(initial);
  await next();
  assert.equal(view.hidden, false);
  view.dataset.product = "801";
  block.dataset.mounted = "true";
  await next();
  assert.equal(view.hidden, true);
  view.dataset.product = "800";
  for (const amend of [
    { serverNow: null },
    { ends: "999" },
    { ends: Date.parse(preorder.eta + "T12:00Z") },
  ]) {
    state = { ...initial, ...amend };
    await block.update(true);
    await next();
    assert.equal(view.hidden, true);
  }
  state = initial;
  await block.update(true);
  await next();
  assert.equal(view.hidden, false);
  block.state.observed -= 31001;
  block.dataset.mounted = "true";
  await next();
  assert.equal(view.hidden, true);
  block.remove();
  await next();
  assert.equal(view.hidden, true);
});

test("PS-07-17 confirmation defaults off, describes its scope and keeps the three buyer locales complete", async (t) => {
  const { settings } = JSON.parse(
    liquid.split("{% schema %}")[1].split("{% endschema %}")[0],
  );
  const option = settings.find((s) => s.id === "acknowledge");
  assert.equal(option.type, "checkbox");
  assert.equal(option.default, false);
  assert.match(option.info, /only to this block/);
  assert.match(liquid, /'preorder.acknowledge' \| t \| escape/);
  const labels = ["en.default", "fr", "es"].map(
    (locale) =>
      JSON.parse(
        readFileSync("extensions/preorder/locales/" + locale + ".json", "utf8"),
      ).preorder.acknowledge,
  );
  assert.equal(new Set(labels).size, 3);
  assert.ok(labels.every((label) => label.trim().length > 45));
  assert.ok(liquid.includes(labels[0]));
  const { block } = await mount(t, () => Response.json(preorder));
  assert.equal(block.querySelector("[data-ack]"), null);
});

test("PS-07-17 acknowledgment applies only to the preorder, never hides restock or sends personal evidence", async (t) => {
  let state = preorder;
  const { block, calls } = await mount(
    t,
    (url) => {
      if (url.searchParams.has("section_id"))
        return new Response(html("10", undefined, "31", true));
      if (url.pathname.endsWith("/subscribe"))
        return Response.json({ accepted: true, receipt: "one" });
      if (url.pathname.endsWith("/cart/add.js"))
        return Response.json({ items: [{}] });
      return Response.json(state);
    },
    undefined,
    true,
  );
  const box = block.querySelector("[data-ack]");
  assert.ok(box.closest("[data-sale]"));
  assert.equal(
    box.getAttribute("aria-describedby"),
    block.querySelector("[data-terms]").id,
  );
  assert.ok(box.labels[0].textContent.includes("pay in full"));
  assert.equal(box.form, null);
  assert.equal(box.checked, false);
  assert.equal(box.required, true);
  let invalid = 0;
  box.oninvalid = () => invalid++;
  await block.submit(true);
  assert.equal(invalid, 1);
  assert.equal(calls.length, 1);
  block.querySelector("[type=email]").value = "synthetic@example.test";
  await block.submit(false);
  assert.equal(calls[1].body.email, "synthetic@example.test");
  assert.equal(box.checked, false);
  box.click();
  await block.update(true);
  assert.equal(box.checked, true);
  await block.submit(true);
  const cart = calls.find((r) => r.url.pathname.endsWith("/cart/add.js"));
  assert.deepEqual(cart.body.items[0].properties, {
    _preorder_plan: "31",
    "Expected shipment": preorder.eta,
  });
  state = { mode: "alert", mail: true };
  await block.update(true);
  assert.equal(box.checked, false);
  assert.equal(box.closest("[data-sale]").hidden, true);
  assert.equal(block.querySelector("[data-alert]").hidden, false);
});

test("PS-07-17 changing price, plan, dispatch, words, quantity or variant clears approval, including during submit", async (t) => {
  let state = preorder,
    price = "16,00 $ CAD";
  const { block, field, calls } = await mount(
    t,
    (url) =>
      url.searchParams.has("section_id")
        ? new Response(
            html(url.searchParams.get("variant"), price, state.plan, true),
          )
        : Response.json(state),
    price,
    true,
  );
  const box = block.querySelector("[data-ack]");
  async function expectReset(change, check) {
    box.click();
    assert.ok(box.checked);
    change();
    await check();
    assert.equal(box.checked, false);
    const n = calls.length;
    await block.submit(true);
    assert.equal(calls.length, n);
  }
  const submit = () => block.submit(true);
  const refresh = () => block.update(true);
  await expectReset(() => (price = "23,00 $ CAD"), submit);
  assert.match(block.querySelector("[data-terms]").textContent, /23,00/);
  await expectReset(() => (state = { ...state, eta: "2099-08-20" }), refresh);
  await expectReset(() => (state = { ...state, plan: "42" }), submit);
  await expectReset(
    () =>
      block.setAttribute(
        "data-msg-terms",
        "Full payment now. Estimated dispatch",
      ),
    refresh,
  );
  await expectReset(
    () =>
      block
        .form()
        .insertAdjacentHTML("afterbegin", '<input name="quantity" value="2">'),
    submit,
  );
  await expectReset(() => (field.value = "11"), refresh);
  assert.equal(
    calls.some((r) => r.url.pathname.endsWith("/cart/add.js")),
    false,
  );
});

test("PS-07-17 unchecking during the fresh price lookup cancels cart insertion", async (t) => {
  let release;
  const delayed = new Promise((resolve) => (release = resolve));
  const { block, calls } = await mount(
    t,
    (url) =>
      url.searchParams.has("section_id") ? delayed : Response.json(preorder),
    undefined,
    true,
  );
  const box = block.querySelector("[data-ack]");
  box.click();
  const pending = block.submit(true);
  await next();
  box.click();
  release(new Response(html("10", undefined, "31", true)));
  await pending;
  assert.equal(
    calls.some((r) => r.url.pathname.endsWith("/cart/add.js")),
    false,
  );
});

test("PS-06-07 unmanaged variants retain normal actions unless protection was already observed", async (t) => {
  let state = { mode: "native", mail: false };
  const { block, w } = await mount(t, () => Response.json(state));
  const button = w.document.querySelector("form button");
  state = { mode: "unmanaged", mail: false };
  await block.update(true);
  assert.equal(button.hasAttribute("data-stock-suppressed"), false);
  assert.equal(block.querySelector("[data-panel]").hidden, true);
  state = { mode: "blocked", mail: false };
  await block.update(true);
  assert.equal(button.hasAttribute("data-stock-suppressed"), true);
  state = { mode: "unmanaged", mail: false };
  await block.update(true);
  assert.equal(button.hasAttribute("data-stock-suppressed"), true);
  state = { mode: "native", mail: false };
  await block.update(true);
  assert.equal(button.hasAttribute("data-stock-suppressed"), false);
});

test("PS-06-14 and PS-06-15 design changes default off, safely escape button text and guard contrast", () => {
  const settings = JSON.parse(
    liquid.split("{% schema %}")[1].split("{% endschema %}")[0],
  ).settings;
  assert.equal(settings.find((x) => x.id === "custom_design").default, false);
  assert.equal(settings.find((x) => x.id === "translate").default, false);
  for (const key of ["buy", "notify"]) {
    assert.ok(liquid.includes("custom_" + key + " | truncate: 48 | escape"));
    assert.ok(
      liquid.includes("block.settings." + key + "_label | strip_html | strip"),
    );
  }
  assert.match(liquid, /color_contrast: button_fg/);
  assert.match(liquid, /if contrast < 4\.5/);
  assert.deepEqual(
    settings.find((x) => x.id === "typography").options.map((x) => x.value),
    ["theme", "serif", "sans"],
  );
});

for (const locale of ["fr", "es"]) {
  test(
    "PS-06-22 " +
      locale +
      " translations keep dynamic charge, amount, date and buyer protections",
    async (t) => {
      const words = JSON.parse(
        readFileSync("extensions/preorder/locales/" + locale + ".json", "utf8"),
      ).preorder;
      const defaults = JSON.parse(
        readFileSync("extensions/preorder/locales/en.default.json", "utf8"),
      ).preorder;
      assert.deepEqual(Object.keys(words), Object.keys(defaults));
      assert.ok(Object.values(words).every((x) => x.trim().length > 0));
      const { block } = await mount(t, (url) =>
        url.searchParams.has("section_id")
          ? new Response(html("10", "18,00 €"))
          : Response.json(preorder),
      );
      for (const [key, text] of Object.entries(words))
        block.setAttribute("data-msg-" + key, text);
      await block.update(true);
      assert.equal(
        block.querySelector("[data-terms]").textContent,
        "18,00 € " + words.each + " " + words.terms + " " + preorder.eta + ".",
      );
      block.setAttribute("data-msg-terms", "Translation missing");
      await block.update(true);
      assert.ok(
        block
          .querySelector("[data-terms]")
          .textContent.includes(defaults.terms),
      );
    },
  );
}

test("PS-06-04 an empty explicit selection never falls back to the initial variant", async (t) => {
  const { block, field, calls } = await mount(t, () => Response.json(preorder));
  field.value = "";
  await block.update();
  assert.equal(block.querySelector("[data-sale]").hidden, true);
  await block.submit(true);
  assert.equal(calls.length, 1);
});

test("PS-07-03/04 matching alternate forms are guarded without intercepting unrelated products", async (t) => {
  const { w } = await mount(t, () => Response.json(preorder));
  const document = w.document;
  const form = document.querySelector("form");
  document.body.insertAdjacentHTML(
    "beforeend",
    '<form action="/fr-ca/cart/add"><input name="id" value="10"><button type="submit">Quick add</button></form><form action="/fr-ca/cart/add"><input name="id" value="88"><button type="submit">Other</button></form>',
  );
  const [main, quick, ordinary] = document.forms;
  assert.equal(form, main);
  const submit = (f) =>
    f.dispatchEvent(new w.Event("submit", { bubbles: true, cancelable: true }));
  assert.equal(submit(main), false);
  assert.equal(submit(quick), false);
  assert.equal(submit(ordinary), true);
});

test("PS-11-07/08 one signup shared by concurrent blocks, scoped to the app proxy and cleared after failure", async (t) => {
  const { block, w, calls } = await mount(t, (url) => {
    if (url.pathname.endsWith("/subscribe")) {
      if (url.pathname.startsWith("/apps/second/"))
        return Response.json({
          accepted: true,
          receipt: "second",
          receiptCurrent: true,
        });
      if (failing) return new Response(null, { status: 503 });
      return Response.json({
        accepted: true,
        receipt: "first",
        receiptCurrent: true,
      });
    }
    return Response.json({ mode: "alert", mail: true });
  });
  let failing = true;
  const copy = block.cloneNode(true);
  block.after(copy);
  await next();
  const sign = async (root) => {
    const input = root.querySelector("[type=email]");
    input.value = "qa@example.test";
    input.dispatchEvent(new w.Event("input"));
    await root.submit(false);
    return root.querySelector("textarea").value;
  };
  const posts = () =>
    calls.filter((c) => c.url.pathname.endsWith("/subscribe"));
  assert.deepEqual(await Promise.all([sign(block), sign(copy)]), ["", ""]);
  assert.equal(posts().length, 1);
  failing = false;
  assert.deepEqual(await Promise.all([sign(block), sign(copy)]), [
    "first",
    "first",
  ]);
  assert.equal(posts().length, 2);
  await sign(copy);
  assert.equal(posts().at(-1).body.previousReceipt, "first");
  copy.dataset.proxy = "/apps/second";
  assert.equal(await sign(copy), "second");
  assert.equal(posts().at(-1).body.previousReceipt, undefined);
});

test("PS-07-15 duplicated price blocks or allocations must not select the first match", async (t) => {
  for (const duplicate of [
    html("10") + html("10", "18,00 $ CAD"),
    html("10").replace("</stock-options>",'<span data-full-charge="31">18,00 $ CAD</span></stock-options>'),
  ]) {
    const {block,calls} = await mount(t, url => url.searchParams.has("section_id")
      ? new Response(duplicate)
      : Response.json(preorder));
    await block.submit(true);
    assert.equal(calls.some(({url})=>url.pathname.endsWith("/cart/add.js")), false);
  }
});

test("PS-07-15 price readback never attaches response markup to the active DOM", async (t) => {
  const fixture=html("10", '19 CAD<img data-payload onerror="window.executed=true"><script>window.executed=true</script>');
  const {block,w,calls}=await mount(t,url=>url.searchParams.has("section_id")
    ? new Response(fixture)
    : Response.json(preorder));
  await block.submit(true);
  assert.equal(w.document.querySelector("[data-payload]"),null);
  assert.equal(w.executed,undefined);
  assert.equal(calls.some(({url})=>url.pathname.endsWith("/cart/add.js")),false);
});
