import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { nextSendable, parsePhone, priceTable, sendable } from "./phone.js";
import { countSegments, encodingOf, gsmSafe } from "./segments.js";
import {
  confirmText,
  consentText,
  helpText,
  keyword,
  restockText,
} from "./messages.js";
import { findPages, findPageSize, sign, twilio } from "./twilio.js";

test("only full international numbers are accepted and placed in a country", () => {
  assert.deepEqual(parsePhone("+1 (415) 555-0123"), {
    e164: "+14155550123",
    country: "US",
    area: "415",
  });
  assert.equal(parsePhone("+14165550123").country, "CA");
  assert.equal(parsePhone("+33612345678").country, "FR");
  assert.equal(parsePhone("+353861234567").country, "IE");
  // Priced differently from the United States although they share +1.
  assert.equal(parsePhone("+18765550123").country, null);
  assert.equal(parsePhone("+17875550123").country, null);
  assert.equal(parsePhone("+8613812345678").country, null);
  for (const bad of [
    "4155550123",
    "0014155550123",
    "+0123456789",
    "+1415555012",
    "+141555501234",
    "+1115550123",
    "+1415x550123",
    "+",
    "",
    null,
    14155550123,
    "+1234567890123456",
    "+1 415 555 0123 ext 5",
  ])
    assert.equal(parsePhone(bad), null, String(bad));
});

test("the price table is data and can be overridden per country", () => {
  assert.deepEqual(priceTable({}), { US: 25000, CA: 25000 });
  assert.deepEqual(
    priceTable({ SMS_PRICES: '{"GB":0.05,"CA":null,"US":0.03}' }),
    { US: 30000, GB: 50000 },
  );
  // A price without known quiet hours is not offered.
  assert.deepEqual(priceTable({ SMS_PRICES: '{"ZZ":0.05}' }), {
    US: 25000,
    CA: 25000,
  });
  assert.throws(() => priceTable({ SMS_PRICES: "nope" }));
  assert.throws(() => priceTable({ SMS_PRICES: '{"US":-1}' }));
  assert.throws(() => priceTable({ SMS_PRICES: '{"usa":1}' }));
});

test("quiet hours follow the destination country's clocks", () => {
  const utc = (h, m = 0) => Date.UTC(2026, 5, 15, h, m);
  // United States in June: New York is UTC-4, Los Angeles UTC-7.
  assert.equal(sendable("US", "415", utc(15, 59)), false); // 08:59 in LA
  assert.equal(sendable("US", "415", utc(16)), true);
  assert.equal(sendable("US", "415", utc(23, 59)), true); // 19:59 in NY
  assert.equal(sendable("US", "415", utc(24)), false);
  // Hawaii (UTC-10) is judged on its own clock.
  assert.equal(sendable("US", "808", utc(18, 59)), false);
  assert.equal(sendable("US", "808", utc(19)), true);
  // France in June is UTC+2.
  assert.equal(sendable("FR", null, utc(6, 59)), false);
  assert.equal(sendable("FR", null, utc(7)), true);
  assert.equal(sendable("FR", null, utc(18)), false);
  assert.equal(sendable("ZZ", null, utc(12)), false);
  assert.equal(nextSendable("US", "415", utc(3)), utc(16));
  assert.equal(nextSendable("US", "415", utc(17, 1)), utc(17, 15));
  assert.equal(nextSendable("ZZ", null, utc(3)), null);
  // Winter time is handled by the zone data, not by an offset table.
  assert.equal(sendable("FR", null, Date.UTC(2026, 0, 15, 7, 30)), false);
  assert.equal(sendable("FR", null, Date.UTC(2026, 0, 15, 8)), true);
});

