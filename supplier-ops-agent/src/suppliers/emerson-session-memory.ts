import type { BrowserContext, Cookie, Page } from "playwright";

const origins = ["https://emersonecologics.com", "https://www.emersonecologics.com"];
const shopUrls = origins.map(origin => origin + "/shop");

export interface BrowserSession {
  readonly storefront?: string;
  current?(): boolean;
  restore(context: BrowserContext): Promise<void>;
  verified(page: Page): Promise<void>;
}

// Only the original configured header lacks domain metadata. Subsequent reads
// keep Playwright's host-only/domain, path, secure, HttpOnly and expiry fields.
export function emersonSessionCookies(cookieHeader: string) {
  return origins.flatMap(origin => cookieHeader.split(";").flatMap(raw => {
    const i = raw.indexOf("=");
    const name = raw.slice(0, i).trim(), value = raw.slice(i + 1).trim();
    return i > 0 && name && value ? [{ name, value, url: origin + "/", secure: true, sameSite: "Lax" as const }] : [];
  }));
}

function current(cookie: Cookie) {
  return cookie.expires === -1 || cookie.expires > Date.now() / 1000;
}

function inScope(cookie: Cookie, url: URL) {
  const host = cookie.domain.replace(/^\./, "");
  return (host === url.hostname || (cookie.domain === ".emersonecologics.com" && url.hostname === "www.emersonecologics.com"))
    && (url.pathname === cookie.path || url.pathname.startsWith(cookie.path.endsWith("/") ? cookie.path : cookie.path + "/"));
}

/** One instance per supplier adapter. No disk, browser profile or cross-account storage. */
export class EmersonSessionMemory {
  #seed?: string;
  #cookies?: Cookie[];
  #initialCopies = new Set<Cookie>();
  #version = 0;

  constructor(header?: string) { this.#seed = header; }
  get version() { return this.#version; }
  get available() { return Boolean(this.#seed || this.#cookies?.some(current)); }

  // The legacy HTTP catalog reader gets only the cookies applicable to this URL.
  header(destination = shopUrls[0]): string {
    const url = new URL(destination);
    if (!origins.includes(url.origin) || url.username || url.password) return "";
    return this.#seed ?? (this.#cookies ?? []).filter(c => current(c) && inScope(c, url))
      .sort((a,b) => b.path.length - a.path.length).map(c => c.name + "=" + c.value).join("; ");
  }

  // Check only names already captured by a verified read. Never adopt a
  // replacement account or unrelated browser state from an idle tab.
  async matches(page: Page): Promise<boolean> {
    const prior = this.#cookies;
    if (!prior?.length || !prior.every(current)) return false;
    const actual = (await page.context().cookies(shopUrls)).filter(c => prior.some(p => p.name === c.name));
    return prior === this.#cookies && actual.length === prior.length && prior.every(p => actual.some(c =>
      c.name === p.name && c.domain === p.domain && c.path === p.path && c.value === p.value &&
      !c.partitionKey && c.secure === p.secure && c.httpOnly === p.httpOnly && current(c)));
  }

  reset(header: string) {
    this.#seed = header;
    this.#cookies = undefined;
    this.#initialCopies.clear();
    this.#version++;
  }

  // Read after acquiring the serialized browser, so a preceding inventory
  // lookup can rotate the sign-in while the cart is waiting in the queue.
  browser(loginHeader?: string): BrowserSession {
    let version = this.#version;
    let verifiedVersion: number | undefined;
    return {
      current: () => verifiedVersion === this.#version && this.available,
      restore: async context => {
        version = this.#version;
        await context.addCookies(this.#cookies?.filter(current) ?? emersonSessionCookies(this.#seed ?? ""));
      },
      verified: async page => {
        verifiedVersion = undefined;
        if (version !== this.#version || !origins.includes(new URL(page.url()).origin)) return;
        const source = loginHeader ? emersonSessionCookies(loginHeader) : this.#cookies ?? emersonSessionCookies(this.#seed ?? "");
        const names = new Set(source.map(c => c.name));
        if (!names.size) return;
        const verifiedUrl = page.url();
        const cookies = await page.context().cookies(shopUrls);
        if (version !== this.#version || verifiedUrl !== page.url()) return;
        // Only follow existing sign-in names. Never adopt unrelated browser
        // storage, third-party cookies or a new cart/shipping identifier.
        const scoped = cookies.filter(c => names.has(c.name) && !c.partitionKey && current(c)
          && ["emersonecologics.com", "www.emersonecologics.com"].includes(c.domain.replace(/^\./, ""))
          && c.path.startsWith("/") && shopUrls.some(url => inScope(c, new URL(url)))
          && c.value && !/[;\r\n]/.test(c.value));
        // A configured header starts as two host-only copies. Chromium
        // keeps those when the supplier sets a domain cookie with the same
        // name. Retire only unchanged copies that we introduced ourselves.
        const initial = new Set<Cookie>();
        const next = scoped.filter(c => {
          if (loginHeader || c.domain.startsWith(".") || c.path !== "/" || c.httpOnly ||
              !c.secure || c.expires !== -1 || c.sameSite !== "Lax") return true;
          const unchanged = this.#seed
            ? source.some(s => s.name === c.name && s.value === c.value)
            : [...this.#initialCopies].some(s => s.name === c.name && s.value === c.value && s.domain === c.domain);
          if (!unchanged) return true;
          if (scoped.some(other => other.name === c.name && other.path === c.path &&
              other.domain.startsWith(".") && inScope(other, new URL("https://" + c.domain + "/shop")))) return false;
          initial.add(c);
          return true;
        });
        if (next.reduce((size, c) => size + c.name.length + c.value.length + 3, 0) > 64_000) return;
        this.#seed = undefined;
        this.#initialCopies = initial;
        this.#cookies = next;
        verifiedVersion = ++this.#version;
      },
    };
  }
}
