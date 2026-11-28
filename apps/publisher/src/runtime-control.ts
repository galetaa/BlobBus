import type { DispatchStore } from './dispatch-store.js'
import { z } from 'zod'
import type { Pool, PoolClient, QueryResultRow } from 'pg'
import { inTransaction } from '@blobbus/db/transaction'
import {
  runtimeAction,
  runtimeOperation,
  runtimeRequest,
  runtimeDetails,
  runtimeFailure,
} from '@blobbus/config/policy-view'
import { IntakeError, type AdmissionStore } from './admission.js'
import { guardedAccount, type SenderLease } from './sender-account.js'

type Action = z.infer<typeof runtimeAction>
type Target = z.infer<typeof runtimeRequest>['target']

export async function runtimeSnapshot(db: Pool | PoolClient, ctx: string) {
  const {
    rows: [r],
  } = await db.query(
    `SELECT a.runtime_revision,a.paused,a.dispatch_paused,a.global_count,
    x.chain_id,encode(x.app_id,'hex') AS app,encode(x.registry,'hex') AS registry,
    (SELECT count(*) FROM publisher.tx_attempts t JOIN publisher.nonce_families f ON f.id=t.family_id
      WHERE f.context_id=x.id AND t.state='SIGNED') AS signed,
    (SELECT count(*) FROM publisher.tx_attempts t JOIN publisher.nonce_families f ON f.id=t.family_id
      WHERE f.context_id=x.id AND t.state='UNKNOWN') AS unknown,
    (SELECT s.paused_reason FROM publisher.signer_accounts s JOIN publisher.sender_budgets b ON b.account_id=s.id
      WHERE b.context_id=x.id AND s.paused_reason IS NOT NULL
      AND (primary_sender.account_id IS NULL OR s.id=primary_sender.account_id OR s.paused_reason='FINALIZED_HISTORY_CONFLICT')
      ORDER BY (s.paused_reason='FINALIZED_HISTORY_CONFLICT') DESC,s.id LIMIT 1) AS halt
    FROM publisher.admission_counters a JOIN publisher.contexts x ON x.id=a.context_id
    LEFT JOIN publisher.sender_policy_bindings primary_sender ON primary_sender.context_id=x.id WHERE x.id=$1`,
    [ctx],
  )
  if (!r) throw new Error('CONTEXT_MISMATCH')
  return runtimeDetails.parse({
    appId: '0x' + r.app,
    chainId: r.chain_id,
    registry: '0x' + r.registry,
    revision: r.runtime_revision,
    intakePaused: r.paused,
    dispatchPaused: r.dispatch_paused,
    queueSize: r.global_count,
    signedAttempts: r.signed,
    unknownAttempts: r.unknown,
    halt:
      r.halt &&
      (['FINALIZED_HISTORY_CONFLICT', 'UNEXPECTED_NONCE_CONSUMED'].includes(
        r.halt,
      )
        ? r.halt
        : 'RECONCILE_REQUIRED'),
  })
}

export async function contextRuntime(
  store: AdmissionStore,
  db: Pool | PoolClient = store.pool,
) {
  const state = await runtimeSnapshot(db, store.contextId)
  if (
    state.chainId !== String(store.manifest.domain.chainId) ||
    state.registry !== store.manifest.domain.verifyingContract ||
    state.appId !== store.manifest.appId
  )
    throw new IntakeError(409, 'DEPLOYMENT_MISMATCH')
  return state
}

async function primaryAccount(c: PoolClient, ctx: string) {
  const { rows } = await c.query(
    `SELECT b.account_id,p.context_id IS NOT NULL AS bound
    FROM publisher.sender_budgets b LEFT JOIN publisher.sender_policy_bindings p USING(context_id,account_id)
    WHERE b.context_id=$1 ORDER BY bound DESC LIMIT 2`,
    [ctx],
  )
  if (rows.length > 1 && !rows[0].bound)
    throw new IntakeError(409, 'SENDER_CONFIGURATION_MISMATCH')
  return rows[0]?.account_id as string | undefined
}

