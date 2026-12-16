import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Browser, Page } from "playwright";
import { EmersonVerifiedShop } from "../src/suppliers/emerson-verified-shop.ts";
import { browserLaunchFailure, createSerializedSupplierBrowserLauncher, prewarmSupplierBrowser, SupplierBrowserLaunchError } from "../src/suppliers/browser-launcher.ts";

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

class FakeBrowser extends EventEmitter {
  connected = true;
  closes = 0;
  readonly id: number;
  readonly closeGate: Promise<void>;
  readonly failClose: boolean;
  constructor(id: number, closeGate: Promise<void> = Promise.resolve(), failClose = false) {
    super(); this.id = id; this.closeGate = closeGate; this.failClose = failClose;
  }
  isConnected() { return this.connected; }
  async newContext() { return { browserId: this.id }; }
  async close() {
    this.closes += 1;
    await this.closeGate;
    if (this.failClose) throw new Error("private-provider-close-context");
    this.connected = false;
    this.emit("disconnected");
  }
  crash() { this.connected = false; this.emit("disconnected"); }
}
const asBrowser = (browser: FakeBrowser) => browser as unknown as Browser;

function shopHarness() {
  let now = 0;
  const started: FakeBrowser[] = [];
  const launch = createSerializedSupplierBrowserLauncher(async () => {
    const browser = new FakeBrowser(started.length + 1);
    started.push(browser);
    return asBrowser(browser);
  }, 500);
  let version = 1, refused = 0, changed = false;
  const shop = new EmersonVerifiedShop({
    now: () => now, version: () => version, storefront: () => "https://emersonecologics.com/shop",
    recheck: async () => { if (changed) throw Error("account changed"); },
    refuse: () => { refused++; },
  });
  const context = Object.assign(new EventEmitter(), { pages: (): Page[] => [page] });
  const frame = {};
  const page = Object.assign(new EventEmitter(), {
    context: () => context, isClosed: () => false, mainFrame: () => frame,
    route: async () => {}, unroute: async () => {},
    url: () => "https://emersonecologics.com/shop",
  }) as unknown as Page;
  const offer = (browser: Browser) => {
    shop.confirm(page);
    return shop.offer(browser,page);
  };
  return { started, launch, shop, context, page, frame, offer,
    expire: () => { now = 60_000; }, rotate: () => { version++; },
    change: () => { changed = true; }, refusals: () => refused };
}

test("unverified pages cannot be offered and other adapters cannot claim this tab",async () => {
  const a=shopHarness(), b=shopHarness();
  const browser=await a.launch();
  assert.equal(await a.shop.offer(browser,a.page),false);
  assert.ok(await a.offer(browser));
  assert.equal(await b.shop.use(async p=>p),undefined);
  assert.equal(await a.shop.use(async p=>p),a.page);
  assert.equal(a.started[0].closes,1);
});

test("a changed account closes the tab without handing control to an edit or a new login",async () => {
  const a=shopHarness();
  assert.ok(await a.offer(await a.launch()));
  a.change();
  let edits=0;
  await assert.rejects(a.shop.use(async()=>{edits++}),/account changed/);
  assert.equal(edits,0);
  assert.equal(a.started[0].closes,1);
});

test("a late provider refusal invalidates the offer and reports the hold once",async () => {
  const a=shopHarness();
  assert.ok(await a.offer(await a.launch()));
  const reply={url:()=>a.page.url(),status:()=>403,headers:()=>({})};
  (a.page as unknown as EventEmitter).emit("response",reply);
  (a.page as unknown as EventEmitter).emit("response",reply);
  assert.equal(a.refusals(),1);
  assert.equal(await a.shop.take(),undefined);
  assert.equal(a.started[0].closes,1);
});

test("an already queued browser job prevents an idle Emerson hold", async () => {
  const { launch, shop, offer, page, started } = shopHarness();
  const browser = await launch();
  const waiting = launch();
  assert.equal(await offer(browser), false);
  await browser.close();
  await (await waiting).close();
  assert.deepEqual(started.map(b => b.closes), [1, 1]);
});

test("a new supplier job releases a parked Emerson tab immediately and never receives it", async () => {
  const { launch, shop, offer, page, started } = shopHarness();
  assert.ok(await offer(await launch()));
  const next = await launch();
  assert.deepEqual(started.map(b => b.closes), [1, 0]);
  assert.equal(await shop.use(async p => p), undefined);
  await next.close();
});

test("a cart exclusively consumes a verified tab and releases on failure before the next job", async () => {
  const { launch, shop, offer, page, started } = shopHarness();
  assert.ok(await offer(await launch()));
  let pending!: Promise<Browser>;
  await assert.rejects(shop.use(async p => {
    assert.equal(page, p);
    pending = launch();
    await flush();
    assert.deepEqual(started.map(b => b.closes), [0]);
    assert.equal(await shop.use(async other => other), undefined);
    throw Error("interrupted");
  }), /interrupted/);
  await (await pending).close();
  assert.deepEqual(started.map(b => b.closes), [1, 1]);
});

test("old sessions, expired holds and changed pages can never transfer to a cart", async () => {
  for (const reason of ["age", "version", "popup", "navigation", "crash", "disconnect"]) {
    const { launch, shop, offer, page, rotate, expire, context, started, frame } = shopHarness();
    assert.ok(await offer(await launch()));
    if (reason === "age") expire();
    if (reason === "popup") context.emit("page");
    if (reason === "navigation") (page as unknown as EventEmitter).emit("framenavigated", frame);
    if (reason === "crash") (page as unknown as EventEmitter).emit("crash");
    if (reason === "disconnect") started[0].crash();
    if (reason === "version") rotate();
    assert.equal(await shop.use(async p => p), undefined, reason);
    assert.equal(started[0].closes, 1, reason);
    assert.equal(context.listenerCount("page"), 0, reason);
  }
});

