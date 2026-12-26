// Run against the copy being bundled, never against a deployed service.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const placeholder = "https://REPLACE_ME_APP_HOST";

export function configurePos(source, toml) {
  // Application URL is a top-level property. Ignore webhook URLs, comments,
  // and nested configuration even if they contain the same property name.
  const top = toml.split(/^\s*\[/m, 1)[0];
  const entries = [
    ...top.matchAll(
      /^[ \t]*application_url[ \t]*=[ \t]*(["'])([^"'\r\n]+)\1[ \t]*(?:#[^\r\n]*)?\r?$/gm,
    ),
  ];
  const origin = entries[0]?.[2];
  if (
    entries.length !== 1 ||
    !/^https:\/\/[a-z0-9.-]+$/.test(origin) ||
    new URL(origin).origin !== origin
  )
    throw Error(
      "Expected one HTTPS application_url origin in the app configuration",
    );
  const token = (host) => 'export const backend = "' + host + '";';
  if (source.includes(token(origin))) return source;
  if (!source.includes(token(placeholder)))
    throw Error("POS backend already configured for a different app");
  return source.replace(token(placeholder), token(origin));
}

if (import.meta.main) {
  const config = resolve(process.argv[2] ?? "");
  if (!/\/shopify\.app(?:\.[A-Za-z0-9_-]+)?\.toml$/.test(config))
    throw Error("Pass the Shopify config file in an isolated app package");
  const file = resolve(
    dirname(config),
    "extensions/prestockit-pos/src/config.js",
  );
  const current = readFileSync(file, "utf8");
  const updated = configurePos(current, readFileSync(config, "utf8"));
  if (current !== updated) writeFileSync(file, updated);
}
