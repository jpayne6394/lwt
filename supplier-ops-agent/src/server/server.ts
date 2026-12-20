import { redeemProductReview } from "../shopify/reviewed-product-draft.ts";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { validEmersonCartTestTicket } from "./emerson-cart-ticket.ts";
import { createEmersonPreparationHandoff } from "./emerson-preparation-handoff.ts";
import { EMERSON_ACCESS_MS } from "../suppliers/emerson-verified-shop.ts";
import { parseAttendedBrowserRequest, type BrowserRequest, type BrowserReply } from "../suppliers/emerson-attended-browser.ts";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { URL } from "node:url";
import { redeemInventoryAudit, inventoryWriterStatus } from "../shopify/synapse-inventory-apply.ts";

import type { AlertService } from "../alerts/alert-service.ts";
import { buildIntelligenceExport, type IntelligenceExportFormat, type IntelligenceExportKind } from "../agents/intelligenceExportService.ts";
import type { IntelligenceService } from "../agents/intelligenceService.ts";
import type { IntelligenceRunType } from "../agents/intelligenceTypes.ts";
import type { AgentMemoryService } from "../memory/memory-service.ts";
import type { SupplierOpsRepository } from "../storage/repository.ts";
import type { SupplierConfig } from "../suppliers/types.ts";
import { SupplierLoginPageRefusal, isSupplierAuthIssue, type SupplierAuthIssue, type SupplierConnectionCheck } from "../suppliers/types.ts";
import type { SupplierProduct } from "../domain/types.ts";
import type { SupplierAuthConfiguration } from "../suppliers/auth-diagnostics.ts";
import { renderAdminPage } from "./admin-ui.ts";
import { parseSupplierCartPrepareCommand, cartPrepareReceipt, safeCartPrepareReceipt,
  type SupplierCartPrepareCommand, type SupplierCartPrepareReceipt } from "../suppliers/cart-preparation.ts";
import { readEmersonEntry, projectEmersonEntry, observePublicEmersonLogin, projectPublicLoginObservation, type EmersonPublicLoginObservation } from "../suppliers/emerson-public-login-observer.ts";

type CartTestStatus = import("../suppliers/emerson-cart-adapter.ts").CartTestStatus;
type ObserveSignIn = import("../suppliers/emerson-session-view.ts").ObserveSignIn;
type SignInObservation = import("../suppliers/emerson-session-view.ts").SignInObservation;
type CurrentCart = import("../suppliers/emerson-cart-adapter.ts").CurrentEmersonCart;
type EmersonReviewResult = import("../suppliers/emerson-cart-adapter.ts").EmersonReviewResult;
type CartAction = "start" | "status" | "inspect" | "inspect_status" | "verify_access" | "access_status" | "read_cart" | "read_cart_status";
function observationKey(id: string, action: CartAction) {
  if (action === "read_cart" || action === "read_cart_status") return "current:" + id;
  if (action === "verify_access" || action === "access_status") return "access:" + id;
  return action === "inspect" || action === "inspect_status" ? "inspect:" + id : id;
}
type InspectionResult = import("../suppliers/emerson-session-view.ts").SavedEmersonSessionStatus | "auth_required" | "credentials_rejected";
type CartPhoto = import("../suppliers/emerson-cart-adapter.ts").EmptyCartPhoto;
type TestCartOnce = (id: string, action: CartAction) => CartTestStatus | InspectionResult | CurrentCart | "running" | "busy" | "unrecorded";

// These opaque IDs are generated or authenticated by Synapse. Neither an
// operator session nor a supplier credential can be resumed by this path.
type ConfirmedOwner = { owner: string; checkId: string };
type BrowserCommand = { request: BrowserRequest; binding?: ConfirmedOwner; review?: true }
  | { resumeOwner: string } | { reviewStatus: string } | { reviewOwner: string };
type ReviewAccountCheck = "handed_off" | "closed" | "busy" | "blocked" | "sign_in_incomplete"
  | "account_mismatch" | "identity_unconfirmed" | "unavailable" | "entry_denied" | "entry_challenge"
  | "entry_rate_limited" | "entry_unavailable" | "unsupported_sign_in" | "configuration_mismatch"
  | "browserbase_setup_required" | "browserbase_quota_unavailable" | "browserbase_quota_exhausted"
  | "browserbase_busy" | "browserbase_unavailable";
const reviewAccountChecks = new Set<string>(["handed_off", "closed", "busy", "blocked", "sign_in_incomplete",
  "account_mismatch", "identity_unconfirmed", "unavailable", "entry_denied", "entry_challenge", "entry_rate_limited",
  "entry_unavailable", "unsupported_sign_in", "configuration_mismatch", "browserbase_setup_required",
  "browserbase_quota_unavailable", "browserbase_quota_exhausted", "browserbase_busy", "browserbase_unavailable"]);
type ReviewBrowserReply = { status: "review_running" | "review_missing" } |
  { status: "review_complete"; accountVerified: boolean; accountCheck: ReviewAccountCheck; checkedAt: string; result: EmersonReviewResult };
type WorkerBrowserReply = BrowserReply | ReviewBrowserReply | { status: "handed_off"; checkId: string; proofId: string; remainingMs: number };
type PrivateCheck = { action: "saved" | "recheck"; binding?: ConfirmedOwner; status: BrowserReply["status"] };
const opaqueId = (x: unknown): x is string => typeof x === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(x);

function readBrowserCommand(raw: unknown): BrowserCommand | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { owner, checkId, ...core } = raw as Record<string,unknown>;
  if (core.action === "resume") {
    if (!opaqueId(core.id) || Object.keys(raw).length !== 2) return;
    return { resumeOwner: core.id };
  }
  if (core.action === "review_status") {
    if (!opaqueId(core.id) || Object.keys(raw).length !== 2) return;
    return { reviewStatus: core.id };
  }
  if (core.action === "review_latest") {
    if (!opaqueId(core.id) || Object.keys(raw).length !== 2) return;
    return { reviewOwner: core.id };
  }
  const review = core.action === "handoff_review" || core.action === "saved_review";
  const request = parseAttendedBrowserRequest(core.action === "saved_review" ? { ...core, action: "saved" }
    : review ? { ...core, action: "handoff" } : core);
  if (!request) return;
  if (!review && owner === undefined && checkId === undefined && request.action !== "recheck") return { request };
  if ((request.action !== "saved" && request.action !== "handoff" && request.action !== "recheck")
      || !opaqueId(owner) || !opaqueId(checkId)) return;
  return { request, binding: {owner, checkId}, ...(review ? { review: true } : {}) };
}

