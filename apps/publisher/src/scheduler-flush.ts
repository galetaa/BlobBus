import { z } from 'zod'
import type { PoolClient, QueryResultRow } from 'pg'
import {
  flushOperation,
  flushRequest,
  flushResult,
  runtimeView,
} from '@blobbus/config/policy-view'
import { inTransaction } from '@blobbus/db/transaction'
import { IntakeError, type AdmissionStore } from './admission.js'

export type FlushResult = z.infer<typeof flushResult>

function operation(appId: string, row: QueryResultRow) {
  return flushOperation.parse({
    action: 'flush',
    appId,
    operationId: row.id,
    statusUrl: '/v1/control/operations/' + row.id,
    actorId: row.actor_id,
    submittedAt: row.submitted_at.toISOString(),
    revision: String(BigInt(row.expected_revision) + 1n),
    ...(row.finished_at
      ? {
          status: 'SUCCEEDED',
          finishedAt: row.finished_at.toISOString(),
          result: row.result,
        }
      : { status: 'PENDING' }),
  })
}

export async function getRuntime(store: AdmissionStore) {
  const {
    rows: [r],
  } = await store.pool.query(
    'SELECT runtime_revision,dispatch_paused,paused FROM publisher.admission_counters WHERE context_id=$1',
    [store.contextId],
  )
  if (!r) throw new Error('CONTEXT_MISMATCH')
  return runtimeView.parse({
    appId: store.manifest.appId,
    revision: r.runtime_revision,
    dispatchPaused: r.dispatch_paused,
    intakePaused: r.paused,
  })
}

export async function lookupFlush(
  store: AdmissionStore,
  actor: string,
  id: string,
) {
  const {
    rows: [r],
  } = await store.pool.query(
    'SELECT * FROM publisher.scheduler_flushes WHERE id=$1 AND context_id=$2 AND actor_id=$3',
    [id, store.contextId, actor],
  )
  return r ? operation(store.manifest.appId, r) : undefined
}

export async function submitFlush(
  store: AdmissionStore,
  actor: string,
  key: string,
  raw: unknown,
  requestId: string,
) {
  const parsed = flushRequest.safeParse(raw)
  if (!parsed.success) throw new IntakeError(400, 'INVALID_REQUEST')
  const { appId, expectedRevision, reason } = parsed.data
  if (appId !== store.manifest.appId) throw new IntakeError(403, 'SCOPE_DENIED')
  const ctx = store.contextId
  return inTransaction(store.pool, async (c) => {
    const {
      rows: [state],
    } = await c.query(
      'SELECT runtime_revision FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE',
      [ctx],
    )
    if (!state) throw new Error('CONTEXT_MISMATCH')
    const {
      rows: [prior],
    } = await c.query(
      'SELECT * FROM publisher.scheduler_flushes WHERE actor_id=$1 AND command_key=$2',
      [actor, key],
    )
    if (prior) {
      if (
        prior.context_id !== ctx ||
        prior.expected_revision !== expectedRevision ||
        prior.reason !== reason
      )
        throw new IntakeError(409, 'IDEMPOTENCY_KEY_REUSED')
      return operation(appId, prior)
    }
    if (state.runtime_revision !== expectedRevision)
      throw new IntakeError(409, 'REVISION_CONFLICT', false, {
        currentRevision: state.runtime_revision,
      })
    const pending = await c.query(
      'SELECT 1 FROM publisher.scheduler_flushes WHERE context_id=$1 AND result IS NULL',
      [ctx],
    )
    if (pending.rowCount) throw new IntakeError(409, 'FLUSH_PENDING')
    const {
      rows: [r],
    } = await c.query(
      'INSERT INTO publisher.scheduler_flushes(context_id,actor_id,command_key,request_id,reason,expected_revision) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT (actor_id,command_key) DO NOTHING RETURNING *',
      [ctx, actor, key, requestId, reason, expectedRevision],
    )
    if (!r) throw new IntakeError(409, 'IDEMPOTENCY_KEY_REUSED')
    await c.query(
      'UPDATE publisher.admission_counters SET runtime_revision=runtime_revision+1 WHERE context_id=$1',
      [ctx],
    )
    await c.query("SELECT pg_notify('bb_scheduler_flush',$1)", [ctx])
    return operation(appId, r!)
  })
}

// The sender holds its lease fence. A prepared family and its receipt share
// one commit, so a recovered worker never forces a second selection.
export async function finishFlush(
  c: PoolClient,
  ctx: string,
  id: string,
  result: FlushResult,
) {
  if (result.state === 'PREPARED') {
    const current = await c.query(
      'SELECT 1 FROM publisher.admission_counters a JOIN publisher.scheduler_flushes f USING(context_id) WHERE f.id=$1 AND a.context_id=$2 AND a.runtime_revision=f.expected_revision+1',
      [id, ctx],
    )
    if (!current.rowCount) throw new Error('RUNTIME_CHANGED')
  }
  const saved = await c.query(
    'UPDATE publisher.scheduler_flushes SET result=$3,finished_at=clock_timestamp() WHERE context_id=$1 AND id=$2 AND result IS NULL',
    [ctx, id, flushResult.parse(result)],
  )
  if (!saved.rowCount) throw new Error('FLUSH_ALREADY_FINISHED')
}
