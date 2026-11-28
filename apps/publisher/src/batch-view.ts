import { keccak256 } from 'viem'
import { decodeCanonicalBatch, verifyRecord } from '@blobbus/protocol'
import {
  publisherBatch,
  publisherBatchMembers,
} from '@blobbus/config/policy-view'
import { dbHex } from '@blobbus/db/transaction'
import { IntakeError, type AdmissionStore } from './admission.js'

export async function readBatch(store: AdmissionStore, id: string) {
  const {
    rows: [batch],
  } = await store.pool.query(
    `SELECT b.batch_hash,b.batch_bytes,b.created_at,b.policy_version,b.transport,b.byte_length,b.message_count,
    (SELECT jsonb_agg(jsonb_build_object('recordIndex',m.record_index,'eventId','0x'||encode(m.event_id,'hex'),
      'laneId','0x'||encode(l.lane_id,'hex'),'sequence',e.sequence::text,'serviceClass',e.service_class,
      'attributionBytes',m.attribution_bytes,'marginalBytes',m.marginal_bytes,'selectionClass',m.selection_class) ORDER BY m.record_index)
      FROM publisher.batch_members m JOIN publisher.event_contents e ON e.context_id=m.context_id AND e.event_id=m.event_id
      JOIN publisher.lanes l ON l.id=e.lane_pk AND l.context_id=e.context_id WHERE m.context_id=b.context_id AND m.batch_id=b.id) AS members
    FROM publisher.batches b WHERE b.context_id=$1 AND b.id=$2`,
    [store.contextId, id],
  )
  if (!batch) throw new IntakeError(404, 'BATCH_NOT_FOUND')
  const members = publisherBatchMembers.parse(batch.members)
  const base = {
    appId: store.manifest.appId,
    batchId: id,
    batchHash: dbHex(batch.batch_hash),
    transport: batch.transport,
    byteLength: batch.byte_length,
    messageCount: batch.message_count,
    policyVersion: batch.policy_version,
    createdAt: batch.created_at.toISOString(),
    verificationSource: 'PUBLISHER_RETAINED_BATCH',
    members,
  }
  if (keccak256(batch.batch_bytes) !== base.batchHash)
    return publisherBatch.parse({
      ...base,
      availability: 'CORRUPT',
      verificationPending: true,
    })
  const context = {
    chainId: store.manifest.domain.chainId,
    registry: store.manifest.domain.verifyingContract,
    appId: store.manifest.appId,
  }
  let records
  try {
    records = decodeCanonicalBatch(batch.batch_bytes, {
      ...context,
      messageCount: base.messageCount,
      byteLength: base.byteLength,
    }).records
  } catch {
    return publisherBatch.parse({
      ...base,
      availability: 'AVAILABLE',
      verificationPending: false,
      batchStatus: 'STRUCTURE_INVALID',
    })
  }
  const checked = []
  for (const [index, raw] of records.entries()) {
    const result = await verifyRecord(context, raw, store.manifest.policy)
    const identity = result.valid ? result.event : result
    const member = members[index]
    if (
      !member ||
      member.eventId !== identity.eventId ||
      member.laneId !== identity.laneId ||
      member.sequence !== String(raw.sequence) ||
      member.serviceClass !== raw.serviceClass
    )
      throw new IntakeError(503, 'BATCH_INDEX_INCONSISTENT')
    checked.push({
      ...member,
      recordResult: result.valid ? 'VALID' : result.reason,
    })
  }
  return publisherBatch.parse({
    ...base,
    availability: 'AVAILABLE',
    verificationPending: false,
    batchStatus: checked.every((m) => m.recordResult === 'VALID')
      ? 'VALID'
      : 'PARTIALLY_VALID',
    members: checked,
  })
}