export type ServerContext = {
  repository: SupplierOpsRepository;
  suppliers: SupplierConfig[];
  alerts: AlertService;
  runNow: (dryRun: boolean) => Promise<void>;
  checkConnections?: () => Promise<SupplierConnectionCheck[]>;
  lookupSupplierProduct?: (input: { supplierKey: string; supplierSku: string; productPath?: string }) => Promise<SupplierProduct | null>;
  searchCatalog?: (supplierKey: string, query: string, path?: string) => Promise<{total:number;products:unknown[]} | null>;
  shopifyApiKey?: string;
  memoryService?: AgentMemoryService;
  intelligenceService?: IntelligenceService;
  internalDashboardPassword?: string;
  internalDashboardAuthRequired?: boolean;
  supplierRunToken?: string;
  supplierReadToken?: string;
  supplierCartPrepareToken?: string;
  emersonConfiguration?: (expected: string) => {
    usernameConfigured: boolean; passwordConfigured: boolean; accountMatches: boolean;
    sessionAvailable: boolean; renewalPending: boolean; cooldown: boolean;
  } | null;
  verifyEmersonAccess?: (observe: ObserveSignIn) => Promise<InspectionResult>;
  emersonAttendedBrowser?: (request: BrowserRequest) => Promise<BrowserReply>;
  emersonSavedReviewBrowser?: (id: string) => Promise<BrowserReply>;
  emersonSessionUsable?: () => boolean;
  prepareAttendedEmersonReview?: () => Promise<EmersonReviewResult>;
  emersonBrowserParked?: () => boolean;
  inspectCurrentEmersonCart?: () => Promise<CurrentCart>;
  inspectEmersonAccount?: (observe: ObserveSignIn) => Promise<InspectionResult>;
  testEmersonCart?: (capture: (photo: CartPhoto) => void, observe: ObserveSignIn) => Promise<CartTestStatus>;
  readEmersonEntry?: typeof readEmersonEntry;
  observePublicEmersonLogin?: () => Promise<EmersonPublicLoginObservation>;
  prepareSupplierCart?: (command: SupplierCartPrepareCommand) => Promise<SupplierCartPrepareReceipt | null>;
  sourceRevision?: string;
  checkSupplierAuthentication?: (supplierKey: string) => Promise<{
    configuration: SupplierAuthConfiguration;
    status: SupplierConnectionCheck["status"];
    accountAuthenticated: boolean;
    checkedAt: string;
    authIssue?: SupplierAuthIssue;
  } | null>;
};

export type StartServerOptions = {
  port: number;
  host?: string;
};

const lastEntryCheck = new WeakMap<ServerContext, number>();
const lastConfigurationCheck = new WeakMap<ServerContext, number>();

