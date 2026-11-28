import type { PoolClient } from 'pg'
export async function recordPosition(
  c: PoolClient,
  store: 'reader' | 'publisher',
  ctx: string,
  lane: string,
  seq: string,
  id: Buffer,
  source: string,
) {
  if (store !== 'reader' && store !== 'publisher')
    throw new Error('UNKNOWN_STORE')
  await c.query(
    `INSERT INTO ${store}.lane_positions(lane_pk,sequence,context_id,first_authentic_event_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [lane, seq, ctx, id],
  )
  await c.query(
    `INSERT INTO ${store}.position_candidates(lane_pk,sequence,context_id,event_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
    [lane, seq, ctx, id],
  )
  // Deterministic pair ordering makes redelivery idempotent. Each candidate is already authenticated.
  const conflict = await c.query(
    `WITH candidates AS (
    SELECT p.sequence,p.event_id,e.previous_event_id,
      (SELECT s.id FROM ${store}.event_signatures s WHERE s.context_id=e.context_id AND s.event_id=e.event_id AND s.crypto_result='VALID' ORDER BY s.checked_at,s.id LIMIT 1) AS sig
    FROM ${store}.position_candidates p JOIN ${store}.event_contents e USING(context_id,event_id)
    WHERE p.lane_pk=$1 AND p.sequence BETWEEN $2::numeric-1 AND $2::numeric+1
  ), pairs AS (
    SELECT x.sequence AS sa,x.event_id AS ea,x.sig AS siga,y.sequence AS sb,y.event_id AS eb,y.sig AS sigb,
    CASE WHEN x.sequence=y.sequence THEN 'SAME_POSITION' ELSE 'PREDECESSOR_MISMATCH' END AS kind
    FROM candidates x JOIN candidates y ON
      (x.sequence=y.sequence AND x.event_id<y.event_id) OR (x.sequence+1=y.sequence AND x.event_id<>y.previous_event_id)
    WHERE x.event_id=$3 OR y.event_id=$3
  ), inserted AS (
    INSERT INTO ${store}.conflict_evidence(context_id,lane_pk,sequence,kind,sequence_a,event_a,signature_a_id,sequence_b,event_b,signature_b_id,source_ref)
    SELECT $4,$1,sb,kind,sa,ea,siga,sb,eb,sigb,$5 FROM pairs ON CONFLICT DO NOTHING RETURNING id
  ) SELECT kind,sb FROM pairs ORDER BY sb,kind LIMIT 1`,
    [lane, seq, id, ctx, source],
  )
  if (!conflict.rowCount) return false
  await c.query(
    `UPDATE ${store}.lane_positions p SET disputed=true WHERE p.lane_pk=$1 AND EXISTS
    (SELECT 1 FROM ${store}.conflict_evidence e WHERE e.lane_pk=p.lane_pk AND e.sequence=p.sequence)`,
    [lane],
  )
  await c.query(
    `UPDATE ${store}.event_validation v SET verification='CONFLICT',
    reason_codes=array_append(reason_codes,'SEQUENCE_CONFLICT'), revision=revision+1, checked_at=clock_timestamp()
    WHERE v.context_id=$1 AND v.verification<>'CONFLICT' AND EXISTS
      (SELECT 1 FROM ${store}.conflict_evidence ce WHERE ce.lane_pk=$2 AND (ce.event_a=v.event_id OR ce.event_b=v.event_id))`,
    [ctx, lane],
  )
  return true
}
