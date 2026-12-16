/** Run with CHROMIUM_BIN set. No provider network, accounts, or shipping data. */
import assert from "node:assert/strict";
import { chromium, type Browser } from "playwright";
import { EmersonCatalogSupplierAdapter } from "../src/suppliers/emerson-catalog-adapter.ts";
const browser = await chromium.launch({executablePath:process.env.CHROMIUM_BIN,
  args:["--disable-background-networking","--host-resolver-rules=MAP * ~NOTFOUND"]});
const supplier = {id:"emerson-ecologics",name:"Emerson",mode:"website" as const,brands:[],notes:""};
const states = {
  empty:"cart_empty_now", occupied:"existing_cart", late:"existing_cart", secondOccupied:"existing_cart",
  refused:"challenge_required", secondRefusal:"challenge_required", expired:"cart_unconfirmed",
  secondLogin:"cart_unconfirmed", mfa:"mfa_required", unstable:"cart_unconfirmed",
  changedAccount:"cart_unconfirmed", blockedWrite:"cart_unconfirmed", failedLoad:"cart_unconfirmed",
  missingSession:"cart_unconfirmed", legacy:"cart_unconfirmed",
  busyHeader:"cart_unconfirmed", busyDrawer:"cart_unconfirmed", challengedDocument:"challenge_required",
  failedCartRead:"cart_unconfirmed", refusedCartRead:"challenge_required",
} as const;

async function run(scenario:keyof typeof states,width:number){
  let reads=0,opens=0,credentials=0,changes=0,foreign=0,blocked=0;
  const ctx=await browser.newContext({offline:true, serviceWorkers:"block",viewport:{width,height:844}});
  try {
    const page=await ctx.newPage();
    page.on("console",msg=>{if(msg.text()==="mutation")changes++;});
    page.on("requestfailed",req=>{if(req.method()==="POST")blocked++;});
    await page.route("**/*",route=>{
      const req=route.request();
      if(req.method()==="POST")return route.fallback();
      if(req.url()==="https://emersonecologics.com/cart" && req.method()==="GET" &&
          (scenario==="failedCartRead" || scenario==="refusedCartRead")) {
        return route.fulfill({status:scenario==="refusedCartRead"?403:503,body:"Unavailable"});
      }
      if(req.url()!=="https://emersonecologics.com/shop" || req.method()!=="GET" || !req.isNavigationRequest()){
        foreign++;
        return route.abort();
      }
      reads++;
      const reply=(html:string,status=200)=>route.fulfill({contentType:"text/html",status,body:"<!doctype html><body>"+html,
        headers:scenario==="challengedDocument"?{"cf-mitigated":"challenge"}:{}});
      if(scenario==="refused" || (scenario==="secondRefusal" && reads===2))return reply("Access denied",403);
      if(scenario==="expired" || (scenario==="secondLogin" && reads===2))return reply('<input type="password">',401);
      if(scenario==="mfa")return reply('<input type="password">Enter verification code');
      if(scenario==="failedLoad")return reply("Service unavailable",503);
      const count=scenario==="occupied" || (scenario==="secondOccupied" && reads===2) ? 3 : 0;
      const script=scenario==="late"?"setTimeout(()=>cart.textContent='Cart (3)',430)":
        scenario==="unstable"?"setTimeout(()=>msg.remove(),440)":
        scenario==="changedAccount"?"setTimeout(()=>account.remove(),420)":
        scenario==="busyHeader"?"setTimeout(()=>cart.setAttribute('aria-busy','true'),420)":
        scenario==="busyDrawer"?"msg.parentElement.setAttribute('aria-busy','true')":
        scenario==="failedCartRead" || scenario==="refusedCartRead"?"fetch('/cart').catch(()=>{})":
        scenario==="blockedWrite"?"fetch('/cart',{method:'POST'}).catch(()=>{})":"";
      return reply(`<button id="account" aria-label="Account Dropdown">Account</button>
        <button id="cart" onclick="msg.hidden=false">Cart (${count})</button>
        <aside><div id="msg" hidden>Your cart is empty</div></aside>
        <button onclick="console.log('mutation')">Add to cart</button>
        <button onclick="console.log('mutation')">Remove</button><script>${script}</script>`);
    });
    const adapter=new EmersonCatalogSupplierAdapter(supplier,{
      signedInCatalog:scenario!=="legacy",username:"fixture@example.invalid",password:"fixture",
      cookieHeader:scenario==="missingSession"?undefined:"session=fixture",
      launchCartBrowserImpl:async()=>{
        opens++;
        return {newContext:async()=>({addCookies:ctx.addCookies.bind(ctx),newPage:async()=>page,route:ctx.route.bind(ctx)}),
          close:async()=>{}} as unknown as Browser;
      },
      authenticateSessionImpl:async()=>{credentials++;throw Error("forbidden");},
      prepareCartImpl:async()=>{changes++;throw Error("forbidden");},
    });
    const state=await adapter.inspectOrdersCart();
    assert.equal(state,states[scenario],scenario);
    assert.deepEqual([credentials,changes,foreign],[0,0,0]);
    if(scenario==="missingSession"||scenario==="legacy")assert.equal(opens,0);
    if(scenario==="empty")assert.equal(reads,2);
    if(scenario==="blockedWrite")assert.equal(blocked,1);
    if(state==="mfa_required"||state==="challenge_required")assert.equal(adapter.ordersSessionUsable(),false);
    console.log(JSON.stringify({scenario,width,state,reads,credentials,changes,foreign,blocked}));
  } finally { await ctx.close(); }
}
try {
  let failures=0;
  for(const width of [1440,390]) for(const scenario of Object.keys(states) as (keyof typeof states)[]) {
    try {await run(scenario,width);} catch(err) {failures++; console.error(scenario,width,err);}
  }
  assert.equal(failures,0);
} finally {await browser.close();}
