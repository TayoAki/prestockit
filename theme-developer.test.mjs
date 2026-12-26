// Advanced theme mode: the developer embed adds attributes, events and CSS
// custom properties to the existing blocks without changing them.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";

const read = (path) =>
  readFileSync(
    new URL("./extensions/preorder/" + path, import.meta.url),
    "utf8",
  );
const embed = read("blocks/developer.liquid");
const script = /<script>([\s\S]*?)<\/script>/.exec(embed)[1];
const schema = JSON.parse(
  embed.split("{% schema %}")[1].split("{% endschema %}")[0],
);
const css = read("assets/developer.css");
const guide = readFileSync(
  new URL("./docs/theme-developer.md", import.meta.url),
  "utf8",
);
const block = read("blocks/preorder.liquid")
  .split("{% schema")[0]
  .replace("{{ section.id | escape }}", "test")
  .replace("{{ routes.root_url | escape }}", "/")
  .replace("{{ block.settings.proxy | escape }}", "/apps/stock-options");
const code = "r".repeat(43);

async function mount(t, { events = true, style = "" } = {}) {
  const { window: w } = new JSDOM(
    '<form id="product-form-test"><input name="id" value="10"></form>' +
      block +
      '<prestockit-offer hidden data-product="7"><strong data-badge hidden>Preorder</strong></prestockit-offer>' +
      '<prestockit-developer hidden data-style="properties"' +
      (events ? " data-events" : "") +
      "></prestockit-developer>",
    { url: "https://example.test/", runScripts: "outside-only" },
  );
  // Removing the block first stops its refresh timer. Let the embed's
  // queued scan run before the window goes away.
  t.after(async () => {
    w.document.querySelector("stock-options")?.remove();
    await new Promise((resolve) => setTimeout(resolve, 5));
    w.close();
  });
  const h = {
    w,
    status: { mode: "preorder", mail: true, plan: "22", eta: "2099-01-10" },
    requests: [],
    seen: [],
  };
  w.fetch = async (url, options) => {
    const body = options?.body && JSON.parse(options.body);
    h.requests.push({ path: url.pathname, body });
    if (url.pathname.endsWith("/status")) return Response.json(h.status);
    if (url.pathname.endsWith("/subscribe"))
      return Response.json({
        accepted: true,
        receipt: code,
        receiptCurrent: true,
      });
    return Response.json({});
  };
  for (const name of ["ready", "state", "signup", "message", "offer"])
    w.document.addEventListener("prestockit:" + name, (event) =>
      h.seen.push({
        name,
        target: event.target.localName ?? "document",
        detail: JSON.parse(JSON.stringify(event.detail)),
      }),
    );
  h.widget = w.document.querySelector("stock-options");
  if (style) h.widget.setAttribute("style", style);
  w.eval(
    readFileSync(
      new URL("./extensions/preorder/assets/stock.js", import.meta.url),
      "utf8",
    ),
  );
  w.eval(script);
  h.wait = () => new Promise((resolve) => setTimeout(resolve, 20));
  await h.wait();
  return h;
}

test("the embed reflects the real block's state as attributes and events", async (t) => {
  const h = await mount(t);
  const { w, widget } = h;
  assert.equal(widget.dataset.mounted, "true");
  assert.equal(widget.getAttribute("data-prestockit-mode"), "preorder");
  assert.equal(widget.getAttribute("data-prestockit-variant"), "10");
  assert.equal(widget.getAttribute("data-prestockit-ship-date"), "2099-01-10");
  assert.equal(widget.getAttribute("data-prestockit-waitlist"), "true");
  assert.deepEqual(
    h.seen.filter((e) => e.name === "ready"),
    [{ name: "ready", target: "document", detail: { version: 1 } }],
  );
  const states = () => h.seen.filter((e) => e.name === "state");
  assert.deepEqual(states().at(-1), {
    name: "state",
    target: "stock-options",
    detail: {
      variantId: "10",
      productId: widget.dataset.product,
      mode: "preorder",
      shipDate: "2099-01-10",
      sellingPlanId: "22",
      waitlist: true,
    },
  });
  assert.deepEqual(
    JSON.parse(JSON.stringify(w.PreStockIt.state(widget))),
    states().at(-1).detail,
  );
  assert.equal(w.PreStockIt.blocks().length, 1);
  assert.equal(w.PreStockIt.state(w.document.body), null);

  // A refresh command re-reads availability through the block itself.
  h.status = { mode: "alert", mail: true };
  const before = states().length;
  widget.dispatchEvent(
    new w.CustomEvent("prestockit:command", {
      bubbles: true,
      detail: { action: "refresh" },
    }),
  );
  await h.wait();
  assert.equal(widget.getAttribute("data-prestockit-mode"), "alert");
  assert.equal(widget.getAttribute("data-prestockit-ship-date"), null);
  assert.equal(states().length, before + 1);
  // The same state again sends no second event.
  w.document.dispatchEvent(
    new w.CustomEvent("prestockit:command", { detail: { action: "refresh" } }),
  );
  await h.wait();
  assert.equal(states().length, before + 1);

  // The badge block reports when it becomes visible.
  const offer = w.document.querySelector("prestockit-offer");
  assert.equal(offer.getAttribute("data-prestockit-active"), "false");
  offer.hidden = false;
  await h.wait();
  assert.equal(offer.getAttribute("data-prestockit-active"), "true");
  assert.deepEqual(h.seen.filter((e) => e.name === "offer").at(-1).detail, {
    productId: "7",
    active: true,
  });
});

