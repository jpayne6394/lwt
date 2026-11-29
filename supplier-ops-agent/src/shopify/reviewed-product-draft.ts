import { workerShopify } from './synapse-inventory-apply.ts';
import type { GraphqlExecutor } from './shopify-sync-client.ts';

type Packet={id:string; shop:string; title:string; sku:string; supplier:string; price:string; imageUrl:string|null; mode:'check'|'create'};
type Product={id:string;title:string;status:string;tags:string[];variants:{nodes:{sku:string;price:string}[]}};
type Probe={data:{shop:{myshopifyDomain:string;currencyCode:string};currentAppInstallation:{accessScopes:{handle:string}[]};
  ours:{nodes:Product[]};duplicates:{nodes:{id:string}[]}}};
const fields='id title status tags variants(first:2) { nodes { sku price } }';
const query=`query ReviewProduct($receipt:String!,$duplicates:String!) {
  shop { myshopifyDomain currencyCode } currentAppInstallation { accessScopes { handle } }
  ours: products(first:2,query:$receipt) {nodes {${fields}}}
  duplicates: products(first:1,query:$duplicates) {nodes {id}}
}`;
const create=`mutation CreateReviewedProduct($input:ProductSetInput!) {
  productSet(input:$input,synchronous:true) {product {${fields}} userErrors {field message}}
}`;
const noWrite=(reason:string)=>({ok:false,wrote:false,reason});
const unknown=()=>({ok:false,reason:'unconfirmed'});
const quoted=(s:string)=>'"'+s.replace(/[\\"():]/g,c=>'\\'+c)+'"';

export async function createReviewedDraft(p:Packet,graph:GraphqlExecutor) {
  if (!p || p.shop!=='living-well-today-international.myshopify.com' || !/^[a-f0-9-]{36}$/.test(p.id) ||
    !['create','check'].includes(p.mode) || !p.title?.trim() || !p.sku?.trim() || !p.supplier?.trim() ||
    !/^\d{1,10}\.\d{2}$/.test(p.price) || Number(p.price)<=0) return noWrite('store_changed');
  const tag='synapse-review-'+p.id;
  const verified=(product?:Product)=>Boolean(product && /^gid:\/\/shopify\/Product\/[1-9]\d*$/.test(product.id) &&
    product.tags.includes(tag) && product.title===p.title && product.status==='DRAFT' && product.variants.nodes.length===1 &&
    product.variants.nodes[0]?.sku===p.sku && Number(product.variants.nodes[0].price)===Number(p.price));
  const receipt=(product:Product)=>({ok:true,productId:product.id,price:p.price});
  let probe:Probe;
  try {probe=await graph(query,{receipt:'tag:'+quoted(tag),duplicates:'sku:'+quoted(p.sku)+' OR title:'+quoted(p.title)}) as Probe;}
  catch {return noWrite('preflight_unavailable');}
  const d=probe?.data;
  if (d?.shop?.myshopifyDomain!==p.shop || d.shop.currencyCode!=='USD' || !d.ours?.nodes || !d.duplicates?.nodes) return noWrite('store_changed');
  if (d.ours.nodes.length) return d.ours.nodes.length===1 && verified(d.ours.nodes[0]) ? receipt(d.ours.nodes[0]!) : unknown();
  if (p.mode==='check') return noWrite('draft_missing');
  if (d.duplicates.nodes.length) return noWrite('duplicate_product');
  if (!d.currentAppInstallation?.accessScopes?.some(s=>s.handle==='write_products')) return noWrite('writer_scope_missing');
  const input={title:p.title,status:'DRAFT',vendor:p.supplier,tags:['supplier-agent-draft',tag],
    productOptions:[{name:'Title',values:[{name:'Default Title'}]}],
    variants:[{sku:p.sku,price:p.price,optionValues:[{optionName:'Title',name:'Default Title'}],inventoryItem:{tracked:true}}],
    ...(p.imageUrl ? {files:[{originalSource:p.imageUrl,contentType:'IMAGE',alt:p.title}]} : {})};
  try {
    const result=await graph(create,{input}) as {data:{productSet:{product?:Product;userErrors:unknown[]}}};
    const out=result?.data?.productSet;
    if (out && !out.product && out.userErrors?.length) return noWrite('shopify_rejected');
    return out?.product && !out.userErrors?.length && verified(out.product) ? receipt(out.product) : unknown();
  } catch {return unknown();}
}

export async function redeemProductReview(ticket:{id:string;secret:string}) {
  if (!ticket || !/^[0-9a-f-]{36}$/.test(ticket.id) || !/^[a-f0-9]{64}$/.test(ticket.secret)) return noWrite('invalid_ticket');
  const claim=await fetch('https://synapse-lwt.vercel.app/api/inventory-worker/listing-claim',{method:'POST',
    headers:{'content-type':'application/json'},body:JSON.stringify(ticket),redirect:'error',signal:AbortSignal.timeout(12_000)});
  if (!claim.ok) return noWrite('invalid_ticket');
  const client=workerShopify();
  if (!client) return noWrite('writer_not_configured');
  return createReviewedDraft(await claim.json() as Packet,client.graphql.bind(client));
}
