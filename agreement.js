import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { z } from "zod";

const email = z
  .email()
  .max(254)
  .transform((s) => s.toLowerCase());
const name = z.string().trim().min(1).max(100);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const uuid = z.uuid();
const terminal = ["declined", "voided", "expired"];
export function agreements(env, d, v, request = fetch) {
  const mode = env.SIGNUDOC_MODE;
  if (!mode) {
    if (
      env.NODE_ENV === "production" ||
      env.SIGNUDOC_URL ||
      env.SIGNUDOC_API_KEY
    )
      throw Error("Agreement setup required");
    return null;
  }
  const deliveryTest = mode === "delivery-test";
  if (
    deliveryTest &&
    (env.NODE_ENV !== "staging" ||
      env.SIGNUDOC_URL !== "https://sign.prestockit.com" ||
      env.SIGNUDOC_PAGE !== "1" ||
      env.SIGNUDOC_VERSION !== "delivery-test-v1" ||
      env.SIGNUDOC_SHA256 !==
        "a2d6c11d1852a726eefdecdfab010a882b34a7468d9e32913b9c2537c58a5d42" ||
      env.SIGNUDOC_OPERATOR_NAME !== "UGCMediakits QA" ||
      !email.safeParse(env.QA_INBOX).success)
  )
    throw Error("Invalid delivery test configuration");
  const qa = mode === "qa";
  if (!qa && !deliveryTest && env.NODE_ENV !== "production")
    throw Error("Real signatures require production");
  const url = new URL(env.SIGNUDOC_URL);
  if (
    env.SIGNUDOC_URL !== url.origin ||
    (qa
      ? env.NODE_ENV === "production" ||
        url.hostname !== "127.0.0.1" ||
        url.protocol !== "http:"
      : (!deliveryTest && mode !== "approved") ||
        url.protocol !== "https:" ||
        env.SIGNUDOC_PERMITTED_USE !== "confirmed")
  )
    throw Error("Invalid agreement configuration");
  const key = z
    .string()
    .regex(/^sdk_[a-zA-Z0-9_-]{43}$/)
    .parse(env.SIGNUDOC_API_KEY);
  const operator = {
    email: email.parse(env.SIGNUDOC_OPERATOR_EMAIL),
    name: name.parse(env.SIGNUDOC_OPERATOR_NAME),
  };
  if (qa && !operator.email.endsWith("@example.test"))
    throw Error("Synthetic operator required");
  const pdf = readFileSync(env.SIGNUDOC_PDF),
    hash = digest(pdf);
  if (
    hash !== env.SIGNUDOC_SHA256 ||
    pdf.length > 4000000 ||
    pdf.subarray(0, 5).toString() !== "%PDF-"
  )
    throw Error("Agreement file mismatch");
  const page = z.coerce.number().int().positive().parse(env.SIGNUDOC_PAGE);
  const version = z
    .string()
    .regex(/^[a-zA-Z0-9._-]{1,48}$/)
    .parse(env.SIGNUDOC_VERSION);
  const revision = digest(
    JSON.stringify([
      url.origin,
      operator,
      version,
      hash,
      page,
      mode,
      ...(deliveryTest ? [env.QA_INBOX] : []),
    ]),
  );
  d.run(`CREATE TABLE IF NOT EXISTS agreements(
    shop TEXT NOT NULL, revision TEXT NOT NULL, attempt TEXT NOT NULL UNIQUE,
    started INTEGER NOT NULL, envelope TEXT UNIQUE, evidence TEXT NOT NULL,
    state TEXT NOT NULL, completed INTEGER, PRIMARY KEY(shop,revision))`);
  const row = (shop) =>
    d.one(
      "SELECT * FROM agreements WHERE shop=? AND revision=?",
      shop,
      revision,
    );
  const accepted = (shop) => !deliveryTest && row(shop)?.state === "completed";
  async function api(path, opts = {}) {
    const res = await request(url.origin + "/api/v1/envelopes" + path, {
      ...opts,
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      headers: { Authorization: "Bearer " + key, ...opts.headers },
    });
    if (!res.ok) throw Error("Signing service unavailable");
    return res.json();
  }
  async function handle(shop, staff, action, body) {
    if (deliveryTest && shop !== "themelizard.myshopify.com")
      throw Error("Wrong test shop");
    let record = row(shop);
    const owner = staff.owner;
    const view = () => ({
      agreement: {
        version,
        revision,
        shop,
        qa,
        state: record?.state || "ready",
        canSign: !!owner,
        completed: record?.completed || null,
      },
    });
    if (record?.completed || !owner) return view();
    if (action === "agreementStart") {
      if (body.authorized !== true || body.revision !== revision)
        throw Error("Consent required");
      const signer = deliveryTest
        ? { name: "ThemeLizard QA", email: email.parse(env.QA_INBOX) }
        : {
            name: name.parse(owner.name),
            email: email.parse(owner.email),
          };
      if (qa && !signer.email.endsWith("@example.test"))
        throw Error("Synthetic owner required");
      if (signer.email === operator.email)
        throw Error("Distinct signers required");
      if (deliveryTest && record && terminal.includes(record.state))
        return view();
      if (!record || terminal.includes(record.state)) {
        if (record && Date.now() - record.started < 60000)
          throw Error("Wait before retry");
        const evidence = v.seal(shop, {
          signer,
          operator,
          subject: owner.id,
          hash,
          version,
        });
        d.run(
          `INSERT INTO agreements(shop,revision,attempt,started,evidence,state)
          VALUES(?,?,?,?,?,'creating') ON CONFLICT(shop,revision) DO UPDATE SET
          attempt=excluded.attempt,started=excluded.started,evidence=excluded.evidence,
          state='creating',envelope=null,completed=null WHERE state IN ('declined','voided','expired')`,
          shop,
          revision,
          randomUUID(),
          Date.now(),
          evidence,
        );
        record = row(shop);
      }
    }
    if (!record || terminal.includes(record.state)) return view();
    const evidence = v.open(shop, record.evidence);
    const metadata = { shop, revision, attempt: record.attempt };
    let remote;
    if (!record.envelope) {
      if (action !== "agreementStart") return view();
      if (
        Date.now() - record.started >= 23 * 3600000 ||
        evidence.subject !== owner.id ||
        evidence.signer.email !==
          (deliveryTest ? env.QA_INBOX : owner.email).toLowerCase()
      )
        throw Error("Manual reconciliation required");
      const fields = ["merchant", "operator"].flatMap((signer, i) =>
        [
          ["signature", 0.09, 0.34],
          ["name", 0.46, 0.28],
          ["date", 0.76, 0.17],
        ].map(([type, x, width]) => ({
          signer,
          type,
          page,
          x,
          y: 0.32 + i * 0.34,
          width,
          height: 0.065,
        })),
      );
      const form = new FormData();
      form.set(
        "file",
        new Blob([pdf], { type: "application/pdf" }),
        "Agreement.pdf",
      );
      form.set(
        "data",
        JSON.stringify({
          title:
            (deliveryTest ? "Nonbinding test · " : qa ? "QA only · " : "") +
            "PreStockIt " +
            version +
            " · " +
            shop,
          signers: [
            { ref: "merchant", ...evidence.signer },
            { ref: "operator", ...operator },
          ],
          fields,
          metadata,
          send: {
            delivery: "email",
            expiresInDays: 14,
            permittedUseConfirmed: true,
          },
        }),
      );
      remote = await api("", {
        method: "POST",
        body: form,
        headers: { "Idempotency-Key": record.attempt },
      });
    } else if (action === "load" || action === "agreementCheck") {
      remote = await api("/" + uuid.parse(record.envelope));
    } else return view();
    const id = uuid.parse(remote.id);
    if (
      remote.object !== "envelope" ||
      remote.delivery !== "email" ||
      remote.pageCount !== page ||
      (record.envelope && id !== record.envelope) ||
      Object.entries(metadata).some(
        ([k, value]) => remote.metadata?.[k] !== value,
      ) ||
      remote.copyRecipients?.length !== 0 ||
      remote.signers?.length !== 2
    )
      throw Error("Envelope mismatch");
    const parties = ["merchant", "operator"].map((ref, i) => {
      const party = remote.signers.find((s) => s.ref === ref);
      if (
        party?.role !== "signer" ||
        party.email.toLowerCase() !== [evidence.signer, operator][i].email ||
        party.step !== i + 1
      )
        throw Error("Signer mismatch");
      return party;
    });
    let state = remote.expired ? "expired" : remote.status,
      completed = null;
    if (state === "completed") {
      if (
        !parties.every(
          (s) =>
            s.status === "signed" && Number.isFinite(Date.parse(s.signedAt)),
        ) ||
        !remote.files?.signed ||
        !remote.files?.certificate ||
        !Number.isFinite(Date.parse(remote.completedAt))
      )
        throw Error("Incomplete evidence");
      completed = Date.parse(remote.completedAt);
      evidence.receipt = {
        id,
        completed,
        signatures: parties.map(({ id, ref, signedAt }) => ({
          id,
          ref,
          signedAt,
        })),
      };
    } else if (state === "sent")
      state = parties[0].status === "signed" ? "operator" : "merchant";
    else if (!terminal.includes(state))
      throw Error("Unexpected envelope status");
    if (
      !d.run(
        `UPDATE agreements SET state=?,envelope=?,completed=?,evidence=?
      WHERE shop=? AND revision=? AND attempt=? AND completed IS NULL`,
        deliveryTest && completed ? "test_complete" : state,
        id,
        completed,
        v.seal(shop, evidence),
        shop,
        revision,
        record.attempt,
      ).changes
    )
      throw Error("Agreement changed");
    record = row(shop);
    return view();
  }
  return { handle, accepted, pdf, revision };
}

