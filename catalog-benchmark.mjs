import { database } from "./db.js";
import { sync } from "./shop.js";
import assert from "node:assert/strict";

const d = database(":memory:");
const shop = "benchmark.myshopify.com";
d.run("insert into stores(shop) values(?)", shop);
const count = 20000;
let stock = 0;
async function page(_, {after}) {
  const start = Number(after);
  const nodes = Array.from({length:100}, (_,i) => {
    const id = start+i;
    return {
      id: "gid://shopify/ProductVariant/"+id,
      displayName: "Product variant "+id,
      inventoryItem: {tracked:true},
      inventoryPolicy:"DENY",
      sellableOnlineQuantity: stock,
      sellingPlanGroups:{nodes:[]},
      product:{id:"gid://shopify/Product/"+Math.floor(id/4), variantsCount:{count:4},
        onlineStoreUrl:"https://example.org/products/"+Math.floor(id/4), requiresSellingPlan:false},
    };
  });
  return {productVariants:{nodes,pageInfo:{hasNextPage:start+100<count,endCursor:String(start+100)}}};
}
for (stock of [0,1,2,3]){
  const t = performance.now();
  await sync(d,shop,page);
  const ms = Math.round(performance.now()-t);
  assert.equal(d.one("select count(*) n from items where shop=? and stock=? and url is not null",shop,stock).n,count);
  console.log(stock===0?"insert":"refresh",count,ms,"ms");
}
