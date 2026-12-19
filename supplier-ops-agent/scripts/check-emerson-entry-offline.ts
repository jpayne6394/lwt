import { chromium, type Browser } from "playwright";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { EmersonAttendedBrowser } from "../src/suppliers/emerson-attended-browser.ts";
import { readEmersonEntry, EMERSON_SIGN_IN, projectEmersonEntry } from "../src/suppliers/emerson-public-login-observer.ts";
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_BIN, headless:true, args:["--host-resolver-rules=MAP * ~NOTFOUND","--disable-background-networking"]});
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
 for (const viewport of ["wide", "compact"] as const) {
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
         body:first ? entry : form,
       });
     });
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
   });
   const id = randomUUID();
   try {
     const open = await control.handle({id,action:"open",viewport});
     assert.equal(open.status,"operator");
     assert.equal(open.inputAllowed,true);
     assert.equal(open.verificationRequired,true);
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
     await operatorPage!.goto(new URL("/shop", EMERSON_SIGN_IN).href);
     const capture = operatorPage!.screenshot.bind(operatorPage!);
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
     console.log({viewport, operatorVerification:true, normalForm:true, slowFrameHandoff:true, prematureHandoff:false});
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
} finally {await browser.close()}
