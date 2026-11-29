import test from "node:test";
import assert from "node:assert/strict";
import { findCatalogItems } from "../src/suppliers/catalog-finder.ts";
const make = (sku:string,title:string,path:string) => ({supplierId:"test",supplierName:"Supplier",sku,title,stockStatus:"in_stock" as const,capturedAt:"",productUrl:"https://example.com"+path,imageUrls:["https://cdn.shopify.com/photo.jpg"]});
const catalog=[make("Z8","Zinc 8oz","/products/zinc"),make("Z16","Zinc 16oz","/products/zinc-copy")];
test("name, size, SKU and canonical supplier paths keep different bottles separate",()=>{
  assert.equal(findCatalogItems(catalog,"zinc").total,2);
  assert.equal(findCatalogItems(catalog,"zinc 16 oz").products[0].sku,"Z16");
  assert.equal(findCatalogItems(catalog,"z16").products[0].imageUrl,catalog[1].imageUrls[0]);
  assert.equal(findCatalogItems(catalog,"","/products/zinc-copy/").products[0].sku,"Z16");
  assert.equal(findCatalogItems(catalog,"8 oz","/products/zinc-copy").total,0);
  assert.equal(findCatalogItems(catalog,"").total,0);
});
