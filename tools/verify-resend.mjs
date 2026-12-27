// Operator only. Pipe this file to node --input-type=module - in /app on the
// explicitly approved Railway service. This file is excluded from the image.
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const shop = "themelizard.myshopify.com";
const origin = "https://prestockit-staging.up.railway.app";
const variants = ["69023331516452", "69023331549220"];
const bounce = "bounced@resend.dev";
const deliveryJob = "test-resend-isolation-v1-delivery";
const bounceJob = "test-resend-isolation-v1-bounce";
const modes = ["--check", "--send-approved-pair", "--withdraw"];
const runtime = (name) => import(pathToFileURL(resolve(name)).href);
function ensure(ok) {
  if (!ok) throw Error("Verification stopped");
}

function guard(env, mode, approved) {
  ensure(
    modes.includes(mode) &&
      env.NODE_ENV === "staging" &&
      env.RAILWAY_SERVICE_NAME === "prestockit" &&
      env.RAILWAY_ENVIRONMENT_NAME === "staging" &&
      env.SHOPIFY_API_KEY === "qa-client-placeholder" &&
      (env.SHOPIFY_APP_URL || env.APP_URL) === origin &&
      env.DB_PATH === "/data/app.db" &&
      env.LOCAL_QA_INBOX !== "1" &&
      env.QA_INBOX &&
      env.QA_INBOX.trim() === env.QA_INBOX &&
      env.QA_INBOX.toLowerCase() !== bounce &&
      createHash("sha256").update(env.QA_INBOX.toLowerCase()).digest("hex") ===
        approved,
  );
}

