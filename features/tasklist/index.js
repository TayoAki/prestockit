// Merchant home-screen task list (finish-plan 5.1: "one short task list on
// the home screen: what needs attention, in order").
//
// The list is derived in the browser from the dashboard's existing `load`
// response, so this feature adds no table, no action, no Shopify request and
// stores nothing about buyers or orders. That is why it has no migrate,
// erase or expire hook. The logic lives in panel.html and is tested there.
export default {
  name: "tasklist",
  flag: "TASK_LIST",
  panel: "panel.html",
};
