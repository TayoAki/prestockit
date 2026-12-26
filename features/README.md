# Feature modules

A feature is **one new directory** here: `features/<name>/index.js`, with its
tests beside it as `features/<name>/*.test.mjs`. The directory is discovered at
startup (sorted by name). Adding a feature touches no shared file.

Loader and runtime: `registry.js`. Shared helpers: `feature-kit.js`. Tests of
the contract itself: `registry.test.mjs`.

## Shared files you must not edit

`server.js`, `db.js`, `admin.html`, every root `*-admin.html`, `Dockerfile`,
`production/Dockerfile`, `.dockerignore`, `registry.js`, `feature-kit.js`,
`package.json`, `package-lock.json`, `shopify.app.example.toml`.

If the contract cannot express what you need, do not work around it in a
shared file. Ask the integrator for a registry change, so every team gets it.

Things only the owner can change, which you report instead of editing:
a new webhook topic or access scope (Partner Dashboard and
`shopify.app.example.toml`), a new npm dependency, and a new environment
variable in the deployment.

## The contract

`index.js` default-exports one object. Only `name` is required. Unknown fields
stop startup, so a typo cannot silently disable a hook.

```js
export default {
  name, // string, must equal the directory name: /^[a-z][a-z0-9-]{0,39}$/
  flag, // env var name, /^[A-Z][A-Z0-9_]{2,63}$/
  migrate(db, { enabled }) {},
  actions: { actionName: { owner, canEdit, canReport, handler(ctx) {} } },
  proxy(router, ctx) {},
  routes(router, ctx) {},
  webhooks: { "orders/cancelled"(ctx, payload, meta) {} },
  erase: { shop(ctx) {}, customer(ctx, payload) {}, order(ctx, orderId) {} },
  expire(ctx) {},
  tick(ctx) {},
  panel: "panel.html",
  load(ctx) {},
  events: { "preorder.cancelled"(ctx, payload) {} },
};
```

### `flag`

With a flag, the feature is **inert unless `env[flag] === "1"`**: no actions,
routes, webhooks, tick, panel or `load`. Three things ignore the flag on
purpose:

- `migrate` always runs, so toggling never meets a missing table.
- `erase` always runs, so data written while the feature was on is still
  purged after it is switched off.
- `expire` always runs, for the same reason.

Every new feature ships with a flag, off by default.

### `migrate(db, { enabled })`

Called at startup with the raw `DatabaseSync` handle, after every built-in
migration, the same way as the `migrateX` functions in `db.js`. It runs on
every start, so use `CREATE TABLE IF NOT EXISTS` and guarded `ALTER TABLE`.
`enabled` says whether the feature's flag is on in this process. A trigger on
a built-in table runs whatever the flag says, so anything it would record
about a buyer must be conditional on a row that `migrate` sets from `enabled`
on every start (see `features/waitlist-import`). With the flag off, the
built-in behaviour must be exactly what it is without the feature.
Prefix your tables with the feature name. Give every table
`shop TEXT NOT NULL REFERENCES stores(shop) ON DELETE CASCADE`: uninstall and
`shop/redact` delete the `stores` row, so the cascade purges it for you.

### `actions`

Admin actions on `POST /admin` (`{ action: "<actionName>", ... }` with the
session token as bearer). Names match `/^[a-z][A-Za-z0-9]{1,63}$/` and must
not collide with a built-in action or another feature (startup throws).
Prefix them with the feature name.

A handler runs only after the same checks the built-in actions get, in this
order: valid session token claims, permitted shop, the serial per-shop lock,
`staffSession`, and the merchant agreement gate (`signing.accepted`). Then:

| Field       | Default | Meaning                                                                              |
| ----------- | ------- | ------------------------------------------------------------------------------------ |
| `owner`     | `false` | `true` requires the verified store owner                                             |
| `canEdit`   | `true`  | Requires product and purchase-option write access. Set `false` for read-only actions |
| `canReport` | `false` | `true` requires order read access                                                    |

