// Pure rules. Nothing here talks to Shopify or the database, so every
// warning the merchant sees can be tested from a plain object.
//
// The facts behind each rule, with sources, are in docs/channels.md and
// docs/compatibility.md.
import { createHash } from "node:crypto";

// Shopify's own channels, recognised by the app behind an AppCatalog
// (AppCatalog.apps{handle title}, both documented fields of App). Shopify
// documents no list of handle values, so the handles below are unverified
// and the titles are matched as well. Anything unrecognised, including a
// publication without a catalog, is reported under its own title as a
// channel that is affected: an unknown channel is never treated as fine.
const known = [
  { kind: "online", handles: ["online_store"], titles: ["online store"] },
  { kind: "pos", handles: ["pos"], titles: ["point of sale", "shopify pos"] },
  { kind: "shop", handles: ["shop"], titles: ["shop"] },
];
const clean = (value) =>
  typeof value === "string" ? value.trim().slice(0, 80) : "";

// One node of Product.resourcePublicationsV2 -> { kind, label }. `type`
// names the catalog type when the caller already knows it (a catalog read
// from the typed `catalogs` query).
export function classify(node, type) {
  const catalog = node?.publication?.catalog;
  const title = clean(catalog?.title);
  if (type === "b2b" || catalog?.__typename === "CompanyLocationCatalog")
    return { kind: "b2b", label: title || "B2B catalog" };
  if (catalog?.__typename === "MarketCatalog")
    return { kind: "market", label: title || "Market catalog" };
  const app = catalog?.apps?.nodes?.[0];
  const handle = clean(app?.handle).toLowerCase();
  const name = clean(app?.title) || title;
  for (const entry of known)
    if (
      entry.handles.includes(handle) ||
      entry.titles.includes(name.toLowerCase())
    )
      return { kind: entry.kind, label: name || entry.titles[0] };
  return { kind: "app", label: name || "Sales channel" };
}

// Bundle apps that leave a trace another app can read with read_products.
// Only the first entry is a Shopify-documented relationship. The others
// are name matches on tags, product type and metafield namespaces: a
// heuristic, reported as such, never as a fact. See docs/compatibility.md.
export const bundleSignatures = [
  { app: "Simple Bundles & Kits", match: /simple[_-]?bundles?/i },
  { app: "Bundler", match: /\bbundler(\b|_)/i },
  { app: "Fast Bundle", match: /fast[_-]?bundle/i },
  { app: "Kaching Bundles", match: /kaching/i },
  { app: "PickyStory", match: /pickystory/i },
  { app: "Rebuy", match: /\brebuy/i },
  { app: "Wide Bundles", match: /wide[_-]?bundles?/i },
  { app: "Bundles.app", match: /bundles[_.-]app/i },
];
export function bundleApps(product) {
  const traces = [
    ...(product?.tags ?? []),
    product?.productType ?? "",
    ...(product?.metafields?.nodes ?? []).map((field) => field.namespace),
  ].filter((value) => typeof value === "string" && value);
  return bundleSignatures
    .filter(({ match }) => traces.some((value) => match.test(value)))
    .map(({ app }) => app);
}

// facts: {
//   phase: "before" | "live",
//   planOnly: Product.requiresSellingPlan,
//   publications: null (could not be read) |
//     { truncated, entries:[{kind,label}], b2b: "read" | "unknown" },
//     b2b "unknown": the B2B catalogs could not be read (entries then hold
//     no b2b kind and that proves nothing),
//   bundle: { parent, componentOf, more, apps:[name] },
//   b2bMode: null | "excluded" | "draft" }
export function assess(facts) {
  const warnings = [];
  const add = (code, severity, extra = {}) =>
    warnings.push({ code, severity, ...extra });
  const listed = facts.publications;
  // Not knowing is never good news: every "unknown" below needs the
  // merchant's attention, so clearance() stays false until it is read.
  if (!listed) add("publications_unknown", "warning");
  else {
    const names = (kinds) => [
      ...new Set(
        listed.entries
          .filter(({ kind }) => kinds.includes(kind))
          .map(({ label }) => label),
      ),
    ];
    const elsewhere = names(["pos", "shop", "app"]);
    const catalogs = names(["b2b"]);
    if (facts.phase === "live" && !facts.planOnly) {
      // Buyable there right now, as an ordinary sale with no ship date.
      // That includes B2B checkout, whatever the merchant decided for
      // wholesale buyers: the decision only holds while Shopify limits the
      // product to its purchase option.
      const open = [...new Set([...elsewhere, ...catalogs])];
      if (open.length) add("sold_without_terms", "critical", { names: open });
    } else if (facts.phase !== "live" && elsewhere.length)
      // Shopify unpublishes a plan-only product everywhere but the
      // Online Store the moment the offer is published.
      add("channel_loss", "warning", { names: elsewhere });
    if (listed.entries.some(({ kind }) => kind === "pos"))
      add("pos_handoff", "info");
    if (catalogs.length)
      add(
        facts.b2bMode === "excluded"
          ? "b2b_excluded"
          : facts.b2bMode === "draft"
            ? "b2b_draft"
            : "b2b_undecided",
        facts.b2bMode ? "info" : "warning",
        { names: catalogs.slice(0, 5), count: catalogs.length },
      );
    if (listed.b2b === "unknown") add("b2b_unknown", "warning");
    if (listed.truncated) add("publications_truncated", "warning");
  }
  const bundle = facts.bundle ?? {};
  if (bundle.parent) add("bundle_parent", "warning");
  if (bundle.componentOf > 0)
    add("bundle_component", "warning", {
      count: bundle.componentOf,
      more: Boolean(bundle.more),
    });
  if (bundle.apps?.length) add("bundle_app", "warning", { names: bundle.apps });
  return {
    phase: facts.phase,
    warnings,
    attention: warnings.some(({ severity }) => severity !== "info"),
    // Acknowledging a warning binds to exactly what was shown.
    digest: createHash("sha256")
      .update(JSON.stringify([facts.phase, warnings]))
      .digest("base64url"),
  };
}
