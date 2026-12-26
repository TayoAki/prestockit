// Customer-language delivery of buyer notifications (FEATURE_I18N):
// buyer.js (which language), notify.js (the wording beyond English, French
// and Spanish) and the send paths that use them.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { database, vault } from "../../db.js";
import { delays } from "../../delays.js";
import { notifications } from "../../alerts.js";
import { applyMailDesign, cancellationCopy } from "../../mail.js";
import feature, { legacyLocales, locales, t } from "./index.js";
import {
  buyerLanguage,
  eraseBuyerLanguages,
  expireNotices,
  migrateBuyer,
  noticeLanguage,
  noticeLifetime,
  pick,
  refreshShopLanguage,
  shopLanguage,
} from "./buyer.js";
import {
  depositCopy,
  noticeKeys,
  noticeText,
  orderCopy,
  reference,
  signupCopy,
  triggersCopy,
  wideLocales,
} from "./notify.js";
import {
  confirmation as waitlistConfirmation,
  mailLocale,
  message as triggerMessage,
} from "../alert-triggers/text.js";
import { confirmation as orderConfirmation } from "../order-mail/copy.js";
import { notice as depositNotice } from "../deposits/strings.js";
import { heldLocale, mailWords, words, wordsIn } from "../signup/core.js";

const shop = "themelizard.myshopify.com";
const on = { FEATURE_I18N: "1" };
const off = {};

// A database with the built-in tables and this feature's own.
function store() {
  const d = database(":memory:");
  migrateBuyer({
    exec: (sql) =>
      sql
        .split(";")
        .filter((q) => q.trim())
        .forEach((q) => d.run(q)),
  });
  d.run("insert into stores(shop) values(?)", shop);
  return d;
}
const shopSpeaks = (d, locale) =>
  d.run(
    "insert or replace into i18n_shop_language(shop,locale,fetched) values(?,?,?)",
    shop,
    locale,
    Date.now(),
  );

// ------------------------------------------------------------- the wording

const placeholders = (text) => (text.match(/\{[a-z_]+\}/g) ?? []).sort();

test("every notification language has exactly the reference keys and placeholders", () => {
  const dir = new URL("./notify/", import.meta.url);
  assert.deepEqual(
    readdirSync(dir).sort(),
    ["en", ...wideLocales].map((l) => l + ".json").sort(),
  );
  assert.equal(wideLocales.length, 21);
  assert.deepEqual(
    [...wideLocales, ...legacyLocales].sort(),
    [...locales].sort(),
  );
  for (const l of wideLocales) {
    const table = JSON.parse(readFileSync(new URL(l + ".json", dir), "utf8"));
    assert.deepEqual(Object.keys(table), noticeKeys, l);
    for (const key of noticeKeys) {
      assert.equal(typeof table[key], "string", l + " " + key);
      assert.ok(table[key].trim() === table[key] && table[key], l + " " + key);
      assert.deepEqual(
        placeholders(table[key]),
        placeholders(reference[key]),
        l + " " + key,
      );
      // No markup and no control character can come from a table.
      assert.doesNotMatch(table[key], /[<>\x00-\x1f\x7f]/, l + " " + key);
      // A sentence is never left in English.
      if (reference[key].length > 25)
        assert.notEqual(table[key], reference[key], l + " " + key);
    }
  }
});

