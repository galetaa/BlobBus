import { inTransaction } from '@blobbus/db/transaction'
import { metricDefinitions, type MetricsRegistry } from './metrics.js'
import type { AlertInput } from './alerts.js'

type Pool = Parameters<typeof inTransaction>[0]
type Client = Parameters<Parameters<typeof inTransaction>[1]>[0]
function amount(value: unknown) {
  const result = Number(value)
  if (!Number.isFinite(result) || result < 0) throw new Error('INVALID_MONITORING_OBSERVATION')
  return result
}
async function snapshot<T>(pool: Pool, read: (client: Client) => Promise<T>) {
  return inTransaction(pool, async client => {
    // Runtime credentials only. A monitoring failure cannot modify protocol state.
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
    await client.query("SET LOCAL statement_timeout='2000ms'")
    await client.query("SET LOCAL lock_timeout='250ms'")
    await client.query("SET LOCAL idle_in_transaction_session_timeout='5000ms'")
    return read(client)
  })
}
function poolUse(pool: Pool, registry: MetricsRegistry) {
  const capacity = pool.options.max ?? 10
  registry.set('process_saturation_ratio', Math.min(1, Math.max(0, pool.totalCount - pool.idleCount) / capacity), { state: 'DB_POOL' })
}

/** Full-context aggregate snapshots, with fixed labels and a server-side query budget. */
export function publisherCollector(pool: Pool, context: string) {
  return async (registry: MetricsRegistry): Promise<AlertInput> => {
    const data = await snapshot(pool, async client => {
      if ((await client.query('SELECT id FROM publisher.contexts WHERE id=$1', [context])).rowCount !== 1) throw new Error('MONITORING_CONTEXT_MISSING')
      const queue = await client.query(
        `SELECT q.state,count(*) AS events,sum(q.admission_size) AS bytes
         FROM publisher.queue_items q WHERE q.context_id=$1 AND q.state IN ('QUEUED','RESERVED','BLOCKED') GROUP BY q.state`, [context])
      const ages = await client.query(
        `SELECT e.service_class,greatest(0,extract(epoch FROM transaction_timestamp()-min(q.accepted_at))) AS age
         FROM publisher.queue_items q JOIN publisher.event_contents e ON (e.context_id,e.event_id)=(q.context_id,q.event_id)
         WHERE q.context_id=$1 AND q.state='QUEUED' GROUP BY e.service_class`, [context])
      const attempts = await client.query(
        `SELECT coalesce(o.outcome,'UNKNOWN') AS outcome,count(*) AS n FROM publisher.tx_send_observations o
         JOIN publisher.tx_attempts t ON t.id=o.attempt_id JOIN publisher.nonce_families f ON f.id=t.family_id
         WHERE f.context_id=$1 AND o.outcome IS NOT NULL GROUP BY coalesce(o.outcome,'UNKNOWN')`, [context])
      const unknown = await client.query(
        `SELECT count(DISTINCT t.id) AS n,coalesce(greatest(0,extract(epoch FROM transaction_timestamp()-min(o.started_at))),0) AS age
         FROM publisher.tx_attempts t JOIN publisher.nonce_families f ON f.id=t.family_id
         LEFT JOIN publisher.tx_send_observations o ON o.attempt_id=t.id
         WHERE f.context_id=$1 AND t.state IN ('UNKNOWN','SUBMITTING')`, [context])
      const bounds = metricDefinitions.dispatch_delay_seconds.buckets!
      const delays = await client.query(
        `WITH sent AS (
           SELECT bm.event_id,min(o.finished_at) AS sent_at FROM publisher.batch_members bm
           JOIN publisher.nonce_families f ON f.batch_id=bm.batch_id
           JOIN publisher.tx_attempts t ON t.family_id=f.id
           JOIN publisher.tx_send_observations o ON o.attempt_id=t.id
           WHERE bm.context_id=$1 AND o.outcome='ACCEPTED' GROUP BY bm.event_id
         ), delays AS (
           SELECT greatest(0,extract(epoch FROM s.sent_at-q.accepted_at))::double precision AS delay,s.sent_at>q.deadline_at AS late
           FROM sent s JOIN publisher.queue_items q ON q.context_id=$1 AND q.event_id=s.event_id
         ) SELECT count(*) AS n,coalesce(sum(delay),0) AS total,count(*) FILTER (WHERE late) AS late,
           ${bounds.map((bound, i) => `count(*) FILTER (WHERE delay<=${bound}) AS b${i}`).join(',')}
           FROM delays`, [context])
      const archive = await client.query(
        `SELECT count(*) FILTER (WHERE state='RETRY' AND last_reason='ARCHIVE_CORRUPT') AS corrupt,
                count(*) FILTER (WHERE state='RETRY') AS unavailable FROM publisher.archive_jobs WHERE context_id=$1`, [context])
      return { queue: queue.rows, ages: ages.rows, attempts: attempts.rows, unknown: unknown.rows[0], delays: delays.rows[0], archive: archive.rows[0] }
    })
    for (const state of ['QUEUED', 'RESERVED', 'BLOCKED']) {
      const row = data.queue.find(row => row.state === state)
      registry.set('queue_events', amount(row?.events ?? 0), { state })
      registry.set('queue_bytes', amount(row?.bytes ?? 0), { state })
    }
    for (const service_class of ['1', '2', '3']) registry.set('oldest_accepted_age_seconds', amount(data.ages.find(row => String(row.service_class) === service_class)?.age ?? 0), { service_class })
    for (const outcome of ['ACCEPTED', 'UNKNOWN']) registry.set('attempts_total', amount(data.attempts.find(row => row.outcome === outcome)?.n ?? 0), { outcome: outcome.toLowerCase() })
    registry.set('unknown_attempts', amount(data.unknown.n))
    registry.set('unknown_oldest_age_seconds', amount(data.unknown.age))
    registry.set('dispatch_eligible_total', amount(data.delays.n))
    registry.set('deadline_miss_total', amount(data.delays.late))
    registry.snapshotHistogram('dispatch_delay_seconds', amount(data.delays.n), amount(data.delays.total), metricDefinitions.dispatch_delay_seconds.buckets!.map((_, i) => amount(data.delays[`b${i}`])))
    poolUse(pool, registry)
    return { unknownOldestAgeSeconds: amount(data.unknown.age), corruptPublications: amount(data.archive.corrupt), unavailableArchiveObjects: amount(data.archive.unavailable) }
  }
}

