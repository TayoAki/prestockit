import { test } from 'node:test';
import assert from 'node:assert/strict';
import { database, expireRecords, confirmHandoff, vault } from './db.js';
import { notifications } from './alerts.js';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const day=86400000;
function fixture() {
  const d=database(':memory:');
  for(const shop of ['a','b']) {
    d.run('insert into stores(shop) values(?)',shop);
    d.run("insert into items(shop,id,url,stock) values(?,'1','https://example.org',0)",shop);
  }
  return d;
}
test('retention boundaries, tenant isolation and open cases',()=>{
  const d=fixture(), now=Date.now();
  for (const shop of ['a','b']) {
    for(const [key,age,sent,attempt,failed] of [
      ['old',90,null,0,null],['recent',89,null,0,null],
      ['sent',100,now-30*day,7,now-31*day],
      ['newSent',100,now-29*day,7,now-31*day],
      ['failed',99,null,7,now-30*day],['newFailure',99,null,7,now-29*day]
    ]) d.run("insert into alerts(shop,id,recipient,created,sent,attempt,failed_at) values(?,'1',?,?,?,?,?)",
      shop,key,now-age*day,sent,attempt,failed);
    d.run("insert into orders(shop,id,cached_at) values(?,'1',?)",shop,now-30*day);
    d.run("insert into requests(shop,id) values(?,'open'),(?,'done')",shop,shop);
    confirmHandoff(d,shop,'done');
    assert.throws(()=>confirmHandoff(d,shop,'done'));
    d.run("update requests set handed_at=? where shop=? and id='done'",now-30*day,shop);
  }
  expireRecords(d,'a',now-1);
  assert.equal(d.one("select count(*) n from alerts where shop='a'").n,6);
  expireRecords(d,'a',now);
  assert.deepEqual(d.all("select recipient from alerts where shop='a' order by recipient").map(x=>x.recipient),['newFailure','newSent','recent']);
  assert.equal(d.one("select count(*) n from alerts where shop='b'").n,6);
  assert.equal(d.one('select shop from orders').shop,'b');
  assert.deepEqual(d.all("select id from requests where shop='a'").map(x=>x.id),['open']);
  assert.equal(d.one("select count(*) n from requests where shop='b'").n,2);
});
test('expired pending alerts never send, fresh consent resets final failure',async()=>{
  const d=fixture(), v=vault(Buffer.alloc(32,1));
  const n=notifications(d,v,{DATA_KEY:'test'});
  n.subscribe('a','1','test@example.org');
  d.run("update alerts set created=? where shop='a'",Date.now()-91*day);
  d.run("update items set stock=2 where shop='a'");
  let sends=0;
  await n.send('a',async()=>{sends++;return {ok:true}});
  assert.equal(sends,0);
  assert.equal(d.one('select attempt from alerts').attempt,0);
  d.run("update items set stock=0 where shop='a'");
  d.run("update alerts set attempt=7 where shop='a'");
  assert.ok(d.one('select failed_at from alerts').failed_at);
  n.subscribe('a','1','test@example.org');
  assert.equal(d.one('select failed_at from alerts').failed_at,null);
  expireRecords(d,'a',Date.now()+31*day);
  assert.equal(d.one('select count(*) n from alerts').n,1);
});
test('legacy records get migration timestamps only once and sweeps are bounded',t=>{
  const dir=mkdtempSync(join(tmpdir(),'retention-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path=join(dir,'legacy.db'), old=new DatabaseSync(path);
  old.exec("create table orders(shop text,id text,units integer,primary key(shop,id)); insert into orders values('a','0',2)");
  old.close();
  const d=database(path);
  assert.ok(d.one('select cached_at from orders').cached_at);
  d.run('update orders set cached_at=1');
  const reopened=database(path);
  assert.equal(reopened.one('select cached_at from orders').cached_at,1);
  for(let i=1;i<=500;i++) reopened.run("insert into orders(shop,id) values('a',?)",String(i));
  assert.equal(expireRecords(reopened,'a',Date.now()+31*day),true);
  assert.equal(reopened.one('select count(*) n from orders').n,1);
  assert.equal(expireRecords(reopened,'a',Date.now()+31*day),false);
  assert.equal(reopened.one('select count(*) n from orders').n,0);
});
test('sensitive fields reject cross-shop reads, changed ciphertext and wrong keys',()=>{
  const v=vault(Buffer.alloc(32,1)), other=vault(Buffer.alloc(32,2));
  for(const field of ['test@example.org',{message:{to:['test@example.org']}},{customer:{id:12}},{accessToken:'example'}]){
    const encrypted=v.seal('a',field);
    assert.notEqual(encrypted,v.seal('a',field));
    assert.deepEqual(v.open('a',encrypted),field);
    assert.throws(()=>v.open('b',encrypted));
    assert.throws(()=>other.open('a',encrypted));
    const raw=Buffer.from(encrypted,'base64');
    raw[raw.length-1]^=1;
    assert.throws(()=>v.open('a',raw.toString('base64')));
  }
});
