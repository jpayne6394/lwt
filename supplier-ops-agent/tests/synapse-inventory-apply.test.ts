import assert from 'node:assert/strict';
import test from 'node:test';
import {applyVerifiedInventory} from '../src/shopify/synapse-inventory-apply.ts';
const variantId='gid://shopify/ProductVariant/123', shop='living-well-today-international.myshopify.com';
const before={productId:'p',variantId,inventoryItemId:'i',levelId:'l',available:0,policy:'DENY',price:40,compareAt:null};
function snapshot(shopDomain=shop, quantity=0, scopes=['write_inventory','write_products']) {
  return {data:{shop:{myshopifyDomain:shopDomain,currencyCode:'USD'},currentAppInstallation:{accessScopes:scopes.map(handle=>({handle}))},
    productVariant:{id:variantId,price:'40.00',compareAtPrice:null,inventoryPolicy:'DENY',product:{id:'p',status:'ACTIVE'},inventoryItem:{id:'i',tracked:true,
    inventoryLevels:{nodes:[{id:'l',location:{id:'loc'},quantities:[{name:'available',quantity}]}],pageInfo:{hasNextPage:false}}}}}};
}
test('inventory ticket writes exact expected quantity and retail sale only after checking live shop, variant and grants',async()=>{
  const writes:Record<string,any>[]=[];
  const result=await applyVerifiedInventory({shop,before,targets:{quantity:10,price:32,compareAt:40}},async(q,v)=>{
    if(q.startsWith('query')) return snapshot(); writes.push(v);
    return q.includes('AuditStock') ? {data:{inventorySetQuantities:{inventoryAdjustmentGroup:{createdAt:'now'},userErrors:[]}}}
      : {data:{productVariantsBulkUpdate:{productVariants:[{id:variantId}],userErrors:[]}}};
  });
  assert.equal(result.ok,true);assert.equal(writes[0]!.input.quantities[0].compareQuantity,0);assert.equal(writes[1]!.variants[0].price,'32.00');
  for(const initial of [snapshot('wrong.myshopify.com'),snapshot(shop,2),snapshot(shop,0,[])]) {
    let n=0;const denied=await applyVerifiedInventory({shop,before,targets:{quantity:10}},async()=>{n++;return initial;});
    assert.equal(denied.ok,false);assert.equal(n,1);
  }
});
test('nested Shopify rejection cannot produce success',async()=>{
  const result=await applyVerifiedInventory({shop,before,targets:{quantity:10}},async q=>q.startsWith('query')?snapshot():{data:{inventorySetQuantities:{userErrors:[{message:'changed'}]}}});
  assert.equal(result.ok,false);
});
