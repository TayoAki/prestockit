// Talks to features/channels/pos.js. Kept free of UI so that it can be
// tested with plain Node (features/channels/pos-extension.test.mjs).
//
// The session token is the only credential. It is a short-lived Shopify ID
// token for the signed-in staff account; the server takes the shop from it.

/** @param {string} value */
export const validEmail = (value) =>
  /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(value.trim());

/**
 * @param {{session:{getSessionToken:()=>Promise<string|undefined>}}} shopify
 * @param {string} backend
 * @param {"offer"|"alert"|"handoff"|"link"} path
 * @param {Record<string,unknown>} body
 * @param {typeof fetch} [send]
 * @returns {Promise<{ok:boolean,status:number,data:any}>}
 */
export async function call(shopify, backend, path, body, send = fetch) {
  if (!/^https:\/\/[a-z0-9.-]+$/.test(backend))
    return { ok: false, status: 0, data: { error: "config" } };
  // undefined: the signed-in account has no permission for this app.
  let token;
  try {
    token = await shopify.session.getSessionToken();
  } catch {
    return { ok: false, status: 401, data: { error: "session" } };
  }
  if (!token) return { ok: false, status: 401, data: { error: "session" } };
  try {
    const response = await send(backend + "/f/channels/pos/" + path, {
      method: "POST",
      mode: "cors",
      // No cookies. The bearer token is the whole identity.
      credentials: "omit",
      redirect: "error",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      // An empty or non-JSON body is reported by status alone.
    }
    // A login page, proxy error or malformed 2xx must never be displayed
    // as a successful registration or a sent preorder link.
    const confirmed =
      path === "offer"
        ? response.status === 200 &&
          ["none", "waitlist", "preorder"].includes(data?.state)
        : path === "alert"
          ? response.status === 202 && data?.accepted === true
          : path === "link"
            ? response.status === 200 &&
              typeof data?.url === "string" &&
              data.url.startsWith(backend + "/f/channels/h/") &&
              /^[A-Za-z0-9_-]{16}$/.test(
                data.url.slice((backend + "/f/channels/h/").length),
              ) &&
              data.qr === data.url.replace("/h/", "/q/") + ".png"
            : (response.status === 200 && data?.state === "sent") ||
              (response.status === 202 && data?.state === "pending");
    return {
      ok: response.ok && !response.redirected && confirmed,
      status: response.status,
      data,
    };
  } catch {
    return { ok: false, status: 0, data: { error: "offline" } };
  }
}

// Which translated message explains a failed call.
/** @param {{status:number,data:any}} result */
export function failure(result) {
  const code = result.data?.error;
  if (code === "config") return "error.config";
  if (code === "offline" || result.status === 0) return "error.offline";
  if (result.status === 401) return "error.session";
  if (code === "test_inbox") return "error.testInbox";
  if (code === "mail") return "error.mail";
  if (code === "unavailable") return "error.unavailable";
  if (result.status === 429) return "error.limit";
  if (result.status === 400)
    return code === "quantity" ? "error.quantity" : "error.email";
  return "error.generic";
}

// A v4 UUID for the idempotency key of one emailed link. POS runs the
// extension in a worker where crypto.randomUUID may be missing.
export function newKey(random = () => Math.random()) {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return "xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx".replace(/x/g, () =>
    Math.floor(random() * 16).toString(16),
  );
}

// The quantity staff typed, as a whole number from 1 to 99, or null.
/** @param {unknown} value */
export function quantityOf(value) {
  const text = String(value ?? "").trim();
  if (!/^[1-9]\d?$/.test(text)) return null;
  return Number(text);
}

// Where and by whom the hand-off was made, for attribution of the online
// order: the POS location of the device and the staff member pinned in
// (POS Session API: currentSession.locationId, staffMember). Both are
// optional, and the server authorizes nothing from them.
/** @param {any} shopify */
export function attribution(shopify) {
  const id = (/** @type {unknown} */ value) =>
    /^\d{1,20}$/.test(String(value ?? "")) ? String(value) : undefined;
  const location = id(shopify?.session?.currentSession?.locationId);
  const staff = id(shopify?.session?.staffMember?.value?.id);
  return {
    ...(location ? { location } : {}),
    ...(staff ? { staff } : {}),
  };
}
