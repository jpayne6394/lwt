import type { Browser } from "playwright";
import { launchBrowserbaseAttended } from "./browserbase-attended.ts";

export type SupplierBrowserMode = "managed" | "portable" | "managed-attended" | "browserbase-attended";
type BrowserLaunchStage = "queue" | "load_playwright" | "load_portable" | "extract_portable" | "launch";
export type BrowserLaunchFailure = "busy" | "timeout" | "binary_busy" | "binary_missing" | "permission_denied"
  | "missing_dependency" | "resource_unavailable" | "browser_closed" | "other";

export class SupplierBrowserLaunchError extends Error {
  readonly stage: BrowserLaunchStage;
  readonly category: BrowserLaunchFailure;
  constructor(stage: BrowserLaunchStage, category: BrowserLaunchFailure) {
    super(`Supplier browser startup failed (${stage}/${category})`);
    this.name = "SupplierBrowserLaunchError";
    this.stage = stage;
    this.category = category;
  }
}

/** The original launch error may contain process arguments or URLs; only this closed category is emitted. */
export function browserLaunchFailure(error: unknown): BrowserLaunchFailure {
  if (!(error instanceof Error)) return "other";
  const code = "code" in error ? error.code : undefined;
  if (code === "ETXTBSY" || /text file busy/i.test(error.message)) return "binary_busy";
  if (code === "ENOENT" || /executable.*does(?:n.t| not) exist|input directory.*does not exist/i.test(error.message)) return "binary_missing";
  if (code === "EACCES" || /permission denied/i.test(error.message)) return "permission_denied";
  if (code === "ERR_MODULE_NOT_FOUND" || /cannot find (?:module|package)|error while loading shared libraries/i.test(error.message)) return "missing_dependency";
  if (["ENOMEM", "EAGAIN", "ENOSPC"].includes(String(code)) || /out of memory|cannot allocate memory|insufficient resources/i.test(error.message)) return "resource_unavailable";
  if (error.name === "TimeoutError" || /timed? out|timeout/i.test(error.message)) return "timeout";
  if (/target.*closed|browser.*closed|browser.*exited|process.*exited/i.test(error.message)) return "browser_closed";
  return "other";
}

function startupFailure(stage: BrowserLaunchStage, error: unknown, mode = supplierBrowserMode()): SupplierBrowserLaunchError {
  const failure = error instanceof SupplierBrowserLaunchError ? error : new SupplierBrowserLaunchError(stage, browserLaunchFailure(error));
  console.warn("[supplier-browser] startup failed", { stage: failure.stage, category: failure.category,
    mode, platform: process.platform, architecture: process.arch });
  return failure;
}

export function supplierBrowserMode(platform = process.platform): SupplierBrowserMode {
  return platform === "linux" ? "portable" : "managed";
}

// Render's existing attended Chromium shares a 512 MB instance with the worker.
// Retain the standard renderer isolation and network/verification behavior.
export const attendedChromiumArgs = [
  "--disable-gpu",
  "--renderer-process-limit=2",
  "--num-raster-threads=1",
  "--js-flags=--max-old-space-size=128 --max-semi-space-size=4",
];

// Let a verified tab stay open only while this launcher has no other jobs.
// A new job always gets an isolated process after the idle one closes.
type OnIdle = (dispose: () => void) => (() => void) | undefined;
const idleSlots = new WeakMap<Browser, OnIdle>();
export function offerIdleBrowser(browser: Browser, dispose: () => void) {
  return idleSlots.get(browser)?.(dispose);
}

