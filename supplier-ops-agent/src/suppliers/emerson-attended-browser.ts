import { readFileSync } from "node:fs";
import type { Browser, Page, Request, Route } from "playwright";
import { BrowserbaseStartError, type BrowserbaseStatus } from "./browserbase-attended.ts";
import { classifyEmersonCartRequest } from "./emerson-cart-policy.ts";
import { EMERSON_SIGN_IN, withBrowserDeadline } from "./emerson-public-login-observer.ts";

export const attendedViewport = { width: 960, height: 640 };
const compactViewport = { width: 420, height: 640 };
export const attendedBrowserKeys = ["Tab", "Shift+Tab", "Enter", "Space", "Escape", "Backspace", "Delete",
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Control+a"] as const;
export type BrowserInput =
  | { kind: "click"; x: number; y: number }
  | { kind: "scroll"; direction: "up" | "down" }
  | { kind: "key"; key: typeof attendedBrowserKeys[number] }
  | { kind: "text"; text: string };
export type BrowserRequest = { id: string; action: "open"; viewport: "wide" | "compact" }
  | { id: string; action: "view" | "handoff" | "close" | "saved" | "recheck" }
  | { id: string; action: "input" | "input_fast"; input: BrowserInput };
type EntryStop = "entry_denied" | "entry_challenge" | "entry_rate_limited" | "unexpected_location" | "entry_unavailable";
export type BrowserStatus = EntryStop | BrowserbaseStatus | "recheck_available" | "inventory_ready" | "configuration_mismatch" | "identity_unconfirmed" | "operator" | "handed_off" | "closed" | "blocked" | "busy" | "unavailable"
  | "sign_in_incomplete" | "account_mismatch" | "unsupported_sign_in" | "input_applied";
export type BrowserReply = { status: BrowserStatus; frame?: string; inputAllowed?: boolean; verificationRequired?: true; width?: number;
  height?: number; host?: "browserbase"; liveView?: string };
// Private callback, never part of the browser request. There is no input or frame
// channel for the saved-login operation, including while a view is reconnecting.
export type PrivateSignIn = {
  denied: () => Promise<boolean>;
  allowSubmit: (matches: (email: string, password: string) => boolean) => void;
};
type SavedLogin = (browser: Browser, page: Page, gate: PrivateSignIn) => Promise<"signed_in" | "blocked" | "sign_in_incomplete" | "unavailable">;
type Confirm = (browser: Browser, page: Page) => Promise<"handed_off" | "identity_unconfirmed" | "sign_in_incomplete" | "account_mismatch" | "blocked" | "unavailable">;

const origin = new URL(EMERSON_SIGN_IN).origin;
const operatorPaths = new Set(["/login", "/login/", "/", "/shop", "/shop/"]);
const loginPath = (url: URL) => url.pathname === "/login" || url.pathname === "/login/";
const blockedText = /verify (?:that )?you are human|you have been blocked|access (?:has been )?denied|captcha (?:required|challenge)|just a moment/i;
const refusalText = /you have been blocked|access (?:has been )?denied/i;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

export function parseAttendedBrowserRequest(value: unknown): BrowserRequest | undefined {
  if (!isRecord(value) || typeof value.id !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.id)) return;
  const { id, action, input } = value;
  if (action === "open" && Object.keys(value).length === 3 && (value.viewport === "wide" || value.viewport === "compact"))
    return { id, action, viewport: value.viewport };
  if (Object.keys(value).length === 2 && (action === "view" || action === "handoff" || action === "close" || action === "saved" || action === "recheck")) return { id, action };
  if ((action !== "input" && action !== "input_fast") || Object.keys(value).length !== 3 || !isRecord(input)) return;
  const count = Object.keys(input).length;
  if (input.kind === "click" && count === 3 && typeof input.x === "number" && typeof input.y === "number" &&
      Number.isInteger(input.x) && Number.isInteger(input.y) &&
      input.x >= 0 && input.x < attendedViewport.width && input.y >= 0 && input.y < attendedViewport.height)
    return { id, action, input: { kind: "click", x: input.x, y: input.y } };
  if (input.kind === "scroll" && count === 2 && (input.direction === "up" || input.direction === "down"))
    return { id, action, input: { kind: "scroll", direction: input.direction } };
  if (input.kind === "key" && count === 2 && typeof input.key === "string" &&
    attendedBrowserKeys.includes(input.key as BrowserInputKey))
    return { id, action, input: { kind: "key", key: input.key as BrowserInputKey } };
  if (input.kind === "text" && count === 2 && typeof input.text === "string" &&
    /^[^\u0000-\u001f\u007f]{1,40}$/u.test(input.text) && (action === "input_fast" || Array.from(input.text).length === 1))
    return { id, action, input: { kind: "text", text: input.text } };
}
type BrowserInputKey = typeof attendedBrowserKeys[number];

