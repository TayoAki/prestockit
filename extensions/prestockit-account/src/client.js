// Request logic and screen state for the "Manage preorder" block.
// Plain module: no Preact, no Shopify globals, so it runs under node --test
// with a fake fetch.
//
// Server contract (features/cancellation, built by another team):
//   POST {app URL}/f/cancellation/account/status
//   POST {app URL}/f/cancellation/account/cancel
//   Authorization: Bearer <customer account session token>
//   body {"orderId":"gid://shopify/Order/<n>"}
// The contract is exercised against the real server in
// features/_wiring/account-extension.test.mjs.
//
// The server decides who may see or cancel an order from the session token.
// Nothing here is an authorization check, and the token is never stored,
// logged or put in a URL.

const ORDER = /^gid:\/\/shopify\/Order\/\d{1,20}$/;
const CANCEL_STATES = [
  "cancelled",
  "already_cancelled",
  "ineligible",
  "pending",
];
const LIMIT = 100_000; // response bytes we are willing to parse

/**
 * The origin to call, or null when the build is not configured.
 * @param {unknown} value
 * @returns {string|null}
 */
export function appOrigin(value) {
  if (typeof value !== "string" || /REPLACE_ME/i.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password) return null;
  if (url.pathname !== "/" || url.search || url.hash) return null;
  return url.origin;
}

/** @param {unknown} value */
function httpsUrl(value) {
  if (typeof value !== "string" || value.length > 2000) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

/** @param {unknown} value */
function reasonCode(value) {
  return typeof value === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(value)
    ? value
    : null;
}

/** @param {unknown} value */
function shipDate(value) {
  if (typeof value !== "string") return null;
  const day = /^(\d{4}-\d{2}-\d{2})(?:T[\d:.]+(?:Z|[+-]\d{2}:\d{2}))?$/.exec(
    value,
  );
  if (!day) return null;
  const at = new Date(day[1] + "T12:00:00Z");
  // Round trip, so 2027-02-30 is refused instead of shown as 2 March.
  return !Number.isNaN(at.getTime()) && at.toISOString().startsWith(day[1])
    ? day[1]
    : null;
}

/**
 * @typedef {{title:string, quantity:number, shipDate:string|null}} Line
 * @typedef {{amount:string, currencyCode:string}} Refund
 * @typedef {{eligible:boolean, reason:string|null, lines:Line[], refund:Refund|null, manageUrl:string|null}} Status
 * @typedef {{state:"cancelled"|"already_cancelled"|"ineligible"|"pending", reason:string|null}} Cancelled
 * @typedef {"unconfigured"|"bad_order"|"unauthorized"|"unavailable"|"failed"|"network"|"invalid"} Failure
 */

/**
 * @param {unknown} body
 * @returns {Status|null}
 */
export function parseStatus(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const b = /** @type {Record<string, any>} */ (body);
  if (typeof b.eligible !== "boolean" || !Array.isArray(b.lines)) return null;
  const lines = [];
  for (const item of b.lines.slice(0, 50)) {
    if (!item || typeof item.title !== "string") return null;
    if (!Number.isInteger(item.quantity) || item.quantity < 1) return null;
    lines.push({
      title: item.title.trim().slice(0, 200),
      quantity: item.quantity,
      shipDate: shipDate(item.shipDate),
    });
  }
  let refund = null;
  if (b.refund && typeof b.refund === "object") {
    const amount = String(b.refund.amount ?? "");
    if (
      /^\d{1,12}(\.\d{1,4})?$/.test(amount) &&
      /^[A-Z]{3}$/.test(b.refund.currencyCode)
    )
      refund = { amount, currencyCode: b.refund.currencyCode };
  }
  return {
    eligible: b.eligible,
    reason: reasonCode(b.reason),
    lines,
    refund,
    manageUrl: httpsUrl(b.manageUrl),
  };
}

/**
 * @param {unknown} body
 * @returns {Cancelled|null}
 */
export function parseCancel(body) {
  if (!body || typeof body !== "object") return null;
  const b = /** @type {Record<string, any>} */ (body);
  if (!CANCEL_STATES.includes(b.state)) return null;
  return { state: b.state, reason: reasonCode(b.reason) };
}

/**
 * @param {{
 *   appUrl: unknown,
 *   fetch: typeof fetch,
 *   getToken: () => Promise<string>,
 *   timeoutMs?: number,
 * }} options
 */
export function createClient({ appUrl, fetch, getToken, timeoutMs = 15000 }) {
  const origin = appOrigin(appUrl);

  /**
   * @template T
   * @param {"status"|"cancel"} path
   * @param {unknown} orderId
   * @param {(body: unknown) => T|null} parse
   * @returns {Promise<{ok:true, data:T}|{ok:false, error:Failure}>}
   */
  async function post(path, orderId, parse) {
    if (!origin) return { ok: false, error: "unconfigured" };
    if (typeof orderId !== "string" || !ORDER.test(orderId))
      return { ok: false, error: "bad_order" };
    let token;
    try {
      token = await getToken();
    } catch {
      token = "";
    }
    // No token means nothing was sent, so nothing can have happened.
    if (typeof token !== "string" || !token)
      return { ok: false, error: "unauthorized" };
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const res = await fetch(`${origin}/f/cancellation/account/${path}`, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ orderId }),
        signal: abort.signal,
      });
      if (res.status === 401 || res.status === 403)
        return { ok: false, error: "unauthorized" };
      // 404 is how a server with the feature switched off answers.
      if (res.status === 404) return { ok: false, error: "unavailable" };
      // A refusal may carry a normal body ({state:"ineligible"}), so 409 and
      // 422 are read like a success. Everything else is a failure.
      if (!res.ok && res.status !== 409 && res.status !== 422)
        return { ok: false, error: "failed" };
      const text = await res.text();
      if (text.length > LIMIT) return { ok: false, error: "invalid" };
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        return { ok: false, error: "invalid" };
      }
      const data = parse(body);
      return data ? { ok: true, data } : { ok: false, error: "invalid" };
    } catch {
      return { ok: false, error: "network" };
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    configured: origin !== null,
    /** @param {unknown} orderId */
    status: (orderId) => post("status", orderId, parseStatus),
    /** @param {unknown} orderId */
    cancel: (orderId) => post("cancel", orderId, parseCancel),
  };
}

