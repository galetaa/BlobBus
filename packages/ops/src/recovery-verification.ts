import { join } from 'node:path'
import { z } from 'zod'
import { readApplication } from '@blobbus/config/files'
import { checkpointTopic, type CallRpc } from '@blobbus/chain'
import { Failure } from './failure.ts'
import { hash } from './operations-common.ts'
import { operationSources, type LocalOperationsContext } from './operations-local.ts'
import { privateDocument } from './operations-plans.ts'
import { readRestoreReceipt, type RestoreReceipt } from './operations-target.ts'
import { verifyRecoveredConsumer } from './recovery-consumer.ts'
import { verifyRecoveredProducer } from './recovery-producer.ts'
import { checkpointSet, verifyReaderEvidence, type RestoredCheckpoint } from './recovery-reader-evidence.ts'

const quantity = z.string().regex(/^0x(?:0|[1-9a-f][0-9a-f]{0,63})$/).transform(value => BigInt(value).toString())
const block = z.object({ number: quantity, hash, transactions: z.array(hash) })
const log = z.object({ address: z.string().transform(value => value.toLowerCase()), topics: z.array(hash),
  data: z.string().regex(/^0x[0-9a-f]*$/), blockHash: hash, blockNumber: quantity, transactionHash: hash, removed: z.literal(false).optional() })
const receipt = z.object({ status: z.literal('0x1'), transactionHash: hash, blockHash: hash, blockNumber: quantity, logs: z.array(z.unknown()).max(10000) })
const hex = (value: string) => '0x' + BigInt(value).toString(16)
const word = (value: string) => BigInt(value).toString(16).padStart(64, '0')
type Evidence = Awaited<ReturnType<typeof verifyReaderEvidence>>
interface RecoverySource { sourceId: string; rpc: CallRpc; beacon(path: string): Promise<unknown> }

function matchesCheckpointLog(raw: unknown, cp: RestoredCheckpoint) {
  const result = log.safeParse(raw)
  if (!result.success || !cp.occurrence) return false
  const value = result.data, statement = cp.statement, occurrence = cp.occurrence
  const indexed = [checkpointTopic, cp.checkpointId, statement.appId, '0x' + '0'.repeat(24) + statement.producer.slice(2)]
  const data = statement.streamId.slice(2) + word(statement.producerEpoch) + word(statement.lastSequence) +
    statement.lastEventId.slice(2) + word(statement.issuedAtMs)
  return value.address === statement.registry && value.blockHash === occurrence.blockHash && value.blockNumber === occurrence.blockNumber &&
    value.transactionHash === occurrence.transactionHash && value.topics.length === 4 && indexed.every((topic, index) => topic === value.topics[index]) &&
    value.data.length === 386 && value.data.slice(2,322) === data && /^0{24}[0-9a-f]{40}$/.test(value.data.slice(322))
}

