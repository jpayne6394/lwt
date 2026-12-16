import assert from "node:assert/strict";
import test from "node:test";
import type { Browser, Page } from "playwright";
import { signInEmersonWithCredentials, readRenderedEmersonCatalog, EmersonSessionExpiredError, createEmersonAccountVerifier,
  EmersonCatalogSupplierAdapter, EMERSON_AUTH_PROGRESS_STAGES, emersonLoginPageErrorCategory } from "../src/suppliers/emerson-catalog-adapter.ts";
import { SupplierAdapterError, SupplierLoginPageRefusal } from "../src/suppliers/types.ts";

const input = { username: "private-account", password: "private-password", supplierId: "emerson-ecologics" };

function browserHarness(options: { beforeText?: string; afterText?: string; redirect?: string;
  reply?: { path: string; body?: unknown; status?: number }; challengeFrame?: boolean; checkbox?: boolean; failure?: Error; accountMarker?: boolean;
  contextFailure?: Error; navigationFailure?: Error; loginHttpStatus?: number; challengedDocument?: boolean; emptyCookies?: boolean; closeFailure?: Error;
  delayedStorefront?: boolean; currentProfile?: boolean; accountLink?: boolean; signOutLink?: boolean; signedIn?: boolean; stayOnLogin?: boolean;
  semanticLabels?: boolean; legacyFields?: boolean; emailMissing?: boolean; passwordMissing?: boolean; signInMissing?: boolean; profileText?: string;
  failureAt?: "fill_email" | "fill_password" | "press_sign_in"; emailEnabled?: boolean; emailEditable?: boolean;
  passwordEnabled?: boolean; passwordEditable?: boolean; signInEnabled?: boolean; beforeSubmitChallenge?: string;
  signInEnabledAfter?: number; signInReadinessTimeouts?: number; emailMatchesExpected?: boolean; nativeValid?: boolean; visibleDialog?: boolean;
  separateDialogText?: string; separateDialogButtons?: string[]; dialogAfterFormReady?: boolean;
  replaceAfterEmail?: boolean; resetEmailFills?: number; replaceEmailWith?: string; resetAfterPassword?: boolean;
  challengeAfterReset?: string; challengeOnFinalRead?: boolean; redirectOnFinalRead?: boolean;
  readFailureAfterEmail?: boolean; readFailuresAfterEmail?: number; changeStateAfterFailure?: boolean; fieldsUneditable?: boolean;
  initialReadinessDelayMs?: number; readinessDelayStarted?: () => void;
  dialogAfterEditableChecks?: number; dialogAfterEmail?: boolean; dialogBeforeFinalSubmit?: boolean; cookieBlocksEditing?: boolean;
  clearValuesOnCookieDismiss?: boolean; dialogRead?: Promise<string> } = {}) {
  const events: string[] = [];
  const dialogInspectionTimeouts: number[] = [];
  let pageCount = 0, storefrontChecks = 0;
  const listeners = new Map<string, (value: unknown) => void>();
  let submitted = Boolean(options.signedIn), menuOpened = false, passwordFilled = false;
  let emailValue = "", passwordValue = "", emailFills = 0, reset = false, failedAction = false;
  let valueReadsAfterEmail = 0;
  let readinessDelayed = false;
  let readinessChecks = 0;
  let editableChecks = 0, lateDialogShown = false;
  let separateDialogOpen = Boolean(options.separateDialogText) && !options.dialogAfterFormReady
    && !options.dialogAfterEditableChecks && !options.dialogAfterEmail && !options.dialogBeforeFinalSubmit;
  let url = options.signedIn ? "https://www.emersonecologics.com/shop" : "about:blank";
  const visible = (selector: string) => {
    if (selector === "body") return true;
    if (selector === "#email") return options.legacyFields !== false && !(options.replaceAfterEmail && emailFills) && !options.emailMissing;
    if (selector === "#password") return options.legacyFields !== false && !(options.replaceAfterEmail && emailFills) && !options.passwordMissing;
    if (selector === "label:Email") return Boolean(options.semanticLabels || options.replaceAfterEmail && emailFills) && !options.emailMissing;
    if (selector === "label:Password") return Boolean(options.semanticLabels || options.replaceAfterEmail && emailFills) && !options.passwordMissing;
    if (options.delayedStorefront && url.endsWith("/shop")) {
      if (selector === 'a[href="/login"]') return storefrontChecks === 1;
      if (selector === '[aria-label="Account Dropdown"]' && ++storefrontChecks === 1) {
        events.push("provisional:Sign in");
        return false;
      }
    }
    if (selector === '[aria-label="Account Dropdown"]') return submitted && !options.currentProfile && options.accountMarker !== false;
    if (selector === 'a[href="/account"]') return submitted && menuOpened && options.accountLink !== false;
    if (selector === 'a[href="/logout?scope=emerson-logout"]') return submitted && menuOpened && options.signOutLink !== false;
    return false;
  };
  const locator = (selector: string) => ({
    allInnerTexts: async () => [],
    filter: () => locator(selector),
    fill: async (value: string, settings: {timeout:number}) => {
      assert(settings.timeout > 0 && settings.timeout <= 35_000);
      assert.equal(separateDialogOpen, false, "no credential may be filled through an unresolved separate dialog");
      const email = selector === "#email" || selector === "label:Email";
      assert(email || selector === "#password" || selector === "label:Password");
      assert((visible("#email") || visible("label:Email")) && (visible("#password") || visible("label:Password")), "both fields must be ready before either fill");
      assert.equal(value, email ? input.username : input.password);
      events.push(`fill:${selector}`);
      if (options.failure && (options.failureAt ?? "fill_email") === (email ? "fill_email" : "fill_password")) { failedAction = true; throw options.failure; }
      if (email) {
        emailFills++; emailValue = value;
        if (emailFills <= (options.resetEmailFills ?? 0)) { emailValue = ""; reset = true; }
        if (options.replaceEmailWith) emailValue = options.replaceEmailWith;
        if (options.dialogAfterEmail && !lateDialogShown) { separateDialogOpen = true; lateDialogShown = true; }
      } else {
        passwordFilled = true; passwordValue = value;
        if (options.resetAfterPassword && !reset) { emailValue = ""; passwordValue = ""; reset = true; }
      }
    },
    count: async () => visible(selector) ? 1 : 0,
    isVisible: async () => visible(selector),
    isEnabled: async () => options.changeStateAfterFailure && !failedAction || (/email$/i.test(selector) ? options.emailEnabled !== false : options.passwordEnabled !== false),
    isEditable: async () => {
      editableChecks++;
      if (options.dialogAfterEditableChecks && editableChecks >= options.dialogAfterEditableChecks && !lateDialogShown) {
        separateDialogOpen = true; lateDialogShown = true;
      }
      if (options.initialReadinessDelayMs && !readinessDelayed) {
        readinessDelayed = true; options.readinessDelayStarted?.();
        await new Promise(resolve => setTimeout(resolve, options.initialReadinessDelayMs));
      }
      return !(separateDialogOpen && options.cookieBlocksEditing) && !options.fieldsUneditable && (options.changeStateAfterFailure && !failedAction || (/email$/i.test(selector) ? options.emailEditable !== false : options.passwordEditable !== false));
    },
    inputValue: async () => {
      if (!visible(selector)) throw new Error("missing observed field");
      if (emailFills) {
        valueReadsAfterEmail++;
        if (options.redirectOnFinalRead && valueReadsAfterEmail >= 8) url = "https://unapproved.invalid/login";
        if (options.readFailureAfterEmail || valueReadsAfterEmail <= (options.readFailuresAfterEmail ?? 0)) throw new Error("private read unavailable");
      }
      return /email$/i.test(selector) ? options.emailMatchesExpected === false && failedAction ? "private-edited-account" : emailValue : passwordValue;
    },
    evaluate: async () => assert.fail("authentication must not evaluate page-controlled main-world callbacks"),
    waitFor: async () => { if (!visible(selector)) throw new Error("observed field not visible"); },
    innerText: async () => submitted ? options.afterText ?? "Account" : options.challengeOnFinalRead && valueReadsAfterEmail >= 8 ? "Verify you are human"
      : reset && options.challengeAfterReset ? options.challengeAfterReset : passwordFilled && options.beforeSubmitChallenge
      ? options.beforeSubmitChallenge : options.beforeText ?? "This page is protected by reCAPTCHA, and subject to Google Privacy Policy and Terms of Service.",
    first: () => ({ isVisible: async () => visible(selector), waitFor: async () => { if (!visible(selector)) throw new Error("not visible"); } }),
    all: async () => selector === '[role="dialog"], dialog'
      ? [...(options.visibleDialog ? [dialogLocator(true)] : []), ...(separateDialogOpen ? [dialogLocator(false)] : [])]
      : options.challengeFrame ? [{ isVisible: async () => true }] : [],
  });
  function dialogLocator(loginForm: boolean) {
    return {
      isVisible: async () => loginForm ? Boolean(options.visibleDialog) : separateDialogOpen,
      locator: (selector: string) => { assert(["#email", "#password"].includes(selector)); return { count: async () => loginForm ? 1 : 0 }; },
      innerText: async (settings: { timeout: number }) => {
        assert(settings.timeout > 0 && settings.timeout <= 10_000); dialogInspectionTimeouts.push(settings.timeout);
        if (options.dialogRead) return options.dialogRead;
        return options.separateDialogText ?? "";
      },
      getByRole: (role: string, button: { name: RegExp }) => {
        assert.equal(role, "button");
        const matches = () => options.separateDialogButtons?.filter(name => button.name.test(name)) ?? [];
        return { count: async () => separateDialogOpen ? matches().length : 0, isVisible: async () => separateDialogOpen && matches().length > 0,
          click: async () => {
            assert(separateDialogOpen); assert.equal(matches().length, 1); assert(!/^Accept all$/i.test(matches()[0]));
            events.push("click:necessary-cookie-choice"); separateDialogOpen = false;
            if (options.clearValuesOnCookieDismiss) { emailValue = ""; passwordValue = ""; }
          } };
      },
      waitFor: async () => { assert.equal(separateDialogOpen, false); },
    };
  }
  const page = {
    isClosed: () => false,
    goto: async (target: string, settings?: {waitUntil:string; timeout:number}) => {
      if (target === "https://emersonecologics.com/login" && settings) assert.deepEqual(settings, {waitUntil:"domcontentloaded", timeout:60_000});
      events.push(`goto:${target}`); url = options.redirect ?? target;
      if (options.navigationFailure) throw options.navigationFailure;
      if (options.loginHttpStatus) return { status: () => options.loginHttpStatus, ok: () => options.loginHttpStatus! < 400,
        headerValue: async (name:string) => options.challengedDocument && name==="cf-mitigated" ? "challenge" : null };
    },
    url: () => url,
    locator,
    getByLabel: (label: RegExp) => {
      if (label.test("Email *")) return locator("label:Email");
      assert(label.test("Password*")); return locator("label:Password");
    },
    frameLocator: () => ({ getByRole: () => ({ isVisible: async () => Boolean(options.checkbox) }) }),
    getByRole: (role: string, settings: { name?: string | RegExp; exact?: boolean } = {}) => {
      if (settings.name === "Toggle profile account settings") return {
        isVisible: async () => submitted && Boolean(options.currentProfile),
        waitFor: async () => { if (!(submitted && options.currentProfile)) throw new Error("toggle absent"); },
        innerText: async () => options.profileText ?? "Account profile",
        click: async () => { assert(submitted && options.currentProfile); menuOpened = true; events.push("click:profile-menu"); },
      };
      assert.equal(role, "button"); assert(settings.name instanceof RegExp && settings.name.test("Sign in") && settings.name.test("Signin") && !settings.name.test("Place order"));
      return { count: async () => options.signInMissing ? 0 : 1, isVisible: async () => !options.signInMissing,
        evaluate: async () => assert.fail("failure diagnostics must not evaluate main-world callbacks"),
        isEnabled: async () => {
          if (passwordFilled) {
            readinessChecks++;
            if (options.dialogBeforeFinalSubmit && !lateDialogShown) { separateDialogOpen = true; lateDialogShown = true; }
            if (readinessChecks <= (options.signInReadinessTimeouts ?? 0)) throw Object.assign(new Error("private transient locator lookup timed out"), { name: "TimeoutError" });
            if (readinessChecks < (options.signInEnabledAfter ?? 1)) return false;
          }
          return options.signInEnabled !== false;
        },
        waitFor: async () => {
          if (options.signInMissing) throw new Error("sign-in button missing");
          if (options.dialogAfterFormReady) { events.push("form-ready"); separateDialogOpen = true; }
        },
        click: async (settings: unknown) => {
          assert.deepEqual(settings, { noWaitAfter: true, timeout: 15_000 });
          assert.equal(emailValue, input.username); assert.equal(passwordValue, input.password);
          events.push("activate:Sign in"); if (options.failure && options.failureAt === "press_sign_in") { failedAction = true; throw options.failure; }
          if (options.reply) {
            const url = "https://emersonecologics.com" + options.reply.path;
            const request = { method: () => "POST", url: () => url };
            listeners.get("request")?.(request);
            listeners.get("response")?.({ request: () => request, url: () => url, status: () => options.reply!.status ?? 200,
              headers: () => ({ "content-type": "application/json" }), json: async () => options.reply!.body ?? {} });
          }
          submitted = true; url = options.stayOnLogin ? "https://www.emersonecologics.com/login" : "https://www.emersonecologics.com/shop";
        } };
    },
    on: (event: string, callback: (value: unknown) => void) => { listeners.set(event, callback); },
    $$eval: async () => [],
  };
  const browser = {
    newContext: async () => {
      if (options.contextFailure) throw options.contextFailure;
      return { addCookies: async () => undefined, newPage: async () => { pageCount++; return page; }, cookies: async (urls: string[]) => {
      assert.deepEqual(urls, ["https://emersonecologics.com/", "https://www.emersonecologics.com/"]);
      events.push("read-verified-session");
      return options.emptyCookies ? [] : [{ domain: ".emersonecologics.com", name: "session", value: "private-renewed-cookie" },
        { domain: "attacker.invalid", name: "unrelated", value: "not-allowed" }];
    } }; },
    close: async () => { events.push("browser-closed"); if (options.closeFailure) throw options.closeFailure; },
  } as unknown as Browser;
  return { events, launch: async () => browser, pageCount: () => pageCount, page: page as unknown as Page, readinessChecks: () => readinessChecks, dialogInspectionTimeouts };
}

