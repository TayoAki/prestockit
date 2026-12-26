// Per-store sender identity (parity rows 41 and 71, finish-plan 5.1).
//
// A merchant saves a reply-to address and, optionally, a sending domain. The
// domain is registered with Resend, the DNS records are shown, and once
// Resend reports the domain verified AND the shop's own ownership record is
// published, that shop's mail goes out from the merchant's address. Until
// then mail keeps the global sender with the merchant's reply-to.
//
// Safety notes:
// - Resend proves that somebody controls the domain's DNS. It cannot tell
//   which shop. The ownership TXT record carries a token derived from the
//   shop, so a second shop that names the same domain cannot ride on the
//   first shop's verification, and cannot block it either.
// - Creating a provider domain follows the intent, write, confirm-by-reading
//   pattern: sender_domains records the intent, the provider list is read
//   before any create, and a lost response is reconciled by reading.
// - A provider domain that existed before our intent row is never adopted,
//   so the app's own sending domain can never be attached to or deleted
//   through a shop.
// - The effective identity is appended to sender_history. resolveSender reads
//   it as of a message's first attempt, so a retry carries the same payload.
// - Nothing here stores buyer data. The rows hold the merchant's own domain
//   and addresses and are purged with the store row (ON DELETE CASCADE).
import { createHmac } from "node:crypto";
import { Resolver } from "node:dns/promises";
import { z } from "zod";
import { resolveSender } from "./resolve.js";

const API = "https://api.resend.com";
const minute = 60000;
const hour = 60 * minute;