export function startServer(context: ServerContext, options: StartServerOptions) {
  const parked = () => context.emersonBrowserParked?.() === true;
  const cartHandoff = createEmersonPreparationHandoff();
  const preparations = new Map<string, Promise<{ fingerprint: string; receipt: SupplierCartPrepareReceipt }>>();
  let lastPublicObservation = -Infinity, observingPublicLogin = false;
  const observePublicLoginOnce = async (): Promise<EmersonPublicLoginObservation | null> => {
    if (parked() || observingPublicLogin || Date.now() - lastPublicObservation < 60_000) return null;
    lastPublicObservation = Date.now(); observingPublicLogin = true;
    try { return projectPublicLoginObservation(await (context.observePublicEmersonLogin ?? observePublicEmersonLogin)()); }
    finally { observingPublicLogin = false; }
  };
  let preparing = false;
  const prepareOnce = async (command: SupplierCartPrepareCommand): Promise<SupplierCartPrepareReceipt> => {
    const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, canonical(item)])) : value;
    const requestHash = createHash("sha256").update(JSON.stringify(canonical(command))).digest("hex");
    const existing = preparations.get(command.commandId);
    if (existing) {
      const previous = await existing;
      return previous.fingerprint === requestHash ? previous.receipt : cartPrepareReceipt(command, "blocked", "source_changed");
    }
    // No eviction: a process may refuse new work, never forget a mutation and replay it.
    if (preparing || cleanupPending || preparations.size >= 1000 || (command.supplierKey === "emerson-ecologics" && parked()))
      return cartPrepareReceipt(command, "blocked", "worker_unavailable");
    lastEmpty = undefined;
    preparing = true;
    const pending = (async () => {
      let receipt: SupplierCartPrepareReceipt;
      try {
        const result = await context.prepareSupplierCart?.(command);
        receipt = result ? safeCartPrepareReceipt(result, command) : cartPrepareReceipt(command, "blocked", "unsupported_supplier");
      } catch { receipt = cartPrepareReceipt(command, "unknown", "outcome_unknown"); }
      finally { preparing = false; }
      return { fingerprint: requestHash, receipt };
    })();
    preparations.set(command.commandId, pending);
    return (await pending).receipt;
  };
  // Keep only the latest successful image; operation statuses retain their original lifetime.
  let latestPhoto: { id: string; photo: CartPhoto; expires: number } | undefined;
  const readPhoto = (id: string) => {
    if (latestPhoto && Date.now() >= latestPhoto.expires) latestPhoto = undefined;
    return latestPhoto?.id === id ? latestPhoto.photo : undefined;
  };
  const observations = new Map<string, SignInObservation>();
  const cartTests = new Map<string, CartTestStatus | InspectionResult | CurrentCart | "running">();
  let cleanupPending = false;
  let nextAccountCheck = 0;
  // After expiry only the original binding can authorize a new check of a parked tab.
  let lastProof: { key: string; until: number; binding?: ConfirmedOwner } | undefined;
  let lastEmpty: { key: string; until: number } | undefined;
  const currentUntil = (id:string) => lastEmpty?.key === "current:" + id && lastProof?.key === "access:" + id
    ? new Date(Math.min(lastProof.until, lastEmpty.until)).toISOString() : undefined;
  function proofCurrent(id: string) {
    return lastProof?.key === "access:" + id && Date.now() < lastProof.until && !parked() && context.emersonSessionUsable?.() !== false;
  }
  // Opening the panel and confirming the account start different clocks.
  // Reserve the original seat's tab through the latter, even while a stock
  // read has borrowed the tab and the browser temporarily reports busy.
  const hasBoundBrowser = () => Boolean(lastProof?.binding && Date.now() < lastProof.until);
  const testCartOnce: TestCartOnce = (id, action) => {
    const inspecting = action === "inspect" || action === "inspect_status";
    const verifying = action === "verify_access" || action === "access_status";
    const key = observationKey(id, action);
    const previous = cartTests.get(key);
    if (previous === "account_verified" && verifying && !proofCurrent(id)) {
      return "unrecorded";
    }
    if (previous === "cart_empty_now" && (!proofCurrent(id) || lastEmpty?.key !== key || Date.now() >= lastEmpty.until)) return "unrecorded";
    if (previous) return previous;
    if (action === "status" || action === "inspect_status" || action === "access_status" || action === "read_cart_status") return "unrecorded";
    if (preparing || cartTests.size >= 1000) return "busy";
    if (action === "read_cart") {
      const inspect = context.inspectCurrentEmersonCart;
      // Same authenticated seat, org, connection version and fresh proof. Never accept a delegated start/status ticket.
      if (!inspect || !proofCurrent(id) || !context.emersonSessionUsable?.()) return "cart_unconfirmed";
      preparing = true;
      cartTests.set(key, "running");
      void Promise.resolve().then(inspect).catch(() => "cart_unconfirmed" as const).then(result => {
        const empty = result === "cart_empty_now" && proofCurrent(id);
        if (empty) {
          lastEmpty = { key, until: Date.now() + 60_000 };
          cleanupPending = false;
        }
        cartTests.set(key, empty ? "cart_empty_now" : result === "existing_cart" ||
          result === "mfa_required" || result === "challenge_required" ? result : "cart_unconfirmed");
      }).finally(() => { preparing = false; });
      return "running";
    }
    if (hasBoundBrowser() || parked()) return "busy";
    const observe: ObserveSignIn = value => observations.set(key, value);
    if (inspecting || verifying) {
      // This action is independent of the test and never consumes a staged cart.
      // Keep the account lock across the provider's own approval wait.
      const check = verifying ? context.verifyEmersonAccess : context.inspectEmersonAccount;
      if (!check) return "unavailable";
      if (verifying) {
        // A missing cleanup receipt blocks writes, not the account proof needed to inspect it.
        if (Date.now() < nextAccountCheck) return "busy";
        lastProof = undefined;
        lastEmpty = undefined;
        nextAccountCheck = Date.now() + 5 * 60_000;
      }
      preparing = true;
      cartTests.set(key, "running");
      void Promise.resolve().then(() => check(observe)).catch(() => "unavailable" as const)
        .then(result => {
          // A past prompt must not obscure a later verified account or stay actionable on failure.
          const prompt = observations.get(key);
          if (result === "account_verified") {
            observations.delete(key);
            if (verifying) lastProof = { key, until: Date.now() + 5 * 60_000 };
          }
          else if (prompt?.open) observations.set(key, { ...prompt, open: false });
          cartTests.set(key, result);
          preparing = false;
        });
      return "running";
    }
    if (cleanupPending) return "busy";
    if (!context.testEmersonCart) return "unavailable";
    lastEmpty = undefined;
    preparing = true;
    cartTests.set(id, "running");
    let photo: CartPhoto | undefined;
    void Promise.resolve().then(() => context.testEmersonCart!(value => { photo = value; }, observe)).catch(() => "cleanup_unverified" as const)
      .then(result => {
        if (result === "passed" && photo) latestPhoto = { id, photo, expires: Date.now() + 30 * 60_000 };
        cartTests.set(id, result);
        cleanupPending = result === "cleanup_unverified";
        preparing = false;
      });
    return "running";
  };
  // Recovery reads can only return status. A replay in this worker process
  // never repeats the submission, even after the normal cooldown expires.
  const savedChecks = new Map<string, PrivateCheck>();
  const reviewRuns = new Map<string, ReviewBrowserReply>();
  const latestReviewByOwner = new Map<string, string>();
  const usedTabIds = new Set<string>();
  const canRecheck = (owner: string) => !preparing && !cleanupPending && lastProof?.binding?.owner === owner
    && Date.now() >= lastProof.until && cartTests.get(lastProof.key) === "account_verified" && parked();
  const browserRequest = async (command: BrowserCommand): Promise<WorkerBrowserReply> => {
    const attend = context.emersonAttendedBrowser;
    if (!attend) return { status: "unavailable" };
    if ("reviewStatus" in command) return reviewRuns.get(command.reviewStatus) ?? { status: "review_missing" };
    if ("reviewOwner" in command) return reviewRuns.get(latestReviewByOwner.get(command.reviewOwner) ?? "") ?? { status: "review_missing" };
    if ("resumeOwner" in command) {
      // Read only the in-memory state. Never launch, show a frame,
      // re-authenticate, refresh the deadline or alter the empty-cart check.
      const proof = lastProof;
      const remainingMs = proof ? proof.until - Date.now() : 0;
      if (canRecheck(command.resumeOwner)) return {status: "recheck_available"};
      if (preparing || cleanupPending || !proof?.binding || proof.binding.owner !== command.resumeOwner ||
        remainingMs <= 0 || remainingMs > EMERSON_ACCESS_MS || parked() || context.emersonSessionUsable?.() !== true ||
        cartTests.get(proof.key) !== "account_verified") return { status: "closed" };
      return { status: "handed_off", checkId: proof.binding.checkId, proofId: proof.key.slice("access:".length), remainingMs };
    }
    const { request: input, binding } = command;
    if (command.review) {
      const prepare = context.prepareAttendedEmersonReview;
      const saved = input.action === "saved";
      const checkSaved = context.emersonSavedReviewBrowser;
      if (!binding || !prepare || (saved ? !checkSaved : input.action !== "handoff")) return { status: "unavailable" };
      const previous = reviewRuns.get(input.id);
      if (previous) return previous;
      if (preparing || cleanupPending || reviewRuns.size >= 1000) return { status: "busy" };
      if (saved) {
        if (hasBoundBrowser() || parked() || savedChecks.has(input.id) || Date.now() < nextAccountCheck)
          return { status: "busy" };
        nextAccountCheck = Date.now() + EMERSON_ACCESS_MS;
        lastProof = undefined;
      }
      preparing = true;
      lastEmpty = undefined;
      const running = { status: "review_running" } as const;
      reviewRuns.set(input.id, running);
      latestReviewByOwner.set(binding.owner, input.id);
      console.info("[emerson-review] Handoff accepted", { id: input.id, entry: saved ? "saved_sign_in" : "operator" });
      // The worker owns the task once accepted. Closing Synapse cannot
      // pause it or cause the operator's one instruction to run again.
      void (async () => {
        let accountCheck: ReviewAccountCheck = "unavailable";
        let result: EmersonReviewResult = { stock: "unconfirmed", cart: "unconfirmed", outcome: "held" };
        try {
          const checked = (saved && checkSaved ? await checkSaved(input.id) : await attend(input)).status;
          if (reviewAccountChecks.has(checked)) accountCheck = checked as ReviewAccountCheck;
          if (accountCheck === "handed_off") result = await prepare();
        } catch {
          if (accountCheck === "handed_off") result = { stock: "unconfirmed", cart: "unconfirmed", outcome: "uncertain" };
        } finally {
          const accountVerified = accountCheck === "handed_off";
          const checkedAt = new Date().toISOString();
          reviewRuns.set(input.id, { status: "review_complete", accountVerified, accountCheck, checkedAt, result });
          cleanupPending ||= result.outcome === "uncertain";
          preparing = false;
          console.info("[emerson-review] Finished", { id: input.id, checkedAt, accountCheck, ...result });
        }
      })();
      return running;
    }
    if (reviewRuns.get(input.id)?.status === "review_running") return { status: "busy" };
    if (input.action === "saved" && reviewRuns.has(input.id)) return { status: "closed" };
    if (input.action === "view" && proofCurrent(input.id)) return { status: "handed_off" };
    const recheck = input.action === "recheck";
    const privateCheck = input.action === "saved" || recheck;
    const previous = savedChecks.get(input.id);
    if (previous) {
      if (input.action !== "view" && (input.action !== previous.action || binding?.owner !== previous.binding?.owner ||
          binding?.checkId !== previous.binding?.checkId)) return { status: "closed" };
      return { status: previous.status === "handed_off" && !proofCurrent(input.id) ? "closed" : previous.status };
    }
    // Compare the binding before consuming the original proof or the rate limit.
    // A parked page has no operator controls or implicit login fallback.
    if (recheck) {
      if (!binding || !canRecheck(binding.owner) || usedTabIds.has(binding.checkId.toLowerCase()) ||
          usedTabIds.has(input.id.toLowerCase()) || input.id.toLowerCase() === binding.checkId.toLowerCase() ||
          cartTests.has("access:" + input.id) || cartTests.has("current:" + input.id)) return { status: "closed" };
    } else if (parked()) {
      return { status: input.action === "open" || input.action === "saved" ? "busy" : "closed" };
    }
    const ownerReservation = recheck ? lastProof : undefined;
    const previousCheckLimit = nextAccountCheck;
    if (input.action === "open" || privateCheck) {
      if (preparing || hasBoundBrowser() || Date.now() < nextAccountCheck || (privateCheck && (savedChecks.size >= 1000 ||
          cartTests.has("access:" + input.id)))) return { status: "busy" };
      nextAccountCheck = Date.now() + EMERSON_ACCESS_MS;
      lastProof = undefined;
      lastEmpty = undefined;
    }
    let answer: BrowserReply;
    if (input.action === "saved" || input.action === "recheck") {
      preparing = true;
      const record: PrivateCheck = { action: input.action, binding, status: "busy" };
      savedChecks.set(input.id, record);
      try {
        const { status } = await context.emersonAttendedBrowser(input);
        answer = { status: status === "operator" || status === "inventory_ready" || status === "recheck_available" ||
          (status === "handed_off" && (parked() || !context.emersonSessionUsable?.()))
          ? "unavailable" : status };
      } catch { answer = { status: "unavailable" }; }
      finally { preparing = false; }
      // Only an in-flight operation stays busy. A rejected reservation has
      // no pending result for a disconnected client to wait for.
      record.status = answer.status === "busy" ? "closed" : answer.status;
      // The adapter can reject a reservation before touching the parked page.
      // Restore only its already-expired owner binding in this case. Keep both
      // attempted IDs retired and never reinstate the previous empty-cart check.
      if (answer.status === "busy" && ownerReservation?.binding && binding &&
          ownerReservation.until <= Date.now() && parked()) {
        usedTabIds.add(input.id.toLowerCase());
        usedTabIds.add(binding.checkId.toLowerCase());
        lastProof = ownerReservation;
        nextAccountCheck = previousCheckLimit;
      }
    } else {
      answer = await context.emersonAttendedBrowser(input);
    }
    if ((privateCheck || input.action === "handoff") && answer.status === "handed_off") {
      const key = "access:" + input.id;
      lastProof = { key, until: Date.now() + EMERSON_ACCESS_MS, binding };
      // Keep the original IDs retired across every recheck of this one tab.
      if (!recheck) usedTabIds.clear();
      usedTabIds.add(input.id.toLowerCase());
      if (binding) usedTabIds.add(binding.checkId.toLowerCase());
      cartTests.set(key, "account_verified");
    }
    return answer;
  };
  const server = createServer((request, response) => {
    void handleRequest(context, request, response, prepareOnce, observePublicLoginOnce, testCartOnce, readPhoto, key => observations.get(key), cartHandoff, currentUntil, browserRequest);
  });

  server.listen(options.port, options.host ?? "0.0.0.0");
  return server;
}