test("a completed supplier verification resumes the submitted login in the same browser", async () => {
  const options = { afterText: "Enter verification code" };
  const harness = browserHarness(options);
  const held: boolean[] = [];
  const header = await signInEmersonWithCredentials({ ...input, observe(event) {
    held.push(event.open);
    if (event.open) options.afterText = "Account";
  } }, harness.launch);
  assert.deepEqual(held, [true, false]);
  assert.equal(harness.pageCount(), 1);
  assert.equal(header, "session=private-renewed-cookie");
  assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
  assert.deepEqual(harness.events.slice(-2), ["read-verified-session", "browser-closed"]);
});

test("routine Emerson login uses only the observed form and returns the verified supplier-scoped session", async () => {
  const harness = browserHarness();
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "fill:#email", "fill:#password",
    "activate:Sign in", "read-verified-session", "browser-closed"]);
  assert.doesNotMatch(JSON.stringify(harness.events), /private|cart|checkout|payment|order/);
});

test("semantic Email*/Password* labels work when the legacy field IDs are absent", async () => {
  const harness = browserHarness({ semanticLabels: true, legacyFields: false });
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "fill:label:Email", "fill:label:Password",
    "activate:Sign in", "read-verified-session", "browser-closed"]);
});

test("a form replaced after email entry is reacquired by its visible semantic fields before password entry", async () => {
  const harness = browserHarness({ replaceAfterEmail: true });
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "fill:#email", "fill:label:Password",
    "activate:Sign in", "read-verified-session", "browser-closed"]);
});

