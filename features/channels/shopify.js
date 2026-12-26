// Shopify reads and the one Shopify write of this feature (a B2B draft
// order). Every function takes the injectable reader `g(query, variables)`
// built by graphql() in shop.js, so tests never reach the network.
import { randomUUID } from "node:crypto";
import { assess, bundleApps, classify } from "./assess.js";
import { fill, strings } from "./strings.js";
import { capLeft, eligibility, follow, recordIntent } from "./wholesale.js";

// read_products is enough for this one.
export const inspectQuery = `query ChannelsInspect($id:ID!){productVariant(id:$id){id requiresComponents productVariantComponents(first:1){nodes{id}} productParents(first:10){nodes{id} pageInfo{hasNextPage}} product{id requiresSellingPlan hasVariantsThatRequiresComponents bundleComponents(first:1){nodes{componentProduct{id}}} tags productType metafields(first:50){nodes{namespace}}}}}`;
// Needs read_publications ("Publication fields on Product"). Asked
// separately so that a missing scope costs the channel check only, never
// the bundle check. Without `catalogType` Shopify returns publications to
// APP catalogs only (sales channels); `onlyPublished:false` adds the ones
// that are staged or scheduled. Publication.name is deprecated, so the
// label comes from the catalog and its app.
export const publicationsQuery = `query ChannelsPublications($id:ID!){product(id:$id){id resourcePublicationsV2(first:50,onlyPublished:false){pageInfo{hasNextPage} nodes{isPublished publication{id catalog{__typename id title ... on AppCatalog{apps(first:2){nodes{handle title}}}}}}}}}`;
// B2B. Publications to company location catalogs are only returned with
// catalogType:COMPANY_LOCATION. A company location catalog may also have no
// publication at all, and then "product availability is determined by the
// sales channel" (CompanyLocationCatalog), so every active one of those
// counts as selling the product to its company locations.
export const b2bQuery = `query ChannelsB2b($id:ID!){product(id:$id){id resourcePublicationsV2(first:100,onlyPublished:false,catalogType:COMPANY_LOCATION){pageInfo{hasNextPage} nodes{isPublished publication{id catalog{__typename id title}}}}} catalogs(first:50,type:COMPANY_LOCATION){pageInfo{hasNextPage} nodes{id title status publication{id}}}}`;

const denied = (error) => error?.name === "ShopifyScopeDenied";
// The B2B read is refused for a staff member who may not view companies,
// and may be refused on a shop without B2B. Either way the answer is
// "unknown", which the merchant is told, and the rest of the check stands.
const unreadable = (error) => denied(error) || error?.name === "ShopifyGraphQL";

async function wholesale(g, id) {
  try {
    const { product, catalogs } = await g(b2bQuery, { id });
    const listed = product?.resourcePublicationsV2;
    if (!listed || !catalogs) return null;
    return {
      truncated:
        Boolean(listed.pageInfo?.hasNextPage) ||
        Boolean(catalogs.pageInfo?.hasNextPage),
      entries: [
        ...listed.nodes.map(classify),
        ...catalogs.nodes
          .filter((node) => node?.status === "ACTIVE" && !node.publication)
          .map((node) => classify({ publication: { catalog: node } }, "b2b")),
      ],
    };
  } catch (error) {
    if (!unreadable(error)) throw error;
    return null;
  }
}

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
    if (listed) {
      const b2b = await wholesale(g, product.id);
      publications = {
        truncated: Boolean(listed.pageInfo?.hasNextPage || b2b?.truncated),
        entries: [...listed.nodes.map(classify), ...(b2b?.entries ?? [])],
        b2b: b2b ? "read" : "unknown",
      };
    }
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

// B2B. "B2B doesn't support purchase options" and "B2B draft orders don't
// support selling plans" (docs/channels.md), and DraftOrderLineItemInput has
// no selling plan field in 2026-10. So a wholesale preorder is a draft order
// whose line carries the ship date as attributes. No selling plan is ever
// attached, and nothing here may say one was.
// One read answers who may buy and whether they may buy this product: the
// contacts with a role at the location, the location's catalogs, and the
// product's publications to company location catalogs (wholesale.js,
// eligibility).
export const locationQuery = `query ChannelsLocation($id:ID!,$variant:ID!){companyLocation(id:$id){id name company{id name mainContact{id customer{id}}} roleAssignments(first:25){nodes{companyContact{id customer{id}}}} catalogs(first:50){pageInfo{hasNextPage} nodes{id status publication{id}}}} productVariant(id:$variant){product{id resourcePublicationsV2(first:100,onlyPublished:true,catalogType:COMPANY_LOCATION){pageInfo{hasNextPage} nodes{isPublished publication{id}}}}}}`;
export const companiesQuery = `query ChannelsCompanies($query:String){companyLocations(first:10,query:$query){nodes{id name company{name}}}}`;
export const draftCreate = `mutation ChannelsDraft($input:DraftOrderInput!){draftOrderCreate(input:$input){draftOrder{id name} userErrors{field message}}}`;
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
  // The wholesale preorder exists from the moment the draft is confirmed.
  follow(d, shop, key);
}

// Look for the draft by the unique tag recorded with the intent. A pending
// row is only ever resolved by reading, never by sending the write again.
export async function reconcileDraft(d, shop, g, row, now = Date.now()) {
  if (row.state !== "pending") return row.state;
  const { draftOrders } = await g(draftFind, { query: "tag:" + row.tag });
  const found = draftOrders.nodes.filter((node) => node.tags.includes(row.tag));
  // More than one can only be a copy the merchant made of the draft in
  // Shopify (a duplicate keeps the tags). The write itself happened.
  if (found.length) {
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
  const { key, item, quantity, location, locale, v, env } = input;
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
  // The units of a wholesale preorder come out of the same cap as every
  // other preorder of the variant (features/quantity-caps).
  const remaining = capLeft(d, env, shop, item.id);
  if (remaining != null && quantity > remaining)
    return { ok: false, reason: "cap", left: Math.max(0, remaining) };
  let place, product;
  try {
    const data = await g(locationQuery, {
      id: location,
      variant: "gid://shopify/ProductVariant/" + item.id,
    });
    place = data.companyLocation;
    product = data.productVariant?.product;
  } catch (error) {
    if (denied(error)) return { ok: false, reason: "scope" };
    throw error;
  }
  const buyer = eligibility(place, product);
  if (buyer.reason) return { ok: false, reason: buyer.reason };
  const tag = "psk-" + randomUUID().replaceAll("-", "").slice(0, 24);
  const text = strings[locale].draft;
  d.atomic(() => {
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
    // Tracked as a preorder from the intent on, so its units count against
    // a cap even while Shopify's answer is open.
    recordIntent(d, v, env, shop, {
      key,
      id: item.id,
      quantity,
      eta: item.eta,
      locale,
      tag,
      company: place.company.name,
      location: place.name,
      customer: buyer.customer,
    });
  });
  let result;
  try {
    result = (
      await g(draftCreate, {
        input: {
          purchasingEntity: {
            purchasingCompany: {
              companyId: place.company.id,
              companyContactId: buyer.contact,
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
                // A reference to the offer for the merchant's own tools.
                // It is not a selling plan and does not behave like one.
                { key: "_prestockit_offer", value: String(item.plan) },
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
      follow(d, shop, key);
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
