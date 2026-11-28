import { reconcileFailure } from '@blobbus/config/policy-view'
import { failObservation, finishObservation } from './attempt-control.js'
import { refundFairService } from './fair-state.js'
import type { Pool, PoolClient } from 'pg'
import type { CallRpc } from '@blobbus/chain'
import { address, bytes32 } from '@blobbus/protocol'
import {
  dbHex,
  dbBytes,
  guardedAccount,
  inTransaction,
  type SenderLease,
} from './sender-account.js'
import { observeFamily } from './chain-observation.js'

export async function releaseBudget(
  c: PoolClient,
  contextId: string,
  accountId: string,
  familyId: string,
  attemptId: string,
  actual: bigint | null,
) {
  const {
    rows: [r],
  } = await c.query(
    "SELECT sum(amount_wei) AS amount FROM publisher.budget_ledger WHERE family_id=$1 AND kind='RESERVE'",
    [familyId],
  )
  const upper = BigInt(r.amount)
  if (actual !== null && actual > upper) throw new Error('RESERVATION_BREACH')
  await c.query(
    "INSERT INTO publisher.budget_ledger(context_id,account_id,family_id,attempt_id,kind,amount_wei) VALUES($1,$2,$3,$4,'RELEASE',$5)",
    [contextId, accountId, familyId, attemptId, String(upper)],
  )
  if (actual !== null)
    await c.query(
      "INSERT INTO publisher.budget_ledger(context_id,account_id,family_id,attempt_id,kind,amount_wei) VALUES($1,$2,$3,$4,'ACTUAL',$5)",
      [contextId, accountId, familyId, attemptId, String(actual)],
    )
  await c.query(
    'UPDATE publisher.sender_budgets SET reserved_wei=reserved_wei-$3,finalized_wei=finalized_wei+$4,revision=revision+1 WHERE context_id=$1 AND account_id=$2',
    [contextId, accountId, String(upper), String(actual ?? 0n)],
  )
}
async function resolveQueue(
  c: PoolClient,
  ctx: string,
  batch: string,
  success: boolean,
) {
  // The context counter serializes this operation with admissions.
  if (success) {
    const {
      rows: [r],
    } = await c.query(
      `WITH settled AS (
      UPDATE publisher.queue_items SET state='SETTLED',revision=revision+1 WHERE batch_id=$1 AND state<>'SETTLED' RETURNING lane_pk
    ), counts AS (SELECT l.producer,count(*)::int n FROM settled s JOIN publisher.lanes l ON l.id=s.lane_pk GROUP BY l.producer),
    producers AS (UPDATE publisher.producer_counters p SET queued_count=queued_count-counts.n,revision=revision+1 FROM counts
      WHERE p.context_id=$2 AND p.producer=counts.producer RETURNING counts.n)
    SELECT coalesce(sum(n),0)::int n FROM producers`,
      [batch, ctx],
    )
    await c.query(
      'UPDATE publisher.admission_counters SET global_count=global_count-$2,revision=revision+1 WHERE context_id=$1',
      [ctx, r.n],
    )
  } else {
    await refundFairService(c, ctx, batch)
    await c.query(
      `UPDATE publisher.queue_items q SET state=CASE WHEN l.blocked_reason IS NULL THEN 'QUEUED' ELSE 'BLOCKED' END,
      batch_id=NULL,revision=q.revision+1 FROM publisher.lane_admission_state l WHERE q.lane_pk=l.lane_pk AND q.batch_id=$1`,
      [batch],
    )
  }
  await c.query(
    "UPDATE publisher.batch_reservations SET status=$2 WHERE batch_id=$1 AND status='ACTIVE'",
    [batch, success ? 'APPLIED' : 'RELEASED'],
  )
}
export async function cancelPrepared(
  db: Pool,
  ctx: string,
  lease: SenderLease,
  familyId: string,
) {
  return inTransaction(db, async (c) => {
    await c.query(
      'SELECT revision FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE',
      [ctx],
    )
    const a = await guardedAccount(c, lease)
    if (a.paused_reason) throw new Error(a.paused_reason)
    const {
      rows: [f],
    } = await c.query(
      `SELECT f.*,t.id attempt_id,t.state FROM publisher.nonce_families f JOIN publisher.tx_attempts t ON t.family_id=f.id
      WHERE f.id=$1 AND f.context_id=$2 AND f.signer_account_id=$3 ORDER BY t.generation DESC LIMIT 1 FOR UPDATE OF f,t`,
      [familyId, ctx, a.id],
    )
    if (!f) throw new Error('ATTEMPT_NOT_FOUND')
    if (f.resolution === 'CANCELLED') return
    if (
      f.resolution !== 'OPEN' ||
      f.state !== 'PREPARED' ||
      BigInt(a.next_nonce) !== BigInt(f.account_nonce) + 1n ||
      (
        await c.query(
          'SELECT 1 FROM publisher.tx_attempts WHERE family_id=$1 AND tx_hash IS NOT NULL LIMIT 1',
          [familyId],
        )
      ).rowCount
    )
      throw new Error('CANCELLATION_UNSAFE')
    await c.query(
      "UPDATE publisher.tx_attempts SET state='CANCELLED',fence_at_write=$2,revision=revision+1 WHERE id=$1",
      [f.attempt_id, lease.token],
    )
    await c.query(
      "UPDATE publisher.nonce_families SET resolution='CANCELLED' WHERE id=$1",
      [familyId],
    )
    if (f.batch_id) await resolveQueue(c, ctx, f.batch_id, false)
    await releaseBudget(c, ctx, a.id, familyId, f.attempt_id, null)
    await c.query(
      'UPDATE publisher.signer_accounts SET next_nonce=$2 WHERE id=$1',
      [a.id, f.account_nonce],
    )
  })
}
interface Reconciliation {
  state: string
  attemptId?: string
  revision?: string
  canSend?: boolean
}
export async function reconcileFamily(
  db: Pool,
  ctx: string,
  lease: SenderLease,
  familyId: string,
  rpc: CallRpc,
  operationId?: string,
): Promise<Reconciliation> {
  const { rows } = await db.query(
    `SELECT t.id,t.generation,t.revision,t.tx_hash,t.state,t.max_fee,t.blob_fee,f.account_nonce,f.gas_limit,f.resolution,f.batch_id,
    a.address,b.transport,x.chain_id,x.registry,r.block_hash,r.block_number,r.finalized
    FROM publisher.tx_attempts t JOIN publisher.nonce_families f ON f.id=t.family_id JOIN publisher.signer_accounts a ON a.id=f.signer_account_id
    LEFT JOIN publisher.batches b ON b.id=f.batch_id JOIN publisher.contexts x ON x.id=f.context_id
    LEFT JOIN publisher.receipt_observations r ON r.attempt_id=t.id AND r.canonical
    WHERE f.id=$1 AND f.context_id=$2 AND a.id=$3 ORDER BY generation`,
    [familyId, ctx, lease.accountId],
  )
  const f = rows[0]
  if (!f) throw new Error('ATTEMPT_NOT_FOUND')
  if (f.resolution === 'CANCELLED') return { state: 'CANCELLED' }
  const known = rows
    .filter((r) => r.tx_hash)
    .map((r) => ({
      id: String(r.id),
      hash: bytes32(dbHex(r.tx_hash)),
      maxFee: BigInt(r.max_fee),
      blobFee: BigInt(r.blob_fee),
    }))
  const old = rows.find((r) => r.block_hash)
  const scope = {
    chain: BigInt(f.chain_id),
    registry: address(dbHex(f.registry)),
    payer: address(dbHex(f.address)),
    nonce: BigInt(f.account_nonce),
    gasLimit: BigInt(f.gas_limit),
    blob: f.transport === 'BLOB',
  }
  let evidence
  try {
    evidence = await observeFamily(
      rpc,
      scope,
      known,
      old
        ? {
            hash: bytes32(dbHex(old.block_hash)),
            number: BigInt(old.block_number),
            finalized: old.finalized,
          }
        : undefined,
    )
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === 'FINALIZED_HISTORY_CONFLICT'
    )
      await inTransaction(db, async (c) => {
        await guardedAccount(c, lease)
        await c.query(
          "UPDATE publisher.signer_accounts SET paused_reason='FINALIZED_HISTORY_CONFLICT' WHERE id=$1",
          [lease.accountId],
        )
        if (operationId)
          await failObservation(
            c,
            ctx,
            operationId,
            'FINALIZED_HISTORY_CONFLICT',
          )
      })
    // A network or decoding failure has no receipt evidence. Keep the database
    // and fencing errors outside this mapping so an interrupted commit can retry.
    if (
      operationId &&
      !reconcileFailure.safeParse(
        error instanceof Error ? error.message : undefined,
      ).success
    )
      throw new Error('SOURCE_UNAVAILABLE')
    throw error
  }
  const { mined, pending, nonces } = evidence
  return inTransaction(db, async (c) => {
    await c.query(
      'SELECT revision FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE',
      [ctx],
    )
    await guardedAccount(c, lease)
    const current = await c.query(
      'SELECT id,revision FROM publisher.tx_attempts WHERE family_id=$1 ORDER BY generation FOR UPDATE',
      [familyId],
    )
    if (
      current.rows.length !== rows.length ||
      current.rows.some(
        (r, i) => r.id !== rows[i].id || r.revision !== rows[i].revision,
      )
    )
      throw new Error('ATTEMPT_STATE_CHANGED')
    const finish = async (result: Reconciliation) => {
      if (operationId)
        await finishObservation(c, ctx, familyId, operationId, result.state)
      return result
    }
    if (f.resolution.startsWith('FINAL_'))
      return finish({ state: String(f.resolution) })
    if (old && (!mined || mined.receipt.blockHash !== dbHex(old.block_hash))) {
      await c.query(
        'UPDATE publisher.receipt_observations SET canonical=false WHERE attempt_id=$1 AND block_hash=$2 AND NOT finalized',
        [old.id, old.block_hash],
      )
      await c.query(
        "UPDATE publisher.nonce_families SET resolution='OPEN' WHERE id=$1",
        [familyId],
      )
    }
    if (mined) {
      const r = mined.receipt
      await c.query(
        `INSERT INTO publisher.receipt_observations(attempt_id,block_hash,block_number,success,gas_used,gas_price,blob_gas_used,blob_gas_price,actual_wei,canonical,finalized)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,true,$10) ON CONFLICT(attempt_id,block_hash) DO UPDATE SET canonical=true,finalized=receipt_observations.finalized OR excluded.finalized`,
        [
          mined.attemptId,
          dbBytes(r.blockHash),
          String(r.blockNumber),
          r.success,
          String(r.gasUsed),
          String(r.gasPrice),
          String(r.blobGasUsed),
          String(r.blobGasPrice),
          String(r.actualWei),
          r.finalized,
        ],
      )
      const resolution =
        (r.finalized ? 'FINAL_' : 'MINED_') + (r.success ? 'SUCCESS' : 'REVERT')
      await c.query(
        'UPDATE publisher.nonce_families SET resolution=$2 WHERE id=$1',
        [familyId, resolution],
      )
      // A competing signed generation remains part of lineage. An unsigned proposed replacement can be cancelled.
      await c.query(
        `UPDATE publisher.tx_attempts SET state=CASE WHEN id=$2 THEN $3 WHEN tx_hash IS NULL THEN 'CANCELLED' ELSE 'REPLACED' END,
        fence_at_write=$4,revision=revision+1 WHERE family_id=$1`,
        [
          familyId,
          mined.attemptId,
          r.success ? (r.finalized ? 'FINALIZED' : 'INCLUDED') : 'REVERTED',
          lease.token,
        ],
      )
      if (r.finalized) {
        if (f.batch_id) await resolveQueue(c, ctx, f.batch_id, r.success)
        await releaseBudget(
          c,
          ctx,
          lease.accountId,
          familyId,
          mined.attemptId,
          r.actualWei,
        )
      } else if (r.success)
        await c.query(
          "UPDATE publisher.queue_items SET state='DISPATCHED',revision=revision+1 WHERE batch_id=$1 AND state='RESERVED'",
          [f.batch_id],
        )
      return finish({ state: resolution })
    }
    if (nonces.latest > scope.nonce) {
      await c.query(
        "UPDATE publisher.signer_accounts SET paused_reason='UNEXPECTED_NONCE_CONSUMED' WHERE id=$1 AND paused_reason IS NULL",
        [lease.accountId],
      )
      return finish({ state: 'UNEXPECTED_NONCE_CONSUMED' })
    }
    for (const a of rows) {
      if (!a.tx_hash || (a.state === 'SIGNED' && !pending.includes(a.id)))
        continue
      const next = pending.includes(a.id) ? 'SUBMITTED' : 'UNKNOWN'
      await c.query(
        'UPDATE publisher.tx_attempts SET state=$2,revision=revision+1,fence_at_write=$3 WHERE id=$1 AND state<>$2',
        [a.id, next, lease.token],
      )
    }
    const preferred = rows.at(-1)!
    const state = !preferred.tx_hash
      ? preferred.state
      : pending.includes(preferred.id)
        ? 'SUBMITTED'
        : preferred.state === 'SIGNED'
          ? 'SIGNED'
          : 'UNKNOWN'
    const revision = String(
      BigInt(preferred.revision) + (state !== preferred.state ? 1n : 0n),
    )
    const lower = await c.query(
      "SELECT 1 FROM publisher.nonce_families WHERE signer_account_id=$1 AND resolution='OPEN' AND account_nonce<$2 LIMIT 1",
      [lease.accountId, String(scope.nonce)],
    )
    return finish({
      state: String(state),
      attemptId: String(preferred.id),
      revision,
      canSend:
        !lower.rowCount &&
        nonces.latest === scope.nonce &&
        ((!pending.length && nonces.pending === scope.nonce) ||
          (preferred.generation > 0 &&
            pending.length > 0 &&
            !pending.includes(preferred.id))),
    })
  })
}