test("segments are counted the way carriers bill them", () => {
  assert.equal(countSegments("a".repeat(160)), 1);
  assert.equal(countSegments("a".repeat(161)), 2);
  assert.equal(countSegments("a".repeat(306)), 2);
  assert.equal(countSegments("a".repeat(307)), 3);
  // Extension characters take two septets.
  assert.equal(countSegments("€".repeat(80)), 1);
  assert.equal(countSegments("€".repeat(81)), 2);
  // One character outside the 7-bit alphabet makes the text UCS-2.
  assert.equal(countSegments("ê" + "a".repeat(69)), 1);
  assert.equal(countSegments("ê" + "a".repeat(70)), 2);
  assert.equal(countSegments("😀".repeat(35)), 1);
  assert.equal(countSegments("😀".repeat(36)), 2);
  // A part never ends inside a character. 152 letters and a two-septet
  // euro sign leave one septet unused in the first part, so 306 septets
  // need three parts, and an emoji is never cut in half at 67 units.
  assert.equal(countSegments("a".repeat(152) + "€" + "a".repeat(152)), 3);
  assert.equal(countSegments("a".repeat(153) + "€".repeat(76)), 2);
  assert.equal(countSegments("é" + "😀".repeat(66)), 2);
  assert.equal(countSegments("ê" + "a".repeat(65) + "😀" + "a".repeat(66)), 3);
  assert.equal(countSegments("ê" + "a".repeat(64) + "😀" + "a".repeat(67)), 2);
  assert.equal(countSegments(""), 1);
  assert.equal(encodingOf("Été à Noël? No: ñ €"), "UCS-2");
  assert.equal(encodingOf(gsmSafe("Été à Noël? ñ €")), "GSM-7");
  assert.equal(
    gsmSafe("L’été à “Noël” – ça… ñ ¿sí?"),
    'L\'été à "Noel" - ca... ñ ¿si?',
  );
  assert.equal(gsmSafe("日本語"), "日本語");
});

test("every text fits one segment for ordinary names in all three languages", () => {
  const link = "https://shop.example.com/apps/stock-options/f/sms/l/Ab3xK9pQ";
  for (const locale of ["en", "fr-CA", "es-MX", "de"]) {
    const body = restockText(locale, {
      brand: "Demo Store",
      title: "Blue mug",
      link,
    });
    assert.equal(countSegments(body), 1, body);
    assert.match(body, /STOP/);
    assert.ok(body.includes(link));
    const confirmation = confirmText(locale, {
      brand: "Demo Store",
      name: "#1001",
      eta: "2026-09-01",
    });
    assert.equal(countSegments(confirmation), 1, confirmation);
    assert.match(confirmation, /STOP/);
    assert.match(confirmation, /2026/);
    assert.match(helpText(locale, "help@example.com"), /STOP/);
  }
  // A long or hostile title cannot grow the text without bound.
  const long = restockText("en", {
    brand: "B".repeat(200),
    title: "T\n".repeat(300),
    link,
  });
  assert.ok(long.length < 200);
  assert.ok(!long.includes("\n"));
  assert.match(
    confirmText("en", { brand: "A", name: "#1", eta: "soon" }),
    /^A: your preorder #1 is confirmed\. Reply STOP/,
  );
  assert.deepEqual(Object.keys(consentText).sort(), ["en", "es", "fr"]);
});

test("opt-out keywords are recognised in the three languages", () => {
  for (const word of [
    "STOP",
    " stop ",
    "Stop.",
    "UNSUBSCRIBE",
    "arrêt",
    "Arreter",
    "BAJA",
    "cancelar",
    "END",
    "quit",
  ])
    assert.equal(keyword(word), "stop", word);
  for (const word of ["START", "unstop", "Yes"])
    assert.equal(keyword(word), "start");
  for (const word of ["HELP", "info", "Aide", "AYUDA"])
    assert.equal(keyword(word), "help");
  for (const word of ["stop it please", "thanks", "", undefined])
    assert.equal(keyword(word), null);
});

test("Twilio signatures follow the documented algorithm", () => {
  const env = {
    TWILIO_ACCOUNT_SID: "AC" + "1".repeat(32),
    TWILIO_AUTH_TOKEN: "12345",
    TWILIO_MESSAGING_SERVICE_SID: "MG" + "2".repeat(32),
  };
  // A short token is treated as not configured, so nothing validates.
  assert.equal(twilio(env).configured, false);
  env.TWILIO_AUTH_TOKEN = "0123456789abcdef0123456789abcdef";
  const api = twilio(env);
  assert.equal(api.configured, true);
  const url = "https://mycompany.com/myapp.php?foo=1&bar=2";
  const params = {
    CallSid: "CA1234567890ABCDE",
    Caller: "+12349013030",
    Digits: "1234",
    From: "+12349013030",
    To: "+18005551212",
  };
  // Twilio's documented construction: the URL, then each key and value in
  // key order, HMAC-SHA1 with the auth token, base64.
  const expected = createHmac("sha1", env.TWILIO_AUTH_TOKEN)
    .update(
      url +
        "CallSidCA1234567890ABCDECaller+12349013030Digits1234From+12349013030To+18005551212",
    )
    .digest("base64");
  assert.equal(sign(env.TWILIO_AUTH_TOKEN, url, params), expected);
  assert.equal(api.valid(url, params, expected), true);
  assert.equal(api.valid(url + "x", params, expected), false);
  assert.equal(api.valid(url, { ...params, Digits: "1235" }, expected), false);
  assert.equal(api.valid(url, { ...params, Extra: "1" }, expected), false);
  assert.equal(api.valid(url, params, ""), false);
  assert.equal(api.valid(url, params, undefined), false);
  assert.equal(
    api.valid(url, { ...params, Digits: ["1234"] }, expected),
    false,
  );
});

