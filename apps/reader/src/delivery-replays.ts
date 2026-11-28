import type { Pool, PoolClient } from 'pg'
import {
  deliveryReplayOperation,
  deliveryReplayRequest,
} from '@blobbus/config/reader-view'
import { dbBytes, dbHex, inTransaction } from '@blobbus/db/transaction'
import { lockReplayHead, replayInTransaction } from './delivery-outcomes.js'

async function readOperation(
  c: Pool | PoolClient,
  ctx: string,
  appId: string,
  id: string,
  actor: string,
  inspect: boolean,
) {
  const {
    rows: [r],
  } = await c.query(
    `SELECT o.*,d.event_id,d.sequence,l.lane_id FROM reader.delivery_replays o
     JOIN reader.contexts x ON x.id=o.context_id JOIN reader.deliveries d ON d.id=o.delivery_id
     JOIN reader.lanes l ON l.id=d.lane_pk
     WHERE o.context_id=$1 AND x.app_id=$2 AND o.id=$3 AND (o.actor_id=$4 OR $5)`,
    [ctx, dbBytes(appId), id, actor, inspect],
  )
  if (!r) return null
  return deliveryReplayOperation.parse({
    operationId: r.id,
    action: 'REPLAY_DELIVERY',
    actorId: r.actor_id,
    appId,
    subscriptionId: r.subscription_id,
    deliveryId: r.delivery_id,
    eventId: dbHex(r.event_id),
    laneId: dbHex(r.lane_id),
    sequence: String(r.sequence),
    previousGeneration: r.expected_generation,
    reason: r.reason,
    requestId: r.request_id,
    submittedAt: r.submitted_at.toISOString(),
    expiresAt: r.expires_at.toISOString(),
    statusUrl: '/v1/control/operations/' + r.id,
    status: r.error_code ? 'FAILED' : r.finished_at ? 'SUCCEEDED' : 'PENDING',
    finishedAt: r.finished_at?.toISOString(),
    result:
      r.new_generation == null
        ? undefined
        : { replayGeneration: r.new_generation },
    error: r.error_code ?? undefined,
  })
}
export { readOperation as readDeliveryReplay }

export async function submitDeliveryReplay(
  db: Pool,
  ctx: string,
  appId: string,
  actor: string,
  sub: string,
  delivery: string,
  key: string,
  body: unknown,
  requestId: string,
) {
  const { reason, expectedGeneration } = deliveryReplayRequest.parse(body)
  return inTransaction(db, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
      'reader.replay/' + actor + '/' + key,
    ])
    const {
      rows: [prior],
    } = await c.query(
      'SELECT * FROM reader.delivery_replays WHERE actor_id=$1 AND command_key=$2',
      [actor, key],
    )
    let operation: string
    if (prior) {
      if (
        prior.context_id !== ctx ||
        prior.subscription_id !== sub ||
        prior.delivery_id !== delivery ||
        prior.requested_generation !== (expectedGeneration ?? null) ||
        prior.reason !== reason
      )
        throw new Error('IDEMPOTENCY_KEY_REUSED')
      operation = prior.id
    } else {
      const head = await lockReplayHead(c, ctx, sub, delivery)
      if (
        expectedGeneration !== undefined &&
        expectedGeneration !== head.generation
      )
        throw new Error('REVISION_CONFLICT')
      const {
        rows: [row],
      } = await c.query(
        `INSERT INTO reader.delivery_replays(context_id,subscription_id,delivery_id,expected_generation,actor_id,command_key,reason,request_id,requested_generation)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING id`,
        [
          ctx,
          sub,
          delivery,
          head.generation,
          actor,
          key,
          reason,
          requestId,
          expectedGeneration ?? null,
        ],
      )
      if (!row) throw new Error('REPLAY_PENDING')
      operation = row.id
    }
    const result = await readOperation(c, ctx, appId, operation, actor, false)
    if (!result) throw new Error('NOT_FOUND')
    return result
  })
}

// A queued command and the local replay transition share the same commit, including the DLQ audit.
export async function runDeliveryReplay(db: Pool, ctx: string) {
  return inTransaction(db, async (c) => {
    await c.query("SET LOCAL lock_timeout='2s'")
    const {
      rows: [op],
    } = await c.query(
      `SELECT *,expires_at<=clock_timestamp() expired FROM reader.delivery_replays
       WHERE context_id=$1 AND finished_at IS NULL ORDER BY submitted_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`,
      [ctx],
    )
    if (!op) return false
    let error = op.expired ? 'REPLAY_EXPIRED' : null
    let generation: number | null = null
    if (!error) {
      try {
        const result = await replayInTransaction(
          c,
          ctx,
          op.subscription_id,
          op.delivery_id,
          op.actor_id,
          op.reason,
          op.expected_generation,
          op.expires_at,
        )
        generation = result.replayGeneration
      } catch (e) {
        if (
          !(e instanceof Error) ||
          !['READER_HALTED', 'REPLAY_BLOCKED', 'REPLAY_EXPIRED'].includes(
            e.message,
          )
        )
          throw e
        error = e.message
      }
    }
    await c.query(
      'UPDATE reader.delivery_replays SET finished_at=clock_timestamp(),new_generation=$2,error_code=$3 WHERE id=$1',
      [op.id, generation, error],
    )
    return true
  })
}
