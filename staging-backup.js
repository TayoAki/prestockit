// Stream a consistent SQLite snapshot over authenticated Railway SSH.
// Never print the remote stream or include it in thrown process errors.
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { rehearse } from "./recovery.js";
const dir = join(homedir(), ".config", "preorder-beta");
const keyfile = join(dir, "stage-backup-key");
if (!existsSync(keyfile))
  writeFileSync(keyfile, randomBytes(32).toString("base64"), {
    flag: "wx",
    mode: 0o600,
  });
const readKey = (file) =>
  Buffer.from(readFileSync(file, "utf8").trim(), "base64");
const backupKey = readKey(keyfile),
  dataKey = readKey(join(dir, "stage-key"));
if (backupKey.equals(dataKey)) throw Error("Separate backup key required");
const code = `
const {DatabaseSync,backup}=await import("node:sqlite");
const fs=await import("node:fs");
const dir=fs.mkdtempSync("/tmp/qa-backup-");
const source=new DatabaseSync("/data/app.db",{readOnly:true});
try{
 await backup(source,dir+"/copy.db");
 console.log("BEGIN_SQLITE");
 console.log(fs.readFileSync(dir+"/copy.db").toString("base64"));
 console.log("END_SQLITE");
}finally{source.close();fs.rmSync(dir,{recursive:true})}`;
const cmd =
  "node --input-type=module -e 'await import(\"data:text/javascript;base64," +
  Buffer.from(code).toString("base64") +
  "\")'";
const result = spawnSync(
  "railway",
  [
    "ssh",
    "-p",
    "e9c63d0a-cf4e-4e99-a7b2-87b73eeeef9d",
    "-s",
    "prestockit",
    "-e",
    "staging",
    cmd,
  ],
  { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 90000 },
);
const encoded = result.stdout?.match(
  /BEGIN_SQLITE\s+([a-zA-Z0-9+/=\r\n]+?)\s+END_SQLITE/,
);
if (result.status !== 0 || !encoded)
  throw Error("Staging snapshot transfer failed");
const tmp = mkdtempSync(join(dir, "restore-"));
try {
  const path = join(tmp, "snapshot.db");
  writeFileSync(path, Buffer.from(encoded[1], "base64"), {
    mode: 0o600,
    flag: "wx",
  });
  const out = join(dir, "stage-" + Date.now() + ".enc");
  console.log(await rehearse(path, backupKey, dataKey, out));
} finally {
  rmSync(tmp, { recursive: true });
}
