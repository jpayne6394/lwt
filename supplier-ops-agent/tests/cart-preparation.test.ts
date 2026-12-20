import assert from "node:assert/strict";
import test from "node:test";
import { AlertService } from "../src/alerts/alert-service.ts";
import { MemoryRepository } from "../src/storage/memory-repository.ts";
import { startServer, type ServerContext } from "../src/server/server.ts";
import { parseSupplierCartPrepareCommand, cartPrepareReceipt, safeCartPrepareReceipt, type SupplierCartPrepareCommand } from "../src/suppliers/cart-preparation.ts";
const token = "p".repeat(48), read = "r".repeat(48), run = "u".repeat(48);
const command: SupplierCartPrepareCommand = { protocolVersion: "supplier_cart_prepare_v1", commandId: "79a6320b-cfc7-458b-ab07-e30805b960a2",
  draftId: "083632d2-92f4-4578-88ca-c3fc7b68e009", fingerprint: "a".repeat(64), supplierKey: "emerson-ecologics",
  items: [{ supplierSku: "DY0007", quantity: 1, packageHint: "300 tablets" }],
  shipping: { name: "Test Recipient", firstName: "Test", lastName: "Recipient", company: "", address1: "1 Example Street", address2: "",
    city: "Richmond", province: "Virginia", postalCode: "23220", country: "US" } };
