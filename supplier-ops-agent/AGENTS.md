# Living Well Today supplier work

## Where to start

Read [Emerson cart readiness](docs/EMERSON_CART_READINESS_2026-12-13.md) and the existing Synapse agent instructions and Emerson cart runbook before working on this flow. Compare the deployed worker revision with the draft. Read authorized audit and preparation metadata before making any supplier request. Health only establishes that the process is running. Separate Shopify reads, supplier account evidence, verified stock, current cart contents and durable preparation results.

## The worker prepares for staff review

- Only people may approve or submit an order, choose or use a payment method, charge a saved card or pay. An approval in Synapse, a prompt, a ticket or a new button cannot grant the agent these actions. No automated continuation after staff review.
- Preserve an occupied cart. Never clear, adopt or change existing lines. A lost result stays unresolved until reconciled. Do not retry an uncertain write. Use synthetic fixtures for tests. Never use live credentials, real recipients or real card data in tests.
- The existing shared worker owns both jobs. A supplier refusal before sign-in is not evidence of a bad password. Do not repeat sign-ins, transfer browser state, change supplier origins or contact suppliers as a workaround.
- For worker changes run the unit suite and the four offline browser checks in the runbook. Keep new supplier operations blocked until their preparation-only purpose is separately established. A successful synthetic cart is not live evidence.
