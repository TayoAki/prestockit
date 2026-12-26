import test from "node:test";
import assert from "node:assert/strict";
import { database } from "./db.js";

test("batch writes rebind tenant and values, switch statements and recover after rollback", () => {
  const d = database(":memory:");
  const add = "insert into stores(shop) values(?)";
  const write = "update stores set dirty=? where shop=?";
  d.atomic(() => {
    d.run(add,"a"); d.run(add,"b");
    d.run(write,11,"a"); d.run(write,22,"b");
  });
  assert.throws(()=>d.atomic(()=>{
    d.run(write,0,"a");
    d.run(add,"a");
  }), /UNIQUE/);
  assert.equal(d.one("select dirty from stores where shop=?","a").dirty,11);
  d.atomic(()=>d.run(write,33,"a"));
  assert.equal(d.one("select dirty from stores where shop=?","a").dirty,33);
  assert.equal(d.one("select dirty from stores where shop=?","b").dirty,22);
});
