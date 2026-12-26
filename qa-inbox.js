import { SMTPServer } from "smtp-server";
import { writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
const server = new SMTPServer({
  disabledCommands: ["AUTH", "STARTTLS"],
  size: 100000,
  onRcptTo(address, session, done) {
    done(
      address.address === "restock@example.test"
        ? null
        : new Error("QA address only"),
    );
  },
  onData(stream, session, done) {
    const chunks = [];
    stream.on("data", (chunk) => chunks.push(chunk));
    stream.on("end", () =>
      writeFile(
        homedir() + "/.config/preorder-beta/" + randomUUID() + ".eml",
        Buffer.concat(chunks),
        { mode: 0o600 },
      ).then(() => done(), done),
    );
  },
});
server.listen(25260, "127.0.0.1");
