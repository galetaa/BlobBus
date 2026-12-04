import { createHash } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { dbBytes } from '@blobbus/db/transaction'

// The auth pool and reader pool may connect to separate databases.
export async function eventReadScope(
  auth: Pool,
  principal: string,
  appId: string,
) {
  const result = await auth.query(
    `SELECT encode(g.producer,'hex') producer,g.producer_epoch::text epoch,g.service_class AS class
     FROM control.principal_grants g JOIN control.active_intake_keys k ON k.key_id=g.principal_id
     WHERE g.principal_id=$1 AND g.app_id=$2 AND g.action='events:read'
     ORDER BY g.producer,g.producer_epoch,g.service_class`,
    [principal, dbBytes(appId)],
  )
  if (!result.rowCount) throw new Error('SCOPE_DENIED')
  const grants = JSON.stringify(result.rows)
  return { grants, digest: createHash('sha256').update(grants).digest() }
}

export async function freezeEventSearch(
  c: PoolClient,
  id: string,
  ctx: string,
  grants: string,
  f: Record<string, string | undefined>,
) {
  const args: unknown[] = [id, ctx, grants]
  function param(value: unknown) {
    args.push(value)
    return '$' + args.length
  }
  const conditions = ['e.context_id=$2']
  const occurrences: string[] = []
  for (const [key, column] of Object.entries({
    eventId: 'e.event_id',
    laneId: 'l.lane_id',
    streamId: 'l.stream_id',
    schemaId: 'e.schema_id',
    producer: 'l.producer',
  }))
    if (f[key]) conditions.push(column + '=' + param(dbBytes(f[key])))
  for (const [key, condition] of Object.entries({
    producerEpoch: 'l.producer_epoch=',
    sequenceFrom: 'e.sequence>=',
    sequenceTo: 'e.sequence<=',
    serviceClass: 'e.service_class=',
    verification: "coalesce(v.verification,'UNVERIFIED')=",
  }))
    if (f[key]) conditions.push(condition + param(f[key]))
  for (const [key, condition] of Object.entries({
    chainState: 'o.chain_state=',
    availability: 'o.availability=',
    transport: 'o.transport=',
    blockFrom: 'o.number>=',
    blockTo: 'o.number<=',
  }))
    if (f[key]) occurrences.push(condition + param(f[key]))
  if (f.txHash) occurrences.push('o.tx_hash=' + param(dbBytes(f.txHash)))
  for (const [key, op] of [
    ['timeFrom', '>='],
    ['timeTo', '<='],
  ] as const) {
    if (!f[key]) continue
    const t = param(f[key]) + '::timestamptz'
    switch (f.timeField) {
      case 'includedAt':
        occurrences.push(
          'o.included_seconds' + op + 'extract(epoch from ' + t + ')',
        )
        break
      case 'finalizedAt':
        occurrences.push('o.finalized_at' + op + t)
        break
      case 'createdAt':
        conditions.push(
          'e.created_at_ms' + op + '(1000*extract(epoch from ' + t + '))',
        )
        break
      default:
        conditions.push('e.first_seen_at' + op + t)
    }
  }
  if (occurrences.length)
    conditions.push(`EXISTS(SELECT 1 FROM reader.event_occurrence_states o
    WHERE o.context_id=e.context_id AND o.event_id=e.event_id AND ${occurrences.join(' AND ')})`)
  // Fresh catalogue statistics can trigger LLVM compilation even for a handful of events.
  // This interactive query shares a three-second snapshot deadline.
  await c.query('SET LOCAL jit = off')
  const result = await c.query(
    `WITH permitted AS MATERIALIZED (
       SELECT decode(g.producer,'hex') producer,g.epoch,g.class FROM jsonb_to_recordset($3::jsonb) AS g(producer text,epoch numeric,class smallint)
     ), permitted_lanes AS MATERIALIZED (
       SELECT l.*,g.class,sc.halted_reason IS NOT NULL AS halted,lp.finalized_sequence,
         w.lane_pk IS NOT NULL AS rebuilding,
         (SELECT min(ce.sequence) FROM reader.conflict_evidence ce WHERE ce.lane_pk=l.id) AS conflict_from
       FROM reader.lanes l JOIN permitted g ON (l.producer,l.producer_epoch)=(g.producer,g.epoch)
       JOIN reader.scan_cursors sc ON sc.context_id=l.context_id
       LEFT JOIN reader.lane_projections lp ON lp.lane_pk=l.id LEFT JOIN reader.projection_work w ON w.lane_pk=l.id
       WHERE l.context_id=$2
     ), matches AS MATERIALIZED (
       SELECT e.context_id,e.event_id,e.first_seen_at,e.ingest_id,v.verification,v.authorization_result,l.halted,
         coalesce(l.conflict_from<=e.sequence,false) AS conflicted,
         l.finalized_sequence IS NULL OR l.finalized_sequence<e.sequence OR l.rebuilding AS prefix_pending
       FROM reader.event_contents e JOIN permitted_lanes l ON l.id=e.lane_pk AND l.class=e.service_class
       LEFT JOIN reader.event_validation v ON v.context_id=e.context_id AND v.event_id=e.event_id
       WHERE ${conditions.join(' AND ')} ORDER BY e.first_seen_at,e.ingest_id LIMIT 100001
     ), size AS (SELECT count(*) n FROM matches),
     stored AS (
       INSERT INTO reader.api_snapshot_rows(snapshot_id,ordinal,metadata)
       SELECT $1,row_number() OVER(ORDER BY m.first_seen_at,m.ingest_id),jsonb_build_object(
         'eventId','0x'||encode(m.event_id,'hex'),'verification',coalesce(m.verification,'UNVERIFIED'),
         'occurrenceCount',coalesce(o.n,0)::text,'transports',coalesce(o.transports,'{}'),
         'chainStates',coalesce(o.chain_states,'{}'),'availability',coalesce(o.availability,'{}'),
         'batchStates',coalesce(o.batch_states,'{}'),'blockingReasons',reader.event_blocking_reasons(
           m.halted,m.conflicted,m.verification,m.authorization_result,o.finalized,o.eligible,m.prefix_pending))
       FROM matches m CROSS JOIN LATERAL (
         SELECT count(*) n,array_agg(DISTINCT transport ORDER BY transport) transports,
           array_agg(DISTINCT chain_state ORDER BY chain_state) chain_states,
           array_agg(DISTINCT availability ORDER BY availability) availability,
           array_agg(DISTINCT structure_status ORDER BY structure_status) FILTER(WHERE structure_status IS NOT NULL) batch_states,
           bool_or(finalized) finalized,bool_or(eligible) eligible
         FROM reader.event_occurrence_states o WHERE o.context_id=m.context_id AND o.event_id=m.event_id
       ) o WHERE (SELECT n FROM size)<=100000
     ) SELECT n FROM size`,
    args,
  )
  if (Number(result.rows[0].n) > 100000) throw new Error('FILTER_TOO_BROAD')
}