/**
 * True when a line on the page was bought with a selling plan. Only a hint:
 * it decides whether a signed-out buyer is asked to sign in, never whether to
 * ask the server, because the server alone knows which lines are PreStockIt
 * preorders.
 * @param {unknown} lines
 */
export function hasPlanLine(lines) {
  return (
    Array.isArray(lines) &&
    lines.some((line) => Boolean(line?.merchandise?.sellingPlan))
  );
}

// Reason codes the block has its own sentence for. Anything else gets the
// general "can no longer be cancelled here" text. Keys live in locales/*.json
// under "reason".
export const REASONS = [
  "fulfilled",
  "refunded",
  "window_closed",
  "try_again",
  "unavailable",
];
// Answers to a cancel that changed nothing and may succeed on a new attempt
// (a throttle, a balance charge in flight, a refusal by Shopify). The order
// is still cancellable, so the buyer is offered another try (the "failed"
// view, then the button again with a notice) and is never sent to the
// store. The portal page shows the same sentence for the same answers.
export const RETRYABLE = ["try_again", "refused"];
const GONE = ["cancelled", "already_cancelled", "order_cancelled"];

/**
 * How to speak about the refund: a known amount, nothing to refund (nothing
 * was charged for these items yet), or an amount the server did not give.
 * @param {Status|null|undefined} status
 * @returns {"amount"|"nothing"|"unknown"}
 */
export function refundKind(status) {
  if (!status?.refund) return "unknown";
  return Number(status.refund.amount) > 0 ? "amount" : "nothing";
}

/** @param {string|null|undefined} reason */
export function reasonKey(reason) {
  if (reason && RETRYABLE.includes(reason)) return "reason.try_again";
  return "reason." + (reason && REASONS.includes(reason) ? reason : "other");
}

/**
 * @typedef {"hidden"|"loading"|"ready"|"confirm"|"working"|"cancelled"|
 *   "already_cancelled"|"pending"|"ineligible"|"failed"|"unconfirmed"|"error"|"signin"} View
 * @typedef {{view:View, status:Status|null, reason:string|null, busy:boolean}} State
 */

/**
 * The screen's state machine. One instance per order.
 *
 * Cancelling is a write that moves money, so:
 *  - it is sent only from the confirm step, once, however often the button
 *    is pressed;
 *  - it is never retried automatically. When the answer is lost
 *    ("unconfirmed") the only action offered is reading the status again.
 *
 * @param {{
 *   client: Pick<ReturnType<typeof createClient>, "status"|"cancel">,
 *   orderId: unknown,
 *   hint?: () => boolean,
 *   preAuthenticated?: () => boolean,
 *   onChange?: (state: State) => void,
 * }} options
 */