/** Qualified source is supplied by operationSources; the CLI exposes no unchecked-RPC override. */
export async function verifyRecoveryCanonicality(source: RecoverySource, evidence: Evidence) {
  const cl = z.object({ version: z.literal('electra'), execution_optimistic: z.literal(false), finalized: z.literal(true),
    data: z.object({ message: z.object({ body: z.object({ execution_payload: z.object({ block_number: z.string().regex(/^(0|[1-9][0-9]*)$/), block_hash: hash }) }) }) }) })
    .parse(await source.beacon('/eth/v2/beacon/blocks/finalized')).data.message.body.execution_payload
  const cache = new Map<string, z.infer<typeof block>>()
  async function canonical(number: string) {
    const prior = cache.get(number)
    if (prior) return prior
    const observed = block.parse(await source.rpc('eth_getBlockByNumber', [hex(number), false]))
    if (observed.number !== number) throw new Failure(6, 'RPC_CONTRADICTION')
    cache.set(number, observed)
    return observed
  }
  const finalized = await canonical(cl.block_number)
  if (finalized.hash !== cl.block_hash) throw new Failure(6, 'FINALITY_SOURCE_MISMATCH')
  const elFinalized = block.parse(await source.rpc('eth_getBlockByNumber', ['finalized', false]))
  if (BigInt(elFinalized.number) < BigInt(finalized.number)) throw new Failure(6, 'FINALITY_SOURCE_MISMATCH')
  for (const context of evidence.contexts) {
    if (context.haltedReason !== null || context.finalizedBlock === null || context.finalizedHash === null || context.lastBlock === null ||
        BigInt(context.finalizedBlock) > BigInt(context.lastBlock) || BigInt(context.finalizedBlock) > BigInt(finalized.number))
      throw new Failure(5, 'RESTORED_READER_HALTED_OR_UNFINALIZED')
    if ((await canonical(context.finalizedBlock)).hash !== context.finalizedHash) throw new Failure(6, 'FINALIZED_HISTORY_CONFLICT')
  }
  const observations = []
  for (const cp of evidence.checkpoints) {
    const occurrence = cp.occurrence
    if (!occurrence || BigInt(occurrence.blockNumber) > BigInt(finalized.number)) throw new Failure(5, 'RECOVERY_CHECKPOINT_UNFINALIZED')
    const containing = await canonical(occurrence.blockNumber)
    if (containing.hash !== occurrence.blockHash || !containing.transactions.includes(occurrence.transactionHash)) throw new Failure(6, 'FINALIZED_HISTORY_CONFLICT')
    const transaction = receipt.parse(await source.rpc('eth_getTransactionReceipt', [occurrence.transactionHash]))
    if (transaction.transactionHash !== occurrence.transactionHash || transaction.blockNumber !== occurrence.blockNumber ||
        transaction.blockHash !== occurrence.blockHash || !transaction.logs.some(value => matchesCheckpointLog(value, cp)))
      throw new Failure(6, 'RECOVERY_CHECKPOINT_RECEIPT_MISMATCH')
    observations.push({ checkpointId: cp.checkpointId, laneId: cp.laneId, producer: cp.statement.producer,
      producerEpoch: cp.statement.producerEpoch, throughSequence: cp.statement.lastSequence, lastEventId: cp.statement.lastEventId,
      blockNumber: occurrence.blockNumber, blockHash: occurrence.blockHash, transactionHash: occurrence.transactionHash })
  }
  const stable = block.parse(await source.rpc('eth_getBlockByNumber', [hex(finalized.number), false]))
  if (stable.hash !== finalized.hash) throw new Failure(6, 'FINALIZED_HISTORY_CONFLICT')
  return { sourceId: source.sourceId, observedAt: new Date().toISOString(), finalized: { blockNumber: finalized.number, blockHash: finalized.hash }, checkpoints: observations }
}

export async function verifyRecoveredTarget(context: LocalOperationsContext, receipt: RestoreReceipt, checkpointFile: string) {
  const scope = checkpointSet.parse(await privateDocument(checkpointFile))
  if (scope.applicationSha256 !== receipt.applicationSha256) throw new Failure(6, 'RECOVERY_CHECKPOINT_SET_MISMATCH')
  const manifest = readApplication(join(receipt.target, 'configuration', 'application.json'), receipt.applicationSha256, join(receipt.target, 'configuration', 'schemas'))
  if (manifest.appId !== context.appId || manifest.domain.chainId !== context.manifest.domain.chainId ||
      manifest.domain.verifyingContract !== context.manifest.domain.verifyingContract) throw new Failure(6, 'BACKUP_SCOPE_MISMATCH')
  const consumer = await verifyRecoveredConsumer(join(receipt.target, 'sqlite', 'consumer.sqlite'), manifest, scope.subscriptions)
  try {
    const producer = await verifyRecoveredProducer(join(receipt.target, 'sqlite', 'producer.sqlite'), manifest)
    const evidence = await verifyReaderEvidence(join(receipt.target, 'postgres', 'reader-evidence.jsonl'), receipt.logicalSha256, manifest, scope, consumer)
    const { source } = await operationSources(context)
    const chain = await verifyRecoveryCanonicality(source, evidence)
    await readRestoreReceipt(context, receipt.target)
    if (consumer.result.unsettledEffects || producer.unverifiedDirectFamilies !== '0') process.exitCode = 5
    return { state: producer.unverifiedDirectFamilies !== '0' ? 'BLOCKED_PRODUCER_NONCE_RECONCILIATION' : consumer.result.unsettledEffects ? 'BLOCKED_EXTERNAL_EFFECT_RECONCILIATION' : 'VERIFIED',
      scope: 'REQUESTED_PRODUCER_PREFIXES_AND_LOCAL_STORES', appId: context.appId, operationId: receipt.operationId,
      sourceSha256: receipt.sourceSha256, applicationSha256: receipt.applicationSha256, targetInventorySha256: receipt.inventory.sha256,
      chain, producer, consumer: evidence.consumer, acknowledgements: evidence.acknowledgements,
      globalProducerCompletenessClaimed: false, liveActivationAllowed: false }
  } finally { await consumer.close() }
}
