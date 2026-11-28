import type { FastifyInstance } from 'fastify'
import type { Pool } from 'pg'
import { z } from 'zod'
import { checkApiGrant } from '@blobbus/db/api-grant'
import { dbBytes, dbHex, inTransaction } from '@blobbus/db/transaction'

export function laneReadRoute(
  api: FastifyInstance,
  db: Pool,
  auth: Pool,
  ctx: string,
  appId: string,
) {
  api.get('/v1/lanes/:id', async (r) => {
    const { id } = z
      .strictObject({ id: z.string().regex(/^0x[0-9a-f]{64}$/) })
      .parse(r.params)
    z.strictObject({}).parse(r.query)
    const principal = await checkApiGrant(
      auth,
      r.headers.authorization,
      appId,
      undefined,
      'events:read',
    )
    if (principal.error) throw new Error(principal.error)
    return inTransaction(db, async (c) => {
      await c.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const lane = (
        await c.query(
          `SELECT l.id,l.producer,l.producer_epoch,l.stream_id,x.chain_id,x.registry,
          sc.halted_reason IS NOT NULL AS halted,w.lane_pk IS NOT NULL AS pending,
          p.observed_sequence,p.observed_tip,oe.service_class AS observed_class,
          p.finalized_sequence,p.finalized_tip,fe.service_class AS finalized_class,p.first_gap
         FROM reader.lanes l JOIN reader.contexts x ON x.id=l.context_id
         JOIN reader.scan_cursors sc ON sc.context_id=x.id
         LEFT JOIN reader.lane_projections p ON p.lane_pk=l.id
         LEFT JOIN reader.projection_work w ON w.lane_pk=l.id
         LEFT JOIN reader.event_contents oe ON oe.context_id=x.id AND oe.event_id=p.observed_tip
         LEFT JOIN reader.event_contents fe ON fe.context_id=x.id AND fe.event_id=p.finalized_tip
         WHERE l.context_id=$1 AND l.lane_id=$2`,
          [ctx, dbBytes(id)],
        )
      ).rows[0]
      if (!lane) throw new Error('NOT_FOUND')
      // Control and reader may reside on different servers. Fetch current privileges
      // for this producer and epoch before selecting any event or subscription references.
      const grants = (
        await auth.query(
          `SELECT ARRAY(SELECT service_class FROM control.principal_grants g WHERE g.principal_id=k.key_id
           AND g.app_id=$2 AND g.producer=$3 AND g.producer_epoch=$4 AND g.action='events:read') classes,
           ARRAY(SELECT subscription_id FROM control.delivery_grants g WHERE g.principal_id=k.key_id
           AND g.app_id=$2 AND g.action='deliveries:read') subscriptions
         FROM control.active_intake_keys k WHERE k.key_id=$1`,
          [principal.id, dbBytes(appId), lane.producer, lane.producer_epoch],
        )
      ).rows[0]
      if (!grants) throw new Error('INVALID_API_KEY')
      const classes: number[] = grants.classes
      if (!classes.length) throw new Error('NOT_FOUND')
      const constraints = [ctx, lane.id]
      const dispute = (
        await c.query(
          'SELECT min(sequence) pos FROM reader.conflict_evidence WHERE lane_pk=$1',
          [lane.id],
        )
      ).rows[0].pos
      const conflicts = (
        await c.query(
          `SELECT ce.id,ce.sequence,ce.kind,ea.sequence AS seq_a,eb.sequence AS seq_b,
           ea.event_id AS event_a,eb.event_id AS event_b,sa.signature_hash AS hash_a,sb.signature_hash AS hash_b
         FROM reader.conflict_evidence ce
         LEFT JOIN reader.event_contents ea ON ea.context_id=ce.context_id AND ea.event_id=ce.event_a AND ea.service_class=ANY($3)
         LEFT JOIN reader.event_contents eb ON eb.context_id=ce.context_id AND eb.event_id=ce.event_b AND eb.service_class=ANY($3)
         LEFT JOIN reader.event_signatures sa ON sa.id=ce.signature_a_id AND ea.event_id IS NOT NULL
         LEFT JOIN reader.event_signatures sb ON sb.id=ce.signature_b_id AND eb.event_id IS NOT NULL
         WHERE ce.context_id=$1 AND ce.lane_pk=$2 AND (ea.event_id IS NOT NULL OR eb.event_id IS NOT NULL)
         ORDER BY ce.sequence,ce.id LIMIT 21`,
          [...constraints, classes],
        )
      ).rows
      const checkpoint = (
        await c.query(
          `SELECT checkpoint_id,last_sequence FROM reader.checkpoint_status
         WHERE context_id=$1 AND lane_pk=$2 AND evidence_state='SATISFIED'
         ORDER BY last_sequence DESC,issued_at_ms DESC,checkpoint_id LIMIT 1`,
          constraints,
        )
      ).rows[0]
      const cursors = (
        await c.query(
          `SELECT subscription_id,last_acked_sequence,revision FROM reader.subscription_lane_cursors
         WHERE context_id=$1 AND lane_pk=$2 AND subscription_id=ANY($3::uuid[]) ORDER BY subscription_id LIMIT 21`,
          [...constraints, grants.subscriptions],
        )
      ).rows
      function head(
        sequence: string | null,
        tip: Buffer | null,
        serviceClass: number | null,
      ) {
        return {
          sequence: sequence ?? '0',
          ...(tip && serviceClass !== null && classes.includes(serviceClass)
            ? { eventId: dbHex(tip) }
            : {}),
        }
      }
      return {
        laneId: id,
        laneKey: {
          chainId: String(lane.chain_id),
          registry: dbHex(lane.registry),
          appId,
          streamId: dbHex(lane.stream_id),
          producer: dbHex(lane.producer),
          producerEpoch: String(lane.producer_epoch),
        },
        readerHalted: lane.halted,
        projection: lane.pending
          ? { state: 'PENDING' }
          : {
              state: 'CURRENT',
              observed: head(
                lane.observed_sequence,
                lane.observed_tip,
                lane.observed_class,
              ),
              finalized: head(
                lane.finalized_sequence,
                lane.finalized_tip,
                lane.finalized_class,
              ),
              ...(lane.first_gap !== null ? { firstGap: lane.first_gap } : {}),
            },
        ...(dispute !== null ? { conflictAt: dispute } : {}),
        conflicts: conflicts.slice(0, 20).map((row) => ({
          conflictId: row.id,
          sequence: row.sequence,
          kind: row.kind,
          candidates: ['a', 'b'].flatMap((side) =>
            row['event_' + side]
              ? [
                  {
                    eventId: dbHex(row['event_' + side]),
                    signatureHash: dbHex(row['hash_' + side]),
                    sequence: row['seq_' + side],
                  },
                ]
              : [],
          ),
        })),
        conflictsTruncated: conflicts.length > 20,
        ...(checkpoint
          ? {
              latestSatisfiedCheckpoint: {
                checkpointId: dbHex(checkpoint.checkpoint_id),
                lastSequence: checkpoint.last_sequence,
              },
            }
          : {}),
        subscriptionCursors: cursors.slice(0, 20).map((row) => ({
          subscriptionId: row.subscription_id,
          lastAckedSequence: row.last_acked_sequence,
          revision: row.revision,
        })),
        subscriptionCursorsTruncated: cursors.length > 20,
        requestId: r.id,
      }
    })
  })
}
