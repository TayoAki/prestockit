import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { JSDOM } from "jsdom";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";
import { fill, inert, missing, sanitize } from "./sanitize.js";
import { applyHtmlTemplate, inspect, render } from "./render.js";
import { vault } from "../../db.js";
import { notifications } from "../../alerts.js";
import { delays } from "../../delays.js";

const shop = "demo.myshopify.com";
const other = "other.myshopify.com";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "html-templates",
);

function fixture({ flag = "1", scope } = {}) {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_HTML_TEMPLATES: flag,
  };
  let current = shop;
  const api = {
    session: {
      decodeSessionToken: async () => ({
        sub: "1",
        dest: "https://" + current,
        iss: "https://" + current + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop: current,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "staff@example.test",
              account_owner: false,
              email_verified: true,
            },
            associated_user_scope:
              scope ??
              "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: { validate: async () => ({ valid: false }) },
    utils: { validateHmac: async () => false },
  };
  const { app, d } = build(env, () => api, { features });
  d.run("insert into stores(shop) values(?)", shop);
  d.run("insert into stores(shop) values(?)", other);
  const admin = (body, as = shop) => {
    current = as;
    return request(app)
      .post("/admin")
      .set("Authorization", "Bearer t")
      .send(body);
  };
  const upload = async (key, source, subject = "", as = shop) => {
    const parts = source.match(/[^]{1,1500}/g) ?? [];
    for (let index = 0; index < parts.length; index++)
      assert.equal(
        (
          await admin(
            { action: "htmlTemplatesPart", ...key, index, data: parts[index] },
            as,
          ).expect(200)
        ).body.ok,
        true,
      );
    return (
      await admin(
        { action: "htmlTemplatesSave", ...key, parts: parts.length, subject },
        as,
      ).expect(200)
    ).body;
  };
  return { app, d, env, admin, upload };
}

const restockKey = { kind: "restock", locale: "en" };
const restock = `<table width="100%" style="background:#fafafa"><tr><td align="center">
<h1 style="color:#173933">{{ shop_name }}</h1>
<p><b>{{product_title}}</b> is back &amp; ready.</p>
<p><a href="{{ product_url }}" style="color:#173933">View it</a></p>
<p style="font-size:12px"><a href="{{unsubscribe_url}}">Remove my details</a></p>
</td></tr></table>`;
const restockContext = {
  code: "c1",
  title: 'Tee <script>alert(1)</script> "L" {{manage}}',
  variantLink: "https://demo.example/products/tee?variant=1&x=2",
  forget: "https://test.invalid/forget/abc",
};
const base = {
  from: "a@b.test",
  to: ["buyer@example.test"],
  subject: "Back in stock at demo",
  text: "Plain text with the removal link",
};
const delay = `<p>{{order_name}}: new date {{ship_date}}</p><p>{{items}}</p><p>{{manage}}</p>`;
const delayContext = {
  order: "#1001",
  when: "2099-01-08",
  lines: [{ count: 2, title: "Tee <b>", original: "2099-01-01" }],
};

test("the sanitiser writes only allowlisted markup", () => {
  const dirty = `<!DOCTYPE html><html><head><title>x</title><style>p{color:red}</style></head>
<body onload="x()"><!-- note --><script>alert(1)</script>
<p onclick="x()" style="color:red;position:fixed;background:url(https://evil.test/x.png);font-size:0px" class="c" id="i">Hi <b>there</b></p>
<a href="javascript:alert(1)">a</a><a href="JAVA&#115;cript:alert(1)">b</a><a href="http://plain.test">c</a>
<a href="https://ok.test/p?q=1&amp;r=2" target="_blank">d</a><a href="mailto:help@shop.test">e</a>
<img src="https://evil.test/pixel.gif" alt="pixel"><img src="https://demo.myshopify.com/cdn/shop/files/logo.png" width="120" onerror="x()">
<img src="https://cdn.shopify.com/s/files/1/2/logo.png"><img src="https://other.myshopify.com/cdn/shop/files/logo.png">
<iframe src="https://evil.test"></iframe><form action="https://evil.test"><input name="x"><button>Go</button></form>
<svg><a href="https://evil.test">s</a></svg><object data="x"></object><math><mi>x</mi></math>
<div style="display:none">hidden</div><span style="color:transparent">t</span><p style="margin-left:-9999px;letter-spacing:-1em;padding:4px">off</p>
<p>1 < 2 & {{ nope }} {{{ shop_name }}} &copy; &#123;&#123;manage&#125;&#125;</p><table><tr><td>unclosed`;
  const { html, removed, unknown } = sanitize(dirty, "restock", shop);
  for (const banned of [
    "script",
    "onload",
    "onclick",
    "onerror",
    "javascript",
    "evil.test",
    "http://",
    "iframe",
    "form",
    "input",
    "svg",
    "style>",
    "position",
    "url(",
    "class=",
    "id=",
    "target",
    "other.myshopify.com",
    "display:none",
    "transparent",
    "font-size:0",
    "-9999",
    "-1em",
    "<!--",
    "DOCTYPE",
    "nope",
  ])
    assert.ok(!html.toLowerCase().includes(banned.toLowerCase()), banned);
  assert.match(html, /<p style="color:red">Hi <b>there<\/b><\/p>/);
  assert.match(html, /<a href="https:\/\/ok\.test\/p\?q=1&amp;r=2">d<\/a>/);
  assert.match(html, /<a href="mailto:help@shop\.test">e<\/a>/);
  assert.match(
    html,
    /<img src="https:\/\/demo\.myshopify\.com\/cdn\/shop\/files\/logo\.png" width="120" alt="">/,
  );
  assert.match(
    html,
    /<img src="https:\/\/cdn\.shopify\.com\/s\/files\/1\/2\/logo\.png" alt="">/,
  );
  // The description of a removed image is kept as text.
  assert.match(html, /pixel/);
  assert.match(html, /1 &lt; 2 &amp; /);
  assert.match(html, /&#123;\{\{shop_name\}\}&#125; &copy;/);
  // An escaped placeholder stays escaped: it is text, not a placeholder.
  assert.match(html, /&#123;&#123;manage&#125;&#125;/);
  // Open elements are closed.
  assert.match(html, /<table><tr><td>unclosed<\/td><\/tr><\/table>$/);
  assert.deepEqual(unknown, ["nope"]);
  for (const code of [
    "script_removed",
    "element_removed",
    "remote_image_removed",
    "link_removed",
    "style_removed",
    "attribute_removed",
    "comment_removed",
  ])
    assert.ok(removed.includes(code), code);
  // Sanitising the result again changes nothing.
  assert.equal(sanitize(html, "restock", shop).html, html);
  // Tricks that depend on how a tag ends.
  for (const tricky of [
    '<p title="><script>alert(1)</script>">x</p>',
    "<p title='><img src=x onerror=alert(1)>'>x</p>",
    "<scr<script>ipt>alert(1)</scr</script>ipt>",
    '<a href="{{ product_url }}" href="javascript:x">y</a>',
    '<a href=" {{product_url}}javascript:x">y</a>',
    '<a href="{{shop_name}}">y</a>',
    '<p style="color:red;background:u\\72l(x)">x</p>',
    '<p style="width:expression(alert(1))">x</p>',
    '<img src="https://demo.myshopify.com/cdn/../admin/x.png">',
    "<b",
  ]) {
    const out = sanitize(tricky, "restock", shop).html;
    assert.doesNotMatch(
      out,
      /<script|<img|javascript:x"|expression|u\\72l|<b$/i,
      tricky,
    );
    assert.doesNotMatch(out, /href="\{\{shop_name\}\}"/);
  }
});

test("required elements are enforced per kind", () => {
  const ok = sanitize(restock, "restock", shop).html;
  assert.deepEqual(missing(ok, "restock"), []);
  // A placeholder in text is not a link.
  assert.deepEqual(
    missing(
      sanitize("<p>{{unsubscribe_url}} {{product_url}}</p>", "restock", shop)
        .html,
      "restock",
    ),
    ["product_url", "unsubscribe_url"],
  );
  // An empty or whitespace-only link is not a usable link.
  assert.deepEqual(
    missing(
      sanitize(
        '<a href="{{product_url}}">Go</a><a href="{{unsubscribe_url}}"> <b>&nbsp;</b></a>',
        "restock",
        shop,
      ).html,
      "restock",
    ),
    ["unsubscribe_url"],
  );
  assert.deepEqual(missing(sanitize(delay, "delay", shop).html, "delay"), []);
  assert.deepEqual(
    missing(sanitize("<p>{{order_name}}</p>", "delay", shop).html, "delay"),
    ["ship_date", "items", "manage"],
  );
  assert.deepEqual(
    missing(
      sanitize("<p>{{order_name}}</p>", "confirmation", shop).html,
      "confirmation",
    ),
    ["items", "manage"],
  );
  // Restock placeholders do not exist in a delay message.
  assert.deepEqual(inspect("{{unsubscribe_url}}", "delay", shop).unknown, [
    "unsubscribe_url",
  ]);
});

test("values are escaped when a template is filled, and the preview is inert", () => {
  const stored = sanitize(restock, "restock", shop).html;
  const { html } = render(stored, "", shop, "restock", "en", restockContext);
  assert.match(html, /^<div lang="en">/);
  assert.match(
    html,
    /Tee &lt;script&gt;alert\(1\)&lt;\/script&gt; &quot;L&quot; \{\{manage\}\}/,
  );
  assert.doesNotMatch(html, /<script/);
  assert.match(
    html,
    /href="https:\/\/demo\.example\/products\/tee\?variant=1&amp;x=2"/,
  );
  assert.match(html, /href="https:\/\/test\.invalid\/forget\/abc"/);
  assert.throws(() => fill("{{product_title}}", {}));
  assert.throws(() =>
    render(stored, "", shop, "restock", "en", {
      ...restockContext,
      forget: "javascript:alert(1)",
    }),
  );
  const quiet = inert(
    html +
      '<img src="https://demo.myshopify.com/cdn/shop/files/a.png" alt="Logo">',
  );
  assert.doesNotMatch(quiet, /href=|<img|src=/);
  assert.match(quiet, /▧ Logo/);

  const delayed = render(
    sanitize(delay, "delay", shop).html,
    "Delay for {{order_name}}",
    shop,
    "delay",
    "fr",
    { ...delayContext, manage: "https://test.invalid/manage/1" },
  );
  assert.equal(delayed.subject, "Delay for #1001");
  assert.match(delayed.html, /8 janvier 2099 \(UTC\)/);
  assert.match(
    delayed.html,
    /2 × Tee &lt;b&gt; \(date initiale 1 janvier 2099\)/,
  );
  // With the buyer's own link the block never sends them to the store or
  // to Shopify's "Cancel items" request.
  const merchantStep =
    /Cancel items|contact the store|order confirmation|Annuler des articles|contactez la boutique|Pour demander une annulation|Cancelar artículos|contacta con la tienda/;
  assert.match(delayed.html, /Vous pouvez annuler une précommande/);
  assert.doesNotMatch(delayed.html, merchantStep);
  assert.match(
    delayed.html,
    /<a href="https:\/\/test\.invalid\/manage\/1">Gérer ou annuler votre précommande<\/a>/,
  );
  for (const locale of ["en", "fr", "es"]) {
    const html = (extra) =>
      render(
        sanitize(delay, "delay", shop).html,
        "Delay for {{order_name}}",
        shop,
        "delay",
        locale,
        { ...delayContext, ...extra },
      ).html;
    const linked = html({ manage: "https://test.invalid/manage/1" });
    assert.doesNotMatch(linked, merchantStep, locale);
    assert.match(linked, /href="https:\/\/test\.invalid\/manage\/1"/);
    // More than 30 days late: the cancel-and-refund offer, with the link.
    const late = html({ manage: "https://test.invalid/manage/1", late: true });
    assert.doesNotMatch(late, merchantStep, locale);
    assert.match(late, /30/);
    assert.notEqual(late, linked);
    // No link (cancellation off): the earlier guidance, and no offer.
    const bare = html({ late: true });
    assert.match(bare, merchantStep, locale);
    assert.doesNotMatch(bare, /href=|30 /);
    assert.equal(bare, html({}));
  }
});

test("a merchant uploads in parts, saves a draft, previews and publishes", async () => {
  const f = fixture();
  // Larger than one request can carry.
  const big = restock + "<p>" + "padding ".repeat(900) + "</p>";
  assert.ok(big.length > 4096);
  const saved = await f.upload(restockKey, big, "{{product_title}} is back");
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.removed, []);
  assert.equal(saved.preview.subject, "Example · Medium is back");
  assert.match(
    saved.preview.html,
    /Content-Security-Policy" content="default-src 'none'/,
  );
  assert.doesNotMatch(saved.preview.html, /href=|<img|<script/);
  assert.match(saved.preview.html, /Example · Medium/);

  // A draft is never sent.
  assert.equal(
    applyHtmlTemplate(f.d, shop, f.env, "restock", restockContext, base),
    base,
  );
  const opened = (
    await f.admin({ action: "htmlTemplatesOpen", ...restockKey }).expect(200)
  ).body;
  assert.equal(opened.source, big);
  assert.equal(opened.hasDraft, true);
  assert.equal(opened.live, false);

  assert.deepEqual(
    (await f.admin({ action: "htmlTemplatesPublish", ...restockKey })).body,
    { ok: true },
  );
  const sent = applyHtmlTemplate(
    f.d,
    shop,
    f.env,
    "restock",
    restockContext,
    base,
  );
  assert.equal(
    sent.subject,
    'Tee <script>alert(1)</script> "L" {{manage}} is back',
  );
  assert.match(sent.html, /View it/);
  // The plain text part, sender and recipient are untouched.
  assert.equal(sent.text, base.text);
  assert.deepEqual(sent.to, base.to);
  assert.equal(sent.from, base.from);
  // Another shop, another kind and another language are unaffected.
  assert.equal(
    applyHtmlTemplate(f.d, other, f.env, "restock", restockContext, base),
    base,
  );
  assert.equal(
    applyHtmlTemplate(f.d, shop, f.env, "delay", delayContext, base),
    base,
  );
  const view = features[0].feature.load({
    d: f.d,
    shop,
    staff: { canEdit: true },
  });
  assert.equal(view.canEdit, true);
  assert.deepEqual(view.templates, [
    { kind: "restock", locale: "en", draft: true, live: true },
  ]);

  await f
    .admin({ action: "htmlTemplatesUnpublish", ...restockKey })
    .expect(200);
  assert.equal(
    applyHtmlTemplate(f.d, shop, f.env, "restock", restockContext, base),
    base,
  );
});

test("the buyer's language picks the template, with English as the fallback", async () => {
  const f = fixture();
  for (const [locale, word] of [
    ["en", "Hello"],
    ["fr", "Bonjour"],
  ]) {
    const key = { kind: "restock", locale };
    await f.upload(key, restock.replace("is back", word));
    await f.admin({ action: "htmlTemplatesPublish", ...key }).expect(200);
  }
  const html = (code) =>
    applyHtmlTemplate(
      f.d,
      shop,
      f.env,
      "restock",
      { ...restockContext, code },
      base,
    ).html;
  f.d.run("insert into items(shop,id) values(?,?)", shop, "1");
  for (const [code, locale] of [
    ["fr1", "fr"],
    ["es1", "es"],
  ]) {
    f.d.run(
      "insert into alerts(shop,id,recipient,code) values(?,?,?,?)",
      shop,
      "1",
      code,
      code,
    );
    f.d.run(
      "insert into mail_languages(shop,code,locale) values(?,?,?)",
      shop,
      code,
      locale,
    );
  }
  assert.match(html("fr1"), /^<div lang="fr">[^]*Bonjour/);
  assert.match(html("es1"), /^<div lang="en">[^]*Hello/);
  assert.match(html("unknown"), /Hello/);
});

test("a shop without an English template falls back to its default language, then to its only template", async () => {
  const f = fixture();
  const live = (kind, locale, html) =>
    f.d.run(
      "insert into html_templates(shop,kind,locale,live,updated) values(?,?,?,?,0)",
      shop,
      kind,
      locale,
      html,
    );
  const html = (kind, context) =>
    applyHtmlTemplate(f.d, shop, f.env, kind, context, base).html;
  const confirmation = { ...delayContext, lines: [{ count: 1, title: "Tee" }] };

  // Only French is published: it is used whatever the buyer's language.
  live("delay", "fr", delay);
  assert.match(html("delay", delayContext), /^<div lang="fr">/);
  assert.match(
    html("delay", { ...delayContext, locale: "es" }),
    /^<div lang="fr">/,
  );
  live("confirmation", "es", delay);
  assert.match(html("confirmation", confirmation), /^<div lang="es">/);

  // Two languages and neither is English or a default: nothing can be
  // chosen for a buyer without a language, so the built-in message stays.
  live("delay", "es", delay);
  assert.equal(html("delay", delayContext), undefined);
  assert.match(
    html("delay", { ...delayContext, locale: "es" }),
    /^<div lang="es">/,
  );

  // The shop's default mail language decides, as for the built-in designs.
  f.d.run(
    "insert into mail_designs(shop,kind,locale,revision,live,is_default) values(?,?,?,1,'{}',1)",
    shop,
    "delay",
    "es",
  );
  assert.match(html("delay", delayContext), /^<div lang="es">/);
  assert.match(
    html("delay", { ...delayContext, locale: "fr" }),
    /^<div lang="fr">/,
  );
  // English still comes before an arbitrary pick when there is no default.
  live("restock", "fr", restock);
  live("restock", "en", restock);
  assert.match(html("restock", restockContext), /^<div lang="en">/);
});

// The real send paths, as mail-isolation.test.mjs and delays.test.mjs
// drive them. Nothing reaches the network.
function sendPaths(extra = {}) {
  const qaShop = "themelizard.myshopify.com";
  const env = {
    NODE_ENV: "staging",
    DB_PATH: ":memory:",
    APP_URL: "https://staging.example.test",
    SHOPIFY_API_KEY: "client",
    SHOPIFY_API_SECRET: "synthetic",
    DATA_KEY: randomBytes(32).toString("base64"),
    QA_INBOX: "buyer@example.test",
    MAIL_FROM: "PreStockIt Alerts <restock@example.test>",
    RESEND_API_KEY: "synthetic",
    FEATURE_HTML_TEMPLATES: "1",
    ...extra,
  };
  const { d } = build(env, undefined, { features });
  const v = { ...vault(Buffer.from(env.DATA_KEY, "base64")), audit() {} };
  d.run("insert into stores(shop,dirty) values (?,0)", qaShop);
  d.run("insert into plans(shop,plan) values (?,'1')", qaShop);
  const live = (kind, locale, html, subject = "") =>
    d.run(
      "insert into html_templates(shop,kind,locale,live,live_subject,updated) values(?,?,?,?,?,0)",
      qaShop,
      kind,
      locale,
      html,
      subject,
    );
  async function restockMail() {
    const queue = notifications(d, v, env, () => {
      throw Error("No external delivery");
    });
    d.run(
      "insert into items(shop,id,title,stock,url) values (?,'1','Product',0,'https://example.test/item')",
      qaShop,
    );
    queue.subscribe(qaShop, "1", env.QA_INBOX, true);
    d.run("update items set stock=1 where id='1'");
    const posts = [];
    await queue.send(qaShop, async (_, options) => {
      posts.push(JSON.parse(options.body));
      return Response.json({ id: "receipt" });
    });
    assert.equal(posts.length, 1);
    return posts[0];
  }
  async function delayMail() {
    const posts = [];
    const jobs = delays(d, v, env, async (_, options) => {
      posts.push(JSON.parse(options.body));
      return { ok: true, status: 200, json: async () => ({ id: "x" }) };
    });
    const id = "gid://shopify/FulfillmentOrder/987";
    const order = {
      status: "SCHEDULED",
      fulfillAt: "2099-01-08T12:00:00Z",
      order: { id: "order", name: "#1", test: true },
      lineItems: {
        nodes: [
          {
            remainingQuantity: 1,
            lineItem: {
              name: "item2",
              sellingPlan: {
                name: "Preorder · ships 2099-01-01",
                sellingPlanId: "gid://shopify/SellingPlan/1",
              },
            },
          },
        ],
        pageInfo: {},
      },
    };
    jobs.enqueue(qaShop, {
      fulfillment_order: { id, fulfill_at: order.fulfillAt },
    });
    await jobs.tick(qaShop, async (q) =>
      q.includes("DelayRecipient")
        ? { order: { email: env.QA_INBOX } }
        : { fulfillmentOrder: order },
    );
    assert.equal(posts.length, 1);
    return posts[0];
  }
  return { d, env, live, restockMail, delayMail };
}

test("a published template changes the restock mail that alerts.js sends", async () => {
  const f = sendPaths();
  f.live("restock", "en", restock, "{{product_title}} is back");
  const message = await f.restockMail();
  assert.match(message.html, /^<div lang="en"><table/);
  assert.match(message.html, /<b>Product<\/b> is back &amp; ready\./);
  assert.match(message.html, /href="https:\/\/example\.test\/item\?variant=1"/);
  assert.match(
    message.html,
    /href="https:\/\/staging\.example\.test\/[^"]+">Remove my details/,
  );
  assert.equal(message.subject, "Product is back");
  // The plain text part and the envelope are the built-in ones.
  assert.match(message.text, /Remove your details at https:\/\//);
  assert.deepEqual(message.to, [f.env.QA_INBOX]);
  assert.equal(message.from, f.env.MAIL_FROM);

  // Flag off, or nothing published: exactly the built-in message.
  const off = sendPaths({ FEATURE_HTML_TEMPLATES: "0" });
  off.live("restock", "en", restock);
  assert.equal((await off.restockMail()).html, undefined);
  assert.equal((await sendPaths().restockMail()).html, undefined);
  // A template that lost its required link sends the built-in message.
  const broken = sendPaths();
  broken.live("restock", "en", "<p>{{product_title}}</p>");
  const fallback = await broken.restockMail();
  assert.equal(fallback.html, undefined);
  assert.equal(fallback.subject, "Back in stock at themelizard.myshopify.com");
});

test("a published template changes the delay mail that delays.js sends, in the shop's only language", async () => {
  const f = sendPaths();
  // The delay path knows no buyer language and only French is published.
  f.live("delay", "fr", delay, "Retard {{order_name}}");
  const message = await f.delayMail();
  assert.match(message.html, /^<div lang="fr"><p>#1: new date 8 janvier 2099/);
  assert.match(message.html, /1 × item2 \(date initiale 1 janvier 2099\)/);
  assert.match(message.html, /Pour demander une annulation/);
  assert.equal(message.subject, "Retard #1");
  assert.match(message.text, /New expected ship date: 2099-01-08 \(UTC\)/);

  const off = sendPaths({ FEATURE_HTML_TEMPLATES: "0" });
  off.live("delay", "fr", delay);
  const plain = await off.delayMail();
  assert.equal(plain.html, undefined);
  assert.equal(plain.subject, "Updated preorder shipping date for #1");
});

test("a template with problems is not saved, and the answer says what to fix", async () => {
  const f = fixture();
  const result = await f.upload(
    restockKey,
    '<p>{{product_title}} {{bogus}}</p><script>x</script><a href="{{product_url}}">Go</a>',
    "{{order_name}}",
  );
  assert.equal(result.ok, false);
  assert.equal(result.reason, "invalid");
  assert.deepEqual(result.errors, [
    { code: "missing", name: "unsubscribe_url" },
    { code: "unknown_variable", name: "bogus" },
    { code: "subject_variable", name: "order_name" },
  ]);
  assert.deepEqual(result.removed, ["script_removed"]);
  assert.equal(f.d.one("select draft from html_templates").draft, null);
  assert.deepEqual(
    (await f.admin({ action: "htmlTemplatesPublish", ...restockKey })).body,
    { ok: false, reason: "nothing_saved" },
  );
  assert.deepEqual(
    (
      await f.admin({
        action: "htmlTemplatesPreview",
        ...restockKey,
        source: "live",
      })
    ).body,
    { ok: false, reason: "nothing_saved" },
  );
});

test("uploads are ordered, idempotent on retry and bounded", async () => {
  const f = fixture();
  const part = (index, data) =>
    f
      .admin({ action: "htmlTemplatesPart", ...restockKey, index, data })
      .expect(200)
      .then((r) => r.body);
  assert.deepEqual(await part(1, "b"), {
    ok: false,
    reason: "out_of_order",
    parts: 0,
  });
  assert.deepEqual(await part(0, "aaa"), { ok: true, parts: 1 });
  assert.deepEqual(await part(1, "bbb"), { ok: true, parts: 2 });
  // The same part again (a retried request) is not appended twice.
  assert.deepEqual(await part(1, "bbb"), { ok: true, parts: 2 });
  assert.deepEqual(await part(3, "ddd"), {
    ok: false,
    reason: "out_of_order",
    parts: 2,
  });
  assert.equal(f.d.one("select staging from html_templates").staging, "aaabbb");
  // The save must name the number of parts it sent.
  assert.deepEqual(
    (
      await f.admin({
        action: "htmlTemplatesSave",
        ...restockKey,
        parts: 3,
        subject: "",
      })
    ).body,
    { ok: false, reason: "upload_incomplete" },
  );
  // Starting again from part 0 replaces the upload.
  assert.deepEqual(await part(0, "x".repeat(3000)), { ok: true, parts: 1 });
  let last;
  for (let index = 1; index < 23 && last?.ok !== false; index++)
    last = await part(index, "x".repeat(3000));
  assert.equal(last.reason, "too_large");
  // Oversized or malformed bodies are refused.
  for (const bad of [
    { action: "htmlTemplatesPart", ...restockKey, index: 0, data: "" },
    { action: "htmlTemplatesPart", ...restockKey, index: 64, data: "x" },
    {
      action: "htmlTemplatesPart",
      ...restockKey,
      index: 0,
      data: "x".repeat(3001),
    },
    {
      action: "htmlTemplatesPart",
      kind: "other",
      locale: "en",
      index: 0,
      data: "x",
    },
    {
      action: "htmlTemplatesPart",
      kind: "restock",
      locale: "de",
      index: 0,
      data: "x",
    },
    {
      action: "htmlTemplatesPart",
      ...restockKey,
      index: 0,
      data: "x",
      shop: other,
    },
    { action: "htmlTemplatesSave", ...restockKey, parts: 1, subject: "a\nb" },
    { action: "htmlTemplatesSave", ...restockKey, parts: 1, subject: "<b>" },
    { action: "htmlTemplatesPublish", ...restockKey, shop: other },
  ])
    await f.admin(bad).expect(400);
});

test("authorization comes from the session: no token, read-only staff, other shops", async () => {
  const f = fixture();
  await request(f.app)
    .post("/admin")
    .send({ action: "htmlTemplatesOpen", ...restockKey })
    .expect(401);
  await f.upload(restockKey, restock);
  await f.admin({ action: "htmlTemplatesPublish", ...restockKey }).expect(200);
  // The other shop's session sees nothing of it.
  const theirs = (
    await f.admin({ action: "htmlTemplatesOpen", ...restockKey }, other)
  ).body;
  assert.equal(theirs.source, "");
  assert.equal(theirs.live, false);

  const viewer = fixture({
    scope: "read_inventory,read_products,read_purchase_options,read_orders",
  });
  for (const action of [
    "htmlTemplatesPublish",
    "htmlTemplatesUnpublish",
    "htmlTemplatesDelete",
  ])
    await viewer.admin({ action, ...restockKey }).expect(403);
  await viewer
    .admin({ action: "htmlTemplatesPart", ...restockKey, index: 0, data: "x" })
    .expect(403);
  await viewer
    .admin({
      action: "htmlTemplatesSave",
      ...restockKey,
      parts: 1,
      subject: "",
    })
    .expect(403);
  // Reading is allowed.
  await viewer
    .admin({ action: "htmlTemplatesOpen", ...restockKey })
    .expect(200);
});

test("with the flag off the actions do not exist and nothing is rendered", async () => {
  const f = fixture();
  await f.upload(restockKey, restock);
  await f.admin({ action: "htmlTemplatesPublish", ...restockKey }).expect(200);
  const off = { ...f.env, FEATURE_HTML_TEMPLATES: "0" };
  assert.equal(
    applyHtmlTemplate(f.d, shop, off, "restock", restockContext, base),
    base,
  );
  const g = fixture({ flag: "0" });
  await g.admin({ action: "htmlTemplatesOpen", ...restockKey }).expect(400);
});

test("any render error sends the built-in message", async () => {
  const f = fixture();
  await f.upload(restockKey, restock);
  await f.admin({ action: "htmlTemplatesPublish", ...restockKey }).expect(200);
  const apply = (context = restockContext, d = f.d) =>
    applyHtmlTemplate(d, shop, f.env, "restock", context, base);
  assert.notEqual(apply(), base);
  // A destination that is not https.
  assert.equal(apply({ ...restockContext, forget: "http://x.test/f" }), base);
  assert.equal(apply({ ...restockContext, variantLink: undefined }), base);
  // The stored row was altered: a required link is gone.
  f.d.run("update html_templates set live='<p>{{product_title}}</p>'");
  assert.equal(apply(), base);
  // The stored row was altered: script is added. It is never sent.
  f.d.run(
    "update html_templates set live=?",
    sanitize(restock, "restock", shop).html + "<script>alert(1)</script>",
  );
  assert.doesNotMatch(apply().html, /<script/);
  // A broken subject.
  f.d.run("update html_templates set live_subject='{{bogus}}'");
  assert.equal(apply(), base);
  // The database fails, or the feature's table is missing.
  assert.equal(
    apply(restockContext, {
      one: () => undefined,
      all() {
        throw Error("no such table");
      },
    }),
    base,
  );
  // An unknown kind and an empty order.
  assert.equal(applyHtmlTemplate(f.d, shop, f.env, "other", {}, base), base);
  await f.upload({ kind: "delay", locale: "en" }, delay);
  await f.admin({
    action: "htmlTemplatesPublish",
    kind: "delay",
    locale: "en",
  });
  assert.equal(
    applyHtmlTemplate(
      f.d,
      shop,
      f.env,
      "delay",
      { ...delayContext, lines: [] },
      base,
    ),
    base,
  );
  assert.match(
    applyHtmlTemplate(f.d, shop, f.env, "delay", delayContext, base).html,
    /#1001/,
  );
});

test("templates are purged with the store, and stale uploads expire with the flag off", async () => {
  const f = fixture();
  await f.upload(restockKey, restock);
  await f.admin({
    action: "htmlTemplatesPart",
    kind: "delay",
    locale: "en",
    index: 0,
    data: "<p>abandoned</p>",
  });
  const [{ feature }] = features;
  const off = { ...f.env, FEATURE_HTML_TEMPLATES: "0" };
  const ctx = (now) => ({ d: f.d, env: off, shop, now });
  feature.expire(ctx(Date.now() + 3600000));
  assert.equal(f.d.one("select count(*) n from html_templates").n, 2);
  assert.notEqual(feature.expire(ctx(Date.now() + 90000000)), true);
  assert.deepEqual(
    f.d.all("select kind from html_templates").map((r) => r.kind),
    ["restock"],
  );
  await f.admin({ action: "htmlTemplatesDelete", ...restockKey }).expect(200);
  assert.equal(f.d.one("select count(*) n from html_templates").n, 0);
  await f.upload(restockKey, restock);
  f.d.run("delete from stores where shop=?", shop);
  assert.equal(f.d.one("select count(*) n from html_templates").n, 0);
});

test("the panel renders in all three languages and previews in a sandboxed frame", async () => {
  const [{ panel }] = features;
  assert.match(panel, /<iframe[^>]*sandbox=""/);
  const view = {
    canEdit: true,
    kinds: ["restock", "delay", "confirmation"],
    locales: ["en", "fr", "es"],
    partSize: 3000,
    maxSource: 64000,
    variables: {
      restock: { product_title: "text" },
      delay: {},
      confirmation: {},
    },
    required: {
      restock: { links: ["unsubscribe_url"], tokens: [] },
      delay: { links: [], tokens: [] },
      confirmation: { links: [], tokens: [] },
    },
    templates: [{ kind: "restock", locale: "en", draft: true, live: false }],
  };
  for (const [lang, title] of [
    ["en", "HTML email templates"],
    ["fr", "Modèles d’e-mail HTML"],
    ["es", "Plantillas de correo HTML"],
  ]) {
    const dom = new JSDOM(
      `<!doctype html><html lang="${lang}"><body><div id="wrap"></div>${panel}</body></html>`,
      { runScripts: "dangerously" },
    );
    const { document } = dom.window;
    const calls = [];
    const ask = async (body) => {
      calls.push(body);
      if (body.action === "htmlTemplatesOpen")
        return {
          ok: true,
          source: "<p>x</p>",
          subject: "S",
          hasDraft: true,
          live: false,
          inSync: false,
        };
      if (body.action === "htmlTemplatesPreview")
        return { ok: true, preview: { subject: "S", html: "<p>preview</p>" } };
      return {
        ok: true,
        removed: ["script_removed"],
        preview: { subject: null, html: "<p>new</p>" },
      };
    };
    const draw = () =>
      dom.window.psFeatures["html-templates"](
        document.getElementById("wrap"),
        view,
        {},
        ask,
        async () => draw(),
      );
    draw();
    draw();
    assert.equal(document.getElementById("htmlTemplatesPanel").hidden, false);
    assert.equal(
      document.getElementById("htmlTemplatesTitle").textContent,
      title,
    );
    assert.equal(
      document.getElementById("htmlTemplatesKind").options.length,
      3,
    );
    document.getElementById("htmlTemplatesOpen").click();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      document.getElementById("htmlTemplatesSource").value,
      "<p>x</p>",
    );
    assert.equal(
      document.getElementById("htmlTemplatesPreview").srcdoc,
      "<p>preview</p>",
    );
    assert.equal(document.getElementById("htmlTemplatesEditor").hidden, false);
    document.getElementById("htmlTemplatesSource").value = "é".repeat(5000);
    document.getElementById("htmlTemplatesSave").click();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const parts = calls.filter((c) => c.action === "htmlTemplatesPart");
    assert.ok(parts.length >= 2);
    assert.equal(parts.map((p) => p.data).join(""), "é".repeat(5000));
    for (const p of parts)
      assert.ok(Buffer.byteLength(JSON.stringify(p)) < 4096);
    assert.equal(calls.at(-1).action, "htmlTemplatesSave");
    assert.equal(calls.at(-1).parts, parts.length);
    assert.equal(
      document.getElementById("htmlTemplatesIssues").children.length,
      1,
    );
    // A failed view hides the panel.
    dom.window.psFeatures["html-templates"](
      null,
      { failed: true },
      {},
      ask,
      draw,
    );
    assert.equal(document.getElementById("htmlTemplatesPanel").hidden, true);
    dom.window.close();
  }
});

test("no markup can run script or load remote content, whatever the tokeniser is fed", () => {
  const link =
    '<a href="{{product_url}}">View</a><a href="{{unsubscribe_url}}">Stop</a>';
  const attacks = [
    "<script>alert(1)</script>",
    "<SCRIPT SRC=//evil.example/x.js></SCRIPT>",
    "<scr<script>ipt>alert(1)</scr</script>ipt>",
    '<img src=x onerror="alert(1)">',
    '<img src="https://evil.example/pixel.gif">',
    '<img src="https://cdn.shopify.com.evil.example/s/files/a.png">',
    '<img src="https://cdn.shopify.com/s/files/../../x?u={{unsubscribe_url}}">',
    '<img src="//evil.example/p.gif">',
    '<img srcset="https://evil.example/p.gif 1x" src="">',
    '<a href="javascript:alert(1)">x</a>',
    '<a href="&#106;avascript:alert(1)">x</a>',
    '<a href="java\tscript:alert(1)">x</a>',
    '<a href="data:text/html,<script>alert(1)</script>">x</a>',
    '<a href="vbscript:x">x</a>',
    '<a href="https://ok.example/" onclick="alert(1)">x</a>',
    '<a href="https://evil.example/?u={{unsubscribe_url}}">x</a>',
    '<div style="background:url(https://evil.example/p.gif)">x</div>',
    "<div style=\"background-image:url('https://evil.example/p.gif')\">x</div>",
    '<div style="background:u\\72l(https://evil.example/p.gif)">x</div>',
    '<div style="width:expression(alert(1))">x</div>',
    '<div style="font-family:x;}body{background:url(//evil.example)}">x</div>',
    "<style>@import url(https://evil.example/a.css);</style>",
    '<link rel="stylesheet" href="https://evil.example/a.css">',
    '<meta http-equiv="refresh" content="0;url=https://evil.example">',
    '<base href="https://evil.example/">',
    '<iframe src="https://evil.example"></iframe>',
    '<object data="https://evil.example"></object><embed src="https://evil.example">',
    '<svg onload="alert(1)"><image href="https://evil.example/p.gif"/></svg>',
    "<math><mtext><script>alert(1)</script></mtext></math>",
    '<table background="https://evil.example/p.gif"><tr><td>x</td></tr></table>',
    '<body background="https://evil.example/p.gif" onload="alert(1)">x</body>',
    '<video poster="https://evil.example/p.gif" src="https://evil.example/v"></video>',
    '<audio src="https://evil.example/a"></audio>',
    '<form action="https://evil.example"><input name="q"><button>go</button></form>',
    '<p title="x" onmouseover=alert(1)>x</p>',
    '<p style="x" ONCLICK = "alert(1)">x</p>',
    "<p/onclick=alert(1)>x</p>",
    '<a href="https://ok.example/"\nonclick=alert(1)>x</a>',
    "<!--><script>alert(1)</script>-->",
    "<![CDATA[<script>alert(1)</script>]]>",
    "<?xml-stylesheet href='https://evil.example/a.css'?>",
    '<img src="https://cdn.shopify.com/s/files/a.png" lowsrc="https://evil.example/p.gif" dynsrc="https://evil.example/p.gif">',
    '<div style="list-style-image:url(https://evil.example/p.gif)">x</div>',
    "<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>",
    "<p>{{items}}</p><p>{{ nonsense }}</p>",
    '<a href="{{product_url}}" style="color:red" href="https://evil.example/">x</a>',
    "<xmp><script>alert(1)</script></xmp>",
    '<noscript><p title="</noscript><img src=x onerror=alert(1)>"></noscript>',
    "<textarea></textarea><script>alert(1)</script>",
    '<a href="https://user:pass@evil.example/">x</a>',
    '<p>unterminated <a href="https://ok.example/',
  ];
  for (const attack of [...attacks, attacks.join("")]) {
    const { html } = sanitize(link + attack, "restock", shop);
    // Nothing executable, in any spelling.
    assert.doesNotMatch(
      html,
      /<\s*(script|style|iframe|object|embed|link|meta|base|svg|math|form|input|button|video|audio|textarea)\b/i,
      attack,
    );
    assert.doesNotMatch(html, /\son[a-z]+\s*=/i, attack);
    assert.doesNotMatch(html, /javascript:|vbscript:|data:/i, attack);
    assert.doesNotMatch(html, /url\s*\(|expression|@import|u\\72l/i, attack);
    // Every tag is on the allowlist and every attribute value is quoted.
    for (const [tag] of html.matchAll(/<[^>]*>/g))
      assert.match(
        tag,
        /^<\/?[a-z0-9]+( [a-z]+="[^"<>]*")*>$/,
        attack + " => " + tag,
      );
    // The only remote loads possible are images, and only the shop's own.
    for (const [, src] of html.matchAll(/ src="([^"]*)"/g))
      assert.match(
        src,
        /^https:\/\/(cdn\.shopify\.com\/s\/files\/|demo\.myshopify\.com\/cdn\/)/,
        attack,
      );
    assert.doesNotMatch(
      html,
      /srcset|lowsrc|dynsrc|background=|poster=/,
      attack,
    );
    // Links are https or mailto, or exactly a URL placeholder.
    for (const [, href] of html.matchAll(/ href="([^"]*)"/g))
      assert.match(
        href,
        /^(https:\/\/[^@]*$|mailto:|\{\{(product_url|unsubscribe_url)\}\}$)/,
        attack,
      );
    // The required links survive whatever follows them.
    assert.deepEqual(missing(html, "restock"), [], attack);
    // And the filled message still carries the real unsubscribe address.
    const sent = render(html, "", shop, "restock", "en", {
      title: '<img src=x onerror="alert(1)">',
      variantLink: "https://demo.example/products/hat?variant=1",
      forget: "https://test.invalid/forget/abc",
    }).html;
    assert.match(sent, /href="https:\/\/test\.invalid\/forget\/abc"/);
    assert.doesNotMatch(sent, /<img src=x/);
  }
});

test("the unsubscribe link cannot be shrunk, collapsed or made see-through", () => {
  const base = '<a href="{{product_url}}">View</a>';
  const stop = '<a href="{{unsubscribe_url}}">Unsubscribe</a>';
  const hides = [
    ["font-size:0", "div"],
    ["font-size:0px", "div"],
    ["font-size:+0px", "div"],
    ["font-size:calc(0px)", "div"],
    ["font-size:min(0px,1px)", "div"],
    ["font-size:clamp(0px,0px,0px)", "div"],
    ["font-size:1px", "div"],
    ["font-size:.1em", "div"],
    ["font-size:5%", "div"],
    ["font-size:0vw", "div"],
    ["line-height:0", "div"],
    ["line-height:calc(0)", "div"],
    ["height:0", "div"],
    ["height:calc(0px)", "div"],
    ["max-width:0", "div"],
    ["width:0", "div"],
    ["display:none", "div"],
    ["visibility:hidden", "div"],
    ["opacity:0", "div"],
    ["overflow:hidden", "div"],
    ["position:absolute", "div"],
    ["text-indent:-9999px", "div"],
    ["margin-left:-9999px", "div"],
    ["letter-spacing:-1em", "div"],
    ["color:transparent", "div"],
    ["color:rgba(0,0,0,0)", "div"],
    ["color:rgb(0,0,0,0)", "div"],
    ["color:hsla(0,0%,0%,0)", "div"],
    ["color:#0000", "div"],
    ["color:#00000000", "div"],
    ["clip:rect(0,0,0,0)", "div"],
    ["transform:scale(0)", "div"],
    ["mso-hide:all", "div"],
  ];
  for (const [style, tag] of hides) {
    const { html, removed } = sanitize(
      `${base}<${tag} style="${style}">${stop}</${tag}>`,
      "restock",
      shop,
    );
    assert.doesNotMatch(html, /style=/, style);
    assert.ok(removed.includes("style_removed"), style);
    assert.deepEqual(missing(html, "restock"), [], style);
  }
  // Ordinary styling is kept exactly.
  const kept =
    "font-size:14px;line-height:1.5;color:#555;width:100%;max-width:600px;border:1px solid #ddd;color:rgb(10,20,30);padding:8px 0 !important";
  assert.ok(
    sanitize(`<div style="${kept}">x</div>`, "restock", shop).html.includes(
      `style="${kept}"`,
    ),
  );
  // Attribute colours cannot be see-through either.
  assert.doesNotMatch(
    sanitize(
      '<font color="#0000">a</font><font color="transparent">b</font><td bgcolor="#11223344">c</td>',
      "restock",
      shop,
    ).html,
    /color=/,
  );
  // Nesting relative sizes cannot shrink the text out of sight.
  const depth = 12;
  for (const [open, close] of [
    ["<small>", "</small>"],
    ["<sub>", "</sub>"],
    ['<span style="font-size:70%">', "</span>"],
    ['<div style="font-size:.7em">', "</div>"],
    ['<small style="font-size:90%">', "</small>"],
  ]) {
    const { html } = sanitize(
      base + open.repeat(depth) + stop + close.repeat(depth),
      "restock",
      shop,
    );
    let scale = 1;
    for (const [tag] of html
      .slice(0, html.indexOf("{{unsubscribe_url}}"))
      .matchAll(/<[^/][^>]*>/g)) {
      const size = /font-size:([\d.]+)(em|%)/.exec(tag);
      if (size) scale *= Number(size[1]) / (size[2] === "%" ? 100 : 1);
      else if (/^<(small|sub|sup)\b/.test(tag)) scale *= 0.83;
    }
    assert.ok(scale >= 0.6, open + " leaves " + scale);
    assert.deepEqual(missing(html, "restock"), [], open);
  }
  // An absolute size starts again from a readable base.
  assert.match(
    sanitize(
      '<div style="font-size:70%"><div style="font-size:14px"><span style="font-size:70%">x</span></div></div>',
      "restock",
      shop,
    ).html,
    /font-size:70%.*font-size:14px.*font-size:70%/,
  );
  // A link with nothing to click does not count as the required link.
  for (const empty of [
    '<a href="{{unsubscribe_url}}"></a>',
    '<a href="{{unsubscribe_url}}"> &nbsp; </a>',
    '<a href="{{unsubscribe_url}}"><span></span></a>',
    '<!-- <a href="{{unsubscribe_url}}">Stop</a> -->',
    '<script><a href="{{unsubscribe_url}}">Stop</a></script>',
    '<a href="https://evil.example/">{{unsubscribe_url}}</a>',
    '<a title="{{unsubscribe_url}}" href="https://evil.example/">Stop</a>',
  ])
    assert.deepEqual(
      missing(sanitize(base + empty, "restock", shop).html, "restock"),
      ["unsubscribe_url"],
      empty,
    );
  // The manage block of an order mail is equally required.
  assert.deepEqual(
    missing(
      sanitize("<p>{{order_name}} {{ship_date}} {{items}}</p>", "delay", shop)
        .html,
      "delay",
    ),
    ["manage"],
  );
});
