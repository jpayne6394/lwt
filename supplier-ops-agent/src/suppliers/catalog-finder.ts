import type { SupplierProduct } from "../domain/types.ts";

function words(text: string) {
  return text.normalize("NFKD").toLowerCase().replace(/(\d)([a-z])/g, "$1 $2").match(/[a-z0-9]+/g) ?? [];
}

export function findCatalogItems(products: SupplierProduct[], query: string, path?: string) {
  const terms = words(query);
  const matches = products.filter(product => {
    if (!product.sku || !product.title || !product.productUrl) return false;
    if (path) {
      try { if (new URL(product.productUrl).pathname.replace(/\/$/, "") !== path.replace(/\/$/, "")) return false; }
      catch { return false; }
    }
    if (product.sku.toLowerCase() === query.trim().toLowerCase()) return true;
    const searchable = words([product.title, product.brand, product.sku].join(" "));
    return (Boolean(path) || terms.length > 0) && terms.every(term => searchable.includes(term));
  });
  const exact = matches.filter(product => product.sku!.toLowerCase() === query.trim().toLowerCase());
  const found = exact.length ? exact : matches;
  return { total: found.length, products: found.slice(0, 8).map(p => ({
    sku: p.sku, title: p.title, url: p.productUrl, imageUrl: p.imageUrls?.[0], status: p.stockStatus,
  })) };
}