async function handleRequest(context: ServerContext, request: IncomingMessage, response: ServerResponse,
  prepareOnce: (command: SupplierCartPrepareCommand) => Promise<SupplierCartPrepareReceipt>,
  observePublicLoginOnce: () => Promise<EmersonPublicLoginObservation | null>, testCartOnce: TestCartOnce, readPhoto: (id: string) => CartPhoto | undefined,
  readObservation: (key: string) => SignInObservation | undefined, cartHandoff: ReturnType<typeof createEmersonPreparationHandoff>,
  currentUntil: (id:string) => string | undefined, browserRequest: (input: BrowserCommand) => Promise<WorkerBrowserReply>): Promise<void> {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (url.pathname === "/intelligence" || url.pathname.startsWith("/api/intelligence")) {
    const authStatus = intelligenceAuthStatus(request, context);
    if (authStatus === "setup_required") {
      sendText(response, 503, "INTERNAL_DASHBOARD_PASSWORD is required before the Intelligence Center can be used in this environment.");
      return;
    }
    if (authStatus === "unauthorized") {
      response.writeHead(401, {
        "Content-Type": "text/plain; charset=utf-8",
        "WWW-Authenticate": 'Basic realm="LWT Intelligence"',
      });
      response.end("Authentication required");
      return;
    }
  }

  if (request.method === "GET" && url.pathname === "/healthz") {
    sendJson(response, 200, {
      ok: true,
      sourceRevision: /^[a-f0-9]{40}$/i.test(context.sourceRevision ?? "") ? context.sourceRevision : null,
    });
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/suppliers/catalog-search") {
    response.setHeader("Cache-Control","no-store");
    if (supplierLookupAuthorization(request, context) !== "authorized") { sendJson(response,401,{ok:false}); return; }
    try {
      const {supplierKey, query, path} = await readJsonBody(request,4096) as {supplierKey:string;query:string;path?:string};
      if (!context.suppliers.some(s => s.id === supplierKey) || typeof query !== "string" || query.length > 400 ||
          (path !== undefined && (typeof path !== "string" || !path.startsWith("/") || path.length > 1400)) || (!query.trim() && !path)) {
        sendJson(response,400,{ok:false}); return;
      }
      const found = await context.searchCatalog?.(supplierKey,query,path);
      sendJson(response,200,found ? {ok:true,...found} : {ok:true,requiresCode:true});
    } catch { sendJson(response,503,{ok:false}); }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/suppliers/inventory-review") {
    response.setHeader("Cache-Control","no-store");
    if (supplierLookupAuthorization(request,context)!=="authorized") { sendJson(response,401,{ok:false}); return; }
    try {
      const {supplierKey}=await readJsonBody(request,240) as {supplierKey:string};
      if (!context.suppliers.some(s=>s.id===supplierKey)) { sendJson(response,400,{ok:false}); return; }
      const [changes,mappings]=await Promise.all([context.repository.recentChanges(200),context.repository.listMappings()]);
      const candidates=changes.flatMap(change=>{
        if (change.type!=="draft_product"||change.supplierProduct.supplierId!==supplierKey) return [];
        const p=change.supplierProduct;
        return p.sku && p.title ? [{sku:p.sku,title:p.title,at:p.capturedAt,url:p.productUrl,imageUrl:p.imageUrls?.[0]}] : [];
      });
      const known=mappings.filter(m=>m.supplierId===supplierKey && m.supplierSku).slice(0,200)
        .map(m=>({sku:m.supplierSku,variant:m.shopifyVariantId}));
      sendJson(response,200,{ok:true,candidates,known}); return;
    } catch { sendJson(response,503,{ok:false}); return; }
  }
  if (request.method === "POST" && url.pathname === "/api/suppliers/inventory-access") {
    response.setHeader("Cache-Control","no-store");
    if (supplierLookupAuthorization(request,context)!=="authorized") { sendJson(response,401,{ok:false}); return; }
    sendJson(response,200,await inventoryWriterStatus());
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/suppliers/reviewed-product-draft") {
    response.setHeader("Cache-Control","no-store");
    if (supplierLookupAuthorization(request,context)!=="authorized") { sendJson(response,401,{ok:false}); return; }
    try {
      const ticket=await readJsonBody(request,512) as {id:string;secret:string};
      sendJson(response,200,await redeemProductReview(ticket));
    } catch { sendJson(response,502,{ok:false,reason:"unconfirmed"}); }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/suppliers/inventory-apply") {
    response.setHeader("Cache-Control", "no-store");
    if (supplierLookupAuthorization(request,context) !== "authorized") { sendJson(response,401,{ok:false}); return; }
    try {
      const ticket = await readJsonBody(request,512) as {id:string;secret:string};
      // The read bearer alone cannot authorize a write. Synapse must redeem this single-use exact variant grant.
      sendJson(response,200,await redeemInventoryAudit(ticket));
    } catch { sendJson(response,502,{ok:false,reason:"shopify_rejected"}); }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/suppliers/emerson-login-observation") {
    response.setHeader("Cache-Control", "no-store");
    const token = context.supplierCartPrepareToken;
    if (!token || token.length < 32 || token.length > 4096 || /[\r\n]/.test(token) || token === context.supplierReadToken || token === context.supplierRunToken) {
      sendJson(response, 503, { error: "public_login_observation_setup_required" }); return;
    }
    if (!request.headers.authorization?.startsWith("Bearer ") || !safeSecretMatch(request.headers.authorization.slice(7), token)) {
      sendJson(response, 401, { error: "public_login_observation_unauthorized" }); return;
    }
    if (!/^application\/json(?:;.*)?$/i.test(String(request.headers["content-type"] ?? "").trim())) {
      sendJson(response, 415, { error: "public_login_observation_content_type_required" }); return;
    }
    try {
      const input = await readJsonBody(request, 256);
      if (url.search || !input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).length) {
        sendJson(response, 400, { error: "public_login_observation_arguments_invalid" }); return;
      }
      const result = await observePublicLoginOnce();
      if (!result) { response.setHeader("Retry-After", "60"); sendJson(response, 429, { error: "public_login_observation_rate_limited" }); return; }
      sendJson(response, 200, result);
    } catch { sendJson(response, 503, { error: "public_login_observation_unavailable" }); }
    return;
  }

  const cartTest = url.pathname === "/api/suppliers/emerson-cart-test";
  const attendedBrowser = url.pathname === "/api/suppliers/emerson-attended-browser";
  const stageCart = url.pathname === "/api/suppliers/cart-stage";
  const executeStaged = url.pathname === "/api/suppliers/cart-prepare-staged";
  if (request.method === "POST" && (cartTest || attendedBrowser || stageCart || executeStaged || url.pathname === "/api/suppliers/cart-prepare")) {
    response.setHeader("Cache-Control", "no-store");
    const token = context.supplierCartPrepareToken;
    if (!token || token.length < 32 || token.length > 4096 || /[\r\n]/.test(token)
      || token === context.supplierReadToken || token === context.supplierRunToken) {
      sendJson(response, 503, { error: "supplier_cart_prepare_setup_required" }); return;
    }
    const authorization = request.headers.authorization ?? "";
    const delegatedCartTest = cartTest && /^SynapseCart [1-9]\d{12}\.[A-Za-z0-9_-]{43}$/.test(authorization);
    const grant = executeStaged && /^SynapsePrepare ([A-Za-z0-9_-]{43})$/.exec(authorization);
    if (executeStaged ? !grant : !delegatedCartTest && !safeSecretMatch(authorization, "Bearer " + token)) {
      sendJson(response, 401, { error: "supplier_cart_prepare_unauthorized" }); return;
    }
    if (!/^application\/json(?:;.*)?$/i.test(String(request.headers["content-type"] ?? "").trim())) {
      sendJson(response, 415, { error: "supplier_cart_prepare_content_type_required" }); return;
    }
    if (attendedBrowser) {
      try {
        const input = readBrowserCommand(await readJsonBody(request, 384));
        if (url.search || !input) { sendJson(response, 400, { status: "unavailable" }); return; }
        sendJson(response, 200, await browserRequest(input));
      } catch { sendJson(response, 503, { status: "unavailable" }); }
      return;
    }
    if (cartTest) {
      try {
        const value = await readJsonBody(request, 256) as {id?: unknown; action?: unknown} | null;
        if (url.search || !value || Object.keys(value).length !== 2 || typeof value.id !== "string"
          || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.id)
          || (value.action !== "start" && value.action !== "status" && value.action !== "inspect" && value.action !== "inspect_status"
            && value.action !== "verify_access" && value.action !== "access_status"
            && value.action !== "read_cart" && value.action !== "read_cart_status")) {
          sendJson(response, 400, {error:"invalid_cart_test"}); return;
        }
        if (delegatedCartTest && !validEmersonCartTestTicket(token, authorization, value.id, value.action)) {
          sendJson(response, 401, {error:"supplier_cart_prepare_unauthorized"}); return;
        }
        const status = testCartOnce(value.id, value.action);
        const key = observationKey(value.id, value.action);
        sendJson(response, status === "running" ? 202 : 200, {id:value.id, status, observation: readObservation(key),
          validUntil: status === "cart_empty_now" ? currentUntil(value.id) : undefined,
          photo: status === "passed" ? readPhoto(value.id) : undefined});
      } catch { sendJson(response, 400, {error:"invalid_cart_test"}); }
      return;
    }
    if (url.search || !context.prepareSupplierCart) { sendJson(response, 503, { error: "supplier_cart_prepare_unavailable" }); return; }
    try {
      if (executeStaged && grant) {
        const input = await readJsonBody(request, 128) as { id?: unknown } | null;
        const staged = input && Object.keys(input).length === 1 && typeof input.id === "string" ? cartHandoff.claim(grant[1], input.id) : null;
        if (!staged) { sendJson(response, 401, { error: "cart_grant_unavailable" }); return; }
        sendJson(response, 200, await prepareOnce(staged));
        return;
      }
      const command = parseSupplierCartPrepareCommand(await readJsonBody(request, 32768));
      if (!command) { sendJson(response, 400, { error: "supplier_cart_prepare_arguments_invalid" }); return; }
      if (stageCart) {
        const grant = cartHandoff.stage(command);
        if (!grant) { sendJson(response, 503, { error: "supplier_cart_prepare_unavailable" }); return; }
        sendJson(response, 201, { id: command.commandId, grant });
        return;
      }
      sendJson(response, 200, await prepareOnce(command));
    } catch { sendJson(response, 400, { error: "supplier_cart_prepare_arguments_invalid" }); }
    return;
  }

  if (url.pathname.startsWith("/api/intelligence")) {
    await handleIntelligenceApi(context, request, response, url);
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/runs") {
    const authorization = supplierRunAuthorization(request, context);
    if (authorization === "setup_required") {
      sendJson(response, 503, { error: "supplier_run_token_required" });
      return;
    }
    if (authorization === "unauthorized") {
      sendJson(response, 401, { error: "supplier_run_unauthorized" });
      return;
    }
    const dryRun = url.searchParams.get("dryRun") === "true";
    await context.runNow(dryRun);
    response.writeHead(303, { Location: "/runs" });
    response.end();
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/connection-checks") {
    const authorization = supplierRunAuthorization(request, context);
    if (authorization === "setup_required") {
      sendJson(response, 503, { error: "supplier_run_token_required" });
      return;
    }
    if (authorization === "unauthorized") {
      sendJson(response, 401, { error: "supplier_run_unauthorized" });
      return;
    }
    if (!context.checkConnections) {
      sendJson(response, 503, { error: "connection_checks_unavailable" });
      return;
    }
    try {
      sendJson(response, 200, { checks: await context.checkConnections() });
    } catch {
      sendJson(response, 502, { error: "connection_check_failed" });
    }
    return;
  }

  // Different from the configuration-only comparison. A one-use, signed read can
  // check the published document, never the richer observer or the actual sign-in.
  if (request.method === "POST" && url.pathname === "/api/suppliers/emerson-entry") {
    response.setHeader("Cache-Control","no-store");
    const token=context.supplierReadToken;
    const signed=/^Entry (\d{10})\.([a-f0-9]{64})$/.exec(request.headers.authorization ?? "");
    if (!signed || Math.abs(Date.now()/1000-Number(signed[1]))>60 || !token || token.length<32 ||
        token===context.supplierCartPrepareToken || token===context.supplierRunToken) {
      sendJson(response,401,{ok:false});return;
    }
    if (url.search || !/^application\/json(?:;.*)?$/i.test(String(request.headers["content-type"] ?? "").trim())) {
      sendJson(response,400,{ok:false});return;
    }
    try {
      const body=await readJsonBody(request,128) as {expected?:string};
      if (typeof body?.expected!=="string" || !/^[a-f0-9]{64}$/.test(body.expected) || Object.keys(body).length!==1) {
        sendJson(response,400,{ok:false});return;
      }
      const signature=createHmac("sha256",token).update("emerson-entry:v1:"+signed[1]+":"+body.expected).digest("hex");
      if (!safeSecretMatch(signed[2],signature)) { sendJson(response,401,{ok:false});return; }
      const flags=context.emersonConfiguration?.(body.expected);
      if (!flags?.accountMatches || !flags.passwordConfigured || flags.renewalPending || flags.sessionAvailable || flags.cooldown ||
          context.emersonBrowserParked?.()) {
        sendJson(response,409,{ok:false});return;
      }
      if (Date.now()-(lastEntryCheck.get(context) ?? -Infinity)<3_600_000) {
        sendJson(response,429,{ok:false});return;
      }
      lastEntryCheck.set(context,Date.now());
      const result=projectEmersonEntry(await (context.readEmersonEntry ?? readEmersonEntry)());
      sendJson(response,200,{ok:true,document:result,credentialsUsed:false,accountAccessed:false});
    } catch { sendJson(response,400,{ok:false}); }
    return;
  }

  // Deliberately separate from auth-check, which can renew a session. This
  // diagnostic never accepts plaintext identities or starts a supplier job.
  if (request.method === "POST" && url.pathname === "/api/suppliers/emerson-configuration") {
    response.setHeader("Cache-Control", "no-store");
    const token = context.supplierReadToken;
    const signed = /^Configuration (\d{10})\.([a-f0-9]{64})$/.exec(request.headers.authorization ?? "");
    if (!signed || Math.abs(Date.now() / 1000 - Number(signed[1])) > 60 ||
        !token || token.length < 32 || token === context.supplierRunToken || token === context.supplierCartPrepareToken) {
      sendJson(response, 401, { ok: false }); return;
    }
    if (url.search || !/^application\/json(?:;.*)?$/i.test(String(request.headers["content-type"] ?? "").trim())) {
      sendJson(response, 400, { ok: false }); return;
    }
    try {
      const args = await readJsonBody(request, 128) as { expected?: string };
      if (!args || typeof args.expected !== "string" || !/^[a-f0-9]{64}$/.test(args.expected) || Object.keys(args).length !== 1) {
        sendJson(response, 400, { ok: false }); return;
      }
      // Bind the request to this one purpose and account tag. The database
      // dispatcher never places its reusable bearer in the HTTP queue.
      const signature = createHmac("sha256", token).update("emerson-config-check:v1:" + signed[1] + ":" + args.expected).digest("hex");
      if (!safeSecretMatch(signed[2], signature)) { sendJson(response, 401, { ok: false }); return; }
      if (Date.now() - (lastConfigurationCheck.get(context) ?? -Infinity) < 60_000) {
        sendJson(response, 429, { ok: false }); return;
      }
      lastConfigurationCheck.set(context, Date.now());
      const flags = context.emersonConfiguration?.(args.expected);
      if (!flags) { sendJson(response, 503, { ok: false }); return; }
      sendJson(response, 200, { ok: true, usernameConfigured: flags.usernameConfigured === true,
        passwordConfigured: flags.passwordConfigured === true, accountMatches: flags.accountMatches === true,
        sessionAvailable: flags.sessionAvailable === true, renewalPending: flags.renewalPending === true,
        cooldown: flags.cooldown === true, supplierContacted: false });
    } catch { sendJson(response, 400, { ok: false }); }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/suppliers/auth-check") {
    const authorization = supplierLookupAuthorization(request, context);
    if (authorization !== "authorized") {
      sendJson(response, authorization === "setup_required" ? 503 : 401, { error: "supplier_auth_check_unauthorized" });
      return;
    }
    if (!context.checkSupplierAuthentication) {
      sendJson(response, 503, { error: "supplier_auth_check_unavailable" });
      return;
    }
    if (!/^application\/json(?:;.*)?$/i.test(String(request.headers["content-type"] ?? "").trim())) {
      sendJson(response, 415, { error: "supplier_auth_check_content_type_required" });
      return;
    }
    try {
      const input = await readJsonBody(request, 1_024);
      const supplierKey = input && typeof input === "object" && !Array.isArray(input)
        && Object.keys(input).length === 1 && "supplierKey" in input && typeof input.supplierKey === "string"
        ? input.supplierKey : null;
      if (!supplierKey || !context.suppliers.some((supplier) => supplier.id === supplierKey)) {
        sendJson(response, 400, { error: "supplier_auth_check_arguments_invalid" });
        return;
      }
      if (supplierKey === "emerson-ecologics" && context.emersonBrowserParked?.()) {
        sendJson(response, 409, { error: "supplier_auth_check_unavailable" });
        return;
      }
      const result = await context.checkSupplierAuthentication(supplierKey);
      if (!result) {
        sendJson(response, 503, { error: "supplier_auth_check_unavailable" });
        return;
      }
      response.setHeader("Cache-Control", "no-store");
      // Explicit safe projection: provider errors and unknown diagnostic strings never leave the server.
      sendJson(response, 200, { ok: true, configuration: result.configuration, status: result.status,
        accountAuthenticated: result.accountAuthenticated, checkedAt: result.checkedAt,
        ...(isSupplierAuthIssue(result.authIssue) ? { authIssue: result.authIssue } : {}), remoteCartPreparationSupported: Boolean(context.prepareSupplierCart
          && supplierKey === "emerson-ecologics" && context.supplierCartPrepareToken && context.supplierCartPrepareToken.length >= 32
          && context.supplierCartPrepareToken !== context.supplierReadToken && context.supplierCartPrepareToken !== context.supplierRunToken),
        orderSubmissionSupported: false, paymentSupported: false });
    } catch {
      // Never return supplier messages or raw errors: they may contain account/session data.
      sendJson(response, 502, { error: "supplier_auth_check_failed" });
    }
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/suppliers/lookup") {
    const authorization = supplierLookupAuthorization(request, context);
    if (authorization === "setup_required") {
      sendJson(response, 503, { error: "supplier_run_token_required" });
      return;
    }
    if (authorization === "unauthorized") {
      sendJson(response, 401, { error: "supplier_run_unauthorized" });
      return;
    }
    if (!context.lookupSupplierProduct) {
      sendJson(response, 503, { error: "supplier_lookup_unavailable" });
      return;
    }
    if (!/^application\/json(?:;.*)?$/i.test(String(request.headers["content-type"] ?? "").trim())) {
      sendJson(response, 415, { error: "supplier_lookup_content_type_required" });
      return;
    }
    try {
      const input = supplierLookupInput(
        await readJsonBody(request, 8_192),
        new Set(context.suppliers.map((supplier) => supplier.id)),
      );
      if (!input) {
        sendJson(response, 400, { error: "supplier_lookup_arguments_invalid" });
        return;
      }
      const product = await context.lookupSupplierProduct(input);
      if (!product) {
        sendJson(response, 404, {
          ok: false,
          error: "supplier_product_not_found",
          supplierKey: input.supplierKey,
          supplierSku: input.supplierSku,
        });
        return;
      }
      sendJson(response, 200, {
        ok: true,
        data: {
          supplierKey: product.supplierId,
          supplierName: product.supplierName,
          supplierSku: product.sku,
          title: product.title,
          brand: product.brand,
          imageUrl: product.imageUrls?.[0],
          availability: product.stockStatus,
          quantity: product.quantity,
          cost: product.cost,
          msrp: product.msrp,
          suggestedRetailPrice: product.suggestedRetailPrice,
          salePrice: product.salePrice,
          saleState: product.saleState,
          sourceUrl: product.productUrl,
          observedAt: product.capturedAt,
          flags: ["read_only", "no_cart_action", "no_order_action"],
        },
      });
    } catch (error) {
      const code = error instanceof Error && error.message === "Request body is too large"
        ? "supplier_lookup_body_too_large"
        : "supplier_lookup_failed";
      const kind = error && typeof error === "object" && "kind" in error ? String(error.kind) : "";
      const reason = ["verification_required","two_factor_required","login_failed","not_configured","parse_failed"].includes(kind)
        ? kind : error instanceof Error && /timeout|timed out/i.test(error.name+" "+error.message) ? "timeout" : "unavailable";
      // Preserve the existing stop reason for older Synapse clients and scheduled holds.
      const signInPageStatus = error instanceof SupplierLoginPageRefusal && error.supplierId === "emerson-ecologics"
        && (error.status === 403 || error.status === 429) ? error.status : undefined;
      sendJson(response, 502, { error: code, reason, signInPageStatus });
    }
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/memory/search") {
    if (!context.memoryService) {
      sendJson(response, 503, { error: "Agent memory service is unavailable" });
      return;
    }
    const query = url.searchParams.get("q") ?? "";
    const limit = Number(url.searchParams.get("limit") ?? 5);
    const result = await context.memoryService.searchMemory({ query, limit, agentName: "api" });
    sendJson(response, 200, result);
    return;
  }

  if (request.method === "POST" && url.pathname === "/api/memory/documents") {
    if (!context.memoryService) {
      sendJson(response, 503, { error: "Agent memory service is unavailable" });
      return;
    }
    try {
      const input = await readJsonBody(request, 512_000);
      const document = await context.memoryService.saveDocument(input as Parameters<AgentMemoryService["saveDocument"]>[0]);
      sendJson(response, 201, { document });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Invalid memory document" });
    }
    return;
  }

  if (request.method !== "GET") {
    sendText(response, 405, "Method not allowed");
    return;
  }

  const allowedPaths = new Set(["/", "/suppliers", "/runs", "/changes", "/issues", "/intelligence", "/memory", "/settings"]);
  if (!allowedPaths.has(url.pathname)) {
    sendText(response, 404, "Not found");
    return;
  }

  const [runs, changes, issues, memoryStatus, intelligence] = await Promise.all([
    context.repository.recentRuns(30),
    context.repository.recentChanges(100),
    context.repository.recentIssues(100),
    context.repository.memoryStatus(),
    url.pathname === "/intelligence" && context.intelligenceService ? context.intelligenceService.getDashboard() : Promise.resolve(undefined),
  ]);

  const html = renderAdminPage({
    activePath: url.pathname,
    suppliers: context.suppliers,
    runs,
    changes,
    issues,
    alerts: context.alerts.list(),
    shopifyApiKey: context.shopifyApiKey,
    memoryStatus,
    intelligence,
    intelligenceAuthWarning: url.pathname === "/intelligence" && !context.internalDashboardPassword
      ? "Internal dashboard auth is not configured. Set INTERNAL_DASHBOARD_PASSWORD before production."
      : undefined,
  });

  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
  response.end(html);
}