A refused caller gets `403 {"error":"staff_access"}`. Feature actions are not
available on the scoped `/admin/plans` endpoint.

`handler(ctx)` may be async. Return a JSON-serializable value (sent with 200)
or `undefined` (204), or write to `ctx.res` yourself. Call
`ctx.fail("code", status)` for a deliberate refusal: the client receives
`{ "error": "code" }`. A thrown `ZodError` becomes 400. Any other error
becomes a bare 502, and only the error class name is logged.

The request body limit is 4 kB. Validate `ctx.body` with zod.

### `proxy(router, ctx)`

Storefront app-proxy routes. `router` is an `express.Router()` mounted at
`/proxy/f/<name>/`, which the storefront reaches at
`https://<shop>/apps/stock-options/f/<name>/...`. Requests arrive only after
the existing HMAC validation, shop check and merchant agreement gate. The
shop is `req.query.shop`. Never take it from the body. `ctx` is the app
context below (no shop). JSON bodies are parsed (4 kB limit). Add your own
`rateLimit` per route, as `server.js` does for `/proxy/subscribe`.

### `routes(router, ctx)`

Public, **unauthenticated** routes mounted at `/f/<name>/` (like the built-in
`/forget/:code` page). Nothing is checked for you: the feature owns its token
verification (`ctx.token`), rate limits, `ctx.permitted(shop)`,
`ctx.accepted(shop)`, a strict `Content-Security-Policy` and
`X-Robots-Tag: noindex`.

### `webhooks`

`{ [topic]: handler(ctx, payload, meta) }`. Handlers run on `POST /hooks` only
after the existing signature validation and shop checks, and after the
built-in handling of the same topic. Several features may handle one topic.
`payload` comes from the existing `webhookPayload()` parser (large IDs stay
exact strings). `meta` is `{ topic, eventId, webhookId, triggeredAt }`.

- A topic that neither the server nor an enabled feature handles still gets 400.
- One handler throwing does not stop the others or the built-in handling,
  but the response becomes 500 so Shopify delivers the event again.
  **Handlers must be idempotent.** Deduplicate on `meta.eventId`.
- Handlers do not hold the per-shop lock. Record the event durably and
  return. Do the Shopify work in `tick`.
- The topic must also be subscribed in the app configuration. Tell the owner.
- For purging data use `erase`, not the `app/uninstalled` webhook: `erase`
  is skipped for a stale uninstall that predates a reinstall.

### `erase`

Privacy hooks, called from the existing handling. They run whether or not the
flag is on, inside the per-shop lock.

- `shop(ctx)`: on `app/uninstalled` and `shop/redact`, after the built-in
  purge. The `stores` row is already gone, so cascading tables are already
  empty. Use this for anything without that foreign key.
- `customer(ctx, payload)`: on `customers/redact`, after the built-in erasure,
  with the signed payload (`payload.customer.id`, `payload.customer.email`).
- `order(ctx, orderId)`: once per distinct numeric ID in
  `payload.orders_to_redact`.

A throwing hook does not stop the others. The webhook then answers 500 and
Shopify retries, so hooks must be idempotent. If your feature stores anything
about a buyer or an order, it needs these hooks, and an `expire` hook that
deletes it once its retention period has passed.

`customers/data_request` is not covered by a hook. A feature that stores
buyer data must tell the integrator, because the export in
`privacy-export.mjs` has to include it.

### `expire(ctx)`

Time-based retention. **Every delete that enforces a retention period belongs
here, not in `tick`.** The worker calls it beside the built-in purge
(`expireRecords` in `db.js`), inside the per-shop lock:

- for every permitted shop, **before** the merchant agreement check, so a
  shop that has not accepted the current revision is still purged;
- whether or not the feature's flag is on;
- before any Shopify or mail request. There is no `ctx.g`. Do not call
  Shopify or send mail from this hook: delete local rows only.

It runs on the first worker pass after start and then about once an hour per
shop. Bound each delete (the built-in purge uses `LIMIT 500` per table) and
return `true` when rows may remain: the next pass (30 seconds later) then
calls every `expire` hook again instead of waiting. Any other return value
means done. Use `ctx.now` as the clock and always filter by `ctx.shop`.