test("one proven pre-submit empty-field reset is normally refilled, verified, and submitted exactly once", async () => {
  for (const options of [{ resetEmailFills: 1 }, { resetAfterPassword: true }]) {
    const harness = browserHarness(options);
    assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
    assert.equal(harness.events.filter(event => event === "fill:#email").length, 2);
    assert.equal(harness.events.filter(event => event === "fill:#password").length, options.resetAfterPassword ? 2 : 1);
    assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
  }
});

test("a second reset or different nonempty email stops without another refill or any submission", async context => {
  context.mock.method(console, "warn", () => undefined);
  for (const options of [{ resetEmailFills: 2 }, { replaceEmailWith: "different-private-account" }]) {
    const harness = browserHarness(options);
    await assert.rejects(signInEmersonWithCredentials(input, harness.launch), SupplierAdapterError);
    assert.equal(harness.events.filter(event => event === "fill:#email").length, options.resetEmailFills ? 2 : 1);
    assert.equal(harness.events.some(event => event.startsWith("activate:") || event === "fill:#password"), false);
  }
});

test("a challenge appearing after a reset blocks recovery before any credential refill", async context => {
  context.mock.method(console, "warn", () => undefined);
  const harness = browserHarness({ resetEmailFills: 1, challengeAfterReset: "Enter verification code" });
  await assert.rejects(signInEmersonWithCredentials(input, harness.launch), (error: unknown) => error instanceof SupplierAdapterError && error.kind === "two_factor_required");
  assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "fill:#email", "browser-closed"]);
});

test("a transient field-read timeout is observed again without refilling or submitting twice", async () => {
  const harness = browserHarness({ readFailuresAfterEmail: 2 });
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.equal(harness.events.filter(event => event.startsWith("fill:")).length, 2);
  assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
});

test("measured slow initial readiness shares one 45-second preparation budget and still submits once", async context => {
  context.mock.method(console, "info", () => undefined); context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  for (const delay of [23_000, 35_000]) {
    let started!: () => void, settled = false;
    const ready = new Promise<void>(resolve => { started = resolve; });
    const harness = browserHarness({ initialReadinessDelayMs: delay, readinessDelayStarted: started });
    const pending = signInEmersonWithCredentials(input, harness.launch).finally(() => { settled = true; });
    await ready; context.mock.timers.tick(delay);
    for (let tick = 0; tick < 20 && !settled; tick++) { await new Promise(resolve => setImmediate(resolve)); context.mock.timers.tick(250); }
    assert.equal(await pending, "session=private-renewed-cookie");
    assert.equal(harness.events.filter(event => event.startsWith("fill:")).length, 2);
    assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
  }
});

test("expired initial readiness stops before any fill stage, credential entry, or submission", async context => {
  const stages: string[] = [];
  context.mock.method(console, "info", (label: unknown, value: unknown) => { if (label === "[supplier-auth-progress]") stages.push(JSON.parse(value as string).stage); });
  context.mock.method(console, "warn", () => undefined); context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const harness = browserHarness({ initialReadinessDelayMs: 90_000, readinessDelayStarted: started });
  const pending = assert.rejects(signInEmersonWithCredentials(input, harness.launch), SupplierAdapterError);
  await ready; context.mock.timers.tick(90_000); await pending;
  assert.equal(harness.events.some(event => /^(?:fill:|activate:)/.test(event)), false);
  assert.equal(stages.some(stage => stage === "fill_email" || stage === "fill_password" || stage === "press_sign_in"), false);
});

test("a challenge or unapproved redirect during final readback blocks the sole submission", async context => {
  context.mock.method(console, "warn", () => undefined);
  for (const options of [{ challengeOnFinalRead: true }, { redirectOnFinalRead: true }]) {
    const harness = browserHarness(options);
    await assert.rejects(signInEmersonWithCredentials(input, harness.launch), SupplierAdapterError);
    assert.equal(harness.events.filter(event => event.startsWith("fill:")).length, 2);
    assert.equal(harness.events.some(event => event.startsWith("activate:")), false);
  }
});

