import test from "node:test";
import assert from "node:assert/strict";
import { graphql, restoreSales } from "./shop.js";

test("Shopify failures log only safe categories and never replay a mutation", async () => {
  for (const [status,code,name] of [
    [503,null,"ShopifyHttp503"],
    [200,"THROTTLED","ShopifyThrottled"],
    [200,"ACCESS_DENIED","ShopifyScopeDenied"],
    [200,"unexpected","ShopifyGraphQL"],
  ]) {
    let calls = 0;
    const g = graphql("qa.myshopify.com","fixture",async () => {
      calls++;
      return Response.json({errors:[{message:"sensitive",extensions:{code}}]},{status});
    });
    await assert.rejects(g("mutation Test {}", {}), {name});
    assert.equal(calls,1);
  }
});

test("restore blocks missing ownership and plan conflicts before any write", async () => {
  const item = { id:"1", variant_count:1 };
  await assert.rejects(restoreSales({one:()=>null},"a",null,item),{name:"RestoreOwnershipConflict"});
  const d = { one:q=>q.includes("protections") ? {} : null };
  const g = async()=>({productVariant:{inventoryPolicy:"CONTINUE"}});
  await assert.rejects(restoreSales(d,"a",g,item),{name:"RestoreInventoryConflict"});
});
