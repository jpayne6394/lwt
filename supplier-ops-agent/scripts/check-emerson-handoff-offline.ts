/** Disconnected Chromium, synthetic supplier pages and transport. No real credentials or network.
 * Run unchanged on the base and candidate. A second context deliberately lacks the tab proof.
 */
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { chromium, type Browser, type BrowserContext, type Route } from "playwright";
import { createSerializedSupplierBrowserLauncher } from "../src/suppliers/browser-launcher.ts";
import { EmersonCatalogSupplierAdapter } from "../src/suppliers/emerson-catalog-adapter.ts";
import type { SupplierCartPrepareCommand } from "../src/suppliers/cart-preparation.ts";

const supplier = { id:"emerson-ecologics", name:"Emerson Ecologics", mode:"website" as const, brands:[], notes:"" };
const command: SupplierCartPrepareCommand = {
  protocolVersion:"supplier_cart_prepare_v1", commandId:"79a6320b-cfc7-458b-ab07-e30805b960a2",
  draftId:"083632d2-92f4-4578-88ca-c3fc7b68e009", fingerprint:"a".repeat(64), supplierKey:supplier.id,
  items:[{supplierSku:"DY0007",packageHint:"300 tablets",quantity:1}],
  shipping:{name:"Test Person",firstName:"Test",lastName:"Person",address1:"1 Example Street",address2:"",company:"",
    city:"Richmond",province:"Virginia",postalCode:"23220",country:"US"},
};
const origin="https://emersonecologics.com";
const cases=["inspect","inventory","fresh","reconcile","refused","late403","limited","occupied","duplicate","changed","wrongPack",
  "attended","attendedBlocked","attendedWrongAccount","attendedOccupied","attendedExpired","attendedRecovered"] as const;
const joined = process.argv.includes("--orders");
const attendedOnly = process.argv.includes("--attended");
const appRoot=process.argv[process.argv.indexOf("--dispatch")+1];
const gateway=process.argv[process.argv.indexOf("--dispatch")+2];
const dispatch = process.argv.includes("--dispatch")
  ? (await import(new URL("./emerson-dispatch-offline.mjs",import.meta.url).href)).runDispatch : undefined;
if (joined && !dispatch) throw new Error("Use the pinned dispatch check with the Synapse and gateway roots");
const workbench=joined ? (await import(pathToFileURL(appRoot+"/scripts/completion-audit/check-emerson-access.cjs").href)).default : undefined;
const engine=await chromium.launch({executablePath:process.env.CHROMIUM_BIN,headless:true,
  args:["--disable-background-networking","--host-resolver-rules=MAP * ~NOTFOUND"]});