test("unreadable or uneditable fields remain unknown and never trigger a refill or submission", async context => {
  context.mock.method(console, "warn", () => undefined); context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  for (const options of [{ readFailureAfterEmail: true }, { fieldsUneditable: true }]) {
    const harness = browserHarness(options), pending = assert.rejects(signInEmersonWithCredentials(input, harness.launch), SupplierAdapterError);
    for (let tick = 0; tick < 200; tick++) { await new Promise(resolve => setImmediate(resolve)); context.mock.timers.tick(250); }
    await pending;
    assert.equal(harness.events.filter(event => event === "fill:#email").length, options.fieldsUneditable ? 0 : 1);
    assert.equal(harness.events.some(event => event.startsWith("activate:") || event === "fill:#password"), false);
  }
});

test("one recognized necessary-only cookie choice precedes either credential fill, including ordinary ToS links", async (context) => {
  const logs: unknown[][] = [];
  context.mock.method(console, "info", (...args: unknown[]) => { logs.push(args); });
  for (const button of ["Reject", "Reject all", "Reject optional cookies", "Use necessary cookies only", "Accept necessary cookies"]) {
    const harness = browserHarness({ separateDialogText: "We use cookies. Privacy Policy and Terms of Service. private-dialog-content",
      separateDialogButtons: [button, "Accept all"], dialogAfterFormReady: true });
    assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
    const choice = harness.events.indexOf("click:necessary-cookie-choice");
    assert(choice > harness.events.indexOf("form-ready") && choice < harness.events.indexOf("fill:#email"));
    assert.equal(harness.events.filter(event => event === "click:necessary-cookie-choice").length, 1);
    assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
  }
  const dialogLogs = logs.filter(args => args[0] === "[supplier-auth-dialog]").map(args => JSON.parse(args[1] as string));
  assert.equal(dialogLogs.length, 5);
  for (const record of dialogLogs) {
    assert.deepEqual(Object.keys(record).sort(), ["buttonClass", "category"]);
    assert.equal(record.category, "cookie_privacy");
    assert(["reject", "reject_all", "reject_optional", "necessary_only", "accept_necessary"].includes(record.buttonClass));
  }
  assert.doesNotMatch(JSON.stringify(logs), /private|Privacy Policy|Terms of Service|Accept all|Reject all/);
});

test("the observed late privacy popup uses exact Reject once before email/password or the sole submission", async context => {
  context.mock.method(console, "info", () => undefined);
  for (const timing of [{ dialogAfterEditableChecks: 2 }, { dialogAfterEmail: true }, { dialogBeforeFinalSubmit: true }]) {
    const harness = browserHarness({ separateDialogText: "Why do we use cookies and other tracking technologies? Personalized marketing. Privacy Statement.",
      separateDialogButtons: ["Preference Center, Opens the preference center dialog", "Reject", "Accept All"], ...timing });
    assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
    assert.equal(harness.events.filter(event => event === "click:necessary-cookie-choice").length, 1);
    assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
    assert(harness.events.indexOf("click:necessary-cookie-choice") < harness.events.indexOf("activate:Sign in"));
    if (timing.dialogAfterEditableChecks) assert(harness.events.indexOf("click:necessary-cookie-choice") < harness.events.indexOf("fill:#email"));
    if (timing.dialogAfterEmail) assert(harness.events.indexOf("click:necessary-cookie-choice") < harness.events.indexOf("fill:#password"));
  }
});

test("a positively blocking late cookie popup is rejected without waiting out editable readiness, then cleared email recovers once", async context => {
  context.mock.method(console, "info", () => undefined);
  const harness = browserHarness({ separateDialogText: "Why do we use cookies and other tracking technologies?",
    separateDialogButtons: ["Reject", "Accept All"], dialogAfterEmail: true, cookieBlocksEditing: true, clearValuesOnCookieDismiss: true });
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.equal(harness.events.filter(event => event === "click:necessary-cookie-choice").length, 1);
  assert.equal(harness.events.filter(event => event === "fill:#email").length, 2);
  assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
});

test("unknown, challenge and explicit legal dialogs never get dismissed or receive credentials", async (context) => {
  context.mock.method(console, "info", () => undefined); context.mock.method(console, "warn", () => undefined);
  for (const text of ["Please confirm your account details", "Verify you are human", "Enter verification code",
    "Cookies: I agree to the terms of service", "You must accept our reseller agreement"]) {
    const harness = browserHarness({ separateDialogText: text, separateDialogButtons: ["Reject all"] });
    await assert.rejects(signInEmersonWithCredentials(input, harness.launch), SupplierAdapterError);
    assert.equal(harness.events.some(event => /^(?:click:|fill:|activate:)/.test(event)), false);
    assert.equal(harness.events.at(-1), "browser-closed");
  }
  const unsupportedChoice = browserHarness({ separateDialogText: "We use cookies", separateDialogButtons: ["Accept all"] });
  await assert.rejects(signInEmersonWithCredentials(input, unsupportedChoice.launch), SupplierAdapterError);
  assert.equal(unsupportedChoice.events.some(event => /^(?:click:|fill:|activate:)/.test(event)), false);
});

test("the observed email/password login-form dialog is not mistaken for a separate overlay", async () => {
  const harness = browserHarness({ visibleDialog: true });
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.equal(harness.events.includes("click:necessary-cookie-choice"), false);
  assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
});

test("ordinary login and diagnostics require no main-world evaluate callback", async () => {
  const harness = browserHarness();
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.deepEqual(harness.dialogInspectionTimeouts, []);
  assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
  assert.equal(harness.events.filter(event => event.startsWith("fill:")).length, 2);
});

