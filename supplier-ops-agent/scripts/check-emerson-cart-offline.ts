// Offline provider contract exercise. Neither sign-in nor real supplier traffic is permitted.
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { EmersonCatalogSupplierAdapter, readRenderedEmersonCatalog } from "../src/suppliers/emerson-catalog-adapter.ts";
import { createSerializedSupplierBrowserLauncher } from "../src/suppliers/browser-launcher.ts";
import type { SupplierCartPrepareCommand } from "../src/suppliers/cart-preparation.ts";

const command: SupplierCartPrepareCommand = { protocolVersion:"supplier_cart_prepare_v1",
  commandId:"79a6320b-cfc7-458b-ab07-e30805b960a2", draftId:"083632d2-92f4-4578-88ca-c3fc7b68e009",
  fingerprint:"a".repeat(64), supplierKey:"emerson-ecologics",
  items:[{supplierSku:"DY0007",quantity:2,packageHint:"300 tablets"}],
  shipping:{name:"Test Person",firstName:"Test",lastName:"Person",company:"",address1:"1 Example Street",address2:"",
    city:"Richmond",province:"Virginia",postalCode:"23220",country:"US"} };
const supplier = { id:"emerson-ecologics",name:"Emerson Ecologics",mode:"website" as const,brands:[],notes:"" };
const browser = await chromium.launch({executablePath:process.env.CHROMIUM_BIN,headless:true,
  args:["--disable-background-networking","--host-resolver-rules=MAP * ~NOTFOUND"]});

