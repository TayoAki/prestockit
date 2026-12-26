// Shopify reads and the one Shopify write of this feature (a B2B draft
// order). Every function takes the injectable reader `g(query, variables)`
// built by graphql() in shop.js, so tests never reach the network.
import { randomUUID } from "node:crypto";
import { assess, bundleApps, classify } from "./assess.js";
import { fill, strings } from "./strings.js";

// read_products is enough for this one.
export const inspectQuery = `query ChannelsInspect($id:ID!){productVariant(id:$id){id requiresComponents productVariantComponents(first:1){nodes{id}} productParents(first:10){nodes{id} pageInfo{hasNextPage}} product{id requiresSellingPlan hasVariantsThatRequiresComponents bundleComponents(first:1){nodes{componentProduct{id}}} tags productType metafields(first:50){nodes{namespace}}}}}`;
// Needs read_publications. Asked separately so that a missing scope costs
// the channel check only, never the bundle check.
export const publicationsQuery = `query ChannelsPublications($id:ID!){product(id:$id){id resourcePublicationsV2(first:50,onlyPublished:false){pageInfo{hasNextPage} nodes{isPublished publication{id name catalog{__typename id title ... on AppCatalog{apps(first:2){nodes{handle title}}}}}}}}}`;

const denied = (error) => error?.name === "ShopifyScopeDenied";

// Read one variant's channel and bundle facts and turn them into warnings.
// Returns null when Shopify no longer has the variant.
export async function inspect(g, item, b2bMode) {
  const { productVariant: variant } = await g(inspectQuery, {
    id: "gid://shopify/ProductVariant/" + item.id,
  });
  if (!variant?.product) return null;
  const product = variant.product;
  let publications = null;
  try {
    const listed = (await g(publicationsQuery, { id: product.id })).product
      ?.resourcePublicationsV2;
    if (listed)
      publications = {
        truncated: Boolean(listed.pageInfo?.hasNextPage),
        entries: listed.nodes.map(classify),
      };
  } catch (error) {
    // Without read_publications the merchant is told what is missing.
    if (!denied(error)) throw error;
  }
  return assess({
    phase: item.plan ? "live" : "before",
    planOnly: product.requiresSellingPlan === true,
    publications,
    b2bMode: b2bMode ?? null,
    bundle: {
      parent:
        variant.requiresComponents === true ||
        product.hasVariantsThatRequiresComponents === true ||
        (variant.productVariantComponents?.nodes.length ?? 0) > 0 ||
        (product.bundleComponents?.nodes.length ?? 0) > 0,
      componentOf: variant.productParents?.nodes.length ?? 0,
      more: Boolean(variant.productParents?.pageInfo?.hasNextPage),
      apps: bundleApps(product),
    },
  });
}

// B2B. Shopify's B2B checkout refuses preorder purchase options and a draft
// order line has no selling plan field (docs/channels.md), so a wholesale
// preorder is a draft order whose line carries the ship date as attributes.
export const locationQuery = `query ChannelsLocation($id:ID!){companyLocation(id:$id){id company{id mainContact{id}}}}`;
export const companiesQuery = `query ChannelsCompanies($query:String){companyLocations(first:10,query:$query){nodes{id name company{name}}}}`;
export const draftCreate = `mutation ChannelsDraft($input:DraftOrderInput!){draftOrderCreate(input:$input){draftOrder{id name} userErrors{message}}}`;
export const draftRead = `query ChannelsDraftRead($id:ID!){draftOrder(id:$id){id name tags}}`;
export const draftFind = `query ChannelsDraftFind($query:String!){draftOrders(first:2,query:$query){nodes{id name tags}}}`;

const view = (row) => ({
  key: row.key,
  id: row.id,
  state: row.state,
  name: row.name ?? null,
  quantity: row.quantity,
  created: row.created,
});
function settle(d, shop, key, state, draft) {
  d.run(
    "UPDATE channels_drafts SET state=?,draft=?,name=?,updated=? WHERE shop=? AND key=? AND state='pending'",
    state,
    draft?.id ?? null,
    draft?.name ?? null,
    Date.now(),
    shop,
    key,
  );
}

// Look for the draft by the unique tag recorded with the intent. A pending
// row is only ever resolved by reading, never by sending the write again.
export async function reconcileDraft(d, shop, g, row, now = Date.now()) {
  if (row.state !== "pending") return row.state;
  const { draftOrders } = await g(draftFind, { query: "tag:" + row.tag });
  const found = draftOrders.nodes.filter((node) => node.tags.includes(row.tag));
  if (found.length === 1) {
    settle(d, shop, row.key, "created", found[0]);
    return "created";
  }
  // Shopify's search index can trail a write by a few minutes. After that
  // the write did not happen, and the merchant may start a new one.
  if (!found.length && now - row.created > 15 * 60000) {
    settle(d, shop, row.key, "absent");
    return "absent";
  }
  return "pending";
}

