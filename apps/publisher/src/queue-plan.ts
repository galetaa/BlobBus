import { loadFairAccounts, loadFairCursor } from './fair-state.js'
import { discoveryTransaction, type DiscoveryObserver } from './discovery-metrics.js'
import { selectFifo, selectWeighted, type QueueHead } from '@blobbus/scheduler'
import type { Pool, PoolClient } from 'pg'
import {
  address,
  bytes32,
  BATCH_OVERHEAD_BYTES,
  MAX_RECORDS,
  type Bytes32,
  type VerifiedRecord,
} from '@blobbus/protocol'
import type { RecordVerificationPool } from '@blobbus/protocol/node-verifier'
import { verifyEnvelopes } from '@blobbus/config/node-envelopes'
import { verifyEnvelope, type ApplicationManifest } from '@blobbus/config'
import { registryBatch } from '@blobbus/chain'
import { dbBytes, dbHex } from './sender-account.js'
import {
  normalProducerPage,
  normalLaneDiscovery,
  type DiscoveryRow,
} from './producer-discovery.js'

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
  pool?: RecordVerificationPool,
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
  const envelopes = rows.map((row) => ({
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
    expectedEventId: bytes32(dbHex(row.event_id)),
  }))
  const results = pool
    ? await verifyEnvelopes(envelopes, manifest, pool)
    : await Promise.all(
        envelopes.map((envelope) => verifyEnvelope(envelope, manifest)),
      )
  const records: VerifiedRecord[] = []
  const members: Member[] = []
  for (const [i, result] of results.entries()) {
    const row = rows[i]!
    const id = envelopes[i]!.expectedEventId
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
  if (
    BATCH_OVERHEAD_BYTES + members.reduce((n, m) => n + m.marginal, 0) !==
    batch.byteLength
  )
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
  return (await discoverFifoPlan(db, ctx, now, guardMs)).plan.eventIds
}
export async function discoverFifoPlan(
  db: Pool,
  ctx: string,
  now: Date,
  guardMs = 2000,
  onDiscovery?: DiscoveryObserver,
) {
  const guard = new Date(now.getTime() + guardMs)
  return discoveryTransaction(db, onDiscovery, async (c) => {
    const { rows } = await c.query<DiscoveryRow>(
      eligibleHeads +
        `
    ORDER BY CASE WHEN effective_deadline<=$3 THEN effective_deadline END NULLS LAST,accepted_at,producer,lane_id,sequence,event_id LIMIT 256`,
      [ctx, now, guard],
    )
    const initial = rows.map(discoveryHead)
    const selection = selectFifo(initial, now.getTime(), guardMs)
    const { plan, successors } = await readSelection(c, rows, now, selection)
    return { candidates: initial.length + successors.length, value: {
      plan,
      initial,
      successors,
      nowMs: now.getTime(),
      guardMs,
    } }
  })
}
const eligibleHeads = `SELECT lane_pk,lane_id,producer,event_id,previous_event_id,sequence,admission_size,accepted_at,effective_deadline
  FROM publisher.lane_queue_heads WHERE context_id=$1 AND not_before<=$2`