test("an unresolved dialog inspection fails bounded as unknown, and a late result cannot click or enter credentials", async context => {
  const logs: unknown[][] = [];
  context.mock.method(console, "warn", (...args: unknown[]) => { logs.push(args); });
  context.mock.method(console, "info", (...args: unknown[]) => { logs.push(args); });
  context.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  let release!: (text: string) => void, settled = false;
  const dialogRead = new Promise<string>(resolve => { release = resolve; });
  const harness = browserHarness({ separateDialogText: "Why do we use cookies and other tracking technologies?",
    separateDialogButtons: ["Reject", "Accept All"], dialogRead });
  const pending = assert.rejects(signInEmersonWithCredentials(input, harness.launch),
    (error: unknown) => error instanceof SupplierAdapterError && error.authIssue === "login_form_unavailable").then(() => { settled = true; });
  for (let tick = 0; tick < 60 && !settled; tick++) { await new Promise(resolve => setImmediate(resolve)); context.mock.timers.tick(250); }
  assert(settled, "inspection plus failure diagnostics must finish within their actual read deadlines"); await pending;
  assert.equal(harness.events.at(-1), "browser-closed");
  assert.equal(harness.events.some(event => /^(?:fill:|click:|activate:)/.test(event)), false);
  release("Why do we use cookies? private-untrusted-dialog-content");
  await new Promise(resolve => setImmediate(resolve)); context.mock.timers.tick(10_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(harness.events.some(event => /^(?:fill:|click:|activate:)/.test(event)), false);
  assert.doesNotMatch(JSON.stringify(logs), /private-untrusted-dialog-content|private-account|private-password/);
});

test("a disabled sign-in button cannot receive Enter even when visible and both fields filled", async (context) => {
  context.mock.method(console, "warn", () => undefined);
  const harness = browserHarness({ signInEnabled: false });
  await assert.rejects(signInEmersonWithCredentials(input, harness.launch),
    (error: unknown) => error instanceof SupplierAdapterError && error.authIssue === "login_form_unavailable");
  assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "fill:#email", "fill:#password", "browser-closed"]);
});

test("brief post-fill validation disablement waits for positive readiness and submits Enter exactly once", async () => {
  const harness = browserHarness({ signInEnabledAfter: 3 });
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.equal(harness.readinessChecks(), 3);
  assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
  assert.equal(harness.events.filter(event => event.startsWith("fill:")).length, 2);
});

test("a transient readiness lookup timeout is observed again without refilling or resubmitting", async () => {
  const harness = browserHarness({ signInReadinessTimeouts: 1 });
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.equal(harness.readinessChecks(), 2);
  assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
  assert.equal(harness.events.filter(event => event.startsWith("fill:")).length, 2);
});

test("a challenge appearing during form entry stops before the single initial keyboard submission", async (context) => {
  context.mock.method(console, "warn", () => undefined);
  const harness = browserHarness({ beforeSubmitChallenge: "Verify you are human" });
  await assert.rejects(signInEmersonWithCredentials(input, harness.launch),
    (error: unknown) => error instanceof SupplierAdapterError && error.kind === "verification_required");
  assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "fill:#email", "fill:#password", "browser-closed"]);
});

test("both fields and the observed sign-in button must be ready before any credential is filled", async (context) => {
  context.mock.method(console, "warn", () => undefined);
  for (const missing of [{ emailMissing: true }, { passwordMissing: true }, { signInMissing: true }]) {
    const harness = browserHarness({ semanticLabels: true, ...missing });
    await assert.rejects(signInEmersonWithCredentials(input, harness.launch),
      (error: unknown) => error instanceof SupplierAdapterError && error.authIssue === "login_form_unavailable");
    assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "browser-closed"]);
  }
});

test("failure-only form diagnostics log fixed structure and path classes, never private page text or query values", async (context) => {
  const logs: unknown[][] = [];
  context.mock.method(console, "warn", (...args: unknown[]) => { logs.push(args); });
  const harness = browserHarness({ semanticLabels: true, legacyFields: false, passwordMissing: true,
    redirect: "https://www.emersonecologics.com/login?account=private-account&token=private-cookie",
    beforeText: "private-account private-password private-cookie" });
  await assert.rejects(signInEmersonWithCredentials(input, harness.launch));
  assert.equal(logs.length, 1);
  assert.deepEqual(logs[0], ["[supplier-auth] Emerson sign-in failed", {
    phase: "login_form_unavailable", errorKind: "login_failed", operation: "readiness", failureCategory: "other",
    pageKind: "login", bodyLength: "private-account private-password private-cookie".length, bodyPresent: true,
    emailMatchesExpected: null, passwordMatchesExpected: null, emailNativeValidity: null, passwordNativeValidity: null,
    signInState: null, visibleDialog: false, dialogCategory: "none", dialogButtonClass: "none", pageErrorCategory: "none",
    emailLabelPresent: true, passwordLabelPresent: false, legacyEmailPresent: false, legacyPasswordPresent: false,
    signInButtonPresent: true, emailFieldVisible: true, passwordFieldVisible: false, signInButtonVisible: true,
    emailEnabled: false, emailEditable: false, passwordEnabled: false, passwordEditable: false, signInEnabled: false,
  }]);
  assert.doesNotMatch(JSON.stringify(logs), /private|https:|token=|account=/);
  logs.length = 0;
  await signInEmersonWithCredentials(input, browserHarness().launch);
  assert.equal(logs.length, 0, "success must not emit failure diagnostics");
});

test("progress traces contain only closed stages and elapsed times, never credential or provider content", async (context) => {
  const logs: unknown[][] = [];
  context.mock.method(console, "info", (...args: unknown[]) => { logs.push(args); });
  const harness = browserHarness({ redirect: "https://www.emersonecologics.com/login?private-token=private-cookie" });
  await signInEmersonWithCredentials(input, harness.launch);
  await readRenderedEmersonCatalog("https://www.emersonecologics.com/shop?private-token=private-cookie", "session=private-cookie", input.supplierId, browserHarness({ signedIn: true }).launch);
  const adapter = new EmersonCatalogSupplierAdapter({ id: input.supplierId, name: "Emerson", mode: "website", brands: [], notes: "" }, {
    cookieHeader: "session=private-cookie", renderCatalogImpl: async (url) => ({ responseUrl: url, records: [] }),
  });
  assert.equal((await adapter.verifyAuthentication()).status, "connected");
  const records = logs.map(args => {
    assert.equal(args[0], "[supplier-auth-progress]"); assert.equal(args.length, 2); assert.equal(typeof args[1], "string");
    const record = JSON.parse(args[1] as string);
    assert.deepEqual(Object.keys(record).sort(), ["elapsedMs", "flow", "stage"]);
    assert(["authentication", "session_probe", "saved_login"].includes(record.flow));
    assert((EMERSON_AUTH_PROGRESS_STAGES as readonly string[]).includes(record.stage));
    assert(Number.isSafeInteger(record.elapsedMs) && record.elapsedMs >= 0);
    return record;
  });
  assert(records.some(record => record.flow === "saved_login" && record.stage === "press_sign_in"));
  assert(records.some(record => record.flow === "session_probe" && record.stage === "browser_close"));
  assert(records.some(record => record.flow === "authentication" && record.stage === "complete"));
  assert.doesNotMatch(JSON.stringify(logs), /private|https|username|password=|cookie|token|Account/);
});