async function handleIntelligenceApi(
  context: ServerContext,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  if (!context.intelligenceService) {
    sendJson(response, 503, { error: "LWT Intelligence Center is unavailable" });
    return;
  }

  if (request.method === "GET" && url.pathname === "/api/intelligence/summary") {
    sendJson(response, 200, await context.intelligenceService.getSummary());
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/intelligence/inventory") {
    sendJson(response, 200, await context.intelligenceService.getInventory());
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/intelligence/product-strategy") {
    sendJson(response, 200, await context.intelligenceService.getProductStrategy());
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/intelligence/content-radar") {
    sendJson(response, 200, await context.intelligenceService.getContentRadar());
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/intelligence/shopper-behavior") {
    sendJson(response, 200, await context.intelligenceService.getShopperBehavior());
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/intelligence/shopper-behavior/sources") {
    sendJson(response, 200, await context.intelligenceService.getShopperBehaviorSources());
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/intelligence/shopper-behavior/recommendations") {
    sendJson(response, 200, await context.intelligenceService.getShopperBehaviorRecommendations());
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/intelligence/shopper-behavior/import") {
    try {
      sendJson(response, 200, { imports: await context.intelligenceService.importShopperBehaviorReports() });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Shopper behavior import failed" });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/intelligence/shopper-behavior/import/preview") {
    try {
      const input = await readJsonBody(request, 2_000_000);
      sendJson(response, 200, await context.intelligenceService.previewShopperBehaviorImport(input as Parameters<typeof context.intelligenceService.previewShopperBehaviorImport>[0]));
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Shopper behavior import preview failed" });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/intelligence/shopper-behavior/import/confirm") {
    try {
      const input = await readJsonBody(request, 2_000_000);
      sendJson(response, 200, await context.intelligenceService.confirmShopperBehaviorImport(input as Parameters<typeof context.intelligenceService.confirmShopperBehaviorImport>[0]));
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Shopper behavior import confirm failed" });
    }
    return;
  }
  const exportRoute = parseExportRoute(url);
  if (request.method === "GET" && exportRoute) {
    try {
      if (exportRoute.kind === "weekly-briefs") {
        await context.intelligenceService.getWeeklyBrief();
      }
      const result = await buildIntelligenceExport(context.repository, exportRoute.kind, exportRoute.format);
      sendDownload(response, 200, result.body, result.contentType, result.filename);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Export failed" });
    }
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/intelligence/actions") {
    sendJson(response, 200, await context.intelligenceService.listActionItems({
      source: url.searchParams.get("source") as Parameters<typeof context.intelligenceService.listActionItems>[0]["source"] | undefined,
      priority: url.searchParams.get("priority") as Parameters<typeof context.intelligenceService.listActionItems>[0]["priority"] | undefined,
      status: url.searchParams.get("status") as Parameters<typeof context.intelligenceService.listActionItems>[0]["status"] | undefined,
    }));
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/intelligence/actions") {
    try {
      const input = await readJsonBody(request, 256_000);
      sendJson(response, 201, { action: await context.intelligenceService.createActionItem(input as Parameters<typeof context.intelligenceService.createActionItem>[0]) });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Action item create failed" });
    }
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/intelligence/actions/from-recommendation") {
    try {
      const input = await readJsonBody(request, 256_000);
      sendJson(response, 201, { action: await context.intelligenceService.createActionFromRecommendation(input as Parameters<typeof context.intelligenceService.createActionFromRecommendation>[0]) });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : "Action item create failed" });
    }
    return;
  }
  const actionRoute = parseActionRoute(url.pathname);
  if (actionRoute) {
    if (request.method === "PATCH") {
      try {
        const input = await readJsonBody(request, 128_000);
        sendJson(response, 200, { action: await context.intelligenceService.updateActionItem(actionRoute.id, input as Parameters<typeof context.intelligenceService.updateActionItem>[1]) });
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "Action item update failed" });
      }
      return;
    }
    if (request.method === "POST" && actionRoute.action === "notes") {
      try {
        const input = await readJsonBody(request, 128_000) as { body?: string };
        sendJson(response, 201, { note: await context.intelligenceService.addActionNote(actionRoute.id, input.body ?? "") });
      } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : "Action note create failed" });
      }
      return;
    }
    sendJson(response, 405, { error: "Method not allowed" });
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/intelligence/weekly-brief") {
    sendJson(response, 200, await context.intelligenceService.getWeeklyBrief());
    return;
  }
  if (request.method === "POST" && url.pathname === "/api/intelligence/weekly-brief/generate") {
    sendJson(response, 200, await context.intelligenceService.generateWeeklyBrief());
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/intelligence/sources") {
    sendJson(response, 200, await context.intelligenceService.getSources());
    return;
  }
  if (request.method === "GET" && url.pathname === "/api/intelligence/source-settings") {
    const dashboard = await context.intelligenceService.getDashboard();
    sendJson(response, 200, dashboard.sourceSettings);
    return;
  }

  const ideaRoute = parseContentIdeaRoute(url.pathname);
  if (ideaRoute) {
    if (request.method === "GET" && !ideaRoute.action) {
      const idea = await context.intelligenceService.getContentIdea(ideaRoute.id);
      if (!idea) {
        sendJson(response, 404, { error: "Content idea not found" });
        return;
      }
      sendJson(response, 200, { idea });
      return;
    }

    if (request.method === "POST" && ideaRoute.action === "approve") {
      try {
        const idea = await context.intelligenceService.updateContentIdeaStatus(ideaRoute.id, "approved");
        sendJson(response, 200, { idea });
      } catch (error) {
        sendJson(response, 404, { error: error instanceof Error ? error.message : "Content idea not found" });
      }
      return;
    }

    if (request.method === "POST" && ideaRoute.action === "reject") {
      try {
        const idea = await context.intelligenceService.updateContentIdeaStatus(ideaRoute.id, "rejected");
        sendJson(response, 200, { idea });
      } catch (error) {
        sendJson(response, 404, { error: error instanceof Error ? error.message : "Content idea not found" });
      }
      return;
    }

    if (request.method === "POST" && ideaRoute.action === "blog-brief") {
      try {
        sendJson(response, 200, await context.intelligenceService.generateBlogBrief(ideaRoute.id));
      } catch (error) {
        sendJson(response, 404, { error: error instanceof Error ? error.message : "Content idea not found" });
      }
      return;
    }

    sendJson(response, 405, { error: "Method not allowed" });
    return;
  }

  if (request.method === "POST" && url.pathname.startsWith("/api/intelligence/run/")) {
    const runType = parseRunType(url.pathname.replace("/api/intelligence/run/", ""));
    if (!runType) {
      sendJson(response, 404, { error: "Unknown intelligence run type" });
      return;
    }
    try {
      const result = await context.intelligenceService.run(runType);
      sendJson(response, 200, { ok: true, result });
    } catch (error) {
      sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : "Run failed" });
    }
    return;
  }

  sendJson(response, 404, { error: "Not found" });
}

