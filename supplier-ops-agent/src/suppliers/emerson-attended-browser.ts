import type { Browser, Page, Route } from "playwright";
import { EMERSON_SIGN_IN } from "./emerson-public-login-observer.ts";

export const attendedViewport = { width: 960, height: 640 };
const compactViewport = { width: 420, height: 640 };
export const attendedBrowserKeys = ["Tab", "Shift+Tab", "Enter", "Escape", "Backspace", "Delete",
  "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "Control+a"] as const;
export type BrowserInput =
  | { kind: "click"; x: number; y: number }
  | { kind: "scroll"; direction: "up" | "down" }
  | { kind: "key"; key: typeof attendedBrowserKeys[number] }
  | { kind: "text"; text: string };
export type BrowserRequest = { id: string; action: "open"; viewport: "wide" | "compact" }
  | { id: string; action: "view" | "handoff" | "close" }
  | { id: string; action: "input"; input: BrowserInput };
export type BrowserStatus = "operator" | "handed_off" | "closed" | "blocked" | "busy" | "unavailable"
  | "sign_in_incomplete" | "account_mismatch";
export type BrowserReply = { status: BrowserStatus; frame?: string; inputAllowed?: boolean; width?: number; height?: number };
type Confirm = (browser: Browser, page: Page) => Promise<"handed_off" | "sign_in_incomplete" | "account_mismatch" | "blocked" | "unavailable">;

const origin = new URL(EMERSON_SIGN_IN).origin;
const operatorPaths = new Set(["/login", "/login/", "/", "/shop", "/shop/"]);
const loginPath = (url: URL) => url.pathname === "/login" || url.pathname === "/login/";
const blockedText = /verify (?:that )?you are human|you have been blocked|access (?:has been )?denied|captcha (?:required|challenge)|just a moment/i;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

export function parseAttendedBrowserRequest(value: unknown): BrowserRequest | undefined {
  if (!isRecord(value) || typeof value.id !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.id)) return;
  const { id, action, input } = value;
  if (action === "open" && Object.keys(value).length === 3 && (value.viewport === "wide" || value.viewport === "compact"))
    return { id, action, viewport: value.viewport };
  if (Object.keys(value).length === 2 && (action === "view" || action === "handoff" || action === "close")) return { id, action };
  if (action !== "input" || Object.keys(value).length !== 3 || !isRecord(input)) return;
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
    /^[^\u0000-\u001f\u007f]{1,4}$/u.test(input.text) && Array.from(input.text).length === 1)
    return { id, action, input: { kind: "text", text: input.text } };
}
type BrowserInputKey = typeof attendedBrowserKeys[number];

type OperatorSession = {
  id: string; browser: Browser; page: Page; viewport: typeof attendedViewport; expired: boolean; refused: boolean;
  cleanup: () => Promise<void>;
};

export class EmersonAttendedBrowser {
  #session?: OperatorSession;
  #opening?: string;
  #busy = false;
  readonly #launch: () => Promise<Browser>;
  readonly #reserve: () => boolean;
  readonly #release: () => void;
  readonly #confirm: Confirm;
  readonly #durationMs: number;
  constructor(
    launch: () => Promise<Browser>,
    reserve: () => boolean,
    release: () => void,
    confirm: Confirm,
    durationMs = 180_000,
  ) {
    this.#launch = launch;
    this.#reserve = reserve;
    this.#release = release;
    this.#confirm = confirm;
    this.#durationMs = durationMs;
  }