// Merchant schedules can contain private commercial details. Never use a
// default agreement for an unlisted production shop.
export function signingGate(env, d, v) {
  if (env.ACCEPTANCE_MODE) return electronicGate(env, d, v);
  if (env.NODE_ENV !== "production") {
    const qa = agreements(env, d, v);
    return qa && { forShop: () => qa, accepted: qa.accepted };
  }
  const documents = z
    .record(
      z.string().regex(/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/),
      z
        .object({
          pdf: z.string().min(1),
          sha256: z.string().length(64),
          page: z.number().int().positive(),
          version: z.string(),
        })
        .strict(),
    )
    .parse(JSON.parse(env.SIGNUDOC_SHOPS || "{}"));
  if (!Object.keys(documents).length)
    throw Error("Configure approved merchant agreements");
  const byShop = new Map();
  for (const [shop, doc] of Object.entries(documents)) {
    byShop.set(
      shop,
      agreements(
        {
          ...env,
          SIGNUDOC_PDF: doc.pdf,
          SIGNUDOC_SHA256: doc.sha256,
          SIGNUDOC_VERSION: doc.version,
          SIGNUDOC_PAGE: doc.page,
        },
        d,
        v,
      ),
    );
  }
  return {
    forShop: (shop) => byShop.get(shop),
    accepted: (shop) => byShop.get(shop)?.accepted(shop) === true,
  };
}

