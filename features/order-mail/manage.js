// Resolves the buyer's "Manage or cancel your preorder" URL.
//
// The link is owned by the cancellation feature: features/cancellation/link.js
// exports manageLink(ctx, shop, orderId). That module is optional. When it is
// missing, its feature flag is off, or it fails or returns anything but an
// https URL, the answer is null and the caller sends its message without a
// link. Nothing here throws and nothing here logs a buyer value.
import { FeatureError, signLink, verifyLink } from "../../feature-kit.js";

const owner = "cancellation";
const numeric = /^(?:gid:\/\/shopify\/Order\/)?([1-9]\d{0,22})$/;
const safeUrl = /^https:\/\/[^\s<>"']{1,2000}$/;

// Loaded at most once per process. A missing module stays missing until the
// next start, as with every other feature directory. Tests replace
// cancellation.load with a stub and never import the real module.
let cached;
async function load() {
  return (cached ??= Promise.all([
    import("../cancellation/link.js"),
    import("../cancellation/index.js"),
  ])
    .then(([link, index]) => ({
      manageLink: link.manageLink,
      flag: index.default?.flag,
    }))
    .catch(() => null));
}
export const cancellation = { load };

// host needs { d, v, env }. orderId is the numeric order ID or its GID. The
// cancellation module receives the numeric ID as a string, and a context
// whose token helpers are scoped to the cancellation feature, so the link it
// signs is the one its own routes verify.
export async function manageLink(host, shop, orderId) {
  try {
    const id = numeric.exec(String(orderId))?.[1];
    if (!id) return null;
    const module = await cancellation.load();
    if (typeof module?.manageLink !== "function") return null;
    const { env } = host;
    if (module.flag && env[module.flag] !== "1") return null;
    const ctx = {
      ...host,
      feature: owner,
      shop,
      now: Date.now(),
      token: {
        sign: (parts) => signLink(env, owner, parts),
        verify: (parts, signature) => verifyLink(env, owner, parts, signature),
      },
      fail(code, status = 400) {
        throw new FeatureError(code, status);
      },
    };
    const url = await module.manageLink(ctx, shop, id);
    return typeof url === "string" && safeUrl.test(url) ? url : null;
  } catch {
    return null;
  }
}