test("the English reference is the wording the features send today", () => {
  const values = {
    title: "Tee",
    link: "https://l.test",
    remove: "https://r.test",
  };
  for (const kind of ["followup", "any", "launch"]) {
    const mail = triggerMessage(kind, "en", values);
    assert.equal(
      mail.subject,
      noticeText("en", "triggers." + kind + ".subject", { title: "Tee" }),
    );
    assert.ok(
      mail.text.startsWith(
        noticeText("en", "triggers." + kind + ".lead", { title: "Tee" }),
      ),
    );
    assert.ok(mail.html.includes(reference["triggers.action"]));
    assert.ok(mail.text.includes(reference["triggers.remove"]));
  }
  const confirm = waitlistConfirmation("en", values);
  assert.equal(confirm.subject, reference["triggers.confirm.subject"]);
  for (const key of ["lead", "expires"])
    assert.ok(
      confirm.text.includes(
        noticeText("en", "triggers.confirm." + key, { title: "Tee" }),
      ),
    );
  assert.ok(confirm.html.includes(reference["triggers.confirm.action"]));

  const order = orderConfirmation("en", {
    store: "Pine",
    order: "#1001",
    lines: [
      { title: "Tee", count: 1, ships: "2099-01-08" },
      { title: "Cap", count: 2, ships: null },
    ],
    others: true,
    charged: { amount: "10.00", currencyCode: "USD" },
    outstanding: { amount: "5.00", currencyCode: "USD" },
    manage: "https://m.test/x",
  });
  assert.ok(order.subject.startsWith(reference["order.subject"]));
  for (const key of noticeKeys.filter(
    (k) => k.startsWith("order.") && k !== "order.subject",
  ))
    assert.ok(
      order.text.includes(
        noticeText("en", key, { store: "Pine", date: "January 8, 2099" }),
      ),
      key,
    );

  for (const kind of ["failed", "final", "method"]) {
    const mail = depositNotice(kind, {
      locale: "en",
      name: "#1001",
      amount: "5.00",
      currency: "USD",
      retryAt: new Date("2099-01-08T12:00:00Z"),
      url: "https://o.test",
      manage: "https://m.test/x",
    });
    assert.equal(mail.subject, reference["deposit.subject." + kind]);
    for (const key of ["hello", "order", "owed", kind, "cancel", "help"])
      assert.ok(
        mail.text.includes(
          noticeText("en", "deposit." + key, {
            name: "#1001",
            amount: "$5.00",
          }),
        ),
        key,
      );
    if (kind === "failed")
      assert.ok(
        mail.text.includes(
          noticeText("en", "deposit.retry", { date: "January 8, 2099" }),
        ),
      );
  }
  for (const key of [
    "subject",
    "hello",
    "ask",
    "expires",
    "rejoinLine",
    "rejoinLink",
  ])
    assert.equal(words.en[key], reference["signup." + key], key);
});

test("the wording tables answer only for the 21 languages beyond the reviewed three", () => {
  for (const make of [triggersCopy, orderCopy, depositCopy, signupCopy]) {
    for (const l of [...legacyLocales, "fr-CA", "el", "", undefined, null, 7])
      assert.equal(make(l), undefined, String(l));
    for (const l of wideLocales) assert.equal(typeof make(l), "object", l);
    // Language family: a regional tag gets its language.
    assert.deepEqual(JSON.stringify(make("de-AT")), JSON.stringify(make("de")));
  }
  assert.equal(orderCopy("pt").subject, orderCopy("pt-BR").subject);
  assert.equal(orderCopy("zh-HK").subject, orderCopy("zh-TW").subject);
  assert.equal(orderCopy("nn").subject, orderCopy("nb").subject);
  // A value is inserted once and never expanded again.
  assert.equal(
    triggersCopy("de").followup.subject("{title} {x}"),
    "Noch verfügbar: {title} {x}",
  );
});

// ------------------------------------------------------------ which language

