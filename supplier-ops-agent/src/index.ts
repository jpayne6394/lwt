import { createRuntime } from "./runtime.ts";
import { startServer } from "./server/server.ts";
import { startSupplierBrowserPrewarm } from "./suppliers/browser-launcher.ts";

const runtime = await createRuntime();
startServer(runtime.serverContext, {
  port: runtime.config.port,
  host: runtime.config.host,
});
// Supplier reads and cart builds are staff-initiated. Waking the service must never schedule a sync.

console.log(`Supplier Ops Agent listening on http://${runtime.config.host}:${runtime.config.port}`);
// The managed Emerson browser is installed at build time. On Render, do not
// also extract and start the portable browser before any supplier asks for it.
if (process.env.RENDER !== "true") startSupplierBrowserPrewarm();

