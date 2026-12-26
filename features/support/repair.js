// Guided self-repair. Turns diagnostics codes into an ordered list of
// problems, each with one fix the merchant can make without contacting
// anyone. The words for each problem live in copy.js.
//
// fix kinds, all carried out by the merchant from the panel:
//   theme_editor     open the theme editor on the Preorder app block
//   check_placement  run the built-in storefront check for one variant
//   sync             run the built-in product sync
//   billing          open the plan page Shopify gave the dashboard
//   mail_log         open the built-in alert delivery log
//   wait             nothing is broken; explains what happens next
//   ticket           only the support team can change this
export const proxyPath = "/apps/stock-options";

const block = {
  missing: ["block_missing", "theme_editor"],
  disconnected: ["proxy_path", "theme_editor"],
  hidden: ["block_hidden", "theme_editor"],
  duplicate: ["block_duplicate", "theme_editor"],
  wrong_target: ["block_wrong_target", "sync"],
  unchecked: ["block_unchecked", "check_placement"],
};

// blocking: true means the storefront or alert delivery is not working for
// buyers right now. The review prompt in features/milestones waits for these.
export function problems({ codes, blockVariant }, report) {
  const found = [];
  const add = (id, fix, blocking, extra = {}) =>
    found.push({ id, fix, blocking, ...extra });
  let live = codes.liveBlock;
  let variant = blockVariant;
  // The browser report covers the one variant the owner selected. Use it
  // only when the server holds no worse evidence of its own.
  if (
    report &&
    ["none", "verified", "unchecked"].includes(live) &&
    Object.hasOwn(block, report.liveBlock) &&
    report.liveBlock !== "unchecked"
  ) {
    live = report.liveBlock;
    variant = null;
  }
  if (Object.hasOwn(block, live)) {
    const [id, fix] = block[live];
    add(id, fix, live !== "unchecked", {
      ...(variant ? { variant } : {}),
      ...(id === "proxy_path" ? { path: proxyPath } : {}),
    });
  }
  if (["failed", "unconfirmed", "never"].includes(codes.catalog))
    add("catalog_sync", "sync", codes.catalog === "failed");
  if (codes.pendingChanges === "repair") add("offer_repair", "sync", true);
  if (codes.inventoryReceipt === "overdue")
    add("inventory_overdue", "sync", true);
  if (codes.alerts === "failing") add("alerts_failing", "mail_log", true);
  else if (codes.alerts === "some_failed")
    add("alerts_some_failed", "mail_log", false);
  else if (codes.alerts === "no_sender")
    add("alerts_no_sender", "ticket", true);
  else if (codes.alerts === "waiting") add("alerts_waiting", "wait", false);
  if (report && ["unconfirmed", "expired"].includes(report.plan))
    add("plan_blocked", "billing", true);
  return found;
}

export const problemIds = [
  "block_missing",
  "proxy_path",
  "block_hidden",
  "block_duplicate",
  "block_wrong_target",
  "block_unchecked",
  "catalog_sync",
  "offer_repair",
  "inventory_overdue",
  "alerts_failing",
  "alerts_some_failed",
  "alerts_no_sender",
  "alerts_waiting",
  "plan_blocked",
];
export const fixKinds = [
  "theme_editor",
  "check_placement",
  "sync",
  "billing",
  "mail_log",
  "wait",
  "ticket",
];