test("the first source the app has wording for decides, in the documented order", () => {
  const d = store();
  shopSpeaks(d, "it");
  const all = { recorded: "de-AT", order: "fr-CA", customer: "es" };
  assert.equal(buyerLanguage(d, shop, all), "de");
  assert.equal(buyerLanguage(d, shop, { ...all, recorded: null }), "fr");
  assert.equal(
    buyerLanguage(d, shop, {
      recorded: "el",
      order: undefined,
      customer: "es-MX",
    }),
    "es",
  );
  // Greek and Swahili have no wording: the next source is asked.
  assert.equal(buyerLanguage(d, shop, { recorded: "el", order: "sw" }), "it");
  assert.equal(buyerLanguage(d, shop), "it");
  d.run("delete from i18n_shop_language");
  assert.equal(buyerLanguage(d, shop), "en");
  // A narrower list (text messages have three languages).
  shopSpeaks(d, "fr");
  assert.equal(
    buyerLanguage(d, shop, { recorded: "de", order: "ja" }, legacyLocales),
    "fr",
  );
  // Accept-Language lists, hostile and oversized input.
  assert.equal(pick(locales, "el, de;q=0.8, en;q=0.5"), "de");
  assert.equal(pick(locales, "x".repeat(500), 7, {}, null, "ko_KR"), "ko");
  assert.equal(pick(locales, "../../etc", "<script>"), undefined);
});

test("nothing fails in an application without the feature's tables", async () => {
  const d = database(":memory:");
  d.run("insert into stores(shop) values(?)", shop);
  assert.equal(shopLanguage(d, shop), undefined);
  assert.equal(buyerLanguage(d, shop, { order: "de" }), "de");
  assert.equal(
    await noticeLanguage(d, on, shop, {
      scope: "delay",
      ref: "k",
      orderLocale: "ja-JP",
    }),
    "ja",
  );
  assert.equal(
    await noticeLanguage(d, on, shop, { scope: "delay", ref: "k" }),
    "en",
  );
});

test("an order notification asks Shopify only for what is missing and never fails on a read", async () => {
  const d = store();
  const calls = [];
  const reader = (answers) => async (query, variables) => {
    calls.push(query.match(/query (\w+)/)[1]);
    assert.deepEqual(variables, { id: "gid://shopify/Order/5" });
    const answer = answers[calls.at(-1)];
    if (answer instanceof Error) throw answer;
    return answer;
  };
  // The order's language is known: no read at all.
  assert.equal(
    await noticeLanguage(d, on, shop, {
      orderLocale: "de-DE",
      g: reader({}),
      orderId: "5",
    }),
    "de",
  );
  assert.deepEqual(calls, []);
  // The caller read the order and it has no usable language: the customer.
  assert.equal(
    await noticeLanguage(d, on, shop, {
      orderLocale: null,
      g: reader({
        I18nCustomerLanguage: { order: { customer: { locale: "sv-SE" } } },
      }),
      orderId: "gid://shopify/Order/5",
    }),
    "sv",
  );
  assert.deepEqual(calls.splice(0), ["I18nCustomerLanguage"]);
  // The caller did not read the order: the order first, then the customer.
  assert.equal(
    await noticeLanguage(d, on, shop, {
      g: reader({
        I18nOrderLanguage: { order: { customerLocale: "el" } },
        I18nCustomerLanguage: { order: { customer: { locale: "nl" } } },
      }),
      orderId: 5,
    }),
    "nl",
  );
  assert.deepEqual(calls.splice(0), [
    "I18nOrderLanguage",
    "I18nCustomerLanguage",
  ]);
  // No customer access, a guest order, an outage: the shop's language.
  shopSpeaks(d, "da");
  for (const customer of [
    Error("ACCESS_DENIED"),
    { order: { customer: null } },
    { order: null },
    null,
  ])
    assert.equal(
      await noticeLanguage(d, on, shop, {
        orderLocale: null,
        g: reader({ I18nCustomerLanguage: customer }),
        orderId: "5",
      }),
      "da",
    );
  // An order reference that is not an order is never sent to Shopify.
  calls.length = 0;
  assert.equal(
    await noticeLanguage(d, on, shop, {
      g: reader({}),
      orderId: 'x"){shop{name}}#',
    }),
    "da",
  );
  assert.deepEqual(calls, []);
});

