import test from "node:test";
import assert from "node:assert/strict";
import type { BrowserContext, Cookie, Page } from "playwright";
import { EmersonSessionMemory } from "../src/suppliers/emerson-session-memory.ts";

const shop = "https://emersonecologics.com/shop";
const www = "https://www.emersonecologics.com/shop";
const seed = "session=initial";
const cookie = (value: string, change: Partial<Cookie> = {}): Cookie => ({
  name: "session", value, path: "/", domain: "emersonecologics.com",
  secure: true, httpOnly: true, sameSite: "Strict", expires: -1, ...change,
});
const page = (cookies: Cookie[], url = shop) => ({
  url: () => url, context: () => ({cookies: async () => cookies}),
} as unknown as Page);

test("only scoped session updates from the verified account reach subsequent reads", async () => {
  const memory = new EmersonSessionMemory(seed);
  const pending = memory.browser();
  const accepted = [cookie("shop", {path:"/shop"}), cookie("www", {domain:"www.emersonecologics.com"})];
  await memory.browser().verified(page([...accepted,
    cookie("ignore", {domain:"other.example"}), cookie("partitioned", {partitionKey:shop}),
    cookie("expired", {expires:1}), cookie("foreign", {name:"cart"}), cookie("shipping", {path:"/checkout"}),
  ]));
  assert.equal(memory.header(), "session=shop");
  assert.equal(memory.header(www), "session=www");
  assert.equal(memory.header(shop+"per"), "");
  assert.equal(memory.header("https://other.example/shop"), "");
  assert.equal(memory.header("http://emersonecologics.com/shop"), "");
  assert.equal(memory.header("https://emersonecologics.com:8443/shop"), "");
  assert.deepEqual(JSON.stringify(memory), "{}");
  let restored: Cookie[] = [];
  await pending.restore({addCookies:async (cookies:Cookie[])=>{restored=cookies;}} as unknown as BrowserContext);
  assert.deepEqual(restored, accepted);
  await pending.verified(page([cookie("other")], "https://other.example/shop"));
  assert.equal(memory.header(), "session=shop");
  await pending.verified(page([]));
  assert.equal(memory.available, false);
  assert.equal(memory.header(), "");
});

test("a late browser cannot undo another renewal or transfer a session to another adapter", async () => {
  const memory = new EmersonSessionMemory(seed), sibling = new EmersonSessionMemory(seed);
  const late = memory.browser();
  const changed = cookie("rotated", {domain:".emersonecologics.com"});
  await memory.browser().verified(page([changed]));
  await late.verified(page([cookie("old")]));
  assert.equal(memory.header(), "session=rotated");
  assert.equal(memory.header(www), "session=rotated");
  assert.equal(sibling.header(), seed);
  const pending = memory.browser();
  const deferred = Promise.withResolvers<Cookie[]>();
  const capture = pending.verified({url:()=>shop, context:()=>({cookies:()=>deferred.promise})} as unknown as Page);
  memory.reset("session=newer");
  deferred.resolve([changed]);
  await capture;
  assert.equal(memory.header(), "session=newer");
});

test("only unchanged bootstrap copies yield to a domain rotation, even on a later visit", async () => {
  const memory = new EmersonSessionMemory(seed);
  const copies = ["emersonecologics.com","www.emersonecologics.com"].map(domain =>
    cookie("initial", {domain, httpOnly:false, sameSite:"Lax"}));
  await memory.browser().verified(page(copies));
  const rotated = cookie("new", {domain:".emersonecologics.com"});
  await memory.browser().verified(page([...copies, rotated]));
  assert.equal(memory.header(), "session=new");
  assert.equal(memory.header(www), "session=new");
  const distinct = cookie("own", {domain:"www.emersonecologics.com"});
  await memory.browser().verified(page([rotated, distinct]));
  assert.equal(memory.header(), "session=new");
  assert.equal(memory.header(www), "session=new; session=own");
});

test("fresh sign-in preserves actual host-only scope even when the login header lacked it", async () => {
  const memory = new EmersonSessionMemory();
  await memory.browser(seed).verified(page([cookie("initial", {domain:"www.emersonecologics.com"})],www));
  assert.equal(memory.header(), "");
  assert.equal(memory.header(www), seed);
});