function parseContentIdeaRoute(pathname: string): { id: string; action?: string } | null {
  const match = /^\/api\/intelligence\/content-ideas\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
  if (!match) {
    return null;
  }
  return {
    id: decodeURIComponent(match[1]),
    action: match[2] ? decodeURIComponent(match[2]) : undefined,
  };
}

function parseActionRoute(pathname: string): { id: string; action?: string } | null {
  const match = /^\/api\/intelligence\/actions\/([^/]+)(?:\/([^/]+))?$/.exec(pathname);
  if (!match) {
    return null;
  }
  return {
    id: decodeURIComponent(match[1]),
    action: match[2] ? decodeURIComponent(match[2]) : undefined,
  };
}

function parseExportRoute(url: URL): { kind: IntelligenceExportKind; format: IntelligenceExportFormat } | null {
  const match = /^\/api\/intelligence\/exports\/([^/]+)$/.exec(url.pathname);
  if (!match) {
    return null;
  }
  const kind = decodeURIComponent(match[1]);
  if (kind !== "actions" && kind !== "weekly-briefs" && kind !== "shopper-recommendations") {
    return null;
  }
  const requestedFormat = url.searchParams.get("format") ?? (kind === "weekly-briefs" ? "markdown" : "json");
  const allowed = kind === "weekly-briefs" ? ["json", "markdown"] : ["json", "csv"];
  const format = allowed.includes(requestedFormat) ? requestedFormat as IntelligenceExportFormat : allowed[0] as IntelligenceExportFormat;
  return { kind, format };
}

