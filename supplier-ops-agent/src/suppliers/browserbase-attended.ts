import type { Browser } from "playwright";

const origin = "https://api.browserbase.com";
const timeoutSeconds = 600;
const freeMinutes = 60;
const marginMinutes = 1;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const operatorView = Symbol("Browserbase operator view");

export async function browserbaseOperatorView(browser: Browser): Promise<string> {
  const read = (browser as Browser & { [operatorView]?: () => Promise<string> })[operatorView];
  if (!read) throw new BrowserbaseStartError("browserbase_unavailable");
  return read();
}

export type BrowserbaseStatus = "browserbase_setup_required" | "browserbase_quota_unavailable"
  | "browserbase_quota_exhausted" | "browserbase_busy" | "browserbase_unavailable";

export class BrowserbaseStartError extends Error {
  readonly status: BrowserbaseStatus;
  constructor(status: BrowserbaseStatus) {
    super(status);
    this.name = "BrowserbaseStartError";
    this.status = status;
  }
}

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};

function settings(env: NodeJS.ProcessEnv) {
  const { BROWSERBASE_API_KEY: apiKey, BROWSERBASE_PROJECT_ID: projectId,
    LWT_EMERSON_BROWSERBASE_CONTEXT_ID: contextId, LWT_EMERSON_BROWSERBASE_FREE_APPROVED: approved } = env;
  // The usage API does not identify the billing plan. Enable this only after
  // the operator has verified the free account and its project in Browserbase.
  if (approved !== "1" || !apiKey || !/^[A-Za-z0-9_-]{20,512}$/.test(apiKey) ||
      !projectId || !uuid.test(projectId) || (contextId && !uuid.test(contextId)))
    throw new BrowserbaseStartError("browserbase_setup_required");
  return { apiKey, projectId, contextId };
}

function providerSocket(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (url.protocol === "wss:" && url.hostname.endsWith(".browserbase.com") &&
        !url.port && !url.username && !url.password && !url.hash) return url.href;
  } catch { /* An invalid provider response is never a connection target. */ }
}

async function connectBrowser(endpoint: string) {
  const { chromium } = await import("playwright");
  return chromium.connectOverCDP(endpoint, { timeout: 14_000 });
}

export async function launchBrowserbaseAttended(options: {
  env?: NodeJS.ProcessEnv; request?: typeof fetch; connect?: (endpoint: string) => Promise<Browser>;
} = {}): Promise<Browser> {
  const { apiKey, projectId, contextId } = settings(options.env ?? process.env);
  const request = options.request ?? fetch;
  const headers = { "x-bb-api-key": apiKey, "content-type": "application/json" };
  async function call(path: string, body?: Record<string, unknown>) {
    const response = await request(origin + path, {
      method: body ? "POST" : "GET", headers, redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(body ? 12_000 : 7_000), ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) throw new BrowserbaseStartError("browserbase_setup_required");
      if (response.status === 402) throw new BrowserbaseStartError("browserbase_quota_exhausted");
      if (response.status === 429) throw new BrowserbaseStartError("browserbase_busy");
      throw new BrowserbaseStartError(body ? "browserbase_unavailable" : "browserbase_quota_unavailable");
    }
    return response;
  }

  try {
    const [usage, pending, running] = await Promise.all([
      call(`/v1/projects/${projectId}/usage`).then(response => response.json()).then(object),
      call("/v1/sessions?status=PENDING").then(response => response.json()),
      call("/v1/sessions?status=RUNNING").then(response => response.json()),
    ]);
    if (typeof usage.browserMinutes !== "number" || !Number.isSafeInteger(usage.browserMinutes) ||
        usage.browserMinutes < 0 || !Array.isArray(pending) || !Array.isArray(running))
      throw new BrowserbaseStartError("browserbase_quota_unavailable");
    if (pending.length || running.length) throw new BrowserbaseStartError("browserbase_busy");
    if (usage.browserMinutes + timeoutSeconds / 60 + marginMinutes > freeMinutes)
      throw new BrowserbaseStartError("browserbase_quota_exhausted");
  } catch (error) {
    if (error instanceof BrowserbaseStartError) throw error;
    throw new BrowserbaseStartError("browserbase_quota_unavailable");
  }

  let sessionId: string | undefined;
  const release = async () => {
    if (sessionId) await call(`/v1/sessions/${sessionId}`, { projectId, status: "REQUEST_RELEASE" }).catch(() => undefined);
  };
  try {
    const created = object(await (await call("/v1/sessions", {
      projectId, timeout: timeoutSeconds, keepAlive: false, proxies: false,
      browserSettings: { size: "regular", solveCaptchas: false, advancedStealth: false, verified: false, recordSession: false, logSession: false,
        ...(contextId ? { context: { id: contextId, persist: true } } : {}) },
    })).json());
    if (created.projectId === projectId && typeof created.id === "string" && uuid.test(created.id)) sessionId = created.id;
    const endpoint = providerSocket(created.connectUrl);
    if (!sessionId || !endpoint) throw new BrowserbaseStartError("browserbase_unavailable");
    const browser = await (options.connect ?? connectBrowser)(endpoint);
    const readOperatorView = async () => {
      const response = object(await (await call(`/v1/sessions/${sessionId}/debug?expiresIn=480`)).json());
      const pages = response.pages;
      // Expose only the one operator tab. The browser-wide debug and CDP
      // endpoints can also see private tabs and must stay on the server.
      const value = Array.isArray(pages) && pages.length === 1 ? object(pages[0]).debuggerFullscreenUrl : undefined;
      if (typeof value === "string" && value.length <= 2048) {
        const url = new URL(value);
        if (url.protocol === "https:" && url.hostname.endsWith(".browserbase.com") &&
            !url.port && !url.username && !url.password) {
          url.searchParams.set("navbar", "false");
          return url.href;
        }
      }
      throw new BrowserbaseStartError("browserbase_unavailable");
    };
    let closing: Promise<void> | undefined;
    return new Proxy(browser, { get(target, property) {
      if (property === operatorView) return readOperatorView;
      if (property === "close") return (...args: Parameters<Browser["close"]>) => {
        closing ??= Promise.allSettled([target.close(...args), release()]).then(() => undefined);
        return closing;
      };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  } catch (error) {
    await release();
    if (error instanceof BrowserbaseStartError) throw error;
    throw new BrowserbaseStartError("browserbase_unavailable");
  }
}