const hostname = z
  .string()
  .max(190)
  .regex(/^(?=.{4,190}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/);
const localPart = z.string().regex(/^[a-z0-9](?:[a-z0-9._+-]{0,62}[a-z0-9])?$/);
const displayName = z
  .string()
  .max(64)
  .regex(/^[^\x00-\x1f\x7f<>@,;:"\\\[\]()]*$/);
const locale = z.enum(["en", "fr", "es"]);
const saveInput = z.strictObject({
  action: z.literal("senderSave"),
  domain: z.union([z.literal(""), hostname]),
  local: z.union([z.literal(""), localPart]),
  name: displayName,
  replyTo: z.union([z.literal(""), z.email().max(254)]),
});
const plainInput = (action) => z.strictObject({ action: z.literal(action) });
const testInput = z.strictObject({
  action: z.literal("senderTest"),
  locale: locale.optional(),
});

const testCopy = {
  en: {
    subject: "PreStockIt test message",
    text: "This is a test from your PreStockIt sender settings. If you can read it, alert and order mail for your store will arrive the same way. Reply to this message to check where replies go.",
  },
  fr: {
    subject: "Message de test PreStockIt",
    text: "Ceci est un test de vos paramètres d’expéditeur PreStockIt. Si vous pouvez le lire, les alertes et les e-mails de commande de votre boutique arriveront de la même façon. Répondez à ce message pour vérifier où arrivent les réponses.",
  },
  es: {
    subject: "Mensaje de prueba de PreStockIt",
    text: "Esta es una prueba de la configuración de remitente de PreStockIt. Si puedes leerla, los avisos y los correos de pedido de tu tienda llegarán del mismo modo. Responde a este mensaje para comprobar adónde llegan las respuestas.",
  },
};

function migrate(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sender_identities(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      domain TEXT,local TEXT,name TEXT NOT NULL DEFAULT '',reply_to TEXT,
      state TEXT NOT NULL CHECK(state IN('reply_only','registering','pending','verified','failed')),
      provider_status TEXT,records TEXT,owned INTEGER NOT NULL DEFAULT 0,
      misses INTEGER NOT NULL DEFAULT 0,
      checked INTEGER NOT NULL DEFAULT 0,created INTEGER NOT NULL,updated INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS sender_identity_domain ON sender_identities(domain);
    CREATE TABLE IF NOT EXISTS sender_history(
      shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE,
      effective INTEGER NOT NULL,from_address TEXT,reply_to TEXT,
      PRIMARY KEY(shop,effective));
    -- Provider domains this app created. No shop column: one provider domain
    -- can serve several shops, each proving ownership with its own record.
    CREATE TABLE IF NOT EXISTS sender_domains(
      domain TEXT PRIMARY KEY,provider_id TEXT,created INTEGER NOT NULL,
      checked INTEGER NOT NULL DEFAULT 0);
  `);
}

export function ownershipRecord(env, shop, domain) {
  if (!env.DATA_KEY) throw Error("Missing data key");
  return {
    host: "_prestockit." + domain,
    value:
      "prestockit-verify=" +
      createHmac("sha256", env.DATA_KEY)
        .update(JSON.stringify(["sender-domain-v1", shop, domain]))
        .digest("base64url")
        .slice(0, 32),
  };
}

function addressDomain(value) {
  if (typeof value !== "string") return;
  const address = /<([^<>]+)>\s*$/.exec(value)?.[1] ?? value;
  const at = address.lastIndexOf("@");
  return at > 0 ? address.slice(at + 1).toLowerCase() : undefined;
}
function related(a, b) {
  return a === b || a.endsWith("." + b) || b.endsWith("." + a);
}
// Domains a shop may never claim: Shopify's own, and the app's global sender.
function reserved(env, domain) {
  if (
    ["myshopify.com", "shopify.com", "shopifypreview.com", "resend.com"].some(
      (base) => domain === base || domain.endsWith("." + base),
    )
  )
    return true;
  const own = [env.MAIL_FROM, env.RESEND_WEBHOOK_SENDER]
    .map(addressDomain)
    .filter(Boolean);
  if (URL.canParse(env.APP_URL)) own.push(new URL(env.APP_URL).hostname);
  return own.some((mine) => related(domain, mine));
}

function fromAddress(row) {
  const address = row.local + "@" + row.domain;
  return row.name.trim() ? row.name.trim() + " <" + address + ">" : address;
}

// Append the effective identity when it differs from the latest entry.
function publish(d, shop, now) {
  const row = d.one("SELECT * FROM sender_identities WHERE shop=?", shop);
  const next = {
    from: row?.state === "verified" ? fromAddress(row) : null,
    reply: row?.reply_to || null,
  };
  const last = d.one(
    "SELECT effective,from_address,reply_to FROM sender_history WHERE shop=? ORDER BY effective DESC LIMIT 1",
    shop,
  );
  if (!last && !next.from && !next.reply) return;
  if (last && last.from_address === next.from && last.reply_to === next.reply)
    return;
  d.run(
    "INSERT INTO sender_history(shop,effective,from_address,reply_to) VALUES(?,?,?,?)",
    shop,
    Math.max(now, (last?.effective ?? 0) + 1),
    next.from,
    next.reply,
  );
}

function cleanRecords(records) {
  if (!Array.isArray(records)) return [];
  const text = (value, max) =>
    typeof value === "string" && value.length <= max ? value : "";
  return records
    .slice(0, 12)
    .map((r) => ({
      purpose: text(r?.record ?? r?.purpose, 40),
      type: text(r?.type, 10),
      name: text(r?.name, 255),
      value: text(r?.value, 2048),
      ...(Number.isInteger(r?.priority) ? { priority: r.priority } : {}),
      status: text(r?.status, 40) || "not_started",
    }))
    .filter((r) => r.type && r.name && r.value);
}

// Whether Resend will accept a From on this domain, from its own answer
// (Resend docs, "Understand a domain status"). `verified` always. A domain
// that also receives mail, or has two sending CNAMEs, can be
// `partially_verified` while "you can send normally": that counts only when
// every SPF and DKIM record in the same answer is itself verified. Every
// other status (not_started, pending, partially_failed, failed,
// temporary_failure) is not a verification.
export function sendable(status, records) {
  if (status === "verified") return true;
  if (status !== "partially_verified" || !Array.isArray(records)) return false;
  const sending = records.filter((r) =>
    ["SPF", "DKIM"].includes(r?.record ?? r?.purpose),
  );
  return (
    sending.length >= 2 &&
    ["SPF", "DKIM"].every((kind) =>
      sending.some((r) => (r.record ?? r.purpose) === kind),
    ) &&
    sending.every((r) => r.status === "verified")
  );
}

export function createSender(options = {}) {
  const request = options.request ?? ((...args) => fetch(...args));
  const lookupTxt =
    options.lookupTxt ??
    ((host) => new Resolver({ timeout: 4000, tries: 2 }).resolveTxt(host));

  // One provider call. Never throws: { status: 0 } means no answer.
  async function api(env, method, path, body) {
    const key = env.RESEND_DOMAINS_KEY || env.RESEND_API_KEY;
    if (!key) return { status: -1 };
    try {
      const response = await request(API + path, {
        method,
        redirect: "error",
        signal: AbortSignal.timeout(10000),
        headers: {
          Authorization: "Bearer " + key,
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      let json = null;
      try {
        json = await response.json();
      } catch {
        // Some answers have no body.
      }
      return { status: response.status, json };
    } catch {
      return { status: 0 };
    }
  }
  // Resend reports a bad key as 401 on sending endpoints and as 400
  // validation_error "API key is invalid" elsewhere; 403 covers a restricted,
  // inactive or suspended key.
  const badKey = ({ status, json }) =>
    status === 401 ||
    (status === 400 && /api key/i.test(String(json?.message ?? ""))) ||
    (status === 403 && json?.name !== "validation_error");
  const problem = (result) =>
    result.status === -1
      ? "provider_not_configured"
      : badKey(result) || result.status === 403
        ? "provider_key"
        : result.status === 429
          ? "provider_busy"
          : "provider_unreachable";

  // Confirm by reading: find a provider domain by name.
  async function findByName(env, domain) {
    let after;
    for (let page = 0; page < 50; page++) {
      const result = await api(
        env,
        "GET",
        "/domains?limit=100" +
          (after ? "&after=" + encodeURIComponent(after) : ""),
      );
      if (result.status !== 200 || !Array.isArray(result.json?.data))
        return { error: problem(result) };
      const hit = result.json.data.find((x) => x?.name === domain);
      if (hit && typeof hit.id === "string") return { id: hit.id };
      const last = result.json.data.at(-1)?.id;
      if (!result.json.has_more || typeof last !== "string") return {};
      after = last;
    }
    return { error: "provider_unreachable" };
  }

  // Make sure a provider domain exists for this name and that this app
  // created it. Returns { id } or { error }.
  async function ensureDomain(d, env, domain, now) {
    const known = d.one("SELECT * FROM sender_domains WHERE domain=?", domain);
    if (known?.provider_id) return { id: known.provider_id };
    const found = await findByName(env, domain);
    if (found.error) return found;
    if (found.id) {
      // Present at the provider. It is ours only when the intent to create
      // it was recorded first: then the earlier answer was simply lost.
      if (!known) return { error: "domain_unavailable" };
      d.run(
        "UPDATE sender_domains SET provider_id=? WHERE domain=?",
        found.id,
        domain,
      );
      return { id: found.id };
    }
    d.run(
      "INSERT OR IGNORE INTO sender_domains(domain,created) VALUES(?,?)",
      domain,
      now,
    );
    const created = await api(env, "POST", "/domains", { name: domain });
    if (
      (created.status === 200 || created.status === 201) &&
      typeof created.json?.id === "string" &&
      created.json.id.length <= 128
    ) {
      d.run(
        "UPDATE sender_domains SET provider_id=? WHERE domain=?",
        created.json.id,
        domain,
      );
      return { id: created.json.id, domain: created.json };
    }
    if (created.status >= 400 && created.status < 500) {
      // A definite refusal: nothing was created, so the intent is withdrawn.
      // Resend answers 403 validation_error ("has been registered already")
      // when the name belongs to another team. Any other 403 is the key.
      if (![408, 409, 429].includes(created.status)) {
        d.run(
          "DELETE FROM sender_domains WHERE domain=? AND provider_id IS NULL",
          domain,
        );
        return {
          error: badKey(created)
            ? "provider_key"
            : created.status === 403
              ? "domain_unavailable"
              : "domain_rejected",
        };
      }
    }
    // Unknown outcome. The intent row stays: the next call reads the list.
    return { error: problem(created) };
  }

  async function ownership(env, shop, domain) {
    const { host, value } = ownershipRecord(env, shop, domain);
    try {
      const answers = await lookupTxt(host);
      return Array.isArray(answers) &&
        answers.some(
          (chunks) =>
            (Array.isArray(chunks) ? chunks.join("") : String(chunks)) ===
            value,
        )
        ? "found"
        : "missing";
    } catch (error) {
      return ["ENOTFOUND", "ENODATA", "NXDOMAIN"].includes(error?.code)
        ? "missing"
        : "unknown";
    }
  }

  // Read the provider and DNS, then settle the state. `kick` asks Resend to
  // start a verification run first. Returns a problem code or undefined.
  async function refresh(d, env, shop, now, kick = false) {
    let row = d.one("SELECT * FROM sender_identities WHERE shop=?", shop);
    if (!row?.domain) return;
    const stamp = () =>
      d.run("UPDATE sender_identities SET checked=? WHERE shop=?", now, shop);
    const ensured = await ensureDomain(d, env, row.domain, now);
    if (ensured.error) {
      stamp();
      return ensured.error;
    }
    if (kick || row.state === "registering") {
      const kicked = await api(
        env,
        "POST",
        "/domains/" + encodeURIComponent(ensured.id) + "/verify",
      );
      if (kicked.status === 0 || kicked.status === 429 || kicked.status >= 500)
        if (row.state !== "registering") {
          stamp();
          return problem(kicked);
        }
    }
    const read = await api(
      env,
      "GET",
      "/domains/" + encodeURIComponent(ensured.id),
    );
    if (read.status === 404) {
      // The provider domain is gone (released while this shop was adding
      // it). Forget the id so the next pass registers it again.
      d.atomic(() => {
        d.run(
          "UPDATE sender_domains SET provider_id=NULL WHERE domain=? AND provider_id=?",
          row.domain,
          ensured.id,
        );
        d.run(
          "UPDATE sender_identities SET state='registering',provider_status=NULL,records=NULL,owned=0,checked=?,updated=? WHERE shop=? AND domain=?",
          now,
          now,
          shop,
          row.domain,
        );
        publish(d, shop, now);
      });
      return "provider_unreachable";
    }
    if (read.status !== 200 || typeof read.json?.status !== "string") {
      stamp();
      return problem(read);
    }
    const owned = await ownership(env, shop, row.domain);
    const status = read.json.status.slice(0, 40);
    const accepts = sendable(status, read.json.records);
    const good = accepts && owned === "found";
    // Resend refuses a From on a domain it does not hold verified, and the
    // send paths treat that refusal as final. So when the provider itself
    // says the domain is no longer verified, the sender is demoted at once
    // and mail falls back to the global sender. `temporary_failure` is the
    // provider's own grace period, during which it still accepts the From.
    const providerBad = !accepts && status !== "temporary_failure";
    // The app's own ownership lookup is a single DNS question, so a missing
    // record must be seen twice in a row before it moves live mail.
    const ownershipBad = owned === "missing";
    d.atomic(() => {
      const current = d.one(
        "SELECT * FROM sender_identities WHERE shop=?",
        shop,
      );
      if (!current || current.domain !== row.domain) return;
      let state = current.state;
      let misses = 0;
      if (good) state = "verified";
      else if (current.state === "verified") {
        misses = ownershipBad ? current.misses + 1 : current.misses;
        if (providerBad || misses >= 2) state = "failed";
      } else state = status === "failed" ? "failed" : "pending";
      d.run(
        `UPDATE sender_identities SET state=?,provider_status=?,records=?,owned=?,misses=?,checked=?,
         updated=CASE WHEN state=? THEN updated ELSE ? END WHERE shop=?`,
        state,
        status,
        JSON.stringify(cleanRecords(read.json.records)),
        owned === "found" ? 1 : owned === "missing" ? 0 : current.owned,
        state === "verified" ? misses : 0,
        now,
        state,
        now,
        shop,
      );
      publish(d, shop, now);
    });
    return owned === "unknown" ? "dns_unreachable" : undefined;
  }

  // Delete provider domains that no shop uses any more. Idempotent: a 404
  // means the work is already done.
  async function release(d, env, now, limit = 2) {
    const idle = d.all(
      `SELECT domain,provider_id FROM sender_domains s
       WHERE created<=? AND checked<=?
       AND NOT EXISTS(SELECT 1 FROM sender_identities i WHERE i.domain=s.domain) LIMIT ?`,
      now - 10 * minute,
      now - 10 * minute,
      limit,
    );
    for (const { domain, provider_id: id } of idle) {
      d.run("UPDATE sender_domains SET checked=? WHERE domain=?", now, domain);
      let gone = !id;
      if (id) {
        const result = await api(
          env,
          "DELETE",
          "/domains/" + encodeURIComponent(id),
        );
        gone = result.status === 200 || result.status === 404;
      } else {
        // The create answer was lost. Read before deciding there is nothing.
        const found = await findByName(env, domain);
        if (found.error) continue;
        if (found.id) {
          d.run(
            "UPDATE sender_domains SET provider_id=?,checked=0 WHERE domain=?",
            found.id,
            domain,
          );
          continue;
        }
      }
      if (gone)
        d.run(
          `DELETE FROM sender_domains WHERE domain=?
           AND NOT EXISTS(SELECT 1 FROM sender_identities i WHERE i.domain=sender_domains.domain)`,
          domain,
        );
    }
  }

  function view(ctx) {
    const { d, env, shop } = ctx;
    const row = d.one("SELECT * FROM sender_identities WHERE shop=?", shop);
    const owner = Boolean(ctx.staff?.owner);
    const base = {
      owner,
      state: row?.state ?? "none",
      mailReady: Boolean(env.RESEND_API_KEY && env.MAIL_FROM),
    };
    // Addresses and DNS details are for the store owner only.
    if (!owner) return base;
    const current = resolveSender(d, env, shop, ctx.now ?? Date.now());
    let records = [];
    try {
      records = row?.records ? cleanRecords(JSON.parse(row.records)) : [];
    } catch {
      // Shown as empty until the next check rewrites it.
    }
    return {
      ...base,
      domain: row?.domain ?? "",
      local: row?.local ?? "",
      name: row?.name ?? "",
      replyTo: row?.reply_to ?? "",
      from: current.from ?? "",
      usingOwnDomain: row?.state === "verified",
      providerStatus: row?.provider_status ?? null,
      records,
      ownership: row?.domain
        ? {
            type: "TXT",
            ...ownershipRecord(env, shop, row.domain),
            found: Boolean(row.owned),
          }
        : null,
      // Advice only (Resend recommends DMARC; it is not part of its
      // verification): a monitoring policy the merchant can tighten later.
      // Nothing checks or depends on it.
      dmarc: row?.domain
        ? {
            type: "TXT",
            host: "_dmarc." + row.domain,
            value: "v=DMARC1; p=none;",
          }
        : null,
      checked: row?.checked || null,
    };
  }

  async function save(ctx) {
    const input = saveInput.parse(ctx.body);
    const { d, env, shop, now } = ctx;
    if (input.domain && !input.local) return { ok: false, reason: "local" };
    if (!input.domain && !input.replyTo)
      return { ok: false, reason: "nothing_to_save" };
    if (input.domain && reserved(env, input.domain))
      return { ok: false, reason: "domain_reserved" };
    d.atomic(() => {
      const prior = d.one(
        "SELECT domain,state FROM sender_identities WHERE shop=?",
        shop,
      );
      const same = prior && prior.domain === (input.domain || null);
      const state = !input.domain
        ? "reply_only"
        : same && prior.state !== "reply_only"
          ? prior.state
          : "registering";
      d.run(
        `INSERT INTO sender_identities(shop,domain,local,name,reply_to,state,created,updated)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(shop) DO UPDATE SET domain=excluded.domain,local=excluded.local,
         name=excluded.name,reply_to=excluded.reply_to,state=excluded.state,updated=excluded.updated,
         provider_status=CASE WHEN ? THEN provider_status END,
         records=CASE WHEN ? THEN records END,
         owned=CASE WHEN ? THEN owned ELSE 0 END,misses=0`,
        shop,
        input.domain || null,
        input.domain ? input.local : null,
        input.name.trim(),
        input.replyTo || null,
        state,
        now,
        now,
        same ? 1 : 0,
        same ? 1 : 0,
        same ? 1 : 0,
      );
      publish(d, shop, now);
    });
    const issue = input.domain
      ? await refresh(d, env, shop, now)
      : await release(d, env, now, 1);
    return { ok: true, ...(issue ? { issue } : {}), sender: view(ctx) };
  }

  async function verify(ctx) {
    plainInput("senderVerify").parse(ctx.body);
    const { d, env, shop, now } = ctx;
    const row = d.one(
      "SELECT domain FROM sender_identities WHERE shop=?",
      shop,
    );
    if (!row?.domain) return { ok: false, reason: "no_domain" };
    const issue = await refresh(d, env, shop, now, true);
    return { ok: true, ...(issue ? { issue } : {}), sender: view(ctx) };
  }

  async function remove(ctx) {
    plainInput("senderRemove").parse(ctx.body);
    const { d, env, shop, now } = ctx;
    d.atomic(() => {
      d.run("DELETE FROM sender_identities WHERE shop=?", shop);
      publish(d, shop, now);
    });
    // The provider domain is deleted by a later pass, after a grace period,
    // unless another shop still uses it.
    return { ok: true, sender: view(ctx) };
  }

  // "Send me a test": walk every step a real message depends on and report
  // each one as a code the panel explains in plain language.
  async function test(ctx) {
    const input = testInput.parse(ctx.body);
    const { d, env, shop, now } = ctx;
    const steps = [];
    const step = (name, status, code) =>
      steps.push({ step: name, status, code });
    let row = d.one("SELECT * FROM sender_identities WHERE shop=?", shop);
    step(
      "settings",
      row ? "ok" : "warn",
      row ? "settings_saved" : "settings_missing",
    );
    const configured = Boolean(env.RESEND_API_KEY && env.MAIL_FROM);
    step(
      "service",
      configured ? "ok" : "fail",
      configured ? "service_ready" : "service_missing",
    );
    if (row?.domain) {
      const issue = await refresh(d, env, shop, now);
      row = d.one("SELECT * FROM sender_identities WHERE shop=?", shop);
      let records = [];
      try {
        records = row.records ? cleanRecords(JSON.parse(row.records)) : [];
      } catch {
        // Reported as not checked below.
      }
      if (issue && issue !== "dns_unreachable") step("dns", "warn", issue);
      else if (!records.length) step("dns", "warn", "dns_not_checked");
      else if (
        // Records for receiving or click tracking do not affect sending.
        records
          .filter(
            (r) =>
              !["Receiving", "Tracking", "TrackingCAA"].includes(r.purpose),
          )
          .every((r) => r.status === "verified")
      )
        step("dns", "ok", "dns_verified");
      else
        step(
          "dns",
          "warn",
          records.some((r) => r.status === "failed")
            ? "dns_failed"
            : "dns_pending",
        );
      step(
        "ownership",
        row.owned ? "ok" : "warn",
        issue === "dns_unreachable"
          ? "dns_unreachable"
          : row.owned
            ? "ownership_found"
            : "ownership_missing",
      );
    }
    const identity = resolveSender(d, env, shop, now);
    const own = row?.state === "verified";
    step(
      "identity",
      own ? "ok" : "warn",
      own
        ? "identity_own"
        : identity.reply_to
          ? "identity_global_reply"
          : "identity_global",
    );
    const production = env.NODE_ENV === "production";
    const to = production ? row?.reply_to : env.QA_INBOX;
    let outcome = "skipped";
    if (!configured) step("send", "fail", "send_unavailable");
    else if (!to || !z.email().safeParse(to).success)
      step("send", "fail", "send_no_recipient");
    else {
      const copy = testCopy[input.locale ?? "en"];
      // One test per ten minutes and identity. The key holds no address.
      const key =
        "test-" +
        Math.floor(now / (10 * minute)) +
        "-" +
        createHmac("sha256", env.DATA_KEY)
          .update(JSON.stringify(["sender-test-v1", identity, to]))
          .digest("hex")
          .slice(0, 16);
      outcome = await ctx.mail.send(shop, {
        key,
        to,
        subject: copy.subject,
        text: copy.text,
      });
      step(
        "send",
        outcome === "accepted"
          ? "ok"
          : outcome === "retry" || outcome === "uncertain"
            ? "warn"
            : "fail",
        "send_" + outcome,
      );
    }
    return {
      ok: steps.every((s) => s.status !== "fail") && outcome === "accepted",
      steps,
      from: identity.from ?? "",
      replyTo: identity.reply_to ?? "",
      to: to ?? "",
      qaOnly: !production,
    };
  }

  async function tick(ctx) {
    const { d, env, shop, now } = ctx;
    const row = d.one(
      "SELECT domain,state,checked,updated FROM sender_identities WHERE shop=?",
      shop,
    );
    if (row?.domain) {
      const wait =
        row.state === "verified"
          ? // A lapsed domain is noticed within the hour (see refresh).
            hour
          : row.state === "registering"
            ? 5 * minute
            : // Poll a new domain often, then back off. After two weeks the
              // merchant has to press "Check again".
              now - row.updated < 2 * hour
              ? 5 * minute
              : now - row.updated < 14 * 24 * hour
                ? hour
                : Infinity;
      if (now - row.checked >= wait) await refresh(d, env, shop, now, true);
    }
    await release(d, env, now);
  }

  // Keep only the history that an unfinished message can still need: the
  // retry window is under a day, so two days plus the latest entry.
  function expire(ctx) {
    const { d, shop, now } = ctx;
    return (
      d.run(
        `DELETE FROM sender_history WHERE rowid IN (
          SELECT rowid FROM sender_history WHERE shop=? AND effective<=?
          AND effective<(SELECT max(effective) FROM sender_history WHERE shop=? AND effective<=?)
          LIMIT 500)`,
        shop,
        now - 48 * hour,
        shop,
        now - 48 * hour,
      ).changes === 500
    );
  }

  return {
    name: "sender",
    flag: "FEATURE_SENDER",
    migrate,
    actions: {
      senderSave: { owner: true, handler: save },
      senderVerify: { owner: true, handler: verify },
      senderRemove: { owner: true, handler: remove },
      senderTest: { owner: true, handler: test },
    },
    tick,
    expire,
    load: view,
    panel: "panel.html",
  };
}

export default createSender();
