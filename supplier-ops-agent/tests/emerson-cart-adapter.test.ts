import assert from "node:assert/strict";
import test from "node:test";
import type { Browser, Page } from "playwright";
import { assertEmersonCartNavigation, emersonCartRequestAllowed, emersonCartItemsMatch, emersonShippingTextMatches, readEmersonCartItems, prepareEmersonCart, testEmersonCart, testSignedInEmersonCart } from "../src/suppliers/emerson-cart-adapter.ts";
import { EmersonCatalogSupplierAdapter, EmersonSessionExpiredError } from "../src/suppliers/emerson-catalog-adapter.ts";
import { cartPrepareReceipt, type SupplierCartPrepareCommand } from "../src/suppliers/cart-preparation.ts";
import { SupplierAdapterError } from "../src/suppliers/types.ts";

const command: SupplierCartPrepareCommand = { protocolVersion: "supplier_cart_prepare_v1", commandId: "79a6320b-cfc7-458b-ab07-e30805b960a2",
  draftId: "083632d2-92f4-4578-88ca-c3fc7b68e009", fingerprint: "a".repeat(64), supplierKey: "emerson-ecologics",
  items: [{ supplierSku: "DY0007", quantity: 1, packageHint: "300 tablets" }],
  shipping: { name: "Test Recipient", firstName: "Test", lastName: "Recipient", company: "", address1: "1 Example Street", address2: "",
    city: "Richmond", province: "Virginia", postalCode: "23220", country: "US" } };
const supplier = { id: "emerson-ecologics", name: "Emerson Ecologics", mode: "website" as const, brands: [], notes: "" };

test("cart navigation permits observed product/cart/shipping documents but never final checkout or foreign hosts", () => {
  for (const path of ["/shop", "/shop?query=DY0007", "/emerson", "/login", "/products/detail/perfect-amino/DY0007", "/checkout", "/checkout/shipping"]) {
    assert.doesNotThrow(() => assertEmersonCartNavigation(`https://www.emersonecologics.com${path}`));
  }
  for (const url of ["https://foreign.test/checkout", "https://api.emersonecologics.com/checkout", "http://www.emersonecologics.com/shop",
    "https://user:secret@www.emersonecologics.com/shop", "https://www.emersonecologics.com/checkout/payment",
    "https://www.emersonecologics.com/checkout/review", "https://www.emersonecologics.com/account/orders", "https://www.emersonecologics.com/logout"]) {
    assert.throws(() => assertEmersonCartNavigation(url));
  }
});

test("request guard blocks payment/order operations even outside document navigation", () => {
  for (const path of ["/api/orders", "/api/payment", "/checkout/payment", "/checkout/submit", "/place-order", "/submit_order"]) {
    assert.equal(emersonCartRequestAllowed(`https://www.emersonecologics.com${path}`, "POST"), false);
  }
  assert.equal(emersonCartRequestAllowed("https://www.emersonecologics.com/checkout", "POST"), false);
  for (const operation of ["createOrder", "placeOrder", "submitOrder", "completeCheckout", "capturePayment", "orderCreate"]) {
    assert.equal(emersonCartRequestAllowed("https://www.emersonecologics.com/graphql", "POST", JSON.stringify({ operationName: operation })), false);
  }
  assert.equal(emersonCartRequestAllowed("https://www.emersonecologics.com/checkout/shipping", "GET"), true);
  // A label is insufficient. The operation body and a matching one-use edit must both exist.
  assert.equal(emersonCartRequestAllowed("https://www.emersonecologics.com/graphql", "POST", '{"operationName":"addToCart"}'), false);
});

test("cart equality requires all exact SKU quantities, never extra lines or a related size", () => {
  assert.equal(emersonCartItemsMatch([{ supplierSku: "DY0007", quantity: 1 }], command.items), true);
  for (const actual of [[], [{ supplierSku: "DY0001", quantity: 1 }], [{ supplierSku: "DY0007", quantity: 2 }],
    [{ supplierSku: "DY0007", quantity: 1 }, { supplierSku: "OTHER", quantity: 1 }]]) assert.equal(emersonCartItemsMatch(actual, command.items), false);
});

test("shipping comparison permits punctuation/case formatting but never drops an apartment or changes recipient", () => {
  assert.equal(emersonShippingTextMatches("TEST RECIPIENT 1 Example Street Richmond, VA 23220 United States", command.shipping, "Virginia", "VA"), true);
  assert.equal(emersonShippingTextMatches("Test Recipient 1 Example Street Richmond Virginia 23220", command.shipping, "Virginia"), true);
  for (const changed of ["Test Recipient 1 Example Street Apt 2 Richmond VA 23220", "Other Recipient 1 Example Street Richmond VA 23220",
    "Test Recipient 1 Example Street Richmond VA 23320-1234", "Test Recipient 2 Example Street Richmond VA 23220"]) {
    assert.equal(emersonShippingTextMatches(changed, command.shipping, "Virginia"), false);
  }
  assert.equal(emersonShippingTextMatches("Test Recipient 1 Example Street Richmond VA 23220", { ...command.shipping, address2: "Apt 2" }, "Virginia"), false);
  assert.equal(emersonShippingTextMatches("Test Recipient 1 Example Street Richmond VA 23220-1234", command.shipping, "Virginia", "VA"), true);
  assert.equal(emersonShippingTextMatches("Test Recipient 1 Example Street Richmond VA 23220-9999", { ...command.shipping, postalCode: "23220-1234" }, "Virginia", "VA"), false);
});

