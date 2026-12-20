import { EmersonCatalogSupplierAdapter } from "./suppliers/emerson-catalog-adapter.ts";
import { readFile } from "node:fs/promises";

import { AlertService } from "./alerts/alert-service.ts";
import { createIntelligenceService } from "./agents/intelligenceService.ts";
import type { ContentRadarSourceSettings } from "./agents/intelligenceTypes.ts";
import { createWebhookEmailSender } from "./alerts/email.ts";
import { createDisabledEmbeddingClient, LocalRelayEmbeddingClient } from "./memory/embedding-client.ts";
import { createAgentMemoryService } from "./memory/memory-service.ts";
import { loadConfig } from "./server/config.ts";
import type { ServerContext } from "./server/server.ts";
import { ShopifyAdminGraphqlClient } from "./shopify/admin-graphql-client.ts";
import { ShopifyCatalogClient } from "./shopify/catalog-client.ts";
import { ShopifySyncClient } from "./shopify/shopify-sync-client.ts";
import { MemoryRepository } from "./storage/memory-repository.ts";
import { PostgresRepository } from "./storage/postgres-repository.ts";
import type { SupplierOpsRepository } from "./storage/repository.ts";
import { findCatalogItems } from "./suppliers/catalog-finder.ts";
import { PublicCatalogSupplierAdapter } from "./suppliers/public-catalog-adapter.ts";
import { createAdaptersFromEnv } from "./suppliers/factory.ts";
import { describeSupplierAuthConfiguration } from "./suppliers/auth-diagnostics.ts";
import { createSupplierRegistry } from "./suppliers/registry.ts";
import type { SupplierConnectionCheck } from "./suppliers/types.ts";
import { isSupplierAuthIssue } from "./suppliers/types.ts";
import { runSupplierSync } from "./worker/run-sync.ts";

