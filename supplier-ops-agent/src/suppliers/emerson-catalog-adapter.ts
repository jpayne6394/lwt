import { EMERSON_SIGN_IN } from "./emerson-public-login-observer.ts";
import { EmersonAttendedBrowser, type PrivateSignIn, type BrowserRequest, type BrowserReply } from "./emerson-attended-browser.ts";
import { browserbaseOperatorView } from "./browserbase-attended.ts";
import { createHmac, timingSafeEqual } from "node:crypto";
import { normalizeSupplierRecord } from "./normalization.ts";
import { launchEmersonAttendedBrowserRuntime, launchEmersonBrowserRuntime as launchSupplierBrowser } from "./browser-launcher.ts";
import type {
  SupplierAdapter,
  SupplierAdapterContext,
  SupplierConfig,
  SupplierConnectionCheck,
  SupplierAuthIssue,
} from "./types.ts";
import { isSupplierAuthIssue, SupplierAdapterError, SupplierLoginPageRefusal } from "./types.ts";
import { cartPrepareReceipt, type SupplierCartPrepareCommand, type SupplierCartPrepareReceipt } from "./cart-preparation.ts";

import { EmersonVerifiedShop } from "./emerson-verified-shop.ts";
import { EmersonSessionMemory, emersonSessionCookies, type BrowserSession } from "./emerson-session-memory.ts";
export { emersonSessionCookies } from "./emerson-session-memory.ts";
import { classifySignInNotice, observeHeldSignIn, type ObserveSignIn, type SessionNotice } from "./emerson-session-view.ts";

export type EmersonCatalogAdapterConfig = {
  catalogUrls?: string[];
  cookieHeader?: string;
  /** The designated orders account requires the same browser proof for inventory and carts. */
  signedInCatalog?: boolean;
  username?: string;
  password?: string;
  fetchImpl?: typeof fetch;
  renderCatalogImpl?: EmersonRenderedCatalogReader;
  authenticateSessionImpl?: EmersonCredentialAuthenticator;
  nowImpl?: () => number;
  launchCartBrowserImpl?: typeof launchSupplierBrowser;
  prepareCartImpl?: (command: SupplierCartPrepareCommand, cookie: string, page?: import("playwright").Page) => Promise<SupplierCartPrepareReceipt>;
};

export type EmersonRenderedCatalogReader = (
  catalogUrl: string,
  cookieHeader: string,
  supplierId: string,
  observe?: ObserveSignIn,
  session?: BrowserSession,
  verifiedPage?: import("playwright").Page,
) => Promise<{ responseUrl: string; records: Record<string, unknown>[] }>;

type EmersonLoginInput = { username: string; password: string; supplierId: string; observe?: ObserveSignIn };

type UseVerifiedEmersonPage = (cookie: string, page: import("playwright").Page) => Promise<void>;
export type EmersonCredentialAuthenticator = (input: EmersonLoginInput, usePage?: UseVerifiedEmersonPage) => Promise<string>;

/** An expired login is retryable; an actual verification challenge is not. */
export class EmersonSessionExpiredError extends SupplierAdapterError {
  constructor(supplierId: string) {
    super(supplierId, "verification_required", "Emerson account session expired", "existing_session_unverified");
  }
}

type ApolloState = Record<string, Record<string, unknown>>;

export const DEFAULT_CATALOG_URL = "https://emersonecologics.com/shop";

/**
 * Reuses a verified supplier session. An expired session can be renewed once
 * with server-held credentials; supplier MFA/CAPTCHA always requires a handoff.
 */
export class EmersonCatalogSupplierAdapter implements SupplierAdapter {
  readonly supplier: SupplierConfig;
  readonly #catalogUrls: string[];
  readonly #session: EmersonSessionMemory;
  readonly #signedInCatalog: boolean;
  readonly #shop?: EmersonVerifiedShop;
  readonly #username?: string;
  readonly #password?: string;
  readonly #authenticateSession: EmersonCredentialAuthenticator;
  readonly #now: () => number;
  readonly #launchCartBrowser: typeof launchSupplierBrowser;
  readonly #launchAttendedBrowser: typeof launchSupplierBrowser;
  readonly #browserbase: boolean;
  #refreshPending?: Promise<void>;
  // The browser lock alone releases before a job's refusal is recorded. The
  // account queue includes that decision and never caches commands or results.
  #accountTail?: Promise<void>;
  #attending = false;
  #needsReview = false;
  #attendedOnly = false;
  #attendedBrowser?: EmersonAttendedBrowser;
  // This is the server-bound operator ID and the version of the worker's own
  // verified read. No page handle or supplier state goes to the requester.
  #inventoryOffer?: { id: string; version: number };
  async #ordered<T>(run: () => Promise<T>, onDelay?: () => T): Promise<T> {
    if (!this.#signedInCatalog) return run();
    const previous = this.#accountTail;
    const deadline = this.#now() + 45_000;
    let release!: () => void;
    const done = new Promise<void>(resolve => { release = resolve; });
    this.#accountTail = done;
    try {
      if (previous) {
        await previous;
        // Preserve the original browser queue limit. An expired request may
        // never start a late login or Add after the caller has stopped waiting.
        if (this.#now() >= deadline) {
          if (onDelay) return onDelay();
          throw new SupplierAdapterError(this.supplier.id,"login_failed","Emerson account busy","browser_launch_failed");
        }
      }
      return await run();
    } finally {
      if (this.#accountTail === done) this.#accountTail = undefined;
      release();
    }
  }
  #renewalFailure?: { kind: SupplierAdapterError["kind"]; authIssue: SupplierAuthIssue; retryAt: number; pageStatus?: 403 | 429; observedAt: number };
  readonly #fetch: typeof fetch;
  readonly #renderCatalog: EmersonRenderedCatalogReader;
  readonly #prepareCart: NonNullable<EmersonCatalogAdapterConfig["prepareCartImpl"]>;

  constructor(supplier: SupplierConfig, config: EmersonCatalogAdapterConfig = {}) {
    this.supplier = supplier;
    this.#catalogUrls = config.catalogUrls?.length ? config.catalogUrls : [DEFAULT_CATALOG_URL];
    this.#signedInCatalog = config.signedInCatalog === true;
    this.#browserbase = supplier.id === "emerson-ecologics" && process.env.LWT_EMERSON_BROWSER_HOST === "browserbase";
    this.#attendedOnly = this.#browserbase;
    this.#session = new EmersonSessionMemory(this.#browserbase ? undefined : cleanString(config.cookieHeader) || undefined);
    this.#username = cleanString(config.username) || undefined;
    this.#password = config.password?.trim() ? config.password : undefined;
    this.#now = config.nowImpl ?? Date.now;
    // The existing factory creates a separate adapter per configured account.
    // Never make the legacy feed, a public read or a different runtime an owner.
    if (this.#signedInCatalog && supplier.id === "emerson-ecologics" && this.#canAuthenticate()) {
      this.#shop = new EmersonVerifiedShop({
        keepAttendedTab: true,
        now: this.#now, version: () => this.#session.version, storefront: () => this.#storefront(),
        refuse: () => this.#rememberRefusal("verification_required"),
        requireSamePage: () => this.#attendedOnly,
        recheck: async page => {
          this.#respectRefusal();
          if (!await createEmersonAccountVerifier(page, supplier.id)() || !await this.#session.matches(page)) {
            throw new SupplierAdapterError(supplier.id, "login_failed", "Emerson account changed", "existing_session_unverified");
          }
        },
      });
    }
    this.#authenticateSession = config.authenticateSessionImpl ?? ((input, usePage) =>
      withEmersonLogin(input, this.#launchCartBrowser, async (header, page) => {
        if (!header || /[\r\n]/.test(header) || header.length > 64_000) {
          throw new SupplierAdapterError(supplier.id, "login_failed", "Emerson session invalid", "renewed_session_unverified");
        }
        const version = this.#session.version;
        await this.#session.browser(header).verified(page);
        if (version === this.#session.version || !this.#session.available) {
          throw new SupplierAdapterError(supplier.id, "login_failed", "Emerson session not confirmed", "renewed_session_unverified");
        }
        await usePage?.(header, page);
        return header;
      }, this.#shop));
    this.#launchCartBrowser = config.launchCartBrowserImpl ?? launchSupplierBrowser;
    this.#launchAttendedBrowser = config.launchCartBrowserImpl ?? launchEmersonAttendedBrowserRuntime;
    this.#fetch = config.fetchImpl ?? fetch;
    this.#renderCatalog = config.renderCatalogImpl ?? ((url, cookie, supplier, observe, session, verifiedPage) =>
      readRenderedEmersonCatalog(url, cookie, supplier, this.#launchCartBrowser, observe, session, verifiedPage, this.#shop));
    this.#prepareCart = config.prepareCartImpl ?? (async (command, cookie, verifiedPage) => {
      const { prepareEmersonCart } = await import("./emerson-cart-adapter.ts");
      return prepareEmersonCart(command, cookie, { verifiedPage, launchBrowser: this.#launchCartBrowser, session: this.#cartSession() });
    });
  }

