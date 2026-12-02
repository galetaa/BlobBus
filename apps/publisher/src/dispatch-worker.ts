import { failObservation } from './attempt-control.js'
import { processReplacement } from './replacement-worker.js'
import { finishResume } from './runtime-control.js'
import { BaseError } from 'viem'
import { reconcileFailure, flushBlockReason } from '@blobbus/config/policy-view'
import { decideWait } from '@blobbus/scheduler'
import { BATCH_OVERHEAD_BYTES, MAX_RECORDS } from '@blobbus/protocol'
import type { ArrivalObserver } from './arrival-observer.js'
import type { DispatchPrediction } from './dispatch-store.js'
import { signedCheckpoint, verifyCheckpoint } from '@blobbus/config/checkpoint'
import { finishFlush, type FlushResult } from './scheduler-flush.js'
import { guardedAccount } from './sender-account.js'
import { dbHex, inTransaction } from '@blobbus/db/transaction'
import { randomUUID } from 'node:crypto'
import type { Address, Bytes32, Signature65 } from '@blobbus/protocol'
import {
  estimateRegistryBatch,
  estimateCheckpoint,
  quoteIsFresh,
  type CallRpc,
  type EstimationPolicy,
} from '@blobbus/chain'
import { DispatchStore } from './dispatch-store.js'
import {
  discoverFifoPlan,
  discoverWeightedPlan,
  loadQueuePlan,
} from './queue-plan.js'
import { accountNonces, minedAccountNonce } from './chain-observation.js'
import { broadcast } from './broadcast.js'
import { cancelPrepared, reconcileFamily } from './reconciliation.js'
import { checkRestoredNonce, type SenderLease } from './sender-account.js'

import type { RecordVerificationPool } from '@blobbus/protocol/node-verifier'
import type { DiscoveryObserver } from './discovery-metrics.js'
import { assertResearchWorker, type ResearchComparator } from './research-comparator.js'