A throw is logged by class name, counted as a worker failure, retried on the
next pass and does not stop the other features or the rest of the pass. The
hook must be idempotent.

The same step purges `feature_mail` rows older than 30 days for you.

### `tick(ctx)`

Enabled features normally run once per shop on every worker pass (30 seconds),
after the built-in steps, inside the per-shop lock, with `ctx.g` as an
offline-token GraphQL reader. For a shop that has not accepted the merchant
agreement only a feature that declares `ungated: true` runs, which only buyer
cancellation does. If such a shop holds a verified continuing grant, `cancellation`,
`order-mail` and `deposits` run instead with `ctx.existingOrdersOnly` set to `true`.
They can service cancellations and confirmations and check payments
already in flight. They cannot start a new collection. See the
[order eligibility checks](../docs/verification/cancellation-rollover.md).

Use `expire` for scheduled deletion because disabled features never tick.
A throw is logged by class name, counted as a worker
failure (three failing passes in a row turn `/health` to 503) and does not
stop other features. Bound the work per pass and continue on the next one.

### `events` and `ctx.emit`

How one feature tells the others that something happened, without importing
them. `ctx.emit(shop, topic, payload)` calls the `events[topic]` handler of
every **other enabled** feature and returns how many it reached. A feature
whose flag is off, or that is not installed, hears nothing, so the emitter
needs no flag check and no guard for a missing table. `server.js` has the
same function for built-in code (`features.emit`).

- Topics match `/^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/`, for example
  `preorder.cancelled`.
- A handler gets a shop context and the payload. It must be synchronous and
  only record: write rows, mark something for a read, and return. Do the
  Shopify or mail work in `tick`. It may run inside another feature's
  transaction-free code path at any moment, so never call `d.atomic` around
  an `emit`, and never `await` in the emitting code between deciding and
  emitting.
- `ctx.serial` in a handler is the real per-shop lock: work started with it
  waits until the emitting code has released the lock.
- A handler that throws (or rejects) is logged by class name and dropped. It
  never affects the emitter or the other listeners.
- Delivery is in-process and at most once. The emitter makes it exactly once
  by marking its own row before emitting (see `announce` in
  `features/cancellation/engine.js`). Handlers must still be idempotent.
- Payloads carry IDs, counts and times. Never a buyer's address, name or
  order number.

| Topic                | Emitted by      | Payload                                      | Listeners                                      |
| -------------------- | --------------- | -------------------------------------------- | ---------------------------------------------- |
| `preorder.cancelled` | `cancellation`  | `{ orderId, whole, units, source, request }` | `deposits`, `quantity-caps`, `flow`, `klaviyo` |
| `cap.reached`        | `quantity-caps` | `{ variantId, cap, units }`                  | `flow`                                         |
| `alert.sent`         | `sms`           | `{ channel, key, variantId, segments, at }`  | `plans`, `flow`                                |
| `confirmation.sent`  | `sms`           | the same                                     | none yet                                       |
| `sale.recovered`     | `attribution`   | `{ at }`                                     | `milestones`                                   |

A feature that needs an _answer_ from another one (not a notification)
imports a small synchronous function from it that is safe when the other
feature's tables are missing: `cancelling(d, shop, orderId)` in
`features/cancellation/engine.js`, `collecting(d, shop, orderId)` in
`features/deposits/collect.js`, `marketingConsent(d, shop, recipient)` in
`features/_marketing/consent.js`, and `wholesaleLines(d, shop, orderId)` and
`wholesaleUnits(d, shop, variant, since)` in `features/channels/units.js`
(the lines and units of wholesale preorders, which carry no selling plan).
`channels` also listens to `preorder.cancelled`, to end the wholesale
preorder of a cancelled order.

### Plan tiers

