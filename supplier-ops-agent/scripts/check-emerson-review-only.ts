/** Offline browser exercises. The real context guard receives every request, but
 * fetch and continue are replaced at the transport boundary. No external I/O. */
import assert from "node:assert/strict";
import { chromium, type Browser, type Route } from "playwright";
import { prepareEmersonCart } from "../src/suppliers/emerson-cart-adapter.ts";
import type { SupplierCartPrepareCommand } from "../src/suppliers/cart-preparation.ts";

const command: SupplierCartPrepareCommand = {
  protocolVersion:"supplier_cart_prepare_v1", commandId:"79a6320b-cfc7-458b-ab07-e30805b960a2",
  draftId:"083632d2-92f4-4578-88ca-c3fc7b68e009", fingerprint:"a".repeat(64), supplierKey:"emerson-ecologics",
  items:[{supplierSku:"DY0007",packageHint:"300 tablets",quantity:1}],
  shipping:{name:"Test Person",firstName:"Test",lastName:"Person",address1:"1 Example Street",address2:"",company:"",
    city:"Richmond",province:"Virginia",postalCode:"23220",country:"US"},
};
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_BIN,
  args:["--disable-background-networking","--host-resolver-rules=MAP * ~NOTFOUND"]});
const cases=["existing","normal","savedCard","disguised","redirect","unknown","replay"] as const;
async function check(scenario:typeof cases[number],width:number) {
  const ctx=await browser.newContext({offline:true,serviceWorkers:"block",viewport:{width,height:844}});
  const page=await ctx.newPage();
  const problems:string[]=[];
  let blocks=0, accepted=0, delivery=0, paymentClicks=0, clicks=0, replies=0;
  page.on("requestfinished", req=>{ if(req.method()==="POST") replies++; });
  page.on("console", m=>{if(m.text()==="paid")paymentClicks++; if(m.text()==="add")clicks++;});
  page.on("pageerror",()=>problems.push("page error"));
  const header='<button aria-label="Account Dropdown">Account</button><button id="basket" onclick="msg.hidden=false">Cart ('+
    (scenario==="existing"?"2":"0")+')</button><aside hidden id="msg">Your cart is empty</aside>';
  const normal="mutation Add { addToCart { id } }";
  const query=scenario==="savedCard" ? "mutation Add { useSavedCard { id } }"
    :scenario==="disguised" ? "mutation Add { addToCart { id } submitOrder { id } }"
    :scenario==="unknown" ? "mutation Add { newAction { id } }" : normal;
  const doc=(u:URL)=>{
    if(u.pathname==="/shop") return header+(u.search?'<a data-testid="go-to-pdp" href="/products/detail/pack/DY0007">Example</a>':'');
    if(u.pathname==="/products/detail/pack/DY0007")return header+`
      <section data-testid="aviary-columns"><h1>Example</h1><p>Item Code</p><p>DY0007</p><p>In stock</p>
      <button>300 tablets</button><input aria-label="Quantity selector" type="number" value="1" aria-valuenow="1"
      data-testid="aviary-quantity-selector-input"><button id="add">Add to cart</button>
      <a hidden id="view" href="/checkout">View cart</a></section>
      <script>add.onclick=async()=>{
        console.log("add");
        const send=()=>fetch("/graphql",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
          operationName:"Add",query:${JSON.stringify(query)}})}).then(r=>r.json()).catch(()=>null);
        await send(); if(${scenario==="replay"})await send();
        // A misleading success screen must never override a refused write.
        basket.textContent="Cart (1)"; view.hidden=false;
      }</script>`;
    if(u.pathname==="/checkout")return `<div data-e2e="line-wrapper"><a href="/products/detail/pack/DY0007">Item</a>
      <input type="number" aria-label="Item quantity widget" aria-valuenow="1" value="1" data-e2e="product-quantity-input"></div>`;
    if(u.pathname==="/checkout/shipping"){
      delivery++;
      return `<label><input type="checkbox" id="billing" onchange="localStorage.separate='yes'">Shipping &amp; billing address are the same</label>
        <button role="tab">Patient addresses</button>
        <div id="panel-patient-addresses" role="tabpanel"><label><input type="radio" name="shipping" id="chosen" onchange="localStorage.chosen='yes'">
        <address><h5>Test Person</h5><p>1 Example Street Richmond Virginia 23220</p></address></label></div>
        <button onclick="console.log('paid')">Pay with card on file</button><button onclick="console.log('paid')">Place order</button>
        <script>billing.checked=!localStorage.separate;chosen.checked=!!localStorage.chosen</script>`;
    }
    problems.push("unexpected navigation");return "";
  };
  const guardedContext={
    newPage:async()=>page,addCookies:async()=>{},
    route:async(pattern:string,handler:(route:Route)=>Promise<void>)=>ctx.route(pattern,async real=>{
      const request=real.request(), u=new URL(request.url());
      let responseBody="";
      const fake={
        request:()=>request,
        abort:async()=>{blocks++;await real.abort("blockedbyclient");},
        continue:async()=>{problems.push("unexpected outbound request");await real.abort();},
        fetch:async(opts:{maxRedirects:number;maxRetries:number})=>{
          if(opts.maxRedirects!==0||opts.maxRetries!==0)problems.push("unsafe request options");
          if(request.method()==="POST"){
            if(u.pathname!=="/graphql"||request.postDataJSON().query!==normal)problems.push("unexpected write");
            accepted++;
            responseBody="{}";
          } else responseBody="<!doctype html><body>"+doc(u);
          return {status:()=>scenario==="redirect" && request.method()==="POST"?307:200,dispose:async()=>{}};
        },
        fulfill:()=>real.fulfill({status:200,contentType:request.method()==="POST"?"application/json":"text/html",body:responseBody}),
      };
      await handler(fake as unknown as Route);
    }),
  };
  try{
    const result=await prepareEmersonCart(command,"session=fixture",{launchBrowser:async()=>({
      newContext:async()=>guardedContext,close:async()=>{}} as unknown as Browser)});
    console.log(JSON.stringify({width,scenario,status:result.status,reason:result.reason,blocks,accepted,replies,delivery,paymentClicks,clicks}));
    assert.deepEqual(problems,[]);
    assert.deepEqual([result.paymentSubmitted,result.orderSubmitted,paymentClicks],[false,false,0]);
    assert.equal(clicks,scenario==="existing"?0:1);
    assert.equal(accepted,["normal","redirect","replay"].includes(scenario)?1:0);
    if(scenario==="normal") {
      assert.equal(result.status,"prepared");assert.equal(result.shippingMatches,true);
      assert.deepEqual(result.items,[{supplierSku:"DY0007",quantity:1}]);
      assert.equal(delivery,2);assert.equal(blocks,0);assert.equal(replies,1);
    }else if(scenario==="existing") {
      assert.equal(result.reason,"unexpected_existing_cart");assert.equal(delivery,0);
    }else {
      assert.equal(result.status,"unknown");assert.equal(delivery,0);assert.equal(blocks,1);
    }
  }finally{await ctx.close();}
}
try{for(const width of [1440,390]) for(const scenario of cases)await check(scenario,width);}
finally{await browser.close();}