export interface WorkerNetwork {
  onDiscovery?: DiscoveryObserver
  researchComparison?: ResearchComparator
  verificationPool?: RecordVerificationPool
  fairWeights?: Readonly<Record<string, number>>
  adaptive?: { observer: ArrivalObserver; globalCap: number }
  relayCheckpoints?: boolean
  requiredTransport?: 'CALLDATA' | 'BLOB' | undefined
  rpc: CallRpc
  checkDeployment: () => Promise<void>
  sourceId: string
  fees: EstimationPolicy
  payer: Address
  sign: (digest: Bytes32) => Promise<Signature65>
}
// One tick recovers existing work first. Every network action is outside a DB transaction.
export async function dispatchTick(
  store: DispatchStore,
  lease: SenderLease,
  configured: WorkerNetwork,
) {
  await assertResearchWorker(store, lease, configured.researchComparison)
  const {
    rows: [runtime],
  } = await store.db.query(
    `SELECT (SELECT r.id FROM publisher.runtime_commands r WHERE r.context_id=a.context_id AND r.action='resume' AND r.finished_at IS NULL AND r.result IS NULL
       AND r.account_id=$2) AS resume_id,
       (SELECT j.id FROM publisher.attempt_reconciles j WHERE j.context_id=a.context_id AND j.account_id=$2 AND j.finished_at IS NULL ORDER BY j.submitted_at,j.id LIMIT 1) AS reconcile_id,
       (SELECT j.id FROM publisher.attempt_replacements j WHERE j.context_id=a.context_id AND j.account_id=$2 AND j.finished_at IS NULL ORDER BY j.submitted_at,j.id LIMIT 1) AS replacement_id,
       l.active_fee,l.active_tip,l.active_blob_fee,l.active_gas_cap,a.dispatch_paused,f.id AS flush_id,a.runtime_revision=f.expected_revision+1 AS current
     FROM publisher.admission_counters a LEFT JOIN publisher.scheduler_flushes f ON f.context_id=a.context_id AND f.result IS NULL
     LEFT JOIN publisher.active_sender_limits l ON l.context_id=a.context_id AND l.account_id=$2
     WHERE a.context_id=$1`,
    [store.contextId, lease.accountId],
  )
  if (!runtime) throw new Error('CONTEXT_MISMATCH')
  const network: WorkerNetwork =
    runtime.active_fee === null
      ? configured
      : {
          ...configured,
          fees: {
            ...configured.fees,
            maxFeePerGas: BigInt(runtime.active_fee),
            maxPriorityFeePerGas: BigInt(runtime.active_tip),
            maxFeePerBlobGas: BigInt(runtime.active_blob_fee),
            maxGasLimit: BigInt(runtime.active_gas_cap),
          },
        }
  if (runtime.resume_id) {
    let failure: string | undefined
    let pendingNonce: bigint | undefined
    try {
      const preflight = await runDecision(store, lease, network, true)
      if (preflight.state !== 'DISPATCH_PAUSED') failure = preflight.state
      else {
        const nonces = await accountNonces(network.rpc, network.payer)
        failure =
          (await checkRestoredNonce(
            store.db,
            lease,
            network.payer,
            nonces.latest,
          )) ?? undefined
        if (nonces.pending < nonces.latest)
          failure ??= 'NONCE_RECONCILIATION_REQUIRED'
        pendingNonce = nonces.pending
      }
    } catch (e) {
      const code = e instanceof Error ? e.message : ''
      if (
        ['LEASE_LOST', 'ATTEMPT_STATE_CHANGED'].includes(code) ||
        (e instanceof Error &&
          'code' in e &&
          typeof e.code === 'string' &&
          /^[0-9A-Z]{5}$/.test(e.code))
      )
        throw e
      failure = [
        'DEPLOYMENT_MISMATCH',
        'SENDER_CONFIGURATION_MISMATCH',
        'FINALIZED_HISTORY_CONFLICT',
        'UNEXPECTED_NONCE_CONSUMED',
        'DOMAIN_MISMATCH',
      ].includes(code)
        ? code
        : 'RESUME_CHECK_FAILED'
    }
    await finishResume(store, lease, runtime.resume_id, failure, pendingNonce)
    return { state: 'RESUME_CHECKED' }
  }
  if (runtime.reconcile_id) {
    const {
      rows: [job],
    } = await store.db.query(
      `SELECT j.family_id,a.address FROM publisher.attempt_reconciles j
      JOIN publisher.signer_accounts a ON a.id=j.account_id WHERE j.id=$1 AND j.finished_at IS NULL`,
      [runtime.reconcile_id],
    )
    if (job) {
      try {
        try {
          await network.checkDeployment()
        } catch (error) {
          if (error instanceof Error && error.message === 'DEPLOYMENT_MISMATCH')
            throw error
          throw new Error('SOURCE_UNAVAILABLE')
        }
        if (dbHex(job.address) !== network.payer.toLowerCase())
          throw new Error('SENDER_CONFIGURATION_MISMATCH')
        await reconcileFamily(
          store.db,
          store.contextId,
          lease,
          job.family_id,
          network.rpc,
          runtime.reconcile_id,
        )
      } catch (e) {
        const failure = reconcileFailure.safeParse(
          e instanceof Error ? e.message : undefined,
        )
        if (!failure.success) throw e
        await inTransaction(store.db, async (c) => {
          await guardedAccount(c, lease)
          await failObservation(
            c,
            store.contextId,
            runtime.reconcile_id,
            failure.data,
          )
        })
      }
    }
    return { state: 'ATTEMPT_CHECKED' }
  }
  if (runtime.replacement_id) return processReplacement(store, lease, network, runtime.replacement_id)
  const id: string | undefined = runtime.flush_id ?? undefined
  if (!id) return runDecision(store, lease, network, runtime.dispatch_paused)
  let result: FlushResult
  try {
    if (!runtime.current)
      result = { state: 'BLOCKED', reason: 'RUNTIME_CHANGED' }
    else {
      const tick = await runDecision(
        store,
        lease,
        network,
        runtime.dispatch_paused,
        id,
      )
      // New families finish the operation inside their reservation transaction.
      if (tick.state === 'PREPARED' && tick.familyId === id) return tick
      if (tick.state === 'EMPTY') result = { state: 'NO_ELIGIBLE_EVENTS' }
      else if (tick.state === 'BLOCKED' && tick.calldata && tick.blob) {
        const calldata = tick.calldata.feasible
          ? undefined
          : tick.calldata.reason
        const blob = tick.blob.feasible ? undefined : tick.blob.reason
        const reason =
          network.requiredTransport === 'CALLDATA'
            ? calldata
            : network.requiredTransport === 'BLOB'
              ? blob
              : calldata === blob
                ? calldata
                : undefined
        result = {
          state: 'BLOCKED',
          reason: reason ?? 'NO_FEASIBLE_TRANSPORT',
          calldata,
          blob,
        }
      } else
        result = {
          state: 'BLOCKED',
          reason:
            tick.familyId && tick.state !== 'UNEXPECTED_NONCE_CONSUMED'
              ? 'SENDER_BUSY'
              : (flushBlockReason.safeParse(tick.state).data ??
                'ACCOUNT_HALTED'),
        }
    }
  } catch (e) {
    // Losing the lease/DB or an ambiguous commit leaves the durable record for
    // recovery. Only defined dispatch refusals become operator-visible reasons.
    const code = flushBlockReason.safeParse(
      e instanceof Error ? e.message : undefined,
    )
    if (code.success) result = { state: 'BLOCKED', reason: code.data }
    else if (
      e instanceof BaseError ||
      (e instanceof Error && ['TimeoutError', 'AbortError'].includes(e.name)) ||
      (e instanceof TypeError && e.message === 'fetch failed')
    ) {
      result = { state: 'BLOCKED', reason: 'SOURCE_UNAVAILABLE' }
    } else throw e
  }
  await inTransaction(store.db, async (c) => {
    await guardedAccount(c, lease)
    await finishFlush(c, store.contextId, id, result)
  })
  return result
}