test("the provider client classifies answers without guessing", async () => {
  const env = {
    TWILIO_ACCOUNT_SID: "AC" + "1".repeat(32),
    TWILIO_AUTH_TOKEN: "0123456789abcdef0123456789abcdef",
    TWILIO_MESSAGING_SERVICE_SID: "MG" + "2".repeat(32),
  };
  const sid = "SM" + "3".repeat(32);
  const answer = (response) => twilio(env, async () => response());
  const send = (response) =>
    answer(response).send({
      to: "+14155550123",
      body: "hi",
      callback: "https://x.test/c",
    });
  assert.deepEqual(
    await send(() =>
      Response.json({ sid, num_segments: "2" }, { status: 201 }),
    ),
    { sid, segments: 2 },
  );
  assert.deepEqual(await send(() => Response.json({}, { status: 201 })), {
    uncertain: true,
  });
  assert.deepEqual(await send(() => Response.json({}, { status: 429 })), {
    throttled: true,
  });
  assert.deepEqual(await send(() => Response.json({}, { status: 401 })), {
    refused: "auth",
  });
  // A 403 without a message-level code is about our credentials. With
  // one it is about this destination, and the account is not at fault.
  assert.deepEqual(
    await send(() => Response.json({ code: 20403 }, { status: 403 })),
    { refused: "auth" },
  );
  assert.deepEqual(
    await send(() => Response.json({ code: 21408 }, { status: 403 })),
    { refused: "unreachable" },
  );
  assert.deepEqual(
    await send(() => Response.json({ code: 20429 }, { status: 400 })),
    { throttled: true },
  );
  assert.deepEqual(
    await send(() => Response.json({ code: 21610 }, { status: 400 })),
    { refused: "opted_out" },
  );
  assert.deepEqual(
    await send(() => Response.json({ code: 21211 }, { status: 400 })),
    { refused: "invalid_number" },
  );
  assert.deepEqual(
    await send(() => Response.json({ code: 1 }, { status: 400 })),
    { refused: "rejected" },
  );
  assert.deepEqual(await send(() => new Response("oops", { status: 503 })), {
    uncertain: true,
  });
  assert.deepEqual(
    await send(() => {
      throw Error("reset");
    }),
    { uncertain: true },
  );
  const find = (response, since = Date.UTC(2026, 5, 15, 12)) =>
    answer(response).find({ to: "+14155550123", body: "hi", since });
  const listed = (rest) => () =>
    Response.json({
      messages: [
        {
          sid,
          body: "hi",
          date_created: "Mon, 15 Jun 2026 12:00:05 +0000",
          ...rest,
        },
      ],
    });
  assert.deepEqual(await find(listed({})), { sid, segments: null });
  // An older identical text is not this one.
  assert.deepEqual(
    await find(listed({ date_created: "Mon, 15 Jun 2026 11:00:00 +0000" })),
    { absent: true },
  );
  assert.deepEqual(await find(listed({ body: "other" })), { absent: true });
  // A redacted body cannot be compared, so absence is not proven.
  assert.deepEqual(await find(listed({ body: "" })), { unknown: true });
  assert.deepEqual(
    await find(
      listed({ body: null, date_created: "Mon, 15 Jun 2026 09:00:00 +0000" }),
    ),
    { absent: true },
  );
  assert.deepEqual(
    await find(() => Response.json({ messages: [], next_page_uri: "/more" })),
    { unknown: true },
  );
  assert.deepEqual(await find(() => Response.json({}, { status: 500 })), {
    unknown: true,
  });
  assert.deepEqual(
    await find(() => {
      throw Error("reset");
    }),
    { unknown: true },
  );
  // The list read: by recipient only, with no filter the provider does
  // not know, following its own next pages and nothing else.
  const list = `/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`;
  const walk = async (pages) => {
    const urls = [];
    const result = await twilio(env, async (url, options) => {
      assert.equal(options.method, "GET");
      urls.push(url);
      return Response.json(pages[urls.length - 1]);
    }).find({
      to: "+14155550123",
      body: "hi",
      since: Date.UTC(2026, 5, 15, 12),
    });
    return { urls, result };
  };
  const hit = {
    sid,
    body: "hi",
    date_created: "Mon, 15 Jun 2026 12:00:05 +0000",
    num_segments: "0",
  };
  let walked = await walk([
    { messages: [], next_page_uri: list + "?To=x&Page=1&PageToken=a" },
    { messages: [hit], next_page_uri: list + "?To=x&Page=2&PageToken=b" },
  ]);
  assert.deepEqual(walked.result, { sid, segments: null });
  assert.deepEqual(walked.urls, [
    "https://api.twilio.com" + list + "?To=%2B14155550123&PageSize=200",
    "https://api.twilio.com" + list + "?To=x&Page=1&PageToken=a",
  ]);
  assert.equal(findPageSize, 200);
  walked = await walk([
    { messages: [], next_page_uri: list + "?Page=1" },
    { messages: [], next_page_uri: null },
  ]);
  assert.deepEqual(walked.result, { absent: true });
  // A redacted recent text on an earlier page still blocks "absent".
  walked = await walk([
    {
      messages: [{ ...hit, body: "" }],
      next_page_uri: list + "?Page=1",
    },
    { messages: [] },
  ]);
  assert.deepEqual(walked.result, { unknown: true });
  // A longer history than is read proves nothing.
  walked = await walk(
    Array.from({ length: findPages + 1 }, (_, n) => ({
      messages: [],
      next_page_uri: list + "?Page=" + (n + 1),
    })),
  );
  assert.deepEqual(walked.result, { unknown: true });
  assert.equal(walked.urls.length, findPages);
  // Another host, account or resource is never followed.
  for (const next of [
    "https://evil.test" + list + "?Page=1",
    "//evil.test" + list + "?Page=1",
    "@evil.test/",
    list.replace(env.TWILIO_ACCOUNT_SID, "AC" + "9".repeat(32)) + "?Page=1",
    list.replace("Messages.json", "Calls.json") + "?Page=1",
    7,
  ]) {
    walked = await walk([{ messages: [], next_page_uri: next }, {}]);
    assert.deepEqual(walked.result, { unknown: true });
    assert.equal(walked.urls.length, 1);
  }
  // One message: the status and the count the carrier billed.
  const fetching = async (response, id = sid) => {
    const urls = [];
    const result = await twilio(env, async (url, options) => {
      assert.equal(options.method, "GET");
      assert.match(options.headers.Authorization, /^Basic /);
      urls.push(url);
      return response();
    }).fetch(id);
    return { urls, result };
  };
  let fetched = await fetching(() =>
    Response.json({ sid, status: "Delivered", num_segments: "3" }),
  );
  assert.deepEqual(fetched.result, { status: "delivered", segments: 3 });
  assert.deepEqual(fetched.urls, [
    `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages/${sid}.json`,
  ]);
  fetched = await fetching(() =>
    Response.json({ sid, status: "queued", num_segments: "0" }),
  );
  assert.deepEqual(fetched.result, { status: "queued", segments: null });
  for (const response of [
    () => Response.json({}, { status: 404 }),
    () => Response.json({ sid: "SM" + "4".repeat(32), status: "sent" }),
    () => new Response("oops"),
    () => {
      throw Error("reset");
    },
  ])
    assert.deepEqual((await fetching(response)).result, { unknown: true });
  fetched = await fetching(() => Response.json({}), "../Calls");
  assert.deepEqual(fetched, { urls: [], result: { unknown: true } });
  // The request itself: form-encoded, authenticated, to the account's URL.
  let seen;
  await twilio(env, async (url, options) => {
    seen = { url, options };
    return Response.json({ sid }, { status: 201 });
  }).send({
    to: "+14155550123",
    body: "hi & bye",
    callback: "https://x.test/c",
  });
  assert.equal(
    seen.url,
    `https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`,
  );
  assert.equal(seen.options.method, "POST");
  assert.equal(
    seen.options.headers.Authorization,
    "Basic " +
      Buffer.from(
        env.TWILIO_ACCOUNT_SID + ":" + env.TWILIO_AUTH_TOKEN,
      ).toString("base64"),
  );
  assert.deepEqual(Object.fromEntries(new URLSearchParams(seen.options.body)), {
    To: "+14155550123",
    MessagingServiceSid: env.TWILIO_MESSAGING_SERVICE_SID,
    Body: "hi & bye",
    StatusCallback: "https://x.test/c",
  });
});