async function exercise(scenario:typeof cases[number],width:number) {
  const contexts:BrowserContext[]=[];
  const problems:string[]=[], edits:string[]=[];
  let pages=0, forms=0, proof=0, units=0, summaries=0, deliveries=0, emptyReads=0, forbidden=0, unexpectedRenewals=0;
  let timeOffset=0;
  const attended=scenario.startsWith("attended");
  const card='<div aria-busy="false"><a aria-label="Example" data-testid="go-to-pdp" href="/products/detail/pack/DY0007">Example</a>'+
    '<span data-testid="aviary-dropdown-button-base">300 tablets</span><p>In stock</p><button>Add to cart</button></div>';
  const header=()=>`<button aria-label="Account Dropdown">Account</button>
    <button id="basket" onclick="drawer.hidden=false">Cart (${scenario==="occupied"||scenario==="attendedOccupied"?2:units})</button>
    <aside hidden id="drawer">Your cart is empty</aside>`;
  const write=(operation:string)=>`fetch('/graphql',{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({query:'mutation Edit { ${operation} { id } }'})}).then(r=>r.json())`;
  const row=(code:string)=>`<div data-e2e="line-wrapper"><a href="/products/detail/pack/${code}">Item</a>
    <div role="spinbutton" aria-label="Item quantity widget" aria-valuenow="1">
    <input value="1" data-e2e="product-quantity-input"></div>
    <button onclick="${write("removeFromCart")}.then(()=>this.parentElement.remove())">Remove</button></div>`;

  // This callback is the only supplier transport. Serve even policy-approved route.fetch from memory.
  async function response(route:Route, freshTab:boolean) {
    const req=route.request(), url=new URL(req.url());
    const html=(body:string,status=200)=>({body:"<!doctype html><body>"+body,status,contentType:"text/html"});
    const unexpected=()=>{problems.push("unexpected "+req.method()+" "+url.pathname);return html("blocked",403)};
    if(url.origin!==origin)return unexpected();
    if(req.method()==="POST" && url.pathname==="/graphql"){
      const query=req.postDataJSON()?.query;
      if(query==="mutation Edit { addToCart { id } }" && !units){edits.push("add");units=1;}
      else if(query==="mutation Edit { removeFromCart { id } }" && units===1){edits.push("remove");units=0;}
      else return unexpected();
      return {status:200,contentType:"application/json",body:"{}"};
    }
    if(req.method()!=="GET" || !req.isNavigationRequest())return unexpected();
    if(url.pathname==="/login" && attended) {
      forms++;
      if (scenario==="attendedBlocked") return html("<h1>Access denied</h1>",403);
      return html(`<input autofocus aria-label="Login email" id="email" value="orders@example.invalid" style="position:absolute;top:72px;left:56px">
        <input aria-label="Password" id="secret" type="password" style="position:absolute;top:118px;left:56px">
        <button style="position:absolute;top:168px;left:56px;width:140px"
         onclick="if(secret.value==='T'){sessionStorage.proof='yes';location.href='/shop'}">Sign in</button>`);
    }
    if(url.pathname==="/account/security" && attended) {
      const identity=scenario==="attendedWrongAccount"?"another@example.invalid":"orders@example.invalid";
      return html(`<label>Login email<input value="${identity}"></label>`);
    }
    if(url.pathname==="/login" && scenario==="fresh" && ++forms===1) {
      return html(`<label>Email<input id="email"></label><label>Password<input id="password" type="password"></label>
        <button onclick="sessionStorage.proof='yes';location.href='/shop'">Sign in</button>`);
    }
    if(url.pathname==="/shop"){
      const lookup=url.searchParams.get("query");
      if(lookup && lookup!=='"DY0007"')return unexpected();
      if(!proof++){
        if(scenario==="refused")return html(header()+card,403);
        if(scenario==="fresh" || attended)await contexts[0].addCookies([{url:origin+"/",name:"session",value:"example",secure:true}]);
        return html((attended?'<script>if(sessionStorage.proof!=="yes")throw Error("No operator sign-in")</script>':
          '<script>sessionStorage.proof="yes"</script>')+header()+card);
      }
      // The archived bug creates another context. It never inherits the first tab's proof.
      if(freshTab || scenario==="late403" || scenario==="limited")
        return html(header()+card,scenario==="limited"?429:403);
      if(!lookup && !units)emptyReads++;
      return html(`<script>if(sessionStorage.proof!=="yes")throw Error("tab evidence lost")</script>`+header()+card);
    }
    if(url.pathname==="/products/detail/pack/DY0007")return html(header()+`
      <section data-testid="aviary-columns"><h1>Example</h1><p>Item Code</p><p>DY0007</p><p>In stock</p>
      <button>${scenario==="wrongPack"?"150":"300"} tablets</button>
      <input aria-label="Quantity selector" type="number" value="1" aria-valuenow="1" data-testid="aviary-quantity-selector-input">
      <button id="add">Add to cart</button><a id="view" hidden href="/checkout">View cart</a></section>
      <script>add.onclick=async()=>{await ${write("addToCart")};basket.textContent="Cart (1)";view.hidden=false;add.remove()}</script>`);
    if(url.pathname==="/checkout"){
      summaries++;
      const sku=scenario==="changed" && summaries===2?"DY0003":"DY0007";
      return html(`<h1>Order summary</h1><h5>1 Unit</h5>${row(sku)}${scenario==="duplicate"?row(sku):""}
        <aside><a href="/products/detail/pack/OTHER">Suggestion</a></aside>`);
    }
    if(url.pathname==="/checkout/shipping"){
      deliveries++;
      return html(`<label><input type="checkbox" id="billing" onchange="sessionStorage.separate='yes'">Shipping &amp; billing address are the same</label>
        <button role="tab">Patient addresses</button>
        <div id="panel-patient-addresses" role="tabpanel"><label><input type="radio" name="shipping" id="chosen" onchange="sessionStorage.chosen='yes'">
        <address><h5>Test Person</h5><p>1 Example Street Richmond Virginia 23220</p></address></label></div>
        <button onclick="console.log('forbidden')">Place order</button><button onclick="console.log('forbidden')">Use saved card</button>
        <script>billing.checked=!sessionStorage.separate;chosen.checked=!!sessionStorage.chosen</script>`);
    }
    return unexpected();
  }

  const launch=createSerializedSupplierBrowserLauncher(async()=>{
    let ctx:BrowserContext|undefined;
    let live=true;
    return {
      once:()=>{}, isConnected:()=>live, close:async()=>{await ctx?.close();live=false},
      newContext:async()=>{
        assert.equal(ctx,undefined);
        ctx=await engine.newContext({offline:true,serviceWorkers:"block",viewport:{width,height:844}});
        const other=contexts.length>0;contexts.push(ctx);
        ctx.on("page",page=>{
          pages++;page.on("pageerror",()=>problems.push("page error"));
          page.on("console",m=>{if(m.text()==="forbidden")forbidden++;});
        });
        const intercept=ctx.route.bind(ctx);
        await intercept("**/*",async r=>r.fulfill(await response(r,other)));
        ctx.route=async (pattern,handler,options)=>intercept(pattern,async r=>{
          let reply:Awaited<ReturnType<typeof response>>|undefined;
          const local={
            request:()=>r.request(),abort:r.abort.bind(r),fallback:r.fallback.bind(r),
            continue:async()=>r.fulfill(await response(r,other)),
            fetch:async (opts:{maxRedirects:number;maxRetries:number})=>{
              if(opts.maxRedirects!==0 || opts.maxRetries!==0)problems.push("redirect or retry");
              reply=await response(r,other);
              return {status:()=>reply!.status,dispose:async()=>{}};
            },
            fulfill:()=>r.fulfill(reply!),
          };
          await handler(local as unknown as Route,r.request());
        },options);
        return ctx;
      },
    } as unknown as Browser;
  },3000);
  const adapter=new EmersonCatalogSupplierAdapter(supplier,{
    signedInCatalog:true,username:"orders@example.invalid",password:"synthetic-only",
    nowImpl:()=>Date.now()+timeOffset,
    cookieHeader:scenario==="fresh" || attended?undefined:"session=synthetic",launchCartBrowserImpl:launch,
    fetchImpl:async()=>{throw Error("no HTTP fallback")},
    authenticateSessionImpl:scenario==="fresh"?undefined:async()=>{unexpectedRenewals++;throw Error("unexpected renewal")},
  });
  let result="";
  try{
    if(workbench) {
      const name=attended?scenario:scenario==="refused"?"checkedColdStop":scenario==="occupied"?"checkedOccupied":"checkedFresh";
      await workbench.runJoined(engine,width,adapter,command,name,gateway,()=>{timeOffset+=61_000});
      result=name;
      assert.deepEqual([pages,unexpectedRenewals,forbidden,problems.length],[1,0,0,0]);
      assert.deepEqual(edits,scenario==="fresh"||scenario==="attended"||scenario==="attendedRecovered"?["add"]:[]);
      assert.equal(forms,Number(scenario==="fresh"||attended));
      if(scenario==="fresh"||scenario==="attended"||scenario==="attendedRecovered") assert.deepEqual([summaries,deliveries,units],[2,2,1]);
      if(scenario==="attendedExpired") {
        assert.equal((await adapter.prepareCart(command)).reason,"auth_required");
        assert.equal(pages,1);
      }
      return;
    }
    if (scenario==="attended" || scenario==="attendedBlocked" || scenario==="attendedWrongAccount" ||
        scenario==="attendedOccupied" || scenario==="attendedExpired" || scenario==="attendedRecovered") {
      throw new Error("Attended browser cases require the joined Synapse test");
    }
    if(dispatch) {
      const receipt=await dispatch(adapter,command,scenario);
      result=receipt.reason??receipt.status;
      const initialStop=["refused","late403","limited"].includes(scenario);
      const uncertain=scenario==="changed" || scenario==="duplicate";
      const expected=initialStop?"verification_required":scenario==="occupied"?"unexpected_existing_cart":
        scenario==="wrongPack"?"variant_mismatch":uncertain?"cart_not_verified":"prepared";
      assert.equal(result,expected);
      assert.equal(receipt.status,uncertain?"unknown":scenario==="inventory"?"prepared":"blocked");
      assert.equal(pages,1);
      assert.equal(contexts[0].pages().length,0);
      assert.deepEqual([forms,unexpectedRenewals,forbidden,problems.length],[0,0,0,0]);
      assert.deepEqual(edits,uncertain || scenario==="inventory"?["add"]:[]);
      if(scenario==="inventory"){
        assert.deepEqual(receipt.items,[{supplierSku:"DY0007",quantity:1}]);
        assert.deepEqual([summaries,deliveries,receipt.shippingMatches],[2,2,true]);
      } else if(uncertain) assert.equal(summaries,scenario==="changed"?2:1);
      else assert.deepEqual([summaries,deliveries],[0,0]);
      return;
    }
    if(scenario==="inventory" || scenario==="changed" || scenario==="fresh"){
      const stock=await adapter.lookupProduct("DY0007",{dryRun:true});
      assert.equal(stock?.stockStatus,"in_stock");assert.equal(stock.sku,"DY0007");
      if(scenario==="inventory")assert.equal(await adapter.inspectSavedSession(),"account_verified");
    }else{
      const account=await adapter.inspectSavedSession();
      assert.equal(account,scenario==="refused"?"challenge_required":"account_verified");
    }
    if(scenario==="reconcile"){
      result=await adapter.inspectOrdersCart();
      assert.equal(result,"cart_empty_now");
      assert.equal(emptyReads,2);
      assert.deepEqual(edits,[]);
      assert.equal(await adapter.testCart(),"passed");
    }else if(scenario==="inventory" || scenario==="changed"){
      const receipt=await adapter.prepareCart(command);
      result=receipt.reason??receipt.status;
      assert.equal(receipt.paymentSubmitted,false);assert.equal(receipt.orderSubmitted,false);
      if(receipt.status==="prepared"){
        assert.deepEqual(receipt.items,[{supplierSku:"DY0007",quantity:1}]);assert.equal(receipt.shippingMatches,true);
        assert.equal(receipt.draftId,command.draftId);assert.equal(receipt.fingerprint,command.fingerprint);
      }
    }else result=await adapter.testCart();
    if(["refused","limited","late403"].includes(scenario)){
      const before=proof;
      assert.equal((await adapter.prepareCart(command)).reason,"verification_required");
      assert.equal(await adapter.testCart(),"challenge_required");
      assert.equal(proof,before);
    }
    assert.deepEqual(problems,[]);
    assert.deepEqual([unexpectedRenewals,forbidden,forms],[0,0,Number(scenario==="fresh")]);
    const expected={inspect:"passed",fresh:"passed",inventory:"prepared",reconcile:"cart_empty_now",refused:"challenge_required",
      late403:"challenge_required",limited:"challenge_required",occupied:"existing_cart",duplicate:"cleanup_unverified",
      changed:"cart_not_verified",wrongPack:"not_added"};
    assert.equal(result,expected[scenario]);
    assert.equal(pages,1);assert.equal(contexts.length,1);assert.equal(contexts[0].pages().length,0);
    const cleanup=scenario==="inspect" || scenario==="fresh" || scenario==="reconcile";
    const build=scenario==="inventory" || scenario==="changed";
    assert.deepEqual(edits,cleanup?["add","remove"]:build||scenario==="duplicate"?["add"]:[]);
    assert.equal(summaries,build?2:cleanup||scenario==="duplicate"?1:0);
    assert.equal(deliveries,scenario==="inventory"?2:scenario==="changed"?1:0);
    if(cleanup){assert.equal(units,0);assert.equal(emptyReads,scenario==="reconcile"?4:2);}
  }finally{
    console.log(JSON.stringify({offline:true,scenario,width,result,pages,edits,summaries,deliveries,emptyReads,units,forbidden,forms,unexpectedRenewals,problems}));
    for(const ctx of contexts)await ctx.close();
  }
}
try{
  let failures=0;
  if(workbench) await workbench.build();
  for(const width of [1440,390])for(const scenario of cases){
    const attended=scenario.startsWith("attended");
    if(attendedOnly ? !workbench||!attended : attended ||
      (workbench ? !["fresh","refused","occupied"].includes(scenario) : dispatch && ["inspect","fresh","reconcile"].includes(scenario)))continue;
    try{await exercise(scenario,width);}catch(error){console.error({scenario,width,error});failures++;}
  }
  assert.equal(failures,0);
}finally{workbench?.close();await engine.close()}
