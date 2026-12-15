import { pinnedEmersonAccount } from "./emerson-account.ts";
import { JsonFeedSupplierAdapter } from "./json-feed-adapter.ts";
import { EmersonCatalogSupplierAdapter, parseEmersonCatalogUrls } from "./emerson-catalog-adapter.ts";
import type { SupplierAdapter, SupplierConfig } from "./types.ts";
import { WebsiteSupplierAdapter, type WebsiteAdapterConfig } from "./website-adapter.ts";
import { defaultWebsiteConfig, mergeWebsiteConfig } from "./portal-defaults.ts";
import { defaultPublicCatalogConfig, PublicCatalogSupplierAdapter } from "./public-catalog-adapter.ts";

export function createAdaptersFromEnv(suppliers: SupplierConfig[], env: NodeJS.ProcessEnv = process.env): SupplierAdapter[] {
  return suppliers.map((supplier) => {
    const orders = supplier.id === "emerson-ecologics" ? pinnedEmersonAccount(env) : undefined;
    if (orders) {
      return new EmersonCatalogSupplierAdapter(supplier, {
        ...orders,
        signedInCatalog: true,
        catalogUrls: parseEmersonCatalogUrls(env.SUPPLIER_CATALOG_URLS_EMERSON_ECOLOGICS),
      });
    }

    const suffix = toEnvSuffix(supplier.id);
    const feedUrl = env[`SUPPLIER_FEED_URL_${suffix}`] ?? (supplier.sourceEnvVar ? env[supplier.sourceEnvVar] : undefined);

    if (feedUrl) {
      return new JsonFeedSupplierAdapter(supplier, feedUrl);
    }

    const publicCatalogConfig = defaultPublicCatalogConfig(supplier.id);
    if (publicCatalogConfig) {
      return new PublicCatalogSupplierAdapter(supplier, publicCatalogConfig);
    }

    const websiteConfig = mergeWebsiteConfig(
      defaultWebsiteConfig(supplier.id),
      parseWebsiteConfig(env[`SUPPLIER_WEBSITE_CONFIG_${suffix}`]),
    );
    const username = env[`SUPPLIER_USERNAME_${suffix}`] ?? websiteConfig.username;
    const password = env[`SUPPLIER_PASSWORD_${suffix}`] ?? websiteConfig.password;
    if (supplier.id === "emerson-ecologics" && (env.SUPPLIER_COOKIE_EMERSON_ECOLOGICS || (username && password))) {
      return new EmersonCatalogSupplierAdapter(supplier, {
        cookieHeader: env.SUPPLIER_COOKIE_EMERSON_ECOLOGICS,
        catalogUrls: parseEmersonCatalogUrls(env.SUPPLIER_CATALOG_URLS_EMERSON_ECOLOGICS),
        username,
        password,
      });
    }

    return new WebsiteSupplierAdapter(supplier, {
      ...websiteConfig,
      sessionCookieHeader: env[`SUPPLIER_COOKIE_${suffix}`] ?? websiteConfig.sessionCookieHeader,
      username,
      password,
    });
  });
}

function parseWebsiteConfig(value: string | undefined): WebsiteAdapterConfig {
  if (!value) {
    return {};
  }

  try {
    return JSON.parse(value) as WebsiteAdapterConfig;
  } catch (error) {
    throw new Error(`Invalid supplier website config JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function toEnvSuffix(id: string): string {
  return id.toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

