import { createHash, randomInt } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { dbHex, inTransaction } from '@blobbus/db/transaction'
import { z } from 'zod'

export const tokenHash = (token: string) =>
  createHash('sha256').update(token).digest()
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
export const ackSchema = z.strictObject({
  leaseToken: token,
  localCommitId: z.string().min(1).max(128),
})
export const nackSchema = z.strictObject({
  leaseToken: token,
  reasonCode: z.enum([
    'TRANSIENT_HANDLER_ERROR',
    'LOCAL_STORAGE_ERROR',
    'VALIDATION_FAILED',
  ]),
})

async function failLease(
  c: PoolClient,
  id: string,
  generation: string,
  reason: string,
) {
  const {
    rows: [lease],
  } = await c.query(
    `UPDATE reader.delivery_leases SET status=$3
    WHERE delivery_id=$1 AND lease_generation=$2 AND status='ACTIVE' RETURNING replay_generation,attempt`,
    [id, generation, reason === 'LEASE_EXPIRED' ? 'EXPIRED' : 'NACKED'],
  )
  if (!lease) throw new Error('LEASE_STALE')
  await c.query(
    'INSERT INTO reader.delivery_failures(delivery_id,lease_generation,reason_code) VALUES($1,$2,$3)',
    [id, generation, reason],
  )
  if (lease.attempt === 10) {
    await c.query(
      `UPDATE reader.deliveries SET state='DLQ',next_attempt_at=NULL WHERE id=$1`,
      [id],
    )
    await c.query(
      'INSERT INTO reader.dlq_entries(delivery_id,replay_generation,failed_lease_generation) VALUES($1,$2,$3)',
      [id, lease.replay_generation, generation],
    )
    return { state: 'DLQ', attemptNumber: 10 }
  }
  const delay = randomInt(Math.min(60000, 1000 * 2 ** (lease.attempt - 1)) + 1)
  const {
    rows: [d],
  } = await c.query(
    `UPDATE reader.deliveries SET state='RETRY',next_attempt_at=clock_timestamp()+$2 * interval '1 millisecond'
    WHERE id=$1 RETURNING next_attempt_at`,
    [id, delay],
  )
  return {
    state: 'RETRY',
    attemptNumber: Number(lease.attempt),
    nextAttemptAt: (d.next_attempt_at as Date).toISOString(),
  }
}

export async function expireLeases(c: PoolClient, sub: string, limit: number) {
  const { rows } = await c.query(
    `SELECT u.lane_pk,d.id FROM reader.deliveries d JOIN reader.delivery_leases l ON l.delivery_id=d.id
    JOIN reader.subscription_lane_cursors u ON u.subscription_id=d.subscription_id AND u.lane_pk=d.lane_pk
    WHERE d.subscription_id=$1 AND d.state='LEASED' AND l.status='ACTIVE' AND l.expires_at<=clock_timestamp()
    ORDER BY u.lane_pk LIMIT $2 FOR UPDATE OF u SKIP LOCKED`,
    [sub, limit],
  )
  for (const row of rows) {
    const {
      rows: [l],
    } = await c.query(
      `SELECT lease_generation FROM reader.delivery_leases WHERE delivery_id=$1 AND status='ACTIVE' AND expires_at<=clock_timestamp()`,
      [row.id],
    )
    if (l) await failLease(c, row.id, l.lease_generation, 'LEASE_EXPIRED')
  }
}

