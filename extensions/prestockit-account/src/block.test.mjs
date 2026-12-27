// Exercise the actual JSX and its subscriptions. Shopify's worker host,
// translated labels and responses are local fixtures, never live credentials.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import ts from "typescript";
import * as client from "./client.js";

const require = createRequire(import.meta.url);
const { act } = require("preact/test-utils");
const { render } = require("preact");
const source = readFileSync(
  new URL("./OrderStatusBlock.jsx", import.meta.url),
  "utf8",
);
const { outputText } = ts.transpileModule(source, {
  fileName: "OrderStatusBlock.jsx",
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.ReactJSX,
    jsxImportSource: "preact",
  },
});

function signal(value) {
  const subscribers = new Set();
  return {
    value,
    subscribe(fn) {
      subscribers.add(fn);
      return () => subscribers.delete(fn);
    },
    change(next) {
      this.value = next;
      for (const fn of subscribers) fn(next);
    },
  };
}

const orderId = "gid://shopify/Order/7071";
const manageUrl = "https://example.test/f/cancellation/m/sample";
const status = {
  eligible: true,
  lines: [{ title: "QA jacket", quantity: 1, shipDate: "2027-01-05" }],
  refund: { amount: "12.00", currencyCode: "USD" },
  manageUrl,
};

async function mount(t) {
  const dom = new JSDOM("<body></body>");
  const { document } = dom.window;
  globalThis.document = document;
  t.after(() => {
    act(() => render(null, document.body));
    dom.window.close();
    delete globalThis.document;
  });
  const api = {
    order: signal({ id: orderId }),
    lines: signal([{ merchandise: { sellingPlan: {} } }]),
    authenticationState: signal("fully_authenticated"),
    sessionToken: { get: async () => "fixture" },
    requireLogin: async () =>
      api.authenticationState.change("fully_authenticated"),
    i18n: {
      translate: (key, options) => options?.title ?? key,
      formatDate: () => "January 5",
      formatCurrency: () => "USD 12",
    },
  };
  const calls = [];
  const request = async (url, init) => {
    const { orderId: id } = JSON.parse(init.body);
    calls.push({ id, path: new URL(url).pathname.split("/").pop() });
    if (api.authenticationState.value !== "fully_authenticated")
      return Response.json({}, { status: 403 });
    if (id !== orderId) return Response.json({}, { status: 404 });
    return Response.json(
      url.endsWith("/cancel") ? { state: "cancelled" } : status,
    );
  };
  // The worker bootstrap is unavailable outside Shopify. Keep the actual
  // Preact renderer and production client in this component test.
  const module = {};
  new Function("require", "exports", "shopify", "fetch", outputText)(
    (name) => {
      if (name === "@shopify/ui-extensions/preact") return {};
      if (name === "./config.js") return { APP_URL: "https://example.test" };
      if (name === "./client.js") return client;
      return require(name);
    },
    module,
    api,
    request,
  );
  const settle = async (fn) => {
    await act(async () => {
      fn();
      await new Promise((r) => setImmediate(r));
    });
    await act(async () => {
      await new Promise((r) => setImmediate(r));
    });
  };
  const click = (label) =>
    settle(() => {
      const button = [...document.querySelectorAll("s-button")].find(
        (b) => b.textContent === label,
      );
      assert.ok(button, label);
      button.click();
    });
  await settle(module.default);
  assert.match(document.body.textContent, /QA jacket/);
  assert.equal(
    document.querySelector("s-link")?.getAttribute("href"),
    manageUrl,
  );
  return { api, calls, click, settle, document };
}

test("the account block removes buyer details on sign-out and rechecks the order on sign-in", async (t) => {
  const { api, click, settle, document, calls } = await mount(t);
  await settle(() => api.authenticationState.change("pre_authenticated"));
  assert.doesNotMatch(document.body.textContent, /QA jacket/);
  assert.equal(document.querySelector("s-link"), null);
  await click("signin.action");
  assert.match(document.body.textContent, /QA jacket/);
  assert.equal(calls.at(-1).path, "status");
  await settle(() => api.order.change(undefined));
  assert.equal(document.body.textContent, "");
  assert.equal(document.querySelector("s-link"), null);
});

test("switching orders during token lookup cannot submit the stale cancellation", async (t) => {
  const { api, calls, click, settle, document } = await mount(t);
  await click("cancel");
  const delayed = Promise.withResolvers();
  api.sessionToken.get = () => delayed.promise;
  await click("confirm.yes");
  await settle(() => api.order.change({ id: "gid://shopify/Order/7072" }));
  await settle(() => delayed.resolve("fresh-session"));
  assert.equal(calls.filter((r) => r.path === "cancel").length, 0);
  assert.equal(document.body.textContent, "");
  assert.equal(document.querySelector("s-link"), null);
});

test("the signed-in order block only cancels after a second, explicit buyer action", async (t) => {
  const { calls, click, document } = await mount(t);
  await click("cancel");
  assert.equal(document.querySelector("s-link"), null);
  assert.equal(calls.length, 1);
  await click("confirm.no");
  assert.equal(calls.length, 1);
  await click("cancel");
  await click("confirm.yes");
  assert.deepEqual(calls, [
    { id: orderId, path: "status" },
    { id: orderId, path: "cancel" },
  ]);
  assert.match(document.body.textContent, /cancelled.bodyRefund/);
});