test("an unrelated origin or page is never parked", async () => {
  const { launch, shop, offer, page } = shopHarness();
  const browser = await launch();
  for (const url of ["https://example.test/shop", "https://www.emersonecologics.com/shop", "https://emersonecologics.com/shop#login", "https://emersonecologics.com/checkout", "https://emersonecologics.com/login"]) {
    page.url = () => url;
    assert.equal(await offer(browser), false);
  }
  await browser.close();
});

test("supplier requests never run overlapping Chromium processes and bound methods retain the correct browser", async () => {
  const started: FakeBrowser[] = [];
  const launch = createSerializedSupplierBrowserLauncher(async () => {
    const browser = new FakeBrowser(started.length + 1); started.push(browser); return asBrowser(browser);
  });
  const first = await launch();
  const next = launch();
  await flush();
  assert.equal(started.length, 1);
  assert.deepEqual(await first.newContext(), { browserId: 1 });
  await first.close();
  const second = await next;
  assert.equal(started.length, 2);
  assert.deepEqual(await second.newContext(), { browserId: 2 });
  await second.close();
});

test("prewarming and a first request share the same limit until actual browser close finishes", async () => {
  let finishClose!: () => void;
  const closing = new Promise<void>((resolve) => { finishClose = resolve; });
  const started: FakeBrowser[] = [];
  const launch = createSerializedSupplierBrowserLauncher(async () => {
    const browser = new FakeBrowser(started.length + 1, started.length === 0 ? closing : Promise.resolve());
    started.push(browser); return asBrowser(browser);
  });
  const warm = prewarmSupplierBrowser(launch);
  const request = launch();
  await flush();
  assert.equal(started.length, 1);
  assert.equal(started[0].closes, 1);
  finishClose();
  await warm;
  const browser = await request;
  assert.equal(started.length, 2);
  await browser.close();
});

test("failed launch releases its slot and duplicate close calls do not close or release twice", async () => {
  let launches = 0;
  const started: FakeBrowser[] = [];
  const launch = createSerializedSupplierBrowserLauncher(async () => {
    launches += 1;
    if (launches === 1) throw new SupplierBrowserLaunchError("launch", "resource_unavailable");
    const browser = new FakeBrowser(launches); started.push(browser); return asBrowser(browser);
  });
  await assert.rejects(launch(), SupplierBrowserLaunchError);
  const first = await launch();
  await Promise.all([first.close(), first.close()]);
  assert.equal(started[0].closes, 1);
  const second = await launch();
  await second.close();
  assert.equal(launches, 3);
});

test("a bounded busy request never launches later or exposes raw provider data", async (context) => {
  const logs: unknown[][] = [];
  context.mock.method(console, "warn", (...args: unknown[]) => { logs.push(args); });
  let launched = 0;
  const launch = createSerializedSupplierBrowserLauncher(async () => asBrowser(new FakeBrowser(++launched)), 5);
  const active = await launch();
  await assert.rejects(launch(), (error: unknown) => error instanceof SupplierBrowserLaunchError && error.stage === "queue" && error.category === "busy");
  assert.equal(launched, 1);
  await active.close();
  const later = await launch();
  assert.equal(launched, 2);
  await later.close();
  assert.deepEqual((logs[0][1] as Record<string, unknown>).category, "busy");
  assert.doesNotMatch(JSON.stringify(logs), /private|cookie|password|https:|executablePath/);
});

test("an unexpected browser disconnect frees the slot without sharing its context", async () => {
  const started: FakeBrowser[] = [];
  const launch = createSerializedSupplierBrowserLauncher(async () => {
    const browser = new FakeBrowser(started.length + 1); started.push(browser); return asBrowser(browser);
  });
  await launch();
  const pending = launch();
  started[0].crash();
  const next = await pending;
  assert.equal(started.length, 2);
  assert.deepEqual(await next.newContext(), { browserId: 2 });
  await next.close();
});

test("a close failure cannot permit another process while the old browser is still connected", async (context) => {
  context.mock.method(console, "warn", () => undefined);
  const stuck = new FakeBrowser(1, Promise.resolve(), true);
  let launches = 0;
  const launch = createSerializedSupplierBrowserLauncher(async () => asBrowser(++launches === 1 ? stuck : new FakeBrowser(launches)), 5);
  const browser = await launch();
  await assert.rejects(browser.close());
  await assert.rejects(launch(), (error: unknown) => error instanceof SupplierBrowserLaunchError && error.category === "busy");
  assert.equal(launches, 1);
  stuck.crash();
  const recovered = await launch();
  assert.equal(launches, 2);
  await recovered.close();
});

test("startup diagnostics use only fixed categories, not original errors, paths or process arguments", () => {
  for (const [error, category] of [
    [Object.assign(new Error("private-cookie /private/chromium"), { code: "ETXTBSY" }), "binary_busy"],
    [Object.assign(new Error("private-password"), { code: "ENOENT" }), "binary_missing"],
    [Object.assign(new Error("private-password"), { code: "EACCES" }), "permission_denied"],
    [new Error("error while loading shared libraries: private-library.so"), "missing_dependency"],
    [Object.assign(new Error("private-account"), { code: "ENOMEM" }), "resource_unavailable"],
    [Object.assign(new Error("private-token"), { name: "TimeoutError" }), "timeout"],
    [new Error("Target browser has been closed private-cookie"), "browser_closed"],
    [new Error("private-provider-error"), "other"],
  ] as const) {
    assert.equal(browserLaunchFailure(error), category);
    assert.doesNotMatch(JSON.stringify(new SupplierBrowserLaunchError("launch", browserLaunchFailure(error))), /private|\.so|chromium\//);
  }
});
