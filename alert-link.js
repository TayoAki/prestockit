import { createHmac, timingSafeEqual } from "node:crypto";
import {
  legacyLocales,
  negotiate,
  pageAttributes,
  pageLocales,
  t,
} from "./features/i18n/t.js";

const uuid = "[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}";
const pattern = new RegExp(
  "^((?:v2-)?" + uuid + ")(?:\\.([A-Za-z0-9_-]{43}))?$",
);

function proof(env, shop, code) {
  return createHmac("sha256", env.DATA_KEY)
    .update(JSON.stringify(["withdraw-email-v2", shop, code]))
    .digest("base64url");
}

// The delivery idempotency key must never authorize removal by itself.
export function privateAlertLink(env, shop, code) {
  return env.APP_URL + "/forget/" + code + "." + proof(env, shop, code);
}

export function authorizedRemoval(d, env, token) {
  if (typeof token !== "string" || token.length > 84) return;
  const match = pattern.exec(token);
  if (!match) return;
  const [, code, signature] = match;
  const row = d.one(
    "select shop,sent,delivery is not null retry from alerts where code=?",
    code,
  );
  if (!row) return;
  if (!signature) {
    // Messages accepted or in flight before v2 can contain bare UUIDs.
    if (!code.startsWith("v2-") && (row.sent != null || row.retry)) return code;
    return;
  }
  const expected = proof(env, row.shop, code);
  if (timingSafeEqual(Buffer.from(expected), Buffer.from(signature)))
    return code;
}

// Fixed strings only. Do not interpolate shop, path, code or buyer data.
// GET, HEAD and POST have the same locale behavior for unknown and used links.
// The strings live in features/i18n/strings/. English, Spanish and French are
// the original reviewed copy. The other languages are offered only while the
// i18n feature is on (FEATURE_I18N=1).
const htmlSafe = (s) =>
  s.replace(
    /[&<>"]/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c],
  );
const page = [
  "withdrawal.title",
  "withdrawal.description",
  "withdrawal.button",
  "withdrawal.keep",
  "withdrawal.done_title",
  "withdrawal.done",
];
export const withdrawalStyle = `
*{box-sizing:border-box}
body{margin:0;background:#f2f6f4;color:#142c36;font:1rem/1.55 system-ui,sans-serif}
main{width:min(29rem,92%);margin:clamp(1.5rem,12vh,7rem) auto;padding:clamp(1rem,6vw,2.5rem);background:white;border:1px solid #cfddd7;border-radius:1.25rem;overflow-wrap:anywhere}
header{color:#12674f;font-weight:700;letter-spacing:-.02em}
h1{font-size:clamp(1.5rem,6vw,2rem);line-height:1.2;letter-spacing:-.03em;margin:1.6rem 0 .8rem}
p{margin:.75rem 0}
form{margin:1.6rem 0 1rem}
button{display:block;width:100%;border:none;border-radius:.65rem;background:#13523f;color:white;padding:.85rem;min-height:48px;cursor:pointer;font:inherit;font-weight:650}
button:hover{background:#0b392b}
button:focus-visible{outline:3px solid #174da7;outline-offset:4px}
small{font-size:.925rem;color:#425859}`;

// `env` is the built application's environment. With it the offered
// languages follow that application's own FEATURE_I18N, however many
// applications one process has built. Without it they follow the most
// recently built one, as before.
export function withdrawalPage(req, res, done, env) {
  const offered = pageLocales(env);
  const lang =
    offered === legacyLocales
      ? req.acceptsLanguages("en", "fr", "es") || "en"
      : negotiate(req, offered);
  const [question, description, button, keep, completed, receipt] = page.map(
    (key) => htmlSafe(t(lang, key)),
  );
  const title = done ? completed : question;
  res.vary("Accept-Language");
  res.set("Content-Language", lang);
  res.send(
    // The wide language list states the text direction too, so a
    // right-to-left language added later renders correctly. The three
    // built-in languages keep their exact markup.
    `<!doctype html><html ${offered === legacyLocales ? `lang="${lang}"` : pageAttributes(lang)}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · PreStockIt</title><style>${withdrawalStyle}</style></head><body><main><header>PreStockIt</header><h1>${title}</h1><p>${done ? receipt : description}</p>${done ? "" : `<form method="post"><button type="submit">${button}</button></form><small>${keep}</small>`}</main></body></html>`,
  );
}
