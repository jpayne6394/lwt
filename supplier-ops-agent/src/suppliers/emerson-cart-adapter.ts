import type { Browser, Locator, Page, Request, Route } from "playwright";
import type { EmersonVerifiedShop } from "./emerson-verified-shop.ts";
import type { BrowserSession } from "./emerson-session-memory.ts";
import { observeHeldSignIn, type ObserveSignIn, type SessionNotice } from "./emerson-session-view.ts";
import { launchEmersonBrowserRuntime as launchSupplierBrowser } from "./browser-launcher.ts";
import { cartPrepareReceipt, type SupplierCartPrepareCommand, type SupplierCartPrepareReceipt, type SupplierCartPrepareReason } from "./cart-preparation.ts";
import { activeEmersonChallenge, createEmersonAccountVerifier, DEFAULT_CATALOG_URL, emersonStockLabels, requireEmersonSession, EmersonSessionExpiredError, emersonSessionCookies } from "./emerson-catalog-adapter.ts";
import { SupplierAdapterError } from "./types.ts";
import { createCartPolicy, emersonCartRequestAllowed, type CartEdit } from "./emerson-cart-policy.ts";
export { emersonCartRequestAllowed } from "./emerson-cart-policy.ts";

const policies = new WeakMap<Page, ReturnType<typeof createCartPolicy>>();
function permitCartEdit(page: Page, edit: CartEdit) {
  const policy = policies.get(page);
  if (!policy || policy.refused) throw new CartStop("cart_not_verified");
  policy.permit(edit);
}

const SUPPLIER = "emerson-ecologics";
const ORIGIN = new URL(DEFAULT_CATALOG_URL).origin;
type CartItem = { supplierSku: string; quantity: number };
class CartStop extends Error {
  readonly reason: SupplierCartPrepareReason;
  readonly notice?: SessionNotice;
  constructor(reason: SupplierCartPrepareReason, notice?: SessionNotice) { super(reason); this.reason = reason; this.notice = notice; }
}
const visible = (locator: Locator) => locator.isVisible().catch(() => false);

// A storefront can render its initial zero even when the cart request fails.
// Observe only the status of first-party cart reads, never their payloads.
const cartReadChecks = new WeakMap<Page, () => void>();
function trackCartReads(page: Page) {
  if (cartReadChecks.has(page)) return;
  const pending = new Set<Request>();
  let failure: CartStop | undefined;
  page.on("request", request => {
    if (!["fetch", "xhr"].includes(request.resourceType())) return;
    const url = new URL(request.url());
    if (/(^|\.)emersonecologics\.com$/i.test(url.hostname) &&
        /\/(?:carts?|graphql)(?:[./_-]|$)/i.test(url.pathname)) pending.add(request);
  });
  page.on("response", response => {
    if (!pending.has(response.request())) return;
    if ([403, 429].includes(response.status()) || response.headers()["cf-mitigated"] === "challenge") {
      failure = new CartStop("verification_required");
    } else if (!response.ok()) failure ??= new CartStop("cart_not_verified");
  });
  page.on("requestfailed", request => {
    if (pending.delete(request)) failure ??= new CartStop("cart_not_verified");
  });
  page.on("requestfinished", request => { pending.delete(request); });
  cartReadChecks.set(page, () => {
    if (failure) throw failure;
    if (pending.size) throw new CartStop("cart_not_verified");
  });
}

async function assertCartReady(page: Page, control: Locator) {
  if (await control.evaluate(element => !!element.closest('[aria-busy="true"]'))) throw new CartStop("cart_not_verified");
  cartReadChecks.get(page)?.();
}

async function assertBuildPage(page: Page) {
  if (policies.get(page)?.refused) throw new CartStop("cart_not_verified");
  assertEmersonCartNavigation(page.url());
  const challenge = await activeEmersonChallenge(page);
  if (challenge) throw new CartStop(challenge);
  if (/^\/login\/?$/.test(new URL(page.url()).pathname)) throw new CartStop("auth_required");
}

async function navigate(page: Page, href: string) {
  if (policies.get(page)?.refused) throw new CartStop("cart_not_verified");
  policies.get(page)?.reset();
  assertEmersonCartNavigation(href);
  const response = await page.goto(href, { waitUntil: "domcontentloaded", timeout: 20_000 });
  // Error documents can contain previously rendered product or cart controls.
  if (response?.status() === 403 || response?.status() === 429 ||
      response?.headers()["cf-mitigated"] === "challenge") throw new CartStop("verification_required");
  if (response?.status() === 401) throw new CartStop("auth_required");
  if (response && !response.ok()) throw new CartStop("cart_not_verified");
  await assertBuildPage(page);
}

export function emersonCartItemsMatch(actual: CartItem[], wanted: CartItem[]): boolean {
  return actual.length === wanted.length && wanted.every((item) => actual.some((row) => row.supplierSku === item.supplierSku && row.quantity === item.quantity));
}

// Quick Order is a lookup only. Never click its Add button. A supplier result
// must resolve to one exact detail link before we use the normal product controls.
async function quickOrderDetail(page: Page, sku: string): Promise<string | undefined> {
  const quick = page.getByRole("button", { name: "Quick Order", exact: true });
  if (!await visible(quick)) return;
  await assertBuildPage(page);
  await quick.click({ timeout: 4_000 });
  const panel = page.getByRole("dialog").filter({ has: page.getByRole("searchbox", { name: "Product code", exact: true }) });
  const input = panel.getByRole("searchbox", { name: "Product code", exact: true });
  await input.waitFor({ state: "visible", timeout: 4_000 });
  if ((await input.inputValue()).trim() && await input.inputValue() !== sku) throw new CartStop("variant_mismatch");
  await input.fill(sku, { timeout: 4_000 });
  const link = panel.getByTestId("go-to-pdp-button");
  await link.waitFor({ state: "visible", timeout: 8_000 }).catch(() => undefined);
  await assertBuildPage(page);
  if (await link.count() !== 1 || !await visible(link)) throw new CartStop("item_not_found");
  const href = await link.getAttribute("href");
  if (!href || await input.inputValue() !== sku) throw new CartStop("variant_mismatch");
  const exact = new URL(href, page.url());
  assertEmersonCartNavigation(exact.href);
  if (exact.origin !== new URL(page.url()).origin || exact.search || exact.hash ||
      !exact.pathname.startsWith("/products/detail/") || exact.pathname.split("/").at(-1) !== sku) {
    throw new CartStop("variant_mismatch");
  }
  for (const candidate of await panel.locator('a[href*="/products/detail/"]').all()) {
    if (await visible(candidate) && new URL((await candidate.getAttribute("href")) ?? "", page.url()).href !== exact.href)
      throw new CartStop("variant_mismatch");
  }
  return exact.href;
}

