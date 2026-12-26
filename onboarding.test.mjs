import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {JSDOM} from 'jsdom';
const read=path=>readFileSync(path,'utf8');
const html=read('admin.html');
const doc=new JSDOM(html).window.document;
const guide=doc.querySelector('#setup').textContent;
test('onboarding matches the released section block and proxy',()=>{
 const schema=JSON.parse(read('extensions/preorder/blocks/preorder.liquid').split('{% schema %}')[1].split('{% endschema %}')[0]);
 assert.equal(schema.target,'section');
 assert.ok(guide.includes('Apps → '+schema.name));
 assert.ok(guide.includes(schema.settings.find(s=>s.id==='proxy').default));
 assert.match(guide,/unpublished copy/);
 assert.match(guide,/one block per template/);
 assert.match(guide,/in-stock variants/);
 assert.match(guide,/Buy it now/);
 assert.match(guide,/Remove block/);
});
test('editor shortcut targets the default product and explains preview limits',()=>{
 assert.match(read('server.js'),/themes\/current\/editor\?template=product&addAppBlockId="\s*\+\s*env.SHOPIFY_API_KEY\s*\+\s*"\/preorder&target=mainSection/);
 assert.match(html,/editor.href = data.theme/);
 assert.match(html,/duplicates before saving/);
 assert.match(guide,/all variants and removes other sales channels/);
 for(const label of ['Sync products','Require selling plan','Publish preorder','Pause preorder','Allow ordinary purchases'])assert.ok(guide.includes(label));
});
