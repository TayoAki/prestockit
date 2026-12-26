// The guided switch checklist. Order matters: buyers must never see two
// preorder buttons, and the old app stays installed until the orders it
// took are complete.
export const steps = {
  stoq: [
    "note_setup",
    "export_waitlist",
    "add_block",
    "recreate_offers",
    "test_alert",
    "check_page",
    "hide_old",
    "publish",
    "finish_open_orders",
    "uninstall_old",
  ],
  preorder_app: [
    "note_setup",
    "add_block",
    "recreate_offers",
    "check_page",
    "hide_old",
    "publish",
    "finish_open_orders",
    "uninstall_old",
  ],
  waitlist_app: [
    "note_setup",
    "export_waitlist",
    "add_block",
    "test_alert",
    "check_page",
    "hide_old",
    "uninstall_old",
  ],
};
export const stepIds = steps.stoq;

// Steps the app can see for itself, so the merchant does not have to tick
// them. Read from the shop's own records. Nothing here is a buyer record.
export function detected(d, shop) {
  const has = (sql) => Boolean(d.one(sql, shop));
  const done = [];
  const verified = has(
    "SELECT 1 FROM placement_checks WHERE shop=? AND surface='live' AND outcome='verified'",
  );
  if (verified) done.push("add_block", "check_page");
  if (
    has("SELECT 1 FROM items WHERE shop=? AND plan IS NOT NULL") ||
    has("SELECT 1 FROM draft_history WHERE shop=?")
  )
    done.push("recreate_offers");
  if (has("SELECT 1 FROM items WHERE shop=? AND plan IS NOT NULL"))
    done.push("publish");
  if (has("SELECT 1 FROM mail_jobs WHERE shop=? AND kind='test'"))
    done.push("test_alert");
  return done;
}