async function readSelection<P>(
  c: PoolClient,
  rows: DiscoveryRow[],
  now: Date,
  selection: Generator<QueueHead, P, QueueHead | undefined>,
) {
  const lanePks = new Map(rows.map((r) => [dbHex(r.lane_id), r.lane_pk]))
  const successors: QueueHead[] = []
  let step = selection.next()
  while (!step.done) {
    const h = step.value
    const successor = await readSuccessor(c, h, lanePks.get(h.laneId), now)
    if (successor) successors.push(successor)
    step = selection.next(successor)
  }
  return { plan: step.value, successors }
}
async function readSuccessor(
  c: PoolClient,
  h: QueueHead,
  lanePk: string | undefined,
  now: Date,
) {
  const { rows: [next] } = await c.query<RecordRow>({
    name: 'bb_queue_successor_v2',
    text: `SELECT q.event_id,q.accepted_at,q.sequence,q.admission_size,e.previous_event_id,
        (SELECT deadline_at FROM publisher.queue_items d WHERE d.lane_pk=q.lane_pk AND d.sequence>=q.sequence AND d.state='QUEUED' ORDER BY deadline_at LIMIT 1) AS effective_deadline
      FROM publisher.queue_items q JOIN publisher.event_contents e USING(context_id,event_id)
      WHERE q.lane_pk=$1 AND q.sequence=$2::numeric+1 AND q.state='QUEUED' AND q.not_before<=$3`,
    values: [lanePk, h.sequence.toString(), now],
  })
  return next ? { ...h, ...recordHead(next) } : undefined
}
export function discoverWeightedPlan(
  db: Pool,
  ctx: string,
  now: Date,
  weights: Readonly<Record<string, number>>,
  visitLimit = 4096,
  onDiscovery?: DiscoveryObserver,
) {
  return discoveryTransaction(db, onDiscovery, async (c) => {
    // A cold context can have thousands of heads before ANALYZE observes it.
    // Prefer the ordered EDF/rotation indexes over sorting an underestimated
    // context. Only this read-only tick uses these settings. JIT would compile
    // the small, unavoidable final page sorts at their inflated planner cost.
    await c.query(`
      SET LOCAL enable_sort = off;
      SET LOCAL enable_incremental_sort = off;
      SET LOCAL jit = off
    `)
    const cursor = await loadFairCursor(c, ctx)
    const counter = (
      await c.query(
        'SELECT global_count FROM publisher.admission_counters WHERE context_id=$1',
        [ctx],
      )
    ).rows[0]

    const guardMs = 2000,
      guard = new Date(now.getTime() + guardMs)
    const earliest = await c.query<DiscoveryRow>(
      eligibleHeads +
        ` AND effective_deadline<=$3
      ORDER BY effective_deadline,accepted_at,producer,lane_id,sequence,event_id LIMIT 128`,
      [ctx, now, guard],
    )
    const globalMinimum = (
      await c.query<{ effective_deadline: Date }>(
        `SELECT effective_deadline FROM publisher.lane_queue_heads
      WHERE context_id=$1 AND not_before<=$2 ORDER BY effective_deadline LIMIT 1`,
        [ctx, now],
      )
    ).rows[0]
    const { producers, nextProducer, continuation } = await normalProducerPage(c, ctx, now, guard,
      cursor.discoveryCursor ?? cursor.cursor)
    const accounts = await loadFairAccounts(
      c,
      ctx,
      [...new Set([...producers, ...earliest.rows.map((h) => address(dbHex(h.producer)))])].sort(),
      weights,
    )
    const normal = await normalLaneDiscovery(c, ctx, now, guard, producers,
      accounts, cursor.laneCursor, earliest.rows.length)
    const rows = [...earliest.rows, ...normal.initial]
    const initial = rows.map(discoveryHead)
    const base = { round: cursor.round, cursor: cursor.cursor, accounts }
    const selection = selectWeighted(initial, base, {
      nowMs: now.getTime(), guardMs, visitLimit,
      ...(continuation ? { producerContinuation: continuation } : {}),
    })
    const lanePks = new Map(rows.map((r) => [dbHex(r.lane_id), r.lane_pk]))
    const successors: QueueHead[] = []
    const discovered: { afterEventId: Bytes32; head: QueueHead }[] = []
    let step = selection.next()
    while (!step.done) {
      const h = step.value
      const successor = await readSuccessor(c, h, lanePks.get(h.laneId), now)
      const row = await normal.take(h.producer)
      const head = row ? discoveryHead(row) : undefined
      if (successor) successors.push(successor)
      if (head && row) {
        lanePks.set(head.laneId, row.lane_pk)
        discovered.push({ afterEventId: h.eventId, head })
      }
      step = selection.next({
        ...(successor ? { successor } : {}),
        ...(head ? { discovered: head } : {}),
      })
    }
    const result = step.value
    const lastByProducer = new Map(normal.initial.map((r) => [dbHex(r.producer), bytes32(dbHex(r.lane_id))]))
    for (const { head } of discovered) lastByProducer.set(head.producer, head.laneId)
    const ends = [...lastByProducer.values()].sort()
    const nextLane = ends.find((lane) => !cursor.laneCursor || lane > cursor.laneCursor)
      ?? ends[0] ?? cursor.laneCursor
    return { candidates: normal.readHeads + successors.length, value: {
      revision: cursor.revision,
      queueCount: Number(counter?.global_count ?? 0),
      globalMinimumDeadlineMs:
        globalMinimum?.effective_deadline.getTime() ?? null,
      base,
      result,
      nextLane,
      nextProducer,
      ...(continuation ? { producerContinuation: continuation } : {}),
      initial,
      successors,
      discovered,
      candidatesRead: normal.readHeads + successors.length,
      discoveryLimitReached: normal.limitReached,
      nowMs: now.getTime(),
      guardMs,
      visitLimit,
    } }
  })
}
interface RecordRow {
  event_id: Buffer
  previous_event_id: Buffer
  sequence: string
  effective_deadline: Date
  accepted_at: Date
  admission_size: number
}
function recordHead(row: RecordRow) {
  return {
    eventId: bytes32(dbHex(row.event_id)),
    previousEventId: bytes32(dbHex(row.previous_event_id)),
    sequence: BigInt(row.sequence),
    effectiveDeadlineMs: row.effective_deadline.getTime(),
    acceptedAtMs: row.accepted_at.getTime(),
    marginalBytes: row.admission_size,
  }
}
function discoveryHead(row: DiscoveryRow): QueueHead {
  return {
    ...recordHead(row),
    laneId: bytes32(dbHex(row.lane_id)),
    producer: address(dbHex(row.producer)),
  }
}
