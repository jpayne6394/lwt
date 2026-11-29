import assert from 'node:assert/strict';
import test from 'node:test';
import {createReviewedDraft} from '../src/shopify/reviewed-product-draft.ts';

const p={id:'5866140a-ef48-499f-89e5-9fb6423b11ae',shop:'living-well-today-international.myshopify.com',sku:'REVIEW-QA',
  title:'Test package 100 ml',supplier:'Test supplier',price:'27.50',imageUrl:'https://cdn.shopify.com/example.png',mode:'create' as const};
const draft={id:'gid://shopify/Product/123',title:p.title,status:'DRAFT',tags:['synapse-review-'+p.id],variants:{nodes:[{sku:p.sku,price:'27.5'}]}};
const probe=()=>({data:{shop:{myshopifyDomain:p.shop,currencyCode:'USD'},currentAppInstallation:{accessScopes:[{handle:'write_products'}]},
  ours:{nodes:[] as typeof draft[]},duplicates:{nodes:[] as {id:string}[]}}});
test('one approved price and supplier image are sent together as an unpublished draft',async()=>{
  const calls:string[]=[];
  const result=await createReviewedDraft(p,async(doc,vars)=>{
    calls.push(doc);
    if (doc.startsWith('query')) return probe();
    const input=vars.input as {status:string;variants:{price:string;sku:string}[];files:{originalSource:string}[]};
    assert.equal(input.status,'DRAFT');assert.equal(input.variants[0]!.price,p.price);assert.equal(input.variants[0]!.sku,p.sku);
    assert.equal(input.files[0]!.originalSource,p.imageUrl);assert(!('id' in input));
    return {data:{productSet:{product:draft,userErrors:[]}}};
  });
  assert.deepEqual(result,{ok:true,productId:draft.id,price:'27.50'});assert.equal(calls.length,2);
});
test('receipt lookup, duplicate listing and missing permission cannot send a second creation',async()=>{
  for(const scenario of ['recover','missing','duplicate','scope','different-price']){
    let calls=0;const res=await createReviewedDraft({...p,mode:scenario==='missing'?'check':'create'},async doc=>{
      calls++;assert(doc.startsWith('query'));const r=probe();
      if(scenario==='recover')r.data.ours.nodes.push(draft);
      if(scenario==='different-price')r.data.ours.nodes.push({...draft,variants:{nodes:[{sku:p.sku,price:'18.00'}]}});
      if(scenario==='duplicate')r.data.duplicates.nodes.push({id:'existing'});
      if(scenario==='scope')r.data.currentAppInstallation.accessScopes=[];
      return r;
    });assert.equal(calls,1);assert.equal(res.ok,scenario==='recover');
  }
});
test('a lost creation response stays unconfirmed',async()=>{
  const result=await createReviewedDraft(p,async doc=>{if(doc.startsWith('query'))return probe();throw new Error('timeout');});
  assert.deepEqual(result,{ok:false,reason:'unconfirmed'});
});