// Every transition locks the same subscription+lane cursor before inspecting the current lease.
async function lockDelivery(
  c: PoolClient,
  ctx: string,
  sub: string,
  id: string,
) {
  const {
    rows: [d],
  } = await c.query(
    `SELECT d.lane_pk,d.sequence,d.event_id,l.lane_id,e.previous_event_id FROM reader.deliveries d
    JOIN reader.lanes l ON l.id=d.lane_pk JOIN reader.event_contents e ON e.context_id=d.context_id AND e.event_id=d.event_id
    JOIN reader.subscription_lane_cursors u ON u.subscription_id=d.subscription_id AND u.lane_pk=d.lane_pk
    WHERE d.context_id=$1 AND d.subscription_id=$2 AND d.id=$3 FOR UPDATE OF u`,
    [ctx, sub, id],
  )
  if (!d) throw new Error('DELIVERY_NOT_FOUND')
  return d
}
async function activeLease(c: PoolClient, id: string, hash: Buffer) {
  const {
    rows: [lease],
  } = await c.query(
    `SELECT lease_generation FROM reader.delivery_leases
    WHERE delivery_id=$1 AND token_hash=$2 AND status='ACTIVE' AND expires_at>clock_timestamp()`,
    [id, hash],
  )
  if (!lease) throw new Error('LEASE_STALE')
  return String(lease.lease_generation)
}
export async function acknowledge(
  db: Pool,
  ctx: string,
  sub: string,
  id: string,
  input: unknown,
) {
  const { leaseToken, localCommitId } = ackSchema.parse(input),
    hash = tokenHash(leaseToken)
  return inTransaction(db, async (c) => {
    const d = await lockDelivery(c, ctx, sub, id)
    const {
      rows: [prior],
    } = await c.query(
      'SELECT committed_at FROM reader.ack_receipts WHERE delivery_id=$1 AND token_hash=$2',
      [id, hash],
    )
    const laneCursor = {
      laneId: dbHex(d.lane_id),
      sequence: String(d.sequence),
      eventId: dbHex(d.event_id),
    }
    if (prior)
      return {
        result: 'ALREADY_ACKNOWLEDGED',
        deliveryId: id,
        acknowledgedAt: (prior.committed_at as Date).toISOString(),
        laneCursor,
      }
    const generation = await activeLease(c, id, hash)
    const { rowCount } = await c.query(
      `UPDATE reader.subscription_lane_cursors u SET last_acked_sequence=$3,last_acked_event_id=$4,revision=revision+1
      WHERE subscription_id=$1 AND lane_pk=$2 AND last_acked_sequence+1=$3 AND last_acked_event_id=$5
      AND EXISTS(SELECT 1 FROM reader.scan_cursors WHERE context_id=u.context_id AND halted_reason IS NULL)
      AND EXISTS(SELECT 1 FROM reader.lane_projections WHERE lane_pk=u.lane_pk AND finalized_sequence>=$3)
      AND NOT EXISTS(SELECT 1 FROM reader.projection_work WHERE lane_pk=u.lane_pk)
      AND NOT EXISTS(SELECT 1 FROM reader.conflict_evidence WHERE lane_pk=u.lane_pk AND sequence<=$3)`,
      [sub, d.lane_pk, d.sequence, d.event_id, d.previous_event_id],
    )
    if (!rowCount) throw new Error('DELIVERY_BLOCKED')
    await c.query(
      `UPDATE reader.delivery_leases SET status='ACKED' WHERE delivery_id=$1 AND lease_generation=$2`,
      [id, generation],
    )
    await c.query(`UPDATE reader.deliveries SET state='APPLIED' WHERE id=$1`, [
      id,
    ])
    const {
      rows: [receipt],
    } = await c.query(
      `INSERT INTO reader.ack_receipts(delivery_id,lease_generation,token_hash,local_commit_id)
      VALUES($1,$2,$3,$4) RETURNING committed_at`,
      [id, generation, hash, localCommitId],
    )
    return {
      result: 'ACKNOWLEDGED',
      deliveryId: id,
      acknowledgedAt: (receipt.committed_at as Date).toISOString(),
      laneCursor,
    }
  })
}
export async function rejectDelivery(
  db: Pool,
  ctx: string,
  sub: string,
  id: string,
  input: unknown,
) {
  const { leaseToken, reasonCode } = nackSchema.parse(input)
  return inTransaction(db, async (c) => {
    await lockDelivery(c, ctx, sub, id)
    const generation = await activeLease(c, id, tokenHash(leaseToken))
    return failLease(c, id, generation, reasonCode)
  })
}

