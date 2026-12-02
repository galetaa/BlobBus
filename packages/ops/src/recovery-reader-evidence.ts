import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { z } from 'zod'
import { parseExactJson, type ApplicationManifest } from '@blobbus/config'
import { address, bytes32, deriveLaneId, hashCheckpoint, matchesProducer, signature65 } from '@blobbus/protocol'
import { decimal, hash } from './operations-common.ts'
import { sha256 } from './operations-target.ts'
import { Failure } from './failure.ts'
import type { verifyRecoveredConsumer } from './recovery-consumer.ts'

const uint64 = decimal.refine(value => BigInt(value) <= 18446744073709551615n)
const addr = z.string().regex(/^0x[0-9a-f]{40}$/)
const identity = z.object({ contextId: z.uuid() })
const contextSchema = identity.extend({ type: z.literal('CONTEXT'), chainId: decimal, registry: addr, appId: hash,
  manifestSha256: sha256, scanRevision: decimal, lastBlock: uint64.nullable(), lastHash: hash.nullable(),
  finalizedBlock: uint64.nullable(), finalizedHash: hash.nullable(), haltedReason: z.string().nullable() })
const statementSchema = z.strictObject({ protocolVersion: z.literal(1), chainId: decimal, registry: addr, appId: hash,
  producer: addr, producerEpoch: uint64, streamId: hash, lastSequence: uint64, lastEventId: hash, issuedAtMs: uint64 })
export const checkpointSchema = identity.extend({ type: z.literal('CHECKPOINT'), checkpointId: hash, laneId: hash, statement: statementSchema,
  authorized: z.boolean(), signature: z.string().regex(/^0x[0-9a-f]{130}$/).nullable(), signatureVerified: z.boolean(),
  evidenceState: z.string(), projectionDirty: z.boolean(), verifiedThroughSequence: uint64,
  canonical: z.boolean(), finalized: z.boolean(), haltedReason: z.string().nullable(),
  occurrence: z.object({ blockNumber: uint64, blockHash: hash, transactionHash: hash, canonical: z.boolean(), finalized: z.boolean() }).nullable() })
const cursorSchema = identity.extend({ type: z.literal('CURSOR'), subscriptionId: z.uuid(), laneId: hash, lastAckedSequence: uint64, lastAckedEventId: hash, revision: decimal })
const ackSchema = identity.extend({ type: z.literal('ACK'), subscriptionId: z.uuid(), deliveryId: z.uuid(), eventId: hash, sequence: uint64, laneId: hash, localCommitId: z.string().min(1).max(128) })
export type RestoredCheckpoint = z.infer<typeof checkpointSchema>
export const checkpointSet = z.strictObject({ format: z.literal('blobbus-recovery-checkpoint-set-v1'), applicationSha256: sha256,
  checkpoints: z.array(z.strictObject({ laneId: hash, checkpointId: hash })).min(1).max(1000),
  subscriptions: z.array(z.uuid()).max(1000) }).superRefine((value, context) => {
  if (new Set(value.checkpoints.map(row => row.checkpointId)).size !== value.checkpoints.length ||
      new Set(value.subscriptions).size !== value.subscriptions.length)
    context.addIssue({ code: 'custom', message: 'Duplicate recovery scope' })
})
type Consumer = Awaited<ReturnType<typeof verifyRecoveredConsumer>>

async function lines(path: string, emit: (value: unknown) => Promise<void>) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat({ bigint: true })
    if (!info.isFile() || info.uid !== BigInt(process.getuid!()) || (info.mode & 0o077n) !== 0n) throw new Failure(6, 'RESTORE_EVIDENCE_UNSAFE')
    const digest = createHash('sha256')
    let pending = Buffer.alloc(0), records = 0, ended = false
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      pending = Buffer.concat([pending, Buffer.from(chunk)])
      let end: number
      while ((end = pending.indexOf(10)) !== -1) {
        if (ended || end > 65536) throw new Failure(6, 'RESTORE_EVIDENCE_INVALID')
        const bytes = pending.subarray(0, end + 1), parsed = parseExactJson(bytes, 65537)
        pending = pending.subarray(end + 1)
        const type = z.object({ type: z.string() }).parse(parsed).type
        if (type === 'END') {
          const footer = z.strictObject({ type: z.literal('END'), records: z.number().int().positive(), sha256 }).parse(parsed)
          if (footer.records !== records || footer.sha256 !== digest.digest('hex')) throw new Failure(6, 'RESTORE_EVIDENCE_INTEGRITY_FAILED')
          ended = true
        } else { digest.update(bytes); records++; await emit(parsed) }
      }
      if (pending.length > 65536) throw new Failure(6, 'RESTORE_EVIDENCE_INVALID')
    }
    if (!ended || pending.length) throw new Failure(6, 'RESTORE_EVIDENCE_INCOMPLETE')
    const after = await file.stat({ bigint: true })
    if (info.size !== after.size || info.mtimeNs !== after.mtimeNs || info.ctimeNs !== after.ctimeNs) throw new Failure(6, 'RESTORE_TARGET_CHANGED')
  } finally { await file.close() }
}

