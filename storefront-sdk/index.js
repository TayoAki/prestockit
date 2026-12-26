// Browser-only ES module for the default PreStockIt Online Store proxy.
// No keys, customer lookup, checkout mutation, storage or automatic retries.
export class StorefrontError extends Error {
  constructor(code) {
    super("PreStockIt: " + code);
    this.name = "StorefrontError";
    this.code = code;
  }
}

const check = (valid, code = "unavailable") => {
  if (!valid) throw new StorefrontError(code);
};
const id = (value) =>
  typeof value === "string" && /^[1-9]\d{0,23}$/.test(value);
const receipt = (value) =>
  typeof value === "string" && /^[A-Za-z0-9_-]{43}$/.test(value);
const time = (value) => Number.isSafeInteger(value) && value > 0;
const modes = ["alert", "native", "blocked", "unmanaged", "preorder"];

function ids(values, limit) {
  check(
    Array.isArray(values) && values.length > 0 && values.length <= limit,
    "invalid_input",
  );
  const unique = [...new Set(values)];
  check(unique.length === values.length && unique.every(id), "invalid_input");
  return unique;
}

async function post(operation, payload) {
  // An absolute URL based on location ignores any <base> in a custom theme.
  check(globalThis.location?.protocol === "https:", "unavailable");
  const url = new URL("/apps/stock-options/" + operation, location.origin);
  const write = operation === "subscribe" || operation === "withdraw";
  let failure = write ? "write_unconfirmed" : "unavailable";
  try {
    const response = await fetch(url, {
      method: "POST",
      mode: "same-origin",
      // Shopify needs its own storefront session on password-gated shops.
      // The proxy strips cookies before forwarding the signed request.
      credentials: "same-origin",
      redirect: "error",
      referrerPolicy: "no-referrer",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(8500),
      body: JSON.stringify(payload),
    });
    if (response.status === 429) failure = "rate_limited";
    if (operation === "subscribe" && response.status === 409)
      failure = "alert_unavailable";
    if (response.status === (write ? 202 : 200) && !response.redirected) {
      if (operation === "withdraw") return;
      const data = await response.json();
      if (data && typeof data === "object" && !Array.isArray(data)) return data;
    }
  } catch {
    // Never forward transport errors, URLs, provider responses or request bodies.
  }
  throw new StorefrontError(failure);
}

// Use server time for deadlines. Network transit consumes the display window.
// Values are display hints only. Never treat an omitted row as a buy signal.
function remaining(start, now, end) {
  check(time(now) && time(end) && end > now);
  return Math.max(
    0,
    Math.floor(Math.min(30000, end - now) - (performance.now() - start)),
  );
}

export async function productBadges(productIds) {
  const products = ids(productIds, 25);
  const start = performance.now();
  const { serverNow, badges } = await post("badges", { version: 2, products });
  check(
    time(serverNow) &&
      Array.isArray(badges) &&
      badges.length <= products.length,
  );
  const expected = new Set(products);
  const rows = [];
  for (const badge of badges) {
    check(
      expected.delete(badge?.product) && typeof badge.partial === "boolean",
    );
    const validForMs = remaining(start, serverNow, badge.ends);
    if (validForMs)
      rows.push({
        productId: badge.product,
        coverage: badge.partial ? "some" : "all",
        validForMs,
      });
  }
  return rows;
}

export async function purchaseOptions(variantIds) {
  const variants = ids(variantIds, 50);
  const start = performance.now();
  const { serverNow, variants: rows } = await post("cart", {
    version: 2,
    variants,
  });
  check(
    time(serverNow) && Array.isArray(rows) && rows.length === variants.length,
  );
  return variants.map((variantId) => {
    const row = rows.find((v) => v?.id === variantId);
    check(modes.includes(row?.mode));
    const { mode, eta, plan, ends } = row;
    if (mode !== "preorder") {
      check(plan == null && eta == null && ends == null);
      return { variantId, mode };
    }
    check(id(plan) && typeof eta === "string" && /^\d{4}-\d\d-\d\d$/.test(eta));
    const dispatch = Date.parse(eta + "T12:00Z");
    check(
      time(dispatch) && new Date(dispatch).toISOString().slice(0, 10) === eta,
    );
    const deadline = ends ?? dispatch;
    check(time(deadline) && deadline <= dispatch);
    const validForMs = remaining(start, serverNow, deadline);
    if (!validForMs) return { variantId, mode: "blocked" };
    return {
      variantId,
      mode,
      sellingPlanId: plan,
      expectedShipDate: eta,
      validForMs,
    };
  });
}

export async function canRequestAlert(variantId) {
  check(id(variantId), "invalid_input");
  // A preorder can also offer a waitlist. Cart mode alone cannot answer this.
  const { mode, mail } = await post("status", { version: 2, id: variantId });
  check(modes.includes(mode) && typeof mail === "boolean");
  check(mode !== "native" || !mail);
  check(mode !== "alert" || mail);
  return mail;
}

let writing = false;
async function buyerAction(input, fields, run) {
  check(
    input &&
      typeof input === "object" &&
      Object.keys(input).every((k) => fields.includes(k)),
    "invalid_input",
  );
  check(
    Object.hasOwn(input, "confirmed") &&
      input.confirmed === true &&
      globalThis.navigator?.userActivation?.isActive === true,
    "confirmation_required",
  );
  check(!writing, "busy");
  writing = true;
  try {
    return await run();
  } finally {
    writing = false;
  }
}

export function requestRestock(input) {
  return buyerAction(
    input,
    ["variantId", "email", "locale", "confirmed", "previousReceipt"],
    async () => {
      const { variantId, email, locale = "en", previousReceipt } = input;
      check(
        id(variantId) &&
          typeof email === "string" &&
          email.length <= 254 &&
          /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
          ["en", "fr", "es"].includes(locale) &&
          (previousReceipt === undefined || receipt(previousReceipt)),
        "invalid_input",
      );
      check(await canRequestAlert(variantId), "alert_unavailable");
      const data = await post("subscribe", {
        id: variantId,
        version: 2,
        email,
        locale,
        previousReceipt,
      });
      check(
        data.accepted === true &&
          data.receiptCurrent === true &&
          receipt(data.receipt),
        "write_unconfirmed",
      );
      // Keep the buyer's capability out of JSON and object spreads. A neutral
      // code is indistinguishable from a fresh one. Keep any original code.
      return Object.freeze(
        Object.defineProperty({}, "receipt", { value: data.receipt }),
      );
    },
  );
}

export function withdrawRestock(input) {
  return buyerAction(input, ["receipt", "confirmed"], async () => {
    const code = input.receipt;
    check(receipt(code), "invalid_input");
    // Withdrawal must still work after stock returns or enrollment is disabled.
    await post("withdraw", { receipt: code });
  });
}