Which plan a capability needs is declared in one place,
`features/plans/gates.js` (`FEATURE_TIERS`), not in the feature. Every
feature directory must have an entry there. With `FEATURE_PLANS=1` the
registry checks it before an action handler runs and answers
`409 {"error":"plan_required","tier","capability"}`. Only actions that
switch a capability on are listed. Nothing that is already running is ever
gated.

### `panel` and `load(ctx)`

`panel` is the filename of an HTML fragment in the feature directory
(`/^[a-z0-9][a-z0-9-]*\.html$/`). It is read at startup and appended to the
admin shell after the built-in `*-admin.html` fragments. The shell is public
and cached: no shop data, no secrets. Start hidden and reveal from the
renderer below.

The `load` response carries `features: { <name>: true }` for each enabled
feature. If the feature has `load(ctx)`, its returned object replaces `true`.
`ctx` is the action context, so check `ctx.staff` before returning anything
role-specific. A failing `load` yields `{ failed: true }` and never breaks
the dashboard. With no enabled feature the `features` key is absent.

#### Wiring the panel to the dashboard

The panel's inline script (a classic `<script>`, not a module) registers one
renderer under the feature name:

```js
(window.psFeatures ??= {})["<name>"] = (
  parent,
  view,
  data,
  request,
  reload,
) => {};
```

The shell calls it after every successful `load`, and again whenever it
rebuilds the dashboard cards without a new `load` (for example after a draft
is saved), so it must be synchronous, cheap and safe to call repeatedly. It is not called while the agreement
screen or the access-ended screen is showing.

| Argument        |                                                                                                                                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `parent`        | The dashboard's card container. It is emptied before each call, so anything appended here must be appended again on every call. A static section in `panel.html` is not touched: unhide and update it instead |
| `view`          | This feature's entry in `features`: `true`, the object from `load(ctx)`, or `{ failed: true }`                                                                                                                |
| `data`          | The whole `load` response (`shop`, `canEdit`, `billing`, ...). Read only                                                                                                                                      |
| `request(body)` | Async. Posts `{ action, ... }` to `/admin` with a fresh session token and resolves to the JSON result                                                                                                         |
| `reload()`      | Async. Runs a full `load` and redraws, which calls the renderer again with fresh data                                                                                                                         |

Always go through `request` and `reload`. Do not call `shopify.idToken()` or
`fetch("/admin")` yourself: that bypasses the shell's handling of expired
sessions, revoked access and the agreement and billing gates.

A renderer that throws is skipped (the console shows fixed text only) and
the rest of the dashboard still renders.

Rules for an action called through `request`:

- **Return a JSON object.** `request` rejects on an empty body, so an action
  that returns `undefined` (204) looks like a failure in the panel.
