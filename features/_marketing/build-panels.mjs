// Writes features/{klaviyo,omnisend,mailchimp}/panel.html from
// panel.template.html. Run: node features/_marketing/build-panels.mjs
// panels.test.mjs fails when a panel is out of date.
import { readFileSync, writeFileSync } from "node:fs";

export const names = ["klaviyo", "mailchimp", "omnisend"];
export function render(name) {
  return readFileSync(
    new URL("./panel.template.html", import.meta.url),
    "utf8",
  ).replace("__NAME__", () => name);
}
if (import.meta.main)
  for (const name of names)
    writeFileSync(
      new URL("../" + name + "/panel.html", import.meta.url),
      render(name),
    );
