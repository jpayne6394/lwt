import type { Browser, Frame, Page, Route, Response } from "playwright";
import { offerIdleBrowser } from "./browser-launcher.ts";

type Owner = {
  now: () => number;
  version: () => number;
  storefront: () => string;
  recheck: (page: Page) => Promise<void>;
  refuse: () => void;
  requireSamePage?: () => boolean;
};
type HeldShop = { browser: Browser; page: Page; version: number; url: string; expires: number; detach: () => void };
const pause = (route: Route) => route.abort("blockedbyclient");

/** One configured adapter owns this short-lived lease. No browser or identity is sent to a caller. */
export class EmersonVerifiedShop {
  readonly #owner: Owner;
  readonly #verified = new WeakMap<Page, { version: number; url: string }>();
  #held?: HeldShop;
  constructor(owner: Owner) { this.#owner = owner; }

  get available() {
    const held = this.#held;
    return Boolean(held && held.expires > this.#owner.now() && this.#valid(held.browser, held.page, held));
  }

  // Only the authenticated catalog reader or a successful two-read empty
  // inspection on its tab may offer a page. Never retain a tab after an edit.
  confirm(page: Page) {
    this.#verified.set(page, { version: this.#owner.version(), url: page.url() });
  }

  #valid(browser: Browser, page: Page, proof: { version: number; url: string }) {
    if (!browser.isConnected() || page.isClosed() || page.context().pages().length !== 1 ||
        this.#owner.version() !== proof.version || page.url() !== proof.url) return false;
    const url = new URL(proof.url);
    return url.origin === new URL(this.#owner.storefront()).origin && !url.username && !url.password &&
      !url.hash && /^\/shop\/?$/.test(url.pathname);
  }

  async offer(browser: Browser, page: Page): Promise<boolean> {
    const proof = this.#verified.get(page);
    this.#verified.delete(page);
    if (!proof || this.#held || !this.#valid(browser,page,proof)) return false;
    // No background requests while waiting for an independent authorized job.
    try { await page.route("**/*", pause); } catch { return false; }
    if (!this.#valid(browser,page,proof)) return false;
    const dispose = () => { if (this.#held?.page === page) this.discard(); };
    const detachSlot = offerIdleBrowser(browser, dispose);
    if (!detachSlot) return false;
    const duration = 60_000;
    const timer = setTimeout(dispose, duration);
    timer.unref();
    const navigated = (frame: Frame) => { if (frame === page.mainFrame()) dispose(); };
    const lateResponse = (response: Response) => {
      if (new URL(response.url()).origin !== new URL(proof.url).origin) return;
      if ([403,429].includes(response.status()) || response.headers()["cf-mitigated"] === "challenge") {
        this.#owner.refuse();
        dispose();
      } else if (response.status() === 401) dispose();
    };
    const context = page.context();
    const detach = () => {
      detachSlot();
      clearTimeout(timer);
      page.off("framenavigated", navigated);
      page.off("response", lateResponse);
      page.off("close", dispose);
      page.off("crash", dispose);
      context.off("page", dispose);
    };
    this.#held = { browser, page, ...proof, expires: this.#owner.now() + duration, detach };
    page.on("framenavigated", navigated);
    page.on("response", lateResponse);
    page.once("close", dispose);
    page.once("crash", dispose);
    context.once("page", dispose);
    return true;
  }

  discard() {
    const shop = this.#detach();
    if (shop) void shop.browser.close().catch(() => undefined);
  }

  #detach() {
    const shop = this.#held;
    this.#held = undefined;
    shop?.detach();
    return shop;
  }

  /** Transfer ownership once. A failed account check closes the page and fails the job. */
  async take() {
    const shop = this.#detach();
    if (!shop) {
      if (this.#owner.requireSamePage?.()) throw new Error("Attended supplier browser is no longer available");
      return;
    }
    const { browser, page } = shop;
    let claimed = false;
    try {
      if (this.#owner.now() >= shop.expires || !this.#valid(browser,page,shop)) {
        if (this.#owner.requireSamePage?.()) throw new Error("Attended supplier browser is no longer available");
        return;
      }
      await this.#owner.recheck(page);
      await page.unroute("**/*", pause);
      if (this.#owner.now() >= shop.expires || !this.#valid(browser,page,shop)) {
        if (this.#owner.requireSamePage?.()) throw new Error("Attended supplier browser is no longer available");
        return;
      }
      claimed = true;
      return { browser, page };
    } finally {
      if (!claimed) await browser.close().catch(() => undefined);
    }
  }

  /** Cart work installs its normal request policy, then closes even on errors. */
  async use<T>(run: (page?: Page) => Promise<T>): Promise<T> {
    const shop = await this.take();
    if (!shop) return run();
    try { return await run(shop.page); }
    finally { await shop.browser.close().catch(() => undefined); }
  }
}