type OperatorSession = {
  id: string; browser: Browser; page: Page; viewport: typeof attendedViewport; expired: boolean; refused: boolean;
  entryStop?: EntryStop; privateLogin: boolean; operatorVerification: boolean; receivedText: boolean;
  stage?: "verification" | "sign_in" | "storefront";
  unsupported: boolean; checking: boolean; liveView?: string; detachPageWatcher: () => void; cleanup: () => Promise<void>;
};

async function protectBrowserbasePage(page: Page) {
  const network = await withBrowserDeadline(page.context().newCDPSession(page), 2500);
  // Keep supplier requests visible to Playwright's route policy when the
  // saved context has a service worker.
  await withBrowserDeadline(network.send("Network.setBypassServiceWorker", { bypass: true }), 2500);
  await withBrowserDeadline(network.send("Browser.setDownloadBehavior", { behavior: "deny" }), 2500);
}

function nativeSignInTraffic(request: Request, operator: Page): boolean {
  const url = new URL(request.url());
  const method = request.method();
  let path: string;
  try {
    if (request.frame().page() !== operator) return false;
    path = decodeURIComponent(url.pathname);
  } catch { return false; }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  if (url.origin === origin && /(?:^|\/)(?:accounts?|carts?|checkouts?|orders?|payments?)(?:\/|$)/i.test(path)) return false;
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  if (method !== "POST") return false;
  if (classifyEmersonCartRequest(request.url(), method, request.postData() ?? "") === "read") return true;
  if (!loginPath(new URL(operator.url()))) return false;
  if (url.origin === origin && (loginPath(url) || url.pathname.startsWith("/cdn-cgi/challenge-platform/"))) return true;
  return (url.origin === "https://challenges.cloudflare.com" && url.pathname.startsWith("/cdn-cgi/challenge-platform/")) ||
    (["https://www.google.com", "https://www.recaptcha.net"].includes(url.origin) && url.pathname.startsWith("/recaptcha/"));
}

function renderMemory() {
  if (process.env.RENDER !== "true") return;
  try {
    const bytes = Number(readFileSync("/sys/fs/cgroup/memory.current", "utf8").trim());
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    const mb = (size: number) => Math.round(size / 1024 ** 2);
    const stats = readFileSync("/sys/fs/cgroup/memory.stat", "utf8");
    const inactiveCache = /^inactive_file (\d+)$/m.exec(stats);
    return { memoryMb: mb(bytes), nodeRssMb: mb(process.memoryUsage.rss()),
      ...(inactiveCache ? { inactiveCacheMb: mb(Number(inactiveCache[1])) } : {}) };
  } catch { /* The host may use a different cgroup layout. */ }
}

async function verificationPreview(page: Page): Promise<string> {
  const session = await withBrowserDeadline(page.context().newCDPSession(page), 2500);
  try {
    // Capture the rendered viewport without waiting for the interstitial's
    // resources. It remains an ordinary supplier page under operator control.
    const { data } = await withBrowserDeadline(session.send("Page.captureScreenshot", {
      format: "jpeg", quality: 65, fromSurface: true, captureBeyondViewport: false, optimizeForSpeed: true,
    }), 9_000);
    return data;
  } finally {
    await withBrowserDeadline(session.detach(), 1500).catch(() => undefined);
  }
}

