import { randomUUID } from 'node:crypto'
import type { Address, Bytes32, Signature65 } from '@blobbus/protocol'
import {
  createElectraSidecar,
  estimateRegistryBatch,
  quoteIsFresh,
  type CallRpc,
  type EstimationPolicy,
} from '@blobbus/chain'
import { DispatchStore } from './dispatch-store.js'
import { discoverQueue, loadQueuePlan } from './queue-plan.js'
import { accountNonces } from './chain-observation.js'
import { broadcast } from './broadcast.js'
import { cancelPrepared, reconcileFamily } from './reconciliation.js'
import type { SenderLease } from './sender-account.js'

export interface WorkerNetwork {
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
  network: WorkerNetwork,
) {
  const { db, contextId: ctx } = store
  const { rpc, fees, payer, sign } = network
  await network.checkDeployment()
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
    if (family.context_id !== ctx) return { state: 'SENDER_BUSY' }
    if (check.state === 'PREPARED' && check.canSend) {
      try {
        await store.sign(lease, family.id, sign)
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
  const ids = await discoverQueue(db, ctx, new Date())
  if (!ids.length) return { state: 'EMPTY' }
  const plan = await loadQueuePlan(db, ctx, store.manifest, ids)
  const sidecar = createElectraSidecar(plan.batch, 'electra')
  const funds = await store.funds(lease.accountId)
  const estimate = await estimateRegistryBatch(
    rpc,
    plan.batch,
    sidecar,
    payer,
    fees,
    funds,
    network.requiredTransport,
  )
  if (!estimate.prices.selected)
    return {
      state: 'BLOCKED',
      calldata: estimate.prices.calldata,
      blob: estimate.prices.blob,
    }
  const nonces = await accountNonces(rpc, payer)
  if (!(await quoteIsFresh(rpc, estimate.head))) return { state: 'STALE_QUOTE' }
  const familyId = await store.prepare(lease, {
    operationId: randomUUID(),
    plan,
    estimate,
    tip: fees.maxPriorityFeePerGas,
    nonces,
  })
  return { state: 'PREPARED', familyId }
}
