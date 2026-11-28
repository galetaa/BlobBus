import type { PoolClient, QueryResultRow } from 'pg'
import { dbHex, inTransaction } from '@blobbus/db/transaction'
import {
  attemptSummary,
  attemptView,
  recoveryAttempts,
  flushRequest,
  reconcileOperation,
} from '@blobbus/config/policy-view'
import { IntakeError, type AdmissionStore } from './admission.js'

const columns = `t.id,t.family_id,t.generation,t.state,t.revision,t.tx_hash,
  a.address,f.account_nonce,coalesce(b.transport,'CALLDATA') AS transport`
const source = `FROM publisher.tx_attempts t JOIN publisher.nonce_families f ON f.id=t.family_id
  JOIN publisher.signer_accounts a ON a.id=f.signer_account_id LEFT JOIN publisher.batches b ON b.id=f.batch_id`
function summary(r: QueryResultRow) {
  return attemptSummary.parse({
    attemptId: r.id,
    familyId: r.family_id,
    payer: dbHex(r.address),
    nonce: r.account_nonce,
    generation: r.generation,
    state: r.state,
    txHash: r.tx_hash && dbHex(r.tx_hash),
    revision: r.revision,
    transport: r.transport,
  })
}
export async function listRecoverable(store: AdmissionStore) {
  const { rows } = await store.pool.query(
    `SELECT ${columns} ${source}
    WHERE f.context_id=$1 AND t.state IN ('UNKNOWN','SUBMITTED')
    ORDER BY f.account_nonce,a.address,t.generation DESC LIMIT 51`,
    [store.contextId],
  )
  return recoveryAttempts.parse({
    appId: store.manifest.appId,
    items: rows.slice(0, 50).map(summary),
    hasMore: rows.length > 50,
  })
}
export async function readAttempt(store: AdmissionStore, id: string) {
  const {
    rows: [r],
  } = await store.pool.query(
    `SELECT ${columns},f.resolution,f.batch_id,a.paused_reason,a.next_nonce,f.gas_limit,t.max_fee,t.tip,t.blob_fee,
    (SELECT j.id FROM publisher.attempt_reconciles j WHERE j.attempt_id=t.id ORDER BY j.submitted_at DESC,j.id DESC LIMIT 1) AS last_operation,
    (SELECT coalesce(jsonb_agg(jsonb_build_object('generation',h.generation,'txHash','0x'||encode(h.tx_hash,'hex')) ORDER BY h.generation),'[]')
      FROM publisher.tx_attempts h WHERE h.family_id=f.id AND h.tx_hash IS NOT NULL) AS hashes,
    (SELECT coalesce(sum(CASE kind WHEN 'RESERVE' THEN amount_wei WHEN 'RELEASE' THEN -amount_wei END),0)::text FROM publisher.budget_ledger WHERE family_id=f.id) AS reserved,
    (SELECT coalesce(sum(amount_wei),0)::text FROM publisher.budget_ledger WHERE family_id=f.id AND kind='ACTUAL') AS finalized_wei,
    r.block_hash,r.block_number,r.success,r.finalized,r.actual_wei
    ${source} LEFT JOIN publisher.receipt_observations r ON r.attempt_id=t.id AND r.canonical
    WHERE f.context_id=$1 AND t.id=$2`,
    [store.contextId, id],
  )
  if (!r) throw new IntakeError(404, 'ATTEMPT_NOT_FOUND')
  return attemptView.parse({
    ...summary(r),
    appId: store.manifest.appId,
    chainId: String(store.manifest.domain.chainId),
    registry: store.manifest.domain.verifyingContract,
    batchId: r.batch_id,
    lastOperationId: r.last_operation,
    nextNonce: r.next_nonce,
    gasLimit: r.gas_limit,
    maxFeePerGas: r.max_fee,
    maxPriorityFeePerGas: r.tip,
    maxFeePerBlobGas: r.blob_fee,
    hashes: r.hashes,
    reasonCodes: [
      ...(r.state === 'UNKNOWN'
        ? ['OUTCOME_UNKNOWN']
        : r.state === 'SUBMITTED'
          ? ['AWAITING_CANONICAL_RECEIPT']
          : []),
      ...(r.paused_reason
        ? [
            [
              'UNEXPECTED_NONCE_CONSUMED',
              'FINALIZED_HISTORY_CONFLICT',
            ].includes(r.paused_reason)
              ? r.paused_reason
              : 'ACCOUNT_HALTED',
          ]
        : []),
    ],
    resolution: r.resolution,
    reservedWei: r.reserved,
    finalizedWei: r.finalized_wei,
    receipt: r.block_hash && {
      blockHash: dbHex(r.block_hash),
      blockNumber: r.block_number,
      success: r.success,
      finalized: r.finalized,
      actualWei: r.actual_wei,
    },
  })
}
function receipt(appId: string, r: QueryResultRow) {
  return reconcileOperation.parse({
    appId,
    operationId: r.id,
    actorId: r.actor_id,
    action: 'reconcile',
    attemptId: r.attempt_id,
    reason: r.reason,
    requestId: r.request_id,
    expectedRevision: r.expected_revision,
    submittedAt: r.submitted_at.toISOString(),
    statusUrl: '/v1/control/operations/' + r.id,
    ...(r.finished_at
      ? {
          finishedAt: r.finished_at.toISOString(),
          ...(r.error_code
            ? { status: 'FAILED', error: r.error_code }
            : { status: 'SUCCEEDED', result: r.result }),
        }
      : { status: 'PENDING' }),
  })
}
export async function lookupReconcile(
  store: AdmissionStore,
  actor: string,
  inspect: boolean,
  id: string,
) {
  const {
    rows: [r],
  } = await store.pool.query(
    'SELECT * FROM publisher.attempt_reconciles WHERE context_id=$1 AND id=$2 AND (actor_id=$3 OR $4::boolean)',
    [store.contextId, id, actor, inspect],
  )
  return r ? receipt(store.manifest.appId, r) : undefined
}
export async function submitReconcile(
  store: AdmissionStore,
  actor: string,
  id: string,
  key: string,
  raw: unknown,
  requestId: string,
) {
  const parsed = flushRequest
    .extend({ appId: flushRequest.shape.appId.default(store.manifest.appId) })
    .safeParse(raw)
  if (!parsed.success) throw new IntakeError(400, 'INVALID_REQUEST')
  const { appId, expectedRevision, reason } = parsed.data
  if (appId !== store.manifest.appId) throw new IntakeError(403, 'SCOPE_DENIED')
  return inTransaction(store.pool, async (c) => {
    await c.query(
      'SELECT 1 FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE',
      [store.contextId],
    )
    const {
      rows: [old],
    } = await c.query(
      'SELECT * FROM publisher.attempt_reconciles WHERE actor_id=$1 AND command_key=$2',
      [actor, key],
    )
    if (old) {
      if (
        old.attempt_id !== id ||
        old.context_id !== store.contextId ||
        old.reason !== reason ||
        old.expected_revision !== expectedRevision
      )
        throw new IntakeError(409, 'IDEMPOTENCY_KEY_REUSED')
      return receipt(appId, old)
    }
    const {
      rows: [t],
    } = await c.query(
      `SELECT t.revision,t.state,t.family_id,f.signer_account_id FROM publisher.tx_attempts t
      JOIN publisher.nonce_families f ON f.id=t.family_id WHERE t.id=$1 AND f.context_id=$2 FOR UPDATE OF t`,
      [id, store.contextId],
    )
    if (!t) throw new IntakeError(404, 'ATTEMPT_NOT_FOUND')
    if (t.revision !== expectedRevision)
      throw new IntakeError(409, 'REVISION_CONFLICT', false, {
        currentRevision: t.revision,
      })
    if (!['UNKNOWN', 'SUBMITTED'].includes(t.state))
      throw new IntakeError(409, 'ATTEMPT_NOT_RECOVERABLE')
    const {
      rows: [r],
    } = await c.query(
      `INSERT INTO publisher.attempt_reconciles
      (context_id,account_id,family_id,attempt_id,actor_id,command_key,expected_revision,reason,request_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING *`,
      [
        store.contextId,
        t.signer_account_id,
        t.family_id,
        id,
        actor,
        key,
        expectedRevision,
        reason,
        requestId,
      ],
    )
    if (!r) {
      const reused = await c.query(
        'SELECT 1 FROM publisher.attempt_reconciles WHERE actor_id=$1 AND command_key=$2',
        [actor, key],
      )
      throw new IntakeError(
        409,
        reused.rowCount ? 'IDEMPOTENCY_KEY_REUSED' : 'RECONCILE_PENDING',
      )
    }
    return receipt(appId, r)
  })
}
// Freeze the selected generation's observed state in the same commit as its ledger/receipt updates.
export async function finishObservation(
  c: PoolClient,
  ctx: string,
  family: string,
  id: string,
  familyState: string,
) {
  await c.query(
    `UPDATE publisher.attempt_reconciles j SET finished_at=clock_timestamp(),
    result=jsonb_build_object('state',t.state,'familyState',$4::text,'txHash','0x'||encode(t.tx_hash,'hex'),'revision',t.revision::text)
    FROM publisher.tx_attempts t WHERE j.id=$1 AND j.context_id=$2 AND j.family_id=$3 AND t.id=j.attempt_id AND j.finished_at IS NULL`,
    [id, ctx, family, familyState],
  )
}

export async function failObservation(
  c: PoolClient,
  ctx: string,
  id: string,
  error: string,
) {
  await c.query(
    'UPDATE publisher.attempt_reconciles SET finished_at=clock_timestamp(),error_code=$3 WHERE id=$1 AND context_id=$2 AND finished_at IS NULL',
    [id, ctx, error],
  )
}
