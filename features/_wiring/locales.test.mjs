// i18n: several features ship buyer-facing text in English, French and
// Spanish only. A buyer in any of the 24 storefront languages, or with a
// language tag nobody expected, gets a sensible language, never an error.
import test from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { locales } from "../i18n/t.js";
import { cancellationCopy } from "../../mail.js";
import { manageLink } from "../cancellation/link.js";
import * as cancellationPage from "../cancellation/page.js";
import * as orderMail from "../order-mail/copy.js";
import * as deposits from "../deposits/strings.js";
import * as signup from "../signup/core.js";
import * as sms from "../sms/messages.js";
import * as channels from "../channels/strings.js";
import * as triggers from "../alert-triggers/text.js";
import { buyer, order, shop, wired } from "./fixture.mjs";

assert.equal(locales.length, 24);
const odd = [
  undefined,
  null,
  "",
  "xx",
  "EN_us",
  "pt-br",
  "zh-Hant-TW",
  "fr-CA",
  "es-419",
  "DE",
  42,
  {},
  "x".repeat(300),
];
const every = [...locales, ...odd];
// The language a three-language table should use for a tag.
const expected = (tag) =>
  typeof tag === "string" && /^fr([-_]|$)/i.test(tag)
    ? "fr"
    : typeof tag === "string" && /^es([-_]|$)/i.test(tag)
      ? "es"
      : "en";

test("every three-language table resolves each of the 24 languages to itself, a relative or English", () => {
  for (const tag of every) {
    const want = expected(tag);
    const label = "language " + String(tag).slice(0, 12);
    assert.equal(orderMail.localeOf(tag), want, label);
    assert.equal(deposits.language(tag), want, label);
    assert.equal(signup.localeOf(tag), want, label);
    assert.equal(sms.language(tag), want, label);
    assert.equal(channels.language(tag), want, label);
    assert.equal(
      triggers.pickLocale(tag),
      typeof tag === "string" && tag.length <= 200 ? want : "en",
      label,
    );
  }
});

test("every buyer message renders for every language tag", () => {
  const text = (value) => {
    assert.equal(typeof value, "string");
    assert.ok(value.trim().length > 10);
    assert.doesNotMatch(value, /undefined|\[object/);
  };
  for (const tag of every) {
    const mail = orderMail.confirmation(orderMail.localeOf(tag), {
      store: "Demo Store",
      order: "#1001",
      lines: [{ title: "Lamp", count: 1, ships: "2027-03-01" }],
      others: false,
      charged: { amount: "40.00", currencyCode: "EUR" },
      outstanding: null,
      manage: "https://test.invalid/f/cancellation/m/x",
    });
    text(mail.subject);
    text(mail.text);
    for (const kind of ["failed", "final", "method"])
      text(
        deposits.notice(kind, {
          locale: tag,
          name: "#1001",
          amount: "80.00",
          currency: "EUR",
          retryAt: Date.now(),
          url: "https://test.invalid/status",
        }).text,
      );
    text(
      sms.restockText(tag, {
        brand: "Demo",
        title: "Lamp",
        link: "https://t.co/x",
      }),
    );
    text(
      sms.confirmText(tag, { brand: "Demo", name: "#1001", eta: "2027-03-01" }),
    );
    text(sms.helpText(tag, "help@demo.example"));
    text(
      cancellationCopy(tag, { manage: "https://x.test/m", late: true }).text,
    );
    text(cancellationPage.render({ lang: tag, kind: "invalid" }));
    for (const kind of ["followup", "launch"])
      text(
        triggers.message(kind, tag, {
          title: "Lamp",
          link: "https://x.test/p",
          remove: "https://x.test/r",
        }).text,
      );
    text(triggers.page(tag, false));
    text(
      signup.words[signup.localeOf(tag)].confirmSubject ??
        "confirm your request",
    );
  }
});

test("the routes a buyer reaches accept every language", async (t) => {
  const f = wired(
    t,
    ["cancellation", "signup"],
    [
      order(5001, [
        { n: 1, title: "Lamp · Brass", price: "40.00", quantity: 1, plan: 501 },
      ]),
    ],
  );
  f.d.run(
    `insert into items(shop,id,title,url,stock,policy,planonly,variant_count,has_group)
     values(?,'101','Mug',?,0,'DENY',0,1,0)`,
    shop,
    "https://" + shop + "/products/mug",
  );
  const path = new URL(manageLink({ d: f.d, env: f.env }, shop, "5001"))
    .pathname;
  for (const tag of locales) {
    // The cancellation portal: the browser's language, then ?lang=.
    const page = await request(f.app)
      .get(path)
      .set("Accept-Language", tag)
      .expect(200);
    assert.equal(page.headers["content-language"], expected(tag));
    assert.match(page.text, /Lamp · Brass/);
    // An explicit choice (within the link's own rate limit: a sample).
    if (["de", "fr", "ja", "pt-BR", "zh-TW"].includes(tag))
      await request(f.app)
        .get(path + "?lang=" + encodeURIComponent(tag))
        .expect(200);
    // The signup routes, built in and from the signup feature.
    await f
      .proxy("subscribe", { id: "101", email: buyer, version: 2, locale: tag })
      .expect(202);
    await f
      .proxy("f/signup/subscribe", {
        id: "101",
        email: buyer,
        version: 2,
        locale: tag,
      })
      .expect(202);
    const config = await f
      .proxy("f/signup/config", { locale: tag })
      .expect(200);
    assert.equal(typeof config.body, "object");
  }
  // One request by one buyer, however many languages asked. With the
  // signup feature's default it waits for the confirmation link.
  assert.equal(
    f.d.all("select * from alerts").length +
      f.d.all("select distinct recipient from signup_pending").length,
    1,
  );
});
