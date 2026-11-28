import type { Pool } from 'pg'
import {
  bytes32,
  MAX_BATCH_BYTES,
  MAX_RECORDS,
  type Bytes32,
  type VerifiedRecord,
} from '@blobbus/protocol'
import { verifyEnvelope, type ApplicationManifest } from '@blobbus/config'
import { registryBatch } from '@blobbus/chain'
import { dbBytes, dbHex } from './sender-account.js'

export interface Member {
  id: Bytes32
  signatureId: string
  lane: string
  sequence: string
  previous: Bytes32
  revision: string
  marginal: number
}
export async function loadQueuePlan(
  db: Pool,
  ctx: string,
  manifest: ApplicationManifest,
  ids: readonly Bytes32[],
) {
  if (
    !ids.length ||
    ids.length > MAX_RECORDS ||
    new Set(ids).size !== ids.length
  )
    throw new Error('INVALID_SELECTION')
  const { rows } = await db.query(
    `SELECT q.event_id,q.revision,q.admission_size,q.lane_pk,e.sequence,e.previous_event_id,e.schema_id,e.event_type,
      e.created_at_ms,e.service_class,e.payload,l.producer,l.producer_epoch,l.stream_id,s.signature,s.id AS signature_id
    FROM unnest($2::bytea[]) WITH ORDINALITY chosen(id,ord)
    JOIN publisher.queue_items q ON q.event_id=chosen.id AND q.context_id=$1
    JOIN publisher.event_contents e USING(context_id,event_id)
    JOIN publisher.lanes l ON l.id=q.lane_pk
    JOIN publisher.lane_admission_state a ON a.lane_pk=l.id
    JOIN LATERAL (SELECT s.signature,s.id FROM publisher.event_signatures s WHERE s.context_id=q.context_id AND s.event_id=q.event_id
      AND crypto_result='VALID' ORDER BY checked_at,id LIMIT 1) s ON true
    WHERE q.state='QUEUED' AND q.not_before<=clock_timestamp() AND a.blocked_reason IS NULL ORDER BY chosen.ord`,
    [ctx, ids.map(dbBytes)],
  )
  if (rows.length !== ids.length) throw new Error('STALE_PLAN')
  const records: VerifiedRecord[] = []
  const members: Member[] = []
  for (const row of rows) {
    const id = bytes32(dbHex(row.event_id))
    const result = await verifyEnvelope(
      {
        protocolVersion: 1,
        chainId: String(manifest.domain.chainId),
        registry: manifest.domain.verifyingContract,
        appId: manifest.appId,
        producer: dbHex(row.producer),
        producerEpoch: row.producer_epoch,
        streamId: dbHex(row.stream_id),
        sequence: row.sequence,
        previousEventId: dbHex(row.previous_event_id),
        schemaId: dbHex(row.schema_id),
        eventType: Number(row.event_type),
        createdAtMs: row.created_at_ms,
        serviceClass: row.service_class,
        payload: dbHex(row.payload),
        signature: dbHex(row.signature),
        expectedEventId: id,
      },
      manifest,
    )
    if (!result.valid) throw new Error('INVALID_STORED_EVENT')
    records.push(result.event)
    members.push({
      id,
      signatureId: row.signature_id,
      lane: row.lane_pk,
      sequence: row.sequence,
      previous: bytes32(dbHex(row.previous_event_id)),
      revision: row.revision,
      marginal: row.admission_size,
    })
  }
  const batch = registryBatch(records[0]!.context, records)
  if (224 + members.reduce((n, m) => n + m.marginal, 0) !== batch.byteLength)
    throw new Error('ENCODE_SIZE_MISMATCH')
  return { batch, members }
}
export type QueuePlan = Awaited<ReturnType<typeof loadQueuePlan>>

// Discover eligible FIFO heads, promoting the prefix of a lane with a due descendant.
// Only selected events have their payloads loaded. Reservations revalidate every prefix.
export async function discoverQueue(
  db: Pool,
  ctx: string,
  now: Date,
  guardMs = 2000,
) {
  const guard = new Date(now.getTime() + guardMs)
  const { rows: heads } = await db.query(
    `SELECT r.*,d.effective_deadline FROM publisher.lanes l
    JOIN publisher.lane_admission_state a ON a.lane_pk=l.id AND a.blocked_reason IS NULL
    JOIN LATERAL (SELECT event_id,accepted_at,sequence,lane_pk,admission_size,not_before FROM publisher.queue_items
      WHERE lane_pk=l.id AND state='QUEUED' ORDER BY sequence LIMIT 1) r ON true
    JOIN LATERAL (SELECT min(deadline_at) effective_deadline FROM publisher.queue_items WHERE lane_pk=l.id AND state='QUEUED') d ON true
    WHERE l.context_id=$1 AND r.not_before<=$2 AND (r.sequence=1 OR EXISTS(
      SELECT FROM publisher.queue_items p JOIN publisher.nonce_families f ON f.batch_id=p.batch_id
      WHERE p.lane_pk=l.id AND p.sequence=r.sequence-1 AND f.resolution IN ('MINED_SUCCESS','FINAL_SUCCESS')))
    ORDER BY CASE WHEN d.effective_deadline<=$3 THEN d.effective_deadline END NULLS LAST,r.accepted_at,r.event_id LIMIT 256`,
    [ctx, now, guard],
  )
  const selected: Bytes32[] = []
  let bytes = 224
  function priority(a: (typeof heads)[number], b: (typeof heads)[number]) {
    const ad =
      a.effective_deadline <= guard ? Number(a.effective_deadline) : Infinity
    const bd =
      b.effective_deadline <= guard ? Number(b.effective_deadline) : Infinity
    return (
      (ad < bd ? -1 : ad > bd ? 1 : 0) ||
      Number(a.accepted_at) - Number(b.accepted_at) ||
      Buffer.compare(a.event_id, b.event_id)
    )
  }
  while (heads.length && selected.length < MAX_RECORDS) {
    heads.sort(priority)
    const r = heads.shift()!
    if (bytes + r.admission_size > MAX_BATCH_BYTES) continue
    selected.push(bytes32(dbHex(r.event_id)))
    bytes += r.admission_size
    const {
      rows: [next],
    } = await db.query(
      `SELECT q.lane_pk,q.event_id,q.sequence,q.accepted_at,q.admission_size,
      (SELECT min(deadline_at) FROM publisher.queue_items d WHERE d.lane_pk=q.lane_pk AND d.sequence>=q.sequence AND d.state='QUEUED') effective_deadline
      FROM publisher.queue_items q WHERE q.lane_pk=$1 AND q.sequence=$2::numeric+1 AND q.state='QUEUED' AND q.not_before<=$3`,
      [r.lane_pk, r.sequence, now],
    )
    if (next) heads.push(next)
  }
  return selected
}