export async function inspectReplayHead(
  c: PoolClient,
  ctx: string,
  sub: string,
  id: string,
) {
  const delivery = await lockDelivery(c, ctx, sub, id)
  const {
    rows: [head],
  } = await c.query(
    `SELECT d.replay_generation,d.state,d.total_attempts,sc.halted_reason,
      (SELECT reason_code FROM reader.delivery_failures f WHERE f.delivery_id=d.id ORDER BY lease_generation DESC LIMIT 1) AS last_failure,
      EXISTS (SELECT 1 FROM reader.delivery_replays r WHERE r.delivery_id=d.id AND r.finished_at IS NULL) AS pending,
      d.state='DLQ' AND u.last_acked_sequence+1=d.sequence AND u.last_acked_event_id=$2
      AND EXISTS(SELECT 1 FROM reader.lane_projections p WHERE p.lane_pk=d.lane_pk AND p.finalized_sequence>=d.sequence)
      AND NOT EXISTS(SELECT 1 FROM reader.projection_work WHERE lane_pk=d.lane_pk)
      AND NOT EXISTS(SELECT 1 FROM reader.conflict_evidence WHERE lane_pk=d.lane_pk AND sequence<=d.sequence) AS eligible
      FROM reader.deliveries d JOIN reader.subscription_lane_cursors u USING(subscription_id,lane_pk)
      JOIN reader.scan_cursors sc ON sc.context_id=d.context_id WHERE d.id=$1 FOR SHARE OF sc`,
    [id, delivery.previous_event_id],
  )
  if (!head) throw new Error('REPLAY_BLOCKED')
  return {
    deliveryId: id,
    eventId: dbHex(delivery.event_id),
    laneId: dbHex(delivery.lane_id),
    sequence: String(delivery.sequence),
    generation: Number(head.replay_generation),
    state: head.state,
    totalAttempts: String(head.total_attempts),
    lastFailure: head.last_failure,
    blocker: head.halted_reason
      ? 'READER_HALTED'
      : !head.eligible
        ? 'REPLAY_BLOCKED'
        : head.pending
          ? 'REPLAY_PENDING'
          : null,
  }
}

export async function lockReplayHead(
  c: PoolClient,
  ctx: string,
  sub: string,
  id: string,
) {
  const head = await inspectReplayHead(c, ctx, sub, id)
  // The worker inspects the head while its own command is still pending.
  if (head.blocker && head.blocker !== 'REPLAY_PENDING')
    throw new Error(head.blocker)
  return head
}

export async function replayInTransaction(
  c: PoolClient,
  ctx: string,
  sub: string,
  id: string,
  actor: string,
  reason: string,
  expected?: number,
  expiresAt?: Date,
) {
  const head = await lockReplayHead(c, ctx, sub, id)
  if (expected !== undefined && expected !== head.generation)
    throw new Error('REPLAY_BLOCKED')
  if (
    expiresAt &&
    (
      await c.query('SELECT clock_timestamp()>=$1::timestamptz AS expired', [
        expiresAt,
      ])
    ).rows[0].expired
  )
    throw new Error('REPLAY_EXPIRED')
  const replayGeneration = head.generation + 1
  await c.query(
    `UPDATE reader.deliveries SET state='RETRY',replay_generation=$2,attempt_in_generation=0,next_attempt_at=clock_timestamp()
     WHERE id=$1`,
    [id, replayGeneration],
  )
  const audit = await c.query(
    `UPDATE reader.dlq_entries SET replayed_at=clock_timestamp(),replay_actor=$3,replay_reason=$4
     WHERE delivery_id=$1 AND replay_generation=$2 AND replayed_at IS NULL`,
    [id, head.generation, actor, reason],
  )
  if (audit.rowCount !== 1) throw new Error('DLQ_INCONSISTENT')
  return {
    deliveryId: id,
    eventId: head.eventId,
    laneId: head.laneId,
    sequence: head.sequence,
    replayGeneration,
  }
}

export async function replayDelivery(
  db: Pool,
  ctx: string,
  sub: string,
  id: string,
  actor: string,
  reason: string,
) {
  z.uuid().parse(actor)
  z.string()
    .refine((v) => [...v].length >= 1 && [...v].length <= 500)
    .parse(reason)
  return inTransaction(db, (c) =>
    replayInTransaction(c, ctx, sub, id, actor, reason),
  )
}
