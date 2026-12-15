import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { describeSupplierAuthConfiguration } from "../src/suppliers/auth-diagnostics.ts";
import { createAdaptersFromEnv } from "../src/suppliers/factory.ts";
import { pinnedEmersonAccount } from "../src/suppliers/emerson-account.ts";
import { EmersonCatalogSupplierAdapter } from "../src/suppliers/emerson-catalog-adapter.ts";
import { SupplierAdapterError } from "../src/suppliers/types.ts";
import { cartPrepareReceipt, type SupplierCartPrepareCommand } from "../src/suppliers/cart-preparation.ts";

const command: SupplierCartPrepareCommand = { protocolVersion: "supplier_cart_prepare_v1", commandId: "79a6320b-cfc7-458b-ab07-e30805b960a2",
  draftId: "083632d2-92f4-4578-88ca-c3fc7b68e009", fingerprint: "a".repeat(64), supplierKey: "emerson-ecologics",
  items: [{ supplierSku: "DY0007", quantity: 1, packageHint: "300 tablets" }],
  shipping: { name: "Test Recipient", firstName: "Test", lastName: "Recipient", company: "", address1: "1 Example Street", address2: "",
    city: "Richmond", province: "Virginia", postalCode: "23220", country: "US" } };
const supplier = { id: "emerson-ecologics", name: "Emerson Ecologics", mode: "website" as const, brands: [], notes: "" };

const login = "orders@example.test";
const prior = {
  SUPPLIER_USERNAME_EMERSON_ECOLOGICS: "other@example.test",
  SUPPLIER_PASSWORD_EMERSON_ECOLOGICS: "old-password",
  SUPPLIER_COOKIE_EMERSON_ECOLOGICS: "session=unrelated",
};
const pinned = { ...prior, SUPPLIER_ORDERS_USERNAME_EMERSON_ECOLOGICS: login };
const site = { SUPPLIER_WEBSITE_CONFIG_EMERSON_ECOLOGICS: JSON.stringify({
  username: " ORDERS@example.test ", password: " site-password ", sessionCookieHeader: "session=stale"
}) };
const key = "synthetic-test-key";
const expected = createHmac("sha256", key).update("emerson-configuration:v1:" + login).digest("hex");
function create(env: NodeJS.ProcessEnv) {
  const [adapter] = createAdaptersFromEnv([supplier], env);
  assert(adapter instanceof EmersonCatalogSupplierAdapter);
  return adapter;
}

test("an unpinned worker retains its original configuration and other suppliers are unaffected", () => {
  assert.equal(pinnedEmersonAccount(prior), undefined);
  const status = create(prior).configurationStatus(expected, key);
  assert.equal(status.accountMatches, false);
  assert.equal(status.sessionAvailable, true);
  const other = { ...supplier, id: "desbio" };
  assert.deepEqual(describeSupplierAuthConfiguration(other, pinned), describeSupplierAuthConfiguration(other, {}));
  assert.equal(createAdaptersFromEnv([other], pinned)[0] instanceof EmersonCatalogSupplierAdapter, false);
});

test("a matching direct pair or website pair stays intact and never imports the previous cookie", () => {
  const direct = { ...pinned, ...site, SUPPLIER_USERNAME_EMERSON_ECOLOGICS: " ORDERS@EXAMPLE.test " };
  for (const [env, password] of [
    [{ ...pinned, ...site }, " site-password "],
    [direct, "old-password"],
    [{ ...direct, SUPPLIER_ORDERS_PASSWORD_EMERSON_ECOLOGICS: "new-password" }, "new-password"],
  ] as const) {
    assert.deepEqual(pinnedEmersonAccount(env), { username: login, password });
    const status = create(env).configurationStatus(expected, key);
    assert.equal(status.accountMatches, true);
    assert.equal(status.passwordConfigured, true);
    assert.equal(status.sessionAvailable, false);
    const config = describeSupplierAuthConfiguration(supplier, env);
    assert.equal(config.automaticReauthenticationSupported, true);
    assert.equal(config.sessionConfigured, false);
    assert.doesNotMatch(JSON.stringify([config, status]), /example\.test|stale|unrelated|-password/);
  }
});

test("an incomplete, malformed or mismatched selection blocks stock and both cart operations before login", async () => {
  for (const env of [
    pinned,
    { ...pinned, SUPPLIER_FEED_URL_EMERSON_ECOLOGICS: "https://example.invalid/feed" },
    { ...pinned, SUPPLIER_WEBSITE_CONFIG_EMERSON_ECOLOGICS: '{"username":"orders@example.test"}' },
    { ...pinned, SUPPLIER_WEBSITE_CONFIG_EMERSON_ECOLOGICS: '{"username":"other@example.test","password":"other"}' },
    { ...pinned, SUPPLIER_USERNAME_EMERSON_ECOLOGICS: login, SUPPLIER_PASSWORD_EMERSON_ECOLOGICS: " ",
      SUPPLIER_WEBSITE_CONFIG_EMERSON_ECOLOGICS: '{"password":"other"}' },
    { ...pinned, SUPPLIER_WEBSITE_CONFIG_EMERSON_ECOLOGICS: '{"username":"orders@example.test","password":42}' },
    { ...pinned, SUPPLIER_WEBSITE_CONFIG_EMERSON_ECOLOGICS: '{bad-json-private' },
    { ...pinned, ...site, SUPPLIER_ORDERS_PASSWORD_EMERSON_ECOLOGICS: " " },
    { ...prior, ...site, SUPPLIER_ORDERS_USERNAME_EMERSON_ECOLOGICS: "" },
    { ...prior, SUPPLIER_ORDERS_PASSWORD_EMERSON_ECOLOGICS: "new-password" },
  ]) {
    const adapter = create(env);
    const status = adapter.configurationStatus(expected, key);
    assert.equal(status.passwordConfigured, false);
    assert.equal(status.sessionAvailable, false);
    const config = describeSupplierAuthConfiguration(supplier, env);
    assert.equal(config.mode, "supplier_account");
    assert.equal(config.automaticReauthenticationSupported, false);
    assert.equal(await adapter.inspectSavedSession(), "saved_session_missing");
    assert.equal((await adapter.verifyAuthentication()).status, "not_configured");
    await assert.rejects(adapter.lookupProduct("DY0007"), { kind: "not_configured" });
    await assert.rejects(adapter.fetchProducts(), { kind: "not_configured" });
    assert.equal(await adapter.testCart(), "auth_required");
    assert.equal((await adapter.prepareCart(command)).reason, "auth_required");
    assert.doesNotMatch(JSON.stringify([config, status]), /example\.test|private|stale|unrelated|-password/);
  }
});

