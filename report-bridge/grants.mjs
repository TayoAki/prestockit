import {
  constants as C,
  openSync,
  readSync,
  closeSync,
  fstatSync,
  lstatSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { validateSummary } from "./summary.mjs";
const minute = 60000;
const previous = z.strictObject({
  format: z.literal("prestockit/report/v1"),
  revision: z.uuid(),
  created: z.int().positive(),
  expires: z.int().positive(),
  report: z.unknown(),
});
const grant = previous.extend({
  format: z.literal("prestockit/report/v2"),
  checksum: z.string().regex(/^[a-f0-9]{64}$/),
});
const check = (b) => {
  if (!b) throw Error("Unavailable");
};
function checkPath(path) {
  const d = lstatSync(dirname(resolve(path)));
  check(
    d.isDirectory() && d.uid === process.getuid() && (d.mode & 0o077) === 0,
  );
}
export function readRegular(path, privateFile = false) {
  if (privateFile) checkPath(path);
  const fd = openSync(path, C.O_RDONLY | C.O_NOFOLLOW | C.O_NONBLOCK);
  try {
    const meta = fstatSync(fd),
      limit = privateFile ? 65536 : 2097152;
    check(
      meta.isFile() &&
        meta.size > 0 &&
        meta.size <= limit &&
        meta.uid === process.getuid() &&
        meta.nlink === 1,
    );
    if (privateFile) check((meta.mode & 0o077) === 0);
    const bytes = Buffer.alloc(meta.size + 1);
    check(readSync(fd, bytes, 0, bytes.length, 0) === meta.size);
    const after = fstatSync(fd);
    check(meta.ctimeMs === after.ctimeMs && meta.size === after.size);
    return {
      text: new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: privateFile,
      }).decode(bytes.subarray(0, meta.size)),
      identity: [meta.dev, meta.ino, meta.ctimeMs].join("/"),
    };
  } finally {
    closeSync(fd);
  }
}
// Bind the exact serialized projection and lifetime before the first read.
// This checksum catches accidental edits. The file owner is still trusted.
function encode(value) {
  const checksum = createHash("sha256")
    .update(JSON.stringify(value))
    .digest("hex");
  return JSON.stringify({ ...value, checksum });
}
function validTime(ms) {
  return (
    Number.isSafeInteger(ms) &&
    ms > 0 &&
    Number.isFinite(new Date(ms).getTime())
  );
}
export function save(path, report, minutes = 15) {
  checkPath(path);
  check(Number.isInteger(minutes) && minutes >= 1 && minutes <= 15);
  const created = Date.now(),
    expires = created + minutes * minute;
  check(validTime(created) && validTime(expires));
  const data = encode({
    format: "prestockit/report/v2",
    revision: randomUUID(),
    created,
    expires,
    report: validateSummary(report),
  });
  check(Buffer.byteLength(data) <= 65536);
  writeFileSync(path, data, { flag: "wx", mode: 0o600 });
  return expires;
}
function load(path, remove = false) {
  const { text, identity } = readRegular(path, true);
  const parsed = JSON.parse(text);
  // The old format predates the integrity check. Permit cleanup only.
  if (remove && parsed.format === "prestockit/report/v1") {
    const old = previous.parse(parsed);
    validateSummary(old.report);
    check(
      old.expires > old.created && old.expires - old.created <= 60 * minute,
    );
    return;
  }
  const { checksum, ...value } = grant.parse(parsed);
  const life = value.expires - value.created;
  check(
    validTime(value.created) &&
      validTime(value.expires) &&
      life >= minute &&
      life <= 15 * minute &&
      life % minute === 0,
  );
  value.report = validateSummary(value.report);
  check(text === encode(value));
  return { ...value, identity, checksum };
}
function issued(value) {
  const now = Date.now();
  check(validTime(now) && now >= value.created);
  return now;
}
export function inspectGrant(path) {
  const value = load(path);
  return {
    kind: value.report.kind,
    created: new Date(value.created).toISOString(),
    expires: new Date(value.expires).toISOString(),
    status: issued(value) < value.expires ? "active" : "expired",
  };
}
export function revoke(path) {
  load(path, true);
  unlinkSync(path);
}
// The child process cannot follow a replacement file or widen a grant.
export function bind(path) {
  const first = load(path);
  const start = performance.now(),
    wall = issued(first);
  check(wall < first.expires);
  let active = true;
  function read() {
    check(active);
    try {
      const { identity, checksum, report } = load(path);
      const now = issued(first);
      check(
        identity === first.identity &&
          checksum === first.checksum &&
          Math.max(now, wall + performance.now() - start) < first.expires,
      );
      return report;
    } catch {
      active = false;
      throw Error("Unavailable");
    }
  }
  return { kind: first.report.kind, read };
}
