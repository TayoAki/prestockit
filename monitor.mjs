import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { fileURLToPath } from "node:url";
const url = "https://prestockit-staging.up.railway.app/health";
export function transition(previous, ok) {
  const failures = ok ? 0 : Math.min(3, previous + 1);
  return {
    failures,
    notice:
      failures === 3 && previous < 3
        ? "Three consecutive health checks failed. Check staging and your network."
        : ok && previous === 3
          ? "Staging health has recovered."
          : null,
  };
}
export function notify(message) {
  execFileSync(
    "/usr/bin/osascript",
    [
      "-e",
      "on run argv",
      "-e",
      'display notification (item 1 of argv) with title "PreStockIt staging"',
      "-e",
      "end run",
      message,
    ],
    { timeout: 10000 },
  );
}
if (import.meta.main) {
  const state = fileURLToPath(new URL("./monitor-state.json", import.meta.url));
  let previous = 0,
    ok = false;
  try {
    previous = JSON.parse(readFileSync(state, "utf8")).failures;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  try {
    const response = await fetch(url, {
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    ok = response.status === 200 && (await response.json()).ok === 1;
  } catch {}
  const { failures, notice } = transition(previous, ok);
  if (notice) notify(notice);
  writeFileSync(
    state + ".tmp",
    JSON.stringify({ failures, ok, checked: new Date(), notice }),
    { mode: 0o600 },
  );
  renameSync(state + ".tmp", state);
}
