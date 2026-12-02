import { z } from 'zod'
import { quoteIsFresh } from '@blobbus/chain'
import { bytes32 } from '@blobbus/protocol'
import { replacementRequest, replacementFailure } from '@blobbus/config/publisher-replacement'
import { inTransaction, dbHex } from '@blobbus/db/transaction'
import { guardedAccount, type SenderLease } from './sender-account.js'
import { prepareReplacement } from './replacement.js'
import { reconcileFamily } from './reconciliation.js'
import type { DispatchStore } from './dispatch-store.js'
import type { WorkerNetwork } from './dispatch-worker.js'

const quantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/).transform(BigInt)
export async function processReplacement(store: DispatchStore, lease: SenderLease, network: WorkerNetwork, operationId: string) {
  const { rows: [job] } = await store.db.query(`SELECT j.*,a.address FROM publisher.attempt_replacements j
    JOIN publisher.signer_accounts a ON a.id=j.account_id WHERE j.id=$1 AND j.context_id=$2 AND j.account_id=$3 AND j.finished_at IS NULL`,
    [operationId, store.contextId, lease.accountId])
  if (!job) return { state: 'REPLACEMENT_CHECKED' }
  try {
    const request = replacementRequest.parse(job.request)
    if (Date.parse(request.validUntil) <= Date.now()) throw new Error('PLAN_EXPIRED')
    if (dbHex(job.address) !== network.payer) throw new Error('SENDER_CONFIGURATION_MISMATCH')
    try { await network.checkDeployment() }
    catch (error) { if (error instanceof Error && error.message === 'DEPLOYMENT_MISMATCH') throw error; throw new Error('SOURCE_UNAVAILABLE') }
    const head = { number: BigInt(request.quoteHead.number), hash: bytes32(request.quoteHead.hash) }
    if (!await quoteIsFresh(network.rpc, head)) throw new Error('STALE_QUOTE')
    const reconciled = await reconcileFamily(store.db, store.contextId, lease, job.family_id, network.rpc)
    if (reconciled.state !== 'SUBMITTED' || reconciled.attemptId !== job.source_attempt_id || reconciled.revision !== request.expectedRevision) throw new Error('REPLACEMENT_STALE')
    const fees = { maxFeePerGas: BigInt(request.maxFeePerGas), maxPriorityFeePerGas: BigInt(request.maxPriorityFeePerGas), maxFeePerBlobGas: BigInt(request.maxFeePerBlobGas) }
    if (fees.maxFeePerGas > network.fees.maxFeePerGas || fees.maxPriorityFeePerGas > network.fees.maxPriorityFeePerGas || fees.maxFeePerBlobGas > network.fees.maxFeePerBlobGas) throw new Error('FEE_CAP')
    const balance = quantity.parse(await network.rpc('eth_getBalance', [network.payer, { blockHash: head.hash, requireCanonical: true }]))
    if (!await quoteIsFresh(network.rpc, head)) throw new Error('STALE_QUOTE')
    await prepareReplacement(store.db, store.contextId, lease, job.family_id, { id: job.source_attempt_id, revision: request.expectedRevision }, fees, balance, BigInt(request.maximumTotalWei), operationId)
    return { state: 'REPLACEMENT_PREPARED', operationId }
  } catch (error) {
    let failure = replacementFailure.safeParse(error instanceof Error ? error.message : undefined)
    if (!failure.success && error instanceof z.ZodError) failure = replacementFailure.safeParse('RPC_CONTRADICTION')
    if (!failure.success && error instanceof Error && (['AbortError', 'TimeoutError'].includes(error.name) || error.message === 'fetch failed')) failure = replacementFailure.safeParse('SOURCE_UNAVAILABLE')
    // Lease loss, SQL failure and ambiguous commit remain recoverable. The same
    // durable operation is looked up again; a second generation is not created.
    if (!failure.success) throw error
    await inTransaction(store.db, async client => {
      await guardedAccount(client, lease)
      await client.query('UPDATE publisher.attempt_replacements SET finished_at=clock_timestamp(),error_code=$3 WHERE id=$1 AND context_id=$2 AND finished_at IS NULL', [operationId, store.contextId, failure.data])
    })
    return { state: 'REPLACEMENT_REJECTED', operationId, reason: failure.data }
  }
}
