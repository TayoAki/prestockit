import { test } from "node:test";
import assert from "node:assert/strict";
import { database } from "./db.js";
import {
  updateShipDate,
  planContents,
  updateOffer,
  recoverPlan,
} from "./shop.js";
function setup() {
  const shop = "test.myshopify.com",
    d = database(":memory:");
  d.run("insert into stores(shop) values(?)", shop);
  d.run(
    "insert into items(shop,id,plan,groupid,eta,planonly,stock,policy) values(?,'5','8','gid://shopify/SellingPlanGroup/2','2099-06-01',1,0,'CONTINUE')",
    shop,
  );
  d.run("update items set variant_count=1,has_group=1");
  d.run("insert into protections values(?,'5')", shop);
  const item = d.one("select * from items");
  const group = {
    id: item.groupid,
    products: { nodes: [] },
    productVariants: { nodes: [{ id: "gid://shopify/ProductVariant/5" }] },
    sellingPlans: {
      nodes: [
        {
          id: "gid://shopify/SellingPlan/8",
          category: "PRE_ORDER",
          billingPolicy: {
            remainingBalanceChargeTrigger: "NO_REMAINING_BALANCE",
            checkoutCharge: { type: "PERCENTAGE", value: { percentage: 100 } },
          },
          deliveryPolicy: { fulfillmentExactTime: "2099-06-01T12:00:00Z" },
        },
      ],
    },
  };
  return { shop, d, item, group };
}
test("date changes require exclusive ownership and confirmed matching fulfillment date", async () => {
  const { shop, d, item, group } = setup();
  let mutations = 0;
  const g = async (q, v) => {
    if (q === planContents) return { sellingPlanGroup: group };
    assert.equal(q, updateOffer);
    mutations++;
    assert.equal(
      v.input.sellingPlansToUpdate[0].id,
      group.sellingPlans.nodes[0].id,
    );
    group.sellingPlans.nodes[0].deliveryPolicy =
      v.input.sellingPlansToUpdate[0].deliveryPolicy.fixed;
    return {
      sellingPlanGroupUpdate: { sellingPlanGroup: group, userErrors: [] },
    };
  };
  group.productVariants.nodes.push({ id: "gid://shopify/ProductVariant/6" });
  await assert.rejects(updateShipDate(d, shop, g, item, "2099-06-02"));
  assert.equal(mutations, 0);
  group.productVariants.nodes.pop();
  for (const date of ["2099-06-01", "2020-01-01", "2099-02-30"])
    await assert.rejects(updateShipDate(d, shop, g, item, date));
  await updateShipDate(d, shop, g, item, "2099-06-02");
  assert.equal(mutations, 1);
  assert.equal(d.one("select eta from items").eta, "2099-06-02");
  assert.equal(d.all("select * from pending_plans").length, 0);
});
test("lost response to an edit reconciles by unique merchant code and time", async () => {
  const { shop, d, item, group } = setup();
  await assert.rejects(
    updateShipDate(
      d,
      shop,
      async (q, v) => {
        if (q === planContents) return { sellingPlanGroup: group };
        group.merchantCode = v.input.merchantCode;
        group.sellingPlans.nodes[0].deliveryPolicy =
          v.input.sellingPlansToUpdate[0].deliveryPolicy.fixed;
        throw Error("lost response");
      },
      item,
      "2099-06-03",
    ),
  );
  const pending = d.one("select * from pending_plans");
  assert.equal(pending.eta, "2099-06-03");
  assert.equal(
    await recoverPlan(
      d,
      shop,
      async () => ({
        sellingPlanGroups: { nodes: [group], pageInfo: { hasNextPage: false } },
        productVariant: {
          sellingPlanGroups: {
            pageInfo: { hasNextPage: false },
            nodes: [group],
          },
        },
      }),
      pending,
    ),
    true,
  );
  assert.equal(d.one("select eta from items").eta, "2099-06-03");
});
test("PS-05-09 changes stop at mixed stock, incomplete sibling visibility, a wrong charge or a conflicting end", async () => {
  const { d, shop, item, group } = setup();
  const run = () =>
    updateShipDate(
      d,
      shop,
      async (q) => {
        assert.equal(q, planContents);
        return { sellingPlanGroup: group };
      },
      item,
      "2099-06-02",
    );
  group.sellingPlans.nodes[0].billingPolicy.checkoutCharge.value.percentage = 25;
  await assert.rejects(run(), /charge/);
  group.sellingPlans.nodes[0].billingPolicy.checkoutCharge.value.percentage = 100;
  d.run(
    "insert into end_schedule values(?,'5','8',?)",
    shop,
    Date.parse("2099-06-03"),
  );
  await assert.rejects(run(), /Ineligible/);
  d.run("delete from end_schedule");
  Object.assign(item, { variant_count: 2, product_gid: "p" });
  d.run("update items set url='ok',product_gid='p',variant_count=2");
  await assert.rejects(run(), /Ineligible/);
  d.run(
    "insert into items(shop,id,url,product_gid,variant_count,stock,planonly,has_group)values(?,'6','ok','p',2,1,1,0)",
    shop,
  );
  await assert.rejects(run(), /Ineligible/);
  assert.equal(d.all("select * from pending_plans").length, 0);
});

test("PS-04-15 re-enabled external protection cannot authorize a date change", async () => {
  const { d, shop, item } = setup();
  d.run("delete from protections");
  let count = 0;
  await assert.rejects(
    updateShipDate(
      d,
      shop,
      async () => {
        count++;
      },
      item,
      "2099-06-02",
    ),
    /Ineligible/,
  );
  assert.equal(count, 0);
});
