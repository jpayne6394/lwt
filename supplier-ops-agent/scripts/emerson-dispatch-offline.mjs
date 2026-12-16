// Optional local integration. Pin both callers before loading any code.
// No network source downloads, live keys, database, payment or worker scheduler.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { Readable } from "node:stream";
import ts from "typescript";
import { startServer } from "../src/server/server.ts";
import { AlertService } from "../src/alerts/alert-service.ts";
import { MemoryRepository } from "../src/storage/memory-repository.ts";

const [synapse, gateway] = process.argv.slice(process.argv.indexOf("--dispatch") + 1);
function source(file, sha) {
  const text = readFileSync(file, "utf8").replaceAll("\r\n","\n");
  assert.equal(createHash("sha256").update(text).digest("hex"), sha, "Review changed dispatch source before running");
  return text;
}
const moduleUrl = code => "data:text/javascript;base64," + Buffer.from(code).toString("base64");
const compile = code => ts.transpileModule(code, { compilerOptions: { module:ts.ModuleKind.ESNext, target:ts.ScriptTarget.ES2022 } }).outputText;
// Synapse cd3bca7 and OpenClaw P3P0 a086798. Only resolve the receipt parser import.
const contract = compile(source(join(synapse,"src/core/commerce/supplier-cart-preparation.ts"),
  "ba0940e1ca31d8aa7cb9dd57f76354242ef12434af7079c5021d185f19fa48c7"));
const dispatch = compile(source(join(synapse,"src/implementations/lwt/emerson-cart-preparation.ts"),
  "2a653bee55c8aa071b72a23d2636943513c379f557215f72fcdba2c4575bf3de"));
const { dispatchEmersonCartPreparation, emersonCartPreparationCommand, LWT_EMERSON_CART_PREPARATION: binding } =
  await import(moduleUrl(dispatch.replace("../../core/commerce/supplier-cart-preparation.js", moduleUrl(contract))));
source(join(gateway,"extensions/synapse-orders/index.mjs"),
  "958fa8660ea15905a08b0d2eb4f6095ebed549546c99cbcb5767160d9e9b6b89");
const router = join(gateway,"synapse-cart-dispatch.mjs");
source(router,"3b3d0ef64787d4e27c9d953a68905bbd1f25c274917ff329b0a2288fc7a4b27f");
assert.equal(JSON.parse(readFileSync(join(gateway,"node_modules/openclaw/package.json"),"utf8")).version,"2026.7.1-2");
const { dispatchCartTest } = await import(pathToFileURL(router).href);
const worker = "https://supplier-ops-agent.onrender.com/api/suppliers/";
const relay = "https://p3po-gateway.onrender.com/plugins/synapse-orders/emerson/prepare";
const prepareKey = "p".repeat(48), readKey = "r".repeat(48);
const post = (key, data) => ({method:"POST", redirect:"error", headers:{"content-type":"application/json",authorization:"Bearer "+key},
  body:JSON.stringify(data)});

export async function runDispatch(adapter, expected, scenario) {
  const snapshot = { supplierId:binding.supplierRelationshipId, destination:expected.shipping,
    items:[{sku:"DY0007",title:"Synthetic 300 tablets",quantity:1}] };
  const input = { commandId:expected.commandId, draft:{id:expected.draftId}, snapshot,
    fingerprint:expected.fingerprint, shippingNames:expected.shipping };
  assert.throws(() => emersonCartPreparationCommand({...input,snapshot:{...snapshot,supplierId:"another-supplier"}}));
  const command = emersonCartPreparationCommand(input);
  assert.deepEqual(command,expected);
  let reads=0, calls=0, stages=0, forwarded=0;
  const server = startServer({
    repository:new MemoryRepository(),suppliers:[adapter.supplier],alerts:new AlertService(),
    runNow:async()=>{throw Error("no schedules")},supplierReadToken:readKey,
    supplierRunToken:"u".repeat(48),supplierCartPrepareToken:prepareKey,
    lookupSupplierProduct:async item=>{
      reads++;
      assert.equal(item.supplierKey,adapter.supplier.id);
      return adapter.lookupProduct(item.supplierSku,{dryRun:true});
    },
    prepareSupplierCart:async staged=>{
      calls++;
      assert.deepEqual(staged,expected);
      return adapter.prepareCart(staged);
    },
  },{port:0,host:"127.0.0.1"});
  await once(server,"listening");
  const base="http://127.0.0.1:"+server.address().port+"/api/suppliers/";
  // All URLs passed to fetch are literal loopback routes. Render URLs are compared only.
  try {
    const lookup=await fetch(base+"lookup",post(readKey,{supplierKey:expected.supplierKey,supplierSku:"DY0007"}));
    const read=await lookup.json();
    if(scenario==="refused")assert.equal(lookup.status,502);
    else{
      assert.equal(lookup.status,200);assert.equal(read.data?.availability,"in_stock");assert.equal(read.data?.supplierSku,"DY0007");
    }
    const misuse=await fetch(base+"cart-stage",post(readKey,command));
    assert.equal(misuse.status,401);await misuse.body.cancel();
    let replay;
    const receipt=await dispatchEmersonCartPreparation(command,prepareKey,async (url,opts)=>{
      assert.equal(opts.redirect,"error");
      if(url===worker+"cart-stage"){
        stages++;
        assert.deepEqual(JSON.parse(opts.body),expected);
        return fetch(base+"cart-stage",opts);
      }
      assert.equal(url,relay);
      assert.deepEqual(JSON.parse(opts.body),{id:command.commandId});
      assert.match(opts.headers.authorization,/^SynapsePrepare [A-Za-z0-9_-]{43}$/);
      const req=Object.assign(Readable.from([opts.body]),{method:opts.method,headers:opts.headers,url:new URL(url).pathname});
      let status,body;
      // The registered OpenClaw handler uses global fetch. Redirect that one
      // transport to the loopback worker for the duration of this isolated call.
      const localFetch=globalThis.fetch;
      try {
        globalThis.fetch=async(target,options)=>{
          assert.equal(target,worker+"cart-prepare-staged");
          assert.equal(options.redirect,"error");
          assert.deepEqual(JSON.parse(options.body),{id:command.commandId});
          forwarded++;
          replay=()=>localFetch(base+"cart-prepare-staged",options);
          return replay();
        };
        const handled=await dispatchCartTest(req,{writeHead(n){status=n},end(text){body=text}});
        assert.equal(handled,true);
      } finally { globalThis.fetch=localFetch; }
      assert.equal(status,200);
      return new Response(body,{status,headers:{"content-type":"application/json"}});
    });
    const repeated=await replay();
    assert.equal(repeated.status,401);await repeated.body.cancel();
    assert.deepEqual([reads,stages,forwarded,calls],[1,1,1,1]);
    assert.equal(receipt.commandId,expected.commandId);
    assert.equal(receipt.draftId,expected.draftId);
    assert.equal(receipt.fingerprint,expected.fingerprint);
    assert.deepEqual([receipt.orderSubmitted,receipt.paymentSubmitted],[false,false]);
    console.log(JSON.stringify({loopback:true,scenario,reads,stages,forwarded,calls,readOnlyStage:misuse.status,
      replay:repeated.status,receipt:receipt.status,reason:receipt.reason,items:receipt.items}));
    return receipt;
  } finally {
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  }
}
