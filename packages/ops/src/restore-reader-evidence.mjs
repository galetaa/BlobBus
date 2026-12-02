// Run only inside the freshly restored, isolated cluster. This records observed
// evidence without changing projections, cursors, signed bytes or backup contents.
import { createHash } from 'node:crypto'
import { open } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import process from 'node:process'
import pg from 'pg'
import { address, bytes32, domain, hashCheckpoint, matchesProducer, signature65 } from '@blobbus/protocol'

const output = process.env.BB_RESTORE_EVIDENCE_FILE
const logicalSha256 = process.env.BB_RESTORE_LOGICAL_SHA256
if (!output || dirname(resolve(output)) !== resolve(process.env.HOME ?? '') || !/^[0-9a-f]{64}$/.test(logicalSha256 ?? ''))
  throw new Error('INVALID_RESTORE_EVIDENCE_CONFIGURATION')
const db = new pg.Pool({ max: 1 }), file = await open(output, 'wx', 0o600)
const digest = createHash('sha256')
let records = 0
const hex = value => value === null || value === undefined ? null : '0x' + value.toString('hex')
async function record(value) {
  const bytes = JSON.stringify(value) + '\n'
  digest.update(bytes); records++
  await file.writeFile(bytes)
}
async function rows(name, query, emit) {
  await db.query('DECLARE ' + name + ' NO SCROLL CURSOR FOR ' + query)
  for (;;) {
    const result = await db.query('FETCH FORWARD 256 FROM ' + name)
    if (!result.rows.length) break
    for (const row of result.rows) await emit(row)
  }
  await db.query('CLOSE ' + name)
}
try {
  await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  await record({ type: 'HEADER', format: 'blobbus-restored-reader-evidence-v1', logicalSha256,
    observedAt: new Date().toISOString(), canonicality: 'RESTORED_READER_OBSERVATIONS' })
  await rows('contexts', `SELECT x.id,x.chain_id,x.registry,x.app_id,s.* FROM reader.contexts x
    JOIN reader.scan_cursors s ON s.context_id=x.id ORDER BY x.id`, row => record({
    type: 'CONTEXT', contextId: row.id, chainId: row.chain_id, registry: hex(row.registry), appId: hex(row.app_id),
    manifestSha256: row.manifest_digest.toString('hex'), scanRevision: row.revision,
    lastBlock: row.last_number, lastHash: hex(row.last_hash), finalizedBlock: row.finalized_number,
    finalizedHash: hex(row.finalized_hash), haltedReason: row.halted_reason,
  }))
  await rows('checkpoints', `SELECT cp.*,x.chain_id,x.registry,x.app_id,l.lane_id,l.producer,l.producer_epoch,l.stream_id,
      signed.signature,signed.tx_hash,signed.block_hash,signed.number AS occurrence_number,
      signed.canonical AS occurrence_canonical,signed.finalized AS occurrence_finalized
    FROM reader.checkpoint_status cp JOIN reader.lanes l ON l.id=cp.lane_pk JOIN reader.contexts x ON x.id=cp.context_id
    LEFT JOIN LATERAL (SELECT o.signature,p.tx_hash,p.block_hash,b.number,b.canonical,b.finalized
      FROM reader.checkpoint_occurrences o JOIN reader.publications p ON p.id=o.publication_id
      JOIN reader.chain_blocks b ON b.chain_id=p.chain_id AND b.block_hash=p.block_hash
      WHERE o.context_id=cp.context_id AND o.checkpoint_id=cp.checkpoint_id
      ORDER BY b.canonical DESC,b.finalized DESC,b.number,p.log_index,p.id LIMIT 1) signed ON true
    ORDER BY cp.context_id,cp.checkpoint_id`, async row => {
    const checkpointId = hex(row.checkpoint_id)
    const statement = { protocolVersion: 1, chainId: row.chain_id, registry: hex(row.registry), appId: hex(row.app_id),
      producer: hex(row.producer), producerEpoch: row.producer_epoch, streamId: hex(row.stream_id),
      lastSequence: row.last_sequence, lastEventId: hex(row.last_event_id), issuedAtMs: row.issued_at_ms }
    let signatureVerified = false
    try {
      const id = hashCheckpoint(domain(statement.chainId, statement.registry), {
        appId: bytes32(statement.appId), producer: address(statement.producer), producerEpoch: BigInt(statement.producerEpoch),
        streamId: bytes32(statement.streamId), lastSequence: BigInt(statement.lastSequence),
        lastEventId: bytes32(statement.lastEventId), issuedAtMs: BigInt(statement.issuedAtMs),
      })
      signatureVerified = id === checkpointId && await matchesProducer(id, signature65(hex(row.signature)), address(statement.producer))
    } catch { /* Preserve invalid evidence; never turn it into a satisfied bound. */ }
    await record({ type: 'CHECKPOINT', contextId: row.context_id, checkpointId, laneId: hex(row.lane_id), statement,
      authorized: row.authorized, signature: hex(row.signature), signatureVerified, evidenceState: row.evidence_state,
      projectionDirty: row.dirty, verifiedThroughSequence: row.verified_through,
      canonical: row.canonical, finalized: row.finalized, haltedReason: row.halted_reason,
      occurrence: row.signature ? { blockNumber: row.occurrence_number, blockHash: hex(row.block_hash), transactionHash: hex(row.tx_hash),
        canonical: row.occurrence_canonical, finalized: row.occurrence_finalized } : null,
    })
  })
  await rows('subscriptions', `SELECT context_id,id FROM reader.subscriptions ORDER BY context_id,id`, row => record({
    type: 'SUBSCRIPTION', contextId: row.context_id, subscriptionId: row.id,
  }))
  await rows('cursors', `SELECT s.context_id,s.subscription_id,l.lane_id,s.last_acked_sequence,s.last_acked_event_id,s.revision
    FROM reader.subscription_lane_cursors s JOIN reader.lanes l ON l.id=s.lane_pk
    ORDER BY s.context_id,s.subscription_id,l.lane_id`, row => record({ type: 'CURSOR', contextId: row.context_id,
    subscriptionId: row.subscription_id, laneId: hex(row.lane_id), lastAckedSequence: row.last_acked_sequence,
    lastAckedEventId: hex(row.last_acked_event_id), revision: row.revision }))
  await rows('receipts', `SELECT d.context_id,d.subscription_id,d.id,d.event_id,d.sequence,l.lane_id,a.local_commit_id
    FROM reader.ack_receipts a JOIN reader.deliveries d ON d.id=a.delivery_id JOIN reader.lanes l ON l.id=d.lane_pk
    ORDER BY d.context_id,d.subscription_id,l.lane_id,d.sequence`, row => record({ type: 'ACK', contextId: row.context_id,
    subscriptionId: row.subscription_id, deliveryId: row.id, eventId: hex(row.event_id), sequence: row.sequence,
    laneId: hex(row.lane_id), localCommitId: row.local_commit_id }))
  await db.query('COMMIT')
  await file.writeFile(JSON.stringify({ type: 'END', records, sha256: digest.digest('hex') }) + '\n')
  await file.sync()
} finally {
  await db.query('ROLLBACK').catch(() => {})
  await db.end(); await file.close()
}