test("prepare contract requires exact data and rejects caller instructions or payment fields", () => {
  assert.deepEqual(parseSupplierCartPrepareCommand(command), command);
  for (const extra of [{approved:true},{humanApproved:true},{checkout:true},{cardOnFile:true},{paymentMethodId:"fixture"},{submitOrder:true}]) {
    assert.equal(parseSupplierCartPrepareCommand({...command,...extra}),null);
    assert.equal(parseSupplierCartPrepareCommand({...command,shipping:{...command.shipping,...extra}}),null);
  }
  for (const invalid of [{ ...command, url: "https://evil.test" }, { ...command, pay: true }, { ...command, shipping: { ...command.shipping, firstName: "" } },
    { ...command, items: [...command.items, command.items[0]] }, { ...command, items: [{ ...command.items[0], quantity: 0 }] },
    { ...command, items: [{ ...command.items[0], supplierSku: "<script>" }] }, { ...command, shipping: { ...command.shipping, address1: "bad\nheader" } }]) {
    assert.equal(parseSupplierCartPrepareCommand(invalid), null);
  }
});
test("receipt cannot claim prepared with missing address or incorrect SKU quantities", () => {
  const ready = { ...cartPrepareReceipt(command, "unknown", "outcome_unknown"), status: "prepared", reason: undefined,
    items: [{ supplierSku: "DY0007", quantity: 1 }], shippingApplied: true, shippingMatches: true };
  assert.equal(safeCartPrepareReceipt(ready, command).status, "prepared");
  for (const invalid of [{ ...ready, shippingMatches: false }, { ...ready, items: [] }, { ...ready, orderSubmitted: true },
    { ...ready, items: [{ supplierSku: "DY0001", quantity: 1 }] }, { ...ready, commandId: "wrong" }]) {
    assert.equal(safeCartPrepareReceipt(invalid, command).status, "unknown");
  }
  const projected = safeCartPrepareReceipt({ ...ready, rawAddress: "private", error: "private", remoteCartRef: "https://private.test/token" }, command);
  assert.doesNotMatch(JSON.stringify(projected), /private|https/);
});
async function withServer(overrides: Partial<ServerContext>, use: (base: string) => Promise<void>) {
  const server = startServer({ repository: new MemoryRepository(), suppliers: [], alerts: new AlertService(), runNow: async () => { throw new Error("not permitted"); },
    supplierCartPrepareToken: token, supplierReadToken: read, supplierRunToken: run, ...overrides }, { port: 0, host: "127.0.0.1" });
  await new Promise<void>(resolve => server.once("listening", resolve)); const address = server.address(); assert(address && typeof address === "object");
  try { await use(`http://127.0.0.1:${address.port}`); } finally { await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); }
}
const invoke = (base: string, body: unknown, auth = token) => fetch(`${base}/api/suppliers/cart-prepare`, { method: "POST",
  headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" }, body: JSON.stringify(body) });
test("one-item review waits for account verification and status reads cannot replay it", async () => {
  const id = command.commandId;
  const other = command.draftId;
  const owner = "11111111-2222-4444-8888-555555555555";
  const checkId = "77777777-2222-4444-8888-555555555555";
  const handoff = { id, owner, checkId, action: "handoff_review" };
  const status = { id, action: "review_status" };
  const latest = { id: owner, action: "review_latest" };
  let verified = 0, prepared = 0;
  let complete!: () => void;
  const verify = new Promise<void>(resolve => { complete = resolve; });
  await withServer({
    emersonAttendedBrowser: async request => {
      assert.equal(request.action, "handoff");
      verified++;
      if (request.id === other) return { status: "account_mismatch" };
      await verify;
      return { status: "handed_off" };
    },
    prepareAttendedEmersonReview: async () => {
      prepared++;
      return { stock: "in_stock", cart: "one_verified", outcome: "prepared" };
    },
  }, async base => {
    const send = (body: unknown, auth = token) => fetch(base + "/api/suppliers/emerson-attended-browser", {
      method: "POST", headers: { authorization: "Bearer " + auth, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.deepEqual(await (await send(status)).json(), { status: "review_missing" });
    assert.deepEqual(await (await send(latest)).json(), { status: "review_missing" });
    assert.equal((await send(handoff, read)).status, 401);
    assert.equal((await send({ id, action: handoff.action })).status, 400);
    assert.equal((await send({ ...handoff, quantity: 2 })).status, 400);
    try {
      assert.deepEqual(await (await send(handoff)).json(), { status: "review_running" });
      assert.deepEqual(await (await send(latest)).json(), { status: "review_running" });
      assert.deepEqual(await (await send({ ...latest, id: other })).json(), { status: "review_missing" });
      assert.deepEqual(await (await send({ id, action: "view" })).json(), { status: "busy" });
      assert.deepEqual(await (await send({ ...handoff, id: other })).json(), { status: "busy" });
      assert.deepEqual(await (await send(handoff)).json(), { status: "review_running" });
      assert.deepEqual(await (await send(status)).json(), { status: "review_running" });
      assert.deepEqual([verified, prepared], [1, 0]);
    } finally { complete(); }
    const done = await (await send(status)).json();
    assert.equal(done.status, "review_complete");
    assert.equal(done.accountVerified, true);
    assert.equal(done.accountCheck, "handed_off");
    assert.deepEqual(done.result, { stock: "in_stock", cart: "one_verified", outcome: "prepared" });
    assert.deepEqual(await (await send(handoff)).json(), done);
    assert.deepEqual(await (await send(latest)).json(), done);
    assert.deepEqual([verified, prepared], [1, 1]);
    assert.deepEqual(await (await send({ ...handoff, id: other })).json(), { status: "review_running" });
    const denied = await (await send({ ...status, id: other })).json();
    assert.equal(denied.status, "review_complete");
    assert.equal(denied.accountVerified, false);
    assert.equal(denied.accountCheck, "account_mismatch");
    assert.equal(denied.result.outcome, "held");
    assert.deepEqual([verified, prepared], [2, 1]);
  });
});
test("saved review owns the session from acceptance and stops on supplier verification", async () => {
  for (const accountCheck of ["handed_off", "entry_challenge"] as const) {
    const id = command.commandId, checkId = command.draftId;
    const owner = "11111111-2222-4444-8888-555555555555";
    const start = { id, owner, checkId, action: "saved_review" };
    let signIns = 0, preparations = 0;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    await withServer({
      emersonAttendedBrowser: async () => { assert.fail("No operator, local browser or account-only fallback"); },
      emersonSavedReviewBrowser: async requestId => {
        assert.equal(requestId, id);
        signIns++;
        await pending;
        return { status: accountCheck };
      },
      prepareAttendedEmersonReview: async () => {
        preparations++;
        return { stock: "in_stock", cart: "one_verified", outcome: "prepared" };
      },
    }, async base => {
      const send = async (body: unknown, auth = token) => fetch(base + "/api/suppliers/emerson-attended-browser", {
        method: "POST", headers: { authorization: "Bearer " + auth, "content-type": "application/json" }, body: JSON.stringify(body),
      });
      const latest = async () => (await send({ id: owner, action: "review_latest" })).json();
      assert.equal((await send(start, read)).status, 401);
      assert.equal((await send({ id, action: "saved_review" })).status, 400);
      assert.deepEqual(await latest(), { status: "review_missing" });
      try {
        assert.deepEqual(await (await send(start)).json(), { status: "review_running" });
        assert.deepEqual(await latest(), { status: "review_running" });
        assert.deepEqual(await (await send({ ...start, id: checkId })).json(), { status: "busy" });
        assert.deepEqual(await (await send(start)).json(), { status: "review_running" });
        assert.deepEqual([signIns, preparations], [1, 0]);
      } finally { finish(); }
      const done = await latest();
      assert.equal(done.status, "review_complete");
      assert.equal(done.accountCheck, accountCheck);
      assert.equal(done.accountVerified, accountCheck === "handed_off");
      assert.deepEqual(await (await send(start)).json(), done);
      assert.deepEqual(await (await send({ ...start, action: "saved" })).json(), { status: "closed" });
      assert.deepEqual(await (await send({ ...start, id: checkId })).json(), { status: "busy" });
      assert.deepEqual([signIns, preparations], [1, accountCheck === "handed_off" ? 1 : 0]);
    });
  }
});
test("only distinct build token can prepare, never catalog READ/RUN/dashboard authority", async () => {
  let calls = 0;
  await withServer({ prepareSupplierCart: async c => { calls++; return cartPrepareReceipt(c, "blocked", "auth_required"); } }, async base => {
    assert.equal((await invoke(base, command, read)).status, 401); assert.equal((await invoke(base, command, run)).status, 401);
    assert.equal((await invoke(base, { ...command, checkout: true })).status, 400); assert.equal(calls, 0);
    const result = await invoke(base, command); assert.equal(result.status, 200); assert.equal((await result.json()).reason, "auth_required"); assert.equal(calls, 1);
  });
  await withServer({ supplierCartPrepareToken: read, prepareSupplierCart: async () => { throw new Error("never"); } }, async base => {
    assert.equal((await invoke(base, command, read)).status, 503);
  });
});
test("staging keeps the supplier untouched until OpenClaw redeems the grant once for the exact command", async () => {
  let calls = 0;
  await withServer({prepareSupplierCart: async c => { calls++; assert.deepEqual(c, command); return cartPrepareReceipt(c, "blocked", "verification_required"); }}, async base => {
    const post = (path: string, auth: string, body: unknown) => fetch(base + "/api/suppliers/" + path, {
      method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal((await post("cart-stage", "Bearer " + read, command)).status, 401);
    const staged = await post("cart-stage", "Bearer " + token, command);
    assert.equal(staged.status, 201);
    const ticket = await staged.json();
    assert.deepEqual(Object.keys(ticket).sort(), ["grant", "id"]);
    assert.equal(ticket.id, command.commandId);
    const claim = (id: string) => post("cart-prepare-staged", "SynapsePrepare " + ticket.grant, {id});
    assert.equal((await claim(command.draftId)).status, 401);
    assert.equal(calls, 0);
    const result = await claim(command.commandId);
    assert.equal(result.status, 200);
    assert.equal((await result.json()).reason, "verification_required");
    assert.equal((await claim(command.commandId)).status, 401);
    assert.equal(calls, 1);
  });
});

test("duplicate build requests replay one result, changed content never executes", async () => {
  let calls = 0;
  await withServer({ prepareSupplierCart: async c => { calls++; return cartPrepareReceipt(c, "unknown", "outcome_unknown"); } }, async base => {
    const first = await (await invoke(base, command)).json(), second = await (await invoke(base, command)).json();
    assert.deepEqual(first, second); assert.equal(calls, 1);
    const changed = await (await invoke(base, { ...command, items: [{ ...command.items[0], quantity: 2 }] })).json();
    assert.equal(changed.reason, "source_changed"); assert.equal(calls, 1);
  });
});
test("adapter failure produces only an unknown receipt, never provider text or a retry", async () => {
  await withServer({ prepareSupplierCart: async () => { throw new Error("private password customer address"); } }, async base => {
    const result = await (await invoke(base, command)).json();
    assert.equal(result.status, "unknown"); assert.equal(result.orderSubmitted, false); assert.equal(result.paymentSubmitted, false);
    assert.doesNotMatch(JSON.stringify(result), /private|password|customer address/);
  });
});

test("an account inspection holds its own session and never calls or clears an uncertain cart test", async () => {
  let cartCalls = 0, inspections = 0;
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const observed = {notice:"access_denied" as const, open:true, expiresAt:new Date().toISOString(), observedAt:new Date().toISOString()};
  await withServer({testEmersonCart: async () => { cartCalls++; return "cleanup_unverified"; },
    inspectEmersonAccount: async publish => { inspections++; publish(observed); await pending; publish({...observed,open:false}); return "challenge_required"; }},
    async base => {
      const send = async (action: string, id = command.commandId) => (await fetch(base + "/api/suppliers/emerson-cart-test", {
        method:"POST", headers:{authorization:"Bearer " + token,"content-type":"application/json"}, body:JSON.stringify({id, action}) })).json();
      assert.equal((await send("start")).status, "running");
      assert.equal((await send("status")).status, "cleanup_unverified");
      assert.equal((await send("inspect_status")).status, "unrecorded");
      assert.equal((await send("inspect")).status, "running");
      assert.deepEqual((await send("inspect_status")).observation, observed);
      assert.equal((await send("inspect")).status, "running");
      assert.equal((await send("status")).observation, undefined);
      finish();
      assert.equal((await send("inspect_status")).status, "challenge_required");
      assert.equal((await send("inspect_status")).observation.open, false);
      assert.equal((await send("start", "acecabba-0000-4000-a000-000000000001")).status, "busy");
      assert.equal(cartCalls, 1); assert.equal(inspections, 1);
    });
});

test("test-cart status is read-only, requires build access and never replays an existing test", async () => {
  let calls = 0;
  await withServer({testEmersonCart: async () => { calls++; return "passed"; }}, async base => {
    const send = (action: string, auth = token, extra = {}) => fetch(base + "/api/suppliers/emerson-cart-test", {
      method: "POST", headers: { authorization: "Bearer " + auth, "content-type": "application/json" },
      body: JSON.stringify({id:command.commandId, action, ...extra}),
    });
    assert.equal((await send("start", read)).status, 401);
    assert.equal((await send("start", token, { items:command.items })).status, 400);
    assert.equal((await (await send("status")).json()).status, "unrecorded");
    assert.equal(calls, 0);
    assert.equal((await (await send("start")).json()).status, "running");
    assert.equal((await (await send("status")).json()).status, "passed");
    assert.equal((await (await send("start")).json()).status, "passed");
    assert.equal(calls, 1);
  });
});

test("manager account verification has one shared observation and cannot start a cart", async () => {
  let calls = 0, carts = 0, finished!: () => void;
  const hold = new Promise<void>(resolve => { finished = resolve; });
  const stamp = new Date().toISOString();
  const notice = { notice: "code_requested" as const, open: true, observedAt: stamp, expiresAt: new Date(Date.now()+120000).toISOString() };
  await withServer({
    verifyEmersonAccess: async observe => { calls++; observe(notice); await hold; observe({...notice, open:false}); return "account_verified"; },
    testEmersonCart: async () => { carts++; return "passed"; },
    prepareSupplierCart: async c => { carts++; return cartPrepareReceipt(c,"blocked","auth_required"); },
  }, async base => {
    const request = (action: string, key = token, id = command.commandId, extra = {}) => fetch(base + "/api/suppliers/emerson-cart-test", {
      method:"POST", headers:{authorization:"Bearer " + key, "content-type":"application/json"},body:JSON.stringify({action,id,...extra})});
    const send = async (action: string, id = command.commandId) => (await request(action,token,id)).json();
    for (const key of [read,run,"untrusted"]) assert.equal((await request("verify_access",key)).status,401);
    for (const extra of [{code:"000000"},{link:"https://example.org"},{pay:true}])
      assert.equal((await request("verify_access",token,command.commandId,extra)).status,400);
    assert.equal((await send("access_status")).status,"unrecorded");
    assert.equal(calls,0);
    assert.equal((await send("verify_access")).status,"running");
    assert.equal((await send("verify_access")).status,"running");
    assert.deepEqual((await send("access_status")).observation,notice);
    assert.equal((await send("inspect_status")).status,"unrecorded");
    assert.equal((await send("status")).status,"unrecorded");
    assert.equal((await send("start",command.draftId)).status,"busy");
    assert.equal((await send("verify_access",command.draftId)).status,"busy");
    finished();
    const final=await send("access_status");
    assert.equal(final.status,"account_verified");
    assert.equal(final.observation,undefined);
    assert.equal((await send("verify_access")).status,"account_verified");
    assert.equal((await send("verify_access",command.draftId)).status,"busy");
    assert.deepEqual({calls,carts},{calls:1,carts:0});
  });
});

test("refusal stays terminal on status, never grants review or starts another login", async () => {
  let calls=0;
  await withServer({ verifyEmersonAccess: async observe => {
    calls++;
    const now=new Date().toISOString();
    observe({notice:"access_denied", open:false, observedAt:now, expiresAt:now});
    return "challenge_required";
  }}, async base => {
    const send = async (action: string) => (await fetch(base+"/api/suppliers/emerson-cart-test", {
      method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},
      body:JSON.stringify({id:command.commandId,action})})).json();
    assert.equal((await send("verify_access")).status,"running");
    for (const action of ["access_status","access_status","verify_access"]) {
      const r=await send(action);
      assert.equal(r.status,"challenge_required");assert.equal(r.observation.notice,"access_denied");assert.equal(r.observation.open,false);
      assert.equal(r.photo,undefined);
    }
    assert.equal(calls,1);
  });
});

test("independent read of an interrupted test requires the same recent account proof and never replays an Add", async () => {
  let reads=0, logins=0, changes=0, available=true;
  await withServer({
    emersonSessionUsable:()=>available,
    verifyEmersonAccess:async()=>{logins++;return "account_verified";},
    inspectCurrentEmersonCart:async()=>{reads++;return "cart_empty_now";},
    testEmersonCart:async()=>{changes++;return "passed";},
  },async base=>{
    const post=(action:string,id=command.commandId,key=token)=>fetch(base+"/api/suppliers/emerson-cart-test",{
      method:"POST",headers:{authorization:"Bearer "+key,"content-type":"application/json"},body:JSON.stringify({id,action})});
    const send=async (action:string,id?:string)=>(await post(action,id)).json();
    for(const key of [read,run,"bad"])assert.equal((await post("read_cart",command.commandId,key)).status,401);
    assert.equal((await send("read_cart_status")).status,"unrecorded");
    assert.equal((await send("read_cart")).status,"cart_unconfirmed");
    assert.equal((await send("status",command.draftId)).status,"unrecorded");
    assert.deepEqual([reads,logins,changes],[0,0,0]);
    assert.equal((await send("verify_access")).status,"running");
    assert.equal((await send("access_status")).status,"account_verified");
    assert.equal((await send("read_cart",command.draftId)).status,"cart_unconfirmed");
    assert.equal((await send("read_cart")).status,"running");
    for(const action of ["read_cart_status","read_cart"]) {
      const r=await send(action);
      assert.equal(r.status,"cart_empty_now");
      assert.ok(Date.parse(r.validUntil)>Date.now() && Date.parse(r.validUntil)<=Date.now()+60_000);
      assert.deepEqual(Object.keys(r).sort(),["id","status","validUntil"]);
    }
    assert.equal((await send("status",command.draftId)).status,"unrecorded");
    assert.equal((await send("status")).status,"unrecorded");
    available=false;
    assert.equal((await send("read_cart_status")).status,"unrecorded");
    assert.equal((await send("access_status")).status,"unrecorded");
    assert.deepEqual([reads,logins,changes],[1,1,0]);
  });
});

test("current empty evidence expires without any refresh, second inspection or historical result",async ctx=>{
  let time=Date.now(), reads=0;
  ctx.mock.method(Date,"now",()=>time);
  await withServer({emersonSessionUsable:()=>true,verifyEmersonAccess:async()=>"account_verified",
    inspectCurrentEmersonCart:async()=>{reads++;return "cart_empty_now";}},async base=>{
    const send=async(action:string)=>(await fetch(base+"/api/suppliers/emerson-cart-test",{
      method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},
      body:JSON.stringify({action,id:command.commandId})})).json();
    assert.equal((await send("verify_access")).status,"running");
    assert.equal((await send("access_status")).status,"account_verified");
    assert.equal((await send("read_cart")).status,"running");
    assert.equal((await send("read_cart_status")).status,"cart_empty_now");
    time+=60_000;
    for(const action of ["read_cart_status","read_cart","status"])assert.equal((await send(action)).status,"unrecorded");
    assert.equal(reads,1);
  });
});

test("an occupied or uncertain observation cannot release interrupted cleanup, change the earlier test, or start a build",async ()=>{
  for (const state of ["cart_unconfirmed","existing_cart","challenge_required","mfa_required","cart_empty_now"] as const) {
    let changes=0,reads=0,builds=0;
    await withServer({
      emersonSessionUsable:()=>true, verifyEmersonAccess:async()=>"account_verified",
      inspectCurrentEmersonCart:async()=>{reads++;return state;},
      testEmersonCart:async()=>{changes++;return "cleanup_unverified";},
      prepareSupplierCart:async c=>{builds++;return cartPrepareReceipt(c,"blocked","unexpected_existing_cart");}
    },async base=>{
      const send=async (action:string)=>(await fetch(base+"/api/suppliers/emerson-cart-test",{
        method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},
        body:JSON.stringify({id:command.commandId,action})})).json();
      assert.equal((await send("start")).status,"running");
      assert.equal((await send("status")).status,"cleanup_unverified");
      assert.equal((await send("verify_access")).status,"running");
      assert.equal((await send("access_status")).status,"account_verified");
      assert.equal((await send("read_cart")).status,"running");
      assert.equal((await send("read_cart_status")).status,state);
      assert.equal((await send("status")).status,"cleanup_unverified");
      assert.deepEqual([reads,changes,builds],[1,1,0]);
      const manual=await (await invoke(base,command)).json();
      assert.equal(builds,Number(state==="cart_empty_now"));
      assert.equal(manual.reason,state==="cart_empty_now"?"unexpected_existing_cart":"worker_unavailable");
      if(state==="cart_empty_now")assert.equal((await send("read_cart_status")).status,"unrecorded");
    });
  }
});