test("overlapping inventory and preparation use the same orders login once and preserve occupied carts", async () => {
  let logins = 0, reads = 0, carts = 0;
  const adapter = new EmersonCatalogSupplierAdapter(supplier, {
    ...pinnedEmersonAccount({ ...pinned, ...site }),
    authenticateSessionImpl: async input => {
      logins++;
      assert.equal(input.username, login);
      assert.equal(input.password, " site-password ");
      return "session=fresh";
    },
    fetchImpl: async (_url, init) => {
      assert.equal(new Headers(init?.headers).get("cookie"), "session=fresh");
      return new Response("<html></html>");
    },
    renderCatalogImpl: async (url, cookie) => {
      reads++;
      assert.equal(cookie, "session=fresh");
      return { responseUrl: url, records: [{ sku: "DY0007", title: "Example 300 tablets", availability: "in_stock" }] };
    },
    prepareCartImpl: async (input, cookie) => {
      carts++;
      assert.equal(cookie, "session=fresh");
      return cartPrepareReceipt(input, "blocked", "unexpected_existing_cart");
    },
  });
  const [stock, result] = await Promise.all([adapter.lookupProduct("DY0007"), adapter.prepareCart(command)]);
  assert.ok(stock);
  assert.equal(result.reason, "unexpected_existing_cart");
  assert.deepEqual([logins, reads, carts], [1, 1, 1]);
});

test("orders stock and carts share a supplier refusal even if a legacy catalog claims the item is available", async () => {
  let reads = 0, publicReads = 0, logins = 0, carts = 0;
  const catalog = {
    "Product:p": { __typename: "Product", id: "p", name: "Sample", brand: { __ref: "Brand:b" }, availableOrMasterVariant: { __ref: "Variant:v" } },
    "Brand:b": { __typename: "Brand", name: "Sample" },
    "Variant:v": { __typename: "Variant", sku: "DY0007", name: "Sample 300 tablets", inStock: true, quantityAvailable: 3, price: 5 },
  };
  const state = Buffer.from(encodeURIComponent(JSON.stringify(catalog))).toString("base64");
  const adapter = new EmersonCatalogSupplierAdapter(supplier, {
    ...pinnedEmersonAccount({ ...pinned, ...site }), signedInCatalog: true, cookieHeader: "session=fixture",
    fetchImpl: async () => { publicReads++; return new Response('<meta name="apollo-state" content="' + state + '"/>'); },
    renderCatalogImpl: async () => {
      reads++;
      throw new SupplierAdapterError(supplier.id, "verification_required", "Declined", "challenge_required");
    },
    authenticateSessionImpl: async () => { logins++; throw new Error("unexpected sign-in"); },
    prepareCartImpl: async c => { carts++; return cartPrepareReceipt(c, "blocked", "unexpected_existing_cart"); },
  });
  await assert.rejects(adapter.lookupProduct("DY0007"), { kind: "verification_required" });
  assert.equal((await adapter.prepareCart(command)).reason, "verification_required");
  assert.equal(await adapter.testCart(), "challenge_required");
  await assert.rejects(adapter.fetchProducts(), { kind: "verification_required" });
  assert.deepEqual({reads,publicReads,logins,carts}, {reads:1,publicReads:0,logins:0,carts:0});
});

test("a newly signed-in stock check keeps its own tab and passes a supplier stop to a waiting cart", async () => {
  let renewals=0, tabs=0, carts=0, publicReads=0;
  const tab = {} as import("playwright").Page;
  const adapter = new EmersonCatalogSupplierAdapter(supplier, {
    ...pinnedEmersonAccount({ ...pinned, ...site }), signedInCatalog:true,
    authenticateSessionImpl:async (_input,usePage) => {
      renewals++;
      await usePage?.("session=fixture",tab);
      return "session=fixture";
    },
    fetchImpl: async () => { publicReads++; return new Response("<html></html>"); },
    renderCatalogImpl:async (_url,_cookie,_supplier,_observe,_session,page) => {
      tabs++;
      assert.equal(page,tab);
      throw new SupplierAdapterError(supplier.id,"verification_required","Declined","challenge_required");
    },
    prepareCartImpl:async c => { carts++; return cartPrepareReceipt(c,"blocked","unexpected_existing_cart"); },
  });
  const [stock,cart]=await Promise.all([assert.rejects(adapter.lookupProduct("DY0007"),{kind:"verification_required"}),adapter.prepareCart(command)]);
  assert.equal(stock,undefined);
  assert.equal(cart.reason,"verification_required");
  assert.deepEqual({renewals,tabs,carts,publicReads},{renewals:1,tabs:1,carts:0,publicReads:0});
});