function cartPage(rows: Array<{ sku: string; input: string; accessible?: string; href?: string }>): Page {
  return { getByRole: () => ({ all: async () => [], count: async () => 0 }), locator: (selector: string) => {
    assert.equal(selector, 'div[data-e2e$="-wrapper"]');
    return { all: async () => rows.map(row => ({
      getByRole: (role: string, options: { name: string; exact: boolean }) => {
        assert.equal(role, "spinbutton"); assert.equal(options.name, "Item quantity widget");
        return { count: async () => 1, getAttribute: async () => row.accessible ?? row.input };
      },
      locator: (child: string) => child === 'input[data-e2e="product-quantity-input"]'
        ? { inputValue: async () => row.input }
        : { all: async () => [{ getAttribute: async () => row.href ?? `/products/detail/test/${row.sku}` }] },
    })) };
  } } as unknown as Page;
}

test("cart readback uses supplier SKU and both quantity surfaces, not title or URL default size", async () => {
  assert.deepEqual(await readEmersonCartItems(cartPage([{ sku: "DY0007", input: "1" }])), [{ supplierSku: "DY0007", quantity: 1 }]);
  for (const rows of [[{ sku: "DY0007", input: "1", accessible: "2" }], [{ sku: "DY0007", input: "0" }],
    [{ sku: "DY0007", input: "1" }, { sku: "DY0007", input: "1" }],
    [{ sku: "DY0007", input: "1", href: "https://foreign.test/products/detail/test/DY0007" }]]) {
    await assert.rejects(readEmersonCartItems(cartPage(rows)));
  }
});

test("unsupported shipping or supplier never starts a browser", async () => {
  const never = async () => { assert.fail("browser must not launch"); };
  for (const changed of [{ ...command, supplierKey: "other" }, { ...command, shipping: { ...command.shipping, country: "CA" } },
    { ...command, shipping: { ...command.shipping, company: "Required Company" } }]) {
    const result = await prepareEmersonCart(changed, "session=private", { launchBrowser: never });
    assert.equal(result.status, "blocked"); assert.equal(result.orderSubmitted, false); assert.equal(result.paymentSubmitted, false);
  }
});

test("browser launch failure returns only controlled build status", async () => {
  const result = await prepareEmersonCart(command, "session=private", { launchBrowser: async () => { throw new Error("private account password address"); } });
  assert.equal(result.reason, "worker_unavailable"); assert.doesNotMatch(JSON.stringify(result), /private|password|address/);
});