export interface HeadObservation { number: bigint; timestamp: bigint }
/** An observed RPC head is supplied by the worker; indexed height is never substituted for it. */
export function readerCollector(pool: Pool, context: string, observed?: () => HeadObservation | undefined) {
  return async (registry: MetricsRegistry): Promise<AlertInput> => {
    const data = await snapshot(pool, async client => {
      if ((await client.query('SELECT id FROM reader.contexts WHERE id=$1', [context])).rowCount !== 1) throw new Error('MONITORING_CONTEXT_MISSING')
      const scan = await client.query(
        `SELECT s.last_number,s.halted_reason,b.timestamp AS finalized_timestamp FROM reader.scan_cursors s
         LEFT JOIN reader.chain_blocks b ON b.chain_id=s.chain_id AND b.block_hash=s.finalized_hash WHERE s.context_id=$1`, [context])
      if (scan.rowCount !== 1) throw new Error('MONITORING_SCAN_STATE_MISSING')
      const lanes = await client.query(
        `SELECT count(*) FILTER (WHERE p.first_gap IS NOT NULL) AS gaps,count(*) FILTER (WHERE p.conflict_at IS NOT NULL) AS conflicts
         FROM reader.lane_projections p JOIN reader.lanes l ON l.id=p.lane_pk WHERE l.context_id=$1`, [context])
      const archive = await client.query(
        `SELECT count(*) FILTER (WHERE c.availability='CORRUPT') AS corrupt,count(*) FILTER (WHERE c.availability='UNAVAILABLE') AS unavailable
         FROM reader.publication_contents c JOIN reader.publications p ON p.id=c.publication_id WHERE p.context_id=$1`, [context])
      const attempts = await client.query(
        `SELECT o.outcome,count(*) AS n FROM reader.retrieval_observations o JOIN reader.publications p ON p.id=o.publication_id
         WHERE p.context_id=$1 GROUP BY o.outcome`, [context])
      const delivery = await client.query(
        `SELECT (SELECT count(*) FROM reader.deliveries WHERE context_id=$1 AND state='DLQ') AS dlq,
                (SELECT count(*) FROM reader.delivery_failures f JOIN reader.deliveries d ON d.id=f.delivery_id WHERE d.context_id=$1) AS retries`, [context])
      return { scan: scan.rows[0], lanes: lanes.rows[0], archive: archive.rows[0], attempts: attempts.rows, delivery: delivery.rows[0] }
    })
    registry.set('blocked_lanes', amount(data.lanes.gaps), { state: 'GAP' })
    registry.set('blocked_lanes', amount(data.lanes.conflicts), { state: 'CONFLICT' })
    registry.set('dlq_events', amount(data.delivery.dlq))
    registry.set('delivery_retry_total', amount(data.delivery.retries))
    const retrieval = { available: 0, unavailable: 0, corrupt: 0, unknown: 0 }
    for (const row of data.attempts) {
      const outcome = String(row.outcome).toLowerCase()
      const key = Object.hasOwn(retrieval, outcome) ? outcome as keyof typeof retrieval : 'unknown'
      retrieval[key] += amount(row.n)
    }
    for (const [outcome, value] of Object.entries(retrieval)) registry.set('archive_fetch_total', value, { outcome })
    poolUse(pool, registry)
    const head = observed?.()
    const signals: AlertInput = {
      finalityConflict: data.scan?.halted_reason === 'FINALIZED_HISTORY_CONFLICT',
      conflictingLanes: amount(data.lanes.conflicts), gapLanes: amount(data.lanes.gaps),
      corruptPublications: amount(data.archive.corrupt), unavailableArchiveObjects: amount(data.archive.unavailable),
    }
    if (head && data.scan?.last_number !== null && data.scan?.last_number !== undefined) {
      const height = BigInt(data.scan.last_number)
      registry.set('chain_scan_lag_blocks', amount(head.number > height ? head.number - height : 0))
      signals.observedHead = head.number; signals.scanHeight = height
      if (data.scan.finalized_timestamp !== null) registry.set('finality_lag_seconds', amount(head.timestamp > BigInt(data.scan.finalized_timestamp) ? head.timestamp - BigInt(data.scan.finalized_timestamp) : 0))
    }
    return signals
  }
}
