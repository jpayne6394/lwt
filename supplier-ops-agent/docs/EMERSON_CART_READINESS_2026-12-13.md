# Emerson cart readiness · 2026-12-13

## December 16 · Verify the sequence including the empty-cart inspection

LWT implementation. The existing ten workspace decisions below and in the paired Synapse recovery brief still apply. The employee checks account access, requests an exact stock read, checks the current cart and separately initiates a single preparation. Check the whole sequence against deployed worker `600d1d8` with an offline tab-bound account. Preserve the inspection's read-only restrictions, account checks, existing cart, separate approval and payment boundaries. Stop on a refusal. The live entry challenge preceded the login form and remains independent of this regression.

**Reproduced and fixed locally.** In the joined offline run, the initial sign-in and exact stock check worked. The empty-cart check then closed the verified browser, so preparation opened another page, lost the simulated sign-in and stopped before Add. This occurred at both 1440 and 390 pixels. The inspection now verifies the empty cart twice, captures the resulting session once and returns only the original verified tab to the same adapter for up to 60 idle seconds. The next authorized action independently rechecks the account and cart. A refusal, uncertain cart, existing item or edit ends the handoff. No password, cookie or browser tab passes to Synapse.

**Verification.** With the local Synapse branch `codex/lwt-emerson-access-dec16` and relay files from `a086798`, `npm run check:emerson-dispatch -- "$synapse" "$env:TEMP\gateway" --orders` passed six scenarios. Each positive case used one page, one sign-in, one exact stock check and a single Add. The cart and delivery details matched twice and the saved result survived reload. A refusal and a nonempty cart caused zero edits. The same command without `--orders` passed 16 dispatch cases. `npm run check` passed 313 tests, `npm run check:emerson` passed all five offline suites and the targeted TypeScript check passed. Full commands are in the paired Synapse recovery brief.

