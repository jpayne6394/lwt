import type { Browser, Frame, Page, Route, Response } from "playwright";
import { offerIdleBrowser } from "./browser-launcher.ts";

export const EMERSON_ACCESS_MS = 5 * 60_000;

// No persistent credential storage. Eviction or worker restart ends the session.
// A retained page is never evidence of current access.
export const EMERSON_TAB_MS = 8 * 60 * 60_000;
type Owner = {
  keepAttendedTab?: boolean;
  now: () => number;
  version: () => number;
  storefront: () => string;
  recheck: (page: Page) => Promise<void>;
  refuse: () => void;
  requireSamePage?: () => boolean;
};
type HeldShop = { browser: Browser; page: Page; version: number; url: string; expires: number; closeAt: number; detach: () => void };
const pause = (route: Route) => route.abort("blockedbyclient");

/** One configured adapter owns this short-lived lease. No browser or identity is sent to a caller. */
export class EmersonVerifiedShop {
  readonly #owner: Owner;
  readonly #verified = new WeakMap<Page, { version: number; url: string }>();
  readonly #handoffDeadline = new WeakMap<Page, number>();
  readonly #tabDeadline = new WeakMap<Page, number>();
  #held?: HeldShop;

  // Set once when the designated orders account is first verified. Returning
  // from an inventory or empty-cart read cannot renew the account deadline.
  beginHandoff(page: Page) {
    if (this.#handoffDeadline.has(page)) return;
    const now = this.#owner.now();
    if (this.#owner.keepAttendedTab && !this.#tabDeadline.has(page)) this.#tabDeadline.set(page, now + EMERSON_TAB_MS);
    this.#handoffDeadline.set(page, Math.min(this.#tabDeadline.get(page) ?? Infinity, now + EMERSON_ACCESS_MS));
  }
  constructor(owner: Owner) { this.#owner = owner; }

  get available() {
    const held = this.#held;
    return Boolean(held && held.expires > this.#owner.now() && this.#valid(held.browser, held.page, held));
  }

  get parked() {
    const held = this.#held;
    const now = this.#owner.now();
    return Boolean(held && held.expires <= now && now < held.closeAt &&
      this.#valid(held.browser, held.page, held));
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
    const now = this.#owner.now();
    const expires = this.#handoffDeadline.get(page) ?? now + 60_000;
    const closeAt = this.#tabDeadline.get(page) ?? expires;
    const duration = closeAt - now;
    if (expires <= now || duration <= 0) { detachSlot(); return false; }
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
    this.#held = { browser, page, ...proof, expires, closeAt, detach };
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
    if (this.parked) throw new Error("Staff account verification expired");
    return this.#claim(false);
  }

  // A caller must perform fresh identity verification on the claimed page.
  // Never issue a stock or cart operation under the expired permission.
  async claimForIdentityCheck() {
    if (!this.parked) return;
    return this.#claim(true);
  }

  async #claim(identityOnly: boolean) {
    const shop = this.#detach();
    if (!shop) {
      if (this.#owner.requireSamePage?.()) throw new Error("Attended supplier browser is no longer available");
      return;
    }
    const { browser, page } = shop;
    const until = identityOnly ? shop.closeAt : shop.expires;
    let claimed = false;
    try {
      if (this.#owner.now() >= until || !this.#valid(browser,page,shop)) {
        if (this.#owner.requireSamePage?.()) throw new Error("Attended supplier browser is no longer available");
        return;
      }
      await this.#owner.recheck(page);
      await page.unroute("**/*", pause);
      if (this.#owner.now() >= until || !this.#valid(browser,page,shop)) {
        if (this.#owner.requireSamePage?.()) throw new Error("Attended supplier browser is no longer available");
        return;
      }
      if (identityOnly) this.#handoffDeadline.delete(page);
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