  async handle(request: BrowserRequest): Promise<BrowserReply> {
    if (request.action === "open") return this.#open(request.id, request.viewport === "compact" ? compactViewport : attendedViewport);
    if (this.#opening === request.id) return { status: "busy" };
    const session = this.#session;
    if (!session || request.id !== session.id) return { status: "closed" };
    if (this.#busy) return { status: "busy" };
    this.#busy = true;
    try {
      if (request.action === "close") { await this.#close(session); return { status: "closed" }; }
      if (await this.#denied(session)) { await this.#close(session); return { status: "blocked" }; }
      if (request.action === "handoff") {
        if (loginPath(new URL(session.page.url()))) return { status: "sign_in_incomplete" };
        // Remove operator input before making the same page available to the job runner.
        await session.cleanup();
        await session.page.setViewportSize(attendedViewport);
        const status = await this.#confirm(session.browser, session.page);
        if (status === "handed_off") { this.#session = undefined; this.#release(); }
        else await this.#close(session);
        return { status };
      }
      if (request.action === "input" && loginPath(new URL(session.page.url()))) {
        const { input } = request;
        if (input.kind === "click") {
          if (input.x >= session.viewport.width || input.y >= session.viewport.height) return { status: "busy" };
          await session.page.mouse.click(input.x, input.y);
        }
        else if (input.kind === "key") await session.page.keyboard.press(input.key);
        else if (input.kind === "scroll") await session.page.mouse.wheel(0, input.direction === "down" ? 448 : -448);
        else await session.page.keyboard.insertText(input.text);
      }
      return await this.#frame(session);
    } catch {
      await this.#close(session);
      return { status: "unavailable" };
    } finally { this.#busy = false; }
  }

  async #open(id: string, viewport: typeof attendedViewport): Promise<BrowserReply> {
    if (this.#opening || this.#busy || this.#session || !this.#reserve()) return { status: "busy" };
    this.#opening = id;
    let browser: Browser | undefined;
    try {
      browser = await this.#launch();
      const context = await browser.newContext({ viewport, serviceWorkers: "block", acceptDownloads: false });
      const page = await context.newPage();
      await page.setViewportSize(viewport);
      const guard = (route: Route) => {
        const request = route.request(), url = new URL(request.url());
        if (request.isNavigationRequest() && request.frame() === page.mainFrame() &&
          (url.origin !== origin || !operatorPaths.has(url.pathname))) return route.abort("blockedbyclient");
        return route.fallback();
      };
      const onResponse = (response: import("playwright").Response) => {
        if (new URL(response.url()).origin === origin && response.request().isNavigationRequest() &&
          ([403, 429].includes(response.status()) || response.headers()["cf-mitigated"] === "challenge"))
          session.refused = true;
      };
      const cleanup = async () => {
        clearTimeout(timer);
        page.off("response", onResponse);
        await page.unroute("**/*", guard).catch(() => undefined);
      };
      const session = { id, browser, page, viewport, refused: false, expired: false, cleanup };
      const timer = setTimeout(() => {
        session.expired = true;
        void this.#close(session);
      }, this.#durationMs);
      timer.unref();
      this.#session = session;
      page.on("response", onResponse);
      context.on("page", opened => { if (opened !== page) void opened.close().catch(() => undefined); });
      await page.route("**/*", guard);
      await page.goto(EMERSON_SIGN_IN, { waitUntil: "domcontentloaded", timeout: 25_000 });
      return await this.#frame(session);
    } catch {
      if (this.#session?.id === id) await this.#close(this.#session);
      else { await browser?.close().catch(() => undefined); this.#release(); }
      return { status: "unavailable" };
    } finally { this.#opening = undefined; }
  }

  async #denied(session: OperatorSession) {
    if (session.refused || session.expired || session.page.isClosed()) return true;
    const url = new URL(session.page.url());
    if (url.origin !== origin || !operatorPaths.has(url.pathname)) return true;
    const heading = await session.page.title();
    if (blockedText.test(heading)) return true;
    const body = await session.page.locator("body").innerText({ timeout: 1800 }).catch(() => "");
    return blockedText.test(body) || await session.page.locator('iframe[src*="/cdn-cgi/challenge-platform/"]').first().isVisible();
  }

  async #frame(session: OperatorSession): Promise<BrowserReply> {
    if (await this.#denied(session)) { await this.#close(session); return { status: "blocked" }; }
    const frame = await session.page.screenshot({ type: "jpeg", quality: 58, timeout: 3000 });
    if (session.refused || session.expired || this.#session !== session) return { status: "closed" };
    return { status: "operator", frame: frame.toString("base64"), inputAllowed: loginPath(new URL(session.page.url())),
      width: session.viewport.width, height: session.viewport.height };
  }

  async #close(session: OperatorSession) {
    if (this.#session !== session) return;
    this.#session = undefined;
    try { await session.cleanup(); await session.browser.close().catch(() => undefined); }
    finally { this.#release(); }
  }
}
