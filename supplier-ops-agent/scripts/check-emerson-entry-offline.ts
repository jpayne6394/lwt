import { chromium } from "playwright";
import assert from "node:assert/strict";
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
} finally {await browser.close()}