test("post-submit diagnostics expose equality/overlay observations without unbounded validity or focus evaluation", async (context) => {
  const logs: unknown[][] = [];
  context.mock.method(console, "info", () => undefined);
  context.mock.method(console, "warn", (...args: unknown[]) => { logs.push(args); });
  const harness = browserHarness({ failureAt: "press_sign_in", failure: new Error("private provider timeout"), emailMatchesExpected: false,
    nativeValid: false, visibleDialog: true, beforeText: "Something went wrong private-account private-password" });
  await assert.rejects(signInEmersonWithCredentials(input, harness.launch), SupplierAdapterError);
  assert.equal(logs.length, 1);
  const record = logs[0][1] as Record<string, unknown>;
  assert.equal(record.emailMatchesExpected, false); assert.equal(record.passwordMatchesExpected, true);
  assert.equal(record.emailNativeValidity, null); assert.equal(record.passwordNativeValidity, null);
  assert.equal(record.signInState, null);
  assert.equal(record.visibleDialog, true); assert.equal(record.pageErrorCategory, "generic_provider_error");
  assert.doesNotMatch(JSON.stringify(logs), /private|Something went wrong|https:/);
  for (const [text, category] of [["Invalid credentials private-password", "credentials_rejected"], ["Please enter a valid email address", "field_validation"],
    ["Enter verification code", "two_factor_required"], ["Verify you are human", "verification_required"],
    ["This page is protected by reCAPTCHA", "none"]]) assert.equal(emersonLoginPageErrorCategory(text), category);
});

test("original action failures retain exact controlled operation and category before error sanitization", async (context) => {
  const logs: unknown[][] = [];
  context.mock.method(console, "warn", (...args: unknown[]) => { logs.push(args); });
  const failure = (message: string, name = "Error") => Object.assign(new Error(`private-password private-account ${message}`), { name });
  for (const [failureAt, error, category] of [
    ["fill_email", failure("Element is not editable"), "element_not_editable"],
    ["fill_password", failure("locator.fill timed out", "TimeoutError"), "timeout"],
    ["press_sign_in", failure("another element intercepts pointer events", "TimeoutError"), "pointer_intercepted"],
    ["fill_password", failure("Element is detached from the DOM", "TimeoutError"), "element_detached"],
    ["press_sign_in", failure("Target page, context or browser has been closed"), "page_closed"],
    ["fill_email", failure("unexpected provider message"), "other"],
  ] as const) {
    logs.length = 0;
    const harness = browserHarness({ failure: error, failureAt });
    await assert.rejects(signInEmersonWithCredentials(input, harness.launch),
      (error: unknown) => error instanceof SupplierAdapterError && error.authIssue === "login_form_unavailable");
    assert.equal(logs.length, 1);
    const data = logs[0][1] as Record<string, unknown>;
    assert.equal(data.operation, failureAt);
    assert.equal(data.failureCategory, category);
    assert.equal(data.emailEnabled, true); assert.equal(data.emailEditable, true);
    assert.equal(data.passwordEnabled, true); assert.equal(data.passwordEditable, true); assert.equal(data.signInEnabled, true);
    assert.doesNotMatch(JSON.stringify(logs), /private|https:|locator\.fill|intercepts pointer/);
    assert.equal(harness.events.filter((event) => event === "activate:Sign in").length, failureAt === "press_sign_in" ? 1 : 0);
  }
});

test("failed action diagnostics report enabled/editable state without reading credential values", async (context) => {
  const logs: unknown[][] = [];
  context.mock.method(console, "warn", (...args: unknown[]) => { logs.push(args); });
  const failure = Object.assign(new Error("private-provider timeout"), { name: "TimeoutError" });
  const harness = browserHarness({ failure, failureAt: "press_sign_in", emailEnabled: true, emailEditable: false,
    passwordEnabled: false, passwordEditable: false, signInEnabled: true, changeStateAfterFailure: true });
  await assert.rejects(signInEmersonWithCredentials(input, harness.launch));
  const data = logs[0][1] as Record<string, unknown>;
  assert.equal(data.operation, "press_sign_in"); assert.equal(data.failureCategory, "timeout");
  assert.equal(data.emailEnabled, true); assert.equal(data.emailEditable, false);
  assert.equal(data.passwordEnabled, false); assert.equal(data.passwordEditable, false); assert.equal(data.signInEnabled, true);
  assert.doesNotMatch(JSON.stringify(logs), /private|value|password=/);
});

test("current Emerson profile menu proves the renewed account using both exact account and sign-out links", async () => {
  const harness = browserHarness({ currentProfile: true });
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "fill:#email", "fill:#password",
    "activate:Sign in", "click:profile-menu", "read-verified-session", "browser-closed"]);
});

test("reusable-session reader uses the same current profile-menu account proof", async () => {
  const harness = browserHarness({ currentProfile: true, signedIn: true });
  const result = await readRenderedEmersonCatalog("https://www.emersonecologics.com/shop", "private-cookie", input.supplierId, harness.launch);
  assert.deepEqual(result, { responseUrl: "https://www.emersonecologics.com/shop", records: [] });
  assert.deepEqual(harness.events, ["goto:https://www.emersonecologics.com/shop", "click:profile-menu", "browser-closed"]);
});

test("a profile toggle without both current account links never authenticates or repeatedly toggles", async () => {
  for (const missing of [{ accountLink: false }, { signOutLink: false }, { accountLink: false, signOutLink: false }]) {
    const harness = browserHarness({ currentProfile: true, signedIn: true, ...missing });
    const verifyAccount = createEmersonAccountVerifier(harness.page, input.supplierId);
    assert.equal(await verifyAccount(), false);
    assert.equal(await verifyAccount(), false);
    assert.deepEqual(harness.events, ["click:profile-menu"]);
  }
});

test("the observed undefined profile placeholder fails closed even when generic menu links exist", async () => {
  const harness = browserHarness({ currentProfile: true, signedIn: true, profileText: "undefined\nundefined" });
  const verifyAccount = createEmersonAccountVerifier(harness.page, input.supplierId);
  assert.equal(await verifyAccount(), false);
  assert.equal(await verifyAccount(), false);
  assert.deepEqual(harness.events, []);
});

test("login pages cannot verify through stale header markers and no logout/account/order link is followed", async () => {
  for (const currentProfile of [true, false]) {
    const harness = browserHarness({ currentProfile, signedIn: true, redirect: "https://www.emersonecologics.com/login" });
    await harness.page.goto("https://emersonecologics.com/login");
    assert.equal(await createEmersonAccountVerifier(harness.page, input.supplierId)(), false);
    assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login"]);
  }
});

test("actual challenges still take precedence over current and legacy account markers", async () => {
  for (const [afterText, kind] of [["Enter verification code", "two_factor_required"], ["Complete the CAPTCHA", "verification_required"]] as const) {
    for (const currentProfile of [true, false]) {
      const harness = browserHarness({ currentProfile, signedIn: true, afterText });
      await assert.rejects(createEmersonAccountVerifier(harness.page, input.supplierId)(),
        (error: unknown) => error instanceof SupplierAdapterError && error.kind === kind);
      assert.deepEqual(harness.events, []);
    }
  }
});

