import { DatabaseSync, backup } from "node:sqlite";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vault } from "./db.js";

// A separate key protects the entire snapshot, including metadata and order counts.
export async function rehearse(path, key, tokenKey, output) {
  const temp = mkdtempSync(join(tmpdir(), "preorder-recovery-"));
  const snapshot = join(temp, "snapshot.db"),
    restore = join(temp, "restore.db");
  try {
    const source = new DatabaseSync(path, { readOnly: true });
    try {
      await backup(source, snapshot);
    } finally {
      source.close();
    }
    const envelope = vault(key);
    const encrypted = envelope.seal(
      "preorder-backup-v1",
      readFileSync(snapshot).toString("base64"),
    );
    if (output) writeFileSync(output, encrypted, { mode: 0o600, flag: "wx" });
    writeFileSync(
      restore,
      Buffer.from(
        envelope.open(
          "preorder-backup-v1",
          output ? readFileSync(output, "utf8") : encrypted,
        ),
        "base64",
      ),
      { mode: 0o600 },
    );
    const copy = new DatabaseSync(restore);
    try {
      if (
        copy.prepare("pragma integrity_check").get().integrity_check !== "ok" ||
        copy.prepare("pragma foreign_key_check").all().length
      )
        throw Error("Restore failed integrity check");
      const sessions = copy.prepare("select shop,token from stores").all();
      for (const row of sessions)
        if (!vault(tokenKey).open(row.shop, row.token).accessToken)
          throw Error("Unreadable token");
      return {
        stores: sessions.length,
        plans: copy
          .prepare("select count(*) n from items where plan is not null")
          .get().n,
      };
    } finally {
      copy.close();
    }
  } finally {
    rmSync(temp, { recursive: true });
  }
}
if (import.meta.main) {
  const { DB_PATH, DATA_KEY, BACKUP_KEY } = process.env;
  if (
    !DB_PATH ||
    !BACKUP_KEY ||
    !DATA_KEY ||
    DATA_KEY === BACKUP_KEY ||
    !process.argv[2]
  )
    throw Error("Provide DB_PATH, separate keys and an unused destination");
  console.log(
    await rehearse(
      DB_PATH,
      Buffer.from(BACKUP_KEY, "base64"),
      Buffer.from(DATA_KEY, "base64"),
      process.argv[2],
    ),
  );
}
