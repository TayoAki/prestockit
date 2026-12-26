import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { JSDOM, requestInterceptor } from "jsdom";
import { database } from "./db.js";
import { mailAdmin, mailView } from "./mail.js";

const source = readFileSync(
  new URL("./mail-admin.html", import.meta.url),
  "utf8",
);
const shop = "example.myshopify.com";
const logo = "https://" + shop + "/cdn/shop/files/logo.png";
const design = {
  brand: "Private QA",
  accent: "#173933",
  logo,
  subject: "Example subject",
  body: "[stock]\n[variant]\n[withdrawal]",
};
const hostile = `<div lang="fr" style="background:url(https://external.test/style)">
  <img src="${logo}" onerror="top.stolen=true" srcset="https://external.test/a 1x">
  <base target="_top" href="https://external.test/base">
  <script>top.stolen=true</script><style>@import "https://external.test/x";</style>
  <meta http-equiv="refresh" content="0;url=https://external.test/refresh">
  <link rel="preload" as="image" href="https://external.test/x">
  <h2 style="color:#173933" onclick="top.stolen=true">Rendered &amp; safe</h2>
  <svg><image href="https://external.test/vector"/></svg>
  <p>Only in HTML<br>Next line <a href="https://external.test/url" target="_top" ping="https://external.test/ping">View item</a></p>
  <p>&lt;img src=x onerror=alert(1)&gt;</p>
  <form action="https://external.test/post"><input type="image" src="https://external.test/input"><button>Submit</button></form>
  <video poster="https://external.test/track"></video>
  <iframe src="https://external.test/frame"></iframe></div>`;
function mount(t, flags = { mailDesignPreview: true }) {
  const d = database(":memory:");
  d.run("insert into stores(shop) values(?)", shop);
  const resources = [],
    calls = [];
  const dom = new JSDOM(source, {
    url: "https://app.example.test/",
    runScripts: "dangerously",
    resources: {
      interceptors: [
        requestInterceptor((r) => {
          resources.push(r.url);
          return new Response("", { status: 403 });
        }),
      ],
    },
  });
  const w = dom.window;
  t.after(() => w.close());
  const state = {
    canViewAlerts: true,
    mailTemplates: true,
    ...flags,
    notifications: mailView(d, shop, true),
  };
  const el = (id) => w.document.getElementById("mail" + id);
  const tick = () => new Promise((resolve) => w.setTimeout(resolve, 5));
  const click = async (id) => {
    el(id).click();
    await tick();
  };
  const answer = (body, extra = {}) => {
    const current = body.design || design;
    return {
      notifications: state.notifications,
      editor: {
        configuration: {
          design: current,
          kind: body.kind,
          locale: body.locale,
          revision: 2,
          proof: "stale-proof",
          published: false,
          preview: {
            subject: current.subject,
            text: "Plain fallback",
            html: hostile,
          },
          ...extra,
        },
      },
    };
  };
  w.confirm = () => {
    throw Error("Preview must not ask for publication");
  };
  w.mailAction = async (body) => {
    calls.push(body);
    return answer(body);
  };
  w.renderMail(state);
  el("Designer").open = true;
  return { w, resources, calls, state, el, tick, click, answer };
}

