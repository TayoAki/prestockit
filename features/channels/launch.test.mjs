// A timed launch that the launch-time channel re-check held (launches.js):
// the merchant is told once by email and sees it in the panel.
// The hold itself is tested in ../../launches.test.mjs ("row 9").
import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { database } from "../../db.js";
import { migrateKit, sendMail } from "../../feature-kit.js";
import channels from "./index.js";
import {
  heldLaunches,
  holdMessage,
  localeQuery,
  notifyHeld,
  shopQuery,
} from "./launch.js";
import { languages, strings } from "./strings.js";

const shop = "demo.myshopify.com";
const inbox = "qa@example.test";
const starts = Date.parse("2027-03-14T07:00:00Z");

function fixture(t, { mail = true } = {}) {
  t.mock.method(console, "error", () => {});
  const d = database(":memory:", [migrateKit, channels.migrate]);
  d.run("insert into stores(shop,dirty) values(?,0)", shop);
  d.run("insert into stores(shop,dirty) values('other.myshopify.com',0)");
  d.run(
    "insert into items(shop,id,title,url,stock,policy) values(?,'10','Rain <b>coat</b>','https://x.test/p',0,'CONTINUE')",
    shop,
  );
  const env = {
    DATA_KEY: "x".repeat(32),
    NODE_ENV: "staging",
    ...(mail
      ? { RESEND_API_KEY: "fixture", MAIL_FROM: "a@b.test", QA_INBOX: inbox }
      : {}),
  };
  const state = {
    contact: inbox,
    locale: "en",
    status: 200,
    sent: [],
    reads: 0,
    down: false,
  };
  const deliver = async (url, options) => {
    assert.equal(url, "https://api.resend.com/emails");
    state.sent.push(JSON.parse(options.body));
    return state.status === 200
      ? Response.json({ id: "mail-" + state.sent.length })
      : new Response("{}", { status: state.status });
  };
  const ctx = {
    d,
    shop,
    env,
    now: Date.now(),
    g: async (query) => {
      if (state.down) throw Error("unreachable");
      if (query === shopQuery) {
        state.reads++;
        return { shop: { name: "Demo", contactEmail: state.contact } };
      }
      if (query === localeQuery) {
        if (state.locale === null) throw Error("ACCESS_DENIED");
        return {
          shopLocales: [
            { locale: "de", primary: false },
            { locale: state.locale, primary: true },
          ],
        };
      }
      throw Error("Unexpected request");
    },
    mail: {
      send: (to, message) => sendMail(d, env, to, "channels", message, deliver),
    },
  };
  // The launch worker's own marking of a held launch.
  const hold = (values = {}) => {
    const row = {
      shop,
      id: "10",
      run: randomUUID(),
      revision: 1,
      state: "held",
      reason: "channels_attention",
      notice: "pending",
      starts,
      ...values,
    };
    d.run("pragma foreign_keys=off");
    d.run(
      `insert into launches(shop,id,run,revision,starts,zone,eta,confirmed,authorization,actor,state,reason,notice)
       values(?,?,?,?,?,'Europe/Paris','2027-04-15',0,'a','b',?,?,?)`,
      row.shop,
      row.id,
      row.run,
      row.revision,
      row.starts,
      row.state,
      row.reason,
      row.notice,
    );
    d.run("pragma foreign_keys=on");
    return row.run;
  };
  const notice = (run) =>
    d.one("select notice from launches where run=?", run).notice;
  return { d, ctx, env, state, hold, notice };
}

test("a held launch is mailed to the shop's contact address exactly once", async (t) => {
  const f = fixture(t);
  // Nothing held: Shopify is not asked for anything.
  assert.equal(await notifyHeld(f.ctx), true);
  assert.equal(f.state.reads, 0);
  const run = f.hold();
  // Launches in other states, of another shop, or already told are left alone.
  f.hold({ revision: 2, state: "skipped", notice: null });
  f.hold({ revision: 3, notice: "sent" });
  f.hold({ shop: "other.myshopify.com" });
  assert.equal(await notifyHeld(f.ctx), true);
  assert.equal(f.state.sent.length, 1);
  const [mail] = f.state.sent;
  assert.deepEqual(mail.to, [inbox]);
  assert.match(
    mail.subject,
    /^Scheduled preorder start held: Rain <b>coat<\/b>$/,
  );
  assert.match(mail.text, /did not run\. Nothing was published/);
  assert.match(mail.text, /found a warning you have not confirmed/);
  assert.match(mail.text, /March 14, 2027 at 8:00 AM \(Europe\/Paris\)/);
  assert.match(mail.text, /schedule the start again/);
  // Plain text only: a product title can never become markup.
  assert.equal(mail.html, undefined);
  assert.equal(f.notice(run), "sent");
  await notifyHeld(f.ctx);
  // Even if the row were marked pending again, the same run never mails twice.
  f.d.run("update launches set notice='pending' where run=?", run);
  await notifyHeld(f.ctx);
  assert.equal(f.state.sent.length, 1);
  assert.equal(f.notice(run), "sent");
  assert.equal(
    f.d.one("select notice from launches where shop='other.myshopify.com'")
      .notice,
    "pending",
  );
});