test("visible supplier CAPTCHA task or checkbox stops before credentials or clicks", async () => {
  for (const options of [{ challengeFrame: true }, { checkbox: true }, { beforeText: "Verify you are human" }]) {
    const harness = browserHarness(options);
    await assert.rejects(signInEmersonWithCredentials(input, harness.launch),
      (error: unknown) => error instanceof SupplierAdapterError && error.kind === "verification_required");
    assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "browser-closed"]);
  }
});

test("supplier MFA after normal sign-in is handed off without reading a session or repeating the submission", async () => {
  const harness = browserHarness({ afterText: "Enter verification code", accountMarker: false });
  await assert.rejects(signInEmersonWithCredentials(input, harness.launch),
    (error: unknown) => error instanceof SupplierAdapterError && error.kind === "two_factor_required");
  assert.equal(harness.events.filter((event) => event === "activate:Sign in").length, 1);
  assert.equal(harness.events.includes("read-verified-session"), false);
  assert.equal(harness.events.at(-1), "browser-closed");
});

test("rejected credentials and browser errors never expose private provider text", async () => {
  for (const options of [{ afterText: "Invalid credentials private-account", accountMarker: false },
    { failure: new Error("private-password and private-cookie from provider") }]) {
    const harness = browserHarness(options);
    await assert.rejects(signInEmersonWithCredentials(input, harness.launch), (error: unknown) => {
      assert(error instanceof SupplierAdapterError); assert.equal(error.kind, "login_failed");
      assert.equal(error.authIssue, "afterText" in options ? "credentials_rejected" : "login_form_unavailable");
      assert.doesNotMatch(error.message, /private/); return true;
    });
    assert.equal(harness.events.includes("read-verified-session"), false);
    assert.equal(harness.events.at(-1), "browser-closed");
  }
});

test("launch, browser context, navigation and session failures have distinct safe diagnostic reasons", async () => {
  const privateError = new Error("private-password private-cookie https://private.invalid/account");
  const launchFailure = async (): Promise<Browser> => { throw privateError; };
  for (const invoke of [
    () => signInEmersonWithCredentials(input, launchFailure),
    () => readRenderedEmersonCatalog("https://www.emersonecologics.com/shop", "private-cookie", input.supplierId, launchFailure),
  ]) {
    await assert.rejects(invoke(), (error: unknown) => {
      assert(error instanceof SupplierAdapterError);
      assert.equal(error.authIssue, "browser_launch_failed");
      assert.doesNotMatch(JSON.stringify(error), /private/);
      return true;
    });
  }
  for (const [options, issue] of [
    [{ contextFailure: privateError }, "browser_context_failed"],
    [{ navigationFailure: privateError }, "supplier_page_unavailable"],
    [{ failure: privateError, closeFailure: privateError }, "login_form_unavailable"],
    [{ emptyCookies: true }, "renewed_session_unverified"],
  ] as const) {
    const harness = browserHarness(options);
    await assert.rejects(signInEmersonWithCredentials(input, harness.launch), (error: unknown) => {
      assert(error instanceof SupplierAdapterError); assert.equal(error.authIssue, issue);
      assert.doesNotMatch(error.message, /private|https:/); return true;
    });
    assert.equal(harness.events.at(-1), "browser-closed");
  }
});

test("a missing post-login account marker does not falsely claim credentials were rejected", async (context) => {
  const harness = browserHarness({ afterText: "Welcome", accountMarker: false });
  let reads = 0;
  context.mock.method(Date, "now", () => !harness.events.includes("activate:Sign in") ? 0 : reads++ === 0 ? 0 : 20_000);
  await assert.rejects(signInEmersonWithCredentials(input, harness.launch), (error: unknown) => {
    assert(error instanceof SupplierAdapterError); assert.equal(error.authIssue, "login_confirmation_missing"); return true;
  });
  assert.equal(harness.events.filter((event) => event === "activate:Sign in").length, 1);
  assert.equal(harness.events.includes("read-verified-session"), false);
});

test("redirected login never types credentials into an unapproved host or purchasing route", async () => {
  for (const redirect of ["https://attacker.invalid/login", "https://www.emersonecologics.com/checkout", "https://www.emersonecologics.com/cart"]) {
    const harness = browserHarness({ redirect });
    await assert.rejects(signInEmersonWithCredentials(input, harness.launch), SupplierAdapterError);
    assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "browser-closed"]);
  }
});

function publicCatalogHarness(options: { visibleSignIn: boolean; pageText?: string; pendingMarkers?: boolean; loginUrl?: boolean }) {
  let closed = false;
  const waits: string[] = [];
  const page = {
    goto: async () => undefined,
    url: () => `https://www.emersonecologics.com/${options.loginUrl ? "login" : "shop"}`,
    locator: (selector: string) => {
      const locator: any = {
      filter: () => locator,
      first: () => ({ waitFor: async () => {
        waits.push(selector);
        if (selector === 'a[href="/login"]:visible' && options.visibleSignIn) return;
        if (options.pendingMarkers && selector === '[aria-label="Account Dropdown"]') return new Promise(() => undefined);
        throw new Error("marker absent");
      }, isVisible: async () => false }),
      innerText: async () => options.pageText ?? "This page is protected by reCAPTCHA.",
      all: async () => selector === 'a[href="/login"]'
        ? [{ isVisible: async () => options.visibleSignIn, innerText: async () => "Sign in" }] : [],
      }; return locator;
    },
    frameLocator: () => ({ getByRole: () => ({ isVisible: async () => false }) }),
    getByRole: () => ({ waitFor: async () => {
      waits.push("current-profile");
      if (options.pendingMarkers) return new Promise(() => undefined);
      throw new Error("current toggle absent");
    }, isVisible: async () => false }),
  };
  const browser = { newContext: async () => ({ addCookies: async () => undefined, newPage: async () => page }),
    close: async () => { closed = true; } } as unknown as Browser;
  return { launch: async () => browser, isClosed: () => closed, waits };
}

test("public /shop with a positive visible Sign in /login link proves session expiry", async () => {
  const harness = publicCatalogHarness({ visibleSignIn: true });
  await assert.rejects(readRenderedEmersonCatalog("https://www.emersonecologics.com/shop", "private-session", input.supplierId, harness.launch), EmersonSessionExpiredError);
  assert.equal(harness.isClosed(), true);
});

