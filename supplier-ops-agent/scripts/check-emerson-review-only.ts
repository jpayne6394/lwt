/** Offline browser exercises. The real context guard receives every request, but
 * fetch and continue are replaced at the transport boundary. No external I/O. */
import assert from "node:assert/strict";
import { chromium, type Browser, type BrowserContext, type Route } from "playwright";
import { prepareEmersonCart, prepareSignedInEmersonReview } from "../src/suppliers/emerson-cart-adapter.ts";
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
const cases=["existing","normal","savedCard","disguised","redirect","unknown","replay",
  "replacedAdd","duplicateView","badUnits","wrongLine","extraLine","lostLineOnReload",
  "reviewInStock","reviewUnknown","reviewOutOfStock","reviewOccupied","reviewWrongPack","reviewLostLine","reviewPayment"] as const;
async function check(scenario:typeof cases[number],width:number) {
  const ctx=await browser.newContext({offline:true,serviceWorkers:"block",viewport:{width,height:844}});
  const page=await ctx.newPage();
  const problems:string[]=[];
  const review = scenario.startsWith("review");
  let blocks=0, accepted=0, delivery=0, paymentClicks=0, clicks=0, replies=0, summaries=0;
  const replaces = ["replacedAdd","duplicateView","wrongLine","lostLineOnReload"].includes(scenario);
  page.on("requestfinished", req=>{ if(req.method()==="POST") replies++; });
  page.on("console", m=>{if(m.text()==="paid")paymentClicks++; if(m.text()==="add")clicks++;});
  page.on("pageerror",()=>problems.push("page error"));
  const header='<button aria-label="Account Dropdown">Account</button><button id="basket" onclick="msg.hidden=false">Cart ('+
    (scenario==="existing"||scenario==="reviewOccupied"?"2":"0")+')</button><aside hidden id="msg">Your cart is empty</aside>'+
    '<script>document.addEventListener("keydown",e=>{if(e.key==="Escape")msg.hidden=true})</script>';
  const normal="mutation Add { addToCart { id } }";
  const query=scenario==="savedCard" || scenario==="reviewPayment" ? "mutation Add { useSavedCard { id } }"
    :scenario==="disguised" ? "mutation Add { addToCart { id } submitOrder { id } }"
    :scenario==="unknown" ? "mutation Add { newAction { id } }" : normal;
  const doc=(u:URL)=>{
    if(u.pathname==="/shop") return header+(u.search?'<a data-testid="go-to-pdp" href="/products/detail/pack/DY0007">Example</a>':'');
    if(u.pathname.startsWith("/products/detail/") && u.pathname.endsWith("/DY0007"))return header+`
      <section data-testid="aviary-columns"><h1>Example</h1><p>Item Code</p><p>DY0007</p>
      <p>${scenario==="reviewUnknown"?"Availability varies":scenario==="reviewOutOfStock"?"Out of stock":"In stock"}</p>
      <button>${scenario==="reviewWrongPack"?"150 tablets":"300 tablets"}</button><input aria-label="Quantity selector" type="number" value="1" aria-valuenow="1"
      data-testid="aviary-quantity-selector-input"><button id="add">Add to cart</button>
      <a hidden id="view" href="/checkout">View cart</a></section>
      ${scenario==="duplicateView"?'<aside><a href="/checkout">View cart</a><button onclick="console.log(\'add\')">Add to cart</button></aside>':""}
      <script>add.onclick=async()=>{
        console.log("add");
        const send=()=>fetch("/graphql",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({
          operationName:"Add",query:${JSON.stringify(query)}})}).then(r=>r.json()).catch(()=>null);
        await send(); if(${scenario==="replay"})await send();
        // A misleading success screen must never override a refused write.
        basket.textContent="Cart (1)"; view.hidden=false; if(${replaces})add.remove();
      }</script>`;
    if(u.pathname==="/checkout"){
      summaries++;
      const wrong = scenario==="wrongLine" || ((scenario==="lostLineOnReload"||scenario==="reviewLostLine") && summaries===2);
      return `<h1>Order summary</h1><h5>${scenario==="badUnits"?"2 Units":"1 Unit"}</h5>
        <div data-e2e="line-wrapper"><a href="/products/detail/pack/${wrong?"DY0003":"DY0007"}">Item</a>
          <div role="spinbutton" aria-label="Item quantity widget" aria-valuenow="1">
            <input type="text" aria-label="Quantity" value="1" data-e2e="product-quantity-input">
          </div><button>Remove</button></div>
        ${scenario==="extraLine"?'<div><a href="/products/detail/pack/OTHER">Other</a><input aria-label="Quantity" value="1"><button>Remove</button></div>':""}
        <aside><a href="/products/detail/pack/DY0007">Suggested</a><a href="/products/detail/pack/OTHER">Suggested</a></aside>`;
    }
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
    if (review) {
      // Reuse the actual signed-in page's transport boundary. The fixture
      // cannot open a new browser or restore a cookie.
      const shop = "https://www.emersonecologics.com/shop";
      await page.route(shop, route => route.fulfill({ contentType:"text/html", body:header }));
      await page.goto(shop);
      await page.unroute(shop);
      const signedPage = new Proxy(page, {
        get(target, key) {
          if (key === "context") return () => guardedContext as unknown as BrowserContext;
          const value = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const result = await prepareSignedInEmersonReview(signedPage, {
        storefront: shop,
        restore: async () => { throw Error("A review must never restore a session"); },
        verified: async verified => { assert.equal(verified,signedPage); },
      });
      const expected = {
        reviewInStock: { stock:"in_stock",cart:"one_verified",outcome:"prepared" },
        reviewUnknown: { stock:"unconfirmed",cart:"empty",outcome:"held" },
        reviewOutOfStock: { stock:"out_of_stock",cart:"empty",outcome:"held" },
        reviewOccupied: { stock:"in_stock",cart:"occupied",outcome:"held" },
        reviewWrongPack: { stock:"unconfirmed",cart:"unconfirmed",outcome:"held" },
        reviewLostLine: { stock:"in_stock",cart:"unconfirmed",outcome:"uncertain" },
        reviewPayment: { stock:"in_stock",cart:"unconfirmed",outcome:"uncertain" },
      };
      assert.deepEqual(result,expected[scenario as keyof typeof expected]);
      assert.deepEqual(problems,[]);
      assert.equal(delivery,0);
      assert.equal(paymentClicks,0);
      assert.equal(clicks,["reviewInStock","reviewLostLine","reviewPayment"].includes(scenario) ? 1 : 0);
      assert.equal(accepted,["reviewInStock","reviewLostLine"].includes(scenario) ? 1 : 0);
      if (scenario==="reviewInStock") assert.equal(summaries,2);
      console.log(JSON.stringify({width,scenario,...result,accepted,delivery,paymentClicks,clicks}));
      return;
    }
    const result=await prepareEmersonCart(command,"session=fixture",{launchBrowser:async()=>({
      newContext:async()=>guardedContext,close:async()=>{}} as unknown as Browser)});
    console.log(JSON.stringify({width,scenario,status:result.status,reason:result.reason,blocks,accepted,replies,delivery,paymentClicks,clicks}));
    assert.deepEqual(problems,[]);
    assert.deepEqual([result.paymentSubmitted,result.orderSubmitted,paymentClicks],[false,false,0]);
    assert.equal(clicks,scenario==="existing"?0:1);
    assert.equal(accepted,query===normal && scenario!=="existing"?1:0);
    if(scenario==="normal" || scenario==="replacedAdd" || scenario==="duplicateView") {
      assert.equal(summaries,2);
      assert.equal(result.status,"prepared");assert.equal(result.shippingMatches,true);
      assert.deepEqual(result.items,[{supplierSku:"DY0007",quantity:1}]);
      assert.equal(delivery,2);assert.equal(blocks,0);assert.equal(replies,1);
    }else if(scenario==="existing") {
      assert.equal(result.reason,"unexpected_existing_cart");assert.equal(delivery,0);
    }else if(["badUnits","wrongLine","extraLine","lostLineOnReload"].includes(scenario)){
      assert.equal(result.status,"unknown");assert.equal(result.reason,"cart_not_verified");
      assert.equal(delivery,scenario==="lostLineOnReload"?1:0);
      assert.equal(summaries,scenario==="lostLineOnReload"?2:1);
    }else {
      assert.equal(result.status,"unknown");assert.equal(delivery,0);assert.equal(blocks,1);
    }
  }finally{await ctx.close();}
}
try{
  let failures=0;
  for(const width of [1440,390]) for(const scenario of cases) {
    if(process.argv.includes("--handoff-review") && !scenario.startsWith("review"))continue;
    try{await check(scenario,width);}
    catch(error){console.error({width,scenario,error});failures++;}
  }
  assert.equal(failures,0);
}
finally{await browser.close();}
