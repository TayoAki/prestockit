import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { transition } from "./monitor.mjs";

const target = "https://prestockit-staging.up.railway.app/health";

export async function probe(request = fetch) {
  try {
    const response = await request(target, {
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    return response.status === 200 && (await response.json()).ok === 1;
  } catch {
    return false;
  }
}

export function watcher(send) {
  let failures = 0;
  const pending = [];
  return async (ok) => {
    const state = transition(failures, ok);
    failures = state.failures;
    if (state.notice)
      pending.push({
        id: randomUUID(),
        message: state.notice,
        at: new Date().toISOString(),
      });
    while (pending.length) {
      await send(pending[0]);
      pending.shift();
    }
    return failures;
  };
}

export function sender(env, request = fetch) {
  const { MONITOR_KEY, MONITOR_TO, MONITOR_FROM } = env;
  if (!MONITOR_KEY || !MONITOR_TO || !MONITOR_FROM)
    throw Error("Missing monitor configuration");
  return async ({ id, message, at }) => {
    const response = await request("https://api.resend.com/emails", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: "Bearer " + MONITOR_KEY,
        "Content-Type": "application/json",
        "Idempotency-Key": id,
      },
      body: JSON.stringify({
        from: MONITOR_FROM,
        to: [MONITOR_TO],
        subject: "PreStockIt staging health",
        text: [message, at, target].join("\n"),
      }),
    });
    if (!response.ok || !(await response.json()).id)
      throw Error("Monitor delivery failed");
  };
}

if (import.meta.main) {
  const observe = watcher(sender(process.env));
  for (;;) {
    try {
      console.log("Consecutive failed probes", await observe(await probe()));
    } catch {
      console.error("Notification pending retry");
    }
    await wait(60000);
  }
}