const merchantDocuments = [
  [
    "Terms of Service",
    [
      [
        "Use of the app",
        "Only authorized store representatives may connect PreStockIt. Keep staff permissions current. Use the service for products you are entitled to sell and for alerts shoppers have requested.",
      ],
      [
        "Before enabling preorders",
        "Confirm Shopify and payment gateway eligibility. The app uses pay-in-full selling plans. Give customers accurate shipping estimates, payment terms and refund information. You remain responsible for fulfillment, delays, taxes and applicable consumer obligations.",
      ],
      [
        "Buyer cancellations and refunds",
        "Buyers cancel preorders themselves. Every preorder confirmation email and the order status page carry a “Manage or cancel your preorder” link. Until any preorder unit on an order line is fulfilled, the buyer can use it to cancel the preorder items on that order. The app then cancels those items in Shopify and refunds them to the original payment method. You do not approve, decline or delay these cancellations, and you authorize the app to make these order changes and refunds for you. Other items in a mixed order are not changed. Do not tell buyers to contact you or to use a Shopify cancellation request in order to cancel a preorder. A contact page may be offered only as additional help. If a buyer cancels while a shipment is being prepared, stopping that shipment is your responsibility. Refunds you issue outside this link remain your responsibility.",
      ],
      [
        "Product-wide restrictions",
        "Requiring a selling plan affects every variant of a product and can affect other channels. Continued selling can allow orders after inventory runs out. Check sibling variants, theme shortcuts and checkout before accepting orders. Monitor open preorders in Shopify even after pausing an offer.",
      ],
      [
        "Restock notices",
        "Use alert addresses only for the requested service. Inventory can change between a stock check and checkout. Delivery depends on third-party systems. An accepted email can still bounce.",
      ],
      [
        "Billing and ending service",
        "Review the plan and any charges shown by Shopify before acceptance. Before uninstalling, pause offers, turn off continued selling for all affected variants, restore ordinary purchases and check outstanding orders. Uninstalling does not settle customer obligations. It also ends the buyer’s “Manage or cancel your preorder” link, so after uninstalling you must handle cancellations and refunds for open preorders yourself in Shopify.",
      ],
      [
        "Data handling",
        "Read the privacy notice and review the processing arrangement before enabling alerts. Report suspected unauthorized access promptly. These terms preserve rights that cannot be waived by law.",
      ],
    ],
  ],
  [
    "Privacy Policy",
    [
      [
        "Who this policy covers",
        "PreStockIt helps Shopify stores take preorders and send one-time restock alerts. If you shop at a participating store, the merchant decides how to use these features. We process shopper information on its behalf. The store’s own privacy policy covers your purchase and its other services.",
      ],
      [
        "When you request a restock alert",
        "We record your email address, the store, the product variant you selected and the request time. We use this information to match your request to inventory changes, prevent duplicate alerts and send you a message when the item returns. We record delivery attempts and status so we can retry failed sends. Your request does not reserve stock or sign you up for marketing.",
      ],
      [
        "When you preorder",
        "We use product, inventory and selling plan information to display availability and estimated shipping dates. Shopify handles checkout. PreStockIt does not collect your card details. To report preorder units over the last 30 days, we match order identifiers, test status, quantities and selling plans. This report does not request buyer names or addresses. If a store reschedules a preorder to a later date, we check the fulfillment schedule, item names and quantities against the original selling plan. We retrieve the order email from Shopify to send a shipping update with the order number, affected items and dates. We do not save the order email in our database or use it for marketing. Your preorder confirmation email and your order status page include a “Manage or cancel your preorder” link. The link identifies your order with a signed code and contains none of your personal details. If you use it, we read the order from Shopify to check that the preorder items have not started shipping, cancel those items, refund them to your original payment method through Shopify and keep a record of the request and its outcome so that it is carried out only once. The store does not need to approve it.",
      ],
      [
        "When you install the app or contact us",
        "We use the store domain, installation credentials, staff permissions and subscription status to authenticate users and manage access. We keep a protected record of the shop, owner account ID, accepted terms and time until uninstall or store erasure. If you email support, we use your address and the information you provide to investigate and respond. Please leave out passwords, payment details and access tokens.",
      ],
      [
        "Who processes information",
        "Shopify provides store data, checkout and app billing. Railway hosts the app, database and backups. Resend processes the recipient address and email content to deliver restock alerts and preorder shipping updates. Providers may process information outside your country.",
      ],
      [
        "How we protect data",
        "We separate records by store and encrypt stored alert email addresses, Shopify credentials and customer data request payloads. We use a store-specific lookup value to match an email address to its alerts.",
      ],
      [
        "How long records remain",
        "Pending restock alerts expire 90 days after signup. We schedule alert records for deletion 30 days after sending or the final failed attempt. Cached order records and shipping update event metadata expire after 30 days. We remove the encrypted fulfillment reference when processing ends. Records of a preorder cancellation made through the “Manage or cancel your preorder” link are deleted on a fixed schedule after the cancellation is completed, and earlier when Shopify sends an erasure notice for that order or customer. We log access to personal data using pseudonymous identifiers for security reviews. We keep open privacy requests while we resolve them and schedule the request record for deletion 30 days after verified handoff. The app checks for expired records hourly while running. When Shopify sends a customer erasure notice, we remove matching records from the active database. Processing an uninstall or store erasure notice removes that store’s active records. These periods apply to the active database. Earlier backups expire separately. Railway’s scheduled daily snapshots rotate after six days. Separate recovery copies and exported files are outside the automated database cleanup. Providers may retain separate records under their own policies.",
      ],
      [
        "How to stop an alert",
        "Before the alert arrives, contact the store and identify the item and the email address you used. After delivery, open the removal link in the message and confirm “Delete my stock alert” to delete that subscription. This does not cancel an order. To cancel a preorder, use the “Manage or cancel your preorder” link in your confirmation email or on your order status page.",
      ],
      [
        "Your privacy choices",
        "Depending on where you live, you may have rights to access, correct, export or delete information, restrict its use or complain to a privacy authority. Shoppers should start with the store. We help merchants respond to verified requests. For help reaching a store or questions about our handling of your information, email support@example.test with the store address and your request. We may need to verify your identity or authority.",
      ],
      [
        "Changes to this policy",
        "We will update this page and its effective date when our practices change.",
      ],
    ],
  ],
  [
    "Data Processing Agreement",
    [
      [
        "1. Parties and instructions",
        "The merchant operating the Shopify store shown on this screen determines why and how its customers’ personal data is processed. The operator, UGCMediakits (United States), processes that data on the merchant’s behalf to provide PreStockIt. Where the merchant acts for another controller, the merchant confirms that controller has authorized this appointment. The operator will act as a subprocessor in that case.\n\nThe parties’ instructions consist of this agreement, the merchant’s authorized app settings and lawful written directions. The operator will promptly flag instructions it believes violate applicable data protection law and suspend the affected action until resolved. If the law requires other processing, the operator will inform the merchant beforehand unless prohibited. This agreement controls conflicting service terms for personal data. Mandatory transfer terms take precedence.",
      ],
      [
        "2. Scope and duration",
        "The operator collects, matches, stores, retrieves, transmits and deletes the following information during service and the limited return or deletion period in section 8.\n\n- Shoppers requesting alerts provide an email address. The app associates it with the store, product variant, request time, a lookup value, removal code, delivery status and retries to send one requested restock message.\n- For preorder customers the app uses order identifiers, test indicators, quantities and selling plan information to report units and distinguish test purchases. For delayed preorders it checks fulfillment schedules and item details, retrieves the Shopify order email and sends a transactional notice with the order number, items and dates. When a buyer uses the “Manage or cancel your preorder” link, the app reads the order from Shopify, cancels the preorder items, refunds them to the original payment method through Shopify and records the order identifier, the request and its outcome. Shopify handles payment. The merchant must not send card details to the operator.\n- Privacy requests may include customer and request identifiers, email and relevant order identifiers for access and deletion. Merchant personnel provide store identifiers, permissions and support correspondence for administration and assistance.\n\nTo document acceptance we store the shop domain, Shopify owner ID, document version, acceptance text and time in an encrypted receipt until uninstall or shop erasure. Contact support@example.test for assistance.\n\nThe merchant is responsible for lawful instructions, notices, required permissions and relaying withdrawals. The operator will honor communicated choices and use the information only for these purposes. It will not sell or share it for targeted advertising, combine unrelated merchant profiles, send marketing or make decisions with legal or similarly significant effects about shoppers.",
      ],
      [
        "3. Confidentiality and security",
        "The operator will restrict access to authorized people under confidentiality obligations, train them, review access and revoke it when no longer needed. It will separate stores, authenticate requests, verify webhook signatures, encrypt personal data in transit and at rest including backups, protect keys separately, restrict exports to verified recipients, test recovery and periodically evaluate safeguards. The operator will document safeguards and promptly notify the merchant if it can no longer meet its obligations.",
      ],
      [
        "4. Providers and international processing",
        "The merchant grants general written authorization for Railway to host application data and backups and Resend to deliver requested restock alerts and transactional preorder delay notices using recipient addresses and message content. Shopify provides the store, checkout and app platform under the merchant’s relationship with Shopify. The operator will maintain a current list of processing locations and providers and make it available on request.\n\nThe operator will give at least 30 days’ written notice of added or replacement subprocessors. The merchant may object on reasonable data protection grounds during that period. The parties will seek a workable alternative. If none is available, the merchant may terminate the affected service before the change. The operator will impose equivalent written obligations on each subprocessor and remain responsible for its performance.\n\nThe operator will document each restricted transfer and put required safeguards in place before transfer. Where required, the parties must complete applicable transfer clauses, annexes and risk assessments before enabling processing. This document alone does not establish a transfer mechanism.",
      ],
      [
        "5. Requests and oversight",
        "The operator will promptly forward direct shopper requests to the merchant and respond only as authorized or legally required. It will assist with access, correction, deletion, restriction, portability, objections, security assessments, impact assessments and regulator consultations, taking account of the processing and information available. The merchant may direct reasonable steps to stop and remedy unauthorized use.",
      ],
      [
        "6. Incidents",
        "The operator will notify the merchant’s designated contact without undue delay after becoming aware of a personal data breach. It will describe the incident, affected categories and approximate counts where known, expected consequences, response contact and mitigation. It will provide updates as facts emerge, contain the incident, preserve relevant evidence and cooperate with notifications. The merchant directs communications to shoppers and authorities unless law requires otherwise.",
      ],
      [
        "7. Accountability",
        "The operator will provide information reasonably needed to demonstrate compliance and permit audits and inspections by the merchant or its independent auditor under confidentiality protections. The parties will coordinate timing and scope to protect other stores. Urgent incidents and regulator requests take priority. The operator will address identified deficiencies and document corrective action.",
      ],
      [
        "8. Retention, return and deletion",
        "The retention schedule appears in “How long records remain” in the accompanying Privacy Policy. The operator will retain data only while necessary under that schedule, act on verified deletion instructions and document completion. The merchant should request any return before uninstalling because Shopify uninstall events can delete live records. At the merchant’s choice the operator will securely return then delete, or directly delete, personal data and copies after services end. Where law requires retention, it will isolate the affected records, restrict processing to that obligation and delete them when it ends.\n\nBackups awaiting expiry must remain isolated from normal use. The operator will reapply erasures before returning restored data to service. On request it will confirm deletion in writing.",
      ],
    ],
  ],
];
export function acceptanceReview(qa = false) {
  const version = "2026-12-26.1";
  const statement = qa
    ? "I’m testing acceptance for this store. This does not create a contract."
    : "I am authorized to bind this merchant. I agree to the Terms of Service and Data Processing Agreement and acknowledge the Privacy Policy.";
  const bundle = { version, qa, statement, documents: merchantDocuments };
  const revision = digest(JSON.stringify(bundle));
  return { bundle, revision };
}
function electronicGate(env, d, v) {
  const qa = env.ACCEPTANCE_MODE === "test";
  if (
    env.SIGNUDOC_MODE ||
    (qa
      ? env.NODE_ENV !== "staging"
      : env.NODE_ENV !== "production" || env.ACCEPTANCE_MODE !== "live")
  )
    throw Error("Invalid acceptance mode");
  const { bundle, revision } = acceptanceReview(qa);
  if (!qa && env.APPROVED_AGREEMENT_SHA256 !== revision)
    throw Error("Review merchant documents before activation");
  d.run(`CREATE TABLE IF NOT EXISTS agreements(
 shop TEXT NOT NULL, revision TEXT NOT NULL, attempt TEXT NOT NULL UNIQUE,
 started INTEGER NOT NULL, envelope TEXT UNIQUE, evidence TEXT NOT NULL,
 state TEXT NOT NULL, completed INTEGER, PRIMARY KEY(shop,revision))`);
  const state = qa ? "test_accepted" : "accepted";
  const permitted = (shop) => !qa || shop === "themelizard.myshopify.com";
  function verifiedReceipt(shop, revision) {
    if (!permitted(shop)) return;
    const row = d.one(
      "SELECT evidence,completed FROM agreements WHERE shop=? AND revision=? AND state=?",
      shop,
      revision,
      state,
    );
    if (!row) return;
    v.audit(shop, "acceptance_verification");
    const proof = v.open(shop, row.evidence);
    if (
      proof.shop !== shop ||
      proof.bundle?.qa !== qa ||
      (proof.generation &&
        proof.generation !== installation(shop)?.generation) ||
      proof.revision !== revision ||
      proof.at !== row.completed ||
      !Number.isSafeInteger(proof.at) ||
      !proof.ownerId ||
      digest(JSON.stringify(proof.bundle)) !== revision
    )
      return;
    // Never return the owner ID, the raw proof or the vault envelope to the UI.
    return { shop, revision, completed: row.completed, ...proof.bundle };
  }
  const receipt = (shop) => verifiedReceipt(shop, revision);
  const accepted = (shop) => Boolean(receipt(shop));

  // Routine revisions must not turn a store-wide login check into a veto
  // over previously authorized orders. Historical grants are explicitly
  // reviewed per document hash. No wildcard, QA-to-live or legacy fallback.
  // A cutoff is exclusive. Even a delayed webhook may establish an
  // existing obligation, but a stale checkout after the cutoff may not.
  const cutoffs = z
    .record(z.string().regex(/^[a-f0-9]{64}$/), z.iso.datetime())
    .parse(JSON.parse(env.CONTINUING_CANCELLATION_REVISIONS || "{}"));
  const continuing = new Map(
    Object.entries(cutoffs).map(([id, until]) => [id, Date.parse(until)]),
  );
  const grant = merchantDocuments[0][1].find(
    ([heading]) => heading === "Buyer cancellations and refunds",
  );
  function authorizedReceipt(shop, hash) {
    if (hash !== revision && !continuing.has(hash)) return;
    const proof = verifiedReceipt(shop, hash);
    // An earlier bundle must contain the reviewed delegation verbatim.
    if (
      grant &&
      proof?.documents?.[0]?.[1]?.some(
        ([heading, body]) => heading === grant[0] && body === grant[1],
      )
    )
      return proof;
  }
  function atOrder(shop, placed) {
    const row = d.one(
      "SELECT revision FROM agreements WHERE shop=? AND state=? AND completed<=? ORDER BY completed DESC, revision LIMIT 1",
      shop,
      state,
      placed,
    );
    if (
      !row ||
      (row.revision !== revision && !(placed < continuing.get(row.revision)))
    )
      return;
    return authorizedReceipt(shop, row.revision);
  }
  const installation = (shop) =>
    d.one("SELECT generation,installed FROM installations WHERE shop=?", shop);
  const binding = (shop, id) =>
    d.one(
      "SELECT proof FROM cancellation_authority WHERE shop=? AND order_id=?",
      shop,
      id,
    );
  function covers(shop, id) {
    const row = binding(shop, id);
    if (!row) return false;
    const saved = v.open(shop, row.proof);
    const active = installation(shop);
    if (
      !active ||
      saved.generation !== active.generation ||
      saved.order !== id ||
      saved.shop !== shop ||
      saved.qa !== qa ||
      !Number.isSafeInteger(saved.placed) ||
      saved.placed < (active.installed || 0)
    )
      return false;
    const proof = atOrder(shop, saved.placed);
    return Boolean(
      proof &&
      proof.revision === saved.revision &&
      proof.completed === saved.accepted,
    );
  }
  const cancellationAuthority = {
    covers,
    canServe(shop) {
      return [revision, ...continuing.keys()].some((id) =>
        Boolean(authorizedReceipt(shop, id)),
      );
    },
    // Called only after Shopify identifies an app-owned preorder. Bind the
    // transaction to Shopify's creation time, never the receipt of delayed
    // mail, a browser-provided date or the merchant's latest login.
    bind(shop, id, order) {
      if (
        !/^[1-9]\d{0,23}$/.test(id) ||
        order?.id !== "gid://shopify/Order/" + id ||
        (qa && order.test !== true)
      )
        return false;
      const placed = Date.parse(order.createdAt);
      const active = installation(shop);
      if (
        !active ||
        !Number.isSafeInteger(placed) ||
        placed > Date.now() ||
        placed < (active.installed || 0)
      )
        return false;
      const proof = atOrder(shop, placed);
      if (!proof || proof.completed < (active.installed || 0)) return false;
      const evidence = {
        shop,
        order: id,
        generation: active.generation,
        placed,
        qa,
        revision: proof.revision,
        accepted: proof.completed,
      };
      d.run(
        "INSERT OR IGNORE INTO cancellation_authority(shop,order_id,proof,created) VALUES(?,?,?,?)",
        shop,
        id,
        v.seal(shop, evidence),
        Date.now(),
      );
      return covers(shop, id);
    },
  };
  function handle(shop, staff, action, body) {
    if (!permitted(shop)) throw Error("Wrong shop");
    const owner = staff.owner;
    const stale =
      action === "agreementStart" &&
      (body.authorized !== true ||
        body.revision !== revision ||
        body.reviewedShop !== shop);
    if (
      action === "agreementStart" &&
      owner &&
      /^\d+$/.test(owner.id) &&
      !stale &&
      !accepted(shop)
    ) {
      const at = Date.now();
      d.run(
        "INSERT INTO agreements(shop,revision,attempt,started,evidence,state,completed) VALUES(?,?,?,?,?,?,?)",
        shop,
        revision,
        randomUUID(),
        at,
        v.seal(shop, {
          shop,
          revision,
          at,
          ownerId: owner.id,
          bundle,
          generation: installation(shop)?.generation,
        }),
        state,
        at,
      );
    }
    return {
      agreement: accepted(shop)
        ? { state: "completed" }
        : {
            ...bundle,
            shop,
            revision,
            canSign: !!owner,
            stale,
            state: "ready",
          },
    };
  }
  return {
    accepted,
    receipt,
    cancellationAuthority,
    forShop: (shop) => (permitted(shop) ? { handle, revision } : undefined),
  };
}