export function createManager({
  client,
  orderId,
  hint = () => false,
  preAuthenticated = () => false,
  onChange = () => {},
}) {
  /** @type {State} */
  let state = { view: "hidden", status: null, reason: null, busy: false };
  let sending = false;
  let run = 0;

  /** @param {Partial<State>} next */
  function set(next) {
    state = { ...state, ...next };
    onChange(state);
  }

  async function read() {
    const mine = ++run;
    const was = state.view;
    set(was === "hidden" ? { view: "loading", busy: true } : { busy: true });
    const result = await client.status(orderId);
    if (mine !== run) return; // a newer read or a cancel took over
    if (result.ok) {
      const status = result.data;
      // The server answers from its own record once a cancellation exists:
      // { eligible: false, reason: "cancelled" | "pending", lines: [] }.
      // Those come before the "no preorder line" test below, or a buyer
      // who reloads the page after cancelling would see nothing at all.
      if (GONE.includes(status.reason ?? ""))
        return set({ view: "already_cancelled", status, busy: false });
      if (!status.eligible && status.reason === "pending")
        return set({ view: "pending", status, busy: false });
      if (!status.lines.length)
        return set({ view: "hidden", status: null, busy: false });
      // A cancel that failed earlier and may be tried again leaves the
      // order cancellable: the button stays, with the notice.
      if (!status.eligible && RETRYABLE.includes(status.reason ?? ""))
        return set({ view: "ready", status, reason: "try_again", busy: false });
      if (!status.eligible)
        return set({
          view: "ineligible",
          status,
          reason: status.reason,
          busy: false,
        });
      // The server accepted a cancellation and is still working on it. Stay
      // on that message instead of offering the button again.
      if (was === "pending")
        return set({ view: "pending", status, busy: false });
      return set({ view: "ready", status, reason: null, busy: false });
    }
    if (result.error === "unauthorized")
      return set({
        view: preAuthenticated() && hint() ? "signin" : "hidden",
        status: null,
        reason: null,
        busy: false,
      });
    if (["unconfigured", "bad_order", "unavailable"].includes(result.error))
      return set({ view: "hidden", status: null, reason: null, busy: false });
    // "network" or "failed" from here on. Lost answers after a cancel keep
    // their own message, and a failed re-read from the sign-in prompt keeps
    // the prompt.
    if (was === "unconfirmed" || was === "pending" || was === "signin")
      return set({ view: was, busy: false });
    // Otherwise an error is shown only once this order's preorder has been on
    // screen. A first read that fails stays hidden, whatever the order looks
    // like: a browser reports a cross-origin answer without CORS headers (the
    // server's plain 404 while the feature flag is off or not deployed) and a
    // request blocked because network access is not approved as the same
    // TypeError as a dropped connection, and a selling-plan line may belong
    // to another app. None of those may put a critical banner on the page.
    set({ view: state.status ? "error" : "hidden", busy: false });
  }

  return {
    state: () => state,
    /** First read. Safe to call again; later calls re-read. */
    load: read,
    /** Read the status again from an end state. Never sends a cancel. */
    refresh() {
      if (sending || state.busy) return Promise.resolve();
      return read();
    },
    ask() {
      if (state.view === "ready" && !state.busy) set({ view: "confirm" });
    },
    back() {
      if (state.view === "confirm") set({ view: "ready" });
    },
    async confirm() {
      if (sending || state.view !== "confirm") return;
      sending = true;
      run++; // drop any status read still in flight
      set({ view: "working", busy: true });
      try {
        const result = await client.cancel(orderId);
        if (result.ok) {
          const { state: outcome, reason } = result.data;
          // Nothing was changed and the preorder is still cancellable: the
          // buyer is offered another try (a new read, then the button with
          // a notice), never "contact the store".
          if (outcome === "ineligible" && RETRYABLE.includes(reason ?? ""))
            return set({ view: "failed", reason, busy: false });
          return set({ view: outcome, reason, busy: false });
        }
        if (result.error === "unauthorized")
          // Refused before anything was done. Signing in is the way forward.
          return set({
            view: preAuthenticated() ? "signin" : "error",
            status: null,
            reason: null,
            busy: false,
          });
        if (result.error === "unavailable")
          return set({
            view: "hidden",
            status: null,
            reason: null,
            busy: false,
          });
        set({ view: "unconfirmed", busy: false });
      } finally {
        sending = false;
      }
    },
  };
}
