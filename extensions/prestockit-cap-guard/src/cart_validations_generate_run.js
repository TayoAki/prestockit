// Cart and checkout validation for PreStockIt quantity caps.
//
// The server keeps one JSON metafield per capped variant ($app:prestockit,
// key "cap"): { v: 1, plan, left, max }. `plan` is the numeric ID of the
// preorder selling plan the limit belongs to, `left` the units still for sale
// (null for no cap) and `max` the most one order may take (null for no
// limit). Only lines bought with that plan are limited, so ordinary sales of
// the same variant are never blocked. Anything unreadable means no limit:
// this Function must never stop a checkout because of its own data.
//
// It has no memory and no network. Two checkouts that finish before the
// server has counted the first both see the same `left`. That window is
// described in features/quantity-caps/DESIGN.md.

const planPrefix = "gid://shopify/SellingPlan/";

const messages = {
  en: {
    gone: (name) => `${name} is no longer available for preorder.`,
    left: (name, n) =>
      n === 1
        ? `Only 1 unit of ${name} is left for preorder.`
        : `Only ${n} units of ${name} are left for preorder.`,
    max: (name, n) =>
      n === 1
        ? `You can preorder 1 unit of ${name} per order.`
        : `You can preorder up to ${n} units of ${name} per order.`,
  },
  fr: {
    gone: (name) => `${name} n’est plus disponible en précommande.`,
    left: (name, n) =>
      n === 1
        ? `Il ne reste qu’une unité de ${name} en précommande.`
        : `Il ne reste que ${n} unités de ${name} en précommande.`,
    max: (name, n) =>
      n === 1
        ? `Vous pouvez précommander une unité de ${name} par commande.`
        : `Vous pouvez précommander jusqu’à ${n} unités de ${name} par commande.`,
  },
  es: {
    gone: (name) => `${name} ya no está disponible para reserva.`,
    left: (name, n) =>
      n === 1
        ? `Solo queda 1 unidad de ${name} para reserva.`
        : `Solo quedan ${n} unidades de ${name} para reserva.`,
    max: (name, n) =>
      n === 1
        ? `Puedes reservar 1 unidad de ${name} por pedido.`
        : `Puedes reservar hasta ${n} unidades de ${name} por pedido.`,
  },
};

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}
const validPlan = /^[1-9]\d{0,23}$/;
function readRule(raw) {
  if (typeof raw !== "string" || raw.length > 400) return null;
  let rule;
  try {
    rule = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !rule ||
    typeof rule !== "object" ||
    rule.v !== 1 ||
    typeof rule.plan !== "string" ||
    !validPlan.test(rule.plan)
  )
    return null;
  const left = count(rule.left);
  const max = count(rule.max);
  if (left === null && max === null) return null;
  return { plan: planPrefix + rule.plan, left, max };
}

export function cartValidationsGenerateRun(input) {
  const lines = input?.cart?.lines ?? [];
  // One app metafield per variant applies to every line of that variant.
  // Parse it once, but count only lines with that exact selling plan.
  const totals = Object.create(null),
    violations = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line?.sellingPlanAllocation) continue;
    const item = line.merchandise;
    if (!item) continue;
    let rule = totals[item.id];
    // A violated stock limit takes precedence over the per-order limit.
    // Further positive quantities can no longer change this message.
    if (rule?.item && (rule.left === null || rule.quantity > rule.left))
      continue;
    const plan = line.sellingPlanAllocation.sellingPlan?.id;
    if (
      !plan ||
      item.__typename !== "ProductVariant" ||
      typeof item.id !== "string"
    )
      continue;
    if (!rule) {
      rule = readRule(item.metafield?.value);
      if (!rule || rule.plan !== plan) continue;
      rule.quantity = 0;
      rule.limit =
        rule.left === null
          ? rule.max
          : rule.max === null
            ? rule.left
            : Math.min(rule.left, rule.max);
      totals[item.id] = rule;
    } else if (rule.plan !== plan) continue;
    if (!Number.isSafeInteger(line.quantity) || line.quantity <= 0) continue;
    rule.quantity += line.quantity;
    if (rule.quantity > rule.limit && !rule.item) {
      rule.item = item;
      violations.push(rule);
      // The checkout is already refused. Bound both the output size and
      // the work of formatting product titles in a heavily over-limit cart.
      if (violations.length === 5) break;
    }
  }
  if (!violations.length)
    return { operations: [{ validationAdd: { errors: [] } }] };
  const language = String(input?.localization?.language?.isoCode ?? "")
    .slice(0, 2)
    .toLowerCase();
  const text = messages[language] ?? messages.en;
  const errors = violations.map(({ item, quantity, left, max }) => {
    const name =
      [item.product?.title, item.title]
        .filter((part) => part && part !== "Default Title")
        .join(" · ") || "This item";
    const message =
      left !== null && quantity > left
        ? left === 0
          ? text.gone(name)
          : text.left(name, left)
        : text.max(name, max);
    return { target: "$.cart", message };
  });
  return { operations: [{ validationAdd: { errors } }] };
}
