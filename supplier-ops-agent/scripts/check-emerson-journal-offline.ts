// Local-only PostgreSQL exercise. No DATABASE_URL, live supplier or sign-in.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { AlertService } from "../src/alerts/alert-service.ts";
import { MemoryRepository } from "../src/storage/memory-repository.ts";
import { startServer } from "../src/server/server.ts";
import { cartPrepareReceipt, type SupplierCartPrepareCommand } from "../src/suppliers/cart-preparation.ts";
import { createEmersonCartJournal } from "../src/storage/emerson-cart-journal.ts";

// Optional test runtime only: @electric-sql/pglite 0.3.14.
const name = "@electric-sql/pglite";
const { PGlite } = await import(name);
const db = new PGlite();
const sql = await readFile(new URL("../src/storage/emerson-cart-journal.sql",import.meta.url),"utf8");
const token = randomUUID();
const command: SupplierCartPrepareCommand = { protocolVersion:"supplier_cart_prepare_v1", supplierKey:"emerson-ecologics",
  commandId:randomUUID(),draftId:randomUUID(),fingerprint:"a".repeat(64),
  items:[{supplierSku:"DY0007",packageHint:"300 tablets",quantity:1}],
  shipping:{name:"Example Person",firstName:"Example",lastName:"Person",company:"",address1:"123 Fixture Road",address2:"",
    city:"Testville",province:"VA",postalCode:"23111",country:"US"} };
let tests = 0, builds = 0;
const id = randomUUID();
const released = Promise.withResolvers<void>();
async function withWorker(use:(base:string)=>Promise<void>) {
  const server = startServer({repository:new MemoryRepository(),suppliers:[],alerts:new AlertService(),
    supplierCartPrepareToken:token,runNow:async()=>assert.fail("sync disallowed"),emersonJournal:createEmersonCartJournal(db),
    testEmersonCart:async()=>{ tests++; await released.promise;return "passed"; },
    prepareSupplierCart:async c=>{
      builds++;
      return {...cartPrepareReceipt(c,"unknown","outcome_unknown"),status:"prepared",reason:undefined,
        verifiedAt:"2026-12-15T15:33:45.127Z",items:[{supplierSku:"DY0007",quantity:1}],shippingMatches:true,shippingApplied:true};
    }}, {host:"127.0.0.1",port:0});
  await new Promise<void>(resolve=>server.once("listening",resolve));
  const addr=server.address();assert.ok(addr && typeof addr==="object");
  try { await use("http://127.0.0.1:"+addr.port); }
  finally { await new Promise<void>(resolve=>server.close(()=>resolve())); }
}
async function request(base:string,path:string,body:unknown) {
  const r=await fetch(base+"/api/suppliers/"+path,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body)});
  assert.ok(r.ok);return r.json();
}
const cartTest=(base:string,action:string,op=id)=>request(base,"emerson-cart-test",{action,id:op});
const prepare=(base:string,requestBody=command)=>request(base,"cart-prepare",requestBody);
try {
  await db.exec(sql);
  await db.exec(sql);
  await withWorker(async a=>{
    assert.equal((await cartTest(a,"status")).status,"unrecorded");
    assert.equal((await cartTest(a,"start")).status,"running");
    await withWorker(async b=>{
      assert.equal((await cartTest(b,"start")).status,"running");
      assert.equal((await cartTest(b,"start",randomUUID())).status,"busy");
      assert.equal((await prepare(b,{...command,commandId:randomUUID()})).reason,"worker_unavailable");
      assert.deepEqual([tests,builds],[1,0]);
    });
    released.resolve();
    for(let i=0;i<20;i++)if((await cartTest(a,"status")).status==="passed")break;
    assert.equal((await cartTest(a,"status")).status,"passed");
  });
  await withWorker(async a=>{
    assert.equal((await cartTest(a,"status")).status,"passed");
    assert.equal((await cartTest(a,"start")).status,"passed");
    const receipt=await prepare(a);
    assert.equal(receipt.status,"prepared");
    await withWorker(async b=>{
      assert.deepEqual(await prepare(b),receipt);
      assert.equal((await prepare(b,{...command,shipping:{...command.shipping,city:"Changed"}})).reason,"source_changed");
    });
  });
  const rows=await db.query("select * from supplier_ops_private.emerson_cart_runs");
  assert.equal(rows.rows.length,2);
  assert.doesNotMatch(JSON.stringify(rows.rows),/Person|Example|Fixture|DY0007|Testville|address|cookie|photo/);
  const lost=randomUUID();
  assert.equal(await createEmersonCartJournal(db).claimTest(lost),"claimed");
  await db.exec("update supplier_ops_private.emerson_cart_runs set started_at=now()-interval '11 minutes' where status='running'");
  await withWorker(async a=>{
    assert.equal((await cartTest(a,"status",lost)).status,"cleanup_unverified");
    assert.equal((await cartTest(a,"start",lost)).status,"cleanup_unverified");
    assert.equal((await cartTest(a,"start",randomUUID())).status,"busy");
    assert.equal((await prepare(a,{...command,commandId:randomUUID()})).reason,"worker_unavailable");
  });
  await db.exec("drop table supplier_ops_private.emerson_cart_runs");
  await withWorker(async a=>{
    assert.equal((await cartTest(a,"start",randomUUID())).status,"unavailable");
    assert.equal((await prepare(a)).status,"unknown");
  });
  assert.deepEqual([tests,builds],[1,1]);
  console.log("PASS: cross-worker exclusion, restart replay, changed payload, crash, DB outage, metadata-only storage", {tests,builds});
} finally {await db.close();}
