// Operator-only input for node --input-type=module - in the approved staging
// service's /app. No persisted DB access, no Shopify client and no worker.
// Pass an independently verified SHA-256 of the approved lowercase QA inbox.
// --check never calls a provider. --send-approved-three sends once per key.
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const shop = "themelizard.myshopify.com";
const origin = "https://prestockit-staging.up.railway.app";
const runtime = (name) => import(pathToFileURL(resolve(name)).href);
const hash = (s) => createHash("sha256").update(s).digest("hex");
const batch = "prestockit-report-qa-20261226-v1";
const start = Date.parse("2026-12-26T17:30:00Z");
const deadline = Date.parse("2026-12-27T15:00:00Z");
const check = (ok) => {
  if (!ok) throw Error("QA preflight stopped");
};
function approvedWindow() {
  // Nothing is written to disk. A fixed window shorter than the provider's
  // idempotency lifetime prevents a later replay after the keys expire.
  const now = Date.now();
  check(now >= start && now < deadline);
}
function guard(input, mode, approved) {
  const to = input.QA_INBOX;
  check(
    ["--check", "--send-approved-three"].includes(mode) &&
      input.NODE_ENV === "staging" &&
      input.RAILWAY_SERVICE_NAME === "prestockit" &&
      input.RAILWAY_ENVIRONMENT_NAME === "staging" &&
      (input.SHOPIFY_APP_URL || input.APP_URL) === origin &&
      (!input.APP_URL || input.APP_URL === origin) &&
      input.ACCEPTANCE_MODE === "test" &&
      !input.SIGNUDOC_MODE &&
      (!input.MERCHANT_ACCESS ||
        ["disabled", "closed", "false", "0"].includes(input.MERCHANT_ACCESS)) &&
      !input.localInbox &&
      (!input.LOCAL_QA_INBOX || input.LOCAL_QA_INBOX === "0") &&
      typeof to === "string" &&
      /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+$/.test(to) &&
      !/@resend\.dev$/i.test(to) &&
      hash(to.toLowerCase()) === approved &&
      /^(?:[A-Za-z0-9 .&'-]{1,60} <[a-zA-Z0-9._+-]+@alerts\.prestockit\.com>|[a-zA-Z0-9._+-]+@alerts\.prestockit\.com)$/.test(
        input.MAIL_FROM,
      ) &&
      /^re_[A-Za-z0-9_-]+$/.test(input.RESEND_API_KEY),
  );
  approvedWindow();
}

// All app data, including the rendered template, lives in this one memory DB.
async function prepare() {
  const { database } = await runtime("db.js");
  const { migrateKit, sendMail } = await runtime("feature-kit.js");
  const digest = await runtime("features/digests/index.js");
  const { copy } = await runtime("features/digests/copy.js");
  const { default: templates } = await runtime(
    "features/html-templates/index.js",
  );
  const { applyHtmlTemplate } = await runtime(
    "features/html-templates/render.js",
  );
  const { inert } = await runtime("features/html-templates/sanitize.js");
  const { acceptanceReview } = await runtime("agreement.js");
  check(acceptanceReview(true).bundle.qa === true);
  let db;
  try {
    const d = database(":memory:", [
      (raw) => {
        db = raw;
      },
      migrateKit,
      digest.default.migrate,
      templates.migrate,
    ]);
    const memory = d.all("pragma database_list");
    check(memory.length === 1 && memory[0].file === "");
    d.run("insert into stores(shop) values(?)", shop);
    const empty = () => {
      for (const name of [
        "orders",
        "alerts",
        "plans",
        "digests_settings",
        "digests_runs",
      ])
        check(d.one("select count(*) n from " + name).n === 0);
    };
    empty();
    const messages = [];
    digest.rollup(d, shop, start);
    const note =
      "QA preview only. Empty test data. No recurring summaries have been enabled.";
    for (const kind of ["weekly", "monthly"]) {
      const period = digest.lastPeriod(kind, start);
      const data = digest.facts(d, {}, shop, period, start);
      const totals = await digest.preorders(
        d,
        shop,
        () => check(false),
        period.start,
        period.end,
      );
      check(
        totals.complete &&
          !totals.orders &&
          !totals.units &&
          !data.top.length &&
          !data.waiting,
      );
      const report = digest.compose(shop, kind, "en", period, data, totals);
      // The production footer assumes an opted-in owner. These are manual
      // previews and the QA inbox has no active schedule.
      const footer = copy.en.footer(shop);
      check(report.html.includes(footer) && report.text.includes(footer));
      messages.push({
        key: kind,
        subject: "[QA] " + report.subject,
        text: note + "\n\n" + report.text.replace(footer, note),
        html: report.html
          .replace("<h1", "<p><strong>" + note + "</strong></p><h1")
          .replace(footer, note),
      });
    }

    // Exercise the actual upload, sanitizer, publish and send-time hook in
    // memory. The required links are inert for this demonstration.
    const locale = "fr";
    const act = (action, extra = {}) => {
      const result = templates.actions[action].handler({
        d,
        shop,
        now: start,
        body: { action, kind: "restock", locale, ...extra },
      });
      check(result.ok);
      return result;
    };
    const text =
      "Aperçu de test uniquement. Aucun produit réel, aucun abonnement. Les liens sont désactivés.";
    const subject = "[QA] Aperçu en français · {{product_title}}";
    act("htmlTemplatesPart", {
      index: 0,
      data:
        '<h1 style="color:#13523f" onclick="qaOnly()">Aperçu de test</h1><p>' +
        text +
        "</p>" +
        '<p>{{product_title}}</p><p><a href="{{product_url}}">Produit de démonstration</a></p>' +
        '<p><a href="{{unsubscribe_url}}">Retrait de démonstration</a></p>',
    });
    const saved = act("htmlTemplatesSave", { parts: 1, subject });
    check(saved.removed.length > 0 && !saved.preview.html.includes("onclick"));
    act("htmlTemplatesPublish");
    const title = "Exemple · Taille M";
    const rendered = applyHtmlTemplate(
      d,
      shop,
      { FEATURE_HTML_TEMPLATES: "1" },
      "restock",
      {
        locale,
        title,
        variantLink: "https://example.test/item",
        forget: "https://example.test/remove",
      },
      {},
    );
    check(
      rendered.subject === subject.replace("{{product_title}}", title) &&
        rendered.html.includes('lang="fr"') &&
        rendered.html.includes(title),
    );
    const html = inert(rendered.html).replace(/<\/?a(?: [^>]*)?>/g, "");
    messages.push({
      key: "html-fr",
      subject: rendered.subject,
      text: text + "\n" + title,
      html,
    });
    check(messages.length === 3);
    for (const message of messages) {
      check(
        message.subject.startsWith("[QA] ") && message.text && message.html,
      );
      check(
        !/(?:https?:|href\s*=|src\s*=|<\/?(?:img|a|form|script|iframe)\b|onclick|qaOnly|example\.test|\{\{|@|\/forget\/|\/f\/)/i.test(
          message.subject + message.text + message.html,
        ),
      );
    }
    empty();
    return { messages, d, sendMail, close: () => db.close() };
  } catch {
    db?.close();
    throw Error("QA preparation stopped");
  }
}

export async function verifyReportMail(input, mode, approved, transport) {
  guard(input, mode, approved);
  const { messages, d, sendMail, close } = await prepare();
  const live = mode === "--send-approved-three";
  // Separate QA namespace. The provider keys stay constant even if the
  // application rotates its own data key. No application key is accessed.
  const env = {
    NODE_ENV: "staging",
    DATA_KEY: hash(batch),
    QA_INBOX: input.QA_INBOX,
    MAIL_FROM: input.MAIL_FROM,
    RESEND_API_KEY: input.RESEND_API_KEY,
  };
  const keys = new Set();
  let accepted = 0,
    attempted = 0;
  try {
    for (const message of messages) {
      let checked = false;
      const result = await sendMail(
        d,
        env,
        shop,
        batch,
        { ...message, to: env.QA_INBOX },
        async (url, options) => {
          const payload = JSON.parse(options.body);
          const key = options.headers["Idempotency-Key"];
          check(
            !checked &&
              url === "https://api.resend.com/emails" &&
              options.method === "POST" &&
              options.redirect === "error" &&
              options.headers.Authorization ===
                "Bearer " + env.RESEND_API_KEY &&
              /^feature-[a-f0-9]{64}$/.test(key) &&
              !keys.has(key) &&
              Object.keys(payload).sort().join(",") ===
                "from,html,subject,text,to" &&
              payload.from === env.MAIL_FROM &&
              Array.isArray(payload.to) &&
              payload.to.length === 1 &&
              payload.to[0] === env.QA_INBOX &&
              payload.text === message.text &&
              payload.subject === message.subject &&
              payload.html === message.html,
          );
          keys.add(key);
          checked = true;
          // Exercise the real serializer in a dry run but never fake acceptance.
          if (!live) throw Error("Preflight only");
          approvedWindow();
          attempted++;
          return transport(url, options);
        },
      );
      check(checked);
      if (!live) check(result === "uncertain");
      else if (result === "accepted") accepted++;
      else return { ready: false, attempted, accepted, stopped: true };
    }
    check(keys.size === 3);
    return { ready: true, checked: keys.size, attempted, accepted };
  } finally {
    close();
  }
}

if (process.argv[1] === "-") {
  try {
    check(process.cwd() === "/app" && process.argv.length === 4);
    const result = await verifyReportMail(
      process.env,
      process.argv[2],
      process.argv[3],
      fetch,
    );
    console.log(JSON.stringify(result));
    if (!result.ready) process.exitCode = 1;
  } catch {
    console.error(
      "QA delivery stopped. Verify environment and provider records before any further action.",
    );
    process.exitCode = 1;
  }
}
