import { randomBytes } from "node:crypto";
import type { SupplierCartPrepareCommand } from "../suppliers/cart-preparation.ts";

// Delivery details stay on the supplier worker. OpenClaw can redeem one
// short-lived reference for the exact cart the staff member requested.
export function createEmersonPreparationHandoff() {
  const pending = new Map<string, { command: SupplierCartPrepareCommand; expires: number }>();
  return {
    stage(command: SupplierCartPrepareCommand): string | null {
      if (pending.size >= 32) return null;
      const grant = randomBytes(32).toString("base64url");
      pending.set(grant, { command, expires: Date.now() + 120_000 });
      setTimeout(() => pending.delete(grant), 120_000).unref();
      return grant;
    },
    claim(grant: string, commandId: string): SupplierCartPrepareCommand | null {
      const entry = pending.get(grant);
      if (!entry || entry.expires <= Date.now() || entry.command.commandId !== commandId) return null;
      pending.delete(grant);
      return entry.command;
    },
  };
}