export async function verifyResend(d, input, mode, approved, transport) {
  guard(input, mode, approved);
  const env = { ...input, APP_URL: origin, MAIL_TEMPLATES: "0" };
  const { mailWebhookReady, waitlistEnabled } = await runtime("mail.js");
  const { notifications, recipientDigest } = await runtime("alerts.js");
  const { privateAlertLink } = await runtime("alert-link.js");
  const { database, vault } = await runtime("db.js");
  const ready = !!env.RESEND_API_KEY && mailWebhookReady(env);
  const recipient = recipientDigest(env.DATA_KEY, shop, env.QA_INBOX);
  const eligible = (id) => {
    const item = d.one(
      "select id,url from items where shop=? and id=? and url is not null and stock<=0 and planonly=0 and plan is null",
      shop,
      id,
    );
    if (!item || !URL.canParse(item.url)) return;
    const destination = new URL(item.url);
    if (
      destination.origin === "https://" + shop &&
      destination.pathname.startsWith("/products/") &&
      !destination.username &&
      !destination.password
    )
      return item;
  };
  const held = (variant) =>
    d.one(
      `select 1 from alerts a left join mail_jobs j on a.shop=j.shop and a.code=j.alert_code
    where a.shop=? and a.recipient in (?,?) and ((a.id=? and a.recipient=?) or
    (a.sent>? and j.state in ('bounced','suppressed','complained'))) limit 1`,
      shop,
      recipient,
      recipientDigest(env.DATA_KEY, shop, bounce),
      variant,
      recipient,
      Date.now() - 30 * 86400000,
    );
  const linked = d.one(
    "select a.id from mail_jobs j join alerts a on a.shop=j.shop and a.code=j.alert_code where j.shop=? and j.job=? and j.kind='test' and a.recipient=?",
    shop,
    deliveryJob,
    recipient,
  );
  const variant =
    linked?.id ??
    variants.find(
      (id) => eligible(id) && waitlistEnabled(d, shop, id) && !held(id),
    );
  const lookup = (job) =>
    d.one(
      `select state, started, alert_code, provider_tag is not null submitted,
    (select count(*) from mail_events e where e.shop=j.shop and e.job=j.job) events,
    (select max(observed) from mail_events e where e.shop=j.shop and e.job=j.job and e.outcome=j.state) verified
    from mail_jobs j where shop=? and job=? and kind='test'`,
      shop,
      job,
    );
  const summary = (job) => {
    const row = lookup(job);
    return row
      ? {
          state: row.state,
          submitted: !!row.submitted,
          events: row.events,
          verifiedAt: row.verified,
        }
      : null;
  };
  const report = () => {
    const delivery = summary(deliveryJob),
      rejection = summary(bounceJob);
    return {
      ready,
      eligibleVariant:
        variants.includes(variant) && !linked
          ? variant === variants[0]
            ? "Cedar"
            : "Pine"
          : null,
      delivery,
      rejection,
      pairVerified: !!(
        delivery?.submitted &&
        rejection?.submitted &&
        delivery.state === "delivered" &&
        rejection.state === "bounced" &&
        delivery.verifiedAt &&
        rejection.verifiedAt
      ),
    };
  };
  if (mode === "--check") return report();
  if (mode === "--withdraw") {
    const prior = report();
    ensure(prior.pairVerified && variants.includes(variant));
    const code = lookup(deliveryJob).alert_code;
    const current = () =>
      d.one(
        "select 1 from alerts where shop=? and id=? and recipient=? and code=? and email='' and sent is not null",
        shop,
        variant,
        recipient,
        code,
      );
    ensure(current() && /^[0-9]{1,5}$/.test(env.PORT));
    // Use loopback to avoid placing a private signed path in proxy logs.
    const path = new URL(privateAlertLink(env, shop, code)).pathname;
    const remove = async (method) => {
      const response = await transport("http://127.0.0.1:" + env.PORT + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(8000),
      });
      ensure(
        response.status === 200 &&
          response.headers.get("cache-control")?.includes("no-store"),
      );
      return response.text();
    };
    ensure((await remove("GET")).includes('method="post"') && current());
    const first = await remove("POST");
    ensure(
      first.includes("Request processed") && !current() && !lookup(deliveryJob),
    );
    ensure(
      (await remove("POST")) === first &&
        !current() &&
        lookup(bounceJob)?.state === "bounced",
    );
    return { ...prior, removalVerified: true };
  }

  // The pair is reserved atomically before either provider request. Checking
  // and withdrawal cannot send. A failed or interrupted pair is never retried.
  d.atomic(() => {
    ensure(
      ready &&
        variants.includes(variant) &&
        eligible(variant) &&
        waitlistEnabled(d, shop, variant) &&
        !held(variant),
    );
    for (const job of [deliveryJob, bounceJob]) {
      const now = Date.now();
      ensure(
        d.run(
          `insert or ignore into mail_jobs(shop,job,kind,state,started,updated,attempts)
        values(?,?,'test','queued',?,?,0)`,
          shop,
          job,
          now,
          now,
        ).changes === 1,
      );
    }
  });
  const submit = async (job, address) => {
    const local = database(":memory:");
    local.run("insert into stores(shop,dirty) values(?,0)", shop);
    const destination = new URL(eligible(variant).url);
    local.run(
      "insert into items(shop,id,title,url,stock) values(?,?,?, ?,0)",
      shop,
      variant,
      "QA sample item",
      destination.href,
    );
    const queue = notifications(
      local,
      vault(Buffer.from(env.DATA_KEY, "base64")),
      {
        ...env,
        QA_INBOX: address,
        // The synthetic queue has only the core schema. Merchant signup
        // policies and scheduled holds require separate feature migrations.
        FEATURE_SIGNUP: "0",
        FEATURE_ALERT_TRIGGERS: "0",
      },
      async () => {
        throw Error("Unexpected transport");
      },
    );
    ensure(queue.subscribe(shop, variant, address)?.changes === 1);
    local.run("update items set stock=1 where shop=? and id=?", shop, variant);
    let submitted = false;
    await queue.send(shop, async (url, init) => {
      const payload = JSON.parse(init.body);
      ensure(
        !submitted &&
          url === "https://api.resend.com/emails" &&
          init.method === "POST" &&
          init.redirect === "error" &&
          payload.from === env.MAIL_FROM &&
          payload.to.length === 1 &&
          payload.to[0] === address &&
          Object.keys(payload).sort().join(",") === "from,subject,text,to" &&
          payload.text.includes(origin + "/forget/v2-"),
      );
      ensure(
        d.run(
          `update mail_jobs set state='processing',attempts=1,updated=?
           where shop=? and job=? and kind='test' and state='queued' and attempts=0 and provider_tag is null`,
          Date.now(),
          shop,
          job,
        ).changes === 1,
      );
      submitted = true;
      payload.subject = "[QA] PreStockIt restock notification test";
      payload.text =
        "This is an authorized test. No product stock has changed. No purchase is needed.\n\n" +
        payload.text;
      return transport(url, { ...init, body: JSON.stringify(payload) });
    });
    const row = local.one(
      `select j.state,j.provider_tag,a.code,a.recipient,a.created,a.sent,a.attempt
      from alerts a join mail_jobs j on a.shop=j.shop and j.alert_code=a.code
      where a.shop=? and a.id=? and j.kind='restock'`,
      shop,
      variant,
    );
    ensure(
      submitted && row?.state === "accepted" && row.sent && row.provider_tag,
    );
    d.atomic(() => {
      const link = job === deliveryJob;
      if (link) {
        ensure(row.recipient === recipient && !held(variant));
        d.run(
          `insert into alerts(shop,id,recipient,email,code,created,sent,attempt)
          values (?,?,?,'',?,?,?,?)`,
          shop,
          variant,
          row.recipient,
          row.code,
          row.created,
          row.sent,
          row.attempt,
        );
      }
      ensure(
        d.run(
          `update mail_jobs set state='accepted',provider_tag=?,alert_code=?,updated=?
        where shop=? and job=? and kind='test' and state='processing' and provider_tag is null`,
          row.provider_tag,
          link ? row.code : null,
          Date.now(),
          shop,
          job,
        ).changes === 1,
      );
    });
  };
  try {
    await submit(deliveryJob, env.QA_INBOX);
    await submit(bounceJob, bounce);
  } catch (error) {
    // A request may already have crossed the provider boundary. Keep its
    // reservation and record whether the second send actually started.
    d.run(
      `update mail_jobs set state=case when attempts=0 then 'failed' else 'uncertain' end,updated=?
       where shop=? and job in (?,?) and kind='test' and state in ('processing','queued') and provider_tag is null`,
      Date.now(),
      shop,
      deliveryJob,
      bounceJob,
    );
    throw error;
  }
  return report();
}

async function main() {
  const [mode, approved] = process.argv.slice(2);
  const env = process.env;
  guard(env, mode, approved);
  ensure(
    process.cwd() === "/app" &&
      process.argv.length === 4 &&
      statSync(env.DB_PATH).isFile(),
  );
  const db = new DatabaseSync(env.DB_PATH, { readOnly: mode === "--check" });
  db.exec("pragma foreign_keys=ON; pragma busy_timeout=5000");
  const d = {
    one: (q, ...args) => db.prepare(q).get(...args),
    run: (q, ...args) => db.prepare(q).run(...args),
    atomic(fn) {
      db.exec("begin immediate");
      try {
        fn();
        db.exec("commit");
      } catch (e) {
        db.exec("rollback");
        throw e;
      }
    },
  };
  try {
    const result = await verifyResend(d, env, mode, approved, fetch);
    console.log(JSON.stringify(result));
  } finally {
    db.close();
  }
}
if (process.argv[1] === "-")
  main().catch(() => {
    console.error(
      "Verification stopped. Use --check to review readiness and existing attempts. Do not resend.",
    );
    process.exitCode = 1;
  });
