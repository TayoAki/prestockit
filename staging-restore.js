// Offline rehearsal only. Never start a second worker against restored sessions.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { vault } from "./db.js";
const dir = join(homedir(), ".config", "preorder-beta");
const [file, release = "."] = process.argv.slice(2);
if (!file) throw Error("Supply an encrypted staging snapshot");
const key = (name) =>
  Buffer.from(readFileSync(join(dir, name), "utf8").trim(), "base64");
const bytes = Buffer.from(
  vault(key("stage-backup-key")).open(
    "preorder-backup-v1",
    readFileSync(file, "utf8"),
  ),
  "base64",
);
const temp = mkdtempSync(join(dir, "rollback-"));
try {
  const path = join(temp, "copy.db");
  writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
  const { database, vault: releaseVault } = await import(
    pathToFileURL(resolve(release, "db.js"))
  );
  const d = database(path);
  const rows = d.all("select shop,token from stores");
  if (
    rows.length !== 1 ||
    rows[0].shop !== "themelizard.myshopify.com" ||
    !releaseVault(key("stage-key")).open(rows[0].shop, rows[0].token)
      .accessToken
  )
    throw Error("Unexpected staging sessions");
  const check = new DatabaseSync(path, { readOnly: true });
  try {
    if (
      check.prepare("pragma integrity_check").get().integrity_check !== "ok" ||
      check.prepare("pragma foreign_key_check").all().length
    )
      throw Error("Restore integrity failed");
    console.log(
      "Verified staging session, schema and integrity",
      d.one("select count(*) variants,count(plan) activePlans from items"),
    );
  } finally {
    check.close();
  }
} finally {
  rmSync(temp, { recursive: true });
}
