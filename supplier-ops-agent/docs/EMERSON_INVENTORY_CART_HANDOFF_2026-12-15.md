# LWT Emerson inventory and cart handoff · December 15, 2026

## One configured store

The May inventory integration (4744311650c8b8d3a6335b1d0d4af7bfbfe0d5c2) uses SUPPLIER_CATALOG_URLS_EMERSON_ECOLOGICS. Exact lookup and new cart browsers now take the first approved catalog origin and open /shop. A catalog sort or search is not part of an exact lookup. Only the two allowlisted HTTPS Emerson hosts are accepted. Do not rotate hosts or submit credentials in response to a refusal. The existing login and session renewal rules remain in effect.

A product record can be available from the catalog response before the worker can demonstrate a signed-in account in a browser. A worker health response proves only the running revision. The production store configuration, the reason for the prior refusal and current cart contents require separate verification.

## Workflow

1. In Synapse Orders → Batch supplier orders (/app/orders/vendor-purchasing), open the saved Emerson draft. Review its exact item codes, pack sizes, quantities, stock evidence and shipping destination.
2. For an exact DY0007 lookup that returns just the DY0001 parent, the inventory reader selects the 300-tablet option, checks the resulting item code and package, and reconfirms the account. A disabled control alone is inconclusive. The parent price and available units are never copied. Other unproven variants stay unresolved.
3. Prepare this cart on Emerson sends the current reviewed draft through the one-use grant. The worker confirms an empty cart, checks all lines before the first addition and checks each line again before adding it. An existing cart, access refusal or unavailable item stops the build. Changes after the first add can still leave a partial cart, which requires inspection.
4. The worker reloads the cart and shipping selection. Staff review the actual supplier cart, shipping and totals and handle payment themselves. A missing or ambiguous receipt is not permission to retry.

## Evidence and live acceptance

- Run npm run check. Run node --experimental-strip-types scripts/check-emerson-cart-offline.ts with CHROMIUM_BIN pointing at the local Chromium executable. The supplier pages are intercepted fixtures. The two widths are 1440 and 390 pixels.
- On the d4fa068 baseline, 14 of the 18 added browser checks failed. The revised worker passed all 60 checks across both widths. A separate local exercise using Synapse inventory lookup and the order relay passed 12 scenarios. Six were prepared with one add each. Six stopped without adding for a refused product page, unavailable stock or a cart already in use.
- Prior to any live test, an authorized LWT operator must verify the configured entry in the supplier worker and resolve the prior saved-session refusal through the approved account connection. Inspect the supplier cart and reconcile the previous unrecorded test first. Do not clear a preexisting cart. Stop on a refusal or challenge.
- Confirm an exact current inventory result. With an eligible draft and confirmed empty cart, the approved one-unit DY0007 test must show the correct 300-tablet pack, one unit and verified removal. A cleanup test does not prove shipping. A separately authorized real preparation must show the matching cart and shipping after reload and leave that cart for staff. The Synapse hold (fe28ce9b9737e913c0098adc1e3dc0108a50a5e7) requires a newer verified preparation on the current connection and version. The existing scheduling delays still apply. Check that a later automatically selected item returned real evidence before declaring automatic checks active.

## Optional persistence for the single-account worker

This change is separate from the storefront release. No production database migration or configuration change has been performed. The test script uses @electric-sql/pglite 0.3.14 installed only in the local test environment. Run node --experimental-strip-types scripts/check-emerson-journal-offline.ts with that package available.

Before enabling persistence, drain outstanding operations and resolve any earlier unknown cart state. Apply src/storage/emerson-cart-journal.sql once to the private worker PostgreSQL database with an authorized administrator. Verify the worker database role has schema usage and table select, insert and update. Use the same isolated database for all workers serving this one account. Enable EMERSON_CART_JOURNAL=postgres with the existing worker DATABASE_URL on every instance. Do not mix enabled and disabled instances.

The private table stores operation IDs, request hashes, timestamps, statuses and bounded reason codes. No browser sessions, images, order lines or addresses are stored there. The journal cannot recover a receipt lost before activation. A replayed receipt shows the original verification time and does not confirm the current supplier cart. Missing storage fails closed. An interrupted request remains reserved even after ten minutes. For running, unknown or cleanup_unverified, stop the original worker operation, reconcile the actual cart and draft, and record reconciled_at only for the exact resolved row through an authorized operator. Never clear a lock by age or delete receipts to force a retry. A fresh action requires a new authorized command.