- **Do not answer 403 for an ordinary refusal.** Every 403 from `/admin`
  other than the agreement and billing gates ends the session view ("Access
  changed", dashboard hidden until access is rechecked). That is right for
  the built-in `staff_access` role check and wrong for a business rule. Use
  `ctx.fail("code", 409)` or `422`.
- `request` rejects with a generic `Error` for any non-2xx answer. The
  feature's own error code does not reach the panel. When the panel must
  explain a refusal, return it in a 200 object, for example
  `{ ok: false, reason: "sold_out" }`.
- Hide or disable controls from `data.canEdit` and the roles your `load`
  reports, so staff without the role never trigger the 403 above.

## Contexts

**App context** (`proxy`, `routes`):

| Field                                                 |                                                                                                 |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `feature`                                             | The feature name                                                                                |
| `d`                                                   | Database wrapper from `db.js`: `run`, `one`, `all`, `atomic`                                    |
| `v`                                                   | The vault from `db.js`: `seal(shop, data)`, `open(shop, value)`, `audit(shop, purpose, actor)`  |
| `env`                                                 | Environment                                                                                     |
| `mail.send(shop, message, options?)`                  | Transactional email, see below                                                                  |
| `emit(shop, topic, payload)`                          | Tell the other enabled features, see `events` above                                             |
| `token.sign(parts)`, `token.verify(parts, signature)` | HMAC link tokens scoped to this feature                                                         |
| `fail(code, status)`                                  | Throws a `FeatureError`                                                                         |
| `serial(shop, fn)`                                    | Run `fn` inside the per-shop lock. Use it around any Shopify write from a proxy or public route |
| `offline(shop)`                                       | Async. A `graphql(query, variables)` reader using the offline token                             |
| `accepted(shop)`                                      | Merchant agreement accepted (always true when no gate is configured)                            |
| `permitted(shop)`                                     | The environment's shop allowlist                                                                |

**Shop context** (`webhooks`, `erase`, `expire`, `tick`, `load`, `actions`):
the app context plus `shop`, `now`, and `offline()` defaulting to this shop.
In `tick`, `erase`, `expire`, `load` and `actions` the lock is already held,
so `serial(shop, fn)` simply runs `fn`.

- `tick` adds `g` (offline reader) and `existingOrdersOnly` (defaults to `false`).
- `actions` and `load` add `body`, `res`, `staff` (`owner`, `canEdit`,
  `canReport`, `canTagOrders`, `canFulfill`, never the access token), `subject`
  (`claims.sub` as a string), `expires` (session expiry, ms), `revision`
  (accepted agreement revision, if any), `g` (staff-token reader),
  `offline()` (lazy offline reader) and `entitlement()` (lazy billing check
  from `billing.js`).

## Shared helpers. Do not re-implement these

| Need                               | Where                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Send a transactional email         | `ctx.mail.send(shop, { key, to, subject, text, html?, replyTo? })`, implemented by `sendMail` in `feature-kit.js`. `replyTo` is one address for mail to the merchant or the operator; with `options.kind` (a buyer message) it is refused                                                                                                                                  |
| Pause at the plan limit            | `ctx.withinPlan(shop, "alerts")` before storing a NEW alert signup, `ctx.withinPlan(shop, "orders")` before reporting a NEW preorder offer. Refuse the way the route refuses "not available". True without the plans feature                                                                                                                                               |
| Accept an email address for alerts | Ask `signupPolicy(d, env, shop)` and `confirmationNeeded(policy, country, consent)` from `features/signup/core.js` before storing it, and hold the request with `holdSignup` (or `holdSignupRow` when already inside a transaction) when confirmation is needed, so that the shop's double opt-in rule covers every way in. `alert-triggers` and `waitlist-import` do this |
| Seal or open stored data           | `ctx.v` (`vault` in `db.js`). Seal every buyer email, name and address at rest                                                                                                                                                                                                                                                                                             |
| Record access to personal data     | `ctx.v.audit(shop, purpose, actor)`                                                                                                                                                                                                                                                                                                                                        |
| Signed link tokens                 | `ctx.token`, or `signLink` / `verifyLink` in `feature-kit.js` (same style as `alert-link.js`)                                                                                                                                                                                                                                                                              |
| Shopify Admin GraphQL              | `ctx.g`, `ctx.offline()`, built on `graphql()` in `shop.js`                                                                                                                                                                                                                                                                                                                |
| Typed refusals                     | `ctx.fail`, or `FeatureError` in `feature-kit.js`                                                                                                                                                                                                                                                                                                                          |
| Billing                            | `ctx.entitlement()`, or `entitlement()` in `billing.js`                                                                                                                                                                                                                                                                                                                    |

A feature in this repository may also import these directly, for example
`import { FeatureError } from "../../feature-kit.js"`.

### Mail

`ctx.mail.send` posts to Resend with the guarantees of the built-in paths in
`alerts.js` and `delays.js`:

- Intent is recorded in `feature_mail` before the request.
- `key` identifies one logical message per shop and feature. It maps to a
  stable provider idempotency key. An accepted key is never sent again.
  `key` must not contain buyer data. Use a record ID.
- A retry must carry the identical payload. A different one returns
  `"changed"` and is not sent.
- Outside production only `QA_INBOX` can receive mail.
- `feature_mail` stores no address, subject or body.

It resolves to `"accepted"`, `"retry"`, `"uncertain"`, `"failed"`,
`"changed"`, `"blocked"` or `"unavailable"`. On `"retry"` or `"uncertain"`,
call again later with the same input (from `tick`). After about 23 hours an
unresolved message stays `"uncertain"` for good and is not sent again.

These messages do not appear in the built-in mail log (`mail_jobs`) and do
not receive Resend delivery callbacks.

The sender (From and Reply-To) is resolved for the shop by
`resolveSender` in `features/sender/resolve.js`, as on the built-in paths.
Never set `from` yourself.

`options.kind` (`"placed"`, `"delayed"`, `"cancelled"` or `"restock"`) marks a
buyer message. For a shop that chose Klaviyo delivery
(`features/klaviyo`) it is handed to Klaviyo instead of the mail provider,
with the same result vocabulary. Leave it out for mail to the merchant.

## Minimal feature

`features/hello/index.js`:

```js
import { z } from "zod";

const input = z.strictObject({
  action: z.literal("helloSave"),
  greeting: z.string().min(1).max(80),
});

export default {
  name: "hello",
  flag: "FEATURE_HELLO",
  migrate(db) {
    db.exec(`CREATE TABLE IF NOT EXISTS hello_settings(
      shop TEXT PRIMARY KEY REFERENCES stores(shop) ON DELETE CASCADE,
      greeting TEXT NOT NULL)`);
  },
  actions: {
    helloSave: {
      owner: true,
      handler(ctx) {
        const { greeting } = input.parse(ctx.body);
        ctx.d.run(
          `INSERT INTO hello_settings VALUES(?,?)
           ON CONFLICT(shop) DO UPDATE SET greeting=excluded.greeting`,
          ctx.shop,
          greeting,
        );
        return { saved: true };
      },
    },
  },
  proxy(router, ctx) {
    router.post("/greeting", (req, res) => {
      const row = ctx.d.one(
        "SELECT greeting FROM hello_settings WHERE shop=?",
        req.query.shop,
      );
      res.json({ greeting: row?.greeting ?? null });
    });
  },
  load: (ctx) => ({
    greeting:
      ctx.d.one("SELECT greeting FROM hello_settings WHERE shop=?", ctx.shop)
        ?.greeting ?? null,
    owner: Boolean(ctx.staff.owner),
  }),
  panel: "panel.html",
};
```

`features/hello/panel.html`:

```html
<section id="helloPanel" hidden>
  <h2>Hello</h2>
  <p id="helloGreeting"></p>
  <button id="helloReset" type="button">Reset greeting</button>
  <p id="helloStatus" role="status"></p>
</section>
<script>
  (window.psFeatures ??= {})["hello"] = (
    parent,
    view,
    data,
    request,
    reload,
  ) => {
    const el = (id) => document.getElementById(id);
    el("helloPanel").hidden = Boolean(view.failed);
    el("helloGreeting").textContent = view.greeting ?? "";
    // helloSave requires the owner. Anyone else would get a 403.
    el("helloReset").hidden = !view.owner;
    // Assign, do not addEventListener: the renderer runs more than once.
    el("helloReset").onclick = async () => {
      try {
        await request({ action: "helloSave", greeting: "Hello" });
        await reload();
      } catch (error) {
        el("helloStatus").textContent = error.message;
      }
    };
  };
</script>
```

## Testing a feature

Tests are `features/<name>/*.test.mjs` and run with the root `node --test`.
Build the real app with `build(env, createClient, { features })` from
`server.js` and drive it with supertest, as `registry.test.mjs`,
`tag-inbox.test.mjs` and `flow.test.js` do. `options.features` takes the
result of `loadFeatures(directory)`. `options.deliver` replaces `fetch` for
`ctx.mail.send`.

```js
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { build } from "../../server.js";
import { loadFeatures } from "../../registry.js";

const shop = "demo.myshopify.com";
const features = (await loadFeatures(new URL("..", import.meta.url))).filter(
  ({ name }) => name === "hello",
);

function fixture(flag = "1") {
  const env = {
    DB_PATH: ":memory:",
    DATA_KEY: randomBytes(32).toString("base64"),
    APP_URL: "https://test.invalid",
    SHOPIFY_API_KEY: "fixture",
    SHOPIFY_API_SECRET: "fixture",
    FEATURE_HELLO: flag,
  };
  // A fake Shopify client. Nothing here reaches the network.
  const api = {
    session: {
      decodeSessionToken: async () => ({
        sub: "1",
        dest: "https://" + shop,
        iss: "https://" + shop + "/admin",
        exp: Math.ceil(Date.now() / 1000) + 300,
        aud: "fixture",
      }),
    },
    auth: {
      tokenExchange: async () => ({
        session: {
          shop,
          isOnline: true,
          accessToken: "fixture",
          onlineAccessInfo: {
            associated_user: {
              id: "1",
              email: "owner@example.test",
              account_owner: true,
              email_verified: true,
            },
            associated_user_scope:
              "read_inventory,write_products,write_purchase_options,read_orders",
          },
        },
      }),
    },
    webhooks: {
      validate: async ({ rawRequest }) => ({
        valid: rawRequest.get("x-fixture") === "signed",
      }),
    },
    utils: { validateHmac: async (query) => query.get("signature") === "good" },
  };
  const { app, d, work } = build(env, () => api, { features });
  d.run("insert into stores(shop) values(?)", shop);
  const admin = (body) =>
    request(app).post("/admin").set("Authorization", "Bearer t").send(body);
  return { app, d, work, admin };
}

test("hello saves a greeting and serves it to the storefront", async () => {
  const { app, admin } = fixture();
  await admin({ action: "helloSave", greeting: "Hi" }).expect(200);
  await admin({ action: "helloSave", greeting: "" }).expect(400);
  await request(app)
    .post("/proxy/f/hello/greeting?shop=" + shop + "&signature=good")
    .send({})
    .expect(200, { greeting: "Hi" });
});

test("hello is inert with its flag off", async () => {
  const { admin } = fixture("0");
  await admin({ action: "helloSave", greeting: "Hi" }).expect(400);
});
```

Notes:

- To fake Shopify GraphQL, replace `globalThis.fetch` for the test and restore
  it in `t.after`, as `tag-inbox.test.mjs` and `registry.test.mjs` do.
- `NODE_ENV: "staging"` with `ACCEPTANCE_MODE: "test"` turns the merchant
  agreement gate on, for the fixed QA shop `themelizard.myshopify.com` only.
  `registry.test.mjs` shows how to accept it. Without those the gate is off.
- Test every hook you use: the unauthenticated and wrong-role cases of each
  action, the unsigned case of each proxy route and webhook, the flag-off
  case, each `erase` hook, and `expire` (call the returned `work()` with the
  flag off and assert the old rows are gone).
- To test a panel renderer, load the shell in JSDOM as the "admin shell
  hands each enabled feature panel" test in `registry.test.mjs` does.

## Rules

1. **New directory only.** No edits to the shared files listed above.
2. **Validate every body with zod** (`z.strictObject`). Authorize from the
   session (`ctx.staff`, `ctx.shop`), the signed proxy query or a signed
   token, never from a value in the request body.
3. **Record intent before a Shopify write, and never repeat an unconfirmed
   write.** Write a row describing the mutation, send it once, then confirm
   by reading Shopify. If the response is lost, reconcile by reading in
   `tick`. Do not send the mutation again on an uncertain result. See
   `pending_plans` and `recoverPlan` in `shop.js` for the pattern.
4. **Every buyer-facing and merchant-facing string ships in English, French
   and Spanish.** See the `translations` table in `alert-link.js`.
5. **No buyer data in logs**: no email, name, address, order number or
   payload. Log fixed text only. Use `ctx.v.audit` for personal-data access
   and `ctx.v.seal` for personal data at rest.
6. **Feature flag off by default.** The flag turns on only after the
   feature's verification passes.
7. **`node --test` passes** before you hand over. The one known failure
   ("delivery rehearsal only accepts the fixed shop...") needs a private
   fixture and is expected.
8. Run `npx prettier --write` on your files.