function parseRunType(value: string): IntelligenceRunType | null {
  if (value === "inventory") return "inventory";
  if (value === "content-radar") return "content_radar";
  if (value === "daily-bi") return "daily_bi";
  if (value === "product-strategy") return "product_strategy";
  if (value === "shopper-behavior") return "shopper_behavior";
  return null;
}

function intelligenceAuthStatus(request: IncomingMessage, context: ServerContext): "authorized" | "unauthorized" | "setup_required" {
  const password = context.internalDashboardPassword;
  if (!password) {
    return context.internalDashboardAuthRequired ? "setup_required" : "authorized";
  }
  return isAuthorized(request, password) ? "authorized" : "unauthorized";
}

function supplierRunAuthorization(request: IncomingMessage, context: ServerContext): "authorized" | "unauthorized" | "setup_required" {
  const token = context.supplierRunToken;
  if (!token) return "setup_required";
  const supplied = request.headers.authorization;
  if (supplied?.startsWith("Bearer ") && safeSecretMatch(supplied.slice("Bearer ".length), token)) return "authorized";
  if (context.internalDashboardPassword && isAuthorized(request, context.internalDashboardPassword)) return "authorized";
  return "unauthorized";
}

function supplierLookupAuthorization(request: IncomingMessage, context: ServerContext): "authorized" | "unauthorized" | "setup_required" {
  const token = context.supplierReadToken;
  if (!token) return "setup_required";
  const supplied = request.headers.authorization;
  return supplied?.startsWith("Bearer ") && safeSecretMatch(supplied.slice("Bearer ".length), token)
    ? "authorized"
    : "unauthorized";
}