test("a signup driven by a command uses the block's own path and leaks nothing", async (t) => {
  const h = await mount(t);
  h.status = { mode: "alert", mail: true };
  h.widget.dispatchEvent(
    new h.w.CustomEvent("prestockit:command", {
      bubbles: true,
      detail: { action: "refresh" },
    }),
  );
  await h.wait();
  h.w.document.dispatchEvent(
    new h.w.CustomEvent("prestockit:command", {
      detail: { action: "notify", email: "buyer@example.test" },
    }),
  );
  await h.wait();
  const sent = h.requests.filter((r) => r.path.endsWith("/subscribe"));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.email, "buyer@example.test");
  assert.equal(sent[0].body.id, "10");
  const signups = h.seen.filter((e) => e.name === "signup");
  assert.deepEqual(signups, [
    { name: "signup", target: "stock-options", detail: { variantId: "10" } },
  ]);
  assert.ok(h.seen.some((e) => e.name === "message" && e.detail.text));
  // No event carries the address or the withdrawal code.
  const everything = JSON.stringify(h.seen);
  assert.ok(!everything.includes("buyer@example.test"));
  assert.ok(!everything.includes(code));
  // An invalid address is stopped by the block's own validation.
  h.w.document.dispatchEvent(
    new h.w.CustomEvent("prestockit:command", {
      detail: { action: "notify", email: "nope" },
    }),
  );
  h.w.document.dispatchEvent(
    new h.w.CustomEvent("prestockit:command", {
      detail: { action: "unknown" },
    }),
  );
  h.w.document.dispatchEvent(new h.w.CustomEvent("prestockit:command"));
  await h.wait();
  assert.equal(
    h.requests.filter((r) => r.path.endsWith("/subscribe")).length,
    1,
  );
});

test("a preorder command cannot skip the block's purchase checks", async (t) => {
  const h = await mount(t);
  // The offer ends between render and click: the block re-reads and refuses.
  h.status = { mode: "alert", mail: true };
  h.widget.dispatchEvent(
    new h.w.CustomEvent("prestockit:command", {
      bubbles: true,
      detail: { action: "preorder" },
    }),
  );
  await h.wait();
  assert.equal(
    h.requests.filter((r) => r.path.endsWith("cart/add.js")).length,
    0,
  );
  assert.equal(h.widget.getAttribute("data-prestockit-mode"), "alert");
});

test("events can be switched off while attributes stay", async (t) => {
  const h = await mount(t, { events: false });
  assert.equal(h.widget.getAttribute("data-prestockit-mode"), "preorder");
  assert.deepEqual(
    h.seen.map((e) => e.name),
    ["ready"],
  );
});

test("a custom property takes effect only where it is set", async (t) => {
  const plain = await mount(t);
  assert.equal(plain.widget.hasAttribute("data-prestockit-props"), false);
  const styled = await mount(t, {
    style: "--prestockit-button-radius: 12px; --prestockit-panel-border: 0",
  });
  assert.equal(
    styled.widget.getAttribute("data-prestockit-props"),
    "panel-border button-radius",
  );
  styled.widget.style.setProperty("--prestockit-button-color", "#fff");
  styled.w.PreStockIt.restyle();
  assert.match(
    styled.widget.getAttribute("data-prestockit-props"),
    /button-color/,
  );
  styled.widget.removeAttribute("style");
  styled.w.PreStockIt.restyle();
  assert.equal(styled.widget.hasAttribute("data-prestockit-props"), false);
});

test("the embed is an opt-in app embed, translated, and documented in full", () => {
  assert.equal(schema.target, "body");
  assert.equal(schema.stylesheet, "developer.css");
  // Inline on purpose: the shared script assets are at their size budget.
  assert.equal(schema.javascript, undefined);
  assert.doesNotMatch(script, /{{|{%/);
  assert.doesNotMatch(script, /innerHTML|eval\(|fetch\(|localStorage|cookie/);
  const keys = JSON.stringify(schema).match(/t:[a-z_.]+/g);
  assert.ok(keys.length >= 7);
  for (const locale of ["en.default", "fr", "es"]) {
    const words = JSON.parse(read("locales/" + locale + ".schema.json"));
    for (const key of keys) {
      const value = key
        .slice(2)
        .split(".")
        .reduce((node, part) => node?.[part], words);
      assert.equal(typeof value, "string", locale + " " + key);
      assert.ok(value.length > 0);
    }
  }
  const properties = [
    ...script.matchAll(/"((?:panel|input|button|badge)-[a-z-]+)"/g),
  ].map((match) => match[1]);
  assert.equal(properties.length, 17);
  for (const name of properties) {
    assert.ok(css.includes('~="' + name + '"]'), name);
    assert.ok(css.includes("var(--prestockit-" + name + ")"), name);
    assert.ok(guide.includes("`--prestockit-" + name + "`"), name);
  }
  // Every property in the stylesheet is one the script can switch on.
  for (const [, name] of css.matchAll(/var\(--prestockit-([a-z-]+)\)/g))
    assert.ok(properties.includes(name), name);
  for (const name of [
    "ready",
    "state",
    "signup",
    "message",
    "offer",
    "command",
  ])
    assert.ok(guide.includes("`prestockit:" + name + "`"), name);
  for (const name of [
    "mode",
    "variant",
    "ship-date",
    "waitlist",
    "props",
    "active",
  ])
    assert.ok(guide.includes("`data-prestockit-" + name + "`"), name);
  // The merchant's button rules are untouched: the embed never reads or
  // writes their tokens and loads no rule for them.
  assert.doesNotMatch(css + script, /psi-tokens|--psi-/);
  assert.match(read("assets/stock.css"), /data-psi-tokens~="r8"/);
});