export async function createRuntime() {
  const config = loadConfig();
  const suppliers = createSupplierRegistry();
  const alerts = new AlertService({
    sendEmail: createWebhookEmailSender(config.emailWebhookUrl),
  });
  const repository = await createRepository(config.databaseUrl);
  const embeddingClient =
    config.embeddingProvider === "local"
      ? new LocalRelayEmbeddingClient({
          relayUrl: config.localLlmRelayUrl,
          relayToken: config.localLlmRelayToken,
          model: config.localEmbeddingModel,
          timeoutMs: config.localLlmTimeoutMs,
        })
      : createDisabledEmbeddingClient();
  const memoryService = createAgentMemoryService({
    repository,
    embeddingClient,
    vectorEnabled: config.memoryVectorEnabled,
    maxContextChars: config.memoryMaxContextChars,
  });
  const adapters = createAdaptersFromEnv(suppliers);
  const shopifyClient = createShopifyClient(config);
  const contentTopics = await loadContentTopics(config.contentTopicsPath);
  const radarSettings = await loadContentRadarSettings(config.contentRadarSourcesPath, contentTopics);
  const intelligenceService = createIntelligenceService({
    repository,
    topics: contentTopics,
    radarSettings,
    sourceConfig: {
      shopifyStoreDomain: config.shopifyShop,
      shopifyAdminAccessToken: config.shopifyAccessToken,
      xBearerToken: config.xBearerToken,
      redditClientId: config.redditClientId,
      redditClientSecret: config.redditClientSecret,
      redditUserAgent: config.redditUserAgent,
      googleTrendsProviderKey: config.googleTrendsProviderKey,
      searchProviderKey: config.searchProviderKey,
      searchProviderUrl: config.searchProviderUrl,
      ga4PropertyId: config.ga4PropertyId,
      ga4CredentialsJson: config.ga4CredentialsJson,
      searchConsoleSiteUrl: config.searchConsoleSiteUrl,
      searchConsoleCredentialsJson: config.searchConsoleCredentialsJson,
      internalDashboardPassword: config.internalDashboardPassword,
    },
    behaviorImportDirectory: config.shopperBehaviorImportDir,
    listShopifyVariants: createShopifyVariantProvider(config, repository),
  });

  const runNow = async (dryRun: boolean) => {
    await runSupplierSync({
      adapters,
      repository,
      alerts,
      shopifyClient,
      dryRun,
    });
  };
  const checkConnections = async (): Promise<SupplierConnectionCheck[]> =>
    Promise.all(adapters.map(async (adapter) => {
      if (!adapter.verifyLogin) {
        return {
          supplierId: adapter.supplier.id,
          supplierName: adapter.supplier.name,
          status: "unsupported" as const,
          message: `${adapter.supplier.name} uses a feed, not a sign-in portal.`,
        };
      }
      return adapter.verifyLogin();
    }));
  const lookupSupplierProduct = async (input: { supplierKey: string; supplierSku: string; productPath?: string }) => {
    const adapter = adapters.find((candidate) => candidate.supplier.id === input.supplierKey);
    if (!adapter) return null;
    if (adapter.lookupProduct) return adapter.lookupProduct(input.supplierSku, { dryRun: true, productPath: input.productPath });
    const products = await adapter.fetchProducts({ dryRun: true });
    const wanted = normalizeSku(input.supplierSku);
    return products.find((product) => normalizeSku(product.sku) === wanted) ?? null;
  };
  const checkSupplierAuthentication = async (supplierKey: string) => {
    const adapter = adapters.find((candidate) => candidate.supplier.id === supplierKey);
    if (!adapter) return null;
    const configuration = describeSupplierAuthConfiguration(adapter.supplier);
    const result = adapter.verifyAuthentication
      ? await adapter.verifyAuthentication()
      : { status: "unsupported" as const };
    return { configuration, status: result.status,
      accountAuthenticated: configuration.mode === "supplier_account" && Boolean(adapter.verifyAuthentication) && result.status === "connected",
      checkedAt: new Date().toISOString(),
      ...("authIssue" in result && isSupplierAuthIssue(result.authIssue) ? { authIssue: result.authIssue } : {}) };
  };

  const serverContext: ServerContext = {
    repository,
    suppliers,
    alerts,
    runNow,
    checkConnections,
    lookupSupplierProduct,
    searchCatalog: async (key, query, path) => {
      const adapter = adapters.find(candidate => candidate.supplier.id === key);
      if (!(adapter instanceof PublicCatalogSupplierAdapter)) return null;
      return findCatalogItems(await adapter.fetchProducts({dryRun:true}), query, path);
    },
    shopifyApiKey: config.shopifyApiKey,
    memoryService,
    intelligenceService,
    internalDashboardPassword: config.internalDashboardPassword,
    internalDashboardAuthRequired: config.internalDashboardAuthRequired,
    supplierRunToken: config.supplierRunToken,
    supplierReadToken: config.supplierReadToken,
    supplierCartPrepareToken: config.supplierCartPrepareToken,
    prepareSupplierCart: async (command) => {
      const adapter = adapters.find(candidate => candidate.supplier.id === command.supplierKey);
      return adapter?.prepareCart ? adapter.prepareCart(command) : null;
    },
    testEmersonCart: async (capture, observe) => {
      const adapter = adapters.find(candidate => candidate.supplier.id === "emerson-ecologics");
      return adapter?.testCart ? adapter.testCart(capture, observe) : "unavailable";
    },
    emersonConfiguration: expected => {
      const adapter = adapters.find(candidate => candidate.supplier.id === "emerson-ecologics");
      return adapter instanceof EmersonCatalogSupplierAdapter && config.supplierReadToken
        ? adapter.configurationStatus(expected, config.supplierReadToken) : null;
    },
    verifyEmersonAccess: async observe => {
      const adapter = adapters.find(candidate => candidate.supplier.id === "emerson-ecologics");
      return adapter instanceof EmersonCatalogSupplierAdapter ? adapter.verifyOrdersAccess(observe) : "unavailable";
    },
    emersonAttendedBrowser: process.env.LWT_EMERSON_ATTENDED_BROWSER === "1" ? async request => {
      const adapter = adapters.find(candidate => candidate.supplier.id === "emerson-ecologics");
      return adapter instanceof EmersonCatalogSupplierAdapter ? adapter.attendedBrowser(request) : { status: "unavailable" };
    } : undefined,
    emersonSavedReviewBrowser: async id => {
      if (process.env.LWT_EMERSON_BROWSER_HOST !== "browserbase" || process.env.LWT_EMERSON_BROWSERBASE_FREE_APPROVED !== "1")
        return { status: "browserbase_setup_required" };
      const adapter = adapters.find(candidate => candidate.supplier.id === "emerson-ecologics");
      return adapter instanceof EmersonCatalogSupplierAdapter ? adapter.attendedBrowser({ action: "saved", id })
        : { status: "unavailable" };
    },
    emersonBrowserParked: () => {
      const adapter = adapters.find(candidate => candidate.supplier.id === "emerson-ecologics");
      return adapter instanceof EmersonCatalogSupplierAdapter && adapter.browserParked();
    },
    emersonSessionUsable: () => {
      const adapter = adapters.find(candidate => candidate.supplier.id === "emerson-ecologics");
      return adapter instanceof EmersonCatalogSupplierAdapter && adapter.ordersSessionUsable();
    },
    prepareAttendedEmersonReview: async () => {
      const adapter = adapters.find(candidate => candidate.supplier.id === "emerson-ecologics");
      return adapter instanceof EmersonCatalogSupplierAdapter ? adapter.prepareAttendedReview()
        : { stock: "unconfirmed", cart: "unconfirmed", outcome: "held" };
    },
    inspectCurrentEmersonCart: async () => {
      const adapter = adapters.find(candidate => candidate.supplier.id === "emerson-ecologics");
      return adapter instanceof EmersonCatalogSupplierAdapter ? adapter.inspectOrdersCart() : "cart_unconfirmed";
    },
    inspectEmersonAccount: async observe => {
      const adapter = adapters.find(candidate => candidate.supplier.id === "emerson-ecologics");
      return adapter?.inspectSavedSession ? adapter.inspectSavedSession(observe) : "unavailable";
    },
    sourceRevision: config.sourceRevision,
    checkSupplierAuthentication,
  };

  return {
    config,
    serverContext,
    runNow,
    checkConnections,
  };
}