function supplierLookupInput(
  value: unknown,
  allowedSupplierKeys: ReadonlySet<string>,
): { supplierKey: string; supplierSku: string; productPath?: string } | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  if (
    Object.keys(raw).some(key => !["supplierKey", "supplierSku", "productPath"].includes(key)) ||
    typeof raw.supplierKey !== "string" ||
    !allowedSupplierKeys.has(raw.supplierKey) ||
    typeof raw.supplierSku !== "string"
  ) return null;
  const supplierSku = raw.supplierSku.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/+ -]{0,119}$/.test(supplierSku)) return null;
  if (raw.productPath !== undefined) {
    if (raw.supplierKey !== "desbio" || typeof raw.productPath !== "string" || !/^\/product\/[a-z0-9-]{1,120}\/$/.test(raw.productPath)) return null;
    return { supplierKey: raw.supplierKey, supplierSku, productPath: raw.productPath };
  }
  return { supplierKey: raw.supplierKey, supplierSku };
}

function isAuthorized(request: IncomingMessage, password: string): boolean {
  const header = request.headers.authorization;
  if (!header?.startsWith("Basic ")) {
    return false;
  }
  const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
  const separator = decoded.indexOf(":");
  const suppliedPassword = separator >= 0 ? decoded.slice(separator + 1) : decoded;
  return safeSecretMatch(suppliedPassword, password);
}

function safeSecretMatch(supplied: string, expected: string): boolean {
  const suppliedBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(expected);
  return suppliedBuffer.length === expectedBuffer.length && timingSafeEqual(suppliedBuffer, expectedBuffer);
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

function sendText(response: ServerResponse, status: number, body: string): void {
  response.writeHead(status, { "Content-Type": "text/plain; charset=utf-8" });
  response.end(body);
}

function sendDownload(response: ServerResponse, status: number, body: string, contentType: string, filename: string): void {
  response.writeHead(status, {
    "Content-Type": contentType,
    "Content-Disposition": `attachment; filename="${filename}"`,
  });
  response.end(body);
}

async function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.length;
    if (totalBytes > maxBytes) {
      throw new Error("Request body is too large");
    }
    chunks.push(buffer);
  }

  if (!chunks.length) {
    throw new Error("Request body is required");
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}