// Reuse the paused decision path: observe every unresolved nonce family under
// the sender fence, without signing, broadcasting or reserving new work.
export async function reconcileSenderStartup(
  store: DispatchStore,
  lease: SenderLease,
  network: WorkerNetwork,
) {
  const result = await runDecision(store, lease, network, true)
  return result.state === 'DISPATCH_PAUSED'
}

async function runDecision(
  store: DispatchStore,
  lease: SenderLease,
  network: WorkerNetwork,
  paused: boolean,
  flushId?: string,
) {
  const { db, contextId: ctx } = store
  const { rpc, fees, payer, sign } = network
  await network.checkDeployment()
  const minedNonce = await minedAccountNonce(rpc, payer)
  const halt = await checkRestoredNonce(db, lease, payer, minedNonce)
  const { rows: families } = await db.query(
    `SELECT f.id,f.context_id,f.resolution FROM publisher.nonce_families f
    WHERE f.signer_account_id=$1 AND f.resolution IN ('OPEN','MINED_SUCCESS','MINED_REVERT') ORDER BY f.account_nonce`,
    [lease.accountId],
  )
  for (const family of families) {
    const check = await reconcileFamily(
      db,
      family.context_id,
      lease,
      family.id,
      rpc,
    )
    if (check.state === 'UNEXPECTED_NONCE_CONSUMED')
      return { state: check.state, familyId: family.id }
    if (check.state.startsWith('MINED_') || check.state.startsWith('FINAL_'))
      continue
    if (halt || paused) continue
    if (family.context_id !== ctx) return { state: 'SENDER_BUSY' }
    if (check.state === 'PREPARED' && check.canSend) {
      try {
        await store.sign(lease, family.id, sign, network.verificationPool)
      } catch (err) {
        if (err instanceof Error && err.message === 'STALE_PLAN') {
          await cancelPrepared(db, ctx, lease, family.id)
          return { state: 'CANCELLED', familyId: family.id }
        }
        throw err
      }
      return { state: 'SIGNED', familyId: family.id }
    }
    if (
      check.canSend &&
      check.attemptId &&
      (check.state === 'SIGNED' || check.state === 'UNKNOWN')
    ) {
      if (
        check.state === 'UNKNOWN' &&
        (
          await db.query(
            "SELECT 1 FROM publisher.tx_send_observations WHERE attempt_id=$1 AND started_at>clock_timestamp()-interval '15 seconds' LIMIT 1",
            [check.attemptId],
          )
        ).rowCount
      )
        return { state: 'UNKNOWN', familyId: family.id }
      const state = await broadcast(
        db,
        ctx,
        lease,
        check.attemptId,
        network.sourceId,
        (bytes) => rpc('eth_sendRawTransaction', [bytes]),
        check.state,
        check.revision,
      )
      return { state, familyId: family.id }
    }
    return { state: check.state, familyId: family.id }
  }
  if (halt) return { state: halt }
  if (paused) return { state: 'DISPATCH_PAUSED' }
  const now = new Date()
  const research = network.researchComparison
  const comparison = research && research.profile.preset !== 'blobbus_v1'
    ? await research.select(store, lease, now, network.fairWeights ?? {}) : undefined
  const fair = comparison ? comparison.fair : network.fairWeights
    ? await discoverWeightedPlan(db, ctx, now, network.fairWeights, 4096, network.onDiscovery)
    : undefined
  const selection = fair || comparison ? undefined : await discoverFifoPlan(db, ctx, now, 2000, network.onDiscovery)
  const ids = comparison ? comparison.ids : fair
    ? fair.result.service.map((s) => s.eventId)
    : selection!.plan.eventIds
  // A fixed comparator trigger is evaluated before any publication estimate.
  // User flush does not silently change a preregistered comparator policy.
  if (comparison?.wait) return { state: 'WAIT', researchComparison: comparison.evidence }
  if (network.relayCheckpoints) {
    // Pick the oldest eligible event or checkpoint when both queues have work.
    const job = (
      await db.query(
        `SELECT j.id,j.statement,j.checkpoint_id FROM publisher.checkpoint_relay_jobs j
      WHERE j.context_id=$1 AND NOT EXISTS(SELECT 1 FROM publisher.nonce_families f WHERE f.checkpoint_operation_id=j.id AND f.resolution<>'CANCELLED')
      AND NOT EXISTS(SELECT 1 FROM publisher.queue_items q WHERE q.context_id=j.context_id AND q.event_id=ANY($2::bytea[]) AND q.accepted_at<j.accepted_at)
      ORDER BY j.accepted_at,j.id LIMIT 1`,
        [ctx, ids.map((id) => Buffer.from(id.slice(2), 'hex'))],
      )
    ).rows[0]
    if (job) {
      const cp = signedCheckpoint.parse(job.statement)
      if (
        (await verifyCheckpoint(cp, store.manifest)) !==
        dbHex(job.checkpoint_id)
      )
        throw new Error('CHECKPOINT_ID_MISMATCH')
      const estimate = await estimateCheckpoint(rpc, cp, payer, fees)
      const nonces = await accountNonces(rpc, payer)
      if (!(await quoteIsFresh(rpc, estimate.head)))
        return { state: 'STALE_QUOTE' }
      const familyId = await store.prepareCheckpoint(
        lease,
        job.id,
        estimate,
        nonces,
        payer,
        flushId,
      )
      return { state: 'PREPARED', familyId }
    }
  }
  if (!ids.length) {
    if (fair?.result.visitLimitReached || fair?.result.producerPageExhausted) {
      await store.recordFairProgress(lease, fair)
      return { state: 'SCAN_BUDGET_EXHAUSTED' }
    }
    return { state: 'EMPTY' }
  }
  const plan = await loadQueuePlan(
    db,
    ctx,
    store.manifest,
    ids,
    network.verificationPool,
  )
  const funds = await store.funds(lease.accountId)
  const estimate = await estimateRegistryBatch(
    rpc,
    plan.batch,
    undefined,
    payer,
    fees,
    funds,
    comparison ? comparison.requiredTransport : network.requiredTransport,
  )
  if (!estimate.prices.selected)
    return {
      state: 'BLOCKED',
      calldata: estimate.prices.calldata,
      blob: estimate.prices.blob,
    }
  const nonces = await accountNonces(rpc, payer)
  if (!(await quoteIsFresh(rpc, estimate.head))) return { state: 'STALE_QUOTE' }
  let prediction: DispatchPrediction | undefined
  if (network.adaptive && fair && !comparison) {
    const { observer, globalCap } = network.adaptive
    const state = await observer.sample(
      estimate.head,
      estimate.quote.executionPrice,
      estimate.quote.blobBaseFee,
      rpc,
    )
    const input = {
      nowMs: Date.now(),
      guardMs: fair.guardMs,
      globalMinimumDeadlineMs: fair.globalMinimumDeadlineMs,
      marginalBytes: plan.batch.byteLength - BATCH_OVERHEAD_BYTES,
      recordLimitReached:
        ids.length >= MAX_RECORDS || fair.result.capacityDeferred > 0,
      quoteFresh: await quoteIsFresh(rpc, estimate.head),
      flush: flushId !== undefined,
      highWatermark: fair.queueCount * 5 >= globalCap * 4,
      quote: estimate.quote,
      funds: { ...funds, balance: estimate.balance },
      calldata: estimate.calldata,
      blob: estimate.blob,
      requiredTransport: network.requiredTransport,
    }
    const decision = decideWait(state, input)
    prediction = { version: 'ewma-v1', state, input, decision }
    if (decision.action === 'WAIT') {
      if (await store.recordWait(lease, fair, prediction, globalCap))
        return { state: 'WAIT', wakeAtMs: decision.wakeAtMs }
      return { state: 'STALE_PLAN' }
    }
    if (decision.action !== 'PUBLISH') return { state: decision.reason }
  }
  const familyId = await store.prepare(lease, {
    operationId: flushId ?? randomUUID(),
    ...(flushId ? { flushId } : {}),
    ...(prediction ? { prediction } : {}),
    ...(selection ? { selection } : {}),
    ...(fair ? { fair } : {}),
    ...(research ? { research: comparison?.evidence ?? research.evidence(now.getTime(), ids, plan.batch.byteLength, prediction?.decision.reason ?? 'PRODUCTION_BLOB_BUS') } : {}),
    plan,
    estimate,
    tip: fees.maxPriorityFeePerGas,
    nonces,
  })
  return { state: 'PREPARED', familyId }
}