function normalizeSku(value: string | undefined): string {
  return String(value ?? '').trim().toUpperCase();
}

async function createRepository(databaseUrl: string | undefined): Promise<SupplierOpsRepository> {
  if (!databaseUrl) {
    return new MemoryRepository();
  }

  return PostgresRepository.connect(databaseUrl);
}

function createShopifyClient(config: ReturnType<typeof loadConfig>) {
  if (!config.shopifyShop || !config.shopifyAccessToken) {
    return new ShopifySyncClient({
      graphql: async () => {
        throw new Error("Shopify credentials are not configured");
      },
    });
  }

  const admin = new ShopifyAdminGraphqlClient({
    shop: config.shopifyShop,
    accessToken: config.shopifyAccessToken,
    apiVersion: config.shopifyApiVersion,
  });

  return new ShopifySyncClient({
    graphql: (query, variables) => admin.graphql(query, variables),
  });
}

function createShopifyVariantProvider(config: ReturnType<typeof loadConfig>, repository: SupplierOpsRepository) {
  if (!config.shopifyShop || !config.shopifyAccessToken) {
    return () => repository.listShopifyVariants();
  }

  const admin = new ShopifyAdminGraphqlClient({
    shop: config.shopifyShop,
    accessToken: config.shopifyAccessToken,
    apiVersion: config.shopifyApiVersion,
  });
  const catalog = new ShopifyCatalogClient((query, variables) => admin.graphql(query, variables));
  return async () => {
    const liveVariants = await catalog.listVariants();
    return liveVariants.length ? liveVariants : repository.listShopifyVariants();
  };
}

async function loadContentTopics(path: string): Promise<string[]> {
  try {
    const json = JSON.parse(await readFile(path, "utf8")) as { topics?: string[] };
    if (Array.isArray(json.topics) && json.topics.length) {
      return json.topics.filter((topic): topic is string => typeof topic === "string" && Boolean(topic.trim()));
    }
  } catch {
    // The manual topic fallback keeps startup working before config files are deployed.
  }

  return [
    "magnesium",
    "sleep support",
    "stress support",
    "gut health",
    "immune support",
    "inflammation support",
    "energy support",
    "women's wellness",
    "men's wellness",
    "methylation / B vitamins",
    "omega 3",
    "probiotics",
    "vitamin D",
    "practitioner-guided supplement selection",
    "biofeedback",
    "neurofeedback",
    "red light therapy",
    "ZYTO",
    "supplement quality",
    "supplement interactions / ask practitioner angle",
  ];
}

async function loadContentRadarSettings(path: string, fallbackTopics: string[]): Promise<ContentRadarSourceSettings> {
  try {
    const json = JSON.parse(await readFile(path, "utf8")) as Partial<ContentRadarSourceSettings>;
    return {
      topicClusters: stringList(json.topicClusters).length ? stringList(json.topicClusters) : fallbackTopics,
      keywords: stringList(json.keywords),
      excludedTerms: stringList(json.excludedTerms),
      subreddits: stringList(json.subreddits).length ? stringList(json.subreddits) : ["Supplements"],
      xQueries: stringList(json.xQueries),
      searchQueries: stringList(json.searchQueries),
      scanFrequencyNotes: typeof json.scanFrequencyNotes === "string" ? json.scanFrequencyNotes : "Manual fallback runs on demand.",
    };
  } catch {
    return {
      topicClusters: fallbackTopics,
      keywords: [],
      excludedTerms: [],
      subreddits: ["Supplements"],
      xQueries: [],
      searchQueries: [],
      scanFrequencyNotes: "Manual fallback runs on demand until config/content-radar-sources.json is available.",
    };
  }
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim());
}