/** One browser process at a time, including startup prewarming; callers retain isolated contexts. */
export function createSerializedSupplierBrowserLauncher(launch: (mode?: SupplierBrowserMode) => Promise<Browser>, queueTimeoutMs = 45_000): (mode?: SupplierBrowserMode) => Promise<Browser> {
  let previous = Promise.resolve();
  let waiting = 0;
  let releaseIdle: (() => void) | undefined;
  return async (mode) => {
    let release!: () => void;
    const available = previous;
    const occupied = new Promise<void>((resolve) => { release = resolve; });
    previous = available.then(() => occupied);
    waiting++;
    releaseIdle?.();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([available, new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new SupplierBrowserLaunchError("queue", "busy")), queueTimeoutMs);
      })]);
    } catch (error) {
      release();
      throw startupFailure("queue", error, mode);
    } finally { clearTimeout(timeout); waiting--; }
    let browser: Browser;
    try { browser = await launch(mode); }
    catch (error) { release(); throw error; }
    let closing: Promise<void> | undefined;
    let closeStarted = false;
    let closeSettled = false;
    // A crashed process must not permanently hold the queue; ordinary close waits for actual cleanup.
    let ownIdle: (() => void) | undefined;
    browser.once("disconnected", () => {
      ownIdle?.();
      if (!closeStarted || closeSettled) release();
    });
    const lease = new Proxy(browser, { get(target, property) {
      if (property === "close") return (...args: Parameters<Browser["close"]>) => {
        if (!closing) {
          closeStarted = true;
          closing = (async () => {
            try { await target.close(...args); }
            finally { closeSettled = true; if (!target.isConnected()) release(); }
          })();
        }
        return closing;
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    idleSlots.set(lease, dispose => {
      if (waiting || releaseIdle || closeStarted || !browser.isConnected()) return;
      ownIdle = releaseIdle = dispose;
      return () => {
        if (ownIdle === dispose) ownIdle = undefined;
        if (releaseIdle === dispose) releaseIdle = undefined;
      };
    });
    return lease;
  };
}

async function launchBrowserProcess(mode = supplierBrowserMode()): Promise<Browser> {
  let stage: BrowserLaunchStage = "load_playwright";
  try {
    if (process.env.RENDER === "true") process.env.PLAYWRIGHT_BROWSERS_PATH = "0";
    const { chromium: playwrightChromium } = await import("playwright");
    if (mode !== "portable") {
      stage = "launch";
      // Match the full managed browser installed at build time. No alternate
      // executable, identity changes or automatic fallback on refusal.
      return await playwrightChromium.launch({ channel: "chromium", headless: true, timeout: 45_000,
        ...(mode === "managed-attended" ? { args: attendedChromiumArgs } : {}) });
    }
    stage = "load_portable";
    const { default: portableChromium } = await import("@sparticuz/chromium");
    stage = "extract_portable";
    // Serialize the whole lifetime, not only this call: executablePath may see another extraction's partial file.
    const executablePath = await portableChromium.executablePath();
    stage = "launch";
    return await playwrightChromium.launch({ args: portableChromium.args, executablePath, headless: true, timeout: 45_000 });
  } catch (error) {
    throw startupFailure(stage, error, mode);
  }
}

const serializedLaunch = createSerializedSupplierBrowserLauncher(launchBrowserProcess);
const serializedBrowserbase = createSerializedSupplierBrowserLauncher(() => launchBrowserbaseAttended());
export async function launchSupplierBrowser(): Promise<Browser> { return serializedLaunch(); }

export function launchEmersonBrowserRuntime(): Promise<Browser> {
  return serializedLaunch(process.env.RENDER === "true" ? "managed" : supplierBrowserMode());
}

export function launchEmersonAttendedBrowserRuntime(): Promise<Browser> {
  // A local inventory browser must not evict a verified off-host order tab.
  if (process.env.LWT_EMERSON_BROWSER_HOST === "browserbase") return serializedBrowserbase("browserbase-attended");
  return serializedLaunch(process.env.RENDER === "true" ? "managed-attended" : supplierBrowserMode());
}

/**
 * Extracts and starts the supplier browser so the first protected supplier
 * read does not have to pay the full portable-Chromium startup cost.
 */
export async function prewarmSupplierBrowser(
  launchBrowser: typeof launchSupplierBrowser = launchSupplierBrowser,
): Promise<void> {
  const browser = await launchBrowser();
  await browser.close();
}

/**
 * Starts browser prewarming without delaying the HTTP listener. Public catalog
 * reads do not use Chromium, so a slow or failed prewarm must not keep the
 * service unhealthy. Protected reads still launch the browser on demand.
 */
export function startSupplierBrowserPrewarm(
  launchBrowser: typeof launchSupplierBrowser = launchSupplierBrowser,
  onError: (error: unknown) => void = () => {
    console.warn("Supplier browser prewarm failed; protected reads will retry on demand.");
  },
): void {
  void prewarmSupplierBrowser(launchBrowser).catch(onError);
}
