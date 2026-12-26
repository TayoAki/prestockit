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
    !/^[1-9]\d{0,23}$/.test(rule.plan)
  )
    return null;
  const left = count(rule.left);
  const max = count(rule.max);
  if (left === null && max === null) return null;
  return { plan: planPrefix + rule.plan, left, max };
}

export function cartValidationsGenerateRun(input) {
  const language = String(
    input?.localization?.language?.isoCode ?? "",
  ).toLowerCase();
  const text = messages[language.slice(0, 2)] ?? messages.en;
  const totals = new Map();
  for (const line of input?.cart?.lines ?? []) {
    const item = line?.merchandise;
    if (item?.__typename !== "ProductVariant" || typeof item.id !== "string")
      continue;
    const rule = readRule(item.metafield?.value);
    if (!rule || line.sellingPlanAllocation?.sellingPlan?.id !== rule.plan)
      continue;
    const entry = totals.get(item.id) ?? {
      rule,
      quantity: 0,
      name:
        [item.product?.title, item.title]
          .filter((part) => part && part !== "Default Title")
          .join(" · ") || "This item",
    };
    entry.quantity += Number.isSafeInteger(line.quantity) ? line.quantity : 0;
    totals.set(item.id, entry);
  }
  const errors = [];
  for (const { rule, quantity, name } of totals.values()) {
    if (quantity <= 0) continue;
    if (rule.left !== null && quantity > rule.left)
      errors.push({
        message: rule.left === 0 ? text.gone(name) : text.left(name, rule.left),
        target: "$.cart",
      });
    else if (rule.max !== null && quantity > rule.max)
      errors.push({ message: text.max(name, rule.max), target: "$.cart" });
  }
  return { operations: [{ validationAdd: { errors } }] };
}
