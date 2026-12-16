# Emerson cart readiness · 2026-12-13

## December 15 · Human-only purchase and stock evidence

**Owner decision.** The agent's final step is a verified prepared cart. Only people approve, submit and pay in the supplier interface. No saved card, purchase confirmation or payment action can be delegated. The order contract rejects extra approval and payment fields. An occupied cart is left intact. A missing result never authorizes a repeat.

**Activity goal pending owner confirmation.** [Emerson documents a single saved cart](https://help.emersonecologics.com/articles/searching-for-products-in-the-emerson-catalog). Follow one Shopify order through Synapse and the worker at a time. Keep separate recipients and drafts. Verify the exact selected patient shipping address after reload. Staff compare both systems, decide and handle any purchase themselves. A later draft must wait for staff and a fresh empty-cart check. No automatic queue or purchase trigger was enabled.

**Inventory.** Before the change, a synthetic card with an enabled Add button could report stock when it said discontinued, currently unavailable or had no status. The browser now requires a distinct positive label on the correct card or selected pack. Ambiguous, loading and missing evidence remain unknown. [Emerson distinguishes backorders from available stock](https://help.emersonecologics.com/articles/backorders-out-of-stocks-and-approximate-restock-dates). Orderability alone does not establish availability or a unit count.

**Request checks.** A cart browser can allow one matching edit at a time. The guard parses the supplier UI's request, limits writes to the current step, blocks opaque or compound writes and stops on redirects. A preparation cannot remove items. A reversible test cannot change shipping. No order or payment operation is on the list. The test operations are synthetic examples. Live supplier request shapes have not been verified. An unsupported request can stop a legitimate cart. Never loosen this guard to get a passing result.

**Offline evidence.** Run the three scripts below and `CHROMIUM_BIN=/path/to/chromium node --experimental-strip-types scripts/check-emerson-review-only.ts`. The fourth script exercises the actual request guard with a disconnected browser and a fake transport. At 1440 and 390 pixels, two existing items caused zero edits. A fresh cart prepared one unit and reread the selected address. A saved-card request, compound purchase, unknown operation, redirect and duplicate write each failed closed even with a simulated success message. No payment or submission control was clicked. There were 14 guard cases and 305 passing unit tests. Full-project type checking retained the 21 existing diagnostics. No live cart, deployment or customer information was involved.

## December 15 · Refused entry and interrupted one-item check

LWT implementation. The existing ten decisions below still govern Orders. The paired Synapse draft records both workspaces in `docs/EMERSON_CART_PREPARATION.md`. Keep the same supplier worker, account, approvals and portal. Do not switch hosts, route around access checks, import browser state or start an unattended recovery.

1. Inventory editors check a reviewed primary mapping. Orders integration managers investigate a lost controlled test. Only Orders writers can request a saved build.
2. Establish whether staff can trust the current session and whether a prior test still needs physical inspection.
3. Inventory uses Recheck with supplier. In Batch supplier orders restore status, confirm account access only after changed conditions, then explicitly check the current cart without adding anything.
4. Separate a refused document before credentials, an open account approval, verified stock, today's empty or occupied cart, and the historical test.
5. Keep account proof and session on the worker. No customer fields, contents of an existing cart, page dumps or credentials in the result.
6. Keep the staff draft and mapping, scoped server routes, original shipping, payment boundary and original test result. Never adopt or clear somebody's cart.
7. Inventory exceptions remain in Inventory. Return to the original draft after inspection. A current empty cart does not prove a previous test passed.
8. No login from a status read or cart inspection. Stop after denial. Serialize account jobs. Require fresh account evidence and independent empty reads before resolving an interruption. Never continue automatically to Add.
9. P3PO carries only existing scoped grants, with no right to perform an account check or approve a cart.
10. Compare the failed cases to the corrected adapter, including simultaneous requests, long idle intervals, restart, a delayed occupied cart and denied access. Exercise both screen widths against offline supplier responses. Live evidence remains separate.

### Reproduced faults and how to check the change

- The earlier browser queue released its lock before the worker recorded a refusal. Two queued jobs could both reach the portal and an elapsed cooldown could reopen it. With the shared orders account, the worker now records a decision before releasing the next job. A refused session requires a deliberate manager check after the cooldown. The queue and the denial flag are per process. They do not replace the durable scheduler hold or coordinate multiple instances.
- A one-unit request skipped the quantity edit. At 1440 and 390 pixels a simulated product page initially showed zero, then showed another item after 650 ms. The old worker clicked Add before the update on both screens. The new checks require repeated agreement, the current account, exact package and quantity and no pending or failed cart read. No Add occurred in the same reproduction. Another user can still change the cart at the supplier. Keep the final reload and treat any uncertain write as unresolved.
- Two empty labels can still be wrong. Both widths reproduced false empty results with a busy header, a busy drawer, a challenge document with status 200, or a failed or refused cart response. All ten now withhold empty proof. Inspecting a current cart requires a fresh account check in the same scope. It never renews credentials and cannot prove what a past request did. An empty result expires in at most 60 seconds and cannot start another operation.

Use Node 24 and a local Chromium binary in an isolated checkout. Set `CHROMIUM_BIN` and run `npm run check` plus `node --experimental-strip-types` on each of `scripts/check-emerson-entry-offline.ts`, `scripts/check-emerson-recovery-offline.ts` and `scripts/check-emerson-cart-offline.ts`. The browser exercises intercept the supplier and require no production settings. A successful simulation cannot establish live access.

Keep the existing sign-in refusal separate. An initial document denied before credentials cannot be fixed by changing cart timing. Do not retry on a health check, deploy to reset the interval, copy cookies or change the supplier origin. A supported account path must be available before any attended live check.

LWT implementation. Baseline adf9c31f65c7f928f8a99604280f4dac593e7090 in the supplier worker. No change to the approved Synapse screens or the gateway contract.

1. LWT Orders staff prepare one reviewed supplier draft. Integration managers can check account readiness and the controlled add/remove test.
2. Staff need the correct supplier cart for human review.
3. Orders → Batch supplier orders (/app/orders/vendor-purchasing) or the existing Order File → saved draft → Prepare this cart on Emerson → inspect the result.
4. Show exact Emerson code, package, quantity, cart and shipping status. Unknown remains unverified.
5. Keep sessions, supplier browser state, login and recipient details on the existing worker. No additional identity data in receipts.
6. Preserve inventory checks, saved draft authorization, one-time preparation grants, single-account isolation, the add/remove test and manual checkout.
7. Return evidence to the requesting draft. An interrupted mutation requires reconciliation before any retry.
8. Use the existing inventory session and permit a single ordinary renewal only on positive expiry before any mutation. Verification prompts require the account holder.
9. P3PO forwards the scoped request. It cannot authorize checkout, payment, credentials or a substitute variant.
10. Compare the old and new worker with synthetic provider pages in an offline browser. Prove exact pack selection, quantity, reload, cleanup and independent shipping readback. Test blocked and ambiguous states. Production requires separate signed-in acceptance.

The December 4 worker already shares the inventory adapter. Replacing its authentication would duplicate a working mechanism. The cart and inventory paths still interpret the signed-out page differently. The original November 29 live verification stop remains unresolved until an authorized supplier run confirms otherwise.

## Offline results

All data and supplier responses were synthetic. No network request reached Emerson. The two viewport widths exercised supplier browser behavior, not a new Synapse screen.

- The first browser comparison failed 8 of 16 checks on the December 4 worker. A sign-in form returned with HTTP 401 was treated as a verification stop. A package menu delayed by 180 ms could be checked too early. These are reproducible failure modes, not a diagnosis of the earlier live challenge.
- The patched worker passed 16 of 16 checks, including the added inventory lookup. Run `node --experimental-strip-types scripts/check-emerson-cart-offline.ts` with Playwright Chromium installed or set CHROMIUM_BIN to the Chromium executable.
- `npm run check` passed 266 tests with none skipped. Strict TypeScript checks passed for the cart and credential session tests, imported worker code and offline script. The separate whole-project TypeScript check with TS extension imports enabled produced the same 16 errors as the baseline.

| Synthetic scenario | 1440 × 844 and 390 × 844 |
| --- | --- |
| Inventory lookup followed by cart preparation | Same session cookie. DY0007, 300 tablets, quantity 2. One Add. Cart and shipping verified after reload. |
| Expired session with rendered login | One ordinary renewal before Add. Same verified result. |
| Controlled test | Added one DY0007 and removed it. |
| Existing cart or newly occupied cart | Both stopped before Add. |
| Selection reverted to DY0001, 150 tablets | Stopped before Add. |
| Verification or second factor | Both stopped without renewal or Add. |

A separate loopback check used the existing Synapse dispatcher at e0e1b476657347f3bbaf2414a2addaf8bad978b8, the P3PO gateway handler at a086798321c148339caf9b63150ee264cef8e7d5 and this worker's stage and redemption endpoints with an in-memory repository. It passed 8 of 8 runs across both widths (valid session, expired session, verification, occupied cart). Only the command ID traveled in the gateway request body. Each grant replay returned HTTP 401 and the worker ran once per request. No payment or order was submitted.

## Live acceptance still required

After authorized rollout of the worker to a reviewed environment, an LWT integration manager can run Check Emerson connection under Orders → Batch supplier orders. Complete any required verification on the worker. With separate approval, confirm the account cart starts empty and run the controlled one-item add/remove check for the exact code. Verify the final empty cart independently. Stop for reconciliation if any step is uncertain. Recheck draft eligibility before any real preparation. Checkout stays manual.

## December 14 · Carry verified session changes from inventory to cart

1. LWT Orders staff prepare a reviewed Emerson draft. An integration manager checks the worker.
2. Confirm the exact cart or stop with the supplier's reason.
3. In /app/orders/vendor-purchasing use Check Emerson connection, then the authorized one-item test. Normal preparation stays on the saved draft.
4. Distinguish catalog access from a verified account, and show an explicit denial or throttling on the existing check.
5. Session state stays in the worker process. Do not publish form contents, credentials, cart data or recipient details.
6. Keep the existing organization, grants, roles, order check, empty-cart proof, package checks, manual checkout and mutation safeguards.
7. Return the result to the same Orders screen. Uncertain changes need reconciliation before retry.
8. Reuse only Emerson session changes from verified account pages. A blocked or stale response cannot replace them. Stop on challenges.
9. P3PO can relay the existing single-use request. It cannot sign in for an operator or approve a purchase.
10. Compare synthetic inventory-first rotation and refusal scenarios against 47d7c23. Verify the one-item cleanup and normal preparation on both viewport sizes. Only live supplier evidence can confirm the production cause.

### Reproduction and checks

- Baseline 47d7c23bfc21fe24ec6aa60b461ad356c5d4a3aa. A successful inventory lookup received an updated synthetic session on the authenticated browser page. The next cart kept using the previous value. The regular preparation and controlled add/remove test both stopped on desktop and phone (four failures). This reproduces one cause of the symptom. The historical live result gave no specific cause.
- The patched adapter keeps verified session changes within that worker process. It accepts only existing cookie names in scope for the two Emerson shop addresses. It keeps host, path and expiry restrictions, rejects stale updates and checks the account page again before cart work. The first draft retained duplicate initial values when Emerson issued one cookie covering both shop addresses. The regression test failed at both widths before the duplicate fix. Real host-specific values retain their own scope. No durable credentials or new browser controls were added. A restart still requires a valid configured session or ordinary sign-in.
- An exact item can also be returned by the catalog response without browser proof. The offline browser now tests this case with a denied, throttled or unauthorized account. HTTP 403 and 429 produce distinct closed notices on the existing Synapse sign-in panel. HTTP 401 alone cannot count as an authenticated session. No login or cart changes occur for those cases.
- `npm run check` passed all 270 tests. The focused TypeScript check passed. The separate repository-wide TypeScript check has the same 16 diagnostics as the baseline.
- `node --experimental-strip-types scripts/check-emerson-cart-offline.ts` passed 28 scenarios (14 each at 1440 and 390 pixels). Host-only and domain-wide session refreshes reached the correct DY0007 package without a new login. The controlled test added and removed exactly one. The ordinary fixture prepared two and verified the shipping selection after reload.
- Repeated all 28 scenarios through local Synapse and P3PO code with synthetic permission, order and supplier data. One-item tests exercised the Orders route with a signed ticket. Normal preparations exercised the dispatcher and one-use grant. Duplicate tickets did not repeat the operation. The two refusal categories survived the gateway and Synapse parser.

For live acceptance, first check the saved inventory session. On an explicit refusal, throttling, or a still-open challenge, stop. Do not infer cart readiness from product visibility. Run the single-item test only with a confirmed account, eligible order and separate authorization. No supplier purchase or payment is included.