test("the language of one notification is decided once and only its code is stored", async () => {
  const d = store();
  const env = { ...on, DATA_KEY: Buffer.alloc(32, 9).toString("base64") };
  const options = { scope: "deposit", ref: "8123:failed:1" };
  assert.equal(
    await noticeLanguage(d, env, shop, { ...options, orderLocale: "de" }),
    "de",
  );
  // A retry that reads something else still writes the same language.
  assert.equal(
    await noticeLanguage(d, env, shop, { ...options, orderLocale: "fr" }),
    "de",
  );
  assert.equal(
    await noticeLanguage(d, env, shop, {
      ...options,
      ref: "8123:failed:2",
      orderLocale: "fr",
    }),
    "fr",
  );
  const rows = d.all("select * from i18n_notice_language order by created,tag");
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), [
      "created",
      "locale",
      "shop",
      "tag",
    ]);
    assert.match(row.tag, /^[0-9a-f]{64}$/);
    assert.ok(locales.includes(row.locale));
    // Neither the order nor the reference is readable in the row.
    assert.doesNotMatch(JSON.stringify(row), /8123|failed|deposit/);
  }
  // A stored language outside the caller's list is not used for it.
  assert.equal(
    await noticeLanguage(d, env, shop, { ...options, allowed: legacyLocales }),
    "en",
  );
  // Retention and erasure.
  const now = Date.now();
  assert.equal(expireNotices(d, shop, now + noticeLifetime - 60000), false);
  assert.equal(d.one("select count(*) n from i18n_notice_language").n, 2);
  expireNotices(d, shop, now + noticeLifetime + 60000);
  assert.equal(d.one("select count(*) n from i18n_notice_language").n, 0);
  await noticeLanguage(d, env, shop, { ...options, orderLocale: "de" });
  shopSpeaks(d, "de");
  eraseBuyerLanguages(d, shop);
  assert.equal(d.one("select count(*) n from i18n_notice_language").n, 0);
  assert.equal(d.one("select count(*) n from i18n_shop_language").n, 0);
  // Nothing is stored for a shop that is gone.
  d.run("delete from stores");
  assert.equal(
    await noticeLanguage(d, env, shop, { ...options, orderLocale: "it" }),
    "it",
  );
  assert.equal(d.one("select count(*) n from i18n_notice_language").n, 0);
});

