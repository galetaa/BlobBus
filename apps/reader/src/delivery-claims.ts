import { randomBytes } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { inTransaction, dbHex } from '@blobbus/db/transaction'
import { z } from 'zod'
import { expireLeases, tokenHash } from './delivery-outcomes.js'

export const pollSchema = z.strictObject({
  consumerId: z.uuid(),
  limit: z.number().int().min(1).max(500).default(100),
  waitMs: z.number().int().min(0).max(25000).default(0),
})

// Materialize new lanes lazily. A concurrent poll may seed the same lane before this transaction.
async function seedLanes(c: PoolClient, sub: string, limit: number) {
  await c.query(
    `INSERT INTO reader.subscription_lane_cursors(subscription_id,context_id,lane_pk)
    SELECT s.id,s.context_id,l.id FROM reader.subscriptions s JOIN reader.lanes l ON s.context_id=l.context_id
    JOIN reader.lane_projections p ON p.lane_pk=l.id
    WHERE s.id=$1 AND p.finalized_sequence>0 AND (s.stream_ids IS NULL OR l.stream_id=ANY(s.stream_ids))
      AND (s.producers IS NULL OR l.producer=ANY(s.producers)) AND (s.producer_epochs IS NULL OR l.producer_epoch=ANY(s.producer_epochs))
      AND NOT EXISTS(SELECT 1 FROM reader.subscription_lane_cursors u WHERE u.subscription_id=s.id AND u.lane_pk=l.id)
    ORDER BY l.id LIMIT $2 ON CONFLICT DO NOTHING`,
    [sub, limit],
  )
}