async function detailTitle(primary: Locator) {
  // The current detail panel contains an H2 for the product AND an H4 for
  // its brand. Only use a unique product heading or a single legacy heading.
  const heading = primary.getByRole("heading", { level: 2 });
  const title = (await heading.count()) === 1 ? heading : primary.getByRole("heading");
  if (await title.count() !== 1) throw new CartStop("variant_mismatch");
  return (await title.innerText({ timeout: 2_000 })).trim();
}

/** Exact search may point to a parent product; its default SKU is never accepted as the requested variant. */
async function openExactEmersonProduct(page: Page, item: SupplierCartPrepareCommand["items"][number]): Promise<{ primary: Locator; readCode: () => Promise<string>; pack: string }> {
  const search = new URL("/shop", page.url());
  search.searchParams.set("query", `"${item.supplierSku}"`);
  await navigate(page, search.toString());
  const exact = await quickOrderDetail(page, item.supplierSku);
  if (exact) return selectEmersonVariant(page, exact, item, item.supplierSku);
  const links = page.locator('a[data-testid="go-to-pdp"]');
  await links.first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => undefined);
  const hrefs = new Set<string>();
  for (const link of await links.all()) {
    if (!(await visible(link))) continue;
    const href = await link.getAttribute("href");
    if (!href) continue;
    const url = new URL(href, page.url());
    assertEmersonCartNavigation(url.toString());
    if (!url.pathname.startsWith("/products/detail/")) throw new CartStop("item_not_found");
    hrefs.add(url.toString());
  }
  if (hrefs.size !== 1) throw new CartStop("item_not_found");
  return selectEmersonVariant(page, [...hrefs][0], item);
}

// Inventory and cart preparation share the option selector and final item-code proof.
// This part may open the package picker, but cannot add an item or set a quantity.
const packLabel = /^\d+(?:[.,]\d+)?\s*[A-Za-z][A-Za-z\s.-]*$/;
const normalizePack = (text: string) => text.trim().toLowerCase()
  .replace(/\s+/g,"").replace(/(capsules?|caps?)$/, "capsules").replace(/(tabs?|tablets?)$/, "tablets")
  .replace(/softgels?$/, "softgels");
const packButtons = (column: Locator) => column.getByRole("button").filter({ hasText: packLabel });

async function selectedPack(column: Locator, expected: string) {
  const controls = (await packButtons(column).all());
  const labels: string[] = [];
  for (const control of controls) if (await visible(control)) labels.push((await control.innerText()).trim());
  if (labels.length) return labels.length === 1 && normalizePack(labels[0]) === normalizePack(expected);
  // A single-size page can present its package in the title instead of a picker.
  const title = await detailTitle(column);
  const labelsInTitle = title.match(/\b\d+(?:[.,]\d+)?\s*(?:tabs?|tablets?|caps?|capsules?|softgels?)\b/gi) ?? [];
  return labelsInTitle.length === 1 && normalizePack(labelsInTitle[0]) === normalizePack(expected);
}

