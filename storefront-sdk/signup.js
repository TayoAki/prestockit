// Server-only client for the PreStockIt public API (docs/api.md). Use it
// from a Hydrogen loader or action, or any server route of a custom
// storefront. The API key is a secret: this module refuses to run in a
// browser. No storage, no logging and no automatic retries.
export class RestockApiError extends Error {
  constructor(code) {
    super("PreStockIt: " + code);
    this.name = "RestockApiError";
    this.code = code;
  }
}

const check = (valid, code = "unavailable") => {
  if (!valid) throw new RestockApiError(code);
};
const numeric = (value) => {
  const id =
    typeof value === "string"
      ? value.replace(/^gid:\/\/shopify\/ProductVariant\//, "")
      : value;
  check(typeof id === "string" && /^[1-9]\d{0,23}$/.test(id), "invalid_input");
  return id;
};
const receipt = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const only = (input, fields) =>
  check(
    input !== null &&
      typeof input === "object" &&
      Object.keys(input).every((key) => fields.includes(key)),
    "invalid_input",
  );
const modes = ["preorder", "alert", "native", "blocked", "unmanaged"];
const refusals = {
  400: "invalid_input",
  401: "unauthorized",
  403: "forbidden",
  409: "alert_unavailable",
  429: "rate_limited",
};

function variant(row, id, now) {
  check(
    row?.id === id &&
      row.gid === "gid://shopify/ProductVariant/" + id &&
      (row.productId === null ||
        (typeof row.productId === "string" &&
          /^[1-9]\d{0,23}$/.test(row.productId))) &&
      modes.includes(row.mode) &&
      typeof row.waitlist?.enabled === "boolean" &&
      typeof row.waitlist.open === "boolean" &&
      (!row.waitlist.open || row.waitlist.enabled) &&
      Number.isSafeInteger(row.waitlist.count) &&
      row.waitlist.count >= 0 &&
      (row.mode === "preorder"
        ? row.offer !== null && typeof row.offer === "object"
        : row.offer === null),
  );
  const offer = row.offer;
  if (offer) {
    check(
      typeof offer.expectedShipDate === "string" &&
        /^\d{4}-\d\d-\d\d$/.test(offer.expectedShipDate),
    );
    const dispatch = Date.parse(offer.expectedShipDate + "T12:00Z");
    check(
      row.productId !== null &&
        typeof offer.sellingPlanId === "string" &&
        /^gid:\/\/shopify\/SellingPlan\/[1-9]\d{0,23}$/.test(
          offer.sellingPlanId,
        ) &&
        dispatch > now &&
        new Date(dispatch).toISOString().slice(0, 10) ===
          offer.expectedShipDate &&
        (offer.endsAt === null ||
          (typeof offer.endsAt === "string" &&
            Date.parse(offer.endsAt) > now &&
            new Date(offer.endsAt).toISOString() === offer.endsAt)),
    );
  }
  return {
    variantId: id,
    productId: typeof row.productId === "string" ? row.productId : null,
    mode: row.mode,
    offer: offer
      ? {
          sellingPlanId: offer.sellingPlanId,
          expectedShipDate: offer.expectedShipDate,
          endsAt: offer.endsAt,
        }
      : null,
    waitlist: {
      enabled: row.waitlist.enabled,
      open: row.waitlist.open,
      count: row.waitlist.count,
    },
  };
}

/** options: { apiUrl, apiKey, fetch? }. apiUrl is the base shown beside the
 * key in the PreStockIt admin, ending in /f/public-api/v1. */
export function createRestockClient(options) {
  check(typeof document === "undefined", "server_only");
  only(options, ["apiUrl", "apiKey", "fetch"]);
  const { apiUrl, apiKey } = options;
  const transport = options.fetch ?? globalThis.fetch;
  let base;
  try {
    base = new URL(apiUrl);
  } catch {
    check(false, "invalid_input");
  }
  check(
    base.protocol === "https:" &&
      !base.search &&
      !base.hash &&
      !base.username &&
      !base.password &&
      /\/f\/public-api\/v1\/?$/.test(base.pathname) &&
      typeof apiKey === "string" &&
      /^psk_[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{43}$/.test(apiKey) &&
      typeof transport === "function",
    "invalid_input",
  );
  const root = base.href.replace(/\/$/, "");

  async function call(method, path, body) {
    const write = method === "POST";
    // A lost answer to a write is reported as unconfirmed, never retried here.
    let failure = write ? "write_unconfirmed" : "unavailable";
    try {
      const response = await transport(root + path, {
        method,
        // Not "error": the Workers runtime behind Oxygen throws on that
        // value before sending. A redirect is never followed, so the key
        // goes nowhere else, and the 3xx (or opaque) answer fails below.
        redirect: "manual",
        cache: "no-store",
        headers: {
          Authorization: "Bearer " + apiKey,
          Accept: "application/json",
          ...(write ? { "Content-Type": "application/json" } : {}),
        },
        signal: AbortSignal.timeout(8500),
        ...(write ? { body: JSON.stringify(body) } : {}),
      });
      if (response.redirected) throw Error("Unexpected redirect");
      if (refusals[response.status]) failure = refusals[response.status];
      // 503 is answered before anything is stored.
      else if (response.status === 503) failure = "unavailable";
      if (response.status === (write ? 202 : 200)) {
        const data = await response.json();
        if (data && typeof data === "object" && !Array.isArray(data))
          return data;
      }
    } catch {
      // Never forward transport errors, URLs, keys or request bodies.
    }
    throw new RestockApiError(failure);
  }

  return Object.freeze({
    /** Current state of up to 50 variants, in the order asked. */
    async variantStates(variantIds) {
      check(
        Array.isArray(variantIds) &&
          variantIds.length > 0 &&
          variantIds.length <= 50,
        "invalid_input",
      );
      const ids = variantIds.map(numeric);
      check(new Set(ids).size === ids.length, "invalid_input");
      const data = await call("GET", "/variants?ids=" + ids.join(","));
      check(
        Number.isSafeInteger(data.serverNow) &&
          Array.isArray(data.variants) &&
          data.variants.length === ids.length,
      );
      return ids.map((id, index) =>
        variant(data.variants[index], id, data.serverNow),
      );
    },

    /** Subscribe one buyer to one restock email for one variant. Call it
     * only from the request in which the buyer submitted your form. */
    async requestRestock(input) {
      only(input, [
        "variantId",
        "email",
        "locale",
        "confirmed",
        "previousReceipt",
      ]);
      check(input.confirmed === true, "confirmation_required");
      const { email, locale = "en", previousReceipt } = input;
      const variantId = numeric(input.variantId);
      check(
        typeof email === "string" &&
          email.length <= 254 &&
          /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
          typeof locale === "string" &&
          /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{2,8}){0,2}$/.test(locale) &&
          (previousReceipt === undefined || receipt(previousReceipt)),
        "invalid_input",
      );
      const data = await call("POST", "/restock-signups", {
        variantId,
        email,
        locale,
        confirmed: true,
        ...(previousReceipt ? { previousReceipt } : {}),
      });
      check(
        data.accepted === true && receipt(data.receipt),
        "write_unconfirmed",
      );
      // Keep the buyer's withdrawal capability out of JSON and object
      // spreads, as the browser SDK does. Hand it to the buyer, never log it.
      // confirmationPending: the store uses double opt-in, so the buyer got
      // a confirmation email and the receipt withdraws nothing.
      return Object.freeze(
        Object.defineProperties(
          {},
          {
            receipt: { value: data.receipt },
            confirmationPending: { value: data.confirm === true },
          },
        ),
      );
    },

    /** Withdraw a request with the receipt the buyer was given. */
    async withdrawRestock(input) {
      only(input, ["receipt"]);
      check(receipt(input.receipt), "invalid_input");
      const data = await call("POST", "/restock-signups/withdraw", {
        receipt: input.receipt,
      });
      check(data.accepted === true, "write_unconfirmed");
    },
  });
}
