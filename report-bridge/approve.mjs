import { readRegular, save, revoke, inspectGrant } from "./grants.mjs";
import { summarize } from "./summary.mjs";
import { createHash } from "node:crypto";

const [operation, ...args] = process.argv.slice(2);
try {
  if (operation === "status" || operation === "revoke") {
    if (args.length !== 1 || !args[0]) throw Error();
    if (operation === "status")
      console.log(JSON.stringify(inspectGrant(args[0])));
    else {
      revoke(args[0]);
      console.log(
        "Local report access removed. Check your client history separately.",
      );
    }
  } else {
    if (!["review", "allow"].includes(operation)) throw Error();
    const required = operation === "review" ? 2 : 4;
    let minutes = 15;
    if (args.length !== required) {
      if (
        args.length !== required + 2 ||
        args[required] !== "--minutes" ||
        !/^([1-9]|1[0-5])$/.test(args[required + 1])
      )
        throw Error();
      minutes = Number(args[required + 1]);
    }
    const [kind, input, output, approval] = args;
    if (!input) throw Error();
    const data = summarize(kind, readRegular(input).text);
    const code = createHash("sha256")
      .update(JSON.stringify(["prestockit/review/v2", minutes, data]))
      .digest("hex");
    if (operation === "review") {
      console.log(JSON.stringify(data, null, 2));
      console.log("Review code", code);
      console.log(
        "If allowed, your client can share these totals with its provider for " +
          minutes +
          (minutes === 1 ? " minute." : " minutes.") +
          " Earlier results may remain in its history.",
      );
    } else {
      if (!output || approval !== code) throw Error();
      const expires = save(output, data, minutes);
      console.log("Allowed until", new Date(expires).toISOString());
    }
  }
} catch {
  console.error(
    operation === "status" || operation === "revoke"
      ? "Permission unavailable. Check the private grant and its permissions."
      : "No change. Check the report format, review code, private file location and matching duration of 1 to 15 minutes.",
  );
  process.exitCode = 1;
}