async function exercise(scenario:string, width:number) {
  const initialStock=scenario.startsWith("firstStock");
  const signed=initialStock || scenario==="signedDenied" || scenario==="signedLimited" || scenario==="signedChallenge";
  const quick=scenario==="parentQuick" || scenario==="quickWrong";
  const otherPack=scenario.startsWith("parentOther");
  const requested=otherPack?"AB12":"DY0007";
  const configured=scenario==="oldEntry";
  const parent=scenario.startsWith("parent");
  const origin=configured?"https://www.emersonecologics.com":"https://emersonecologics.com";
  const seenOrigins=new Set<string>();
  const overlap=scenario==="lateRotation";
  const lateGrid=overlap || scenario==="lateChallenge";
  const rotate=overlap || scenario==="rotation" || scenario==="rotateCleanup" || scenario==="domainRotation";
  const networkCheck = scenario==="pendingSingle" || scenario==="refusedSingle";
  const single=scenario==="lateSingle" || scenario==="lateSingleTest" || scenario==="busySingle" || networkCheck;
  let productChanges=0;
  const cleanup=scenario==="firstStockTest" || scenario==="cleanup" || scenario==="rotateCleanup" || scenario==="lateSingleTest";
  const inventoryFirst=initialStock || configured || (scenario==="parentVariant" || scenario==="parentOther" || scenario==="parentQuick") || scenario==="normal" || rotate || scenario==="initialLink";
  let inventoryStarted!:()=>void;
  const started = new Promise<void>(resolve=>{inventoryStarted=resolve;});
  const refused: Record<string,number>={denied:403,limited:429,unauthorized:401,signedDenied:403,signedLimited:429,signedChallenge:200};
  let loginPages=0, documentReads=0, legacyReads=0;
  let adds=0, removes=0, renewals=0, shippingVisits=0, pages=0, wrong=false;
  const denied:string[]=[];
  const contexts: import("playwright").BrowserContext[]=[];
  const open = async (inventory=false) => {
    const context=await browser.newContext({offline:true,serviceWorkers:"block",viewport:{width,height:844}});
    contexts.push(context);
    const page=await context.newPage();
    const first=++pages===1;
    if(inventory && lateGrid) await page.exposeFunction("finishGrid",async()=>{
      await context.addCookies([{url:"https://emersonecologics.com/",name:"session",value:"updated",httpOnly:true,secure:true}]);
    });
    // Page routes take priority over the worker's context route. No passthrough.
    await page.route("**/*",async route=>{
      const url=new URL(route.request().url());
      seenOrigins.add(url.origin);
      if(networkCheck && url.href===origin+"/cart" && route.request().method()==="GET" && route.request().resourceType()==="fetch") {
        productChanges++;
        if (scenario==="pendingSingle") return; // Keep the intercepted request outstanding until context close.
        return route.fulfill({status:403,body:"Access denied"});
      }
      if(!["https://emersonecologics.com","https://www.emersonecologics.com"].includes(url.origin)
          || route.request().method()!=="GET" || route.request().resourceType()!=="document"){
        denied.push("unexpected request");return route.abort();
      }
      const html=(body:string,status=200)=>route.fulfill({status,contentType:"text/html",body:'<!doctype html><body>'+(otherPack?body.replaceAll('DY0001','AB10').replaceAll('DY0007','AB12').replaceAll('150 tablets','30 capsules').replaceAll('300 tablets','60 capsules'):body)+'</body>'});
      if(initialStock && first){
        if(url.pathname==="/login"){
          loginPages++;
          if(scenario==="firstStockAccessDenied" || scenario==="firstStockDenied") return html("Access denied",403);
          if(scenario==="firstStockApproval"){
            return html(`<label>Email<input id="email"></label><label>Password<input id="password" type="password"></label>
              <button onclick="console.log('fixture-sign-in');sessionStorage.proof='1';location.href='/approval'">Sign in</button>`);
          }
          // Intercepted synthetic form. No submission request or credentials leave the tab.
          return html(`<label>Email<input id="email"></label><label>Password<input id="password" type="password"></label>
            <button onclick="console.log('fixture-sign-in');sessionStorage.proof='1';location.href='/shop'">Sign in</button>`);
        }
        if(url.pathname==="/approval" && scenario==="firstStockApproval"){
          // The simulated supplier independently accepts this page. The worker cannot enter or relay a code.
          return html(`<div role="alert">Enter verification code</div><script>setTimeout(()=>location.href='/shop',2400)</script>`);
        }
        if(url.pathname==="/shop" && !url.search){
          await context.addCookies([{url:origin+"/",name:"session",value:"initial",httpOnly:true,secure:true}]);
          return html('<button aria-label="Account Dropdown">Account</button>');
        }
        if(url.pathname==="/shop" && url.searchParams.get("query")==='"DY0007"'){
          documentReads++;
          await context.addCookies([{url:origin+"/",name:"session",value:"updated",httpOnly:true,secure:true}]);
          return html(`<script>if(sessionStorage.proof!=="1")throw Error("tab was lost")</script>
            <button aria-label="Account Dropdown">Account</button><div aria-busy="false">
            <a aria-label="Example" data-testid="go-to-pdp" href="/products/detail/pack/DY0007">Example</a>
            <span data-testid="aviary-dropdown-button-base">300 tablets</span><p>In stock</p><button>Add to cart</button></div>`);
        }
        denied.push("unexpected initial account request");return route.abort();
      }
      if(refused[scenario]){
        await context.addCookies([{url:url.origin+"/",name:"session",value:"invalid"}]);
        if (scenario==="signedChallenge") return route.fulfill({status:200,contentType:"text/html",
          headers:{"cf-mitigated":"challenge"},body:'<button aria-label="Account Dropdown">Account</button>'});
        return html('<button aria-label="Account Dropdown">Account</button>',refused[scenario]);
      }
      const quickControl=quick?`<button onclick="document.querySelector('[role=dialog]').hidden=false">Quick Order</button>
        <div role="dialog" hidden><div data-testid="emerson-cart-body"><input type="search" aria-label="Product code"
          oninput="if(this.value==='DY0007')setTimeout(()=>document.querySelector('#answer').hidden=false,140)">
        <button onclick="console.log('add:forbidden')">Add to cart</button>
        <section id="answer" hidden>
          <a data-testid="img-to-pdp" href="/products/detail/brand/sample/cGFnZQ==/DY0007">Photo</a>
          <a data-testid="go-to-pdp-button" href="/products/detail/brand/sample/cGFnZQ==/${scenario==="quickWrong"?"DY0001":"DY0007"}"><h5>Example</h5></a>
          <p>300 tablets</p></section></div></div>`:"";
      if(quick && url.pathname==="/products/detail/brand/sample/cGFnZQ==/DY0007"){
        return html(`<button aria-label="Account Dropdown">Account</button><button id="cart">Cart (0)</button>
          <section data-testid="aviary-columns"><h2>Example</h2><h4>Sample brand</h4>
          <div data-testid="aviary-columns"><p>Item Code</p><p>DY0007</p></div>
          <p>In stock</p><button>300 tablets</button><input type="number" aria-label="Quantity selector" value="1" aria-valuenow="1"
          data-testid="aviary-quantity-selector-input" oninput="this.setAttribute('aria-valuenow',this.value)">
          <button onclick="const q=document.querySelector('input').value;localStorage.units=q;console.log('add:DY0007:'+q);cart.textContent='Cart ('+q+')';view.hidden=false">Add to cart</button>
          <a hidden id="view" href="/checkout">View cart</a></section><button>Add to cart</button>`);
      }
      if(inventory && parent && url.pathname===(otherPack?"/products/detail/pack/AB10":"/products/detail/pack/DY0001")){
        if(scenario==="parentBlocked")return html("Access denied",403);
        return html(`<button aria-label="Account Dropdown">Account</button>
          <section data-testid="aviary-columns"><h1>Example</h1><p>Item Code</p><p id="sku">DY0001</p>
          <button id="size" onclick="pack.hidden=false">150 tablets</button>
          ${scenario==="parentOtherAmbiguous"?'<button role="menuitemradio">90 capsules</button>':""}
          <button role="menuitemradio" hidden id="pack" onclick="sku.textContent='${scenario==="parentChanged"?"DY0009":"DY0007"}';size.textContent='${scenario==="parentOtherWrongSize"?"150 tablets":"300 tablets"}';this.hidden=true">300 tablets</button>
          <p>${scenario==="parentNoStatus"?"":scenario==="parentNoStock"?"Discontinued":"In stock"}</p>
          <button ${scenario==="parentDisabled"?"disabled":""} onclick="console.log('add:forbidden')">Add to cart</button>
        </section>`);
      }
      if(inventory){
        if(url.pathname!=="/shop" || url.searchParams.get("query")!==JSON.stringify(requested)) { denied.push("wrong inventory lookup");return route.abort(); }
        inventoryStarted();
        if(parent)return html(quickControl+'<button aria-label="Account Dropdown">Account</button><div aria-busy="false">'+
          '<a aria-label="Example" data-testid="go-to-pdp" href="/products/detail/'+(quick?'brand/sample/cGFnZQ==':'pack')+'/DY0001">Example</a>'+
          '<span data-testid="aviary-dropdown-button-base">150 tablets</span><button>Add to cart</button></div>');
        if(scenario==="firstStockApproval")documentReads++;
        if(configured || scenario==="firstStockApproval")await context.addCookies([{url:origin+"/",name:"session",value:"updated",httpOnly:true,secure:true}]);
        if(lateGrid) return html(`<button aria-label="Account Dropdown">Account</button>
          <div id="grid" hidden aria-busy="false"><a aria-label="Example" data-testid="go-to-pdp"
           href="/products/detail/pack/DY0007">Example</a><span data-testid="aviary-dropdown-button-base">300 tablets</span>
           <p>In stock</p><button>Add to cart</button></div>
          <script>setTimeout(async()=>{await finishGrid();
            ${overlap?"":"document.querySelector('button').textContent='Enter verification code';"}
            document.getElementById('grid').hidden=false;
          },600)</script>`);
        if(scenario==="domainRotation") await context.addCookies([{domain:".emersonecologics.com",path:"/",name:"session",value:"updated",httpOnly:true,secure:true}]);
        else if(rotate) await context.addCookies([{url:url.origin+"/",name:"session",value:"updated",httpOnly:true,secure:true}]);
        return html('<button aria-label="Account Dropdown">Account</button><div aria-busy="false">'+
          '<a aria-label="Example" data-testid="go-to-pdp" href="/products/detail/pack/DY0007">Example</a>'+
          '<span data-testid="aviary-dropdown-button-base">300 tablets</span><p>In stock</p><button>Add to cart</button></div>');
      }
      if((initialStock || rotate || configured) && url.pathname==="/shop" && !url.search) {
        const cookies=await context.cookies(url.href);
        if(!cookies.some(c=>c.name==="session" && c.value==="updated")) return html("Access denied",403);
      }
      const login='<input type="password">';
      if(first && scenario==="expired")return html(login,401);
      if(first && scenario==="persistentLink")return html('<a href="/login">Sign in</a>');
      if(scenario==="challenge")return html(login+'Verify you are human',403);
      if(scenario==="mfa")return html(login+'Enter verification code');
      if(scenario==="existingCart")return html('<button aria-label="Account Dropdown">Account</button><button>Cart (3)</button>');
      if(scenario==="occupied")return html('<button aria-label="Account Dropdown">Account</button><button>Cart (1)</button>');
      const header='<button aria-label="Account Dropdown">Account</button><button id="cart" onclick="document.querySelector(\'aside\').hidden=false">Cart (0)</button><aside hidden><span>Your cart is empty</span></aside>';
      if(url.pathname==="/shop"){
        if(first && !url.search && (scenario==="hydrating" || scenario==="lateMfa" || scenario==="vanishingLink"))
          return html(`<a href="/login">Sign in</a><div hidden id="account">${scenario==="hydrating"?header:scenario==="lateMfa"?"Enter verification code":""}</div>
            <script>setTimeout(()=>{document.querySelector('a').remove();document.getElementById('account').hidden=false;},450)</script>`);
        if(scenario==="lateOccupied")return html(header+"<script>setTimeout(()=>cart.textContent='Cart (3)',400)</script>");
        if(!url.search)return html(header);
        if(quick)return html(header+quickControl);
        if(scenario==="secondMissing" && url.searchParams.get("query")==='"OTHER"')return html(header+
          '<a data-testid="go-to-pdp" href="/products/detail/other/A">A</a><a data-testid="go-to-pdp" href="/products/detail/other/B">B</a>');
        return html(header+'<a data-testid="go-to-pdp" href="/products/detail/pack/DY0001">Example</a>');
      }
      if(url.pathname===(otherPack?"/products/detail/pack/AB10":"/products/detail/pack/DY0001")){
        const status=scenario==="deniedProduct"?403:200;
        return html((scenario==="accountLostAtProduct" ? header.replace('aria-label="Account Dropdown"','') : header)+`
          <section data-testid="aviary-columns"><h1>Example</h1><p>Item Code</p><p id="sku">DY0001</p>
          ${scenario==="backorder"?"<p>Out of stock</p>":""}
          ${networkCheck?"<script>fetch('/cart').catch(()=>{})</script>":single?`<script>setTimeout(()=>{ ${scenario==="busySingle"?"cart.setAttribute('aria-busy','true')":"cart.textContent='Cart (1)'"}; console.log('late-cart-update') },650)</script>`:""}
          <button id="size" onclick="setTimeout(()=>pack.hidden=false,180)">150 tablets</button>
          <button role="menuitemradio" hidden id="pack" onclick="sku.textContent='DY0007';size.textContent='300 tablets';this.hidden=true">300 tablets</button>
          <input aria-label="Quantity selector" type="number" value="1" aria-valuenow="1"
            data-testid="aviary-quantity-selector-input" oninput="this.setAttribute('aria-valuenow',this.value)"
            onblur="${scenario==="packReverted"?"document.getElementById('size').textContent='150 tablets'":scenario==="reverted"?"sku.textContent='DY0001'":scenario==="changed"?"cart.textContent='Cart (1)'":""}">
          <button onclick="const q=document.querySelector('input').value;
            localStorage.units=q; console.log('add:'+sku.textContent+':'+q);
            cart.textContent='Cart ('+q+')';view.hidden=false">Add to cart</button>
          <a hidden id="view" href="/checkout">View cart</a></section>`,status);
      }
      if(url.pathname==="/checkout"){
        return html(`<div data-e2e="line-wrapper"><a href="/products/detail/pack/DY0007">Example</a>
          <input type="number" aria-label="Item quantity widget" data-e2e="product-quantity-input">
          <button aria-label="Remove" onclick="localStorage.removeItem('units');this.parentElement.remove();console.log('removed')">Remove</button></div>
          <script>const field=document.querySelector('input');field.value=localStorage.units;
            field.setAttribute('aria-valuenow',field.value)</script>`);
      }
      if(url.pathname==="/checkout/shipping"){
        shippingVisits++;
        return html(`<label><input type="checkbox" id="billing" onchange="localStorage.separate='yes'">Shipping &amp; billing address are the same</label>
          <button role="tab">Patient addresses</button>
          <div id="panel-patient-addresses" role="tabpanel"><label><input type="radio" name="shipping" id="chosen" onchange="localStorage.chosen='yes'">
          <address><h5>Test Person</h5><p>1 Example Street Richmond Virginia 23220</p></address></label></div>
          <script>billing.checked=!localStorage.separate;chosen.checked=!!localStorage.chosen</script>`);
      }
      denied.push("unexpected document");return route.abort();
    });
    page.on("pageerror",()=>denied.push("fixture browser error"));
    page.on("console",msg=>{
      if(msg.text()==="late-cart-update")productChanges++;
      if(msg.text()==="fixture-sign-in")renewals++;
      if(msg.text().startsWith("add:")){adds++;if(msg.text()!=="add:"+requested+":"+(cleanup?"1":"2"))wrong=true;}
      if(msg.text()==="removed")removes++;
    });
    return page;
  };
  let cookieReads=0;
  const launch = async (inventory=false) => {
    const page=await open(inventory);
    const context=page.context();
    return {newContext:async()=>({
      cookies:context.cookies.bind(context),
      addCookies: async (cookies: Parameters<typeof context.addCookies>[0]) => {
        await context.addCookies(cookies);
        const stored=await context.cookies(origin+"/shop");
        if(!overlap || inventory) assert.deepEqual(stored.filter(c=>c.name==="session").map(c=>c.value), [scenario==="firstStockApproval" && inventory ? "initial" : (initialStock || rotate || configured)&&!inventory?"updated":"fixture"]);
        cookieReads++;
      },
      newPage:async()=>page,route:context.route.bind(context)}),
      once:()=>{},isConnected:()=>false,close:async()=>context.close()} as unknown as Browser;
  };
  const queued = createSerializedSupplierBrowserLauncher(mode=>launch(mode==="managed"));
  const adapter = new EmersonCatalogSupplierAdapter(supplier,{cookieHeader:initialStock?undefined:"session=fixture",username:"example",password:"example",
    signedInCatalog:signed,
    ...(configured?{catalogUrls:[origin+"/shop?sort=price"]}:{}),
    fetchImpl:async input=>{
      legacyReads++;
      seenOrigins.add(new URL(String(input)).origin);
      if(scenario==="initialLink")return new Response('<a href="/login">Sign in</a>');
      if(!refused[scenario])return new Response("<html></html>");
      const catalog={
        "Product:p":{__typename:"Product",id:"p",name:"Example",brand:{__ref:"Brand:b"},availableOrMasterVariant:{__ref:"Variant:v"}},
        "Brand:b":{__typename:"Brand",name:"Example"},
        "Variant:v":{__typename:"Variant",sku:"DY0007",name:"Example 300 tablets",inStock:true,quantityAvailable:3,price:5}
      };
      const state=Buffer.from(encodeURIComponent(JSON.stringify(catalog))).toString("base64");
      return new Response('<meta name="apollo-state" content="'+state+'"/>');
    },
    renderCatalogImpl:(url,cookie,id,observe,session,page)=>readRenderedEmersonCatalog(url,cookie,id,()=>queued("managed"),observe,session,page),
    launchCartBrowserImpl:()=>queued("portable"),
    authenticateSessionImpl:initialStock ? undefined : async(_input,usePage)=>{
      renewals++;
      if(!["expired","persistentLink"].includes(scenario)||renewals>1)throw new Error("unexpected renewal");
      assert.ok(usePage);
      const page=await open();
      await page.goto("https://emersonecologics.com/shop");
      await usePage("session=renewed",page);
      return "session=renewed";
    }});
  try{
    if(scenario==="firstStockApproval" || scenario==="firstStockAccessDenied"){
      const notices:string[]=[];
      const outcome=await adapter.verifyOrdersAccess(event=>notices.push(event.notice+":"+event.open));
      console.log({scenario,width,outcome,notices,loginPages,renewals,adds,removes,shippingVisits});
      assert.deepEqual([loginPages,pages,documentReads,legacyReads,adds,removes,shippingVisits,denied.length],[1,1,0,0,0,0,0,0]);
      if(scenario==="firstStockApproval"){
        assert.equal(outcome,"account_verified");
        assert.ok(notices.includes("code_requested:true"));
        assert.equal(notices.at(-1),"code_requested:false");
        assert.equal(renewals,1);
        // Only after separate stock and staff build requests. Both must reuse the same renewed account.
        const stock=await adapter.lookupProduct(requested);
        assert.equal(stock?.stockStatus,"in_stock");
        assert.equal(stock?.sku,requested);
        assert.match(stock!.title,/300 tablets/);
        assert.equal(adds,0);
        const cart=await adapter.prepareCart(command);
        assert.equal(cart.status,"prepared");
        assert.equal(cart.shippingApplied,true);
        assert.equal(cart.shippingMatches,true);
        assert.deepEqual(cart.items,[{supplierSku:requested,quantity:2}]);
        assert.equal(cart.orderSubmitted,false);
        assert.equal(cart.paymentSubmitted,false);
        assert.deepEqual([pages,loginPages,renewals,documentReads,cookieReads,legacyReads,adds,removes,shippingVisits,denied.length],
          [3,1,1,1,2,0,1,0,2,0]);
        console.log({width,afterApproval:cart.status,stock:stock?.stockStatus,loginPages,renewals,adds,shippingVisits});
      }else{
        assert.equal(outcome,"challenge_required");
        assert.ok(notices.includes("access_denied:false"));
        assert.equal(renewals,0);
        await assert.rejects(adapter.lookupProduct(requested),{kind:"verification_required"});
        assert.equal((await adapter.prepareCart(command)).reason,"verification_required");
        assert.equal(await adapter.testCart(),"challenge_required");
        assert.deepEqual([pages,adds,removes,shippingVisits],[1,0,0,0]);
      }
      return;
    }
    if(signed && (refused[scenario] || scenario==="firstStockDenied")){
      await assert.rejects(adapter.lookupProduct(requested),{kind:"verification_required"});
      assert.equal((await adapter.prepareCart(command)).reason,"verification_required");
      assert.equal(await adapter.testCart(),"challenge_required");
      assert.deepEqual([pages,loginPages,renewals,legacyReads,adds,removes,shippingVisits,denied.length],[1,Number(initialStock),0,0,0,0,0,0]);
      console.log({scenario,width,pages,loginPages,renewals,legacyReads,adds,removes});return;
    }
    if(refused[scenario]){
      const result=await adapter.lookupProduct("DY0007",{dryRun:true});
      assert.equal(result?.stockStatus,"in_stock");
      assert.equal(cookieReads,0);
      const notices:string[]=[];
      const observe=(event:{notice:string;open:boolean})=>notices.push(event.notice+":"+event.open);
      const account=await adapter.inspectSavedSession(observe);
      const cart=await adapter.testCart(undefined,observe);
      assert.equal(account,scenario==="unauthorized"?"saved_session_unconfirmed":"challenge_required");
      assert.equal(cart,scenario==="unauthorized"?"auth_required":"challenge_required");
      const reason=scenario==="limited"?"too_many_attempts:false":"access_denied:false";
      assert.deepEqual(notices,scenario==="unauthorized"?[]:[reason]);
      assert.equal(cookieReads,scenario==="unauthorized"?2:1);
      assert.deepEqual([renewals,adds,removes,shippingVisits,denied.length],[0,0,0,0,0]);
      console.log({scenario,width,account,cart,notices,adds,renewals});
      return;
    }
    if(scenario==="lateChallenge"){
      await assert.rejects(adapter.lookupProduct("DY0007",{dryRun:true}),{kind:"two_factor_required"});
      assert.deepEqual([renewals,adds,cookieReads,denied.length],[0,0,1,0]);
      console.log({scenario,width,outcome:"two_factor_required",adds,renewals});
      return;
    }
    if(parent && !inventoryFirst){
      if(scenario==="parentBlocked")await assert.rejects(adapter.lookupProduct("DY0007"),{kind:"verification_required"});
      else if(scenario==="parentChanged"||otherPack)assert.equal(await adapter.lookupProduct(requested),null);
      else assert.equal((await adapter.lookupProduct("DY0007"))?.stockStatus,scenario==="parentNoStock"?"out_of_stock":"unknown");
      assert.deepEqual([adds,renewals,shippingVisits,denied.length],[0,0,0,0]);
      console.log({scenario,width,adds,renewals});return;
    }
    let waiting:ReturnType<typeof adapter.prepareCart>|undefined;
    if(inventoryFirst){
      const lookup=adapter.lookupProduct(requested,{dryRun:true});
      if(overlap){
        await Promise.race([started,lookup.then(()=>assert.fail("inventory never started"))]);
        waiting=adapter.prepareCart(command);
      }
      const product=await lookup;
      assert.equal(product?.stockStatus,"in_stock");
      assert.equal(product?.sku,requested);
      assert.match(product!.title,otherPack?/60 capsules/:/300 tablets/);
      assert.equal(new URL(product!.productUrl!).origin,origin);
      if(parent){
        assert.equal(new URL(product!.productUrl!).searchParams.get("query"),JSON.stringify(requested));
        assert.equal(product!.quantity,undefined);
        assert.equal(product!.cost,undefined);
        assert.equal(adds,0);
      }
    }
    const request=otherPack?{...command,items:[{supplierSku:requested,quantity:2,packageHint:"60 caps"}]}:scenario==="secondMissing"?{...command,items:[...command.items,{supplierSku:"OTHER",quantity:1,packageHint:""}]}:command;
    const result=cleanup?await adapter.testCart():await (waiting??adapter.prepareCart(single?{...request,items:[{...command.items[0],quantity:1}]}:request));
    const outcome=typeof result==="string"?result:result.reason??result.status;
    const expected:Record<string,string>={firstStock:"prepared",firstStockTest:"passed",parentQuick:"prepared",quickWrong:"variant_mismatch",lateOccupied:"unexpected_existing_cart",parentOther:"prepared",packReverted:"variant_mismatch",oldEntry:"prepared",parentVariant:"prepared",existingCart:"unexpected_existing_cart",
      accountLostAtProduct:"auth_required",deniedProduct:"verification_required",secondMissing:"item_not_found",backorder:"quantity_unavailable",lateRotation:"prepared",hydrating:"prepared",initialLink:"prepared",
      lateMfa:"two_factor_required",vanishingLink:"auth_required",domainRotation:"prepared",rotation:"prepared",rotateCleanup:"passed",cleanup:"passed",expired:"prepared",persistentLink:"prepared",normal:"prepared",challenge:"verification_required",
      mfa:"two_factor_required",occupied:"unexpected_existing_cart",changed:"unexpected_existing_cart",reverted:"variant_mismatch"};
    if(single){
      expected.lateSingle="unexpected_existing_cart";expected.lateSingleTest="existing_cart";expected.busySingle="cart_not_verified";
      expected.pendingSingle="cart_not_verified";expected.refusedSingle="verification_required";
      assert.equal(productChanges,1);
    }
    console.log({scenario,width,outcome,renewals,adds,removes,shippingVisits,cookieReads});
    assert.deepEqual([...seenOrigins],[origin]);
    assert.equal(cookieReads,inventoryFirst&&!initialStock?2:1);
    if(initialStock)assert.deepEqual([pages,loginPages,documentReads,legacyReads],[2,1,1,0]);
    assert.deepEqual(denied,[]);assert.equal(wrong,false);
    assert.equal(outcome,expected[scenario]);
    assert.equal(renewals,Number(initialStock || ["expired","persistentLink"].includes(scenario)));
    assert.equal(adds,Number(["passed","prepared"].includes(outcome)));
    assert.equal(removes,Number(outcome==="passed"));
    assert.equal(shippingVisits,outcome==="prepared"?2:0);
    if(typeof result!=="string"){
      assert.equal(result.paymentSubmitted,false);assert.equal(result.orderSubmitted,false);
      if(outcome==="prepared"){assert.equal(result.shippingMatches,true);assert.deepEqual(result.items,[{supplierSku:requested,quantity:2}]);}
    }
  } finally {for(const context of contexts)await context.close();}
}
try{
  let failures=0;
  for(const width of [1440,390])for(const scenario of ["parentNoStatus","parentNoStock","signedChallenge","pendingSingle","refusedSingle","lateSingle","lateSingleTest","busySingle"]){
    try{await exercise(scenario,width);}catch(error){console.error(error);failures++;}
  }
  for(const width of [1440,390])for(const scenario of ["accountLostAtProduct","firstStockApproval","firstStockAccessDenied","firstStock","firstStockTest","firstStockDenied","signedDenied","signedLimited","parentQuick","quickWrong","lateOccupied","parentOther","parentOtherAmbiguous","parentOtherWrongSize","packReverted","oldEntry","parentVariant","parentBlocked","parentDisabled","parentChanged","existingCart","deniedProduct","secondMissing","backorder","lateRotation","initialLink","hydrating","lateMfa","vanishingLink","lateChallenge","domainRotation","denied","limited","unauthorized","rotation","rotateCleanup","expired","persistentLink","normal","cleanup","occupied","reverted","changed","challenge","mfa"]){
    try{await exercise(scenario,width);}catch(error){console.error(error);failures++;}
  }
  assert.equal(failures,0);
}finally{await browser.close();}
