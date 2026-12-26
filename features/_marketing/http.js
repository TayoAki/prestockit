// The only door to a marketing provider. Every request from the klaviyo,
// omnisend and mailchimp features goes through request() below, so a test
// replaces one function and nothing can reach the network.
const real = (url, init) => globalThis.fetch(url, init);
let current = real;

// Replace the transport. Returns a function that restores the previous one.
export function setTransport(transport) {
  const prior = current;
  current = transport ?? real;
  return () => {
    current = prior;
  };
}

// One provider call, classified. The result never carries a provider error
// body, because those can echo a buyer's address:
//   { kind: "ok", status, data }   2xx (data is null when there is no JSON)
//   { kind: "auth", code, status } 401 or 403: the stored key no longer works
//   { kind: "retry", code, after } 429, 408, 409, 425 or 5xx
//   { kind: "uncertain", code }    no response at all (network, timeout)
//   { kind: "failed", code }       any other answer: the request is wrong
// "retry" and "uncertain" may both be sent again, because every write these
// features make is idempotent at the provider (see README.md here).
export async function request({ url, method = "GET", headers = {}, body }) {
  let response;
  try {
    response = await current(url, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch {
    return { kind: "uncertain", code: "network" };
  }
  const status = Number(response?.status);
  if (!Number.isInteger(status)) return { kind: "uncertain", code: "network" };
  const code = "http_" + status;
  if (status >= 200 && status < 300) {
    let data = null;
    try {
      data = await response.json();
    } catch {
      // 202 and 204 answers have no body.
    }
    return { kind: "ok", status, data };
  }
  if (status === 401 || status === 403)
    return { kind: "auth", code: "auth", status };
  if ([408, 409, 425, 429].includes(status) || status >= 500) {
    // Klaviyo names the wait in a Retry-After header. Omnisend puts it in
    // the problem body as "retryAfter" (seconds). Only that one number is
    // read from an error body; the rest is discarded unseen.
    let seconds = Number(response.headers?.get?.("Retry-After"));
    if (!(Number.isFinite(seconds) && seconds > 0) && status === 429) {
      try {
        seconds = Number((await response.json())?.retryAfter);
      } catch {
        seconds = 0;
      }
    }
    return {
      kind: "retry",
      code,
      limited: status === 429,
      after:
        Number.isFinite(seconds) && seconds > 0
          ? Math.min(seconds, 3600) * 1000
          : 0,
    };
  }
  return { kind: "failed", code };
}
