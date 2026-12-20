import { chromium, type Browser } from "playwright";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { attendedChromiumArgs } from "../src/suppliers/browser-launcher.ts";
import { EmersonAttendedBrowser, parseAttendedBrowserRequest } from "../src/suppliers/emerson-attended-browser.ts";
import { readEmersonEntry, EMERSON_SIGN_IN, projectEmersonEntry } from "../src/suppliers/emerson-public-login-observer.ts";
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_BIN, headless:true,
  args:[...attendedChromiumArgs,"--host-resolver-rules=MAP * ~NOTFOUND","--disable-background-networking"]});
const form='<input type="email"><input type="password"><button>Sign in</button>';
try {
 for (const width of [1440,390]) for (const [status,html,headers,kind,responder] of [
   [403,"Access denied. private-only test information",{"server":"CloudFront"},"access_denied","cloudfront"],
   [403,"Enable JavaScript and cookies to continue",{"cf-mitigated":"challenge","server":"cloudflare"},"verification_page","cloudflare"],
   [403,"This IP address is blocked",{},"network_refused","unspecified"],
   [403,"Service not available in your country",{},"region_refused","unspecified"],
   [429,"Too many requests",{},"rate_limited","unspecified"],
   [503,"Temporary unavailable",{},"service_unavailable","unspecified"],
   [403,form,{},"access_denied","unspecified"],
   [200,form+'<script>fetch("/login",{method:"POST",body:"blocked"}).catch(()=>{});fetch("/cart").catch(()=>{});</script>',{},"sign_in_form","unspecified"],
 ] as const) {
   let reads=0,writes=0,ignored=0,closed=0;
   const launch=async()=>{
     const context=await browser.newContext({offline:true,serviceWorkers:"block",viewport:{width,height:830}});
     const page=await context.newPage();
     return {newContext:async()=>({
       newPage:async()=>page,
       route:async (pattern:string,fn:(route:unknown)=>Promise<void>)=>context.route(pattern,async route=>{
         await fn({request:()=>route.request(),abort:()=>{ignored++;return route.abort()},continue:async()=>{
           const req=route.request();if(req.method()!=="GET")writes++;
           reads++;assert.equal(req.url(),EMERSON_SIGN_IN);
           return route.fulfill({status,headers:{...headers,"content-type":"text/html"},body:"<!doctype html><body>"+html+"</body>"});
         }});
       })
     }),close:async()=>{closed++;await context.close()}} as unknown as import("playwright").Browser;
   };
   const result=await readEmersonEntry(launch);
   assert.deepEqual(result,{status,kind,responder,redirected:false});
   assert.deepEqual([reads,writes,closed],[1,0,1]); if(status===200)assert.equal(ignored,2);
   assert.equal(JSON.stringify(result).includes("private-only"),false);
   console.log({width,status,kind,reads,writes,ignored});
 }
 assert.equal(projectEmersonEntry({status:403,kind:"sign_in_form",responder:"unspecified",redirected:false}).kind,"no_document");
 const inputId = randomUUID();
 const fast = {id:inputId,action:"input_fast",input:{kind:"text",text:"a".repeat(40)}};
 assert.deepEqual(parseAttendedBrowserRequest(fast), fast);
 assert.equal(parseAttendedBrowserRequest({...fast,action:"input"}),undefined);
 assert.equal(parseAttendedBrowserRequest({...fast,input:{kind:"text",text:"a".repeat(41)}}),undefined);
 assert.equal(parseAttendedBrowserRequest({...fast,input:{kind:"text",text:"a\nb"}}),undefined);
 for (const remote of [false, true]) for (const viewport of ["wide", "compact"] as const) {
   let confirmCalls = 0;
   let documents = 0;
   let hardRefusal = false;
   let operatorPage: import("playwright").Page | undefined;
   let releaseFont: (() => void) | undefined;
   let releaseFrame: (() => void) | undefined;
   const launch = async () => {
     const context = await browser.newContext({offline:true, serviceWorkers:"block"});
     await context.route("**/*", async route => {
       if (route.request().url() === new URL("/verification-fixture.woff2", EMERSON_SIGN_IN).href) {
         await new Promise<void>(resolve => { releaseFont = resolve; });
         return route.abort().catch(() => undefined);
       }
       if (route.request().url() === new URL("/shop", EMERSON_SIGN_IN).href && route.request().method() === "GET") {
         return route.fulfill({ contentType:"text/html", body:"<h1>Signed-in storefront fixture</h1>" });
       }
       if (route.request().url() !== EMERSON_SIGN_IN || route.request().method() !== "GET") return route.abort();
       documents++;
       const first = documents === 1;
       const entry = hardRefusal ? '<h1>Access denied</h1>'
         : '<style>@font-face{font-family:pending;src:url(/verification-fixture.woff2)} h1{font-family:pending,sans-serif}</style>' +
           '<h1>Verify you are human</h1><button onclick="location.reload()">Continue fixture</button>';
       return route.fulfill({
         status:first ? 403 : 200, contentType:"text/html",
         headers:first && !hardRefusal ? {"cf-mitigated":"challenge"} : {},
         body:first ? entry : form + '<script>document.querySelector("button").onclick=()=>location.assign("/shop");</script>',
       });
     });
     if (remote) {
       operatorPage = await context.newPage();
       return { contexts: () => [context], close: async () => context.close() } as unknown as Browser;
     }
     return {
       newContext:async () => ({
         newPage:async () => (operatorPage = await context.newPage()),
         on:context.on.bind(context),
         route:context.route.bind(context),
         unroute:context.unroute.bind(context),
       }),
       close:async () => context.close(),
     } as unknown as Browser;
   };
   const control = new EmersonAttendedBrowser(launch,()=>true,()=>{},async()=>{
     confirmCalls++;
     return "handed_off";
   }, undefined, remote);
   const id = randomUUID();
   try {
     const open = await control.handle({id,action:"open",viewport});
     assert.equal(open.status,"operator");
     assert.equal(open.inputAllowed,true);
     assert.equal(open.verificationRequired,true);
     assert.equal(open.host,remote ? "browserbase" : undefined);
     assert.equal(open.width,viewport === "wide" ? 960 : 420);
     assert.match(open.frame ?? "", /^\/9j\//);
     assert.equal(await operatorPage!.evaluate(() => document.fonts.status), "loading");
     releaseFont?.();
     assert.deepEqual(await control.handle({id,action:"handoff"}),{status:"sign_in_incomplete"});
     assert.deepEqual(await control.handle({id:randomUUID(),action:"view"}),{status:"closed"});
     assert.equal(documents,1);
     assert.equal(confirmCalls,0);
     await operatorPage!.getByRole("button",{name:"Continue fixture"}).focus();
     await control.handle({id,action:"input",input:{kind:"key",key:"Space"}});
     await operatorPage!.locator("input[type=email]").waitFor();
     const formView = await control.handle({id,action:"view"});
     assert.equal(formView.status,"operator");
     assert.equal(formView.verificationRequired,undefined);
     assert.equal(formView.inputAllowed,true);
     assert.equal(documents,2);
     assert.equal(confirmCalls,0);
     const capture = operatorPage!.screenshot.bind(operatorPage!);
     let captured = 0;
     let startInputFrame!: () => void;
     let finishInputFrame!: () => void;
     const inputFrameStarted = new Promise<void>(resolve => { startInputFrame = resolve; });
     const inputFramePending = new Promise<void>(resolve => { finishInputFrame = resolve; });
     operatorPage!.screenshot = async options => {
       captured++;
       startInputFrame();
       await inputFramePending;
       return capture(options);
     };
     await operatorPage!.locator("input[type=email]").focus();
     const inputView = control.handle({id,action:"view"});
     await inputFrameStarted;
     const email = "operator@example.invalid";
     const typed = control.handle({id,action:"input_fast",input:{kind:"text",text:email}});
     try { assert.equal(await operatorPage!.locator("input[type=email]").inputValue(),""); }
     finally { finishInputFrame(); }
     assert.equal((await inputView).status,"operator");
     assert.deepEqual(await typed,{status:"input_applied"});
     assert.equal(await operatorPage!.locator("input[type=email]").inputValue(),email);
     await operatorPage!.locator("input[type=password]").focus();
     assert.deepEqual(await control.handle({id,action:"input_fast",input:{kind:"text",text:"fixture password"}}),{status:"input_applied"});
     assert.equal(await operatorPage!.locator("input[type=password]").inputValue(),"fixture password");
     await operatorPage!.getByRole("button",{name:"Sign in",exact:true}).focus();
     assert.deepEqual(await control.handle({id,action:"input_fast",input:{kind:"key",key:"Enter"} }),{status:"input_applied"});
     await operatorPage!.waitForURL(new URL("/shop",EMERSON_SIGN_IN).href);
     assert.equal(captured,1);
     let markCapture!: () => void;
     const capturing = new Promise<void>(resolve => { markCapture = resolve; });
     const delayed = new Promise<void>(resolve => { releaseFrame = resolve; });
     operatorPage!.screenshot = async options => {
       markCapture();
       await delayed;
       if (viewport === "compact") throw Object.assign(new Error("fixture capture timeout"), { name:"TimeoutError" });
       return capture(options);
     };
     const currentView = control.handle({id,action:"view"});
     await capturing;
     const handoff = control.handle({id,action:"handoff"});
     assert.equal(confirmCalls,0);
     releaseFrame?.();
     assert.equal((await currentView).status, viewport === "compact" ? "busy" : "operator");
     assert.deepEqual(await handoff,{status:"handed_off"});
     assert.equal(confirmCalls,1);
     confirmCalls = 0;
     console.log({viewport, providerDefaultContext:remote, operatorVerification:true, normalForm:true,
       inputsAcknowledgedWithoutImages:3, slowFrameHandoff:true, prematureHandoff:false});
   } finally {
     releaseFrame?.();
     releaseFont?.();
     await control.handle({id,action:"close"});
     await operatorPage?.context().close();
   }
   hardRefusal = true;
   documents = 0;
   assert.deepEqual(await control.handle({id:randomUUID(),action:"open",viewport}),{status:"entry_denied"});
   assert.equal(documents,1);
   hardRefusal = false;
   documents = 0;
   const saved = await control.handle({id:randomUUID(),action:"saved"}, async (_browser,page,gate) => {
     await page.goto(EMERSON_SIGN_IN);
     assert.equal(await gate.denied(),true);
     return "blocked";
   });
   assert.deepEqual(saved,{status:"entry_challenge"});
   releaseFont?.();
   assert.equal(documents,1);
   assert.equal(confirmCalls,0);
 }
 for (const viewport of ["wide", "compact"] as const) {
   const context=await browser.newContext({offline:true, serviceWorkers:"block"});
   let operator!: import("playwright").Page;
   let signIns=0, mutations=0, confirmed=0, released=0;
   await context.route("**/*", route=>{
     const req=route.request(), url=new URL(req.url());
     if(url.origin!==new URL(EMERSON_SIGN_IN).origin)return route.abort();
     if(url.pathname==="/login" && req.method()==="GET")return route.fulfill({contentType:"text/html",body:`<input type="email">
       <button type="button" onclick="fetch('/login',{method:'POST'}).then(()=>location.assign('/shop'))">Sign in</button>`});
     if(url.pathname==="/login" && req.method()==="POST"){signIns++;return route.fulfill({body:"Signed in"});}
     if(url.pathname==="/shop" && req.method()==="GET")return route.fulfill({contentType:"text/html",body:`<h1>Storefront</h1>
       <button type="button" onclick="fetch('/cart',{method:'POST'}).then(()=>document.body.dataset.result='sent').catch(()=>document.body.dataset.result='blocked')">Fixture cart</button>`});
     if(url.pathname==="/cart"){mutations++;return route.fulfill({body:"cart change"});}
     return route.abort();
   });
   const control=new EmersonAttendedBrowser(async()=>{
     operator=await context.newPage();
     return {contexts:()=>[context],close:()=>context.close()} as unknown as Browser;
   },()=>true,()=>{released++;},async (_browser, page)=>{
     assert.notEqual(page,operator);
     assert.equal(operator.isClosed(),true);
     assert.deepEqual(context.pages(),[page]);
     assert.equal(page.url(),"about:blank");
     confirmed++;
     return "handed_off";
   },undefined,true,async()=>"https://www.browserbase.com/operator-tab");
   const id=randomUUID();
   try {
     const open=await control.handle({id,action:"open",viewport});
     assert.equal(open.liveView,"https://www.browserbase.com/operator-tab");
     assert.equal(open.frame,undefined);
     assert.deepEqual(await control.handle({id,action:"handoff"}),{status:"sign_in_incomplete"});
     await operator.locator("input[type=email]").focus();
     assert.deepEqual(await control.handle({id,action:"input_fast",input:{kind:"text",text:"mobile fixture"}}),{status:"input_applied"});
     assert.equal(await operator.locator("input[type=email]").inputValue(),"mobile fixture");
     await operator.getByRole("button",{name:"Sign in",exact:true}).click();
     await operator.waitForURL(new URL("/shop",EMERSON_SIGN_IN).href);
     await operator.getByRole("button",{name:"Fixture cart",exact:true}).click();
     await operator.waitForFunction(()=>document.body.dataset.result==="blocked");
     assert.deepEqual([signIns,mutations,confirmed],[1,0,0]);
     assert.deepEqual(await control.handle({id,action:"handoff"}),{status:"handed_off"});
     assert.deepEqual([confirmed,released],[1,1]);
     console.log({viewport,nativeOperatorTyping:true,operatorCartWrites:mutations,privateHandoff:true});
   } finally {
     await control.handle({id,action:"close"});
     await context.close();
   }
 }
} finally {await browser.close()}
