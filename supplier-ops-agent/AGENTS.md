# Living Well Today supplier work

## Where to start

Read [Emerson cart readiness](docs/EMERSON_CART_READINESS_2026-12-13.md) and the existing Synapse agent instructions and Emerson cart runbook before working on this flow. Compare the deployed worker revision with the draft. Read authorized audit and preparation metadata before making any supplier request. Health only establishes that the process is running. Separate Shopify reads, supplier account evidence, verified stock, current cart contents and durable preparation results.

## The worker prepares for staff review

- Only people may approve or submit an order, choose or use a payment method, charge a saved card or pay. An approval in Synapse, a prompt, a ticket or a new button cannot grant the agent these actions. No automated continuation after staff review.
- Preserve an occupied cart. Never clear, adopt or change existing lines. A lost result stays unresolved until reconciled. Do not retry an uncertain write. Use synthetic fixtures for tests. Never use live credentials, real recipients or real card data in tests.
- The existing shared worker owns both jobs. A supplier refusal before sign-in is not evidence of a bad password. Do not repeat sign-ins, transfer browser state, change supplier origins or contact suppliers as a workaround.
- For worker changes run the unit suite and the five offline browser checks in the runbook. Keep new supplier operations blocked until their preparation-only purpose is separately established. A successful synthetic cart is not live evidence.

## Preserve the December 16 Emerson handoff

The December 14 correction stayed on a local branch. Before promoting a worker candidate, check for the behavior even after a rebase. From `supplier-ops-agent`, run `npm run check` and `npm run check:emerson` with an installed test Chromium. Follow [the pinned OpenClaw dispatch regression](docs/EMERSON_CART_READINESS_2026-12-13.md#december-16--keep-the-authorized-account-tab-for-the-next-job) for the loopback command. One authorized worker tab must carry account evidence across jobs. Verify the exact cart after reload and verify that refusal, a competing cart or a replay cannot cause another Add. Keep the existing orders-account selector, staff authority and single-use relay. Never transfer a desktop session. A refusal before sign-in requires a separate resolution and must stay on hold.
