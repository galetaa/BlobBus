import { dbBytes } from '@blobbus/db/transaction'
import type { PoolClient } from 'pg'

export async function freezeDlqPage(
  c: PoolClient,
  snapshot: string,
  context: string,
  subscription: string,
  filters: Record<string, string | undefined>,
) {
  const exists = await c.query(
    'SELECT 1 FROM reader.subscriptions WHERE id=$1 AND context_id=$2',
    [subscription, context],
  )
  if (!exists.rowCount) throw new Error('SUBSCRIPTION_NOT_FOUND')
  const result = await c.query(
    `WITH selected AS MATERIALIZED (
      SELECT d.id,d.subscription_id,x.app_id,x.chain_id,d.event_id,l.lane_id,d.sequence,d.replay_generation,
             d.total_attempts,e.opened_at,f.reason_code
      FROM reader.deliveries d JOIN reader.contexts x ON x.id=d.context_id JOIN reader.lanes l ON l.id=d.lane_pk
      JOIN reader.dlq_entries e ON e.delivery_id=d.id AND e.replay_generation=d.replay_generation
      JOIN reader.delivery_failures f ON f.delivery_id=d.id AND f.lease_generation=e.failed_lease_generation
      WHERE d.subscription_id=$3 AND d.context_id=$2 AND d.state='DLQ' AND e.replayed_at IS NULL
        AND ($4::bytea IS NULL OR l.lane_id=$4) AND ($5::bytea IS NULL OR d.event_id=$5)
        AND ($6::numeric IS NULL OR d.sequence>=$6) AND ($7::numeric IS NULL OR d.sequence<=$7)
      ORDER BY d.id LIMIT 100001
    ), size AS (SELECT count(*) AS n FROM selected),
    stored AS (INSERT INTO reader.api_snapshot_rows(snapshot_id,ordinal,metadata)
      SELECT $1,row_number() OVER(ORDER BY id),jsonb_build_object(
        'deliveryId',id,'subscriptionId',subscription_id,'chainId',chain_id::text,'appId','0x'||encode(app_id,'hex'),'eventId','0x'||encode(event_id,'hex'),
        'laneId','0x'||encode(lane_id,'hex'),'sequence',sequence::text,'replayGeneration',replay_generation,
        'totalAttempts',total_attempts::text,'reasonCode',reason_code,
        'openedAt',to_char(opened_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ) FROM selected WHERE (SELECT n FROM size)<=100000)
    SELECT n FROM size`,
    [
      snapshot,
      context,
      subscription,
      filters.laneId && dbBytes(filters.laneId),
      filters.eventId && dbBytes(filters.eventId),
      filters.sequenceFrom,
      filters.sequenceTo,
    ],
  )
  if (Number(result.rows[0].n) > 100000) throw new Error('FILTER_TOO_BROAD')
}