async function selectEmersonVariant(page: Page, href: string, item: { supplierSku: string; packageHint: string }, parentCode?: string) {
  await navigate(page, href);
  const columns = page.locator('[data-testid="aviary-columns"]').filter({ has: page.getByText("Item Code", { exact: true }) })
    .filter({ has: page.getByRole("heading") }).filter({ has: page.getByRole("button", { name: "Add to cart", exact: true }) });
  await columns.first().waitFor({ state: "visible", timeout: 20_000 }).catch(() => undefined);
  const primaryCandidates: Locator[] = [];
  for (const column of await columns.all()) {
    if (await visible(column) && await column.getByRole("button", { name: "Add to cart", exact: true }).count() === 1) primaryCandidates.push(column);
  }
  if (primaryCandidates.length !== 1) throw new CartStop("variant_mismatch");
  const primary = primaryCandidates[0];
  const code = primary.locator('p').filter({ hasText: /^Item Code$/ }).locator('xpath=following-sibling::p[1]');
  const readCode = () => code.innerText({ timeout: 5_000 }).then(value => value.trim());
  const initial = await readCode();
  if (parentCode && initial !== parentCode) throw new CartStop("variant_mismatch");
  let pack = item.packageHint.trim();
  if (initial !== item.supplierSku) {
    const buttons = [];
    for (const button of await packButtons(primary).all()) if (await visible(button)) buttons.push(button);
    if (buttons.length !== 1) throw new CartStop("variant_mismatch");
    const current = normalizePack(await buttons[0].innerText());
    await assertBuildPage(page);
    await buttons[0].click({ timeout: 5_000 });
    const options = page.getByRole("menuitemradio");
    await options.first().waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
    const choices: { label: string; loc: Locator }[] = [];
    for (const option of await options.all()) {
      if (!await visible(option)) continue;
      const label = (await option.innerText()).trim();
      if (!packLabel.test(label) || label.length > 80) throw new CartStop("variant_mismatch");
      if (pack ? normalizePack(label) === normalizePack(pack) : normalizePack(label) !== current) {
        choices.push({ label, loc: option });
      }
    }
    // With no size hint, consider only one unambiguous alternate. Its actual
    // supplier code AND the selected size must agree before any use.
    if (choices.length !== 1) throw new CartStop("variant_mismatch");
    pack = choices[0].label;
    await assertBuildPage(page);
    await choices[0].loc.click({ timeout: 5_000 });
    // React updates the item code without changing the parent URL.
    await code.filter({ hasText: new RegExp(`^${item.supplierSku.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) })
      .waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
  }
  if (await readCode() !== item.supplierSku) throw new CartStop("variant_mismatch");
  if (pack && !await selectedPack(primary, pack)) throw new CartStop("variant_mismatch");
  return { primary, readCode, pack };
}

const unavailableLabel = emersonStockLabels.negative;
type ReviewStock = "in_stock" | "out_of_stock" | "unconfirmed";

async function readVisibleStock(primary: Locator): Promise<ReviewStock> {
  const text = await primary.innerText({ timeout: 2_000 });
  const positive = emersonStockLabels.positive.test(text);
  const negative = unavailableLabel.test(text);
  if (positive === negative || await primary.evaluate(el =>
    !!el.closest('[aria-busy="true"]') || !!el.querySelector('[aria-busy="true"]')) ||
    await primary.innerText({ timeout: 2_000 }) !== text) return "unconfirmed";
  return positive ? "in_stock" : "out_of_stock";
}

/** Exact search may return the default pack. Never copy its price or count. */
export async function readEmersonPackStock(page: Page, parent: string, sku: string, parentCode = "DY0001"): Promise<Record<string,unknown> | null> {
  const url = new URL(parent, page.url());
  const code = /^\/products\/detail\/(?:[^/]+\/){1,5}([A-Za-z0-9._-]+)\/?$/.exec(url.pathname)?.[1];
  if (url.origin !== new URL(page.url()).origin || !code || parentCode !== code || sku === code
      || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(sku) || url.search || url.hash || url.username || url.password) return null;
  // Preserve the independently reviewed pair. Other products require the
  // supplier's exact SKU and an unambiguous visible pack on the same page.
  if (sku === "DY0007" && code !== "DY0001") return null;
  const hint = sku === "DY0007" ? "300 tablets" : "";
  try {
    const exact = await quickOrderDetail(page, sku);
    const { primary, readCode, pack } = await selectEmersonVariant(page, exact ?? url.href, { supplierSku: sku, packageHint: hint }, exact ? sku : code);
    const selected = packButtons(primary);
    const packageHint = pack || (await selected.count() === 1 && await visible(selected) ? (await selected.innerText()).trim() : "");
    const title = await detailTitle(primary);
    const stock = await readVisibleStock(primary);
    const add = primary.getByRole("button", { name: "Add to cart", exact: true });
    const enabled = await visible(add) && await add.isEnabled() && (await add.getAttribute("aria-disabled")) !== "true";
    await assertBuildPage(page);
    if (!title || !packageHint || await readCode() !== sku || !await selectedPack(primary, packageHint)) return null;
    // Confirm the label belongs to the selected pack and survived the variant update.
    const available = stock === "out_of_stock" ? false : stock === "in_stock" && enabled ? true : undefined;
    return { sku, title: title.toLowerCase().includes(packageHint.toLowerCase()) ? title : title + " (" + packageHint + ")", available };
  } catch (error) {
    if (error instanceof CartStop) {
      if (error.reason === "variant_mismatch" || error.reason === "item_not_found") return null;
      if (error.reason === "verification_required" || error.reason === "two_factor_required") {
        throw new SupplierAdapterError(SUPPLIER, error.reason, "Emerson requires verification for this product");
      }
    }
    throw new SupplierAdapterError(SUPPLIER, "parse_failed", "Emerson product could not be verified");
  }
}

type SelectedEmersonProduct = Awaited<ReturnType<typeof selectEmersonVariant>>;

async function checkExactEmersonItem(page: Page, item: SupplierCartPrepareCommand["items"][number], expectedTotal: number,
  adding = false, selected?: SelectedEmersonProduct) {
  const { primary, readCode, pack } = selected ?? await openExactEmersonProduct(page, item);
  const quantity = primary.getByRole("spinbutton", { name: "Quantity selector", exact: true });
  const field = primary.locator('input[data-testid="aviary-quantity-selector-input"]');
  if (await quantity.count() !== 1 || await field.count() !== 1) throw new CartStop("quantity_unavailable");
  if (Number(await field.inputValue()) !== item.quantity) {
    if (!(await visible(field)) || !(await field.isEditable().catch(() => false))) throw new CartStop("quantity_unavailable");
    await field.fill(String(item.quantity), { timeout: 5_000 });
    await field.blur({ timeout: 5_000 });
  }
  if (Number(await field.inputValue()) !== item.quantity || Number(await quantity.getAttribute("aria-valuenow")) !== item.quantity) throw new CartStop("quantity_unavailable");
  const add = primary.getByRole("button", { name: "Add to cart", exact: true });
  if (!(await visible(add)) || !(await add.isEnabled().catch(() => false))) throw new CartStop("quantity_unavailable");
  await assertBuildPage(page);
  // A navigation or quantity change can re-render the variant or reveal a different cart.
  await page.getByRole("button", { name: /^Cart\s*\(\d+\)$/ }).waitFor({ state: "visible", timeout: 10_000 })
    .catch(() => { throw new CartStop("cart_not_verified"); });
  const previousTotal = expectedTotal - item.quantity;
  const expectedHeader = page.getByRole("button", { name: new RegExp(`^Cart\\s*\\(${previousTotal}\\)$`) });
  // The product document can briefly reset an occupied cart to zero. A
  // one-unit order often needs no quantity edit, so blur is not a load signal.
  // Require agreement across renders, then re-read the account and every line
  // control. This supplements the independent empty drawer and later reload.
  const productUrl = page.url();
  for (const delay of adding ? [0,300,300,300] : [0]) {
    if (delay) await new Promise(resolve => setTimeout(resolve,delay));
    if (page.url() !== productUrl) throw new CartStop("variant_mismatch");
    if (!await visible(expectedHeader)) throw new CartStop("unexpected_existing_cart");
    // A late cart render may change the count after isVisible. Inspect the
    // current matches without waiting for the old count to come back.
    const state = await expectedHeader.evaluateAll(nodes =>
      nodes.length !== 1 ? "changed" : nodes[0].closest('[aria-busy="true"]') ? "busy" : "ready");
    if (state === "changed") throw new CartStop("unexpected_existing_cart");
    if (state !== "ready") throw new CartStop("cart_not_verified");
  }
  if (!await createEmersonAccountVerifier(page,SUPPLIER)()) throw new CartStop("auth_required");
  if (await readCode() !== item.supplierSku) throw new CartStop("variant_mismatch");
  if (Number(await field.inputValue()) !== item.quantity || Number(await quantity.getAttribute("aria-valuenow")) !== item.quantity) {
    throw new CartStop("quantity_unavailable");
  }
  await assertBuildPage(page);
  if (unavailableLabel.test(await primary.innerText({ timeout: 2_000 })) ||
    (await add.getAttribute("aria-disabled")) === "true" || !(await add.isEnabled())) throw new CartStop("quantity_unavailable");
  if (await readCode() !== item.supplierSku || (pack && !await selectedPack(primary, pack))) throw new CartStop("variant_mismatch");
  if (page.url() !== productUrl || !await visible(expectedHeader)) throw new CartStop("unexpected_existing_cart");
  await assertCartReady(page, expectedHeader);
  return add;
}

async function addExactEmersonItem(page: Page, item: SupplierCartPrepareCommand["items"][number], expectedTotal: number,
  beforeMutation: () => void | Promise<void>, selected?: SelectedEmersonProduct) {
  const add = await checkExactEmersonItem(page, item, expectedTotal, true, selected);
  await beforeMutation(); // Timeout after this point cannot safely be retried, even if the response was lost.
  permitCartEdit(page, "add");
  await add.click({ timeout: 10_000, noWaitAfter: true });
  await page.getByRole("button", { name: new RegExp(`^Cart\\s*\\(${expectedTotal}\\)$`) })
    .waitFor({ state: "visible", timeout: 20_000 });
  // Emerson replaces the selected pack's Add button with View cart. A second
  // such link can appear elsewhere on the page. Neither is a write receipt.
  // Never query or click Add again. Both callers navigate to the fixed cart
  // document and verify the actual lines before they can do anything else.
  await page.getByRole("link", { name: "View cart", exact: true }).first().waitFor({ state: "visible", timeout: 5_000 });
  await assertBuildPage(page);
  cartReadChecks.get(page)?.();
}

const addressText = (value: string) => value.normalize("NFKC").toLocaleLowerCase("en-US").replace(/[^\p{L}\p{N}]/gu, "");

/** Formatting alone may differ; no omitted apartment, changed street, or inferred recipient is accepted. */
export function emersonShippingTextMatches(value: string, shipping: SupplierCartPrepareCommand["shipping"], stateLabel: string, stateCode = shipping.province): boolean {
  const prefix = [shipping.firstName, shipping.lastName, shipping.address1, shipping.address2, shipping.city];
  const actual = addressText(value);
  return [shipping.province, stateLabel, stateCode].some(state => ["", "United States"].some(country => {
    const beforePostal = addressText([...prefix, state].join(" ")), postal = addressText(shipping.postalCode), suffix = addressText(country);
    if (actual === `${beforePostal}${postal}${suffix}`) return true;
    // Supplier address validation may enrich a source ZIP5 with its ZIP+4; never replace a source ZIP+4 or ZIP5.
    return /^\d{5}$/.test(shipping.postalCode) && new RegExp(`^${beforePostal}${postal}\\d{4}${suffix}$`, "u").test(actual);
  }));
}

async function matchingShippingRadio(page: Page, shipping: SupplierCartPrepareCommand["shipping"], state: { label: string; value: string }, allowMissing = false): Promise<Locator | undefined> {
  const matching: Locator[] = [];
  const panel = page.locator('#panel-patient-addresses[role="tabpanel"]');
  for (const radio of await panel.locator('input[type="radio"][name="shipping"]').all()) {
    const label = radio.locator("xpath=parent::label");
    if (await label.count() !== 1 || await label.locator("address h5").count() !== 1 || await label.locator("address p").count() !== 1) continue;
    const recipient = await label.locator("address h5").innerText(), address = await label.locator("address p").innerText();
    if (addressText(recipient) === addressText(`${shipping.firstName} ${shipping.lastName}`)
      && emersonShippingTextMatches(`${recipient} ${address}`, shipping, state.label, state.value)) matching.push(radio);
  }
  if (!matching.length && allowMissing) return undefined;
  if (matching.length !== 1) throw new CartStop("shipping_mismatch");
  return matching[0];
}

async function applyEmersonShipping(page: Page, shipping: SupplierCartPrepareCommand["shipping"], beforeMutation: () => void): Promise<{ label: string; value: string }> {
  await navigate(page, new URL("/checkout/shipping", page.url()).href);
  const billingSame = page.getByRole("checkbox", { name: "Shipping & billing address are the same", exact: true });
  await billingSame.waitFor({ state: "visible", timeout: 20_000 });
  await assertBuildPage(page);
  beforeMutation();
  await billingSame.uncheck({ timeout: 5_000 });
  if (await billingSame.isChecked()) throw new CartStop("shipping_mismatch");
  await page.getByRole("tab", { name: "Patient addresses", exact: true }).click({ timeout: 5_000 });
  const sourceState = { label: shipping.province, value: shipping.province };
  const existing = await matchingShippingRadio(page, shipping, sourceState, true);
  if (existing) {
    await assertBuildPage(page);
    if (!(await existing.isChecked())) { beforeMutation(); permitCartEdit(page,"shipping"); await existing.check({ timeout: 5_000 }); }
    if (!(await existing.isChecked()) || await billingSame.isChecked()) throw new CartStop("shipping_mismatch");
    return sourceState;
  }
  await page.getByRole("button", { name: "Add new patient address", exact: true }).click({ timeout: 5_000 });
  const firstName = page.locator("#firstname");
  await firstName.waitFor({ state: "visible", timeout: 5_000 });
  const modal = firstName.locator('xpath=ancestor::*[.//input[@id="lastname"] and .//button[normalize-space(.)="Save address"]][1]');
  if (await modal.count() !== 1) throw new CartStop("shipping_unavailable");
  const country = modal.locator("input#country");
  if (!(await country.isDisabled()) || await country.inputValue() !== "United States") throw new CartStop("shipping_unavailable");
  const state = modal.locator("select#state"), candidates: Array<{ value: string; label: string }> = [];
  for (const option of await state.locator("option").all()) {
    const value = await option.getAttribute("value") ?? "", label = (await option.innerText()).trim();
    if (addressText(value) === addressText(shipping.province) || addressText(label) === addressText(shipping.province)) candidates.push({ value, label });
  }
  if (candidates.length !== 1) throw new CartStop("shipping_unavailable");
  // If Shopify supplied a province code, the observed selector supplies its exact full name before reuse.
  const mappedExisting = await matchingShippingRadio(page, shipping, candidates[0], true);
  if (mappedExisting) {
    await page.getByRole("button", { name: "Close modal", exact: true }).click({ timeout: 5_000 });
    await modal.waitFor({ state: "hidden", timeout: 5_000 });
    await assertBuildPage(page);
    if (await billingSame.isChecked()) throw new CartStop("shipping_mismatch");
    if (!(await mappedExisting.isChecked())) { beforeMutation(); permitCartEdit(page,"shipping"); await mappedExisting.check({ timeout: 5_000 }); }
    if (!(await mappedExisting.isChecked()) || await billingSame.isChecked()) throw new CartStop("shipping_mismatch");
    return candidates[0];
  }
  const fields = { firstname: shipping.firstName, lastname: shipping.lastName, address1: shipping.address1,
    address2: shipping.address2, city: shipping.city, zipcode: shipping.postalCode };
  for (const [id, value] of Object.entries(fields)) {
    const field = modal.locator(`#${id}`);
    if (!(await visible(field)) || !(await field.isEditable())) throw new CartStop("shipping_unavailable");
    await field.fill(value, { timeout: 5_000 });
    if (await field.inputValue() !== value) throw new CartStop("shipping_mismatch");
  }
  await state.selectOption({ value: candidates[0].value }, { timeout: 5_000 });
  if (await state.inputValue() !== candidates[0].value || await billingSame.isChecked()) throw new CartStop("shipping_mismatch");
  await assertBuildPage(page);
  beforeMutation();
  permitCartEdit(page, "address");
  await modal.getByRole("button", { name: "Save address", exact: true }).click({ timeout: 10_000, noWaitAfter: true });
  await modal.waitFor({ state: "hidden", timeout: 20_000 });
  await assertBuildPage(page);
  const radio = await matchingShippingRadio(page, shipping, candidates[0]);
  if (!radio) throw new CartStop("shipping_mismatch");
  if (!(await radio.isChecked())) {
    if (await billingSame.isChecked()) throw new CartStop("shipping_mismatch");
    beforeMutation();
    permitCartEdit(page, "shipping");
    await radio.check({ timeout: 5_000 });
  }
  if (!(await radio.isChecked()) || await billingSame.isChecked()) throw new CartStop("shipping_mismatch");
  return candidates[0];
}

/** Only observed catalog/cart/shipping documents; no payment, order, or account-administration navigation. */
export function assertEmersonCartNavigation(value: string): void {
  const url = new URL(value);
  if (!emersonCartRequestAllowed(value,"GET") || url.hash || [...url.searchParams.keys()].some(key => url.pathname !== "/shop" || key !== "query"))
    throw new CartStop("cart_not_verified");
  if (url.protocol !== "https:" || url.port || url.username || url.password || !["emersonecologics.com", "www.emersonecologics.com"].includes(url.hostname)
    || !(/^\/(?:shop|emerson|login)?\/?$/.test(url.pathname) || /^\/products\/detail\//.test(url.pathname)
      || /^\/checkout(?:\/shipping)?\/?$/.test(url.pathname))) throw new CartStop("cart_not_verified");
}

export async function readEmersonCartItems(page: Page): Promise<CartItem[]> {
  const items: CartItem[] = [];
  const rows = await page.locator('div[data-e2e$="-wrapper"]').all();
  for (const row of rows) {
    const quantity = row.getByRole("spinbutton", { name: "Item quantity widget", exact: true });
    if (!(await quantity.count())) continue;
    const skus = new Set<string>();
    for (const link of await row.locator('a[href*="/products/detail/"]').all()) {
      const href = await link.getAttribute("href");
      if (!href) continue;
      const url = new URL(href, ORIGIN);
      assertEmersonCartNavigation(url.toString());
      skus.add(decodeURIComponent(url.pathname.split("/").filter(Boolean).at(-1) ?? ""));
    }
    const field = row.locator('input[data-e2e="product-quantity-input"]');
    const value = await field.inputValue({ timeout: 5_000 });
    const count = Number(value), accessibleCount = Number(await quantity.getAttribute("aria-valuenow"));
    if (skus.size !== 1 || !Number.isSafeInteger(count) || count < 1 || count !== accessibleCount) throw new CartStop("cart_not_verified");
    items.push({ supplierSku: [...skus][0], quantity: count });
  }
  if (new Set(items.map((item) => item.supplierSku)).size !== items.length) throw new CartStop("cart_not_verified");
  // Product links on their own can be recommendations. Cross-check every
  // rendered total and independent removal control against the parsed rows so
  // a newly formatted or partly loaded extra line can't silently disappear.
  const expectedUnits = items.reduce((n,item) => n + item.quantity, 0);
  const totals = page.getByRole("heading", { name: /^[\d,]+\s+units?$/i });
  for (const total of await totals.all()) {
    const units = (await total.innerText()).trim().match(/^(\d+)\s+units?$/i);
    if (!units || Number(units[1]) !== expectedUnits) throw new CartStop("cart_not_verified");
  }
  const removals = await page.getByRole("button", { name: "Remove", exact: true }).count();
  if (removals && removals !== items.length) throw new CartStop("cart_not_verified");
  cartReadChecks.get(page)?.();
  return items;
}

async function openEmersonCartBrowser(browser: Browser, cookie: string, cartOnly = false, observe?: ObserveSignIn, session?: BrowserSession): Promise<Page> {
  const context = await browser.newContext({ serviceWorkers: "block" });
  if (session) await session.restore(context);
  else await context.addCookies(emersonSessionCookies(cookie));
  const page = await context.newPage();
  return openEmersonCartPage(page, cartOnly, session, context, session?.storefront ?? ORIGIN).catch(error => holdAccountCheck(page, error, observe));
}

async function holdAccountCheck(page: Page, error: unknown, observe?: ObserveSignIn): Promise<never> {
  if (observe && error instanceof CartStop && (error.reason === "two_factor_required" || error.reason === "verification_required")) {
    await observeHeldSignIn(page, observe, error.notice ?? (error.reason === "two_factor_required" ? "code_requested" : "human_check")).catch(() => undefined);
  }
  throw error;
}

async function openEmersonCartPage(page: Page, cartOnly: boolean, session?: BrowserSession, context = page.context(), origin = new URL(page.url()).origin) {
  trackCartReads(page);
  const policy = createCartPolicy(cartOnly);
  policies.set(page,policy);
  await context.routeWebSocket?.("**/*", socket => { void socket.close(); });
  await context.route("**/*", async (route) => {
    const request = route.request();
    const doc = request.isNavigationRequest();
    const deny = () => {
      if (doc || /(^|\.)emersonecologics\.com$/i.test(new URL(request.url()).hostname)) policy.deny();
      return route.abort("blockedbyclient");
    };
    try {
      if (policy.refused) return deny();
      if (doc) {
        policy.reset();
        if (request.frame() !== page.mainFrame() || request.method() !== "GET") return deny();
        assertEmersonCartNavigation(request.url());
        if (cartOnly && /^\/checkout\/.+/.test(new URL(request.url()).pathname)) return deny();
      }
      if (request.method()==="POST" && (request.frame() !== page.mainFrame() ||
        !/^application\/json(?:;|$)/i.test(request.headers()["content-type"] ?? ""))) return deny();
      if (!policy.accept(request.url(),request.method(),request.postData() ?? "")) return deny();
      // A redirect can otherwise inherit a method and body without a new route event.
      if (doc || request.method()==="POST") {
        const response = await route.fetch({maxRedirects:0,maxRetries:0,timeout:20_000});
        try {
          if (response.status()>=300 && response.status()<400) return deny();
          await route.fulfill({response});
        } finally { await response.dispose(); }
        return;
      }
      return route.continue();
    } catch { return deny(); }
  });
  page.setDefaultTimeout(5_000);
  const shop = new URL("/shop", origin).href;
  assertEmersonCartNavigation(shop);
  const response = await page.goto(shop, { waitUntil: "domcontentloaded", timeout: 45_000 });
  if (response?.status() === 403) throw new CartStop("verification_required", "access_denied");
  if (response?.status() === 429) throw new CartStop("verification_required", "too_many_attempts");
  if (response?.headers()["cf-mitigated"] === "challenge") throw new CartStop("verification_required", "access_denied");
  if (response && !response.ok() && response.status() !== 401) throw new Error("Emerson storefront unavailable");
  assertEmersonCartNavigation(page.url());
  try {
    await requireEmersonSession(page, SUPPLIER, 20_000);
  } catch (error) {
    if (error instanceof EmersonSessionExpiredError) throw error;
    if (error instanceof SupplierAdapterError) {
      if (error.kind === "two_factor_required" || error.kind === "verification_required") throw new CartStop(error.kind);
      if (error.authIssue === "existing_session_unverified") throw new CartStop("auth_required");
    }
    throw error;
  }
  // An HTTP failure alone cannot authorize a cart or a new sign-in.
  if (response?.status() === 401) throw new CartStop("auth_required");
  await session?.verified(page);
  return page;
}

async function verifyEmptyEmersonCart(page: Page, closeDrawer = false) {
  // Account details and cart contents load independently on the same storefront.
  await page.getByRole("button", { name: /^Cart\s*\(\d+\)$/ }).waitFor({ state: "visible", timeout: 20_000 })
    .catch(() => { throw new CartStop("cart_not_verified"); });
  await assertBuildPage(page);
  if (await page.getByRole("button", { name: /^Cart\s*\([1-9][0-9]*\)$/ }).isVisible().catch(() => false)) throw new CartStop("unexpected_existing_cart");
  const emptyCart = page.getByRole("button", { name: /^Cart\s*\(0\)$/ });
  if (!(await emptyCart.isVisible().catch(() => false))) throw new CartStop("cart_not_verified");
  await emptyCart.click({ timeout: 5_000 });
  const empty = page.getByText("Your cart is empty", { exact: true });
  await empty.waitFor({ state: "visible", timeout: 10_000 });
  // A freshly loaded account may display a provisional zero. Confirm the
  // drawer and the count still agree after hydration. The product page checks
  // the expected count again immediately before each Add.
  await new Promise(resolve => setTimeout(resolve, 850));
  await assertBuildPage(page);
  if (await page.getByRole("button", { name: /^Cart\s*\([1-9][0-9]*\)$/ }).isVisible().catch(() => false))
    throw new CartStop("unexpected_existing_cart");
  if (!await visible(empty)) throw new CartStop("cart_not_verified");
  await assertCartReady(page, empty);
  if (!await visible(emptyCart)) {
    // A modal drawer may hide the header from assistive technology.
    await page.keyboard.press("Escape");
    await emptyCart.waitFor({ state: "visible", timeout: 2_000 }).catch(() => undefined);
    if (!await visible(emptyCart)) throw new CartStop("cart_not_verified");
  }
  await assertCartReady(page, emptyCart);
  if (closeDrawer && await visible(empty)) {
    await page.keyboard.press("Escape");
    await empty.waitFor({ state: "hidden", timeout: 3_000 })
      .catch(() => { throw new CartStop("cart_not_verified"); });
  }
}

const testItem = { supplierSku: "DY0007", packageHint: "300 tablets", quantity: 1 };
const reviewProductPath = "/products/detail/BodyHealth/perfectamino-tablets/U3ByZWU6OlByb2R1Y3QtOTMwODc%3D/DY0007";
export type EmersonReviewResult = {
  stock: ReviewStock;
  cart: "empty" | "occupied" | "one_verified" | "unconfirmed";
  outcome: "prepared" | "held" | "uncertain";
  verificationRequired?: true;
};

/** A single explicit review request on the operator's already verified tab. */
export async function prepareSignedInEmersonReview(page: Page, session: BrowserSession): Promise<EmersonReviewResult> {
  let stock: ReviewStock = "unconfirmed";
  let cart: EmersonReviewResult["cart"] = "unconfirmed";
  let attemptedAdd = false;
  try {
    // Cart-only policy prohibits shipping navigation and changes. This flow
    // issues at most one Add grant and never issues a removal grant.
    await openEmersonCartPage(page, true, session);
    const product = await selectEmersonVariant(page, new URL(reviewProductPath, page.url()).href, testItem, testItem.supplierSku);
    stock = await readVisibleStock(product.primary);
    if (await product.readCode() !== testItem.supplierSku || !await selectedPack(product.primary, testItem.packageHint))
      return { stock: "unconfirmed", cart, outcome: "held" };
    await verifyEmptyEmersonCart(page, true);
    cart = "empty";
    if (stock !== "in_stock") return { stock, cart, outcome: "held" };
    try {
      await addExactEmersonItem(page, testItem, 1, async () => {
        stock = await readVisibleStock(product.primary);
        if (stock !== "in_stock") throw new CartStop("quantity_unavailable");
        if (await product.readCode() !== testItem.supplierSku || !await selectedPack(product.primary, testItem.packageHint)) {
          stock = "unconfirmed";
          throw new CartStop("variant_mismatch");
        }
        const emptyHeader = page.getByRole("button", { name: /^Cart\s*\(0\)$/ });
        if (!await visible(emptyHeader)) throw new CartStop("unexpected_existing_cart");
        await assertCartReady(page, emptyHeader);
        attemptedAdd = true;
      }, product);
    } catch (error) {
      if (!attemptedAdd) throw error;
      // An interrupted Add is reconciled by reading the cart, never repeating it.
      await assertBuildPage(page);
    }
    const summary = new URL("/checkout", page.url()).href; // Emerson's View cart document.
    for (let read = 0; read < 2; read++) {
      await navigate(page, summary);
      await page.getByRole("spinbutton", { name: "Item quantity widget", exact: true }).first()
        .waitFor({ state: "visible", timeout: 15_000 });
      if (!emersonCartItemsMatch(await readEmersonCartItems(page), [testItem]))
        return { stock, cart: "unconfirmed", outcome: "uncertain" };
    }
    return { stock, cart: "one_verified", outcome: "prepared" };
  } catch (error) {
    if (attemptedAdd) return { stock, cart: "unconfirmed", outcome: "uncertain" };
    if (error instanceof CartStop && error.reason === "unexpected_existing_cart") cart = "occupied";
    else if (error instanceof CartStop && error.reason === "cart_not_verified") cart = "unconfirmed";
    if (error instanceof CartStop && (error.reason === "verification_required" || error.reason === "two_factor_required"))
      return { stock, cart: "unconfirmed", outcome: "held", verificationRequired: true };
    return { stock, cart, outcome: "held" };
  }
}

export type CurrentEmersonCart = "cart_empty_now" | "existing_cart" | "cart_unconfirmed" | "challenge_required" | "mfa_required";

/**
 * Current state only. No credential renewal, product search, checkout, change,
 * screenshot or cart contents. Two separately loaded storefronts must agree.
 * A read never supplies historical proof of a test or a prepared order.
 */
export async function inspectCurrentEmersonCart(session: BrowserSession, launch = launchSupplierBrowser,
  lease?: EmersonVerifiedShop): Promise<CurrentEmersonCart> {
  let browser: Browser | undefined;
  let retained = false;
  try {
    const held = await lease?.take();
    let page: Page;
    if (held) {
      browser = held.browser;
      page = held.page;
    }
    else {
      browser = await launch();
      const fresh = await browser.newContext({ serviceWorkers:"block", acceptDownloads:false });
      await session.restore(fresh);
      page = await fresh.newPage();
    }
    const context = page.context();
    trackCartReads(page);
    const shop = new URL("/shop", session.storefront ?? ORIGIN);
    assertEmersonCartNavigation(shop.href);
    let uncertain = false;
    const readOnly = async (route: Route) => {
      const request = route.request(), url = new URL(request.url());
      const portal = url.hostname === "emersonecologics.com" || url.hostname.endsWith(".emersonecologics.com");
      const read = ["GET","HEAD","OPTIONS"].includes(request.method());
      const document = request.isNavigationRequest();
      if (url.protocol !== "https:" || url.username || url.password || url.port ||
          (document && (request.frame() !== page.mainFrame() || url.href !== shop.href)) ||
          !read || !emersonCartRequestAllowed(url.href,request.method())) {
        if (portal || document) uncertain = true;
        return route.abort("blockedbyclient");
      }
      return route.continue();
    };
    await context.route("**/*", readOnly);
    for (let pass = 0; pass < 2; pass++) {
      const response = await page.goto(shop.href, { waitUntil:"domcontentloaded", timeout:20_000 });
      if (response && ([403,429].includes(response.status()) || response.headers()["cf-mitigated"] === "challenge")) return "challenge_required";
      if (!response || response.status() !== 200 || response.request().redirectedFrom() || page.url() !== shop.href) return "cart_unconfirmed";
      await requireEmersonSession(page,SUPPLIER,12_000);
      await verifyEmptyEmersonCart(page);
      if (uncertain || page.url() !== shop.href || !await createEmersonAccountVerifier(page,SUPPLIER)()
        || page.url() !== shop.href) return "cart_unconfirmed";
      cartReadChecks.get(page)?.();
    }
    // One session capture advances its version. Commit only the final page
    // after both independent checks agree, never the first half of a check.
    if (uncertain) return "cart_unconfirmed";
    await session.verified(page);
    cartReadChecks.get(page)?.();
    // Preserve only the original account tab. The next job still installs
    // its own policy and verifies the account and empty cart again.
    if (held && lease && !uncertain) {
      if (!session.current?.() || page.url() !== shop.href) return "cart_unconfirmed";
      lease.confirm(page);
      if (await lease.offer(held.browser, page)) {
        try {
          // The idle page is already paused. Remove only this inspection's
          // handler, never a pre-existing account or browser restriction.
          await context.unroute("**/*", readOnly);
          cartReadChecks.get(page)?.();
          if (uncertain || !session.current() || page.url() !== shop.href) return "cart_unconfirmed";
          retained = true;
        } finally {
          if (!retained) lease.discard();
        }
      }
    }
    return uncertain ? "cart_unconfirmed" : "cart_empty_now";
  } catch (error) {
    if (error instanceof EmersonSessionExpiredError) return "cart_unconfirmed";
    if (error instanceof CartStop && error.reason === "unexpected_existing_cart") return "existing_cart";
    const kind = error instanceof CartStop ? error.reason : error instanceof SupplierAdapterError ? error.kind : undefined;
    return kind === "verification_required" ? "challenge_required" : kind === "two_factor_required" ? "mfa_required" : "cart_unconfirmed";
  } finally { if (!retained) await browser?.close().catch(() => undefined); }
}

export type CartTestStatus = "passed" | "existing_cart" | "not_added" | "cleanup_unverified"
  | "removed_cart_changed" | "auth_required" | "credentials_rejected" | "login_confirmation_missing"
  | "mfa_required" | "challenge_required" | "unavailable";

export type EmptyCartPhoto = { capturedAt: string; png: string };
export type CaptureCartPhoto = (photo: EmptyCartPhoto) => void;

async function captureEmptyCartMessage(page: Page, capture: CaptureCartPhoto) {
  // Only this small, exact supplier message may be photographed. Never capture an account or login page.
  const message = page.getByText("Your cart is empty", { exact: true });
  const bounds = await message.boundingBox({ timeout: 1_500 });
  if (!bounds || bounds.width > 600 || bounds.height > 80 || bounds.width < 1 || bounds.height < 1) return;
  const pixels = await message.screenshot({ type: "png", timeout: 2_000, scale: "css" });
  if (pixels.length > 24_576) return;
  capture({ capturedAt: new Date().toISOString(), png: pixels.toString("base64") });
}

/** Uses the normal product builder, then verifies and removes just the test line on View cart. */
export async function testEmersonCart(cookie: string, launch = launchSupplierBrowser, capture?: CaptureCartPhoto, observe?: ObserveSignIn, session?: BrowserSession): Promise<CartTestStatus> {
  const browser = await launch();
  try { return await runEmersonCartTest(() => openEmersonCartBrowser(browser, cookie, true, observe, session), capture); }
  finally { await browser.close().catch(() => undefined); }
}

export function testSignedInEmersonCart(page: Page, capture?: CaptureCartPhoto, observe?: ObserveSignIn, session?: BrowserSession): Promise<CartTestStatus> {
  return runEmersonCartTest(() => openEmersonCartPage(page, true, session).catch(error => holdAccountCheck(page, error, observe)), capture);
}

async function runEmersonCartTest(openPage: () => Promise<Page>, capture?: CaptureCartPhoto): Promise<CartTestStatus> {
  let attemptedAdd = false;
  let stage = "account";
  try {
    const page = await openPage();
    stage = "initial_empty";
    await verifyEmptyEmersonCart(page);
    stage = "product";
    try {
      await addExactEmersonItem(page, testItem, 1, async () => {
        if (!await visible(page.getByRole("button", { name: /^Cart\s*\(0\)$/ }))) throw new CartStop("unexpected_existing_cart");
        attemptedAdd = true;
        stage = "add";
      });
    } catch (error) {
      if (!attemptedAdd) throw error;
      // A lost response after Add still requires readback and cleanup. Never add twice.
    }
    await navigate(page, new URL("/checkout", page.url()).href); // Emerson's View cart document; shipping and payment are blocked.
    await page.getByRole("spinbutton", { name: "Item quantity widget", exact: true }).first().waitFor({state:"visible", timeout:15_000});
    const items = await readEmersonCartItems(page);
    if (!emersonCartItemsMatch(items, [testItem])) return "cleanup_unverified";
    stage = "remove";
    const exactRow = page.locator('div[data-e2e$="-wrapper"]').filter({
      has: page.locator('a[href$="/DY0007"]'),
    }).filter({has: page.getByRole("spinbutton", {name:"Item quantity widget", exact:true})});
    if (await exactRow.count() !== 1) return "cleanup_unverified";
    const remove = exactRow.getByRole("button", { name: /remove|trash|delete/i });
    if (await remove.count() !== 1 || !await visible(remove)) return "cleanup_unverified";
    if (Number(await exactRow.locator('input[data-e2e="product-quantity-input"]').inputValue()) !== 1) return "cleanup_unverified";
    await assertBuildPage(page);
    permitCartEdit(page, "remove");
    await remove.click({timeout:8_000});
    await exactRow.waitFor({state:"detached", timeout:15_000});
    stage = "final_empty";
    await navigate(page, new URL("/shop", page.url()).href);
    await page.getByRole("button", { name: /^Cart\s*\(\d+\)$/ }).waitFor({state:"visible", timeout:20_000});
    if (await visible(page.getByRole("button", {name: /^Cart\s*\([1-9]\d*\)$/}))) {
      await navigate(page, new URL("/checkout", page.url()).href);
      await page.getByRole("spinbutton",{name:"Item quantity widget",exact:true}).first().waitFor({state:"visible",timeout:15_000});
      const remaining = await readEmersonCartItems(page);
      return remaining.length && remaining.every(item => item.supplierSku !== testItem.supplierSku) ? "removed_cart_changed" : "cleanup_unverified";
    }
    await verifyEmptyEmersonCart(page);
    if (capture) await captureEmptyCartMessage(page, capture).catch(() => undefined);
    return "passed";
  } catch (error) {
    console.info("[supplier-cart-test] Stopped at", stage);
    if (attemptedAdd) return "cleanup_unverified";
    if (error instanceof EmersonSessionExpiredError) throw error;
    if (error instanceof CartStop && error.reason === "unexpected_existing_cart") return "existing_cart";
    if (error instanceof CartStop && error.reason === "auth_required") return "auth_required";
    if (error instanceof CartStop && error.reason === "verification_required") return "challenge_required";
    if (error instanceof CartStop && error.reason === "two_factor_required") return "mfa_required";
    if (error instanceof SupplierAdapterError) throw error;
    return stage === "account" ? "unavailable" : "not_added";
  }
}

/** One browser lease. Positive session expiry is thrown only before any supplier mutation and after close. */
export async function prepareEmersonCart(command: SupplierCartPrepareCommand, cookie: string, options: {
  launchBrowser?: () => Promise<Browser>;
  verifiedPage?: Page;
  session?: BrowserSession;
} = {}): Promise<SupplierCartPrepareReceipt> {
  if (command.supplierKey !== SUPPLIER) return cartPrepareReceipt(command, "blocked", "unsupported_supplier");
  if (command.shipping.country !== "US" || command.shipping.company.trim()) return cartPrepareReceipt(command, "blocked", "shipping_unavailable");
  let browser: Browser | undefined;
  let mutated = false;
  try {
    let page: Page;
    if (options.verifiedPage) {
      page = await openEmersonCartPage(options.verifiedPage, false, options.session);
    } else {
      try { browser = await (options.launchBrowser ?? launchSupplierBrowser)(); }
      catch { return cartPrepareReceipt(command, "blocked", "worker_unavailable"); }
      page = await openEmersonCartBrowser(browser, cookie, false, undefined, options.session);
    }
    await verifyEmptyEmersonCart(page);
    // Discover a missing or restricted later line before touching the single supplier cart.
    // Each exact item is checked again immediately before its Add.
    if (command.items.length > 1) {
      for (const item of command.items) await checkExactEmersonItem(page, item, item.quantity);
    }
    const added: CartItem[] = [];
    for (const item of command.items) {
      await addExactEmersonItem(page, item, added.reduce((sum, row) => sum + row.quantity, item.quantity), () => { mutated = true; });
      added.push({ supplierSku: item.supplierSku, quantity: item.quantity });
      await navigate(page, new URL("/checkout", page.url()).href);
      await page.getByRole("spinbutton", { name: "Item quantity widget", exact: true }).first()
        .waitFor({ state: "visible", timeout: 20_000 }).catch(() => undefined);
      if (!emersonCartItemsMatch(await readEmersonCartItems(page), added)) throw new CartStop("cart_not_verified");
    }
    const state = await applyEmersonShipping(page, command.shipping, () => { mutated = true; });
    // Full document reloads prove provider-side persistence, not optimistic local form state.
    await navigate(page, new URL("/checkout", page.url()).href);
    await page.getByRole("spinbutton", { name: "Item quantity widget", exact: true }).first()
      .waitFor({ state: "visible", timeout: 20_000 });
    const finalItems = await readEmersonCartItems(page);
    if (!emersonCartItemsMatch(finalItems, command.items)) throw new CartStop("cart_not_verified");
    await navigate(page, new URL("/checkout/shipping", page.url()).href);
    const billingSame = page.getByRole("checkbox", { name: "Shipping & billing address are the same", exact: true });
    await billingSame.waitFor({ state: "visible", timeout: 20_000 });
    if (await billingSame.isChecked()) throw new CartStop("shipping_mismatch");
    await page.getByRole("tab", { name: "Patient addresses", exact: true }).click({ timeout: 5_000 });
    const selected = await matchingShippingRadio(page, command.shipping, state);
    if (!selected || !(await selected.isChecked())) throw new CartStop("shipping_mismatch");
    await assertBuildPage(page);
    cartReadChecks.get(page)?.();
    return { protocolVersion: command.protocolVersion, commandId: command.commandId, draftId: command.draftId,
      fingerprint: command.fingerprint, supplierKey: command.supplierKey, status: "prepared", verifiedAt: new Date().toISOString(),
      items: finalItems, shippingApplied: true, shippingMatches: true, orderSubmitted: false, paymentSubmitted: false };
  } catch (error) {
    if (!mutated && error instanceof EmersonSessionExpiredError) throw error;
    const reason = error instanceof CartStop ? error.reason : error instanceof SupplierAdapterError && error.kind === "two_factor_required"
      ? "two_factor_required" : error instanceof SupplierAdapterError && error.kind === "verification_required" ? "verification_required" : "cart_not_verified";
    if (mutated) return cartPrepareReceipt(command, "unknown", error instanceof CartStop || error instanceof SupplierAdapterError ? reason : "outcome_unknown");
    return cartPrepareReceipt(command, "blocked", reason);
  } finally { await browser?.close().catch(() => undefined); }
}