test("PS-12-16/17 HTML preview uses a sandboxed, offline document with inert message links and a plain alternative", async (t) => {
  const { el, w, resources, click } = mount(t);
  await click("DesignLoad");
  const pane = el("DesignPreview"),
    frame = pane.querySelector("iframe");
  assert.ok(frame);
  assert.equal(frame.getAttribute("sandbox"), "");
  assert.equal(frame.getAttribute("referrerpolicy"), "no-referrer");
  assert.ok(frame.title);
  assert.equal(frame.getAttribute("src"), null);
  const doc = new JSDOM(frame.srcdoc).window.document;
  const policy = doc.querySelector(
    "meta[http-equiv='Content-Security-Policy']",
  ).content;
  for (const rule of [
    "default-src 'none'",
    "img-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "script-src 'none'",
  ])
    assert.ok(policy.includes(rule));
  assert.match(doc.body.textContent, /Only in HTML/);
  assert.match(doc.body.textContent, /View item/);
  assert.equal(doc.querySelector("h2").textContent, "Rendered & safe");
  assert.equal(
    doc.querySelector(
      "script,form,a,svg,img,iframe,input,button,object,link,video,[src],[href],[onclick],[style*='url']",
    ),
    null,
  );
  assert.doesNotMatch(frame.srcdoc, /https?:|top.stolen|http-equiv="refresh"/i);
  assert.equal(pane.querySelector("pre").textContent, "Plain fallback");
  assert.match(pane.textContent, /sample/i);
  assert.match(pane.textContent, /images.*blocked/i);
  assert.equal(pane.querySelector("img"), null);
  assert.equal(w.stolen, undefined);
  assert.deepEqual(resources, []);
  const [phone, desktop] = pane.querySelectorAll("button");
  assert.match(phone.textContent, /Phone/);
  assert.match(desktop.textContent, /Desktop/);
  phone.click();
  assert.equal(frame.style.width, "360px");
  assert.equal(phone.getAttribute("aria-pressed"), "true");
  desktop.click();
  assert.equal(frame.style.width, "640px");
  assert.equal(phone.getAttribute("aria-pressed"), "false");
});
test("PS-12-17 either preview-only signal prevents saving, publishing, resetting or changing default language", async (t) => {
  for (const global of [true, false]) {
    const { w, el, calls, click, answer } = mount(t, {
      mailDesignPreview: global,
    });
    w.mailAction = async (body) => {
      calls.push(body);
      return answer(body, { previewOnly: !global });
    };
    await click("DesignLoad");
    assert.equal(el("Publish").hidden, true);
    assert.equal(el("Reset").hidden, true);
    assert.equal(el("FallbackLabel").hidden, true);
    assert.match(el("Draft").textContent, /preview/i);
    assert.doesNotMatch(el("Draft").textContent, /save/i);
    assert.match(el("DesignHelp").textContent, /preview only/i);
    el("Brand").value = "New brand";
    el("Brand").dispatchEvent(new w.Event("input", { bubbles: true }));
    assert.equal(el("DesignPreview").childElementCount, 0);
    el("Fallback").click();
    el("Publish").click();
    el("Reset").click();
    await click("Draft");
    assert.deepEqual(
      calls.map((c) => c.mode),
      ["load", "preview"],
    );
    const body = calls[1];
    assert.equal(body.design.brand, "New brand");
    assert.equal(body.kind, "restock");
    assert.equal(body.locale, "en");
    assert.equal(body.fallback, undefined);
    assert.equal(body.proof, undefined);
    assert.ok(el("DesignPreview").querySelector("iframe"));
    w.renderMail({ canViewAlerts: false });
    assert.equal(el("DesignPreview").childElementCount, 0);
    assert.equal(el("Brand").value, "");
    el("DesignLoad").click();
    assert.equal(calls.length, 2);
  }
});
test("PS-12-17 stale responses are discarded after edits, language changes, access changes or validation failure", async (t) => {
  const { w, el, tick, click, answer, state } = mount(t);
  await click("DesignLoad");
  let release;
  w.mailAction = (body) =>
    new Promise((done) => (release = () => done(answer(body))));
  el("Draft").click();
  el("Subject").value = "New fields";
  el("Subject").dispatchEvent(new w.Event("input", { bubbles: true }));
  release();
  await tick();
  assert.equal(el("Subject").value, "New fields");
  assert.equal(el("DesignPreview").childElementCount, 0);
  el("Draft").click();
  el("DesignLocale").value = "fr";
  el("DesignLocale").dispatchEvent(new w.Event("change"));
  release();
  await tick();
  assert.equal(el("Editor").hidden, true);
  assert.equal(el("DesignStatus").textContent, "");
  el("DesignLoad").click();
  w.renderMail(null);
  release();
  await tick();
  assert.equal(el("Editor").hidden, true);
  assert.equal(el("DesignPreview").childElementCount, 0);
  w.renderMail(state);
  w.mailAction = async (body) => answer(body);
  await click("DesignLoad");
  w.mailAction = async () => ({
    notifications: state.notifications,
    editor: { invalid: true, message: "Review the brand." },
  });
  await click("Draft");
  assert.equal(el("DesignPreview").childElementCount, 0);
  assert.match(el("DesignStatus").textContent, /Review the brand/);
});
test("PS-12-16 missing or malformed HTML leaves an open text preview without requests", async (t) => {
  const { w, el, resources, click, answer } = mount(t);
  for (const html of [
    undefined,
    {},
    '<iframe src="https://external.test/"></iframe>',
  ]) {
    w.mailAction = async (body) =>
      answer(body, { preview: { subject: "Safe", text: "Plain only", html } });
    await click("DesignLoad");
    const pane = el("DesignPreview");
    assert.equal(pane.querySelector("iframe"), null);
    assert.equal(pane.querySelector("details").open, true);
    assert.equal(pane.querySelector("pre").textContent, "Plain only");
  }
  assert.deepEqual(resources, []);
});

test("PS-12-16/17 owner previews edited and localized real renderer output without writes, receipts or external content", async (t) => {
  const { w, el, click, resources } = mount(t);
  const d = database(":memory:"),
    tenant = "themelizard.myshopify.com";
  d.run("insert into stores(shop) values(?)", tenant);
  const env = {
    NODE_ENV: "staging",
    DASHBOARD_TOOLS: "1",
    DATA_KEY: Buffer.alloc(32, 5).toString("base64"),
  };
  const actions = [];
  w.mailAction = (body) => {
    actions.push(body.mode);
    return mailAdmin(d, tenant, body, env, true, undefined, () =>
      assert.fail("No mail sends"),
    );
  };
  el("DesignLocale").value = "fr";
  await click("DesignLoad");
  el("Brand").value = "Tasses & Café";
  el("Logo").value = "https://" + tenant + "/cdn/shop/files/logo.png";
  el("Blocks").value += "\nBienvenue à la boutique";
  el("Blocks").dispatchEvent(new w.Event("input", { bubbles: true }));
  await click("Draft");
  const doc = new JSDOM(el("DesignPreview").querySelector("iframe").srcdoc)
    .window.document;
  assert.equal(doc.documentElement.lang, "fr");
  assert.equal(doc.querySelector("h2").textContent, "Tasses & Café");
  assert.match(doc.body.textContent, /Bienvenue à la boutique/);
  assert.equal(doc.querySelector("img,a,[src],[href]"), null);
  assert.match(
    el("DesignPreview").querySelector("pre").textContent,
    /https:\/\/example.test\/products/,
  );
  el("DesignKind").value = "delay";
  el("DesignKind").dispatchEvent(new w.Event("change"));
  await click("DesignLoad");
  assert.match(el("DesignPreview").querySelector("iframe").srcdoc, /QA-TEST/);
  assert.deepEqual(actions, ["load", "preview", "load"]);
  assert.deepEqual(resources, []);
  assert.equal(d.one("select count(*) n from mail_designs").n, 0);
  assert.equal(d.one("select count(*) n from mail_jobs").n, 0);
});