export async function createDraft(d, shop, g, input) {
  const { key, item, quantity, location, locale } = input;
  const row = () =>
    d.one("SELECT * FROM channels_drafts WHERE shop=? AND key=?", shop, key);
  // Reading only. Without the scope nothing can be looked up, and the row
  // simply stays as it is.
  const settled = async (entry) => {
    try {
      await reconcileDraft(d, shop, g, entry);
    } catch (error) {
      if (!denied(error)) throw error;
    }
    return d.one(
      "SELECT * FROM channels_drafts WHERE shop=? AND key=?",
      shop,
      entry.key,
    );
  };
  const prior = row();
  if (prior) {
    // The same key never sends a second mutation.
    const current = await settled(prior);
    if (prior.id !== item.id || prior.quantity !== quantity)
      return { ok: false, reason: "changed", draft: view(current) };
    return current.state === "created"
      ? { ok: true, draft: view(current) }
      : { ok: false, reason: current.state, draft: view(current) };
  }
  // A new key does not get past an unanswered write for the same variant:
  // the page that held the first key may have been reloaded. The earlier
  // request is resolved by reading and reported instead. Nothing is sent.
  const open = d.all(
    "SELECT * FROM channels_drafts WHERE shop=? AND id=? AND state='pending' ORDER BY created LIMIT 5",
    shop,
    item.id,
  );
  if (open.length) {
    const now = [];
    for (const entry of open) now.push(await settled(entry));
    const waiting = now.find(({ state }) => state === "pending");
    return waiting
      ? { ok: false, reason: "pending", draft: view(waiting) }
      : { ok: false, reason: "earlier", draft: view(now.at(-1)) };
  }
  let place;
  try {
    place = (await g(locationQuery, { id: location })).companyLocation;
  } catch (error) {
    if (denied(error)) return { ok: false, reason: "scope" };
    throw error;
  }
  if (!place?.company?.id) return { ok: false, reason: "company" };
  if (!place.company.mainContact?.id) return { ok: false, reason: "contact" };
  const tag = "psk-" + randomUUID().replaceAll("-", "").slice(0, 24);
  const text = strings[locale].draft;
  d.run(
    "INSERT INTO channels_drafts(shop,key,id,quantity,tag,state,created,updated) VALUES(?,?,?,?,?,'pending',?,?)",
    shop,
    key,
    item.id,
    quantity,
    tag,
    Date.now(),
    Date.now(),
  );
  let result;
  try {
    result = (
      await g(draftCreate, {
        input: {
          purchasingEntity: {
            purchasingCompany: {
              companyId: place.company.id,
              companyContactId: place.company.mainContact.id,
              companyLocationId: place.id,
            },
          },
          tags: ["prestockit-preorder", tag],
          note: fill(text.note, { date: item.eta }),
          lineItems: [
            {
              variantId: "gid://shopify/ProductVariant/" + item.id,
              quantity,
              customAttributes: [
                {
                  key: text.attribute,
                  value: fill(text.ships, { date: item.eta }),
                },
                { key: "_prestockit_plan", value: String(item.plan) },
              ],
            },
          ],
        },
      })
    ).draftOrderCreate;
  } catch (error) {
    if (denied(error)) {
      // Shopify refused before running anything. Nothing was written.
      d.run("DELETE FROM channels_drafts WHERE shop=? AND key=?", shop, key);
      return { ok: false, reason: "scope" };
    }
    // No proof either way. The row stays pending for reconciliation.
    return { ok: false, reason: "pending", draft: view(row()) };
  }
  if (!result?.draftOrder) {
    if (result?.userErrors?.length) settle(d, shop, key, "rejected");
    const current = row();
    return { ok: false, reason: current.state, draft: view(current) };
  }
  try {
    const confirmed = (await g(draftRead, { id: result.draftOrder.id }))
      .draftOrder;
    if (confirmed?.tags?.includes(tag))
      settle(d, shop, key, "created", confirmed);
  } catch {
    // Confirmed later by tag.
  }
  const current = row();
  return current.state === "created"
    ? { ok: true, draft: view(current) }
    : { ok: false, reason: "pending", draft: view(current) };
}
export { view as draftView };