test("the notice says why, in the merchant's language, and falls back to English", async (t) => {
  const f = fixture(t);
  f.state.locale = "fr-CA";
  f.hold({ reason: "channels_unavailable" });
  await notifyHeld(f.ctx);
  assert.match(
    f.state.sent[0].subject,
    /^Lancement de précommande programmé suspendu/,
  );
  assert.match(f.state.sent[0].text, /n'a pas pu terminer la vérification/);
  assert.match(f.state.sent[0].text, /14 mars 2027/);
  // read_locales is optional.
  f.state.locale = null;
  f.hold({ revision: 2 });
  await notifyHeld(f.ctx);
  assert.match(f.state.sent[1].subject, /^Scheduled preorder start held/);
  for (const code of languages)
    for (const reason of ["channels_attention", "channels_unavailable"]) {
      const message = holdMessage(code, {
        id: "10",
        title: null,
        zone: "UTC",
        starts,
        reason,
      });
      assert.doesNotMatch(message.subject + message.text, /\{\w+\}/);
      assert.match(message.subject, /#10$/);
      if (code !== "en")
        assert.notEqual(
          message.text,
          holdMessage("en", { id: "10", zone: "UTC", starts, reason }).text,
        );
    }
  assert.notEqual(
    strings.en.launchHold.attention,
    strings.en.launchHold.unavailable,
  );
});

test("a notice that cannot be sent yet stays pending, and one that never can is dropped", async (t) => {
  const f = fixture(t);
  const run = f.hold();
  // Shopify unreachable: postponed, the worker pass is not failed.
  f.state.down = true;
  assert.equal(await notifyHeld(f.ctx), false);
  assert.equal(f.notice(run), "pending");
  f.state.down = false;
  // A throttled provider: the same message is retried.
  f.state.status = 429;
  await notifyHeld(f.ctx);
  assert.equal(f.notice(run), "pending");
  f.state.status = 200;
  await notifyHeld(f.ctx);
  assert.equal(f.notice(run), "sent");
  assert.deepEqual(f.state.sent[0], f.state.sent[1]);
  // No usable contact address: the dashboard is the only notice.
  f.state.contact = null;
  const second = f.hold({ revision: 2 });
  await notifyHeld(f.ctx);
  assert.equal(f.notice(second), "skipped");
  // Outside production only the QA inbox receives mail.
  f.state.contact = "owner@elsewhere.test";
  const third = f.hold({ revision: 3 });
  await notifyHeld(f.ctx);
  assert.equal(f.notice(third), "skipped");
  assert.equal(f.state.sent.length, 2);
  // Mail not configured at all.
  const bare = fixture(t, { mail: false });
  const fourth = bare.hold();
  await notifyHeld(bare.ctx);
  assert.equal(bare.notice(fourth), "skipped");
  assert.equal(bare.state.sent.length, 0);
});

test("the dashboard lists held launches of this shop for editors only", async (t) => {
  const f = fixture(t);
  const run = f.hold({ notice: "sent" });
  f.hold({ revision: 2, state: "published", reason: null, notice: null });
  f.hold({ revision: 3, starts: Date.now() - 31 * 86400000 });
  f.hold({ shop: "other.myshopify.com" });
  assert.deepEqual(
    heldLaunches(f.d, shop).map((row) => ({ ...row })),
    [
      {
        id: "10",
        run,
        starts,
        zone: "Europe/Paris",
        reason: "channels_attention",
        title: "Rain <b>coat</b>",
      },
    ],
  );
  const load = (canEdit) =>
    channels.load({ ...f.ctx, staff: { canEdit } }).held;
  assert.equal(load(true).length, 1);
  assert.deepEqual(load(false), []);
  // A database without the launches table has nothing held.
  assert.deepEqual(heldLaunches({ all: () => assert.fail() && [] }, shop), []);
});

test("the panel shows a held launch as text, in the merchant's language", (t) => {
  const html = readFileSync(new URL("./panel.html", import.meta.url), "utf8");
  for (const lang of ["en", "es"]) {
    const w = new JSDOM(
      `<!doctype html><html lang="${lang}"><body><div id="wrap"></div>${html}</body></html>`,
      { runScripts: "dangerously" },
    ).window;
    t.after(() => w.close());
    const draw = (held) =>
      w.psFeatures.channels(
        w.document.getElementById("wrap"),
        {
          canEdit: true,
          text: strings,
          offers: [],
          checks: [],
          drafts: [],
          held,
        },
        { items: [] },
        async () => ({}),
        async () => {},
      );
    draw(undefined);
    assert.equal(w.document.querySelectorAll(".channelsHeld").length, 0);
    draw([
      {
        id: "10",
        run: "r",
        starts,
        zone: "Europe/Paris",
        reason: "channels_attention",
        title: "Rain <b>coat</b> {time}",
      },
    ]);
    const [note] = w.document.querySelectorAll(".channelsHeld");
    assert.equal(note.getAttribute("role"), "alert");
    assert.equal(note.querySelector("b"), null);
    assert.match(note.textContent, /Rain <b>coat<\/b> \{time\}/);
    assert.match(note.textContent, /\(Europe\/Paris\)/);
    assert.match(
      note.textContent,
      lang === "en" ? /was held and nothing was published/ : /se ha retenido/,
    );
    assert.doesNotMatch(
      note.textContent.replace("Rain <b>coat</b> {time}", ""),
      /\{\w+\}/,
    );
  }
});

test("the feature's worker step sends the notice, and only with its flag on", async (t) => {
  const f = fixture(t);
  const run = f.hold();
  assert.equal(channels.flag, "FEATURE_CHANNELS");
  // The registry calls tick only while the flag is on (features/README.md).
  await channels.tick(f.ctx);
  assert.equal(f.state.sent.length, 1);
  assert.equal(f.notice(run), "sent");
});