test("positive pre-mutation expiry can renew once, but challenge and unknown cart state cannot", async () => {
  const events: string[] = [];
  const adapter = new EmersonCatalogSupplierAdapter(supplier, { cookieHeader: "session=expired", username: "private", password: "private",
    authenticateSessionImpl: async () => { events.push("renew"); return "session=renewed"; },
    prepareCartImpl: async (c, cookie) => {
      events.push(cookie === "session=expired" ? "closed-expired-browser" : "fresh-preflight");
      if (cookie === "session=expired") throw new EmersonSessionExpiredError(supplier.id);
      return cartPrepareReceipt(c, "blocked", "unexpected_existing_cart");
    } });
  assert.equal((await adapter.prepareCart(command)).reason, "unexpected_existing_cart");
  assert.deepEqual(events, ["closed-expired-browser", "renew", "fresh-preflight"]);
  for (const outcome of ["unknown", "challenge", "mfa"] as const) {
    let calls = 0;
    const noRetry = new EmersonCatalogSupplierAdapter(supplier, { cookieHeader: "session=present", username: "private", password: "private",
      authenticateSessionImpl: async () => { assert.fail("no renewal after cart state uncertainty or challenge"); },
      prepareCartImpl: async c => {
        calls++;
        if (outcome !== "unknown") throw new SupplierAdapterError(supplier.id, outcome === "mfa" ? "two_factor_required" : "verification_required", "private provider text");
        return cartPrepareReceipt(c, "unknown", "outcome_unknown");
      } });
    const result = await noRetry.prepareCart(command);
    assert.equal(result.reason, outcome === "unknown" ? "outcome_unknown" : outcome === "mfa" ? "two_factor_required" : "verification_required");
    assert.equal(calls, 1); assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

/** Unit-only deterministic DOM model of the observed controls; this is not live supplier evidence. */
function providerHarness(options: { shopStatus?: number; passwordPrompt?: boolean; delayedProfile?: boolean; delayedCartCount?: boolean; signedInOrigin?: string; existingCart?: boolean; noEmptyProof?: boolean; wrongVariant?: boolean; shippingMismatch?: boolean;
  loseShippingOnReload?: boolean; addFailure?: boolean; challenge?: string; expired?: boolean; existingAddress?: boolean; missingRemove?: boolean } = {}) {
  const events: string[] = [];
  let profileReads = 0, profileMenuOpen = false, cartCountReady = !options.delayedCartCount;
  let url = options.signedInOrigin ? new URL("/shop", options.signedInOrigin).href : "about:blank", popover = false, packageOpen = false, sku = "DY0001", quantity = "1", modalOpen = false;
  let billingSame = true, addressSaved = Boolean(options.existingAddress), selected = false, shippingVisits = 0;
  const cart = options.existingCart ? [{ supplierSku: "DY0007", quantity: 1 }] : [] as Array<{ supplierSku: string; quantity: number }>;
  const fields: Record<string, string> = {};
  const route = () => new URL(url).pathname;
  const matches = (name: string | RegExp | undefined, value: string) => name instanceof RegExp ? name.test(value) : name === value;
  const loc = (kind: string, index = 0): any => {
    const isVisible = () => {
      if (kind === "account") return !options.expired && !options.passwordPrompt && !options.delayedProfile;
      if (kind === "profile") return !!options.delayedProfile;
      if (kind === "profile-link") return profileMenuOpen;
      if (kind === "cartbutton") return cartCountReady;
      if (kind === "signin") return Boolean(options.expired);
      if (kind === "never" || kind === "frames") return false;
      if (kind === "empty") return popover && cart.length === 0 && !options.noEmptyProof;
      if (kind === "modal" || kind.startsWith("field:") || kind === "state" || kind === "country") return modalOpen;
      if (kind === "option") return packageOpen;
      if (kind === "cartrows" || kind === "cartwidget" || kind === "viewcart") return cart.length > 0;
      if (kind === "radio" || kind === "card") return addressSaved;
      return true;
    };
    const self: any = {
      boundingBox: async () => ({width:120, height:20}),
      screenshot: async () => {
        assert.equal(kind, "empty");
        assert.equal(isVisible(), true);
        assert.ok(events.includes("remove:DY0007"));
        return Buffer.from("fixture pixels");
      },
      first: () => self,
      filter: (spec: { hasText?: RegExp | string }) => kind === "buttons" ? loc("package") : kind === "rows" ? loc("row") : self,
      isVisible: async () => isVisible(), isEnabled: async () => true, isEditable: async () => true,
      isDisabled: async () => kind === "country", isChecked: async () => kind === "billing" ? billingSame : selected,
      count: async () => kind === "never" ? 0 : kind === "radio" && !addressSaved ? 0 : 1,
      waitFor: async (settings: { state: string }) => {
        if (kind === "cartbutton" && !cartCountReady) { cartCountReady = true; events.push("cart-count-ready"); }
        if (settings.state === "hidden" ? isVisible() : !isVisible()) throw new Error("control not in required state");
      },
      all: async () => {
        if (kind === "frames" || kind === "never") return [];
        if (kind === "rows") return cart.map((_, i) => loc("row", i));
        if (kind === "radios") return addressSaved ? [loc("radio")] : [];
        if (kind === "ancestors") return [loc("card")];
        return [self];
      },
      innerText: async () => kind === "option" ? "300 tablets"
        : kind === "package" ? (sku === "DY0007" ? "300 tablets" : "150 tablets")
        : kind === "signin" ? "Sign in" : kind === "profile" ? (++profileReads === 1 ? "undefined" : "Sample Account") : kind === "body" ? options.challenge ?? "Account catalog" : kind === "code" ? sku : kind === "stateoption" ? "Virginia"
        : kind === "recipient" ? "Test Recipient" : kind === "address" ? `${options.shippingMismatch ? "2" : "1"} Example Street - Richmond, Virginia 23220` : "",
      getAttribute: async (attribute: string) => {
        if (kind === "searchlink") return "/products/detail/perfect-amino/DY0001";
        if (kind === "cartlink") return `/products/detail/perfect-amino/${cart[index].supplierSku}`;
        if (kind === "stateoption") return "VA";
        if (attribute === "aria-valuenow") return kind === "cartwidget" ? String(cart[index].quantity) : quantity;
        return null;
      },
      inputValue: async () => kind === "country" ? "United States" : kind === "state" ? "VA"
        : kind === "cartfield" ? String(cart[index].quantity) : kind.startsWith("field:") ? fields[kind.slice(6)] ?? "" : quantity,
      fill: async (value: string) => { if (kind.startsWith("field:")) fields[kind.slice(6)] = value; else quantity = value; },
      blur: async () => undefined,
      selectOption: async (choice: { value: string }) => { assert.equal(choice.value, "VA"); },
      uncheck: async () => { assert.equal(kind, "billing"); billingSame = false; events.push("billing-separated"); },
      check: async () => { assert.equal(kind, "radio"); assert.equal(billingSame, false); selected = true; events.push("select-patient-address"); },
      click: async () => {
        if (kind === "remove") {
          assert.equal(cart[index].supplierSku, "DY0007"); assert.equal(cart[index].quantity, 1);
          events.push("remove:DY0007"); cart.splice(index, 1); return;
        }
        if (kind === "profile") { profileMenuOpen = true; events.push("open-profile"); return; }
        if (kind === "cartbutton") { popover = true; return; }
        if (kind === "package") { packageOpen = true; return; }
        if (kind === "option") { sku = options.wrongVariant ? "DY0001" : "DY0007"; packageOpen = false; return; }
        if (kind === "add") {
          assert.equal(sku, "DY0007", "the default 150-tablet SKU must never be added");
          events.push("add:DY0007"); cart.push({ supplierSku: sku, quantity: Number(quantity) });
          if (options.addFailure) throw new Error("private provider timeout after mutation");
          return;
        }
        if (kind === "patienttab") { assert.equal(billingSame, false); events.push("patient-tab"); return; }
        if (kind === "addaddress") { modalOpen = true; return; }
        if (kind === "closemodal") { modalOpen = false; events.push("close-address-modal"); return; }
        if (kind === "saveaddress") {
          assert.equal(billingSame, false);
          assert.deepEqual(fields, { firstname: "Test", lastname: "Recipient", address1: "1 Example Street", address2: "", city: "Richmond", zipcode: "23220" });
          events.push("save-patient-address"); addressSaved = true; modalOpen = false; return;
        }
        assert.fail(`unexpected action ${kind}`);
      },
      evaluate: async (callback: (element: unknown) => string) => callback({ closest: () => null, cloneNode: () => ({
        querySelectorAll: () => [], textContent: `Test Recipient ${options.shippingMismatch ? "2" : "1"} Example Street Richmond VA 23220 United States`,
      }) }),
      locator: (selector: string) => {
        if (selector === "p") return loc("label");
        if (selector === "xpath=following-sibling::p[1]") return loc("code");
        if (selector === "xpath=parent::label") return loc("card");
        if (selector.startsWith("xpath=ancestor::*")) return loc("modal");
        if (selector === 'input[data-testid="aviary-quantity-selector-input"]') return loc("quantityfield");
        if (selector === 'input[data-e2e="product-quantity-input"]') return loc("cartfield", index);
        if (selector === 'a[href*="/products/detail/"]') return loc("cartlink", index);
        if (selector === 'input[type="radio"][name="shipping"]') return loc("radios");
        if (selector === "address h5") return loc("recipient");
        if (selector === "address p") return loc("address");
        if (selector === "input#country") return loc("country");
        if (selector === "select#state") return loc("state");
        if (selector === "option") return loc("stateoption");
        if (selector.startsWith("#")) return loc(`field:${selector.slice(1)}`);
        assert.fail(`unobserved selector ${selector}`);
      },
      getByRole: (role: string, settings: { name?: string | RegExp } = {}) => {
        if (kind === "row" && matches(settings.name, "Remove item from cart")) return loc(options.missingRemove ? "never" : "remove", index);
        if (role === "heading") return loc("heading");
        if (role === "spinbutton") return loc(matches(settings.name, "Item quantity widget") ? "cartwidget" : "quantity", index);
        if (role === "button" && settings.name === undefined) return loc("buttons");
        if (matches(settings.name, "Add to cart")) return loc("add");
        if (matches(settings.name, "Save address")) return loc("saveaddress");
        assert.fail(`unexpected role ${role}`);
      },
    };
    return self;
  };
  const page = {
    on: () => undefined,
    context: () => ({ cookies: async () => [], route: async () => { events.push("guarded-account-page"); } }),
    setDefaultTimeout: () => undefined,
    goto: async (next: string) => {
      if (options.signedInOrigin) assert.equal(new URL(next).origin, options.signedInOrigin);
      url = next; popover = false;
      events.push(`navigate:${route()}`);
      if (route() === "/shop" && options.shopStatus) return { status: () => options.shopStatus, ok: () => false, headers: () => ({}) };
      if (route() === "/checkout/shipping" && ++shippingVisits > 1 && options.loseShippingOnReload) selected = false;
    },
    url: () => url,
    locator: (selector: string) => {
      if (selector === 'a[href$="/DY0007"]') return loc("cartlink");
      if (selector === 'a[href="/account"]' || selector === 'a[href="/logout?scope=emerson-logout"]') return loc("profile-link");
      if (selector === 'input[type="password"]') return loc(options.passwordPrompt ? "password" : "never");
      if (selector === "body") return loc("body");
      if (selector === '[aria-label="Account Dropdown"]') return loc("account");
      if (selector === 'a[href="/login"]' || selector === 'a[href="/login"]:visible') return loc("signin");
      if (selector.startsWith("iframe")) return loc("frames");
      if (selector === 'a[data-testid="go-to-pdp"]') return loc("searchlink");
      if (selector === '[data-testid="aviary-columns"]') return loc("primary");
      if (selector === 'div[data-e2e$="-wrapper"]') return loc("rows");
      if (selector === 'input[type="radio"][name="shipping"]') return loc("radios");
      if (selector === '#panel-patient-addresses[role="tabpanel"]') return loc("panel");
      if (selector === "#firstname") return loc("field:firstname");
      assert.fail(`unobserved page selector ${selector}`);
    },
    frameLocator: () => ({ getByRole: () => loc("never") }),
    getByText: (text: string) => loc(text === "Your cart is empty" ? "empty" : "label"),
    getByRole: (role: string, settings: { name?: string | RegExp } = {}) => {
      if (role === "heading") return loc(settings.name instanceof RegExp ? "never" : "heading");
      if (role === "button" && settings.name === "Quick Order") return loc("never");
      if (matches(settings.name, "Toggle profile account settings")) return loc("profile");
      if (role === "button" && matches(settings.name, `Cart (${cart.reduce((sum, row) => sum + row.quantity, 0)})`)) return loc("cartbutton");
      if (role === "menuitemradio" && (!settings.name || matches(settings.name, "300 tablets"))) return loc("option");
      if (role === "spinbutton") return loc("cartwidget");
      if (role === "link" && matches(settings.name, "View cart")) return loc("viewcart");
      if (role === "checkbox") return loc("billing");
      if (role === "tab" && matches(settings.name, "Patient addresses")) return loc("patienttab");
      if (role === "button" && matches(settings.name, "Add new patient address")) return loc("addaddress");
      if (role === "button" && matches(settings.name, "Close modal")) return loc("closemodal");
      if (role === "button" && matches(settings.name, "Add to cart")) return loc("add");
      return loc("never");
    },
  };
  const browser = { newContext: async (settings: unknown) => {
    assert.deepEqual(settings, { serviceWorkers: "block" }, "supplier requests must not evade the build-only route guard through a service worker");
    return { addCookies: async () => undefined, route: async () => undefined, newPage: async () => page };
  },
    close: async () => { events.push("closed"); } } as unknown as Browser;
  return { events, page, launch: async () => browser };
}

test("provider unit path proves exact variant/quantity and saved customer shipping after full reloads", async () => {
  const harness = providerHarness();
  const result = await prepareEmersonCart(command, "session=private", { launchBrowser: harness.launch });
  assert.equal(result.status, "prepared"); assert.deepEqual(result.items, [{ supplierSku: "DY0007", quantity: 1 }]);
  assert.equal(result.shippingApplied, true); assert.equal(result.shippingMatches, true);
  assert.equal(result.orderSubmitted, false); assert.equal(result.paymentSubmitted, false);
  assert.equal(harness.events.filter(event => event === "add:DY0007").length, 1);
  assert.equal(harness.events.filter(event => event === "navigate:/checkout/shipping").length, 2);
  assert.equal(harness.events.at(-1), "closed");
  assert.doesNotMatch(JSON.stringify(result), /Example|Recipient|private|payment\//);
});

test("the normal Orders action prepares on the verified login page before its browser closes", async () => {
  const harness = providerHarness({ signedInOrigin: "https://emersonecologics.com", existingAddress: true });
  const adapter = new EmersonCatalogSupplierAdapter(supplier, { username: "fixture", password: "fixture",
    authenticateSessionImpl: async (_input, usePage) => {
      assert.ok(usePage);
      await usePage("session=fixture", harness.page as unknown as Page);
      harness.events.push("login-browser-closed");
      return "session=fixture";
    },
    launchCartBrowserImpl: async () => { assert.fail("must not launch another browser after successful login"); },
  });
  const result = await adapter.prepareCart(command);
  assert.equal(result.status, "prepared");
  assert.deepEqual(result.items, [{ supplierSku: "DY0007", quantity: 1 }]);
  assert.equal(result.orderSubmitted, false);
  assert.equal(result.paymentSubmitted, false);
  assert.equal(harness.events[0], "guarded-account-page");
  assert.equal(harness.events.at(-1), "login-browser-closed");
});

test("an already saved exact customer address is reused without creating a duplicate", async () => {
  const harness = providerHarness({ existingAddress: true });
  const result = await prepareEmersonCart(command, "session=private", { launchBrowser: harness.launch });
  assert.equal(result.status, "prepared");
  assert.equal(harness.events.includes("save-patient-address"), false);
  assert.equal(harness.events.filter(event => event === "select-patient-address").length, 1);
});

test("province-code fallback reuses the exact saved address only after reading its actual state option", async () => {
  const harness = providerHarness({ existingAddress: true });
  const result = await prepareEmersonCart({ ...command, shipping: { ...command.shipping, province: "VA" } }, "session=private", { launchBrowser: harness.launch });
  assert.equal(result.status, "prepared");
  assert.equal(harness.events.includes("save-patient-address"), false);
  assert.equal(harness.events.includes("close-address-modal"), true);
});

test("existing or unproven empty cart cannot be adopted, cleared or changed", async () => {
  for (const options of [{ existingCart: true }, { noEmptyProof: true }]) {
    const harness = providerHarness(options);
    const result = await prepareEmersonCart(command, "session=private", { launchBrowser: harness.launch });
    assert.equal(result.status, "blocked");
    assert.equal(result.reason, options.existingCart ? "unexpected_existing_cart" : "cart_not_verified");
    assert.equal(harness.events.some(event => /add:|save-|select-/.test(event)), false);
    assert.equal(harness.events.at(-1), "closed");
  }
});

test("wrong variant stops before Add, while uncertain mutation or lost shipping never claims prepared", async () => {
  for (const options of [{ wrongVariant: true }, { addFailure: true }, { shippingMismatch: true }, { loseShippingOnReload: true }]) {
    const harness = providerHarness(options);
    const result = await prepareEmersonCart(command, "session=private", { launchBrowser: harness.launch });
    assert.equal(result.status, options.wrongVariant ? "blocked" : "unknown");
    if (options.wrongVariant) assert.equal(harness.events.includes("add:DY0007"), false);
    else assert.equal(harness.events.filter(event => event === "add:DY0007").length, 1);
    assert.equal(result.shippingMatches, false); assert.equal(result.paymentSubmitted, false); assert.equal(result.orderSubmitted, false);
    assert.equal(harness.events.at(-1), "closed");
  }
});

test("positive expiry closes browser before renewal signal; visible challenge never signals retry", async () => {
  const expired = providerHarness({ expired: true });
  await assert.rejects(prepareEmersonCart(command, "session=private", { launchBrowser: expired.launch }), EmersonSessionExpiredError);
  assert.equal(expired.events.at(-1), "closed");
  for (const challenge of ["Enter verification code", "Verify you are human"]) {
    const harness = providerHarness({ challenge });
    const result = await prepareEmersonCart(command, "session=private", { launchBrowser: harness.launch });
    assert.equal(result.reason, challenge.startsWith("Enter") ? "two_factor_required" : "verification_required");
    assert.equal(harness.events.includes("add:DY0007"), false); assert.equal(harness.events.at(-1), "closed");
  }
});

test("one-item cart test verifies the exact variant then removes it, including when Add lost its reply", async () => {
  for (const addFailure of [false, true]) {
    const harness = providerHarness({addFailure});
    assert.equal(await testEmersonCart("session=test", harness.launch), "passed");
    assert.deepEqual(harness.events.filter(event => /^(add|remove):/.test(event)), ["add:DY0007", "remove:DY0007"]);
    assert.equal(harness.events.includes("navigate:/checkout/shipping"), false);
    assert.equal(harness.events.at(-2), "navigate:/shop");
  }
});
test("one-item cart test preserves an existing cart and reports a missing removal control", async () => {
  const existing = providerHarness({ existingCart:true });
  assert.equal(await testEmersonCart("session=test", existing.launch), "existing_cart");
  assert.deepEqual(existing.events.filter(event => /^(add|remove):/.test(event)), []);
  const uncertain = providerHarness({ missingRemove:true });
  assert.equal(await testEmersonCart("session=test", uncertain.launch), "cleanup_unverified");
  assert.deepEqual(uncertain.events.filter(event => /^(add|remove):/.test(event)), ["add:DY0007"]);
});

test("the saved-login test uses the authenticated page through removal and empty readback", async () => {
  const harness = providerHarness({ signedInOrigin: "https://emersonecologics.com" });
  const pictures: string[] = [];
  const result = await testSignedInEmersonCart(harness.page as unknown as import("playwright").Page, photo => pictures.push(photo.png));
  assert.deepEqual(pictures, [Buffer.from("fixture pixels").toString("base64")]);
  assert.equal(result, "passed");
  assert.equal(harness.events[0], "guarded-account-page");
  assert.deepEqual(harness.events.filter(event => /^(add|remove):/.test(event)), ["add:DY0007", "remove:DY0007"]);
  assert.equal(harness.events.at(-1), "navigate:/shop");
  assert.equal(harness.events.some(event => event.includes("shipping") || event === "closed"), false);
});

test("a cart test and an inventory read share one sign-in and the cart uses its verified page", async () => {
  const harness = providerHarness({ signedInOrigin: "https://emersonecologics.com" });
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let logins = 0, cartBrowserLaunches = 0;
  const adapter = new EmersonCatalogSupplierAdapter(supplier, {
    username: "test-operator", password: "test-password",
    authenticateSessionImpl: async (_input, usePage) => {
      logins++;
      assert.ok(usePage);
      entered.resolve();
      await release.promise;
      await usePage("session=renewed", harness.page as unknown as Page);
      return "session=renewed";
    },
    renderCatalogImpl: async (url, header) => {
      assert.equal(header, "session=renewed");
      return { responseUrl: url, records: [] };
    },
    launchCartBrowserImpl: async () => { cartBrowserLaunches++; throw new Error("unexpected browser"); },
  });
  const cart = adapter.testCart();
  await entered.promise;
  const inventory = adapter.verifyAuthentication();
  release.resolve();
  assert.equal(await cart, "passed");
  assert.equal((await inventory).status, "connected");
  assert.equal(logins, 1);
  assert.equal(cartBrowserLaunches, 0);
  assert.deepEqual(harness.events.filter(event => /^(add|remove):/.test(event)), ["add:DY0007", "remove:DY0007"]);
});

test("a declined inventory sign-in also pauses the cart test without resubmitting credentials", async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let logins = 0, cartBrowserLaunches = 0;
  const adapter = new EmersonCatalogSupplierAdapter(supplier, {
    username: "test-operator", password: "test-password",
    authenticateSessionImpl: async () => {
      logins++; entered.resolve(); await release.promise;
      throw new SupplierAdapterError(supplier.id, "verification_required", "Verification required", "challenge_required");
    },
    launchCartBrowserImpl: async () => { cartBrowserLaunches++; throw new Error("unexpected browser"); },
  });
  const inventory = adapter.verifyAuthentication();
  await entered.promise;
  const cart = adapter.testCart();
  release.resolve();
  assert.equal((await inventory).status, "verification_required");
  assert.equal(await cart, "challenge_required");
  assert.equal(await adapter.testCart(), "challenge_required");
  assert.equal(logins, 1);
  assert.equal(cartBrowserLaunches, 0);
});

test("the cart test uses the inventory session first even when a password is configured", async () => {
  const harness = providerHarness();
  let launches = 0;
  const adapter = new EmersonCatalogSupplierAdapter(supplier, {
    cookieHeader: "session=inventory", username: "fixture", password: "fixture",
    launchCartBrowserImpl: async () => { launches++; return harness.launch(); },
  });
  assert.equal(await adapter.testCart(), "passed");
  assert.equal(launches, 1);
  assert.deepEqual(harness.events.filter(event => /^(add|remove):/.test(event)), ["add:DY0007", "remove:DY0007"]);
});

test("existing items, verification and uncertain cleanup never trigger a second cart browser", async () => {
  const cases = [
    { options: { existingCart: true }, status: "existing_cart" },
    { options: { expired: true, challenge: "Enter verification code" }, status: "mfa_required" },
    { options: { missingRemove: true }, status: "cleanup_unverified" },
  ];
  for (const { options, status } of cases) {
    const harness = providerHarness(options);
    let launches = 0;
    const adapter = new EmersonCatalogSupplierAdapter(supplier, {
      cookieHeader: "session=inventory", username: "fixture", password: "fixture",
      launchCartBrowserImpl: async () => { launches++; return harness.launch(); },
    });
    assert.equal(await adapter.testCart(), status);
    assert.equal(launches, 1);
  }
});

test("only a positively expired inventory session can open the saved-login browser", async () => {
  for (const hasLogin of [true, false]) {
    const harness = providerHarness({ expired: true });
    let launches = 0;
    const adapter = new EmersonCatalogSupplierAdapter(supplier, {
      cookieHeader: "session=expired", ...(hasLogin ? { username: "fixture", password: "fixture" } : {}),
      launchCartBrowserImpl: async () => {
        if (++launches === 1) return harness.launch();
        assert.equal(harness.events.at(-1), "closed");
        throw new Error("Fixture login browser unavailable");
      },
    });
    assert.equal(await adapter.testCart(), hasLogin ? "unavailable" : "auth_required");
    assert.equal(launches, hasLogin ? 2 : 1);
    assert.ok(!harness.events.includes("add:DY0007"));
  }
});

test("cart test waits for the existing profile to finish loading before reading account proof", async () => {
  const harness = providerHarness({ delayedProfile: true, signedInOrigin: "https://emersonecologics.com" });
  assert.equal(await testSignedInEmersonCart(harness.page as unknown as Page), "passed");
  assert.deepEqual(harness.events.filter(event => /^(open-profile|add:|remove:)/.test(event)), ["open-profile", "add:DY0007", "remove:DY0007"]);
});

test("cart test waits for the initial count and preserves any cart that loads nonempty", async () => {
  for (const existingCart of [false, true]) {
    const harness = providerHarness({ delayedCartCount: true, existingCart });
    assert.equal(await testEmersonCart("session=test", harness.launch), existingCart ? "existing_cart" : "passed");
    assert.ok(harness.events.includes("cart-count-ready"));
    assert.deepEqual(harness.events.filter(event => /^(add|remove):/.test(event)), existingCart ? [] : ["add:DY0007", "remove:DY0007"]);
  }
});

test("ordinary order preparation waits for the account and cart on the original verified page", async () => {
  const harness = providerHarness({ delayedProfile: true, delayedCartCount: true, signedInOrigin: "https://emersonecologics.com" });
  const receipt = await prepareEmersonCart(command, "session=test", { verifiedPage: harness.page as unknown as Page });
  assert.equal(receipt.status, "prepared");
  assert.deepEqual(receipt.items, [{ supplierSku: "DY0007", quantity: 1 }]);
  assert.equal(receipt.shippingMatches, true);
  assert.equal(receipt.orderSubmitted, false);
  assert.equal(receipt.paymentSubmitted, false);
  assert.equal(harness.events.filter(event => event === "add:DY0007").length, 1);
});

test("a visible signed-out form on 401 renews once before any cart mutation", async () => {
  const expired = providerHarness({ shopStatus: 401, passwordPrompt: true });
  const fresh = providerHarness({ signedInOrigin: "https://emersonecologics.com" });
  let renewals = 0;
  const adapter = new EmersonCatalogSupplierAdapter(supplier, {
    cookieHeader: "session=expired", username: "fixture", password: "fixture",
    launchCartBrowserImpl: expired.launch,
    authenticateSessionImpl: async (_input, usePage) => {
      assert.equal(expired.events.at(-1), "closed");
      assert.equal(++renewals, 1);
      await usePage!("session=renewed", fresh.page as unknown as Page);
      return "session=renewed";
    },
  });
  assert.equal((await adapter.prepareCart(command)).status, "prepared");
  assert.equal(renewals, 1);
  assert.equal(expired.events.includes("add:DY0007"), false);
  assert.equal(fresh.events.filter(event => event === "add:DY0007").length, 1);
});

test("a failed document alone, verification and rate limits never authorize sign-in or cart mutation", async () => {
  for (const options of [{shopStatus:401}, {shopStatus:403, passwordPrompt:true}, {shopStatus:429, passwordPrompt:true},
    {shopStatus:401, passwordPrompt:true, challenge:"Enter verification code"}]) {
    let renewals = 0;
    const harness = providerHarness(options);
    const adapter = new EmersonCatalogSupplierAdapter(supplier, {
      cookieHeader:"session=fixture", username:"fixture", password:"fixture", launchCartBrowserImpl:harness.launch,
      authenticateSessionImpl: async () => { renewals++; return "session=unexpected"; },
    });
    const receipt = await adapter.prepareCart(command);
    assert.equal(receipt.status, "blocked");
    assert.equal(receipt.reason, options.challenge ? "two_factor_required" : options.shopStatus === 401 ? "auth_required" : "verification_required");
    assert.equal(renewals, 0);
    assert.equal(harness.events.includes("add:DY0007"), false);
  }
});

for (const denied of [false, true]) {
  test("cart waits for an in-flight inventory renewal " + (denied ? "and stops on refusal" : "before its first read"), async () => {
    let began!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { began = resolve; });
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let renewals = 0, reads = 0;
    const cartReads: string[] = [];
    const adapter = new EmersonCatalogSupplierAdapter(supplier, {
      cookieHeader: "session=expired", username: "fixture", password: "fixture",
      fetchImpl: async (_url, init) => {
        reads++;
        const fresh = new Headers(init?.headers).get("cookie") === "session=fresh";
        return new Response(fresh ? "<html></html>" : '<input type="password">');
      },
      renderCatalogImpl: async url => ({ responseUrl: url, records: [] }),
      authenticateSessionImpl: async () => {
        renewals++;
        began();
        await pending;
        if (denied) throw new SupplierAdapterError(supplier.id, "verification_required", "verification required");
        return "session=fresh";
      },
      prepareCartImpl: async (c, header) => {
        cartReads.push(header === "session=fresh" ? "fresh" : "stale");
        return cartPrepareReceipt(c, "blocked", "unexpected_existing_cart");
      },
    });
    const inventory = adapter.lookupProduct("DY0007").then(() => "ok", () => "blocked");
    await Promise.race([started, inventory.then(() => assert.fail("no inventory renewal"))]);
    const cart = adapter.prepareCart(command);
    const otherLookup = adapter.lookupProduct("DY0007").then(() => "ok", () => "blocked");
    const inspection = adapter.inspectSavedSession();
    finish();
    assert.equal((await cart).reason, denied ? "verification_required" : "unexpected_existing_cart");
    assert.equal(await inspection, "unavailable");
    assert.deepEqual(await Promise.all([inventory, otherLookup]), denied ? ["blocked", "blocked"] : ["ok", "ok"]);
    assert.deepEqual(cartReads, denied ? [] : ["fresh"]);
    assert.equal(renewals, 1);
    assert.equal(reads, denied ? 1 : 3);
  });
}