**Live decision.** The account check on December 16 confirmed a matching configuration and no existing session. It never contacted Emerson. The last documented supplier entry still stopped at Cloudflare before form entry. The owner needs a supported path for each operation from [Emerson Support](https://help.emersonecologics.com/articles/contact-support). Keep the daily hold and preserve any existing cart. No deployment, supplier login, supplier cart edit or schedule change was made.

## December 16 · Keep the authorized account tab for the next job

**LWT implementation.** Inventory and Orders share the configured supplier adapter. Keep the existing account and single-use Synapse grants. An authenticated read may leave the worker's own page available briefly for the next authorized check, test or preparation on that adapter. Every cart operation must still check access and cart contents again. Do not accept a browser handle from another worker, another supplier, a client or an operator.

**Two separate findings.** The local December 14 change `2aa34271d3a8048bf599df322010e71efdcd57cf` kept one verified tab in an offline test. It branched from `8ad5c16` and was absent from the released `2a13ec2` and the subsequent `caed4e6` draft. A fresh browser can lose tab-only state even after a successful worker check. The recorded live HTTP 403 in receipt 590 came before any login form. A tab handoff cannot resolve that refusal. DY0007 already required verification November 29, before the December 15 explicit account selector. Preserve that selector. The successful desktop Chrome Add used a separate session without a linked worker receipt. See [the dated Synapse evidence](https://github.com/jpayne6394/synapse/blob/d4d44db6212af388c3e675025a344801994dab6e/docs/EMERSON_CART_PREPARATION.md#december-16-evidence-for-the-next-worker-investigation).

**Scope.** Leave an occupied or ambiguous cart alone. Keep staff review in the existing Orders workspace. A person must submit and pay. No supplier retry, live access, schedule, scope or deployment change accompanies this draft.

### What changed in the worker

- [September 12](https://github.com/jpayne6394/lwt/commit/c7fa85ac007d9ceb5433c7db40422f126611753f) restored catalog reads and closed the browser at the end of a read. [September 13](https://github.com/jpayne6394/lwt/commit/d9be02dd9f938c0607c2ab53f85ea3ccc0981bd3) followed protected WooCommerce product links. Neither establishes a native Emerson cart. [November 28](https://github.com/jpayne6394/lwt/commit/34b10c592b76d81d0fc3693b080ec4d228c81b90) resumed the initiating operation on its verified page. A subsequent job could still launch another browser.
- A successful authenticated shop read now offers a single idle tab to the same configured adapter. The worker pauses page requests while it waits, for up to 60 seconds. A queued browser job takes priority and gets its own isolated browser. An account change, rejected page, expiry, crash, popup or navigation invalidates the handoff. The recipient verifies the existing account marker, session continuity and cart state again. Cart work closes the browser, including failures. No external client, another adapter, or subsequent cart receives a cart tab.
- The authority remains with the existing LWT organization, connection, active order, exact mapping and single-use grant checks. No new endpoint, deployed configuration, timer or payment permission. A supplier refusal still blocks subsequent work. The account marker alone cannot prove the login name. The configured account selector and matching session scope remain essential.

### Repeat the offline comparison

Use Node 24 and a local test Chromium with `CHROMIUM_BIN` set. From `supplier-ops-agent`, with normal dependencies available, run the following. For the last command, supply the Synapse root at [cd3bca7](https://github.com/jpayne6394/synapse/commit/cd3bca7e0f6f37d2109add572dd62ccb44523f06) and the P3P0 gateway folder at [a086798](https://github.com/jpayne6394/P3P0/commit/a086798321c148339caf9b63150ee264cef8e7d5) with its lockfile SDK version 2026.7.1-2. The fixture checks the source hashes, loads the real dispatcher, parser, webhook SDK and plugin, and connects only to a loopback worker with an in-memory repository. Chromium is offline, with synthetic form controls, product, cart and shipping pages.

```sh
npm run check
npm run check:emerson
npm run check:emerson-dispatch -- /path/to/synapse /path/to/P3P0/gateway
```

To reproduce the baseline, copy only `scripts/check-emerson-handoff-offline.ts` and `scripts/emerson-dispatch-offline.mjs` to a clean worker at [caed4e6](https://github.com/jpayne6394/lwt/commit/caed4e6a0f90d54811990508e479f7338a34a638). Run the first script with Node, once without arguments and once with `--dispatch` followed by those two directories. A new browser deliberately lacks the first tab's fixture proof. The resulting simulated refusal is a regression signal, not a diagnosis of the historical 403.

| Offline check at 1440 and 390 px | caed4e6 | Patched worker |
| --- | --- | --- |
| Verified shop → one-item test | Two tabs, no additions | One tab, one DY0007 300-tablet pack, one removal after exact readback, empty again |
| Lookup → Synapse → OpenClaw → staged worker | Two tabs, verification required | One tab, one Add, two independent cart summary reads, one exact unit and matching synthetic destination after reload |
| Initial refusal | Zero edits | Zero edits. Late 403 and 429 also block without retry. |
| Occupied cart or wrong pack | Lost tab before this check | Zero edits |
| Duplicate or changed cart line | Lost tab before this check | Unknown outcome after the first Add. No repeat or cleanup of uncertain contents. |
| READ token used to stage or replay of a claimed grant | HTTP 401 | HTTP 401. One worker call for each legitimate command. |

Candidate results on December 16 were 313 passing unit tests, 22 direct handoff cases, 16 SDK dispatch cases and 188 other browser cases (106 cart, 16 entry, 40 recovery and 26 review-only). Focused TypeScript passed. The full project showed the same 21 diagnostics on both versions. These are isolated tests. They did not run a hosted login, read a real order, write a live cart, approve, submit or pay.

### Which dispatcher owns the cart

[Synapse](https://github.com/jpayne6394/synapse/blob/cd3bca7e0f6f37d2109add572dd62ccb44523f06/src/implementations/lwt/emerson-cart-preparation.ts) stages the reviewed command at `supplier-ops-agent.onrender.com/api/suppliers/cart-stage`. Only the ID and grant go to the [OpenClaw preparation route](https://github.com/jpayne6394/P3P0/blob/a086798321c148339caf9b63150ee264cef8e7d5/gateway/synapse-cart-dispatch.mjs). The [registered handler](https://github.com/jpayne6394/P3P0/blob/a086798321c148339caf9b63150ee264cef8e7d5/gateway/extensions/synapse-orders/index.mjs) redeems it at the same worker's `/api/suppliers/cart-prepare-staged` endpoint. The [existing runtime](https://github.com/jpayne6394/lwt/blob/2a13ec2410fea1d8d2cc7fffa383531e99240351/supplier-ops-agent/src/runtime.ts) selects the same Emerson adapter for both operations. The earlier health evidence identifies Render revision `2a13ec2`. The source path and local receipt do not attest to the currently served gateway build or a live supplier connection.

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