export async function verifyReaderEvidence(path: string, logicalSha256: string, manifest: ApplicationManifest,
  scope: z.infer<typeof checkpointSet>, consumer: Consumer) {
  const contexts = new Map<string, z.infer<typeof contextSchema>>()
  const checkpoints = new Map<string, RestoredCheckpoint>()
  const requested = new Map(scope.checkpoints.map(row => [row.checkpointId, row.laneId]))
  const subscriptions = new Map<string, string>(), cursors = new Map<string, z.infer<typeof cursorSchema>>()
  const ackCounts = new Map<string, bigint>(), lastAcks = new Map<string, z.infer<typeof ackSchema>>()
  const selected = new Set(scope.subscriptions)
  let header = false, matchedAcks = 0
  await lines(path, async value => {
    const type = z.object({ type: z.string() }).parse(value).type
    if (!header) {
      const first = z.strictObject({ type: z.literal('HEADER'), format: z.literal('blobbus-restored-reader-evidence-v1'), logicalSha256: sha256,
        observedAt: z.iso.datetime(), canonicality: z.literal('RESTORED_READER_OBSERVATIONS') }).parse(value)
      if (first.logicalSha256 !== logicalSha256) throw new Failure(6, 'RESTORE_EVIDENCE_BINDING_MISMATCH')
      header = true; return
    }
    if (type === 'CONTEXT') {
      const row = contextSchema.parse(value)
      if (contexts.has(row.contextId) || contexts.size >= 1000 || row.appId !== manifest.appId || row.chainId !== String(manifest.domain.chainId) ||
          row.registry !== manifest.domain.verifyingContract || row.manifestSha256 !== manifest.digest)
        throw new Failure(6, 'RESTORE_EVIDENCE_SCOPE_MISMATCH')
      contexts.set(row.contextId, row); return
    }
    const { contextId } = identity.parse(value)
    if (!contexts.has(contextId)) throw new Failure(6, 'RESTORE_EVIDENCE_SCOPE_MISMATCH')
    if (type === 'CHECKPOINT') {
      const cp = checkpointSchema.parse(value)
      if (!requested.has(cp.checkpointId)) return
      const statement = cp.statement
      const fields = { appId: bytes32(statement.appId), producer: address(statement.producer), producerEpoch: BigInt(statement.producerEpoch),
        streamId: bytes32(statement.streamId), lastSequence: BigInt(statement.lastSequence), lastEventId: bytes32(statement.lastEventId), issuedAtMs: BigInt(statement.issuedAtMs) }
      if (checkpoints.has(cp.checkpointId) || requested.get(cp.checkpointId) !== cp.laneId || statement.appId !== manifest.appId ||
          statement.chainId !== String(manifest.domain.chainId) || statement.registry !== manifest.domain.verifyingContract ||
          ((statement.lastSequence === '0') !== (statement.lastEventId === '0x' + '00'.repeat(32))) ||
          !manifest.authorizesLane(statement.producer, statement.producerEpoch, statement.streamId) ||
          deriveLaneId(manifest.domain, fields) !== cp.laneId || hashCheckpoint(manifest.domain, fields) !== cp.checkpointId ||
          !cp.signature || !(await matchesProducer(bytes32(cp.checkpointId), signature65(cp.signature), fields.producer)))
        throw new Failure(6, 'RECOVERY_CHECKPOINT_INVALID')
      if (!cp.authorized || !cp.signatureVerified || cp.evidenceState !== 'SATISFIED' || cp.projectionDirty || cp.haltedReason !== null ||
          !cp.canonical || !cp.finalized || cp.verifiedThroughSequence !== statement.lastSequence || !cp.occurrence?.canonical || !cp.occurrence.finalized)
        throw new Failure(5, 'RECOVERY_CHECKPOINT_UNRESOLVED')
      checkpoints.set(cp.checkpointId, cp); return
    }
    if (type === 'SUBSCRIPTION') {
      const row = identity.extend({ type: z.literal('SUBSCRIPTION'), subscriptionId: z.uuid() }).parse(value)
      if (subscriptions.has(row.subscriptionId)) throw new Failure(6, 'RESTORE_EVIDENCE_INVALID')
      subscriptions.set(row.subscriptionId, row.contextId); return
    }
    if (type === 'CURSOR') {
      const row = cursorSchema.parse(value)
      if (subscriptions.get(row.subscriptionId) !== row.contextId) throw new Failure(6, 'RESTORE_EVIDENCE_SCOPE_MISMATCH')
      if (!selected.has(row.subscriptionId)) return
      const key = row.subscriptionId + '/' + row.laneId
      if (cursors.has(key) || cursors.size >= 1000000) throw new Failure(6, 'RESTORE_EVIDENCE_INVALID')
      cursors.set(key, row); return
    }
    if (type === 'ACK') {
      const row = ackSchema.parse(value)
      if (subscriptions.get(row.subscriptionId) !== row.contextId) throw new Failure(6, 'RESTORE_EVIDENCE_SCOPE_MISMATCH')
      if (!selected.has(row.subscriptionId)) return
      const key = row.subscriptionId + '/' + row.laneId, cursor = cursors.get(key)
      const local = consumer.db.prepare('SELECT event_id,lane_id,sequence,local_commit_id FROM inbox WHERE subscription_id=? AND event_id=?')
        .get(row.subscriptionId, Buffer.from(row.eventId.slice(2), 'hex'))
      if (!cursor || !local || local.lane_id !== row.laneId || local.sequence !== row.sequence || local.local_commit_id !== row.localCommitId ||
          BigInt(row.sequence) !== (ackCounts.get(key) ?? 0n) + 1n || BigInt(row.sequence) > BigInt(cursor.lastAckedSequence))
        throw new Failure(6, 'READER_ACK_INBOX_MISMATCH')
      ackCounts.set(key, BigInt(row.sequence)); lastAcks.set(key, row); matchedAcks++; return
    }
    throw new Failure(6, 'RESTORE_EVIDENCE_INVALID')
  })
  if (checkpoints.size !== requested.size) throw new Failure(5, 'RECOVERY_CHECKPOINT_MISSING')
  if (scope.subscriptions.some(id => !subscriptions.has(id))) throw new Failure(6, 'RECOVERY_SUBSCRIPTION_MISSING')
  const redelivery: { subscriptionId: string; laneId: string; fromSequence: string; throughSequence: string }[] = []
  for (const [key, cursor] of cursors) {
    const local = consumer.heads.get(key), count = ackCounts.get(key) ?? 0n, last = lastAcks.get(key)
    if (count !== BigInt(cursor.lastAckedSequence) || (count === 0n && cursor.lastAckedEventId !== '0x' + '00'.repeat(32)) ||
        (count > 0n && cursor.lastAckedEventId !== last?.eventId) ||
        count > (local?.sequence ?? 0n) || (local?.sequence === count && local.eventId !== cursor.lastAckedEventId))
      throw new Failure(6, 'READER_ACK_INBOX_MISMATCH')
  }
  for (const [key, local] of consumer.heads) {
    if (![...checkpoints.values()].some(cp => cp.laneId === local.laneId && BigInt(cp.statement.lastSequence) >= local.sequence))
      throw new Failure(5, 'RECOVERY_CHECKPOINT_COVERAGE_GAP')
    const cursor = cursors.get(key), reader = BigInt(cursor?.lastAckedSequence ?? '0')
    if (local.sequence > reader) redelivery.push({ subscriptionId: key.slice(0,36), laneId: local.laneId,
      fromSequence: String(reader + 1n), throughSequence: String(local.sequence) })
  }
  return { contexts: [...contexts.values()], checkpoints: [...checkpoints.values()], consumer: consumer.result,
    acknowledgements: { matchedReceipts: String(matchedAcks), readerCursors: String(cursors.size), redelivery,
      cursorRewrites: 0, externalSubscriptionsOutsideLocalScope: subscriptions.size - selected.size } }
}
