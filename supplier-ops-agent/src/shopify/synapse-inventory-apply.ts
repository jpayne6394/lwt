import { ShopifyAdminGraphqlClient } from "./admin-graphql-client.ts";

const store = "living-well-today-international.myshopify.com";
const claimUrl = "https://app.livingwellinternational.com/api/inventory-worker/claim";
export const inventoryRead = `query AuditVariant($id: ID!) {
  shop { myshopifyDomain currencyCode } currentAppInstallation { accessScopes { handle } }
  productVariant(id: $id) { id price compareAtPrice inventoryPolicy product { id status }
    inventoryItem { id tracked inventoryLevels(first: 2) { nodes { id location { id } quantities(names:["available"]) { name quantity } } pageInfo { hasNextPage } } }
  }
}`;
export const inventoryWrite = `mutation AuditStock($input: InventorySetQuantitiesInput!) {
  inventorySetQuantities(input:$input) { inventoryAdjustmentGroup { createdAt } userErrors { field message } }
}`;
export const priceWrite = `mutation AuditSale($productId:ID!, $variants:[ProductVariantsBulkInput!]!) {
  productVariantsBulkUpdate(productId:$productId,variants:$variants) { productVariants { id price compareAtPrice } userErrors { field message } }
}`;

type Ticket = { id: string; secret: string };
type Packet = {shop:string; before:{productId:string;variantId:string;inventoryItemId:string;levelId:string|null;available:number|null;policy:string;price:number;compareAt:number|null}; targets:{quantity?:number;price?:number;compareAt?:number|null}};
type Variant = { id:string;price:string;compareAtPrice:string|null;inventoryPolicy:string;product:{id:string;status:string};inventoryItem:{id:string;tracked:boolean;inventoryLevels:{nodes:{id:string;location:{id:string};quantities:{name:string;quantity:number}[]}[];pageInfo:{hasNextPage:boolean}}}};
type Graph = (q:string,v:Record<string,unknown>)=>Promise<any>;

export async function applyVerifiedInventory(packet:Packet, graphql:Graph) {
  const {before,targets}=packet;
  const blocked=(reason:string)=>({ok:false,reason});
  if (packet.shop !== store || !/^gid:\/\/shopify\/ProductVariant\/[1-9]\d*$/.test(before?.variantId) || !targets || !Object.keys(targets).length
    || Object.keys(targets).some(k=>!["quantity","price","compareAt"].includes(k))) return blocked("store_changed");
  const current=await graphql(inventoryRead,{id:before.variantId});
  const data=current.data, variant:Variant|undefined=data?.productVariant;
  if (data?.shop?.myshopifyDomain!==store || data.shop.currencyCode!=="USD" || !variant || variant.id!==before.variantId || variant.product.id!==before.productId
    || variant.product.status!=="ACTIVE" || variant.inventoryItem.id!==before.inventoryItemId) return blocked("store_changed");
  const grants=new Set(data.currentAppInstallation?.accessScopes?.map((s:{handle:string})=>s.handle));
  if ((targets.quantity!==undefined && !grants.has("write_inventory")) || (targets.price!==undefined && !grants.has("write_products"))) return blocked("writer_scope_missing");
  const levels=variant.inventoryItem.inventoryLevels, level=levels.nodes[0];
  if (targets.quantity!==undefined && (!Number.isSafeInteger(targets.quantity) || targets.quantity<0 || !variant.inventoryItem.tracked || !level
    || levels.nodes.length!==1 || levels.pageInfo.hasNextPage || level.id!==before.levelId || level.quantities.find(q=>q.name==="available")?.quantity!==before.available
    || (targets.quantity===0 && variant.inventoryPolicy!=="DENY"))) return blocked("store_changed");
  if (targets.price!==undefined && (!Number.isFinite(targets.price) || targets.price<=0 || before.price<=0 || Math.abs(targets.price-before.price)/before.price>0.25
    || Number(variant.price)!==before.price || (variant.compareAtPrice===null?null:Number(variant.compareAtPrice))!==before.compareAt
    || (targets.compareAt!==null && (targets.compareAt===undefined || !Number.isFinite(targets.compareAt) || targets.compareAt<=targets.price)))) return blocked("store_changed");
  if (targets.quantity!==undefined) {
    const r=await graphql(inventoryWrite,{input:{name:"available",reason:"correction",quantities:[{inventoryItemId:before.inventoryItemId,locationId:level!.location.id,quantity:targets.quantity,compareQuantity:before.available}]}});
    const applied=r.data?.inventorySetQuantities;
    if (!applied?.inventoryAdjustmentGroup || !Array.isArray(applied.userErrors) || applied.userErrors.length) return blocked("shopify_rejected");
  }
  if (targets.price!==undefined) {
    const r=await graphql(priceWrite,{productId:before.productId,variants:[{id:before.variantId,price:targets.price.toFixed(2),compareAtPrice:targets.compareAt?.toFixed(2)??null}]});
    const applied=r.data?.productVariantsBulkUpdate;
    if (applied?.productVariants?.[0]?.id!==before.variantId || !Array.isArray(applied.userErrors) || applied.userErrors.length) return blocked("shopify_rejected");
  }
  return {ok:true};
}

export async function redeemInventoryAudit(ticket: Ticket) {
  if (!ticket || !/^[0-9a-f-]{36}$/.test(ticket.id) || !/^[0-9a-f]{64}$/.test(ticket.secret)) return {ok:false,reason:"invalid_ticket"};
  const grant = await fetch(claimUrl,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(ticket),redirect:"error",signal:AbortSignal.timeout(12_000)});
  if (!grant.ok) return {ok:false,reason:"invalid_ticket"};
  const packet=await grant.json() as Packet;
  const shop=process.env.SHOPIFY_STORE_DOMAIN ?? process.env.SHOPIFY_SHOP, accessToken=process.env.SHOPIFY_ADMIN_ACCESS_TOKEN ?? process.env.SHOPIFY_ACCESS_TOKEN;
  if (shop!==store || !accessToken) return {ok:false,reason:"writer_not_configured"};
  // This operation is validated against 2026-01, including Shopify's quantity comparison.
  const client=new ShopifyAdminGraphqlClient({shop,accessToken,apiVersion:"2026-01"});
  return applyVerifiedInventory(packet,(query,vars)=>client.graphql(query,vars));
}