test("positive signed-out evidence ends observation without waiting for absent account markers", async () => {
  const harness = publicCatalogHarness({ visibleSignIn: true, pendingMarkers: true });
  await assert.rejects(readRenderedEmersonCatalog("https://www.emersonecologics.com/shop", "private-session", input.supplierId, harness.launch), EmersonSessionExpiredError);
  assert(harness.waits.includes('a[href="/login"]:visible'));
  assert.equal(harness.isClosed(), true);
});

test("an explicit login redirect never waits for impossible authenticated markers", async () => {
  const harness = publicCatalogHarness({ visibleSignIn: true, loginUrl: true });
  await assert.rejects(readRenderedEmersonCatalog("https://www.emersonecologics.com/shop", "private-session", input.supplierId, harness.launch), EmersonSessionExpiredError);
  assert.deepEqual(harness.waits, []);
  assert.equal(harness.isClosed(), true);
});

test("absent account marker alone or a hidden Sign in link does not prove an expired session", async () => {
  const harness = publicCatalogHarness({ visibleSignIn: false });
  await assert.rejects(readRenderedEmersonCatalog("https://www.emersonecologics.com/shop", "private-session", input.supplierId, harness.launch),
    (error: unknown) => error instanceof SupplierAdapterError && error.kind === "parse_failed"
      && error.authIssue === "existing_session_unverified" && !(error instanceof EmersonSessionExpiredError));
});

test("a real challenge takes precedence over the public Sign in expiry evidence", async () => {
  const harness = publicCatalogHarness({ visibleSignIn: true, pageText: "Enter verification code" });
  await assert.rejects(readRenderedEmersonCatalog("https://www.emersonecologics.com/shop", "private-session", input.supplierId, harness.launch),
    (error: unknown) => error instanceof SupplierAdapterError && error.kind === "two_factor_required" && !(error instanceof EmersonSessionExpiredError));
});

test("a declined login document cannot receive saved credentials", async () => {
  const harness = browserHarness({ loginHttpStatus: 403 });
  await assert.rejects(signInEmersonWithCredentials(input, harness.launch),
    (error: unknown) => error instanceof SupplierAdapterError && error.authIssue === "challenge_required");
  assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "browser-closed"]);
});

test("a challenge-marked document with HTTP 200 and visible fields must never receive credentials",async ()=>{
  const harness=browserHarness({loginHttpStatus:200,challengedDocument:true});
  await assert.rejects(signInEmersonWithCredentials(input,harness.launch),{kind:"verification_required"});
  assert.deepEqual(harness.events,["goto:https://emersonecologics.com/login","browser-closed"]);
});

test("a verification refusal in a normal HTTP 200 sign-in response stops before any catalog or cart access", async () => {
  const harness = browserHarness({ stayOnLogin: true, reply: { path: "/login", body: { errors: [{ message: "verification required: recaptcha" }] } } });
  await assert.rejects(signInEmersonWithCredentials(input, harness.launch),
    (error: unknown) => error instanceof SupplierAdapterError && error.authIssue === "challenge_required");
  assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
  assert.equal(harness.events.some(event => /shop|read-verified-session/.test(event)), false);
});

test("a successful reply can prove the account in the same storefront when the form stays open", async ctx => {
  let now = Date.now();
  ctx.mock.method(Date, "now", () => now += 700);
  const harness = browserHarness({ stayOnLogin: true, reply: { path: "/login" } });
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
  assert.equal(harness.pageCount(), 1, "verification must stay within the worker's memory limit");
  assert.deepEqual(harness.events.filter(event => event.startsWith("goto:")), [
    "goto:https://emersonecologics.com/login", "goto:about:blank", "goto:https://www.emersonecologics.com/shop",
  ]);
});

test("visible submit feedback is classified on the login screen before leaving it", async ctx => {
  for (const [afterText, issue] of [
    ["Your password has expired. Reset your password before signing in.", "login_confirmation_missing"],
    ["This account has been temporarily locked.", "challenge_required"],
    ["Your email or password is incorrect.", "credentials_rejected"],
    ["The security check failed. Please try again.", "challenge_required"],
    ["Something went wrong. Please try again.", "login_confirmation_missing"],
  ] as const) {
    await ctx.test(issue + " " + afterText.split(" ")[1], async () => {
      const harness = browserHarness({ stayOnLogin: true, afterText, reply: { path: "/login" } });
      await assert.rejects(signInEmersonWithCredentials(input, harness.launch), (error: unknown) =>
        error instanceof SupplierAdapterError && error.authIssue === issue);
      assert.equal(harness.events.filter(event => event === "activate:Sign in").length, 1);
      assert.equal(harness.events.some(event => /shop|read-verified-session/.test(event)), false);
    });
  }
});

test("a provisional public link after credential submission waits for the account without resubmission", async ctx => {
  let now = Date.now();
  ctx.mock.method(Date, "now", () => now += harness.events.includes("activate:Sign in") ? 5_000 : 500);
  const harness = browserHarness({ delayedStorefront: true, stayOnLogin: true, reply: { path: "/login" } });
  assert.equal(await signInEmersonWithCredentials(input, harness.launch), "session=private-renewed-cookie");
  assert.deepEqual(harness.events.filter(event => /Sign in|read-verified-session/.test(event)),
    ["activate:Sign in", "provisional:Sign in", "read-verified-session"]);
  assert.equal(harness.pageCount(), 1);
});

test("the same refused login document explains stock and cart holds without another supplier request", async () => {
  for (const status of [403, 429] as const) {
    const harness = browserHarness({ loginHttpStatus: status });
    let now = Date.parse("2026-12-15T21:05:16Z");
    const adapter = new EmersonCatalogSupplierAdapter({id:"emerson-ecologics", name:"Emerson", mode:"website", brands:[], notes:""}, {
      username:input.username, password:input.password, nowImpl:() => now, launchCartBrowserImpl:harness.launch,
    });
    const refused = (err: unknown) => err instanceof SupplierLoginPageRefusal && err.status === status;
    await assert.rejects(adapter.lookupProduct("DY0007"), refused);
    const observations: unknown[] = [];
    now += 30_000;
    assert.equal(await adapter.inspectSavedSession(event => observations.push(event)), "challenge_required");
    assert.equal(await adapter.testCart(undefined, event => observations.push(event)), "challenge_required");
    await assert.rejects(adapter.lookupProduct("DY0001"), refused);
    assert.deepEqual(observations, Array(2).fill({notice:status === 403 ? "access_denied" : "too_many_attempts",
      observedAt:"2026-12-15T21:05:16.000Z", expiresAt:"2026-12-15T21:05:16.000Z", open:false}));
    now += 5 * 60_000;
    assert.equal(await adapter.inspectSavedSession(), "saved_session_missing");
    assert.deepEqual(harness.events, ["goto:https://emersonecologics.com/login", "browser-closed"]);
  }
});
