import { createHash } from "node:crypto";
import type { CartTestStatus } from "../suppliers/emerson-cart-adapter.ts";
import { cartPrepareReceipt, safeCartPrepareReceipt, type SupplierCartPrepareCommand,
  type SupplierCartPrepareReceipt } from "../suppliers/cart-preparation.ts";

type Db = { query: (statement: string, params: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };
const testHash = createHash("sha256").update("synapse/emerson-cart-test/v1/#6883/DY0007/1").digest("hex");
const testOutcomes: ReadonlySet<string> = new Set(["passed","existing_cart","not_added","cleanup_unverified","removed_cart_changed",
  "auth_required","credentials_rejected","login_confirmation_missing","mfa_required","challenge_required","unavailable"]);
const table = "supplier_ops_private.emerson_cart_runs";

// Persist permission to attempt an operation before opening a browser. No supplier
// sessions, images, addresses, item lists or free-form provider messages go to SQL.
export function createEmersonCartJournal(db: Db) {
  async function read(kind: string, id: string) {
    const result = await db.query(`select request_hash,status,reason,finished_at,
      (reconciled_at is not null or started_at < now() - interval '10 minutes') as stale
      from ${table} where kind=$1 and id=$2`, [kind, id]);
    return result.rows[0];
  }
  async function claim(kind: string, id: string, hash: string) {
    const inserted = await db.query(`insert into ${table} (kind,id,request_hash)
      values ($1,$2,$3) on conflict do nothing returning id`, [kind,id,hash]);
    return inserted.rows.length === 1;
  }
  async function finish(kind: string, id: string, hash: string, status: string, reason?: string, at?: string) {
    const result = await db.query(`update ${table} set status=$4,reason=$5,finished_at=coalesce($6::timestamptz,now())
      where kind=$1 and id=$2 and request_hash=$3 and status='running' and reconciled_at is null returning id`,
      [kind,id,hash,status,reason ?? null,at ?? null]);
    if (result.rows.length !== 1) throw new Error("cart_receipt_conflict");
  }
  async function readTest(id: string): Promise<CartTestStatus | "running" | "unrecorded"> {
    const row = await read("test",id);
    if (!row) return "unrecorded";
    if (row.request_hash !== testHash) return "cleanup_unverified";
    if (row.status === "running") return row.stale ? "cleanup_unverified" : "running";
    return testOutcomes.has(String(row.status)) ? row.status as CartTestStatus : "cleanup_unverified";
  }
  return {
    readTest,
    async claimTest(id: string) {
      if (await claim("test",id,testHash)) return "claimed" as const;
      const status = await readTest(id);
      return status === "unrecorded" ? "busy" as const : status;
    },
    async finishTest(id: string, status: CartTestStatus) {
      if (!testOutcomes.has(status)) throw new Error("invalid_cart_status");
      await finish("test",id,testHash,status);
    },
    async prepare(command: SupplierCartPrepareCommand, hash: string, run: () => Promise<SupplierCartPrepareReceipt>) {
      if (!await claim("prepare",command.commandId,hash)) {
        const old = await read("prepare",command.commandId);
        if (!old) return cartPrepareReceipt(command,"blocked","worker_unavailable");
        if (old.request_hash !== hash) return cartPrepareReceipt(command,"blocked","source_changed");
        if (!old.finished_at) return cartPrepareReceipt(command,"unknown","outcome_unknown");
        // The hash binds every field to the exact previously verified request.
        const prepared = old.status === "prepared";
        return safeCartPrepareReceipt({ ...cartPrepareReceipt(command,"unknown","outcome_unknown"),
          status:old.status, reason:old.reason ?? undefined,
          verifiedAt:(old.finished_at instanceof Date ? old.finished_at : new Date(String(old.finished_at))).toISOString(),
          items:prepared ? command.items.map(({supplierSku,quantity}) => ({supplierSku,quantity})) : [],
          shippingMatches:prepared, shippingApplied:prepared },command);
      }
      const receipt = safeCartPrepareReceipt(await run(),command);
      await finish("prepare",command.commandId,hash,receipt.status,receipt.reason,receipt.verifiedAt);
      return receipt;
    },
  };
}

export type EmersonCartJournal = ReturnType<typeof createEmersonCartJournal>;