  // Compare the loaded account to an authenticated operator's expectation in
  // memory. Never reveal the account, its tag, a session or a password. This
  // is configuration evidence only. The seed may predate a login change.
  configurationStatus(expected: string, key: string) {
    const tag = createHmac("sha256", key).update("emerson-configuration:v1:" + (this.#username ?? "").toLowerCase()).digest();
    return {
      usernameConfigured: Boolean(this.#username), passwordConfigured: Boolean(this.#password),
      accountMatches: Boolean(this.#username) && /^[0-9a-f]{64}$/.test(expected) && timingSafeEqual(tag, Buffer.from(expected, "hex")),
      sessionAvailable: this.#session.available, renewalPending: Boolean(this.#refreshPending),
      cooldown: Boolean(this.#renewalFailure && this.#renewalFailure.retryAt > this.#now()),
    };
  }

  // The original inventory integration chose the storefront. Use that single
  // configured origin for new sessions, never switch origins after a refusal.
  #storefront(): string {
    const entry = this.#catalogUrls[0];
    assertSafeEmersonUrl(entry, this.supplier.id);
    return new URL("/shop", entry).href;
  }

  #cartSession(): BrowserSession {
    return { ...this.#session.browser(), storefront: this.#storefront() };
  }

  #withShop<T>(run: (page?: import("playwright").Page) => Promise<T>): Promise<T> {
    return this.#shop ? this.#shop.use(run) : run();
  }

  browserParked(): boolean {
    return Boolean(this.#attendedOnly && this.#shop?.parked && this.#session.available &&
      !this.#needsReview && !this.#renewalFailure);
  }

  async #useInventoryTab(request: BrowserRequest): Promise<BrowserReply> {
    const offer = this.#inventoryOffer;
    const shop = this.#shop;
    if (!offer || request.id !== offer.id || !shop) return { status: "closed" };
    if (request.action === "close") {
      this.#inventoryOffer = undefined;
      return { status: "closed" };
    }
    if (request.action !== "view" && request.action !== "handoff") return { status: "closed" };
    if (this.#needsReview || this.#renewalFailure || this.#attendedOnly || offer.version !== this.#session.version ||
        !shop.available || !this.#session.available) {
      this.#inventoryOffer = undefined;
      return { status: this.#needsReview ? "blocked" : "closed" };
    }
    if (this.#attending || this.#accountTail || this.#refreshPending) return { status: "busy" };
    if (request.action === "view") return { status: "inventory_ready" };

    // Take only this page, once. No fresh launch, credential entry, fallback,
    // or externally supplied browser is allowed on an inventory handoff.
    this.#inventoryOffer = undefined;
    return this.#checkClaimedPage(offer.version, false);
  }

  async #checkClaimedPage(version: number, parked: boolean): Promise<BrowserReply> {
    const shop = this.#shop;
    if (!shop) return { status: "closed" };
    this.#attending = true;
    this.#attendedOnly = true;
    let tab: Awaited<ReturnType<EmersonVerifiedShop["take"]>>;
    let accepted = false;
    try {
      tab = parked ? await shop.claimForIdentityCheck() : await shop.take();
      if (!tab || version !== this.#session.version || this.#needsReview) return { status: "closed" };
      const status = await this.#acceptAttendedPage(tab.browser, tab.page);
      accepted = status === "handed_off";
      if (status === "blocked" || status === "identity_unconfirmed" || status === "account_mismatch")
        this.#rememberRefusal("verification_required");
      return { status };
    } catch (error) {
      if (error instanceof SupplierAdapterError) this.#rememberRefusal(error.kind);
      return { status: this.#needsReview ? "blocked" : "unavailable" };
    } finally {
      if (!accepted) await tab?.browser.close().catch(() => undefined);
      this.#attending = false;
    }
  }

  async attendedBrowser(request: BrowserRequest): Promise<BrowserReply> {
    if (!this.#shop || !this.#username) return { status: "unavailable" };
    if (request.action === "recheck") {
      // This is a private, status-only action. No open, credentials, form
      // submission, input, or fallback if the tab has gone away.
      if (this.#needsReview) return { status: "blocked" };
      if (this.#attending || this.#accountTail || this.#refreshPending) return { status: "busy" };
      if (!this.browserParked()) return { status: "closed" };
      return this.#checkClaimedPage(this.#session.version, true);
    }
    if (request.action === "open" || request.action === "saved") {
      if (this.#shop.parked) return { status: "busy" };
      // Reject locally before visiting any login page. Never switch hosts,
      // overwrite the configured catalog, or reopen a refused account.
      if (this.#needsReview) return { status: "blocked" };
      if (new URL(this.#storefront()).origin !== new URL(EMERSON_SIGN_IN).origin)
        return { status: "configuration_mismatch" };
      if (this.#attending || this.#accountTail || this.#refreshPending ||
          (this.#renewalFailure && this.#renewalFailure.retryAt > this.#now())) return { status: "busy" };
      if (this.#shop.available) {
        if (this.#attendedOnly || this.#renewalFailure || !this.#session.available ||
            (this.#inventoryOffer && this.#inventoryOffer.version === this.#session.version &&
              (request.action === "saved" || this.#inventoryOffer.id !== request.id))) return { status: "busy" };
        this.#inventoryOffer = { id: request.id, version: this.#session.version };
        // The saved action already authorizes one private identity check. When
        // inventory owns a tab, consume that exact page without starting a login.
        // Never fall through to credentials on a failed or lost handoff.
        if (request.action === "saved") return this.#useInventoryTab({ id: request.id, action: "handoff" });
        return { status: "inventory_ready" };
      }
      this.#inventoryOffer = undefined;
    } else if (this.#inventoryOffer) {
      return this.#useInventoryTab(request);
    }
    this.#attendedBrowser ??= new EmersonAttendedBrowser(
      this.#launchAttendedBrowser,
      () => {
        if (this.#attending || this.#accountTail || this.#refreshPending ||
            this.#shop?.available) return false;
        this.#attending = true;
        this.#attendedOnly = true;
        this.#shop?.discard();
        return true;
      },
      () => { this.#attending = false; },
      (browser, page) => this.#acceptAttendedPage(browser, page),
      this.#browserbase ? 420_000 : undefined,
      this.#browserbase,
      this.#browserbase ? browserbaseOperatorView : undefined,
    );
    if (request.action !== "saved") {
      const reply = await this.#attendedBrowser.handle(request);
      if (["blocked", "entry_denied", "entry_rate_limited", "entry_challenge", "account_mismatch",
           "identity_unconfirmed", "unexpected_location"].includes(reply.status)) {
        this.#rememberRefusal("verification_required");
      }
      return reply;
    }
    // A saved login is a single deliberate staff action after the shared preflight.
    const username = this.#username, password = this.#password;
    if (!password || !this.#signedInCatalog) return { status: "unavailable" };
    const answer = await this.#attendedBrowser.handle(request, async (browser, page, gate) => {
      try {
        const result = await authenticateEmersonPage({ username, password, supplierId: this.supplier.id },
          browser, emersonAuthProgress("saved_login"), page, gate);
        return result.page === page ? "signed_in" : "unavailable";
      } catch (error) {
        this.#rememberRenewalFailure(error);
        if (error instanceof SupplierAdapterError) {
          if (error.kind === "verification_required" || error.kind === "two_factor_required") return "blocked";
          if (error.authIssue === "credentials_rejected") return "sign_in_incomplete";
        }
        return "unavailable";
      }
    });
    if (["entry_denied", "entry_rate_limited", "entry_challenge", "blocked", "identity_unconfirmed",
         "account_mismatch", "unsupported_sign_in"].includes(answer.status)) {
      this.#rememberRefusal("verification_required");
    }
    return { status: answer.status };
  }

  async #acceptAttendedPage(browser: import("playwright").Browser, page: import("playwright").Page) {
    const shop = this.#shop;
    const username = this.#username?.trim().toLowerCase();
    if (!shop || !username) return "unavailable" as const;
    const account = new URL("/account/security", EMERSON_SIGN_IN).href;
    const storefront = this.#storefront();
    if (new URL(storefront).origin !== new URL(account).origin) return "unavailable" as const;
    const refused = (doc: import("playwright").Response | null) => Boolean(doc &&
      ([403, 429].includes(doc.status()) || doc.headers()["cf-mitigated"] === "challenge"));
    const security = await page.goto(account, { waitUntil: "domcontentloaded", timeout: 12_000 });
    if (refused(security)) return "blocked" as const;
    if (!security?.ok() || page.url() !== account) return "sign_in_incomplete" as const;
    const loginEmail = page.getByRole("textbox", { name: "Login email", exact: true });
    await loginEmail.waitFor({ state: "visible", timeout: 7500 }).catch(() => undefined);
    if (await loginEmail.count() !== 1) return "sign_in_incomplete" as const;
    const visibleIdentity = await loginEmail.inputValue({ timeout: 2500 }).catch(() => "");
    if (!/^[^@\s*•]+@[^@\s*•]+$/.test(visibleIdentity.trim())) return "identity_unconfirmed" as const;
    if (visibleIdentity.trim().toLowerCase() !== username) return "account_mismatch" as const;

    const document = await page.goto(storefront, { waitUntil: "domcontentloaded", timeout: 12_000 });
    if (refused(document)) return "blocked" as const;
    if (!document?.ok() || page.url() !== storefront || !(await waitForEmersonAccountHeader(page, this.supplier.id, Date.now() + 4000)) ||
      !await createEmersonAccountVerifier(page, this.supplier.id)()) return "sign_in_incomplete" as const;
    // The accepted account stays in this worker. Session state is never sent to Synapse or the agent.
    const cookies = await page.context().cookies(storefront);
    const header = cookies.filter(cookie => !cookie.partitionKey && /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(cookie.name)
      && cookie.value && !/[;\r\n]/.test(cookie.value)).map(cookie => cookie.name + "=" + cookie.value).join("; ");
    if (!header || header.length > 64_000) return "sign_in_incomplete" as const;
    const session = this.#session.browser(header);
    await session.verified(page);
    if (!session.current?.() || page.url() !== storefront) return "sign_in_incomplete" as const;
    shop.beginHandoff(page);
    shop.confirm(page);
    if (!await shop.offer(browser, page)) return "unavailable" as const;
    this.#needsReview = false;
    this.#renewalFailure = undefined;
    return "handed_off" as const;
  }

  // The server additionally binds inspection to a fresh, seat-scoped account proof.
  ordersSessionUsable(): boolean {
    return this.#signedInCatalog && this.#canAuthenticate() && this.#session.available
      && (!this.#attendedOnly || this.#shop?.available === true)
      && !this.#needsReview && !this.#refreshPending && !this.#attending && !this.#renewalFailure;
  }

  async inspectOrdersCart(): Promise<import("./emerson-cart-adapter.ts").CurrentEmersonCart> {
    if (this.#accountTail || !this.ordersSessionUsable()) return "cart_unconfirmed";
    return this.#ordered(async () => {
      const { inspectCurrentEmersonCart } = await import("./emerson-cart-adapter.ts");
      try {
        const state = await inspectCurrentEmersonCart(this.#cartSession(),this.#launchCartBrowser,this.#shop);
        this.#rememberRefusal(state);
        return state;
      } catch (error) {
        if (error instanceof SupplierAdapterError) {
          this.#rememberRefusal(error.kind);
          if (error.kind === "verification_required") return "challenge_required";
          if (error.kind === "two_factor_required") return "mfa_required";
        }
        return "cart_unconfirmed";
      }
    });
  }

  async prepareAttendedReview(): Promise<import("./emerson-cart-adapter.ts").EmersonReviewResult> {
    const held = { stock: "unconfirmed", cart: "unconfirmed", outcome: "held" } as const;
    if (this.#accountTail || !this.#attendedOnly || !this.ordersSessionUsable()) return held;
    return this.#ordered(async () => {
      const { prepareSignedInEmersonReview } = await import("./emerson-cart-adapter.ts");
      return this.#withShop(async page => {
        if (!page) return held;
        const result = await prepareSignedInEmersonReview(page, this.#cartSession());
        if (result.verificationRequired) this.#rememberRefusal("verification_required");
        return result;
      });
    }, () => held);
  }

  async prepareCart(command: SupplierCartPrepareCommand): Promise<SupplierCartPrepareReceipt> {
    if (this.#attending) return cartPrepareReceipt(command, "blocked", "worker_unavailable");
    return this.#ordered(() => this.#prepareOrdered(command), () => cartPrepareReceipt(command,"blocked","worker_unavailable"));
  }

  async #prepareOrdered(command: SupplierCartPrepareCommand): Promise<SupplierCartPrepareReceipt> {
    if (command.supplierKey !== this.supplier.id) return cartPrepareReceipt(command, "blocked", "unsupported_supplier");
    if (!this.#session.available && !this.#canAuthenticate()) return cartPrepareReceipt(command, "blocked", "auth_required");
    try {
      // The cart reader must close its browser before throwing positive pre-mutation session expiry.
      // Then the existing once-only renewal can launch separately without nesting browser leases.
      const prepare = (cookie: string, page?: import("playwright").Page) => this.#prepareCart(command, cookie, page);
      const result = await this.#withSessionRenewal(
        cookie => this.#withShop(page => prepare(cookie, page)), undefined, prepare);
      if (result.status !== "prepared") this.#rememberRefusal(result.reason);
      return result;
    } catch (error) {
      if (error instanceof SupplierAdapterError) {
        if (error.kind === "two_factor_required") return cartPrepareReceipt(command, "blocked", "two_factor_required");
        if (error instanceof EmersonSessionExpiredError) return cartPrepareReceipt(command, "blocked", "auth_required");
        if (error.kind === "verification_required") return cartPrepareReceipt(command, "blocked", "verification_required");
        if (["browser_launch_failed", "browser_context_failed", "supplier_page_unavailable"].includes(error.authIssue ?? "")) return cartPrepareReceipt(command, "blocked", "worker_unavailable");
        if (error.authIssue === "credentials_rejected" || error.kind === "not_configured") return cartPrepareReceipt(command, "blocked", "auth_required");
      }
      return cartPrepareReceipt(command, "unknown", "outcome_unknown");
    }
  }

  async testCart(capture?: import("./emerson-cart-adapter.ts").CaptureCartPhoto, observe?: ObserveSignIn): Promise<import("./emerson-cart-adapter.ts").CartTestStatus> {
    if (this.#attending) return "unavailable";
    return this.#ordered(() => this.#testOrdered(capture, observe), () => "unavailable" as const);
  }

  async #testOrdered(capture?: import("./emerson-cart-adapter.ts").CaptureCartPhoto, observe?: ObserveSignIn): Promise<import("./emerson-cart-adapter.ts").CartTestStatus> {
    if (!this.#session.available && !this.#canAuthenticate()) return "auth_required";
    const { testEmersonCart, testSignedInEmersonCart } = await import("./emerson-cart-adapter.ts");
    try {
      const result = await this.#withSessionRenewal(
        cookie => this.#withShop(page => page
          ? testSignedInEmersonCart(page, capture, observe, this.#cartSession())
          : testEmersonCart(cookie, this.#launchCartBrowser, capture, observe, this.#cartSession())),
        observe,
        (_cookie, page) => testSignedInEmersonCart(page, capture, observe, this.#session.browser()),
      );
      this.#rememberRefusal(result);
      return result;
    } catch (error) {
      if (error instanceof EmersonSessionExpiredError) return "auth_required";
      if (error instanceof SupplierAdapterError && !this.#needsReview && (!this.#renewalFailure || this.#renewalFailure.retryAt <= this.#now())) this.#rememberRenewalFailure(error);
      const issue = authenticationIssue(error, "supplier_page_unavailable");
      if (issue === "mfa_required" || issue === "challenge_required" || issue === "credentials_rejected" || issue === "login_confirmation_missing") return issue;
      return issue === "login_form_unavailable" ? "auth_required" : "unavailable";
    }
  }

  async verifyLogin(): Promise<SupplierConnectionCheck> {
    if (!this.#session.available && !this.#canAuthenticate()) {
      return this.#check("not_configured", `${this.supplier.name} needs a one-time browser session connection.`);
    }

    try {
      const records = await this.#readCatalogRecords(this.#catalogUrls[0]);
      if (records.length === 0) {
        return this.#check("login_failed", `${this.supplier.name} did not return a readable catalog.`);
      }
      return this.#check("connected", `${this.supplier.name} reusable session is connected for read-only catalog access.`);
    } catch (error) {
      if (error instanceof SupplierAdapterError && error.kind === "verification_required") {
        return this.#check("verification_required", error.message);
      }
      if (error instanceof SupplierAdapterError && error.kind === "parse_failed") {
        return this.#check("login_failed", `${this.supplier.name} catalog loaded, but its product layout was not recognized.`);
      }
      return this.#check("login_failed", `${this.supplier.name} session check could not read the catalog.`);
    }
  }

  async inspectSavedSession(observe?: ObserveSignIn): Promise<import("./emerson-session-view.ts").SavedEmersonSessionStatus> {
    if (this.#accountTail || this.#attending) return "unavailable";
    return this.#ordered(() => this.#inspectStored(observe));
  }

  async #inspectStored(observe?: ObserveSignIn): Promise<import("./emerson-session-view.ts").SavedEmersonSessionStatus> {
    // Inspection is read-only. Never probe the previous session mid-renewal.
    if (this.#refreshPending) return "unavailable";
    // Surface a recent inventory refusal in Orders without probing an absent session.
    if (this.#heldLoginPage(observe)) return "challenge_required";
    try {
      this.#respectRefusal();
      if (!this.#session.available) return "saved_session_missing";
      const session = this.#session.header(this.#catalogUrls[0]);
      // Use the inventory account check directly. Inspecting a stored session
      // must never enter the password-renewal or cart-preparation paths.
      await this.#renderCatalog(this.#catalogUrls[0], session, this.supplier.id, observe, this.#session.browser());
      return "account_verified";
    } catch (error) {
      if (error instanceof EmersonSessionExpiredError) return "saved_session_expired";
      if (!(error instanceof SupplierAdapterError)) return "unavailable";
      this.#rememberRefusal(error.kind);
      if (error.kind === "two_factor_required") return "mfa_required";
      if (error.kind === "verification_required") return "challenge_required";
      return error.authIssue === "existing_session_unverified" ? "saved_session_unconfirmed" : "unavailable";
    }
  }

  /** Staff-initiated account proof on the shared orders adapter. No product, Add or shipping input. */
  async verifyOrdersAccess(observe: ObserveSignIn) {
    if (!this.#signedInCatalog || !this.#canAuthenticate()) return "auth_required" as const;
    if (this.#browserbase && !this.#shop?.available) return "auth_required" as const;
    if (this.#accountTail || this.#attending || this.#shop?.parked) return "unavailable" as const;
    return this.#ordered(async () => {
      // Only this explicit staff operation may recheck a previously denied
      // orders account. Never turn a timer, inspection or health read into consent.
      this.#attending = true;
      this.#attendedOnly = this.#browserbase;
      const held = this.#needsReview ? this.#renewalFailure : undefined;
      if (held && held.retryAt <= this.#now()) {
        this.#needsReview = false;
        this.#renewalFailure = undefined;
      }
      let confirmed = false;
      try {
        const result = await this.#checkAuthentication(observe);
        if (result.status === "connected" && this.#session.available) {
          confirmed = true;
          this.#renewalFailure = undefined;
          return "account_verified" as const;
        }
        if (result.status === "verification_required") return "challenge_required" as const;
        if (result.status === "two_factor_required") return "mfa_required" as const;
        if (result.authIssue === "credentials_rejected") return "credentials_rejected" as const;
        return "unavailable" as const;
      } finally {
        if (held && !confirmed) {
          this.#needsReview = true;
          this.#renewalFailure ??= held;
        }
        this.#attending = false;
      }
    });
  }

  async verifyAuthentication(observe?: ObserveSignIn): Promise<SupplierConnectionCheck> {
    if (this.#attending) return this.#check("login_failed", "Staff account check in progress");
    return this.#ordered(() => this.#checkAuthentication(observe), () => this.#check("login_failed","Emerson account busy"));
  }

  async #checkAuthentication(observe?: ObserveSignIn): Promise<SupplierConnectionCheck> {
    const progress = emersonAuthProgress("authentication");
    progress("start");
    if (!this.#session.available && !this.#canAuthenticate()) {
      progress("failed");
      return this.#check("not_configured", "Emerson account session is not configured.", "session_not_configured");
    }
    try {
      await this.#readOrdered(this.#catalogUrls[0], observe);
      progress("complete");
      return this.#check("connected", "Emerson account-only marker verified.");
    } catch (error) {
      progress("failed");
      const authIssue = authenticationIssue(error, "existing_session_unverified");
      if (error instanceof SupplierAdapterError && error.kind === "two_factor_required") {
        return this.#check("two_factor_required", "Emerson account verification code is required.", authIssue);
      }
      if (error instanceof SupplierAdapterError && error.kind === "verification_required") {
        return this.#check("verification_required", "Emerson account verification is required.", authIssue);
      }
      return this.#check("login_failed", "Emerson authenticated account check failed.", authIssue);
    }
  }

  async fetchProducts(context: SupplierAdapterContext = {}) {
    if (!this.#session.available && !this.#canAuthenticate()) {
      throw new SupplierAdapterError(
        this.supplier.id,
        "not_configured",
        `${this.supplier.name} needs a one-time browser session connection`,
      );
    }

    const capturedAt = (context.now ?? new Date()).toISOString();
    const records: Record<string, unknown>[] = [];

    for (const catalogUrl of this.#catalogUrls) {
      records.push(...await this.#readCatalogRecords(catalogUrl));
    }

    const deduped = dedupeBySku(records);
    if (deduped.length === 0) {
      throw new SupplierAdapterError(
        this.supplier.id,
        "parse_failed",
        "Emerson catalog page did not include product records",
      );
    }

    return deduped.map((record) =>
      normalizeSupplierRecord({
        supplierId: this.supplier.id,
        supplierName: this.supplier.name,
        record,
        capturedAt,
      }),
    );
  }

  async lookupProduct(supplierSku: string, context: SupplierAdapterContext = {}) {
    if (!this.#session.available && !this.#canAuthenticate()) {
      throw new SupplierAdapterError(
        this.supplier.id,
        "not_configured",
        `${this.supplier.name} needs a one-time browser session connection`,
      );
    }
    const wanted = cleanString(supplierSku);
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/+ -]{0,119}$/.test(wanted)) {
      throw new SupplierAdapterError(this.supplier.id, "parse_failed", "Emerson supplier SKU is invalid");
    }
    const url = new URL(this.#storefront());
    url.searchParams.set("query", `"${wanted}"`);
    const match = (await this.#readCatalogRecords(url.toString(), wanted))
      .find((record) => cleanString(record.sku).toUpperCase() === wanted.toUpperCase());
    if (!match) return null;
    return normalizeSupplierRecord({
      supplierId: this.supplier.id,
      supplierName: this.supplier.name,
      record: match,
      capturedAt: (context.now ?? new Date()).toISOString(),
    });
  }

  async #readCatalog(catalogUrl: string): Promise<{ html: string; responseUrl: string }> {
    assertSafeEmersonUrl(catalogUrl, this.supplier.id);
    const response = await this.#fetch(catalogUrl, {
      redirect: "follow",
      headers: {
        accept: "text/html,application/xhtml+xml",
        "user-agent": "Mozilla/5.0 Supplier Ops Agent",
        cookie: this.#session.header(catalogUrl),
      },
    });

    if (response.status === 401) throw new EmersonSessionExpiredError(this.supplier.id);
    if (response.status === 403 || response.status === 429) {
      throw new SupplierAdapterError(
        this.supplier.id,
        "verification_required",
        `${this.supplier.name} declined the catalog request`, "challenge_required",
      );
    }
    if (!response.ok) {
      throw new SupplierAdapterError(
        this.supplier.id,
        "parse_failed",
        `Emerson catalog returned HTTP ${response.status}`,
      );
    }
    return { html: await response.text(), responseUrl: response.url || catalogUrl };
  }

  async #signedInRead(url: string, observe?: ObserveSignIn) {
    if (this.#attending) throw new SupplierAdapterError(this.supplier.id, "verification_required", "Staff account check in progress", "challenge_required");
    return this.#ordered(() => this.#readOrdered(url, observe));
  }

  async #readOrdered(url: string, observe?: ObserveSignIn) {
    const read = (header: string, page?: import("playwright").Page) =>
      this.#renderCatalog(url, header, this.supplier.id, observe, this.#session.browser(), page);
    return this.#withSessionRenewal(read, observe, read);
  }

  async #readCatalogRecords(catalogUrl: string, expectedSku?: string): Promise<Record<string, unknown>[]> {
    // Public catalog markup cannot establish stock for the orders account.
    // One verified browser page per SKU, including the first read after renewal.
    if (this.#signedInCatalog) return (await this.#signedInRead(catalogUrl)).records;
    return this.#withSessionRenewal(() => this.#readCatalogRecordsWithSession(catalogUrl, expectedSku));
  }

  async #readCatalogRecordsWithSession(catalogUrl: string, expectedSku?: string): Promise<Record<string, unknown>[]> {
    const { html, responseUrl } = await this.#readCatalog(catalogUrl);
    // A real verification challenge is not an expired password form. Ignore scripts
    // and styles so bundled UI strings cannot manufacture a human handoff.
    const visibleText = html.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
      .replace(/<[^>]+>/g, " ").replace(/&nbsp;|&#160;/gi, " ");
    const challenge = emersonChallengeCode(visibleText);
    if (challenge) throw new SupplierAdapterError(this.supplier.id, challenge, "Emerson account verification is required");
    if (requiresSignIn(html, responseUrl)) {
      // A server-rendered /shop link can be replaced by the signed-in header.
      // Confirm it in the browser before requesting a credential renewal.
      if (!this.#canAuthenticate() || new URL(responseUrl).pathname !== "/shop" || hasEmersonPasswordInput(html)) {
        throw new EmersonSessionExpiredError(this.supplier.id);
      }
    } else if (hasApolloState(html)) {
      const legacyRecords = recordsFromState(parseApolloState(html, this.supplier.id));
      const legacyHasExpectedSku = !expectedSku || legacyRecords.some(
        (record) => cleanString(record.sku).toUpperCase() === expectedSku.toUpperCase(),
      );
      if (legacyRecords.length > 0 && legacyHasExpectedSku) return legacyRecords;
    }

    const rendered = await this.#renderCatalog(catalogUrl, this.#session.header(catalogUrl), this.supplier.id, undefined, this.#session.browser());
    if (requiresSignIn("", rendered.responseUrl)) {
      throw new EmersonSessionExpiredError(this.supplier.id);
    }
    return rendered.records;
  }

  #canAuthenticate(): boolean { return Boolean(this.#username && this.#password); }

  async #withSessionRenewal<T>(read: (cookie: string) => Promise<T>, observe?: ObserveSignIn,
    useVerifiedPage?: (cookie: string, page: import("playwright").Page) => Promise<T>): Promise<T> {
    const pageStop = this.#heldLoginPage(observe);
    if (pageStop) throw new SupplierLoginPageRefusal(this.supplier.id, pageStop);
    this.#respectRefusal();
    if (this.#attendedOnly) {
      if (!this.#shop?.available || !this.#session.available) throw new EmersonSessionExpiredError(this.supplier.id);
      // A released browser may expire, but it never triggers an automatic second login.
      try { return await read(this.#session.header(this.#storefront())); }
      catch (error) {
        if (error instanceof SupplierAdapterError && !(error instanceof EmersonSessionExpiredError)) this.#rememberRefusal(error.kind);
        throw error;
      }
    }
    const previous = this.#session.version;
    // A browser queue alone cannot protect an HTTP read or a cart starting
    // while inventory is renewing. Join that attempt, including its refusal.
    const pending = this.#refreshPending;
    if (!pending && this.#session.available) {
      try { return await read(this.#session.header(this.#storefront())); }
      catch (error) {
        if (error instanceof SupplierAdapterError && !(error instanceof EmersonSessionExpiredError)) this.#rememberRefusal(error.kind);
        if (!(error instanceof EmersonSessionExpiredError) || !this.#canAuthenticate()) throw error;
      }
    }
    let pageResult: { value: T } | { error: unknown } | undefined;
    if (pending) {
      await pending;
      this.#respectRefusal();
    } else if (this.#session.version === previous) {
      await this.#refreshSession(observe, useVerifiedPage && (async (header, page) => {
        // Finish the owning job in the confirmed browser. Its account refusal
        // must reject the shared renewal before a waiting job can start.
        try { pageResult = { value: await useVerifiedPage(header, page) }; }
        catch (error) {
          if (error instanceof SupplierAdapterError && !(error instanceof EmersonSessionExpiredError)
              && (error.kind === "verification_required" || error.kind === "two_factor_required")) throw error;
          pageResult = { error };
        }
      }));
    }
    try {
      if (pageResult && "error" in pageResult) throw pageResult.error;
      return pageResult ? pageResult.value : await read(this.#session.header(this.#storefront()));
    } catch (error) {
      const freshError = freshSessionError(this.supplier.id, error);
      this.#rememberRenewalFailure(freshError);
      throw freshError;
    }
  }

  async #refreshSession(observe?: ObserveSignIn, usePage?: UseVerifiedEmersonPage): Promise<void> {
    if (!this.#canAuthenticate()) throw new EmersonSessionExpiredError(this.supplier.id);
    if (this.#renewalFailure && this.#renewalFailure.retryAt > this.#now()) {
      throw new SupplierAdapterError(this.supplier.id, this.#renewalFailure.kind,
        "Emerson saved-account renewal is temporarily paused after the previous unsuccessful attempt", this.#renewalFailure.authIssue);
    }
    if (!this.#refreshPending) {
      this.#refreshPending = (async () => {
        try {
          const version = this.#session.version;
          const cookie = await this.#authenticateSession({ username: this.#username!, password: this.#password!, supplierId: this.supplier.id, ...(observe ? { observe } : {}) }, usePage);
          if (!cookie || /[\r\n]/.test(cookie) || cookie.length > 64_000) {
            throw new SupplierAdapterError(this.supplier.id, "login_failed", "Emerson authenticated session was not available", "renewed_session_unverified");
          }
          if (this.#session.version === version) this.#session.reset(cookie);
          this.#renewalFailure = undefined;
        } catch (error) {
          this.#rememberRenewalFailure(error);
          if (error instanceof SupplierLoginPageRefusal) throw error;
          throw new SupplierAdapterError(this.supplier.id, this.#renewalFailure!.kind,
            "Emerson saved-account renewal could not be completed", this.#renewalFailure!.authIssue);
        }
      })();
    }
    try { await this.#refreshPending; }
    finally { this.#refreshPending = undefined; }
  }

  // A refusal observed on any job applies to this account. A second SKU,
  // cart test or account inspection cannot cause another request in the hold.
  // The database separately stops unattended work until staff reverify access.
  #rememberRefusal(reason?: string) {
    const mfa = reason === "two_factor_required" || reason === "mfa_required";
    if (!mfa && reason !== "challenge_required" && reason !== "verification_required") return;
    if (this.#renewalFailure && this.#renewalFailure.retryAt > this.#now()
        && ["challenge_required","mfa_required"].includes(this.#renewalFailure.authIssue)) return;
    this.#rememberRenewalFailure(new SupplierAdapterError(this.supplier.id, mfa ? "two_factor_required" : "verification_required",
      "Emerson verification required", mfa ? "mfa_required" : "challenge_required"));
  }

  #heldLoginPage(observe?: ObserveSignIn) {
    const stop = this.#renewalFailure;
    if (!stop?.pageStatus || (!this.#needsReview && stop.retryAt <= this.#now())) return;
    const time = new Date(stop.observedAt).toISOString();
    observe?.({ notice: stop.pageStatus === 403 ? "access_denied" : "too_many_attempts",
      observedAt: time, expiresAt: time, open: false });
    return stop.pageStatus;
  }

  #respectRefusal() {
    const stop = this.#renewalFailure;
    if (stop && (this.#needsReview || (stop.retryAt > this.#now() && ["challenge_required","mfa_required"].includes(stop.authIssue)))) {
      throw new SupplierAdapterError(this.supplier.id, stop.kind, "Emerson verification required", stop.authIssue);
    }
  }

  #rememberRenewalFailure(error: unknown) {
    this.#shop?.discard();
    const kind = error instanceof SupplierAdapterError && ["login_failed", "verification_required", "two_factor_required"].includes(error.kind)
      ? error.kind : "login_failed";
    const observedAt = this.#now();
    this.#renewalFailure = { kind, authIssue: authenticationIssue(error, "login_confirmation_missing"),
      observedAt, retryAt: observedAt + 5 * 60_000,
      pageStatus: error instanceof SupplierLoginPageRefusal ? error.status : undefined };
    if (this.#signedInCatalog && (kind === "verification_required" || kind === "two_factor_required"
        || this.#renewalFailure.authIssue === "credentials_rejected")) this.#needsReview = true;
  }

  #check(status: SupplierConnectionCheck["status"], message: string, authIssue?: SupplierAuthIssue): SupplierConnectionCheck {
    return { supplierId: this.supplier.id, supplierName: this.supplier.name, status, message,
      ...(isSupplierAuthIssue(authIssue) ? { authIssue } : {}) };
  }
}

function authenticationIssue(error: unknown, fallback: SupplierAuthIssue): SupplierAuthIssue {
  if (error instanceof SupplierAdapterError) {
    if (error.kind === "two_factor_required") return "mfa_required";
    if (isSupplierAuthIssue(error.authIssue)) return error.authIssue;
    if (error.kind === "verification_required") return "challenge_required";
  }
  return fallback;
}

function freshSessionError(supplierId: string, error: unknown): SupplierAdapterError {
  const kind = error instanceof SupplierAdapterError ? error.kind : "login_failed";
  const issue = error instanceof EmersonSessionExpiredError || (error instanceof SupplierAdapterError && error.authIssue === "existing_session_unverified")
    ? "renewed_session_unverified" : authenticationIssue(error, "renewed_session_unverified");
  return new SupplierAdapterError(supplierId, kind, "Emerson renewed account session could not be verified", issue);
}

async function launchEmersonBrowser(supplierId: string, launchBrowser: typeof launchSupplierBrowser) {
  try { return await launchBrowser(); }
  catch { throw new SupplierAdapterError(supplierId, "login_failed", "Emerson account browser could not start", "browser_launch_failed"); }
}

type EmersonLoginOperation = "readiness" | "fill_email" | "fill_password" | "press_sign_in";
type EmersonLoginFailureCategory = "pointer_intercepted" | "timeout" | "element_detached" | "element_not_editable" | "page_closed" | "other";
type EmersonLoginControls = { email: import("playwright").Locator; password: import("playwright").Locator; signIn: import("playwright").Locator };

export const EMERSON_AUTH_PROGRESS_STAGES = ["start", "browser_launch", "browser_context", "page_navigation", "consent_dialog", "form_readiness",
  "fill_email", "fill_password", "submit_readiness", "press_sign_in", "account_observation", "account_confirmation",
  "session_readback", "catalog_readback", "failure_diagnostics", "browser_close", "complete", "failed"] as const;
function emersonAuthProgress(flow: "authentication" | "session_probe" | "saved_login") {
  const started = performance.now();
  let last: string | undefined;
  return (stage: typeof EMERSON_AUTH_PROGRESS_STAGES[number]) => {
    if (stage === last) return;
    last = stage;
    console.info("[supplier-auth-progress]", JSON.stringify({ flow, stage, elapsedMs: Math.max(0, Math.round(performance.now() - started)) }));
  };
}

function emersonLoginFailureCategory(error: unknown): EmersonLoginFailureCategory {
  if (error instanceof AggregateError && error.errors.length && error.errors.every(cause => emersonLoginFailureCategory(cause) === "timeout")) return "timeout";
  if (!(error instanceof Error)) return "other";
  // Categorize without emitting provider text. An intercepted click often arrives as a TimeoutError.
  if (/intercepts? (?:pointer )?events|intercepted.*(?:pointer|click)|another element.*(?:obscur|cover)/i.test(error.message)) return "pointer_intercepted";
  if (/not attached|detached from (?:the )?dom|element.*not connected/i.test(error.message)) return "element_detached";
  if (/not editable|read.?only|element is not enabled|element is disabled/i.test(error.message)) return "element_not_editable";
  if (/target.*closed|page.*closed|browser.*closed|context.*closed/i.test(error.message)) return "page_closed";
  return error.name === "TimeoutError" ? "timeout" : "other";
}

export async function signInEmersonWithCredentials(input: EmersonLoginInput, launchBrowser: typeof launchSupplierBrowser = launchSupplierBrowser): Promise<string> {
  return withEmersonLogin(input, launchBrowser, async header => header);
}

async function withEmersonLogin<T>(input: EmersonLoginInput,
  launchBrowser: typeof launchSupplierBrowser, useVerifiedPage: (header: string, page: import("playwright").Page) => Promise<T>,
  shop?: EmersonVerifiedShop): Promise<T> {
  const progress = emersonAuthProgress("saved_login");
  progress("start");
  progress("browser_launch");
  const browser = await launchEmersonBrowser(input.supplierId, launchBrowser).catch(error => { progress("failed"); throw error; });
  let completed = false;
  let retained = false;
  try {
    const { header, page } = await authenticateEmersonPage(input, browser, progress);
    const result = await useVerifiedPage(header, page);
    // The initiating operation may have been a cart. Only a successful
    // authenticated shop read can mark its page eligible for retention.
    retained = await shop?.offer(browser,page) ?? false;
    completed = true;
    return result;
  } finally {
    if (!retained) {
      progress("browser_close");
      await browser.close().catch(() => undefined);
    }
    progress(completed ? "complete" : "failed");
  }
}

async function holdVerificationFailure(page: import("playwright").Page, error: unknown, observe: ObserveSignIn, notice?: SessionNotice) {
  if (!(error instanceof SupplierAdapterError) || (error.kind !== "verification_required" && error.kind !== "two_factor_required")) return;
  await observeHeldSignIn(page, observe, notice ?? (error.kind === "two_factor_required" ? "code_requested" : "verification_unspecified")).catch(() => undefined);
}

async function authenticateEmersonPage(input: EmersonLoginInput,
  browser: import("playwright").Browser, progress: ReturnType<typeof emersonAuthProgress>,
  ownedPage?: import("playwright").Page, gate?: PrivateSignIn) {
  let phase: SupplierAuthIssue = "browser_context_failed";
  let operation: EmersonLoginOperation = "readiness";
  let failureCategory: EmersonLoginFailureCategory = "other";
  let visibleNotice: SessionNotice | undefined;
  let verificationObserved = false;
  let controls: EmersonLoginControls | undefined;
  let page: import("playwright").Page | undefined;
  try {
    progress("browser_context");
    const context = ownedPage?.context() ?? await browser.newContext({ serviceWorkers: "block" });
    const accountPage = ownedPage ?? await context.newPage();
    page = accountPage;
    let submitted = false;
    const assertAccountUrl = () => {
      assertSafeEmersonUrl(accountPage.url(), input.supplierId);
      if (!ownedPage) return;
      const url = new URL(accountPage.url());
      if (context.pages().length !== 1 || url.origin !== new URL(EMERSON_SIGN_IN).origin ||
          (!submitted && !/^\/login\/?$/.test(url.pathname))) {
        throw new SupplierAdapterError(input.supplierId, "verification_required", "Orders sign-in page changed", "challenge_required");
      }
    };
    const challenge = async () => gate && await gate.denied()
      ? "verification_required" as const : activeEmersonChallenge(accountPage);
    let replyIssue: SupplierAuthIssue | undefined;
    try {
      // These controls were observed on the supplier's actual current sign-in page.
      phase = "supplier_page_unavailable";
      progress("page_navigation");
      // Emerson publishes the apex host as its account sign-in origin.
      const response = await accountPage.goto(EMERSON_SIGN_IN, { waitUntil: "domcontentloaded", timeout: 60_000 });
      if (ownedPage && !response) throw new SupplierAdapterError(input.supplierId, "login_failed", "Sign-in document unavailable", "supplier_page_unavailable");
      if (response) {
        const status = response.status();
        console.info("[supplier-sign-in] Login document status", status);
        if (status === 403) visibleNotice = "access_denied";
        if (status === 429) visibleNotice = "too_many_attempts";
        if (status === 403 || status === 429) throw new SupplierLoginPageRefusal(input.supplierId, status);
        if (await response.headerValue?.("cf-mitigated") === "challenge") {
          visibleNotice = "access_denied";
          throw new SupplierAdapterError(input.supplierId,"verification_required","Verification before the sign-in form","challenge_required");
        }
        if (status === 401) throw new SupplierAdapterError(input.supplierId, "verification_required", "Supplier declined the sign-in page", "challenge_required");
        if (!response.ok()) throw new SupplierAdapterError(input.supplierId, "login_failed", "Supplier login page unavailable", "supplier_page_unavailable");
      }
      assertAccountUrl();
      const initialChallenge = await challenge();
      if (initialChallenge) throw new SupplierAdapterError(input.supplierId, initialChallenge, "Emerson account verification is required");
      phase = "login_form_unavailable";
      progress("form_readiness");
      let [email, password] = await Promise.all([
        visibleEmersonLoginField(accountPage, /^Email\s*\*?$/i, "#email"),
        visibleEmersonLoginField(accountPage, /^Password\s*\*?$/i, "#password"),
      ]);
      const signIn = accountPage.getByRole("button", { name: /^Sign\s*in$/i });
      controls = { email, password, signIn };
      await signIn.waitFor({ state: "visible", timeout: 10_000 });
      assertAccountUrl();
      const formChallenge = await challenge();
      if (formChallenge) throw new SupplierAdapterError(input.supplierId, formChallenge, "Emerson account verification is required");
      progress("consent_dialog");
      let cookieChoiceMade = await resolveEmersonCookieDialog(accountPage, input.supplierId);
      const preparationDeadline = Date.now() + 90_000;
      const preparationTimeout = (limit: number) => {
        const remaining = preparationDeadline - Date.now();
        if (remaining <= 0) throw new SupplierAdapterError(input.supplierId, "login_failed", "Emerson sign-in form did not stabilize", "login_form_unavailable");
        return Math.min(limit, remaining);
      };
      const resolveLateCookie = async () => {
        const dismissed = await resolveEmersonCookieDialog(accountPage, input.supplierId, !cookieChoiceMade, preparationTimeout(10_000));
        cookieChoiceMade ||= dismissed;
        return dismissed;
      };
      const reacquireEditableFields = async () => {
        let blockedDialogInspected = false;
        for (let observation = 0; observation < 180 && Date.now() < preparationDeadline; observation += 1) {
          assertAccountUrl();
          [email, password] = await Promise.all([
            visibleEmersonLoginField(accountPage, /^Email\s*\*?$/i, "#email", preparationTimeout(10_000)),
            visibleEmersonLoginField(accountPage, /^Password\s*\*?$/i, "#password", preparationTimeout(10_000)),
          ]);
          controls = { email, password, signIn };
          const editable = await Promise.all([email.isEditable({ timeout: preparationTimeout(1_000) }).catch(() => null), password.isEditable({ timeout: preparationTimeout(1_000) }).catch(() => null)]);
          const pendingChallenge = await challenge();
          if (pendingChallenge) throw new SupplierAdapterError(input.supplierId, pendingChallenge, "Emerson account verification is required");
          assertAccountUrl();
          if (editable.every(value => value === true)) return;
          if (!blockedDialogInspected && editable.some(value => value === false)) {
            blockedDialogInspected = true;
            if (await resolveLateCookie()) continue;
          }
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        throw new SupplierAdapterError(input.supplierId, "login_failed", "Emerson sign-in fields are not editable", "login_form_unavailable");
      };
      const readValues = async () => {
        let values: Array<string | null> = [null, null];
        for (let observation = 0; observation < 180 && Date.now() < preparationDeadline; observation += 1) {
          assertAccountUrl();
          values = await Promise.all([email.inputValue({ timeout: preparationTimeout(1_000) }).catch(() => null), password.inputValue({ timeout: preparationTimeout(1_000) }).catch(() => null)]);
          if (values.every(value => value !== null)) return values;
          await new Promise(resolve => setTimeout(resolve, 250));
        }
        return values; // Unknown is never treated as a proven empty/reset field.
      };
      let recoveryUsed = false, credentialsReady = false, refillEmail = true;
      for (let preparation = 0; preparation < 2; preparation += 1) {
        await reacquireEditableFields();
        if (await resolveLateCookie()) await reacquireEditableFields();
        if (refillEmail) {
          const timeout = preparationTimeout(35_000);
          operation = "fill_email"; progress("fill_email");
          await email.fill(input.username, { timeout });
        }
        await reacquireEditableFields(); // Hydration can replace an ID-based field with its semantic equivalent.
        if (await resolveLateCookie()) await reacquireEditableFields();
        let values = await readValues();
        if (values[0] === input.username && (values[1] === "" || values[1] === input.password)) {
          const timeout = preparationTimeout(35_000);
          operation = "fill_password"; progress("fill_password");
          await password.fill(input.password, { timeout });
          await reacquireEditableFields();
          values = await readValues();
          if (values[0] === input.username && values[1] === input.password) {
            await new Promise(resolve => setTimeout(resolve, 250));
            await reacquireEditableFields();
            values = await readValues();
            if (values[0] === input.username && values[1] === input.password) { credentialsReady = true; break; }
          }
        }
        // Recover once only from a successfully observed empty field, never a timeout or different nonempty value.
        const reset = values.some(value => value === "") && values.every((value, index) => value === "" || value === [input.username, input.password][index]);
        if (recoveryUsed || !reset) break;
        assertAccountUrl();
        const recoveryChallenge = await challenge();
        if (recoveryChallenge) throw new SupplierAdapterError(input.supplierId, recoveryChallenge, "Emerson account verification is required");
        await resolveLateCookie();
        recoveryUsed = true; refillEmail = values[0] === "";
      }
      if (!credentialsReady) throw new SupplierAdapterError(input.supplierId, "login_failed", "Emerson sign-in fields did not retain the supplied account", "login_form_unavailable");
      assertAccountUrl();
      operation = "press_sign_in";
      progress("submit_readiness");
      // React validation may briefly disable the button after either fill, especially on the small worker.
      // Observe positive readiness only; no submission retry or forced activation.
      const readinessDeadline = Date.now() + 15_000;
      let submissionReady = false;
      for (let observation = 0; observation < 60 && Date.now() < readinessDeadline; observation += 1) {
        assertAccountUrl();
        const pendingChallenge = await challenge();
        if (pendingChallenge) throw new SupplierAdapterError(input.supplierId, pendingChallenge, "Emerson account verification is required");
        if (await signIn.isVisible().catch(() => false) && await signIn.isEnabled({ timeout: 1_000 }).catch(() => false)) {
          submissionReady = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!submissionReady) {
        throw new SupplierAdapterError(input.supplierId, "login_failed", "Emerson sign-in button is not ready", "login_form_unavailable");
      }
      // Normal keyboard activation focuses this observed button. Submit once; never retry a prior pointer action.
      await reacquireEditableFields();
      if (await resolveLateCookie()) await reacquireEditableFields();
      const finalValues = await readValues();
      if (finalValues[0] !== input.username || finalValues[1] !== input.password) {
        throw new SupplierAdapterError(input.supplierId, "login_failed", "Emerson sign-in fields changed before submission", "login_form_unavailable");
      }
      assertAccountUrl();
      const submissionChallenge = await challenge();
      if (submissionChallenge) throw new SupplierAdapterError(input.supplierId, submissionChallenge, "Emerson account verification is required");
      assertAccountUrl();
      progress("press_sign_in");
      const formBeforeSubmit = await accountPage.locator("body").innerText({ timeout: 2_000 }).catch(() => undefined);
      const beforeLines = new Set(formBeforeSubmit?.split(/\r?\n/).map(line => line.trim()));
      const initialAlerts = new Set(await readEmersonFormAlerts(accountPage));
      let sawChangedForm = false;
      let unresolvedAlert = false;
      let onLoginDocument = true;
      const signInTraffic = { supplierWrites: 0, responses: 0, httpErrors: 0, networkFailures: 0 };
      const replyChecks: Promise<void>[] = [];
      const isSupplierWrite = (request: import("playwright").Request) => onLoginDocument && request.method() === "POST"
        && ["emersonecologics.com", "www.emersonecologics.com"].includes(new URL(request.url()).hostname);
      accountPage.on("request", request => { if (isSupplierWrite(request)) signInTraffic.supplierWrites++; });
      accountPage.on("response", response => {
        if (!isSupplierWrite(response.request())) return;
        signInTraffic.responses++;
        if (response.status() >= 400) signInTraffic.httpErrors++;
        // Observe only error fields in ordinary replies to this one form submission.
        // Never log request bodies, response contents, session identifiers or provider URLs.
        const check = observeEmersonLoginReply(response).then(issue => {
          if (issue && (!replyIssue || replyIssue === "mfa_required")) replyIssue = issue;
        });
        replyChecks.push(check.catch(() => undefined));
      });
      accountPage.on("requestfailed", request => { if (isSupplierWrite(request)) signInTraffic.networkFailures++; });
      const assertNoRefusal = () => {
        if (!replyIssue) return;
        const kind = replyIssue === "mfa_required" ? "two_factor_required" : replyIssue === "challenge_required" ? "verification_required" : "login_failed";
        throw new SupplierAdapterError(input.supplierId, kind, "Supplier response stopped the saved login", replyIssue);
      };
      // A single normal activation after the privacy dialog and field state have settled.
      assertAccountUrl();
      const finalChallenge = await challenge();
      if (finalChallenge) throw new SupplierAdapterError(input.supplierId, finalChallenge, "Emerson account verification is required");
      gate?.allowSubmit((email, password) => email === input.username && password === input.password);
      await signIn.click({ timeout: 15_000, noWaitAfter: true });
      submitted = true;
      phase = "login_confirmation_missing";
      progress("account_confirmation");
      const verifyAccount = createEmersonAccountVerifier(accountPage, input.supplierId);
      let accountVerified = false;
      // Bounded observation only. Never retry the credential submission.
      const observationDeadline = Date.now() + 35_000;
      for (let observation = 0; observation < 140 && Date.now() < observationDeadline; observation += 1) {
        assertAccountUrl();
        const activeChallenge = await challenge();
        if (activeChallenge) {
          const visibleText = await accountPage.locator("body").innerText({ timeout: 2_000 }).catch(() => "");
          visibleNotice = classifySignInNotice(visibleText) ?? visibleNotice;
          throw new SupplierAdapterError(input.supplierId, activeChallenge, "Emerson account verification is required",
            activeChallenge === "two_factor_required" ? "mfa_required" : "challenge_required");
        }
        assertNoRefusal();
        const accountVisible = await verifyAccount();
        if (accountVisible) { accountVerified = true; break; }
        const text = await accountPage.locator("body").innerText({ timeout: 2_000 }).catch(() => "");
        const newLines = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !beforeLines.has(line));
        const newAlerts = (await readEmersonFormAlerts(accountPage)).filter(alert => !initialAlerts.has(alert));
        sawChangedForm ||= newLines.length > 0;
        const newFeedback = [...newAlerts, ...(formBeforeSubmit === undefined ? [] : newLines)].join(" ");
        const notice = emersonSubmittedFormNotice(newFeedback);
        if (notice) visibleNotice = classifySignInNotice(newFeedback);
        unresolvedAlert = newAlerts.length > 0;
        if (notice) {
          const reason = notice;
          console.info("[supplier-sign-in] Visible form feedback", reason);
          const issue = reason === "credentials_rejected" ? "credentials_rejected"
            : reason === "field_validation" ? "login_form_unavailable"
            : reason === "two_factor_required" ? "mfa_required"
            : reason === "verification_required" || reason === "account_locked" ? "challenge_required" : "login_confirmation_missing";
          const kind = issue === "challenge_required" ? "verification_required" : issue === "mfa_required" ? "two_factor_required" : "login_failed";
          throw new SupplierAdapterError(input.supplierId, kind, "Emerson displayed a sign-in notice", issue);
        }
        if (emersonLoginPageErrorCategory(text) === "credentials_rejected") {
          throw new SupplierAdapterError(input.supplierId, "login_failed", "Emerson rejected the saved account", "credentials_rejected");
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      assertAccountUrl();
      const activeChallenge = await challenge();
      if (activeChallenge) throw new SupplierAdapterError(input.supplierId, activeChallenge, "Emerson account verification is required");
      await emersonInspectionDeadline(Promise.all(replyChecks), 2_000).catch(() => undefined);
      assertNoRefusal();
      if (!accountVerified && unresolvedAlert && requiresSignIn("", accountPage.url())) {
        console.info("[supplier-sign-in] Visible form feedback", "unrecognized_alert");
        throw new SupplierAdapterError(input.supplierId, "login_failed", "Emerson sign-in notice needs review", "login_confirmation_missing");
      }
      if (!accountVerified && requiresSignIn("", accountPage.url()) && signInTraffic.responses > 0 &&
        !signInTraffic.httpErrors && !signInTraffic.networkFailures) {
        // The login document can stay open after a response. Check the normal storefront in the
        // same session, without resubmitting credentials. A public catalog never proves login.
        onLoginDocument = false;
        console.info("[supplier-sign-in] Login form before storefront check", {
          visibleFormChanged: sawChangedForm, formReadable: formBeforeSubmit !== undefined,
          submitResponses: signInTraffic.responses, httpErrors: signInTraffic.httpErrors,
        });
        progress("account_observation");
        const destination = new URL("/shop", accountPage.url()).href;
        // Unload the heavy login document before loading the catalog. A second renderer can
        // exhaust the worker's 512 MB, and a new tab also drops tab-scoped login state.
        controls = undefined;
        await accountPage.goto("about:blank", { waitUntil: "load", timeout: 10_000 });
        const catalog = accountPage;
        const result = await catalog.goto(destination, { waitUntil: "domcontentloaded", timeout: 45_000 });
        assertSafeEmersonUrl(catalog.url(), input.supplierId);
        if (result && [401, 403, 429].includes(result.status())) throw new SupplierAdapterError(input.supplierId, "verification_required", "Supplier declined account readback", "challenge_required");
        if (result && !result.ok()) throw new SupplierAdapterError(input.supplierId, "login_failed", "Supplier catalog unavailable", "supplier_page_unavailable");
        const verifyCatalog = createEmersonAccountVerifier(catalog, input.supplierId);
        const stopAt = Date.now() + 15_000;
        do {
          assertNoRefusal();
          if (await verifyCatalog()) { accountVerified = true; break; }
          // The storefront's initial Sign in link is provisional here too.
          // Keep observing this page within the existing post-submit deadline.
          if (requiresSignIn("", catalog.url()) || await catalog.locator('input[type="password"]').first().isVisible()) break;
          await new Promise(resolve => setTimeout(resolve, 250));
        } while (Date.now() < stopAt);
        console.info("[supplier-sign-in] Storefront account confirmed", accountVerified);
      }
      assertNoRefusal();
      if (!accountVerified || !(await verifyAccount())) {
        console.info("[supplier-sign-in] Unconfirmed form submission", signInTraffic);
        throw new SupplierAdapterError(input.supplierId, "login_failed", "Emerson did not verify the saved account", "login_confirmation_missing");
      }
    } catch (error) {
      if (!(error instanceof SupplierAdapterError) || error.kind !== "two_factor_required" || !submitted || !input.observe) throw error;
      verificationObserved = true;
      const verifyAccount = createEmersonAccountVerifier(accountPage, input.supplierId);
      // A supplier-confirmed sign-in may finish while this exact page is held. Never resubmit the form.
      const verified = await observeHeldSignIn(accountPage, input.observe, visibleNotice ?? "code_requested", 120_000, 4_000, async () => {
        if (replyIssue && replyIssue !== "mfa_required") throw error;
        try { return await verifyAccount(); }
        catch (pending) {
          if (pending instanceof SupplierAdapterError && pending.kind === "two_factor_required") return false;
          throw pending;
        }
      }).catch(() => false);
      if (!verified || (replyIssue && replyIssue !== "mfa_required")) throw error;
    }
    phase = "renewed_session_unverified";
    progress("session_readback");
    assertAccountUrl();
    const cookies = await context.cookies(["https://emersonecologics.com/", "https://www.emersonecologics.com/"]);
    const header = cookies.filter((cookie) => ["emersonecologics.com", "www.emersonecologics.com"].includes(cookie.domain.replace(/^\./, "").toLowerCase()))
      .map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
    if (!header) throw new SupplierAdapterError(input.supplierId, "login_failed", "Emerson did not provide an authenticated session", "renewed_session_unverified");
    return { header, page: accountPage };
  } catch (error) {
    progress("failure_diagnostics");
    if (!(error instanceof SupplierAdapterError)) failureCategory = emersonLoginFailureCategory(error);
    const errorKind = error instanceof SupplierAdapterError ? error.kind : "login_failed";
    const facts = await emersonInspectionDeadline(readEmersonLoginFailure(page, phase, errorKind, operation, failureCategory, controls, input), 3_000)
      .catch(() => ({ phase, errorKind, operation, failureCategory, inspection: "unavailable" }));
    console.warn("[supplier-auth] Emerson sign-in failed", facts);
    if (page && input.observe && !verificationObserved) await holdVerificationFailure(page, error, input.observe, visibleNotice);
    if (error instanceof SupplierAdapterError) throw error;
    const activeChallenge = page ? await activeEmersonChallenge(page).catch(() => null) : null;
    throw new SupplierAdapterError(input.supplierId, activeChallenge ?? "login_failed", "Emerson saved account sign-in could not be completed",
      activeChallenge === "two_factor_required" ? "mfa_required" : activeChallenge ? "challenge_required" : phase);
  }
}

type EmersonDialogCategory = "none" | "login_form" | "cookie_privacy" | "legal_terms" | "two_factor_required" | "verification_required" | "unknown" | "unavailable";
type EmersonCookieButtonClass = "none" | "reject" | "reject_all" | "reject_optional" | "necessary_only" | "accept_necessary";
const EMERSON_COOKIE_CHOICES: Array<{ buttonClass: EmersonCookieButtonClass; name: string }> = [
  { buttonClass: "reject", name: "Reject" },
  { buttonClass: "reject_all", name: "Reject all" }, { buttonClass: "reject_optional", name: "Reject optional cookies" },
  { buttonClass: "necessary_only", name: "Use necessary cookies only" }, { buttonClass: "accept_necessary", name: "Accept necessary cookies" },
];
const EMERSON_DIALOG_PATTERNS: Array<{ category: EmersonDialogCategory; pattern: string }> = [
  { category: "two_factor_required", pattern: "\\b(two.factor|2fa|mfa|verification code|authenticator code|one.time (?:code|passcode))\\b" },
  { category: "verification_required", pattern: "complete (?:the )?captcha|captcha (?:challenge|required)|verify (?:that )?you are human|i.m not a robot|unusual traffic" },
  { category: "legal_terms", pattern: "\\b(?:i\\s+(?:agree|accept)|(?:must|required to)\\s+(?:agree|accept)|accept\\s+(?:the\\s+|our\\s+)?(?:terms|agreement)|agree to\\s+(?:the\\s+|our\\s+)?(?:terms|conditions)|(?:user|license|reseller|purchase) agreement)\\b" },
  { category: "cookie_privacy", pattern: "\\bcookies?\\b|\\bprivacy (?:choices|preferences|settings|consent)\\b" },
];
export function emersonLoginDialogCategory(text: string): EmersonDialogCategory {
  return EMERSON_DIALOG_PATTERNS.find(rule => new RegExp(rule.pattern, "i").test(text))?.category ?? "unknown";
}
async function emersonInspectionDeadline<T>(read: Promise<T>, timeout: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([read, new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error("Emerson inspection deadline"), { name: "TimeoutError" })), timeout);
  })]); } finally { clearTimeout(timer); }
}
async function inspectEmersonLoginDialog(page: import("playwright").Page, timeout = 10_000): Promise<{
  category: EmersonDialogCategory; buttonClass: EmersonCookieButtonClass; visibleDialog: boolean;
  dialog?: import("playwright").Locator; button?: import("playwright").Locator;
}> {
  // Standard locator reads use Playwright's utility world; no unbounded main-world evaluate callback.
  const deadline = Date.now() + timeout;
  return emersonInspectionDeadline((async () => {
    const separate: import("playwright").Locator[] = [];
    let loginForm = false;
    for (const dialog of await page.locator('[role="dialog"], dialog').all()) {
      if (!(await dialog.isVisible())) continue;
      const fields = await Promise.all([dialog.locator("#email").count(), dialog.locator("#password").count()]);
      if (fields.every(count => count > 0)) loginForm = true;
      else separate.push(dialog);
    }
    if (!separate.length) return { category: loginForm ? "login_form" as const : "none" as const, buttonClass: "none" as const, visibleDialog: loginForm };
    if (separate.length !== 1) return { category: "unknown" as const, buttonClass: "none" as const, visibleDialog: true };
    const dialog = separate[0];
    const category = emersonLoginDialogCategory(await dialog.innerText({ timeout: Math.max(1, deadline - Date.now()) }));
    if (category === "cookie_privacy") for (const choice of EMERSON_COOKIE_CHOICES) {
      const button = dialog.getByRole("button", { name: new RegExp(`^${choice.name}$`, "i") });
      if (await button.count() === 1 && await button.isVisible()) return { category, buttonClass: choice.buttonClass, visibleDialog: true, dialog, button };
    }
    return { category, buttonClass: "none" as const, visibleDialog: true };
  })(), timeout);
}
async function resolveEmersonCookieDialog(page: import("playwright").Page, supplierId: string, allowChoice = true, timeout = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeout;
  const remainingTimeout = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new SupplierAdapterError(supplierId, "login_failed", "Emerson privacy choice did not complete", "login_form_unavailable");
    return remaining;
  };
  const state = await inspectEmersonLoginDialog(page, remainingTimeout());
  if (state.category === "none" || state.category === "login_form") return false;
  // Only fixed categories are logged. Dialog text and accessible names never leave the browser.
  console.info("[supplier-auth-dialog]", JSON.stringify({ category: state.category, buttonClass: state.buttonClass }));
  if (state.category === "two_factor_required" || state.category === "verification_required") {
    throw new SupplierAdapterError(supplierId, state.category, "Emerson account verification is required",
      state.category === "two_factor_required" ? "mfa_required" : "challenge_required");
  }
  if (state.category !== "cookie_privacy" || !state.button || !state.dialog || !allowChoice) {
    throw new SupplierAdapterError(supplierId, "login_failed", "Emerson has an unresolved separate dialog", "login_form_unavailable");
  }
  assertSafeEmersonUrl(page.url(), supplierId);
  const challenge = await activeEmersonChallenge(page);
  if (challenge) throw new SupplierAdapterError(supplierId, challenge, "Emerson account verification is required");
  await state.button.click({ timeout: remainingTimeout(), noWaitAfter: true });
  await state.dialog.waitFor({ state: "hidden", timeout: remainingTimeout() });
  assertSafeEmersonUrl(page.url(), supplierId);
  return true;
}

async function visibleEmersonLoginField(page: import("playwright").Page, label: RegExp, legacyId: string, timeout = 10_000) {
  const semantic = page.getByLabel(label), legacy = page.locator(legacyId);
  await Promise.any([semantic.waitFor({ state: "visible", timeout }), legacy.waitFor({ state: "visible", timeout })]);
  if (await legacy.count() === 1 && await legacy.isVisible().catch(() => false)) return legacy;
  if (await semantic.count() === 1 && await semantic.isVisible().catch(() => false)) return semantic;
  throw new SupplierAdapterError("emerson-ecologics", "login_failed", "Emerson observed sign-in field is not visible", "login_form_unavailable");
}

/** Failure-only structure diagnostics. Never log page text, field values, URLs, account IDs or provider errors. */
async function readEmersonLoginFailure(page: import("playwright").Page | undefined, phase: SupplierAuthIssue, errorKind: SupplierAdapterError["kind"],
  operation: EmersonLoginOperation, failureCategory: EmersonLoginFailureCategory, controls?: EmersonLoginControls,
  expected?: { username: string; password: string }) {
  const present = async (locator: () => import("playwright").Locator) => {
    try { return Boolean(page) && await locator().count() > 0; } catch { return false; }
  };
  const visible = async (locator: () => import("playwright").Locator) => {
    try { return Boolean(page) && await locator().isVisible(); } catch { return false; }
  };
  const enabled = async (control?: import("playwright").Locator) => control ? control.isEnabled({ timeout: 1_000 }).catch(() => null) : false;
  const editable = async (control?: import("playwright").Locator) => control ? control.isEditable({ timeout: 1_000 }).catch(() => null) : false;
  let pageKind = "unavailable";
  try {
    const path = new URL(page!.url()).pathname;
    pageKind = /^\/(?:emerson\/)?login\/?$/i.test(path) ? "login" : /^\/shop\/?$/i.test(path) ? "shop"
      : /^\/products\/detail\//i.test(path) ? "product" : /^\/emerson\/?$/i.test(path) ? "emerson_entry" : "other";
  } catch { /* No untrusted URL is logged. */ }
  const pageText = page ? await page.locator("body").innerText({ timeout: 2_000 }).catch(() => null) : null;
  const inputMatches = async (field: import("playwright").Locator | undefined, value: string | undefined) => field && value !== undefined
    ? field.inputValue({ timeout: 1_000 }).then(actual => actual === value).catch(() => null) : null;
  const [emailMatchesExpected, passwordMatchesExpected, dialogState] = await Promise.all([
    inputMatches(controls?.email, expected?.username), inputMatches(controls?.password, expected?.password),
    page ? inspectEmersonLoginDialog(page).catch(() => ({ category: "unavailable" as const, buttonClass: "none" as const, visibleDialog: null })) : null,
  ]);
  const bodyLength = pageText?.length ?? null;
  return { phase, errorKind, operation, failureCategory, pageKind, bodyLength,
    emailMatchesExpected, passwordMatchesExpected, emailNativeValidity: null, passwordNativeValidity: null, signInState: null, visibleDialog: dialogState?.visibleDialog ?? null,
    dialogCategory: dialogState?.category ?? "unavailable", dialogButtonClass: dialogState?.buttonClass ?? "none",
    pageErrorCategory: pageText === null ? "unavailable" : emersonLoginPageErrorCategory(pageText),
    bodyPresent: await present(() => page!.locator("body")),
    emailLabelPresent: await present(() => page!.getByLabel(/^Email\s*\*?$/i)),
    passwordLabelPresent: await present(() => page!.getByLabel(/^Password\s*\*?$/i)),
    legacyEmailPresent: await present(() => page!.locator("#email")),
    legacyPasswordPresent: await present(() => page!.locator("#password")),
    signInButtonPresent: await present(() => page!.getByRole("button", { name: /^Sign\s*in$/i })),
    emailFieldVisible: await visible(() => page!.getByLabel(/^Email\s*\*?$/i)) || await visible(() => page!.locator("#email")),
    passwordFieldVisible: await visible(() => page!.getByLabel(/^Password\s*\*?$/i)) || await visible(() => page!.locator("#password")),
    signInButtonVisible: await visible(() => page!.getByRole("button", { name: /^Sign\s*in$/i })),
    emailEnabled: await enabled(controls?.email), emailEditable: await editable(controls?.email),
    passwordEnabled: await enabled(controls?.password), passwordEditable: await editable(controls?.password),
    signInEnabled: await enabled(controls?.signIn),
  };
}

async function observeEmersonLoginReply(response: import("playwright").Response): Promise<SupplierAuthIssue | undefined> {
  const path = new URL(response.url()).pathname.toLowerCase();
  const kind = /(?:sign[_-]?in|login|authenticat|session)/.test(path) ? "account"
    : path.includes("graphql") ? "application" : "other";
  const headers = response.headers();
  const mimeType = (headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
  const json = mimeType === "application/json" || mimeType.endsWith("+json");
  console.info("[supplier-sign-in] Form reply", { kind, status: response.status(), json });
  if ((kind === "account" || kind === "application") && [403, 429].includes(response.status())) return "challenge_required";
  if (!json || kind === "other" || Number(headers["content-length"]) > 65_536) return;
  const body: unknown = await response.json();
  if (!isRecord(body)) return;
  // Inspect only explicit errors, never interpret arbitrary success data as a rejection.
  const messages: string[] = [];
  const addErrors = (value: unknown) => {
    for (const error of (Array.isArray(value) ? value : [value]).slice(0, 8)) {
      if (typeof error === "string") messages.push(error);
      else if (isRecord(error)) for (const field of ["message", "code", "reason"]) {
        if (typeof error[field] === "string") messages.push(error[field] as string);
      }
    }
  };
  addErrors(body.errors);
  addErrors(body.error);
  if (kind === "account") {
    // Some account providers return HTTP 200 and communicate the outcome in these fields.
    if (body.mfaRequired === true || body.mfa_required === true || body.two_factor_required === true) return "mfa_required";
    if (body.captcha_required === true || body.verification_required === true) return "challenge_required";
    const denied = body.success === false || body.ok === false || body.authenticated === false || body.status === "error";
    for (const field of ["message", "reason", "error_description", "errorMessage"]) {
      if (typeof body[field] === "string" && (denied || emersonLoginPageErrorCategory(body[field]) !== "none")) addErrors(body[field]);
    }
    console.info("[supplier-sign-in] Account reply outcome", denied ? "declined" :
      body.success === true || body.authenticated === true ? "accepted" : "unspecified");
    if (denied && !messages.length) return "login_confirmation_missing";
  }
  if (isRecord(body.data)) for (const entry of Object.values(body.data)) {
    if (isRecord(entry)) { addErrors(entry.errors); addErrors(entry.userErrors); }
  }
  const message = messages.join(" ").replace(/[_-]/g, " ");
  if (emersonChallengeCode(message) === "two_factor_required") return "mfa_required";
  if (emersonChallengeCode(message) || /(?:captcha|recaptcha|bot protection|access denied|rate limit)/i.test(message)) return "challenge_required";
  if (emersonLoginPageErrorCategory(message) === "credentials_rejected" || /invalid (?:login )?credentials|password.*incorrect/i.test(message)) return "credentials_rejected";
  if (messages.length) return "login_confirmation_missing";
}

async function readEmersonFormAlerts(page: import("playwright").Page): Promise<string[]> {
  const messages: string[] = [];
  for (const alert of (await page.locator('[role="alert"], [aria-live="assertive"]').all()).slice(0, 8)) {
    if (await alert.isVisible().catch(() => false)) {
      const text = await alert.innerText({ timeout: 1_000 }).catch(() => "");
      if (text.trim()) messages.push(text.trim());
    }
  }
  return messages;
}

// Compare only feedback shown by the form. Never record its text, field values or account identifiers.
function emersonSubmittedFormNotice(text: string) {
  const message = text.replace(/[’‘]/g, "'").replace(/\s+/g, " ").trim();
  if (!message) return;
  const challenge = emersonChallengeCode(message);
  if (challenge) return challenge;
  if (/\b(?:captcha|recaptcha|security check|human verification)\b.{0,45}\b(?:failed|unsuccessful|expired|could not|was not|not valid|invalid|required|error)|(?:failed|unable) to verify (?:that )?you(?:'re| are) (?:a )?human|access (?:has been )?(?:denied|blocked)|too many (?:failed )?(?:requests|attempts|login|sign.in)/i.test(message)) return "verification_required";
  if (/(?:account|sign.in) (?:is |has been |was )?(?:temporarily )?(?:locked|suspended|disabled)/i.test(message)) return "account_locked";
  if (/(?:must|need to|required to) (?:reset|update|change) your password|password (?:reset (?:is )?required|has expired)|reset your password (?:before|to (?:continue|sign in|log in))/i.test(message)) return "password_reset_required";
  if (/(?:credentials|password|email (?:address )?(?:or|and) password) (?:are |is |was |were )?(?:invalid|incorrect|wrong)|invalid (?:login|sign.in)(?: credentials)?|(?:couldn.t|could not|unable to) find (?:an? |your )?account/i.test(message)) return "credentials_rejected";
  const known = emersonLoginPageErrorCategory(message);
  return known === "none" ? undefined : known;
}

export function emersonLoginPageErrorCategory(text: string): "none" | "credentials_rejected" | "field_validation" | "generic_provider_error"
  | "two_factor_required" | "verification_required" {
  const challenge = emersonChallengeCode(text);
  if (challenge) return challenge;
  if (/invalid (?:email|username|password|credentials)|incorrect (?:email|username|password|credentials)|(?:email|username) and password (?:do not|don.t) match/i.test(text)) return "credentials_rejected";
  if (/this field is required|please enter (?:a valid )?(?:email(?: address)?|password)|password must (?:contain|be|have)/i.test(text)) return "field_validation";
  if (/something went wrong|unable to (?:sign|log) in|could not (?:sign|log) in|error (?:signing|logging) in|unexpected error|please try again/i.test(text)) return "generic_provider_error";
  return "none";
}

export function emersonChallengeCode(text: string, visibleChallenge = false): "two_factor_required" | "verification_required" | null {
  if (/\b(two.factor|2fa|mfa|verification code|authenticator code|one.time (?:code|passcode))\b/i.test(text)) return "two_factor_required";
  if (/access (?:has been )?(?:denied|blocked)|too many (?:requests|attempts)|rate limit(?:ed| exceeded)|account (?:is |has been )?(?:temporarily )?(?:locked|suspended)/i.test(text)) return "verification_required";
  if (visibleChallenge || /complete (?:the )?captcha|captcha (?:challenge|required)|verify (?:that )?you(?: are|'re) human|i.m not a robot|unusual traffic|performing security verification|checking your browser|enable javascript and cookies to continue/i.test(text)) return "verification_required";
  return null;
}

export async function activeEmersonChallenge(page: import("playwright").Page) {
  const text = await page.locator("body").innerText({ timeout: 2_000 }).catch(() => "");
  let visibleChallenge = false;
  for (const frame of await page.locator('iframe[title*="challenge" i], iframe[title*="verification" i]').all()) {
    if (await frame.isVisible().catch(() => false)) visibleChallenge = true;
  }
  const checkboxes = page.frameLocator('iframe[title="reCAPTCHA"]').getByRole("checkbox");
  if (await checkboxes.isVisible().catch(() => false)) visibleChallenge = true;
  return emersonChallengeCode(text, visibleChallenge);
}

/** Read-only account proof shared by login confirmation and reusable-session checks. */
export function createEmersonAccountVerifier(page: import("playwright").Page, supplierId: string): () => Promise<boolean> {
  let currentMenuOpened = false;
  return async () => {
    assertSafeEmersonUrl(page.url(), supplierId);
    const challenge = await activeEmersonChallenge(page);
    if (challenge) throw new SupplierAdapterError(supplierId, challenge, "Emerson account verification is required");
    if (requiresSignIn("", page.url())) return false;
    // Compatibility with the earlier observed authenticated header, not a generic profile icon.
    if (await page.locator('[aria-label="Account Dropdown"]').first().isVisible().catch(() => false)) return true;
    const toggle = page.getByRole("button", { name: "Toggle profile account settings", exact: true });
    if (!(await toggle.isVisible().catch(() => false))) return false;
    const profileText = await toggle.innerText({ timeout: 2_000 }).catch(() => "");
    if (/\bundefined\b/i.test(profileText)) return false;
    const account = page.locator('a[href="/account"]').first();
    const signOut = page.locator('a[href="/logout?scope=emerson-logout"]').first();
    const menuVerified = async () => await account.isVisible().catch(() => false) && await signOut.isVisible().catch(() => false);
    if (await menuVerified()) return true;
    if (currentMenuOpened) return false;
    currentMenuOpened = true;
    // Opening the observed profile menu is the only click; never follow its account/logout/order links.
    await toggle.click({ noWaitAfter: true, timeout: 5_000 });
    assertSafeEmersonUrl(page.url(), supplierId);
    if (requiresSignIn("", page.url())) return false;
    const menuChallenge = await activeEmersonChallenge(page);
    if (menuChallenge) throw new SupplierAdapterError(supplierId, menuChallenge, "Emerson account verification is required");
    await account.waitFor({ state: "visible", timeout: 2_000 }).catch(() => undefined);
    await signOut.waitFor({ state: "visible", timeout: 2_000 }).catch(() => undefined);
    return menuVerified();
  };
}

/** A visible profile control can render before the signed-in account details exist. */
export async function waitForEmersonAccountHeader(page: import("playwright").Page, supplierId: string, deadline: number): Promise<boolean> {
  const verify = createEmersonAccountVerifier(page, supplierId);
  const profile = page.getByRole("button", { name: "Toggle profile account settings", exact: true });
  const signIn = page.locator('a[href="/login"]:visible').filter({ hasText: /^\s*Sign in\s*$/i }).first();
  let settlingUntil: number | undefined;
  for (;;) {
    if (await verify()) return true;
    if (requiresSignIn("", page.url()) || await page.locator('input[type="password"]').first().isVisible().catch(() => false)) return false;
    // During storefront startup, the public link can precede the signed-in
    // header. Observe only this page, bounded by the original deadline.
    const provisional = await signIn.isVisible().catch(() => false);
    if (provisional) settlingUntil ??= Math.min(deadline, Date.now() + 2_000);
    const hasProfile = await profile.isVisible().catch(() => false);
    if (!hasProfile && !settlingUntil) return false;
    const stopAt = hasProfile && !provisional ? deadline : (settlingUntil ?? deadline);
    const remaining = stopAt - Date.now();
    if (remaining <= 0) return false;
    await new Promise(resolve => setTimeout(resolve, Math.min(250, remaining)));
    if (Date.now() >= deadline) return false;
  }
}

/** Both the cart and the inventory reader require the same account proof.
 * Only an explicit sign-in prompt can trigger the existing one-time renewal. */
export async function requireEmersonSession(page: import("playwright").Page, supplierId: string, timeout: number): Promise<void> {
  const headerDeadline = Date.now() + timeout;
  if (!requiresSignIn("", page.url())) {
    await Promise.any([
      page.locator('[aria-label="Account Dropdown"]').first().waitFor({ state: "visible", timeout }),
      page.getByRole("button", { name: "Toggle profile account settings", exact: true }).waitFor({ state: "visible", timeout }),
      page.locator('a[href="/login"]:visible').filter({ hasText: /^\s*Sign in\s*$/i }).first().waitFor({ state: "visible", timeout }),
      page.locator('input[type="password"]').first().waitFor({ state: "visible", timeout }),
    ]).catch(() => undefined);
  }
  if (!(await waitForEmersonAccountHeader(page, supplierId, headerDeadline))) {
    const pageText = await page.locator("body").innerText({ timeout: 2_000 }).catch(() => "");
    const passwordVisible = await page.locator('input[type="password"]').first().isVisible().catch(() => false);
    const challenge = await activeEmersonChallenge(page);
    if (challenge) throw new SupplierAdapterError(supplierId, challenge, "Emerson account verification is required");
    let signInVisible = false;
    for (const link of await page.locator('a[href="/login"]').all()) {
      if (await link.isVisible().catch(() => false)
        && /^\s*sign in\s*$/i.test(await link.innerText({ timeout: 2_000 }).catch(() => ""))) signInVisible = true;
    }
    if (passwordVisible || signInVisible || requiresSignIn(pageText, page.url())) {
      throw new EmersonSessionExpiredError(supplierId);
    }
    throw new SupplierAdapterError(supplierId, "parse_failed", "Emerson account marker was not present", "existing_session_unverified");
  }
}

export async function readRenderedEmersonCatalog(
  catalogUrl: string,
  cookieHeader: string,
  supplierId: string,
  launchBrowser: typeof launchSupplierBrowser = launchSupplierBrowser,
  observe?: ObserveSignIn,
  session?: BrowserSession,
  verifiedPage?: import("playwright").Page,
  shop?: EmersonVerifiedShop,
): Promise<{ responseUrl: string; records: Record<string, unknown>[] }> {
  const progress = emersonAuthProgress("session_probe");
  progress("start");
  assertSafeEmersonUrl(catalogUrl, supplierId);
  // The sign-in owner already holds the single browser lease. A second
  // launch here would queue behind itself and drop tab-scoped session state.
  const held = verifiedPage ? undefined : await shop?.take();
  if (!verifiedPage && !held) progress("browser_launch");
  const browser = verifiedPage ? undefined : held?.browser ?? await launchEmersonBrowser(supplierId, launchBrowser)
    .catch(error => { progress("failed"); throw error; });
  let retained = false;
  let phase: SupplierAuthIssue = "browser_context_failed";
  let page: import("playwright").Page | undefined;
  let failed = false;
  let refusal: SessionNotice | undefined;
  try {
    if (held) page = held.page;
    else if (browser) {
      progress("browser_context");
      const browserContext = await browser.newContext({ serviceWorkers: "block", acceptDownloads: false });
      if (session) await session.restore(browserContext);
      else await browserContext.addCookies(emersonSessionCookies(cookieHeader));
      page = await browserContext.newPage();
    } else if (verifiedPage) {
      assertSafeEmersonUrl(verifiedPage.url(), supplierId);
      page = verifiedPage;
    }
    if (!page) throw new SupplierAdapterError(supplierId, "login_failed", "No confirmed account page", phase);
    const catalogPage = page;
    phase = "supplier_page_unavailable";
    progress("page_navigation");
    const document = await catalogPage.goto(catalogUrl, { waitUntil: "domcontentloaded", timeout: 20_000 });
    assertSafeEmersonUrl(catalogPage.url(), supplierId);
    if (document && ([403, 429].includes(document.status()) || await document.headerValue?.("cf-mitigated") === "challenge")) {
      refusal = document.status() === 429 ? "too_many_attempts" : "access_denied";
      throw new SupplierAdapterError(supplierId, "verification_required", "Emerson declined the account check", "challenge_required");
    }
    if (document && !document.ok() && document.status() !== 401) {
      throw new SupplierAdapterError(supplierId, "login_failed", "Emerson account page unavailable", "supplier_page_unavailable");
    }
    phase = "existing_session_unverified";
    progress("account_observation");

    await requireEmersonSession(catalogPage, supplierId, 30_000);
    if (document?.status() === 401) throw new SupplierAdapterError(supplierId, "parse_failed", "Emerson account not confirmed", "existing_session_unverified");
    const accountUrl = catalogPage.url();

    const productLinks = catalogPage.locator('a[data-testid="go-to-pdp"]');
    progress("catalog_readback");
    await productLinks.first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => undefined);
    const records = await catalogPage.$$eval('a[data-testid="go-to-pdp"]', renderedEmersonRecords, emersonStockLabels);
    // Product loading can rotate the existing session after the header
    // appears. Recheck account proof, then hand off before releasing the browser.
    if (session) {
      if (catalogPage.url() !== accountUrl || !(await createEmersonAccountVerifier(catalogPage, supplierId)())
          || catalogPage.url() !== accountUrl) {
        throw new SupplierAdapterError(supplierId, "parse_failed", "Emerson account changed while loading products", "existing_session_unverified");
      }
      await session.verified(catalogPage);
    }
    const search = new URL(catalogUrl);
    const exact = /^"([A-Za-z0-9][A-Za-z0-9._-]{0,79})"$/.exec(search.searchParams.get("query") ?? "")?.[1];
    if (session && search.pathname === "/shop" && exact && records.length === 1 && typeof records[0].sku === "string"
        && records[0].sku.toUpperCase() !== exact.toUpperCase() && await productLinks.count() === 1) {
      const href = await productLinks.first().getAttribute("href");
      if (!href) return { responseUrl: catalogPage.url(), records: [] };
      const { readEmersonPackStock } = await import("./emerson-cart-adapter.ts");
      const pack = await readEmersonPackStock(catalogPage, href, exact, records[0].sku);
      if (pack && !(await createEmersonAccountVerifier(catalogPage, supplierId)())) {
        throw new SupplierAdapterError(supplierId, "parse_failed", "Emerson account unconfirmed for package", "existing_session_unverified");
      }
      // Cite the exact-code search. The parent detail URL opens the wrong pack.
      if (pack) {
        // Detail pages can rotate the session after the initial catalog capture.
        await session.verified(catalogPage);
        const evidence = new URL("/shop", accountUrl);
        evidence.searchParams.set("query", search.searchParams.get("query")!);
        pack.url = evidence.href;
      }
      const responseUrl = catalogPage.url();
      if (held && browser && shop) {
        const home = new URL("/shop", accountUrl).href;
        const returned = await catalogPage.goto(home, { waitUntil: "domcontentloaded", timeout: 15_000 });
        if (!returned?.ok() || await returned.headerValue("cf-mitigated") === "challenge" || catalogPage.url() !== home) {
          throw new SupplierAdapterError(supplierId, "verification_required", "Emerson account unavailable after the package check");
        }
        await requireEmersonSession(catalogPage, supplierId, 10_000);
        await session.verified(catalogPage);
        if (session.current?.()) {
          shop.confirm(catalogPage);
          retained = await shop.offer(browser, catalogPage);
        }
      }
      return { responseUrl, records: pack ? [pack] : [] };
    }
    if (shop && document?.ok() && session?.current?.() && accountUrl === catalogPage.url()) {
      shop.confirm(catalogPage);
      if (browser) retained = await shop.offer(browser, catalogPage);
    }
    return { responseUrl: catalogPage.url(), records };
  } catch (error) {
    failed = true;
    progress("failure_diagnostics");
    if (observe && page && !(error instanceof EmersonSessionExpiredError)) await holdVerificationFailure(page, error, observe,
      refusal ?? (error instanceof SupplierAdapterError && error.kind === "verification_required" ? "human_check" : undefined));
    if (error instanceof SupplierAdapterError) throw error;
    const challenge = page ? await activeEmersonChallenge(page).catch(() => null) : null;
    throw new SupplierAdapterError(supplierId, challenge ?? "login_failed", "Emerson account session could not be checked",
      challenge === "two_factor_required" ? "mfa_required" : challenge ? "challenge_required" : phase);
  } finally {
    if (browser && !retained) {
      progress("browser_close");
      await browser.close().catch(() => undefined);
    }
    progress(failed ? "failed" : "complete");
  }
}

// These patterns are also passed explicitly to the serialized browser callback.
// "Notify when in stock" and an enabled Add control are not stock observations.
export const emersonStockLabels = {
  positive: /^[ \t]*(?:(?:availability|stock status)[ \t]*:[ \t]*)?in[ -]stock[.!]?[ \t]*$/im,
  negative: /\b(?:out of stock|back[ -]?order(?:ed)?|sold out|currently unavailable|discontinued)\b/i,
};

export function renderedEmersonRecords(links: Element[], labels = emersonStockLabels): Record<string, unknown>[] {
  return links.flatMap((link) => {
    const href = link.getAttribute("href") ?? "";
    const parts = href.split("/").filter(Boolean);
    const sku = decodeURIComponent(parts.at(-1) ?? "").trim();
    const title = (link.getAttribute("aria-label") ?? "").trim();
    const card = link.closest('div[aria-busy="false"]') as HTMLElement | null;
    if (!card || !sku || !title) return [];

    const titled = Array.from(card.querySelectorAll<HTMLElement>("[title]"))
      .map((element) => (element.getAttribute("title") ?? "").trim())
      .filter(Boolean);
    const brand = titled.find((value) => value !== title);
    const variant = (card.querySelector<HTMLElement>('[data-testid="aviary-dropdown-button-base"]')?.innerText ?? "")
      .trim();
    const recommended = card.innerText.match(/\b(?:MSRP|(?:manufacturer.s\s+)?suggested retail price)\s*:?\s*\$\s*(\d+(?:,\d{3})*(?:\.\d{2})?)(?![\d.,])/i);
    const prices = Array.from(card.innerText.matchAll(/\$\s*([0-9]+(?:\.[0-9]{1,2})?)/g))
      .map((match) => Number(match[1]))
      .filter(Number.isFinite);
    const addButtons = Array.from(card.querySelectorAll<HTMLButtonElement>("button"))
      .filter((button) => /^add to cart$/i.test(button.innerText.trim()));
    const enabled = addButtons.length === 1 && !addButtons[0].disabled && addButtons[0].getAttribute("aria-disabled") !== "true";
    const yes = labels.positive.test(card.innerText), no = labels.negative.test(card.innerText);
    const ambiguous = card.querySelectorAll('a[data-testid="go-to-pdp"]').length > 1 ||
      !!card.closest?.('[aria-busy="true"]') || !!card.querySelector('[aria-busy="true"]') ||
      (sku.toUpperCase() === "DY0007" && !/^300\s*(tablets?|tabs?)$/i.test(variant));
    const image = card.querySelector<HTMLImageElement>('img[data-testid="aviary-product-image"]')?.src;

    return [{
      title: variant && !title.includes(variant) ? `${title} (${variant})` : title,
      brand,
      sku,
      cost: prices.at(-1),
      ...(recommended ? { msrp: recommended[1] } : {}),
      available: ambiguous || yes === no ? undefined : no ? false : enabled ? true : undefined,
      url: new URL(href, link.baseURI || "https://emersonecologics.com").toString(),
      image,
    }];
  });
}

function hasApolloState(html: string): boolean {
  return /<meta[^>]+name=["']apollo-state["']/i.test(html);
}

export function parseEmersonCatalogUrls(value: string | undefined): string[] | undefined {
  const urls = value
    ?.split(/[\n,]+/)
    .map((url) => url.trim())
    .filter(Boolean);
  return urls?.length ? urls : undefined;
}

function hasEmersonPasswordInput(html: string): boolean {
  return /<input\b[^>]*type=["']password["']/i.test(html);
}

export function requiresSignIn(html: string, responseUrl: string): boolean {
  let pathname = "";
  try {
    pathname = new URL(responseUrl).pathname;
  } catch {
    // The response body check below remains authoritative in tests and proxies.
  }
  return (
    /^\/login\/?$/i.test(pathname) ||
    /<a\b[^>]*href=["']\/login["'][^>]*>\s*Sign in\s*<\/a>/i.test(html) ||
    hasEmersonPasswordInput(html)
  );
}

export function assertSafeEmersonUrl(value: string, supplierId: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new SupplierAdapterError(supplierId, "not_configured", "Emerson catalog URL is invalid");
  }
  if (url.protocol !== "https:" || url.port || Boolean(url.username || url.password)
    || !["emersonecologics.com", "www.emersonecologics.com"].includes(url.hostname.toLowerCase())
    || /\/(?:cart|checkout|orders?|payment)(?:\/|$)/i.test(url.pathname)) {
    throw new SupplierAdapterError(
      supplierId,
      "not_configured",
      "Emerson session may only be sent to an HTTPS Emerson Ecologics address",
    );
  }
}

function parseApolloState(html: string, supplierId: string): ApolloState {
  const encoded = html.match(/<meta[^>]+name=["']apollo-state["'][^>]+content=["']([^"']+)["']/i)?.[1];
  if (!encoded) {
    throw new SupplierAdapterError(supplierId, "parse_failed", "Emerson catalog page did not include product state");
  }

  try {
    return JSON.parse(decodeURIComponent(Buffer.from(encoded, "base64").toString("utf8"))) as ApolloState;
  } catch {
    throw new SupplierAdapterError(supplierId, "parse_failed", "Emerson catalog product state could not be parsed");
  }
}

function recordsFromState(state: ApolloState): Record<string, unknown>[] {
  return Object.entries(state)
    .filter(([key, product]) => key.startsWith("Product:") && product.__typename === "Product")
    .map(([, product]) => recordFromProduct(state, product))
    .filter((record): record is Record<string, unknown> => record !== undefined);
}

function recordFromProduct(state: ApolloState, product: Record<string, unknown>): Record<string, unknown> | undefined {
  const variant = refRecord(state, product.availableOrMasterVariant);
  if (!variant) return undefined;

  const brandName = cleanString(refRecord(state, product.brand)?.name);
  const productSlug = cleanString(product.slug);
  const productId = cleanString(product.id);
  const emersonVariantId = cleanString(variant.emersonVariantId);

  return {
    brand: brandName,
    sku: firstPresent(variant.sku, variant.emersonVariantId),
    title: firstPresent(variant.name, variant.descriptor, product.name),
    stockStatus: stockStatusFromVariant(variant),
    quantity: firstPresent(variant.quantityAvailable, variant.availableQuantity, variant.quantity, variant.stock),
    cost: firstPresent(
      variant.cost,
      variant.price,
      variant.accountPrice,
      variant.practitionerPrice,
      variant.wholesalePrice,
      variant.customerPrice,
    ),
    msrp: variant.msrp,
    list_price: firstPresent(variant.retailPrice, variant.listPrice),
    sale_price: firstPresent(variant.salePrice, variant.promoPrice, variant.discountPrice),
    url:
      productSlug && productId && emersonVariantId
        ? `https://www.emersonecologics.com/products/detail/${slugify(brandName)}/${productSlug}/${productId}/${emersonVariantId}`
        : undefined,
    image: firstPresent(variant.imageNew, variant.image, variant.imageUrl),
  };
}

function stockStatusFromVariant(variant: Record<string, unknown>): string | undefined {
  const value = firstPresent(
    variant.stockStatus,
    variant.availability,
    variant.inStock,
    variant.isInStock,
    variant.available,
    variant.availableForSale,
  );
  if (value !== undefined) return String(value);

  const quantity = firstPresent(variant.quantityAvailable, variant.availableQuantity, variant.quantity, variant.stock);
  return quantity !== undefined ? String(quantity) : undefined;
}

function refRecord(state: ApolloState, value: unknown): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const ref = cleanString(value.__ref);
  const record = state[ref];
  return isRecord(record) ? record : undefined;
}

function dedupeBySku(records: Record<string, unknown>[]): Record<string, unknown>[] {
  const seen = new Set<string>();
  return records.filter((record) => {
    const sku = cleanString(record.sku);
    if (!sku || seen.has(sku)) return false;
    seen.add(sku);
    return true;
  });
}

function firstPresent(...values: unknown[]): unknown {
  return values.find((value) => value !== undefined && value !== null && value !== "");
}

function cleanString(value: unknown): string {
  return String(value ?? "").trim();
}

function slugify(value: string): string {
  return value.trim().replace(/&/g, "and").replace(/[^a-z0-9]+/gi, "-").replace(/^-+|-+$/g, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
