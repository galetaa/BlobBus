import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { uint256 } from '@blobbus/protocol'
import {
  guardedAccount,
  inTransaction,
  type SenderLease,
} from './sender-account.js'

export interface ReplacementCaps {
  maxFeePerGas: bigint
  maxPriorityFeePerGas: bigint
  maxFeePerBlobGas: bigint
}
export async function prepareReplacement(
  db: Pool,
  ctx: string,
  lease: SenderLease,
  familyId: string,
  previous: { id: string; revision: string },
  fees: ReplacementCaps,
  balance: bigint,
  perTxCeiling: bigint,
) {
  for (const value of [...Object.values(fees), balance, perTxCeiling])
    uint256(String(value))
  return inTransaction(db, async (c) => {
    const runtime = await c.query(
      'SELECT dispatch_paused FROM publisher.admission_counters WHERE context_id=$1 FOR SHARE',
      [ctx],
    )
    if (runtime.rows[0]?.dispatch_paused) throw new Error('DISPATCH_PAUSED')
    const a = await guardedAccount(c, lease)
    if (a.paused_reason) throw new Error(a.paused_reason)
    const {
      rows: [t],
    } = await c.query(
      `SELECT t.*,f.gas_limit,f.resolution,b.transport,f.account_nonce,p.active_fee,p.active_tip,p.active_blob_fee,p.active_gas_cap FROM publisher.tx_attempts t
      JOIN publisher.nonce_families f ON f.id=t.family_id LEFT JOIN publisher.batches b ON b.id=f.batch_id
      LEFT JOIN publisher.active_sender_limits p ON p.context_id=f.context_id AND p.account_id=f.signer_account_id
      WHERE f.context_id=$1 AND f.signer_account_id=$2 AND f.id=$3 ORDER BY t.generation DESC LIMIT 1 FOR UPDATE OF t,f`,
      [ctx, a.id, familyId],
    )
    if (
      !t ||
      t.resolution !== 'OPEN' ||
      t.id !== previous.id ||
      t.revision !== previous.revision ||
      t.state !== 'SUBMITTED'
    )
      throw new Error('REPLACEMENT_STALE')
    if (
      (
        await c.query(
          "SELECT 1 FROM publisher.nonce_families WHERE signer_account_id=$1 AND resolution='OPEN' AND account_nonce<$2 LIMIT 1",
          [a.id, t.account_nonce],
        )
      ).rowCount
    )
      throw new Error('NONCE_RECONCILIATION_REQUIRED')
    if (t.active_fee !== null) {
      if (BigInt(t.gas_limit) > BigInt(t.active_gas_cap))
        throw new Error('GAS_CAP')
      if (
        fees.maxFeePerGas > BigInt(t.active_fee) ||
        fees.maxPriorityFeePerGas > BigInt(t.active_tip) ||
        fees.maxFeePerBlobGas > BigInt(t.active_blob_fee)
      )
        throw new Error('FEE_CAP')
    }
    const blob = t.transport === 'BLOB'
    if (
      fees.maxFeePerGas <= BigInt(t.max_fee) ||
      fees.maxPriorityFeePerGas <= BigInt(t.tip) ||
      fees.maxPriorityFeePerGas > fees.maxFeePerGas ||
      (blob
        ? fees.maxFeePerBlobGas <= BigInt(t.blob_fee)
        : fees.maxFeePerBlobGas !== 0n)
    )
      throw new Error('INVALID_REPLACEMENT_FEES')
    const newUpper =
      BigInt(t.gas_limit) * fees.maxFeePerGas +
      (blob ? 131072n * fees.maxFeePerBlobGas : 0n)
    const oldUpper =
      BigInt(t.gas_limit) * BigInt(t.max_fee) +
      (blob ? 131072n * BigInt(t.blob_fee) : 0n)
    if (newUpper > balance) throw new Error('INSUFFICIENT_BALANCE')
    if (newUpper > perTxCeiling) throw new Error('BUDGET_EXHAUSTED')
    const delta = newUpper - oldUpper
    const update = await c.query(
      `UPDATE publisher.sender_budgets SET reserved_wei=reserved_wei+$3,revision=revision+1
      WHERE context_id=$1 AND account_id=$2 AND finalized_wei+reserved_wei+$3<=total_wei`,
      [ctx, a.id, String(delta)],
    )
    if (!update.rowCount) throw new Error('BUDGET_EXHAUSTED')
    const id = randomUUID()
    await c.query(
      `INSERT INTO publisher.tx_attempts(id,family_id,generation,state,max_fee,tip,blob_fee,fence_at_write) VALUES($1,$2,$3,'PREPARED',$4,$5,$6,$7)`,
      [
        id,
        familyId,
        t.generation + 1,
        String(fees.maxFeePerGas),
        String(fees.maxPriorityFeePerGas),
        String(fees.maxFeePerBlobGas),
        lease.token,
      ],
    )
    await c.query(
      "INSERT INTO publisher.budget_ledger(context_id,account_id,family_id,attempt_id,kind,amount_wei) VALUES($1,$2,$3,$4,'RESERVE',$5)",
      [ctx, a.id, familyId, id, String(delta)],
    )
    return id
  })
}