test("the shop's primary language is read hourly and survives a failed read", async () => {
  const d = store();
  let answer = {
    shopLocales: [
      { locale: "en", primary: false },
      { locale: "pt-PT", primary: true },
    ],
  };
  let reads = 0;
  const g = async (query) => {
    reads++;
    assert.match(query, /shopLocales\{locale primary\}/);
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const now = Date.now();
  assert.equal(await refreshShopLanguage(d, shop, g, now), "read");
  assert.equal(shopLanguage(d, shop), "pt-PT");
  assert.equal(await refreshShopLanguage(d, shop, g, now + 60000), "fresh");
  assert.equal(reads, 1);
  // No read_locales scope: the last known language stays.
  answer = Error("ACCESS_DENIED");
  assert.equal(
    await refreshShopLanguage(d, shop, g, now + 3700000),
    "unavailable",
  );
  assert.equal(shopLanguage(d, shop), "pt-PT");
  // A primary language without wording means English, not a stale answer.
  answer = { shopLocales: [{ locale: "el", primary: true }] };
  assert.equal(await refreshShopLanguage(d, shop, g, now + 7500000), "read");
  assert.equal(shopLanguage(d, shop), undefined);
  assert.equal(buyerLanguage(d, shop), "en");
  // The worker step of the feature does the same and never throws.
  d.run("delete from i18n_shop_language");
  d.run("create table if not exists i18n_adapt_probe(x)");
  answer = { shopLocales: [{ locale: "ja", primary: true }] };
  await feature.tick({ d, shop, g, now, env: on });
  assert.equal(shopLanguage(d, shop), "ja");
});

// ------------------------------------------------- the built-in restock mail

const restockBase = {
  to: ["b@example.test"],
  subject: "Back in stock at " + shop,
  text: "Tee is available again. Stock may change.\nhttps://s.test/p?variant=1\n\nThis is your one-time stock alert. Remove your details at https://app.test/forget/c",
};
const restockContext = (code) => ({
  code,
  title: "Tee",
  variantLink: "https://s.test/p?variant=1",
  forget: "https://app.test/forget/c",
});
function speaks(d, code, locale) {
  d.run(
    "insert or ignore into items(shop,id,title,url,stock) values(?,'11','Tee','https://s.test/p',0)",
    shop,
  );
  d.run(
    "insert into alerts(shop,id,recipient,email,code,created) values(?,'11',?,'sealed',?,?)",
    shop,
    "r-" + code,
    code,
    Date.now(),
  );
  d.run(
    "insert into mail_languages(shop,code,locale) values(?,?,?)",
    shop,
    code,
    locale,
  );
}

test("without a design a restock alert is written in the language of the signup, in all 24", () => {
  const d = store();
  for (const l of locales) {
    speaks(d, "c-" + l, l);
    const mail = applyMailDesign(
      d,
      shop,
      on,
      "restock",
      restockContext("c-" + l),
      restockBase,
    );
    if (l === "en") {
      assert.deepEqual(mail, restockBase);
      continue;
    }
    assert.equal(mail.subject, t(l, "mail.restockSubject") + " · " + shop, l);
    assert.ok(
      mail.text.startsWith(t(l, "mail.stock_line", { title: "Tee" })),
      l,
    );
    assert.ok(mail.text.includes("\nhttps://s.test/p?variant=1\n"), l);
    assert.ok(
      mail.text.endsWith(t(l, "mail.one") + ": https://app.test/forget/c"),
      l,
    );
    assert.deepEqual(mail.to, restockBase.to);
    assert.equal(mail.html, undefined);
    assert.doesNotMatch(mail.text, /available again|one-time/, l);
  }
  // No signup language: the shop's primary language, then English.
  assert.deepEqual(
    applyMailDesign(
      d,
      shop,
      on,
      "restock",
      restockContext("none"),
      restockBase,
    ),
    restockBase,
  );
  shopSpeaks(d, "nl");
  assert.match(
    applyMailDesign(d, shop, on, "restock", restockContext("none"), restockBase)
      .text,
    /is weer beschikbaar/,
  );
});

test("with the flag off the built-in messages are exactly what they were", () => {
  const d = store();
  shopSpeaks(d, "de");
  speaks(d, "c", "de");
  for (const env of [off, { FEATURE_I18N: "0" }, { MAIL_TEMPLATES: "1" }]) {
    assert.deepEqual(
      applyMailDesign(
        d,
        shop,
        env,
        "restock",
        restockContext("c"),
        restockBase,
      ),
      restockBase,
    );
    const delay = { subject: "s", text: "t" };
    assert.deepEqual(
      applyMailDesign(
        d,
        shop,
        env,
        "delay",
        { when: "2099-01-08", lines: [], order: "#1", locale: "de" },
        delay,
      ),
      delay,
    );
  }
});

// ---------------------------------------------------------- the delay notice

function delayFixture(env) {
  const d = store(),
    v = vault(Buffer.alloc(32, 3)),
    sent = [],
    queries = [];
  d.run("insert into plans values(?,'2')", shop);
  const email = "qa@example.test";
  const jobs = delays(
    d,
    v,
    { NODE_ENV: "staging", QA_INBOX: email, ...env },
    async (u, r) => {
      sent.push(JSON.parse(r.body));
      return { ok: true, status: 200, json: async () => ({ id: "x" }) };
    },
    async () => "https://app.test/manage/x",
  );
  const f = {
    status: "SCHEDULED",
    fulfillAt: "2099-03-08T12:00:00Z",
    order: { id: "gid://shopify/Order/77", name: "#1001", test: true },
    lineItems: {
      nodes: [
        {
          remainingQuantity: 2,
          lineItem: {
            name: "Tee",
            sellingPlan: {
              name: "Preorder · ships 2099-01-01",
              sellingPlanId: "gid://shopify/SellingPlan/2",
            },
          },
        },
      ],
      pageInfo: {},
    },
  };
  const state = { buyer: { email }, customer: null, sent, queries, d };
  const g = async (q) => {
    queries.push(q);
    if (q.includes("I18nCustomerLanguage")) {
      if (state.customer instanceof Error) throw state.customer;
      return { order: { customer: state.customer } };
    }
    return q.includes("DelayRecipient")
      ? { order: state.buyer }
      : { fulfillmentOrder: f };
  };
  jobs.enqueue(shop, {
    fulfillment_order: {
      id: "gid://shopify/FulfillmentOrder/9",
      fulfill_at: f.fulfillAt,
    },
  });
  state.tick = () => jobs.tick(shop, g);
  return state;
}

test("a delay notice is written in the language of the order", async () => {
  const x = delayFixture(on);
  x.buyer.customerLocale = "de-DE";
  await x.tick();
  assert.equal(x.sent.length, 1);
  const mail = x.sent[0];
  assert.equal(mail.subject, t("de", "mail.delaySubject") + " · #1001");
  assert.ok(
    mail.text.startsWith(t("de", "mail.delay_line", { order: "#1001" })),
  );
  assert.match(mail.text, /8\. März 2099 \(UTC\)/);
  assert.ok(
    mail.text.includes(
      t("de", "mail.item_line", {
        count: 2,
        title: "Tee",
        date: "1. Januar 2099",
      }),
    ),
  );
  // More than 30 days late with a manage link: the refund offer, in German.
  assert.ok(
    mail.text.endsWith(
      cancellationCopy("de", {
        manage: "https://app.test/manage/x",
        late: true,
      }).text,
    ),
  );
  assert.doesNotMatch(mail.text, /delayed|originally|New expected/);
  assert.ok(x.queries.some((q) => /customerLocale/.test(q)));
  assert.ok(!x.queries.some((q) => /I18nCustomerLanguage/.test(q)));
  // Only a keyed tag and the code were kept.
  assert.deepEqual(
    x.d.all("select locale from i18n_notice_language").map((r) => r.locale),
    ["de"],
  );
});

test("a delay notice falls back to the customer's language, then the shop's, then English", async () => {
  let x = delayFixture(on);
  x.customer = { locale: "ja" };
  await x.tick();
  assert.equal(x.sent[0].subject, t("ja", "mail.delaySubject") + " · #1001");

  x = delayFixture(on);
  x.buyer.customerLocale = "el";
  x.customer = Error("ACCESS_DENIED");
  shopSpeaks(x.d, "fr");
  await x.tick();
  assert.equal(x.sent[0].subject, t("fr", "mail.delaySubject") + " · #1001");

  x = delayFixture(on);
  await x.tick();
  assert.equal(x.sent[0].subject, "Updated preorder shipping date for #1001");
  assert.match(x.sent[0].text, /has been delayed/);
});

test("with the flag off a delay notice asks Shopify for no language and is English", async () => {
  const x = delayFixture(off);
  x.buyer.customerLocale = "de-DE";
  shopSpeaks(x.d, "de");
  await x.tick();
  assert.equal(x.sent[0].subject, "Updated preorder shipping date for #1001");
  assert.match(x.sent[0].text, /^Your preorder from .* has been delayed\./);
  assert.ok(!x.queries.some((q) => /customerLocale|I18n/.test(q)));
  assert.equal(x.d.one("select count(*) n from i18n_notice_language").n, 0);
});

// ------------------------------------------------------- the feature mailers

test("reminders, waitlist and launch mails use the language given at signup", () => {
  const d = store();
  // Flag off: three languages, as before.
  assert.equal(mailLocale(off, d, shop, "de-DE"), "en");
  assert.equal(mailLocale(off, d, shop, "fr-CA,de"), "fr");
  // Flag on: any of the 24, then the shop's language.
  assert.equal(mailLocale(on, d, shop, "de-DE"), "de");
  assert.equal(mailLocale(on, d, shop, "el"), "en");
  shopSpeaks(d, "ko");
  assert.equal(mailLocale(on, d, shop, "el"), "ko");
  assert.equal(mailLocale(on, d, shop, undefined), "ko");
  const values = {
    title: "Tee <b>",
    link: "https://l.test/p",
    remove: "https://r.test/x",
  };
  for (const l of wideLocales) {
    for (const kind of ["followup", "any", "launch"]) {
      const mail = triggerMessage(kind, l, values);
      const copy = triggersCopy(l)[kind];
      assert.equal(mail.subject, copy.subject("Tee <b>"), l);
      assert.ok(
        mail.text.startsWith(copy.lead("Tee <b>") + "\nhttps://l.test/p"),
        l,
      );
      assert.ok(
        mail.text.endsWith(triggersCopy(l).remove + " https://r.test/x"),
        l,
      );
      assert.ok(mail.html.includes("Tee &lt;b&gt;"), l);
      assert.ok(!mail.html.includes("<b>"), l);
    }
    const confirm = waitlistConfirmation(l, values);
    assert.equal(confirm.subject, triggersCopy(l).confirm.subject, l);
    assert.ok(confirm.text.includes("https://l.test/p"), l);
    assert.ok(confirm.text.endsWith(triggersCopy(l).confirm.expires), l);
  }
  assert.match(
    triggerMessage("followup", "de", values).subject,
    /^Noch verfügbar: Tee/,
  );
});

test("the order confirmation is written in any of the 24 languages", () => {
  const data = {
    store: "Pine",
    order: "#1001",
    lines: [
      { title: "Tee", count: 1, ships: "2099-01-08" },
      { title: "Cap", count: 2, ships: null },
    ],
    others: true,
    charged: { amount: "10.00", currencyCode: "EUR" },
    outstanding: { amount: "5.00", currencyCode: "EUR" },
    manage: "https://m.test/x",
  };
  for (const l of wideLocales) {
    const copy = orderCopy(l);
    const mail = orderConfirmation(l, data);
    assert.equal(mail.subject, copy.subject + " · #1001", l);
    assert.ok(mail.html.startsWith('<div lang="' + l + '"'), l);
    for (const key of ["items", "pending", "others", "estimate", "cancel"])
      assert.ok(mail.text.includes(copy[key]), l + " " + key);
    assert.ok(mail.text.includes(copy.thanks.replace("{store}", "Pine")), l);
    assert.ok(mail.text.includes(copy.manage + ": https://m.test/x"), l);
    const date = new Intl.DateTimeFormat(l, {
      dateStyle: "long",
      timeZone: "UTC",
    }).format(new Date("2099-01-08T12:00:00Z"));
    assert.ok(mail.text.includes("1 × Tee · " + copy.shipsOn(date)), l);
    assert.doesNotMatch(mail.text, /expected to ship|Charged|Still to pay/, l);
  }
  const german = orderConfirmation("de", data);
  assert.match(
    german.text,
    /1 × Tee · voraussichtlicher Versand am 8\. Januar 2099/,
  );
  assert.match(german.text, /Abgebucht: 10,00\s€/);
});

test("balance reminders are written in the resolved language only when the caller says so", () => {
  const values = {
    name: "#1001",
    amount: "5.00",
    currency: "EUR",
    retryAt: new Date("2099-01-08T12:00:00Z"),
    url: "https://o.test",
    manage: "https://m.test/x",
  };
  // Flag off: the caller passes the raw order language and gets English.
  assert.equal(
    depositNotice("failed", { ...values, locale: "de-DE" }).subject,
    reference["deposit.subject.failed"],
  );
  assert.equal(
    depositNotice("failed", { ...values, locale: "de" }).subject,
    reference["deposit.subject.failed"],
  );
  for (const l of wideLocales)
    for (const kind of ["failed", "final", "method"]) {
      const copy = depositCopy(l);
      const mail = depositNotice(kind, { ...values, locale: l, wide: true });
      assert.equal(mail.subject, copy.subject[kind], l);
      assert.ok(
        mail.text.startsWith(copy.hello + "\n\n" + copy.order("#1001")),
        l,
      );
      assert.ok(mail.text.includes(copy[kind]), l);
      assert.ok(mail.text.includes("\nhttps://o.test\n"), l);
      assert.ok(mail.text.includes(copy.cancel + "\nhttps://m.test/x"), l);
      assert.ok(mail.text.endsWith(copy.help), l);
      assert.doesNotMatch(mail.text, /Remaining balance|payment method/, l);
    }
  const german = depositNotice("failed", {
    ...values,
    locale: "de",
    wide: true,
  });
  assert.match(german.text, /Restbetrag: 5,00\s€\./);
  assert.match(german.text, /am 8\. Januar 2099 erneut/);
  // The reviewed three keep their own wording with the flag on.
  assert.match(
    depositNotice("final", { ...values, locale: "fr", wide: true }).subject,
    /^Action requise/,
  );
});

test("the signup confirmation and the rejoin line follow the language kept with the request", () => {
  const d = store();
  // Kept language: three without the feature active for this database.
  assert.equal(heldLocale(d, "de-DE"), "en");
  assert.equal(heldLocale(d, "fr-CA"), "fr");
  feature.routes(null, { d });
  assert.equal(heldLocale(d, "de-DE"), "de");
  assert.equal(heldLocale(d, "el"), "en");
  assert.equal(heldLocale(d, "es-MX"), "es");
  for (const l of wideLocales) {
    const w = mailWords(on, l);
    // The signup feature's own 24-language table is the one source.
    assert.deepEqual(w, wordsIn(l), l);
    assert.notEqual(w.subject, words.en.subject, l);
    // Flag off: a language recorded earlier is not used.
    assert.equal(mailWords(off, l).subject, words.en.subject, l);
  }
  assert.equal(mailWords(on, "fr").subject, words.fr.subject);
  assert.equal(mailWords(on, undefined).subject, words.en.subject);
});

// ------------------------------------------------- the language of a signup

test("a signup records its language for the built-in messages only with the flag on", () => {
  const v = vault(Buffer.alloc(32, 5));
  const signup = (env, active) => {
    const d = store();
    if (active) feature.routes(null, { d });
    d.run(
      "insert into items(shop,id,title,url,stock) values(?,'11','Tee','https://s.test/p',0)",
      shop,
    );
    const result = notifications(d, v, {
      DATA_KEY: Buffer.alloc(32, 5).toString("base64"),
      ...env,
    }).subscribe(shop, "11", "b@example.test", false, "de-DE");
    assert.equal(result.changes, 1);
    return d.all("select locale from mail_languages").map((r) => r.locale);
  };
  // Email designs off and the flag off: nothing is recorded, as before.
  assert.deepEqual(signup({}, false), []);
  // Email designs on, flag off: three languages, so German is not kept.
  assert.deepEqual(signup({ MAIL_TEMPLATES: "1" }, false), []);
  // Flag on, with or without email designs: the code, and nothing else.
  assert.deepEqual(signup({ FEATURE_I18N: "1" }, true), ["de"]);
  assert.deepEqual(signup({ FEATURE_I18N: "1", MAIL_TEMPLATES: "1" }, true), [
    "de",
  ]);
});