export async function claimHeads(
  db: Pool,
  ctx: string,
  sub: string,
  consumer: string,
  limit: number,
) {
  z.uuid().parse(consumer)
  z.number().int().min(1).max(500).parse(limit)
  return inTransaction(db, async (c) => {
    const {
      rows: [status],
    } = await c.query(
      `SELECT s.id,sc.halted_reason FROM reader.subscriptions s
      JOIN reader.scan_cursors sc ON sc.context_id=s.context_id WHERE s.id=$1 AND s.context_id=$2 FOR SHARE OF sc`,
      [sub, ctx],
    )
    if (!status) throw new Error('SUBSCRIPTION_NOT_FOUND')
    if (status.halted_reason) throw new Error('READER_HALTED')
    await expireLeases(c, sub, limit)
    await seedLanes(c, sub, limit)
    const { rows } = await c.query(
      `SELECT u.lane_pk,e.event_id,e.sequence,e.previous_event_id,e.schema_id,e.event_type,e.created_at_ms,e.service_class,
      e.payload,e.payload_hash,l.lane_id,l.stream_id,l.producer_epoch,l.producer,ctx.app_id,ctx.registry,ctx.chain_id,
      v.checked_at,v.revision,v.manifest_version,proof.* FROM reader.subscription_lane_cursors u
      JOIN reader.contexts ctx ON ctx.id=u.context_id JOIN reader.lanes l ON l.id=u.lane_pk
      JOIN reader.lane_projections lp ON lp.lane_pk=u.lane_pk AND lp.finalized_sequence>u.last_acked_sequence
      JOIN reader.event_contents e ON e.lane_pk=u.lane_pk AND e.sequence=u.last_acked_sequence+1 AND e.previous_event_id=u.last_acked_event_id
      JOIN reader.event_validation v ON v.context_id=e.context_id AND v.event_id=e.event_id AND v.verification='VALID' AND v.authorization_result='AUTHORIZED'
      JOIN LATERAL(SELECT sig.signature,pub.id AS publication_id,pub.transport,pub.tx_hash,pub.block_hash,pub.log_index,pub.publisher,
          pub.first_seen_at,b.number,o.record_index FROM reader.event_occurrences o
        JOIN reader.publications pub ON pub.id=o.publication_id
        JOIN reader.chain_blocks b ON b.chain_id=pub.chain_id AND b.block_hash=pub.block_hash
        JOIN reader.publication_contents pc ON pc.publication_id=pub.id
        JOIN reader.event_signatures sig ON sig.id=o.signature_id
        WHERE o.context_id=e.context_id AND o.event_id=e.event_id AND o.record_result='VALID' AND o.authentic_authorized
          AND b.finalized AND b.canonical AND pc.availability='AVAILABLE' AND pc.structure_status IN('VALID','PARTIALLY_VALID')
        ORDER BY b.number,pub.log_index,o.record_index LIMIT 1) proof ON true
      WHERE u.subscription_id=$1 AND NOT EXISTS(SELECT 1 FROM reader.projection_work WHERE lane_pk=l.id)
        AND NOT EXISTS(SELECT 1 FROM reader.conflict_evidence WHERE lane_pk=l.id AND sequence<=e.sequence)
        AND NOT EXISTS(SELECT 1 FROM reader.deliveries d WHERE d.subscription_id=u.subscription_id AND d.lane_pk=u.lane_pk
          AND d.state<>'APPLIED' AND (d.state<>'RETRY' OR d.next_attempt_at>clock_timestamp()))
      ORDER BY e.first_seen_at,l.id LIMIT $2 FOR UPDATE OF u SKIP LOCKED`,
      [sub, limit],
    )
    const result = []
    for (const row of rows) {
      const {
        rows: [d],
      } = await c.query(
        `INSERT INTO reader.deliveries(subscription_id,context_id,lane_pk,event_id,sequence,state,attempt_in_generation,total_attempts)
        VALUES($1,$2,$3,$4,$5,'LEASED',1,1) ON CONFLICT(subscription_id,event_id) DO UPDATE
          SET state='LEASED',next_attempt_at=NULL,attempt_in_generation=deliveries.attempt_in_generation+1,total_attempts=deliveries.total_attempts+1
        WHERE deliveries.state='RETRY' AND deliveries.next_attempt_at<=clock_timestamp()
        RETURNING id,total_attempts,replay_generation,attempt_in_generation`,
        [sub, ctx, row.lane_pk, row.event_id, row.sequence],
      )
      if (!d) continue
      const token = randomBytes(32).toString('base64url')
      const {
        rows: [lease],
      } = await c.query(
        `INSERT INTO reader.delivery_leases(delivery_id,lease_generation,replay_generation,attempt,token_hash,consumer_id,issued_at,expires_at,status)
        SELECT $1,$2,$3,$4,$5,$6,at,at+interval '30 seconds','ACTIVE' FROM (SELECT clock_timestamp() AS at) t RETURNING expires_at`,
        [
          d.id,
          d.total_attempts,
          d.replay_generation,
          d.attempt_in_generation,
          tokenHash(token),
          consumer,
        ],
      )
      result.push({
        deliveryId: String(d.id),
        subscriptionId: sub,
        eventId: dbHex(row.event_id),
        laneId: dbHex(row.lane_id),
        event: {
          protocolVersion: 1,
          chainId: String(row.chain_id),
          registry: dbHex(row.registry),
          appId: dbHex(row.app_id),
          producer: dbHex(row.producer),
          streamId: dbHex(row.stream_id),
          producerEpoch: String(row.producer_epoch),
          sequence: String(row.sequence),
          previousEventId: dbHex(row.previous_event_id),
          schemaId: dbHex(row.schema_id),
          eventType: Number(row.event_type),
          createdAtMs: String(row.created_at_ms),
          serviceClass: Number(row.service_class),
          payload: dbHex(row.payload),
          signature: dbHex(row.signature),
        },
        payloadHash: dbHex(row.payload_hash),
        replayGeneration: Number(d.replay_generation),
        attemptNumber: Number(d.attempt_in_generation),
        leaseToken: token,
        leaseExpiresAt: (lease.expires_at as Date).toISOString(),
        eligibility: {
          verifiedAt: (row.checked_at as Date).toISOString(),
          validationRevision: String(row.revision),
          manifestVersion: Number(row.manifest_version),
          occurrence: {
            publicationId: String(row.publication_id),
            recordIndex: Number(row.record_index),
            transport: String(row.transport),
            transactionHash: dbHex(row.tx_hash),
            blockHash: dbHex(row.block_hash),
            blockNumber: String(row.number),
            logIndex: Number(row.log_index),
            chainState: 'FINALIZED',
            availability: 'AVAILABLE',
            publisher: dbHex(row.publisher),
            observedAt: (row.first_seen_at as Date).toISOString(),
          },
        },
      })
    }
    return result
  })
}
