import type { PoolClient } from 'pg'
import { dbBytes } from '@blobbus/db/transaction'

export async function freezeLaneSearch(
  c: PoolClient,
  snapshot: string,
  ctx: string,
  grants: string,
  filters: Record<string, string | undefined>,
) {
  const result = await c.query(
    `WITH permitted AS MATERIALIZED (
       SELECT DISTINCT decode(producer,'hex') producer,epoch FROM jsonb_to_recordset($3::jsonb) g(producer text,epoch numeric)
     ), matched AS MATERIALIZED (
       SELECT l.lane_id,l.pending,l.halted,l.observed_sequence,l.finalized_sequence,l.first_gap,l.conflict_at
       FROM reader.lane_read_state l JOIN permitted g ON g.producer=l.producer AND g.epoch=l.producer_epoch
       WHERE l.context_id=$2 AND ($4::bytea IS NULL OR l.lane_id=$4) AND ($5::bytea IS NULL OR l.stream_id=$5)
         AND ($6::bytea IS NULL OR l.producer=$6) AND ($7::numeric IS NULL OR l.producer_epoch=$7)
         AND ($8::text IS NULL OR CASE $8 WHEN 'GAP' THEN NOT l.pending AND l.first_gap IS NOT NULL
           WHEN 'CONFLICT' THEN l.conflict_at IS NOT NULL WHEN 'PENDING' THEN l.pending WHEN 'CURRENT' THEN NOT l.pending END)
       ORDER BY l.lane_id LIMIT 100001
     ), size AS (SELECT count(*) AS n FROM matched),
     stored AS (INSERT INTO reader.api_snapshot_rows(snapshot_id,ordinal,metadata)
       SELECT $1,row_number() OVER(ORDER BY lane_id),jsonb_strip_nulls(jsonb_build_object(
         'laneId','0x'||encode(lane_id,'hex'),'readerHalted',halted,'conflictAt',conflict_at::text,
         'projection',CASE WHEN pending THEN '{"state":"PENDING"}'::jsonb ELSE jsonb_build_object(
           'state','CURRENT','observed',jsonb_build_object('sequence',coalesce(observed_sequence,0)::text),
           'finalized',jsonb_build_object('sequence',coalesce(finalized_sequence,0)::text),'firstGap',first_gap::text) END
       )) FROM matched WHERE (SELECT n FROM size)<=100000)
     SELECT n FROM size`,
    [
      snapshot,
      ctx,
      grants,
      filters.laneId && dbBytes(filters.laneId),
      filters.streamId && dbBytes(filters.streamId),
      filters.producer && dbBytes(filters.producer),
      filters.producerEpoch,
      filters.state,
    ],
  )
  if (Number(result.rows[0].n) > 100000) throw new Error('FILTER_TOO_BROAD')
}