function receipt(appId: string, r: QueryResultRow) {
  return runtimeOperation.parse({
    operationId: r.id,
    actorId: r.actor_id,
    appId,
    action: r.action,
    target: r.target,
    expectedRevision: r.expected_revision,
    requestId: r.request_id,
    reason: r.reason,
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
export async function lookupRuntime(
  store: AdmissionStore,
  actor: string,
  id: string,
) {
  const {
    rows: [r],
  } = await store.pool.query(
    'SELECT * FROM publisher.runtime_commands WHERE context_id=$1 AND actor_id=$2 AND id=$3',
    [store.contextId, actor, id],
  )
  return r ? receipt(store.manifest.appId, r) : undefined
}
async function lockContext(c: PoolClient, ctx: string) {
  const {
    rows: [r],
  } = await c.query(
    'SELECT runtime_revision FROM publisher.admission_counters WHERE context_id=$1 FOR UPDATE',
    [ctx],
  )
  if (!r) throw new Error('CONTEXT_MISMATCH')
  return r.runtime_revision as string
}
async function applyFlags(
  c: PoolClient,
  ctx: string,
  target: Target,
  paused: boolean,
) {
  await c.query(
    `UPDATE publisher.admission_counters SET
    paused=CASE WHEN $2 IN ('intake','both') THEN $3 ELSE paused END,
    dispatch_paused=CASE WHEN $2 IN ('dispatch','both') THEN $3 ELSE dispatch_paused END,
    runtime_revision=runtime_revision+1 WHERE context_id=$1`,
    [ctx, target, paused],
  )
  return runtimeSnapshot(c, ctx)
}
export async function submitRuntime(
  store: AdmissionStore,
  actor: string,
  action: Action,
  key: string,
  raw: unknown,
  requestId: string,
) {
  const parsed = runtimeRequest.safeParse(raw)
  if (!parsed.success) throw new IntakeError(400, 'INVALID_REQUEST')
  const { appId, reason, expectedRevision, target } = parsed.data
  if (appId !== store.manifest.appId) throw new IntakeError(403, 'SCOPE_DENIED')
  const ctx = store.contextId
  return inTransaction(store.pool, async (c) => {
    const revision = await lockContext(c, ctx)
    const {
      rows: [old],
    } = await c.query(
      'SELECT * FROM publisher.runtime_commands WHERE actor_id=$1 AND action=$2 AND command_key=$3',
      [actor, action, key],
    )
    if (old) {
      if (
        old.context_id !== ctx ||
        old.target !== target ||
        old.reason !== reason ||
        old.expected_revision !== expectedRevision
      )
        throw new IntakeError(409, 'IDEMPOTENCY_KEY_REUSED')
      return receipt(appId, old)
    }
    await c.query(
      'UPDATE publisher.runtime_commands SET finished_at=clock_timestamp() WHERE context_id=$1 AND result IS NOT NULL AND finished_at IS NULL',
      [ctx],
    )
    if (revision !== expectedRevision)
      throw new IntakeError(409, 'REVISION_CONFLICT', false, {
        currentRevision: revision,
      })
    const pending = await c.query(
      "SELECT id FROM publisher.runtime_commands WHERE context_id=$1 AND action='resume' AND result IS NULL AND finished_at IS NULL",
      [ctx],
    )
    if (pending.rowCount) {
      if (action === 'resume') throw new IntakeError(409, 'RESUME_PENDING')
      await c.query(
        "UPDATE publisher.runtime_commands SET error_code='RUNTIME_CHANGED',finished_at=clock_timestamp() WHERE id=$1",
        [pending.rows[0].id],
      )
    }
    const snapshot = await contextRuntime(store, c)
    let result
    let accountId: string | undefined
    if (action === 'pause') result = await applyFlags(c, ctx, target, true)
    else {
      if (snapshot.halt) throw new IntakeError(409, snapshot.halt)
      // An installation without a sender can independently operate its intake.
      accountId = await primaryAccount(c, ctx)
      if (!accountId) {
        if (target !== 'intake')
          throw new IntakeError(409, 'SENDER_NOT_CONFIGURED')
        result = await applyFlags(c, ctx, target, false)
      }
    }
    const {
      rows: [r],
    } = await c.query(
      `INSERT INTO publisher.runtime_commands(context_id,actor_id,action,target,command_key,request_id,reason,expected_revision,result,account_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(actor_id,action,command_key) DO NOTHING RETURNING *`,
      [
        ctx,
        actor,
        action,
        target,
        key,
        requestId,
        reason,
        expectedRevision,
        result ?? null,
        accountId ?? null,
      ],
    )
    if (!r) throw new IntakeError(409, 'IDEMPOTENCY_KEY_REUSED')
    return receipt(appId, r)
  })
}
export async function confirmRuntimeCommands(store: AdmissionStore) {
  await store.pool.query(
    'UPDATE publisher.runtime_commands SET finished_at=clock_timestamp() WHERE context_id=$1 AND result IS NOT NULL AND finished_at IS NULL',
    [store.contextId],
  )
}
export async function finishResume(
  store: DispatchStore,
  lease: SenderLease,
  id: string,
  error?: string,
  pendingNonce?: bigint,
) {
  const ctx = store.contextId
  return inTransaction(store.db, async (c) => {
    const rev = await lockContext(c, ctx)
    const account = await guardedAccount(c, lease)
    const {
      rows: [op],
    } = await c.query(
      "SELECT * FROM publisher.runtime_commands WHERE context_id=$1 AND id=$2 AND action='resume' AND result IS NULL AND finished_at IS NULL FOR UPDATE",
      [ctx, id],
    )
    if (!op) return
    if (op.account_id !== lease.accountId) return
    try {
      if ((await primaryAccount(c, ctx)) !== lease.accountId)
        error = 'SENDER_CONFIGURATION_MISMATCH'
    } catch (e) {
      if (!(e instanceof IntakeError)) throw e
      error = e.code
    }
    const current = await runtimeSnapshot(c, ctx)
    if (
      current.chainId !== String(store.manifest.domain.chainId) ||
      current.registry !== store.manifest.domain.verifyingContract ||
      current.appId !== store.manifest.appId
    )
      error = 'DEPLOYMENT_MISMATCH'
    const failure =
      rev !== op.expected_revision
        ? 'RUNTIME_CHANGED'
        : (current.halt ??
          error ??
          (pendingNonce === undefined ||
          pendingNonce > BigInt(account.next_nonce)
            ? 'NONCE_RECONCILIATION_REQUIRED'
            : undefined))
    const result = failure ? null : await applyFlags(c, ctx, op.target, false)
    await c.query(
      'UPDATE publisher.runtime_commands SET result=$2,error_code=$3,finished_at=clock_timestamp() WHERE id=$1',
      [
        id,
        result,
        failure
          ? (runtimeFailure.safeParse(failure).data ?? 'RESUME_CHECK_FAILED')
          : null,
      ],
    )
  })
}