export class EmersonAttendedBrowser {
  #session?: OperatorSession;
  #opening?: string;
  #busy = false;
  #viewFinished?: Promise<void>;
  readonly #launch: () => Promise<Browser>;
  readonly #reserve: () => boolean;
  readonly #release: () => void;
  readonly #confirm: Confirm;
  readonly #durationMs: number;
  readonly #browserbase: boolean;
  readonly #nativeView?: (browser: Browser) => Promise<string>;
  constructor(
    launch: () => Promise<Browser>,
    reserve: () => boolean,
    release: () => void,
    confirm: Confirm,
    durationMs = 300_000,
    browserbase = false,
    nativeView?: (browser: Browser) => Promise<string>,
  ) {
    this.#launch = launch;
    this.#reserve = reserve;
    this.#release = release;
    this.#confirm = confirm;
    this.#durationMs = durationMs;
    this.#browserbase = browserbase;
    this.#nativeView = nativeView;
  }

  async handle(request: BrowserRequest, login?: SavedLogin): Promise<BrowserReply> {
    if (request.action === "recheck") return { status: "closed" };
    if (request.action === "saved") return login ? this.#open(request.id, attendedViewport, login) : { status: "unavailable" };
    if (request.action === "open") return this.#open(request.id, request.viewport === "compact" ? compactViewport : attendedViewport);
    if (this.#opening === request.id) return { status: "busy" };
    const session = this.#session;
    if (!session || request.id !== session.id) return { status: "closed" };
    const entering = request.action === "input" || request.action === "input_fast";
    // Let a passive capture finish before control changes or input arrives.
    if ((request.action === "handoff" || entering) && this.#viewFinished) await this.#viewFinished;
    if (this.#session !== session) return { status: "closed" };
    if (this.#busy) return { status: "busy" };
    this.#busy = true;
    let finishView: (() => void) | undefined;
    if (request.action === "view") {
      this.#viewFinished = new Promise<void>(resolve => { finishView = resolve; });
    }
    try {
      if (request.action === "close") { await this.#close(session); return { status: "closed" }; }
      if (await this.#denied(session)) return this.#stop(session);
      if (request.action === "handoff") {
        if (session.operatorVerification || loginPath(new URL(session.page.url()))) return { status: "sign_in_incomplete" };
        return await this.#handoff(session);
      }
      if (entering && session.liveView && (request.input.kind === "click" || request.input.kind === "scroll")) return { status: "busy" };
      if (entering && loginPath(new URL(session.page.url()))) {
        const { input } = request;
        if (input.kind === "click") {
          if (input.x >= session.viewport.width || input.y >= session.viewport.height) return { status: "busy" };
          await session.page.mouse.click(input.x, input.y);
        }
        else if (input.kind === "key") await session.page.keyboard.press(input.key);
        else if (input.kind === "scroll") await session.page.mouse.wheel(0, input.direction === "down" ? 448 : -448);
        else if (!session.operatorVerification) {
          session.receivedText = true;
          await session.page.keyboard.insertText(input.text);
        } else if (request.action === "input_fast") {
          return { status: "busy" };
        }
        if (request.action === "input_fast") return { status: "input_applied" };
      }
      if (request.action === "input_fast") return { status: "busy" };
      return await this.#frame(session);
    } catch (error) {
      if (request.action === "view" && error instanceof Error && error.name === "TimeoutError" &&
          this.#session === session && !session.expired && !session.refused && !session.entryStop &&
          !session.page.isClosed()) return { status: "busy" };
      await this.#close(session);
      return { status: "unavailable" };
    } finally {
      this.#busy = false;
      if (finishView) {
        this.#viewFinished = undefined;
        finishView();
      }
    }
  }

  async #handoff(session: OperatorSession): Promise<BrowserReply> {
    if (this.#session !== session || session.expired || session.refused || session.entryStop) {
      await this.#close(session);
      return { status: "blocked" };
    }
    // The same account and storefront verification is mandatory for either entry.
    session.checking = true;
    let page = session.page;
    if (session.liveView) {
      const context = page.context();
      session.detachPageWatcher();
      const privatePage = await context.newPage();
      // The browser provider link stays bound to the operator tab. Close it
      // before lifting the login-only policy or checking the account.
      await page.close();
      if (!page.isClosed() || context.pages().length !== 1 || context.pages()[0] !== privatePage ||
          this.#session !== session || session.expired) {
        await this.#close(session);
        return { status: "unavailable" };
      }
      console.info("[emerson-operator] Closed the operator tab before handoff", { id: session.id });
      await protectBrowserbasePage(privatePage);
      page = privatePage;
    }
    if (!session.privateLogin) await session.cleanup();
    await page.setViewportSize(attendedViewport);
    const status = await this.#confirm(session.browser, page);
    if (session.privateLogin && (session.refused || session.expired || session.unsupported || this.#session !== session)) {
      await this.#close(session);
      return { status: session.refused ? "blocked" : session.unsupported ? "unsupported_sign_in" : "unavailable" };
    }
    if (status === "handed_off") {
      if (session.privateLogin) await session.cleanup();
      this.#session = undefined;
      this.#release();
    }
    else await this.#close(session);
    return { status };
  }

  async #open(id: string, viewport: typeof attendedViewport, login?: SavedLogin): Promise<BrowserReply> {
    if (this.#opening || this.#busy || this.#session || !this.#reserve()) return { status: "busy" };
    this.#opening = id;
    let browser: Browser | undefined;
    let stage = "launch";
    try {
      const memory = renderMemory();
      if (!login && memory) console.info("[emerson-operator] Before browser launch", { id, ...memory });
      browser = await this.#launch();
      stage = "context";
      const context = this.#browserbase ? browser.contexts()[0]
        : await browser.newContext({ viewport, deviceScaleFactor: 1, serviceWorkers: "block", acceptDownloads: false });
      const page = this.#browserbase ? context?.pages()[0] : await context.newPage();
      if (!context || !page) throw new Error("Operator browser is unavailable");
      if (this.#browserbase) {
        if (browser.contexts().length !== 1 || context.pages().length !== 1 || page.url() !== "about:blank")
          throw new Error("Unexpected initial browser state");
        await protectBrowserbasePage(page);
      }
      await page.setViewportSize(viewport);
      const native = Boolean(!login && this.#nativeView);
      let grant: Parameters<PrivateSignIn["allowSubmit"]>[0] | undefined;
      let armed = false, consumed = false;
      const guard = async (route: Route) => {
        const request = route.request(), url = new URL(request.url());
        const stop = () => {
          if (login && !session.refused && !session.expired) session.unsupported = true;
          return route.abort("blockedbyclient");
        };
        if (session.expired || session.refused || session.unsupported || session.entryStop) return stop();
        // The published login screen includes an optional third-party chat
        // launcher. Block its child document locally without treating that
        // block as an account refusal. Never allow the widget, main-frame
        // redirects, challenge frames, credentials or writes through here.
        if (login && request.method() === "GET" && request.isNavigationRequest() &&
            request.frame().parentFrame() === page.mainFrame() && !request.redirectedFrom() &&
            url.origin === "https://static.ada.support" && !url.username && !url.password &&
            /^\/messaging\/[a-f0-9]{24}\/sdk\/button\.html$/.test(url.pathname) &&
            [...url.searchParams.keys()].every(key => ["ada_handle","ada_cluster","ada-instance-id"].includes(key))) {
          return route.abort("blockedbyclient");
        }
        if (request.isNavigationRequest() && (request.frame() === page.mainFrame() || login) &&
            (request.frame() !== page.mainFrame() || url.origin !== origin ||
             !(operatorPaths.has(url.pathname) || (session.checking && url.pathname === "/account/security")))) {
          if (!login) session.entryStop ??= "unexpected_location";
          return stop();
        }
        if (!login) return !native || nativeSignInTraffic(request, page) ? route.fallback() : stop();
        const method = request.method();
        const body = request.postData() ?? "";
        if (url.origin !== origin || url.searchParams.has("password") || url.searchParams.has("email")) return stop();
        if (method !== "POST" && classifyEmersonCartRequest(request.url(), method, body) === "read") return route.fallback();
        if (method !== "POST" || request.frame() !== page.mainFrame() ||
            !/^application\/json(?:;|$)/i.test(request.headers()["content-type"] ?? "")) return stop();
        // Only one form activation can permit a credential submission. The
        // form contract is fixture-tested only. A different wire shape stops.
        if (request.url() === EMERSON_SIGN_IN) {
          const matches = grant;
          grant = undefined;
          if (session.checking || consumed || !matches || page.url() !== EMERSON_SIGN_IN || body.length > 8192) return stop();
          try {
            const data = JSON.parse(body);
            if (!data || typeof data.email !== "string" || typeof data.password !== "string" ||
                Object.keys(data).length !== 2 || !matches(data.email, data.password) ||
                body !== JSON.stringify(data)) return stop();
          } catch { return stop(); }
          consumed = true;
        } else if (classifyEmersonCartRequest(request.url(), method, body) !== "read") return stop();
        // Never forward a sign-in body through a redirect or retry a failed POST.
        try {
          const response = await route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 20_000 });
          try {
            if (response.status() >= 300 && response.status() < 400) return stop();
            await route.fulfill({ response });
          } finally { await response.dispose(); }
        } catch {
          // Transport errors are inconclusive, never evidence of a supplier denial.
          session.expired = true;
          return route.abort("blockedbyclient").catch(() => undefined);
        }
      };
      let initialDocument = true;
      const onResponse = (response: import("playwright").Response) => {
        const request = response.request();
        if (new URL(response.url()).origin !== origin ||
          !(request.isNavigationRequest() || request.method() === "POST")) return;
        // A status code alone cannot identify the party or rule that refused access.
        // Never return headers, paths, page text, or error bodies to the caller.
        const code = response.status();
        const cause = response.headers()["cf-mitigated"] === "challenge" ? "entry_challenge"
          : code === 403 ? "entry_denied" : code === 429 ? "entry_rate_limited" : undefined;
        const mainDocument = request.isNavigationRequest() && request.frame() === page.mainFrame();
        // One sign-in navigation may include redirects before any page
        // renders. A redirect response itself did not display the form.
        const firstLogin = initialDocument && mainDocument && request.method() === "GET" &&
          loginPath(new URL(response.url()));
        if (mainDocument && ![301,302,303,307,308].includes(code)) initialDocument = false;
        // An operator can complete a verification page served on the same
        // sign-in navigation. A saved login never opens this input channel.
        const operatorLoginDocument = !login && (firstLogin || session.operatorVerification) &&
          mainDocument && request.method() === "GET" && loginPath(new URL(response.url()));
        if (operatorLoginDocument && cause === "entry_challenge") {
          session.operatorVerification = true;
          return;
        }
        if (operatorLoginDocument && response.ok()) session.operatorVerification = false;
        // A later failed form POST or iframe can stop the browser, but does
        // not prove that access was denied before the form appeared.
        if (cause) {
          session.refused = true;
          if (firstLogin) session.entryStop ??= cause;
        } else if (mainDocument && code >= 400) {
          if (code === 401) session.refused = true;
          else session.entryStop ??= "entry_unavailable";
        }
      };
      const watchPage = (opened: Page) => { if (opened !== page) void opened.close().catch(() => undefined); };
      const detachPageWatcher = () => { if (native) context.off("page", watchPage); };
      const routeScope = login || native ? context : page;
      const cleanup = async () => {
        clearTimeout(timer);
        detachPageWatcher();
        page.off("response", onResponse);
        await routeScope.unroute("**/*", guard).catch(() => undefined);
      };
      const session: OperatorSession = { id, browser, page, viewport, refused: false, expired: false, privateLogin: !!login,
        operatorVerification: false, receivedText: false, unsupported: false, checking: false, detachPageWatcher, cleanup };
      const timer = setTimeout(() => {
        session.expired = true;
        void this.#close(session);
      }, this.#durationMs);
      timer.unref();
      this.#session = session;
      page.on("response", onResponse);
      context.on("page", watchPage);
      if (login || native) await (login ? context : page).routeWebSocket?.("**/*", socket => { void socket.close(); });
      await routeScope.route("**/*", guard);
      if (login) {
        // #opening stays set through the full attempt. Never show this tab, even
        // after a rejected password, and never fall back to manual input.
        const result = await login(browser, page, {
          denied: () => this.#denied(session),
          allowSubmit: matches => {
            if (armed || session.expired || session.refused) throw Error("Sign-in stopped");
            armed = true;
            grant = matches;
          },
        });
        grant = undefined;
        if (result !== "signed_in" || !consumed || await this.#denied(session)) {
          await this.#close(session);
          return { status: session.entryStop ?? (session.refused ? "blocked" : session.unsupported ? "unsupported_sign_in"
            : session.expired ? "unavailable" : result === "signed_in" ? "blocked" : result) };
        }
        return await this.#handoff(session);
      }
      stage = "navigation";
      const first = await page.goto(EMERSON_SIGN_IN, { waitUntil: "domcontentloaded", timeout: 25_000 });
      if (!first?.ok() && !session.refused && !session.operatorVerification) session.entryStop ??= "entry_unavailable";
      stage = "frame";
      if (native && !session.entryStop && !session.refused) session.liveView = await this.#nativeView!(browser);
      return await this.#frame(session);
    } catch (error) {
      if (!login) console.warn("[emerson-operator] Browser open failed", {
        stage,
        timeout: error instanceof Error && error.name === "TimeoutError",
        verification: this.#session?.operatorVerification === true,
      });
      if (this.#session?.id === id && this.#session.entryStop) return await this.#stop(this.#session);
      if (this.#session?.id === id) await this.#close(this.#session);
      else { await browser?.close().catch(() => undefined); this.#release(); }
      return { status: error instanceof BrowserbaseStartError ? error.status : "unavailable" };
    } finally { this.#opening = undefined; }
  }

  async #stop(session: OperatorSession): Promise<BrowserReply> {
    const status = session.entryStop ?? (session.expired || session.page.isClosed() ? "closed" : "blocked");
    await this.#close(session);
    return { status };
  }

  async #denied(session: OperatorSession) {
    if (session.entryStop || session.refused || session.expired || session.unsupported || session.page.isClosed()) return true;
    const url = new URL(session.page.url());
    if (url.origin !== origin || !operatorPaths.has(url.pathname)) {
      if (!session.privateLogin) session.entryStop = "unexpected_location";
      return true;
    }
    const heading = await session.page.title();
    const body = await session.page.locator("body").innerText({ timeout: 1800 }).catch(() => "");
    if (session.entryStop || session.refused || session.expired || session.unsupported) return true;
    if (session.operatorVerification && loginPath(url)) return refusalText.test(heading) || refusalText.test(body);
    if (blockedText.test(heading) || blockedText.test(body) ||
      await session.page.locator('iframe[src*="/cdn-cgi/challenge-platform/"]').first().isVisible()) return true;
    return Boolean(session.entryStop || session.refused || session.expired || session.unsupported);
  }

  async #frame(session: OperatorSession): Promise<BrowserReply> {
    if (await this.#denied(session)) return this.#stop(session);
    const stage = session.operatorVerification ? "verification" : loginPath(new URL(session.page.url())) ? "sign_in" : "storefront";
    if (stage !== session.stage) {
      session.stage = stage;
      console.info("[emerson-operator] Stage", { id: session.id, stage, ...renderMemory() });
    }
    if (session.liveView) return { status: "operator", host: "browserbase", liveView: session.liveView,
      inputAllowed: loginPath(new URL(session.page.url())), ...(session.operatorVerification ? { verificationRequired: true } : {}),
      width: session.viewport.width, height: session.viewport.height };
    // Direct preview is confined to a verification page in the fresh browser
    // before any text entry. All credential-entry views retain password masking.
    const preview = session.operatorVerification && !session.receivedText;
    let frame = preview ? await verificationPreview(session.page) : undefined;
    if (!frame || !session.operatorVerification) {
      const masked = await session.page.screenshot({ type: "jpeg", quality: 70,
        timeout: session.operatorVerification ? 9000 : 3000,
        mask: [session.page.locator('input[type="password"]')], maskColor: "#e6ecf3" });
      frame = masked.toString("base64");
    }
    // The sign-in form can navigate or be challenged while a frame is being captured.
    if (this.#session !== session || await this.#denied(session)) return this.#stop(session);
    return { status: "operator", frame, inputAllowed: loginPath(new URL(session.page.url())),
      ...(this.#browserbase ? { host: "browserbase" } : {}),
      ...(session.operatorVerification ? { verificationRequired: true } : {}),
      width: session.viewport.width, height: session.viewport.height };
  }

  async #close(session: OperatorSession) {
    if (this.#session !== session) return;
    this.#session = undefined;
    if (!session.privateLogin) console.info("[emerson-operator] End", { id: session.id, stage: session.stage,
      reason: session.expired ? "expired" : session.entryStop ?? (session.refused ? "refused" : "closed") });
    // Keep the request guard installed until a rejected page is actually closed.
    try { await session.browser.close().catch(() => undefined); await session.cleanup(); }
    finally { this.#release(); }
  }
}
